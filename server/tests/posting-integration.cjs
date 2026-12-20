// Run only against the isolated, disposable database described in POSTING_FIXES.md.
const test = require('node:test');
const assert = require('node:assert/strict');
if (!/^postgresql:\/\/[^@]+@127\.0\.0\.1:55439\/postgres$/.test(process.env.POSTING_TEST_DB_URL || '')) {
  throw new Error('Set POSTING_TEST_DB_URL to the disposable localhost:55439/postgres database');
}
process.env.DATABASE_URL = process.env.POSTING_TEST_DB_URL;
const request = require('supertest');
const { default: app, prisma, pool } = require('../dist/index');
const { ensureAllocationTables } = require('../dist/ledger');
const { ensurePhase5Tables } = require('../dist/phase5');
let supplier, customer, item, bank, purchase, sale;
const today = new Date().toISOString().slice(0, 10);
async function post(path, body) {
  const res = await request(app).post(path).send(body);
  assert.ok(res.status < 300, `${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}
test.before(async () => {
  await ensureAllocationTables(prisma);
  await ensurePhase5Tables(prisma);
  await prisma.$executeRawUnsafe(`DELETE FROM master.system_settings WHERE key = 'posting_preferences'`);
  const suffix = Date.now();
  supplier = await prisma.suppliers.create({ data: { code: `SUP-${suffix}`, name: `Supplier ${suffix}`, currency: 'USD' } });
  customer = await prisma.customer.create({ data: { code: `CUS-${suffix}`, name: `Customer ${suffix}`, currency: 'USD' } });
  item = await prisma.item.create({ data: { itemCode: `SKU-${suffix}`, itemName: 'Posting integration item', qtyOwned: 0, qtyOnHand: 0 } });
  await prisma.location.upsert({ where: { name: 'Main Warehouse' }, create: { name: 'Main Warehouse' }, update: {} });
  bank = await prisma.chartOfAccount.create({ data: { code: `BANK-${suffix}`, name: `Bank ${suffix}`, accountType: 'Asset', isPaymentAccount: true, currency: 'ZMW' } });
});
test.after(async () => { await prisma.$disconnect(); await pool.end(); });

test('purchase -> partial GRN -> sales -> delivery -> returns -> landed cost and reports', async () => {
  purchase = await post('/api/purchase-invoices', { supplierId: supplier.id, issueDate: today, currency: 'USD', exchangeRate: 20, grandTotal: 100, items: [{ itemId: item.id, qty: 10, unitPrice: 10, totalAmount: 100, taxCode: 'No tax' }] });
  let stock = await prisma.item.findUnique({ where: { id: item.id } });
  assert.equal(Number(stock.qtyOwned), 10);
  assert.equal(Number(stock.qtyOnHand), 0);
  const receipt = await post('/api/goods-received-notes', { supplierId: supplier.id, purchaseInvoiceId: purchase.id, reference: `GRN-${Date.now()}`, inventoryLocation: 'Main Warehouse', items: [{ itemId: item.id, qty: 6 }] });
  for (let i = 0; i < 2; i++) {
    const approved = await request(app).patch(`/api/goods-received-notes/${receipt.id}/approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
  }
  stock = await prisma.item.findUnique({ where: { id: item.id } });
  assert.equal(Number(stock.qtyOwned), 10);
  assert.equal(Number(stock.qtyOnHand), 6);
  assert.equal(await prisma.ledgerEntry.count({ where: { source_document_id: receipt.id } }), 0);
  sale = await post('/api/invoices', { customerId: customer.id, reference: `INV-${Date.now()}`, issueDate: today, currency: 'USD', exchangeRate: 20, grandTotal: 40, balanceDue: 40, items: [{ itemId: item.id, qty: 2, unitPrice: 20, totalAmount: 40, taxCode: 'No tax' }] });
  stock = await prisma.item.findUnique({ where: { id: item.id } });
  assert.equal(Number(stock.qtyOwned), 8);
  assert.equal(Number(stock.qtyOnHand), 6);
  const dn = await post('/api/delivery-notes', { customerId: customer.id, reference: `DEL-${Date.now()}`, invoiceNumber: sale.reference, inventoryLocation: 'Main Warehouse', status: 'Delivered', items: [{ itemId: item.id, qty: 2 }] });
  stock = await prisma.item.findUnique({ where: { id: item.id } });
  assert.equal(Number(stock.qtyOwned), 8);
  assert.equal(Number(stock.qtyOnHand), 4);
  assert.equal(await prisma.ledgerEntry.count({ where: { source_document_id: dn.id } }), 0);
  const debit = await post('/api/debit-notes', { supplierId: supplier.id, issueDate: today, currency: 'USD', exchangeRate: 20, amount: 10, status: 'Posted', docOptions: { purchaseInvoiceId: purchase.id }, items: [{ itemId: item.id, qty: 1, unitPrice: 10, totalAmount: 10, account: 'Inventory on hand', taxCode: 'No tax' }] });
  const lines = await prisma.ledgerEntry.findMany({ where: { source_document_id: debit.id } });
  assert.equal(lines.reduce((sum, l) => sum + Number(l.debit), 0), 200);
  const bills = await request(app).get(`/api/suppliers/${supplier.id}/invoices`);
  assert.equal(bills.body.find(b => b.id === purchase.id).balanceDue, 90);
  const credit = await post('/api/credit-notes', { customerId: customer.id, salesInvoiceId: sale.id, issueDate: today, currency: 'USD', exchangeRate: 20, grandTotal: 20, items: [{ itemId: item.id, qty: 1, unitPrice: 20, totalAmount: 20, taxCode: 'No tax' }], options: { amountsAreTaxInclusive: false } });
  const repeatedCredit = await request(app).put(`/api/credit-notes/${credit.id}`).send({ reference: credit.reference, customerId: customer.id, salesInvoiceId: sale.id, issueDate: today, currency: 'USD', exchangeRate: 20, grandTotal: 20, status: 'Open', items: [{ itemId: item.id, qty: 1, unitPrice: 20, totalAmount: 20, taxCode: 'No tax' }], options: { amountsAreTaxInclusive: false } });
  assert.equal(repeatedCredit.status, 200, JSON.stringify(repeatedCredit.body));
  const invoice = await prisma.invoice.findUnique({ where: { id: sale.id } });
  assert.equal(Number(invoice.balanceDue), 20);
  stock = await prisma.item.findUnique({ where: { id: item.id } });
  const before = Number(stock.purchasePrice);
  const costing = { purchaseInvoiceId: purchase.id, expenses: { exchangeRate: 20 }, items: [{ itemId: item.id, receivedQty: 10, purchaseCost: 2000, landedCost: 2080, costPerUnit: 208 }] };
  await post('/api/procurement/save-landed-costs', costing);
  const costed = await prisma.item.findUnique({ where: { id: item.id } });
  assert.equal(Number(costed.purchasePrice), before + 80 / Number(stock.qtyOwned));
  await post('/api/procurement/save-landed-costs', costing);
  const costedAgain = await prisma.item.findUnique({ where: { id: item.id } });
  assert.equal(Number(costedAgain.purchasePrice), Number(costed.purchasePrice));
  const list = await request(app).get('/api/items');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const listed = list.body.find(i => i.id === item.id);
  assert.equal(listed.qtyToDeliver, 0);
  assert.equal(listed.qtyToReceive, 4);
  const valuation = await request(app).get('/api/reports/inventory-value-summary');
  assert.equal(valuation.status, 200, JSON.stringify(valuation.body));
  assert.equal(valuation.body.rows.find(r => r.id === item.id).totalValue, Number(costedAgain.qtyOwned) * Number(costedAgain.purchasePrice));
  for (const report of ['general-ledger-transactions', 'tax-transactions', 'realized-fx', 'profit-loss', 'balance-sheet', 'inventory-by-location', 'employee-statements', 'sales-by-custom-field']) {
    const response = await request(app).get(`/api/reports/posting/${report}`).query({ field: 'region' });
    assert.equal(response.status, 200, `${report}: ${JSON.stringify(response.body)}`);
    assert.ok(Array.isArray(response.body.rows));
  }
  const ledger = await request(app).get(`/api/items/${item.id}/transactions`);
  assert.ok(ledger.body.every(l => l.reference));
});

