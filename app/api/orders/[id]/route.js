import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { query, withTransaction } from '@/lib/db';
import { getShippingQuotes } from '@/lib/jubelio-shipping';
import { computeBuyerShipping, filterCargoQuotes } from '@/lib/jubelio-core.mjs';

export const runtime = 'nodejs';
const transitions = {
  pending_payment: new Set(['payment_review', 'cancelled']),
  payment_review: new Set(['cancelled']),
  paid: new Set(['processing']),
  processing: new Set(),
  shipped: new Set(),
  delivered: new Set(),
  returned: new Set(),
  cancelled: new Set(),
  refunded: new Set(),
};

function parseItems(items) {
  return typeof items === 'string' ? JSON.parse(items) : items || [];
}

export async function GET(_request, { params }) {
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: 'Login diperlukan.' }, { status: 401 });
  const { id } = await params;
  try {
    const { rows } = await query(
      `SELECT o.*,
              COALESCE((
                SELECT JSON_ARRAYAGG(JSON_OBJECT(
                  'id', oi.id, 'product_id', oi.product_id, 'name', oi.product_name,
                  'unit_price', oi.unit_price, 'quantity', oi.quantity, 'line_total', oi.line_total
                ))
                FROM order_items oi WHERE oi.order_id = o.id
              ), JSON_ARRAY()) AS items,
              JSON_OBJECT(
                'carrier', COALESCE(js.courier_name, s.carrier),
                'tracking_number', COALESCE(js.awb, s.tracking_number),
                'tracking_url', COALESCE(js.tracking_url, s.tracking_url),
                'state', js.state, 'jubelio_status', js.jubelio_status,
                'attempt_id', js.id, 'carrier_price', js.carrier_price, 'price_drift', js.price_drift
              ) AS shipment,
              p.status AS payment_status, p.provider AS payment_provider,
              p.payment_url, p.payment_method, p.payment_code, p.expires_at
       FROM orders o
       LEFT JOIN shipments s ON s.order_id = o.id
       LEFT JOIN jubelio_shipment_attempts js ON js.id = (
         SELECT ja.id FROM jubelio_shipment_attempts ja WHERE ja.order_id = o.id ORDER BY ja.attempt_no DESC LIMIT 1
       )
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE o.id = ? AND (? = TRUE OR o.user_id = ?)`,
      [id, user.role === 'admin', user.id],
    );
    if (!rows[0]) return NextResponse.json({ error: 'Pesanan tidak ditemukan.' }, { status: 404 });
    return NextResponse.json({ order: { ...rows[0], items: parseItems(rows[0].items) } });
  } catch (error) {
    console.error('Order lookup failed:', error?.message);
    return NextResponse.json({ error: 'Detail pesanan belum tersedia.' }, { status: 503 });
  }
}

