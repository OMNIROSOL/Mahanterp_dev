export type QuantityPosition = { qtyToDeliver: number; qtyToReceive: number; qtyOnOrder: number };
const empty = (): QuantityPosition => ({ qtyToDeliver: 0, qtyToReceive: 0, qtyOnOrder: 0 });
const posted = (doc: any) => !['draft', 'cancelled', 'canceled', 'void', 'rejected'].includes(String(doc.status || '').toLowerCase());

// Keep pending quantities independent of physical stock and invoice settlement status.
export function quantityPositions(sales: any[], purchases: any[], deliveries: any[], receipts: any[], orders: any[]) {
  const items = new Map<string, QuantityPosition>();
  const customers = new Map<string, QuantityPosition>();
  const suppliers = new Map<string, QuantityPosition>();
  const add = (map: Map<string, QuantityPosition>, id: string, field: keyof QuantityPosition, qty: number) => {
    if (!id) return;
    const position = map.get(id) || empty();
    position[field] = Math.round((position[field] + qty) * 10000) / 10000;
    map.set(id, position);
  };
  const apply = (docs: any[], field: keyof QuantityPosition, sign: number, partyMap: Map<string, QuantityPosition>, partyId: (doc: any) => string) => {
    for (const doc of docs) {
      for (const line of doc.items || []) {
        const qty = Number(line.qty || 0) * sign;
        if (!Number.isFinite(qty)) continue;
        add(items, line.itemId, field, qty);
        add(partyMap, partyId(doc), field, qty);
      }
    }
  };
  apply(sales.filter(posted), 'qtyToDeliver', 1, customers, d => d.customerId);
  apply(deliveries.filter(d => d.status === 'Delivered'), 'qtyToDeliver', -1, customers, d => d.customerId);
  apply(purchases.filter(posted), 'qtyToReceive', 1, suppliers, d => d.supplier_id || d.supplierId);
  apply(receipts.filter(d => ['Approved', 'Received'].includes(d.status)), 'qtyToReceive', -1, suppliers, d => d.supplierId);
  for (const order of orders.filter(d => posted(d) && !['Closed', 'Invoiced'].includes(d.status))) {
    const billed = new Map<string, number>();
    for (const invoice of purchases.filter(i => posted(i) && (i.docOptions?.purchaseOrderId === order.id || i.reference === order.reference))) {
      for (const line of invoice.items || []) billed.set(line.itemId, (billed.get(line.itemId) || 0) + Number(line.qty || 0));
    }
    for (const line of order.items || []) {
      const ordered = Number(line.qty || 0);
      const consumed = Math.min(ordered, billed.get(line.itemId) || 0);
      billed.set(line.itemId, Math.max(0, (billed.get(line.itemId) || 0) - consumed));
      const remaining = ordered - consumed;
      add(items, line.itemId, 'qtyOnOrder', remaining);
      add(suppliers, order.supplierId, 'qtyOnOrder', remaining);
    }
  }
  return { items, customers, suppliers };
}

export async function loadQuantityPositions(db: any) {
  const [sales, purchases, deliveries, receipts, orders] = await Promise.all([
    db.invoice.findMany({ include: { items: true } }),
    db.invoices.findMany({ include: { items: true } }),
    db.deliveryNote.findMany({ include: { items: true } }),
    db.goodsReceivedNote.findMany({ include: { items: true } }),
    db.purchaseOrder.findMany({ include: { items: true } }),
  ]);
  return quantityPositions(sales, purchases, deliveries, receipts, orders);
}

export async function refreshPurchaseOrderStatus(db: any, orderId?: string | null) {
  if (!orderId) return;
  const order = await db.purchaseOrder.findUnique({ where: { id: orderId }, include: { items: true, goodsReceivedNotes: { include: { items: true } } } });
  if (!order || ['Closed', 'Rejected', 'Cancelled'].includes(order.status)) return;
  const ordered = order.items.reduce((sum: number, i: any) => sum + Number(i.qty || 0), 0);
  const received = order.goodsReceivedNotes.filter((g: any) => ['Approved', 'Received'].includes(g.status))
    .reduce((sum: number, g: any) => sum + g.items.reduce((s: number, i: any) => s + Number(i.qty || 0), 0), 0);
  const invoices = await db.invoices.findMany({ where: { docOptions: { path: ['purchaseOrderId'], equals: orderId }, status: { notIn: ['Draft', 'Cancelled', 'Void'] } }, include: { items: true } });
  const invoiced = invoices.reduce((sum: number, i: any) => sum + i.items.reduce((s: number, line: any) => s + Number(line.qty || 0), 0), 0);
  const status = ordered > 0 && received >= ordered ? 'Received'
    : ordered > 0 && invoiced >= ordered ? 'Invoiced'
    : received > 0 ? 'Partially Received' : invoiced > 0 ? 'Partially Invoiced'
    : ['Approved', 'Ordered'].includes(order.status) ? order.status : 'Open';
  await db.purchaseOrder.update({ where: { id: orderId }, data: { status } });
}