test('purchase order approval has no GL effect and partial receipts preserve outstanding quantities', async () => {
  const order = await post('/api/purchase-orders', { reference: `PO-${Date.now()}`, supplierId: supplier.id, currency: 'USD', exchangeRate: 20, orderDate: today, amount: 50, status: 'Open', items: [{ itemId: item.id, qty: 5, unitPrice: 10, totalAmount: 50, taxCode: 'No tax' }] });
  const before = await prisma.invoices.count();
  const approved = await request(app).patch(`/api/purchase-orders/${order.id}`).send({ status: 'Approved' });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(await prisma.invoices.count(), before);
  assert.equal(await prisma.ledgerEntry.count({ where: { source_document_id: order.id } }), 0);
  const grn = await post('/api/goods-received-notes', { reference: `GRN-PO-${Date.now()}`, supplierId: supplier.id, purchaseOrderId: order.id, inventoryLocation: 'Main Warehouse', items: [{ itemId: item.id, qty: 2 }] });
  assert.equal((await prisma.purchaseOrder.findUnique({ where: { id: order.id } })).status, 'Approved');
  const receipt = await request(app).patch(`/api/goods-received-notes/${grn.id}/approve`);
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.equal((await prisma.purchaseOrder.findUnique({ where: { id: order.id } })).status, 'Partially Received');
  await post('/api/purchase-invoices', { supplierId: supplier.id, issueDate: today, currency: 'USD', exchangeRate: 20, grandTotal: 50, docOptions: { purchaseOrderId: order.id }, items: [{ itemId: item.id, qty: 5, unitPrice: 10, totalAmount: 50, taxCode: 'No tax' }] });
  const orders = await request(app).get('/api/purchase-orders');
  assert.equal(orders.status, 200, JSON.stringify(orders.body));
  const updated = orders.body.find(o => o.id === order.id);
  assert.equal(updated.qtyToReceive, 3);
  assert.equal(updated.qtyToInvoice, 0);
  assert.equal(updated.status, 'Invoiced');
});