export async function PATCH(request, { params }) {
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: 'Login diperlukan.' }, { status: 401 });
  if (user.role !== 'admin') return NextResponse.json({ error: 'Akses admin diperlukan.' }, { status: 403 });
  const { id } = await params;
  try {
    const input = await request.json();
    if (Object.hasOwn(input, 'warehouseId')) {
      const warehouseId = String(input.warehouseId || '');
      const requestedStatus = input.status == null ? null : String(input.status);
      if (requestedStatus && requestedStatus !== 'processing') {
        return NextResponse.json({ error: 'Perubahan status hanya dapat memulai pemrosesan pesanan.' }, { status: 400 });
      }
      if (!/^[0-9a-f-]{36}$/i.test(warehouseId)) {
        return NextResponse.json({ error: 'Gudang pemenuhan tidak valid.' }, { status: 400 });
      }

      const { rows: orderRows } = await query(
        `SELECT o.*, p.status AS payment_status
         FROM orders o JOIN payments p ON p.order_id = o.id
         WHERE o.id = ?`,
        [id],
      );
      const order = orderRows[0];
      if (!order) return NextResponse.json({ error: 'Pesanan tidak ditemukan.' }, { status: 404 });
      if (order.payment_status !== 'paid' || !['paid', 'processing'].includes(order.status)) {
        return NextResponse.json({ error: 'Gudang hanya dapat dipilih untuk pesanan yang sudah dibayar dan belum dikirim.' }, { status: 409 });
      }
      if (!order.warehouse_id) {
        return NextResponse.json({ error: 'Pesanan ini belum memiliki reservasi stok gudang yang dapat dipindahkan.' }, { status: 409 });
      }

      const { rows: warehouseRows } = await query(
        'SELECT id,name,phone,email,address_line,area_id,zipcode,coordinate,is_active FROM warehouses WHERE id=?',
        [warehouseId],
      );
      const warehouse = warehouseRows[0];
      if (!warehouse || !warehouse.is_active) {
        return NextResponse.json({ error: 'Gudang pilihan tidak ditemukan atau tidak aktif.' }, { status: 404 });
      }

      const { rows: itemRows } = await query(
        `SELECT product_id AS id, product_name AS name, unit_price AS price, quantity,
                shipping_weight_gram, shipping_length_cm, shipping_width_cm, shipping_height_cm
         FROM order_items WHERE order_id=? ORDER BY id`,
        [id],
      );
      if (!itemRows.length || itemRows.some((item) => !item.id)) {
        return NextResponse.json({ error: 'Data produk pesanan tidak cukup untuk menghitung ulang pengiriman.' }, { status: 409 });
      }

      const destination = {
        areaId: order.shipping_area_id,
        zipcode: order.shipping_zipcode,
        coordinate: order.shipping_coordinate,
      };
      const previousQuote = typeof order.shipping_quote_json === 'string'
        ? JSON.parse(order.shipping_quote_json)
        : order.shipping_quote_json;
      let selectedQuote;
      let shipping;
      let shippingQuote;
      if (warehouseId === order.warehouse_id) {
        selectedQuote = previousQuote?.selectedQuote;
        if (!selectedQuote) {
          return NextResponse.json({ error: 'Snapshot tarif pesanan tidak tersedia untuk mengonfirmasi gudang.' }, { status: 409 });
        }
        shipping = {
          carrierPrice: Number(order.carrier_shipping_cost),
          subsidy: Number(order.shipping_subsidy),
          insurance: Number(order.shipping_insurance),
          codFee: 0,
          buyerPays: Number(order.shipping_cost),
        };
        shippingQuote = previousQuote;
      } else {
        const quoteResult = await getShippingQuotes({
          products: itemRows,
          destination,
          origin: {
            name: warehouse.name,
            email: warehouse.email || undefined,
            phone: warehouse.phone,
            address: warehouse.address_line,
            area_id: warehouse.area_id || undefined,
            zipcode: warehouse.zipcode,
            coordinate: warehouse.coordinate || undefined,
          },
        });
        const availableQuotes = filterCargoQuotes(quoteResult.quotes, itemRows.reduce((sum, item) => sum + Number(item.quantity), 0));
        selectedQuote = availableQuotes.find((quote) =>
          String(quote.courierId) === String(order.selected_courier_id) &&
          String(quote.serviceId) === String(order.selected_service_id),
        );
        if (!selectedQuote) {
          return NextResponse.json({ error: 'Kurir dan layanan yang dipilih pembeli tidak tersedia dari gudang ini.' }, { status: 409 });
        }

        shipping = computeBuyerShipping(selectedQuote, {
          subtotal: Number(order.subtotal),
          minSubtotal: Number(process.env.FREE_SHIPPING_MIN_SUBTOTAL) || 200000,
          maxSubsidy: Number(process.env.FREE_SHIPPING_MAX_SUBSIDY) || 20000,
          withInsurance: Number(order.shipping_insurance) > 0,
        });
        shippingQuote = {
          ...previousQuote,
          origin: quoteResult.origin,
          packageDetail: quoteResult.package.packageDetail,
          totalWeightGram: quoteResult.package.totalWeightGram,
          volumetricWeightGram: quoteResult.package.volumetricWeightGram,
          selectedQuote: {
            ...selectedQuote,
            warehouseId: warehouse.id,
            warehouseName: warehouse.name,
          },
          shipping: {
            carrierPrice: shipping.carrierPrice,
            subsidy: shipping.subsidy,
            insurance: shipping.insurance,
            codFee: shipping.codFee,
            buyerPays: shipping.buyerPays,
            customerCharged: Number(order.shipping_cost),
          },
        };
      }

      const result = await withTransaction(async (tx) => {
        const { rows: lockedOrders } = await tx.query(
          `SELECT o.id,o.status,o.warehouse_id,p.status AS payment_status
           FROM orders o JOIN payments p ON p.order_id=o.id
           WHERE o.id=? FOR UPDATE`,
          [id],
        );
        const lockedOrder = lockedOrders[0];
        if (!lockedOrder) return { missing: true };
        if (lockedOrder.payment_status !== 'paid' || !['paid', 'processing'].includes(lockedOrder.status)) {
          return { conflict: 'Pesanan sudah berubah status dan gudang tidak dapat diganti.' };
        }
        if (requestedStatus && !transitions[lockedOrder.status]?.has(requestedStatus)) {
          return { conflict: `Perubahan status ${lockedOrder.status} menjadi ${requestedStatus} tidak diizinkan.` };
        }
        if (lockedOrder.warehouse_id !== order.warehouse_id) {
          return { conflict: 'Gudang pesanan baru saja diubah. Muat ulang lalu coba lagi.' };
        }
        const { rows: attempts } = await tx.query(
          `SELECT state FROM jubelio_shipment_attempts
           WHERE order_id=? AND state IN ('CREATING','CREATED','UNKNOWN') LIMIT 1 FOR UPDATE`,
          [id],
        );
        if (attempts.length) return { conflict: 'Gudang tidak dapat diganti setelah proses pembuatan resi dimulai.' };
        const { rows: lockedWarehouses } = await tx.query(
          'SELECT id FROM warehouses WHERE id IN (?,?) AND is_active=TRUE ORDER BY id FOR UPDATE',
          [lockedOrder.warehouse_id, warehouseId],
        );
        if (lockedWarehouses.length < new Set([lockedOrder.warehouse_id, warehouseId]).size) {
          return { conflict: 'Gudang pilihan tidak lagi aktif.' };
        }
        const productIds = itemRows.map((item) => item.id).sort();
        const placeholders = productIds.map(() => '?').join(',');
        const { rows: inventoryRows } = await tx.query(
          `SELECT warehouse_id,product_id,stock FROM warehouse_inventory
           WHERE warehouse_id IN (?,?) AND product_id IN (${placeholders})
           ORDER BY warehouse_id,product_id FOR UPDATE`,
          [lockedOrder.warehouse_id, warehouseId, ...productIds],
        );
        const inventory = new Map(inventoryRows.map((row) => [`${row.warehouse_id}:${row.product_id}`, Number(row.stock)]));

        for (const item of itemRows) {
          if (!inventory.has(`${lockedOrder.warehouse_id}:${item.id}`)) {
            return { conflict: `Reservasi stok ${item.name} di gudang asal tidak ditemukan.` };
          }
        }
        if (lockedOrder.warehouse_id !== warehouseId) {
          for (const item of itemRows) {
            if ((inventory.get(`${warehouseId}:${item.id}`) ?? -1) < Number(item.quantity)) {
              return { conflict: `Stok ${item.name} di gudang pilihan tidak mencukupi.` };
            }
          }
          for (const item of itemRows) {
            await tx.query(
              'UPDATE warehouse_inventory SET stock=stock+? WHERE warehouse_id=? AND product_id=?',
              [item.quantity, lockedOrder.warehouse_id, item.id],
            );
            const { rowCount } = await tx.query(
              `UPDATE warehouse_inventory SET stock=stock-?
               WHERE warehouse_id=? AND product_id=? AND stock>=?`,
              [item.quantity, warehouseId, item.id, item.quantity],
            );
            if (rowCount !== 1) throw Object.assign(new Error(`Stok ${item.name} berubah. Muat ulang lalu coba lagi.`), { status: 409 });
          }
        }

        await tx.query(
          `UPDATE orders SET warehouse_id=?,status=?,carrier_shipping_cost=?,shipping_subsidy=?,shipping_insurance=?,
           shipping_quote_json=?,selected_courier_name=?,selected_service_name=?,updated_at=CURRENT_TIMESTAMP
           WHERE id=?`,
          [
            warehouseId,
            requestedStatus || lockedOrder.status,
            shipping.carrierPrice,
            shipping.subsidy,
            shipping.insurance,
            JSON.stringify(shippingQuote),
            selectedQuote.courierName,
            selectedQuote.serviceName,
            id,
          ],
        );
        return {
          warehouseId,
          warehouseName: warehouse.name,
          status: requestedStatus || lockedOrder.status,
          carrierPrice: shipping.carrierPrice,
          customerShippingCharged: Number(order.shipping_cost),
          supplierShippingDifference: shipping.buyerPays - Number(order.shipping_cost),
        };
      });
      if (result.missing) return NextResponse.json({ error: 'Pesanan tidak ditemukan.' }, { status: 404 });
      if (result.conflict) return NextResponse.json({ error: result.conflict }, { status: 409 });
      return NextResponse.json({ order: result });
    }

    const status = String(input.status || '');
    if (!Object.hasOwn(transitions, status)) return NextResponse.json({ error: 'Status tidak diizinkan.' }, { status: 400 });
    const trackingUrl = String(input.trackingUrl || '').trim();
    if (trackingUrl && !/^https?:\/\//i.test(trackingUrl)) {
      return NextResponse.json({ error: 'URL tracking harus menggunakan HTTP(S).' }, { status: 400 });
    }

    const result = await withTransaction(async (client) => {
      const { rows } = await client.query('SELECT id, status, warehouse_id FROM orders WHERE id = ? FOR UPDATE', [id]);
      const current = rows[0];
      if (!current) return { missing: true };
      if (!transitions[current.status]?.has(status)) {
        return { invalidTransition: true, currentStatus: current.status };
      }

      if (status === 'cancelled') {
        const { rows: activeShipments } = await client.query(
          `SELECT id FROM jubelio_shipment_attempts
           WHERE order_id = ? AND state IN ('CREATING','CREATED','UNKNOWN') LIMIT 1 FOR UPDATE`,
          [id],
        );
        if (activeShipments.length) return { shipmentActive: true };
        const { rows: items } = await client.query(
          'SELECT product_id, quantity FROM order_items WHERE order_id = ? AND product_id IS NOT NULL',
          [id],
        );
        for (const item of items) {
          if (current.warehouse_id) {
            const { rowCount } = await client.query(
              'UPDATE warehouse_inventory SET stock=stock+? WHERE warehouse_id=? AND product_id=?',
              [item.quantity, current.warehouse_id, item.product_id],
            );
            if (rowCount !== 1) {
              throw Object.assign(new Error('Stok gudang pesanan tidak dapat dipulihkan. Periksa inventori sebelum mencoba kembali.'), { status: 409 });
            }
          }
          await client.query(
            'UPDATE products SET stock = stock + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            [item.quantity, item.product_id],
          );
        }
      }
      await client.query('UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [status, id]);
      if (status === 'paid') {
        await client.query(
          `UPDATE payments SET status = 'paid', updated_at = CURRENT_TIMESTAMP WHERE order_id = ?`,
          [id],
        );
      }
      return { id, status };
    });
    if (result.missing) return NextResponse.json({ error: 'Pesanan tidak ditemukan.' }, { status: 404 });
    if (result.shipmentActive) return NextResponse.json({ error: 'Batalkan atau selesaikan resi Jubelio sebelum membatalkan pesanan.' }, { status: 409 });
    if (result.invalidTransition) {
      return NextResponse.json({ error: `Perubahan status ${result.currentStatus} menjadi ${status} tidak diizinkan.` }, { status: 409 });
    }
    return NextResponse.json({ order: result });
  } catch (error) {
    console.error('Order update failed:', error?.message);
    return NextResponse.json({ error: error?.message || 'Pesanan belum dapat diperbarui.' }, { status: error?.status || 500 });
  }
}
