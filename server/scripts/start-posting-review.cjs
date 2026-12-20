const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const bcrypt = require('bcryptjs');

async function main() {
  const manifest = JSON.parse(fs.readFileSync(process.argv[2]));
  if (!/^mahant_posting_review_\d+$/.test(manifest.reviewDatabase)) throw new Error('A prepared review database is required');
  const root = path.resolve(__dirname, '../..');
  const env = dotenv.parse(fs.readFileSync(path.join(root, 'server/.env')));
  const url = new URL(env.DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Local review databases only');
  url.pathname = `/${manifest.reviewDatabase}`;
  Object.assign(process.env, env, { DATABASE_URL: url.href, PORT: '3005' });
  const { default: app, prisma, pool } = require('../dist/index');
  await require('../dist/ledger').ensureAllocationTables(prisma);
  await require('../dist/hr').ensureHrTables(prisma);
  await require('../dist/payroll').ensurePayrollTables(prisma);
  await require('../dist/phase5').ensurePhase5Tables(prisma);
  const role = await prisma.roles.upsert({ where: { name: 'Admin' }, create: { name: 'Admin' }, update: {} });
  const password = 'Browser-review-fixture-only-2026';
  await prisma.profiles.upsert({ where: { email: 'browser-review@example.invalid' }, create: {
    email: 'browser-review@example.invalid', full_name: 'Browser Review', role_id: role.id, password_hash: await bcrypt.hash(password, 10),
  }, update: { password_hash: await bcrypt.hash(password, 10), role_id: role.id } });
  let bank = await prisma.chartOfAccount.findUnique({ where: { code: 'BROWSER-BANK' } });
  if (!bank) bank = await prisma.chartOfAccount.create({ data: {
    code: 'BROWSER-BANK', name: 'Browser Review Bank', accountType: 'Asset', currency: 'ZMW', isPaymentAccount: true,
    bankDetails: { bankName: 'Browser Fixture Bank', accountNumber: 'TEST-ACCOUNT-001', branch: 'Test branch', swift: 'TESTZMWZ' },
  } });
  let customer = await prisma.customer.findUnique({ where: { code: 'BROWSER-CUSTOMER' } });
  if (!customer) customer = await prisma.customer.create({ data: { code: 'BROWSER-CUSTOMER', name: 'Browser Review Customer', currency: 'ZMW' } });
  let employee = await prisma.employee.findUnique({ where: { code: 'BROWSER-EMPLOYEE' } });
  if (!employee) employee = await prisma.employee.create({ data: { code: 'BROWSER-EMPLOYEE', name: 'Browser Review Employee' } });
  const earning = await prisma.payslipItem.findFirst({ where: { itemType: 'earning' } });
  const server = await new Promise(resolve => { const s = app.listen(3005, '127.0.0.1', () => resolve(s)); });
  let slip = await prisma.payslip.findFirst({ where: { reference: 'BROWSER-PAYSLIP' } });
  if (!slip) {
    const response = await fetch('http://127.0.0.1:3005/api/payslips', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      date: new Date().toISOString().slice(0, 10), reference: 'BROWSER-PAYSLIP', employeeId: employee.id,
      lines: [{ lineType: 'earning', itemId: earning.id, units: 1, unitPrice: 321.45, amount: 321.45 }],
    }) });
    slip = await response.json();
    if (!response.ok) throw new Error(`Payslip fixture: ${slip.error}`);
  }
  const directory = path.join(root, 'artifacts/acceptance'); fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(directory, 'fixtures.json'), JSON.stringify({
    reviewDatabase: manifest.reviewDatabase, bankId: bank.id, customerId: customer.id, payslipId: slip.id,
    receiptId: (await prisma.receipt.findFirst())?.id, paymentId: (await prisma.payment.findFirst())?.id,
    itemId: (await prisma.item.findFirst())?.id,
  }, null, 2), { mode: 0o600 });
  console.log('Review API ready on http://127.0.0.1:3005 (copied database only)');
  const stop = async () => { await new Promise(resolve => server.close(resolve)); await prisma.$disconnect(); await pool.end(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
main().catch(error => { console.error(error.message); process.exit(1); });
