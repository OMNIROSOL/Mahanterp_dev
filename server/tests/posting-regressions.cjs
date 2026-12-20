const test = require('node:test');
const assert = require('node:assert/strict');
const { quantityPositions } = require('../dist/stockQuantities');
const { syncPurchaseInvoiceStock, syncSalesInvoiceStock, unrealizedFxReport, postCreditNote, postDebitNote } = require('../dist/ledger');

function stockDb() {
  const item = { id: 'item', itemName: 'Test item', qtyOwned: 5, qtyOnHand: 5, purchasePrice: 20, sellingPrice: 30 };
  let stock = [];
  const journal = [];
  const db = {
    item: {
      findUnique: async () => ({ ...item }),
      update: async ({ data }) => { for (const [key, value] of Object.entries(data)) {
        if (value === undefined) continue;
        item[key] = typeof value === 'object' ? (item[key] || 0) + (value.increment || 0) - (value.decrement || 0) : value;
      } return { ...item }; },
    },
    stockLedger: {
      findMany: async ({ where }) => stock.filter(s => s.sourceDocumentId === where.sourceDocumentId && (!where.transactionType || s.transactionType === where.transactionType)),
      deleteMany: async ({ where }) => { stock = stock.filter(s => !(s.sourceDocumentId === where.sourceDocumentId && (!where.transactionType || s.transactionType === where.transactionType))); },
      create: async ({ data }) => { stock.push({ ...data }); return data; },
    },
    invoices: { findUnique: async () => ({ docOptions: {} }) },
    inventoryUnitCost: { create: async () => ({}) },
    location: { findFirst: async () => ({ id: 'warehouse', name: 'Main Warehouse' }) },
    chartOfAccount: { findFirst: async ({ where }) => ({ id: where.OR.at(-1).code }) },
    ledgerEntry: {
      deleteMany: async () => { journal.length = 0; },
      createMany: async ({ data }) => { journal.push(...data); },
    },
    $executeRawUnsafe: async () => 0,
  };
  return { db, item, stock: () => stock, journal };
}

test('pending quantities use posted invoices and completed custody documents, including partial fulfillment', () => {
  const line = qty => [{ itemId: 'item', qty }];
  const p = quantityPositions(
    [{ customerId: 'customer', status: 'Paid', items: line(10) }, { customerId: 'customer', status: 'Draft', items: line(100) }],
    [{ supplier_id: 'supplier', status: 'Unpaid', items: line(15) }],
    [{ customerId: 'customer', status: 'Delivered', items: line(4) }, { customerId: 'customer', status: 'Pending', items: line(6) }],
    [{ supplierId: 'supplier', status: 'Approved', items: line(7) }, { supplierId: 'supplier', status: 'Draft', items: line(100) }], []);
  assert.equal(p.items.get('item').qtyToDeliver, 6);
  assert.equal(p.customers.get('customer').qtyToDeliver, 6);
  assert.equal(p.items.get('item').qtyToReceive, 8);
  assert.equal(p.suppliers.get('supplier').qtyToReceive, 8);
});

test('purchase and sales invoices change ownership without moving physical stock; repost and delete are idempotent', async () => {
  const { db, item, stock } = stockDb();
  const purchase = [{ itemId: 'item', qty: 10, unitPrice: 20 }];
  await syncPurchaseInvoiceStock(db, 'purchase', purchase, 1);
  assert.equal(item.qtyOwned, 15);
  assert.equal(item.qtyOnHand, 5);
  await syncPurchaseInvoiceStock(db, 'purchase', purchase, 1);
  assert.equal(item.qtyOwned, 15);
  assert.equal(stock().length, 1);
  await syncSalesInvoiceStock(db, 'sale', [{ itemId: 'item', qty: 3 }]);
  assert.equal(item.qtyOwned, 12);
  assert.equal(item.qtyOnHand, 5);
  assert.ok(stock().every(s => s.dimension === 'owned'));
  await syncSalesInvoiceStock(db, 'sale', [{ itemId: 'item', qty: 3 }]);
  assert.equal(item.qtyOwned, 12);
  await syncSalesInvoiceStock(db, 'sale', [], true);
  assert.equal(item.qtyOwned, 15);
  await syncPurchaseInvoiceStock(db, 'purchase', [], 1, true);
  assert.equal(item.qtyOwned, 5);
  assert.equal(item.qtyOnHand, 5);
});

test('stock ledger failures propagate so the document transaction can roll back', async () => {
  const { db } = stockDb();
  db.stockLedger.create = async () => { throw new Error('ledger unavailable'); };
  await assert.rejects(syncSalesInvoiceStock(db, 'sale', [{ itemId: 'item', qty: 1 }]), /ledger unavailable/);
});