test('journal parties, numbering, custom fields, recurring drafts and bank rules work together', async () => {
  const preferences = { series: { payment: { prefix: 'PTEST', digits: 6, startAt: 50 } },
    customFields: [{ name: 'Region', documentType: 'invoice', required: true }],
    recurring: [{ documentType: 'invoice', sourceId: sale.id, months: 1, nextDate: today, enabled: true }] };
  const saved = await request(app).put('/api/settings/posting').send(preferences);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const invalid = await request(app).post('/api/invoices').send({ customerId: customer.id, issueDate: today });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /Region is required/);
  const before = await prisma.item.findUnique({ where: { id: item.id } });
  const run = await post('/api/settings/posting/recurring/run', {});
  assert.equal(run.created.length, 1);
  const draft = await prisma.invoice.findUnique({ where: { id: run.created[0].id } });
  assert.equal(draft.status, 'Draft');
  assert.equal(await prisma.ledgerEntry.count({ where: { source_document_id: draft.id } }), 0);
  const after = await prisma.item.findUnique({ where: { id: item.id } });
  assert.equal(Number(after.qtyOwned), Number(before.qtyOwned));
  assert.equal((await post('/api/settings/posting/recurring/run', {})).created.length, 0);
  const ar = await prisma.chartOfAccount.findFirst({ where: { code: '1100' } });
  const lines = [{ accountId: ar.id, customerId: customer.id, currency: 'USD', exchangeRate: 20, debit: 25 }, { accountId: bank.id, currency: 'ZMW', credit: 500 }];
  const missing = await request(app).post('/api/journal-entries').send({ date: today, lines: [{ ...lines[0], customerId: undefined }, lines[1]] });
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
  const journal = await post('/api/journal-entries', { date: today, lines });
  assert.equal(Number(journal.totalDebit), 500);
  const customers = await request(app).get('/api/customers');
  assert.equal(customers.status, 200, JSON.stringify(customers.body));
  assert.equal(customers.body.find(c => c.id === customer.id).balance, 45);
  const statement = await request(app).get(`/api/customers/${customer.id}/statement`);
  assert.equal(statement.status, 200, JSON.stringify(statement.body));
  assert.ok(statement.body.transactions.some(t => t.transactionType === 'Journal Entry'));
  const account = await prisma.chartOfAccount.create({ data: { code: `FEES-${Date.now()}`, name: `Test fees ${Date.now()}`, accountType: 'Expense' } });
  const rulePattern = `integration-rule-${Date.now()}`;
  await post('/api/bank-rules', { pattern: rulePattern, accountName: account.name, targetType: 'Payment' });
  const statements = await prisma.$queryRawUnsafe(`INSERT INTO finance.bank_statements (account_name, file_name) VALUES ($1, 'test.csv') RETURNING id`, bank.name);
  const statementLines = await prisma.$queryRawUnsafe(`INSERT INTO finance.bank_statement_lines (statement_id, line_date, description, amount) VALUES ($1::uuid, CURRENT_DATE, $2, -50) RETURNING id`, statements[0].id, rulePattern);
  const payment = await post(`/api/bank-statement-lines/${statementLines[0].id}/create`, {});
  assert.match(payment.document.reference, /^PTEST-\d{6}$/);
  const posted = await prisma.ledgerEntry.findMany({ where: { source_document_id: payment.document.id } });
  assert.ok(posted.some(l => l.accountId === account.id && Number(l.debit) === 50));
  const repeated = await request(app).post(`/api/bank-statement-lines/${statementLines[0].id}/create`).send({});
  assert.equal(repeated.status, 400);
  const bankUpdate = await request(app).put(`/api/bank-accounts/${bank.id}`).send({ bankDetails: { accountNumber: 'TEST-123', bankName: 'Test bank' } });
  assert.equal(bankUpdate.status, 200, JSON.stringify(bankUpdate.body));
  assert.equal(bankUpdate.body.bankDetails.accountNumber, 'TEST-123');
  await request(app).put('/api/settings/posting').send({ series: {}, customFields: [], recurring: [] });
});

test('new opening quantities appear in the location and item ledgers', async () => {
  const opened = await post('/api/items', { itemCode: `OPEN-${Date.now()}`, itemName: 'Opening stock fixture', qtyOnHand: 5, purchasePrice: 10 });
  assert.equal(Number(opened.qtyOwned), 5);
  const locations = await request(app).get(`/api/items/${opened.id}/locations`);
  assert.equal(locations.status, 200, JSON.stringify(locations.body));
  assert.equal(locations.body.reduce((sum, row) => sum + row.qty, 0), 5);
  const ledger = await request(app).get(`/api/items/${opened.id}/transactions`);
  assert.equal(ledger.status, 200);
  assert.equal(ledger.body[0].dimension, 'both');
  assert.equal(ledger.body[0].reference, 'Opening Balance');
});