test('weighted average costing retains precision and purchase deletion restores the previous cost', async () => {
  const { db, item } = stockDb();
  await syncPurchaseInvoiceStock(db, 'purchase', [{ itemId: 'item', qty: 10, unitPrice: 40 }], 1);
  assert.ok(Math.abs(item.qtyOwned * item.purchasePrice - 500) < 0.01);
  await syncPurchaseInvoiceStock(db, 'purchase', [], 1, true);
  assert.ok(Math.abs(item.purchasePrice - 20) < 0.01);
});

test('tax-inclusive purchase costs exclude recoverable input VAT', async () => {
  const { db, item } = stockDb();
  item.qtyOwned = 0; item.purchasePrice = 0;
  db.invoices.findUnique = async () => ({ docOptions: { amountsAreTaxInclusive: true } });
  await syncPurchaseInvoiceStock(db, 'purchase', [{ itemId: 'item', qty: 1, unitPrice: 116, totalAmount: 116, taxCode: 'VAT 16%' }], 1);
  assert.equal(item.purchasePrice, 100);
});

test('unrealized FX uses remaining AR/AP balances and the current rate; a stronger foreign currency is an AP loss', async () => {
  const db = {
    $executeRawUnsafe: async () => 0,
    $queryRawUnsafe: async sql => sql.includes('GROUP BY invoice_id') ? [{ invoiceId: 'purchase', amount: 30 }] : [],
    chartOfAccount: { findMany: async () => [] },
    invoice: { findMany: async () => [{ id: 'sale', reference: 'INV-1', currency: 'USD', exchangeRate: 20, grandTotal: 100, balanceDue: 40, customer: { name: 'Buyer' } }] },
    invoices: { findMany: async () => [{ id: 'purchase', reference: 'PI-1', currency: 'USD', exchangeRate: 20, grand_total: 100, suppliers: { name: 'Seller' } }] },
    debitNote: { findMany: async () => [{ amount: 10, status: 'Posted', docOptions: { purchaseInvoiceId: '12345678-1234-1234-1234-123456789012' } }] },
    exchangeRate: { findFirst: async query => { assert.equal(query.orderBy.date, 'desc'); return { rate: 25 }; } },
  };
  const rows = await unrealizedFxReport(db);
  assert.equal(rows[0].foreignBalance, 40);
  assert.equal(rows[0].gainLoss, 200);
  assert.equal(rows[0].isGain, true);
  assert.equal(rows[1].foreignBalance, 70);
  assert.equal(rows[1].gainLoss, 350);
  assert.equal(rows[1].isGain, false);
});

test('credit notes reverse VAT and cost, return stock once, and recompute invoice balance on repeated saves', async () => {
  const { db, item, journal } = stockDb();
  const note = { id: 'credit', reference: 'CN-1', status: 'Open', currency: 'USD', exchangeRate: 20, grandTotal: 116, customerId: 'customer', salesInvoiceId: 'sale', docOptions: { amountsAreTaxInclusive: false }, items: [{ itemId: 'item', qty: 1, unitPrice: 100, taxCode: 'VAT 16%' }] };
  const invoice = { id: 'sale', currency: 'USD', customerId: 'customer', grandTotal: 232, balanceDue: 232 };
  db.invoice = { findUnique: async () => ({ ...invoice }), update: async ({ data }) => Object.assign(invoice, data) };
  db.creditNote = { findMany: async () => [note] };
  db.$queryRawUnsafe = async () => [];
  await postCreditNote(db, note);
  assert.equal(item.qtyOwned, 6);
  assert.equal(item.qtyOnHand, 6);
  assert.equal(invoice.balanceDue, 116);
  assert.ok(journal.some(l => l.accountId === 'VAT_OUTPUT' || l.debit === 320));
  assert.equal(journal.reduce((s, l) => s + l.debit, 0), journal.reduce((s, l) => s + l.credit, 0));
  await postCreditNote(db, note);
  assert.equal(item.qtyOwned, 6);
  assert.equal(invoice.balanceDue, 116);
});

test('foreign supplier debit notes reverse inventory and input VAT at the document rate', async () => {
  const { db, journal } = stockDb();
  await postDebitNote(db, { id: 'debit', reference: 'DN-1', currency: 'USD', exchangeRate: 20, supplierId: 'supplier', amount: 116,
    docOptions: { amountsAreTaxInclusive: false }, items: [{ qty: 1, unitPrice: 100, taxCode: 'VAT 16%', account: 'Inventory on hand' }] });
  assert.equal(journal.reduce((sum, line) => sum + line.debit, 0), 2320);
  assert.ok(journal.some(line => line.credit === 320));
  assert.equal(journal.reduce((sum, line) => sum + line.credit, 0), 2320);
});
