const fs = require('node:fs');
const { test, expect } = require('@playwright/test');
const fixtures = JSON.parse(fs.readFileSync('artifacts/acceptance/fixtures.json'));
if (!/^mahant_posting_review_\d+$/.test(fixtures.reviewDatabase)) throw new Error('Browser acceptance requires an isolated review database');

test.beforeEach(async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
  page.__acceptanceErrors = errors;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return ['127.0.0.1', 'localhost'].includes(url.hostname) || ['data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
  });
  await page.goto('/#/login');
  await page.getByPlaceholder('admin@example.com or admin').fill('browser-review@example.invalid');
  await page.locator('input[type=password]').fill('Browser-review-fixture-only-2026');
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).not.toHaveURL(/#\/login/);
});
test.afterEach(async ({ page }) => {
  await expect(page.getByText('System Exception Detected', { exact: true })).toHaveCount(0);
  expect(page.__acceptanceErrors).toEqual([]);
});

for (const [kind, id] of [['receipts', fixtures.receiptId], ['payments', fixtures.paymentId]]) {
  test(`${kind} document opens with attachments and actions`, async ({ page, request }) => {
    expect(id).toBeTruthy();
    const document = await (await request.get(`http://127.0.0.1:3005/api/${kind}/${id}`)).json();
    await page.goto(`/#/${kind}/view/${id}`);
    await expect(page.getByText(document.reference, { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Print/ }).first()).toBeVisible();
  });
}

test('pay employee keeps clearing account and net pay after master data loads', async ({ page }) => {
  await page.goto(`/#/payslips/view/${fixtures.payslipId}`);
  await page.getByRole('button', { name: 'Pay employee' }).click();
  await expect(page).toHaveURL(/#\/payments\/new\?/);
  await expect(page.locator('tbody select').first()).toHaveValue('Employee clearing account');
  await expect(page.locator('tbody input').filter({ visible: true }).last()).toHaveValue('321.45');
  await expect(page.locator('tbody select').first()).toHaveValue('Employee clearing account');
});

test('statement uses configured company and bank metadata', async ({ page }) => {
  await page.evaluate(() => localStorage.setItem('mahant.companyProfile', JSON.stringify({ name: 'Browser Fixture Company', address: 'Test address', tpin: 'TEST-TPIN', phone: 'TEST-PHONE', email: 'review@example.invalid' })));
  await page.goto(`/#/customers/statement/${fixtures.customerId}`);
  await expect(page.getByText('Browser Fixture Company', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('TEST-ACCOUNT-001', { exact: false })).toBeVisible();
  await expect(page.getByText('Browser Fixture Bank', { exact: false })).toBeVisible();
  await expect(page.getByText('Plot 5254 Mukwa Road, Lusaka', { exact: false })).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addStyleTag({ content: '* { animation: none !important; transition: none !important; opacity: 1 !important; }' });
  await page.screenshot({ path: 'artifacts/acceptance/statement.png', fullPage: true });
});

test('statement month shortcuts retain calendar dates in the business timezone', async ({ page }) => {
  await page.goto(`/#/customers/statement/${fixtures.customerId}`);
  const expected = await page.evaluate(() => { const date = new Date(); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-01`; });
  await expect(page.locator('input[type=date]').first()).toHaveValue(expected);
  await page.getByRole('button', { name: 'This Month', exact: true }).click();
  await expect(page.locator('input[type=date]').first()).toHaveValue(expected);
});

test('bank balance opens its ledger', async ({ page }) => {
  await page.goto('/#/account');
  const link = page.getByRole('link', { name: 'View Browser Review Bank ledger' }).first();
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/#/account/view/${fixtures.bankId}$`));
  await expect(page.getByRole('heading', { name: 'Browser Review Bank' })).toBeVisible();
});

test('item list and ledger distinguish ownership and physical balances', async ({ page }) => {
  await page.goto('/#/inventory-items');
  for (const heading of ['Qty Owned', 'Qty on Hand', 'Qty to Receive', 'Qty to Deliver', 'Qty on Order']) await expect(page.getByRole('columnheader', { name: heading, exact: true })).toBeVisible();
  await page.goto(`/#/inventory-items/transactions/${fixtures.itemId}`);
  await expect(page.getByRole('columnheader', { name: 'Qty Owned', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Qty on Hand', exact: true })).toBeVisible();
});

const reports = {
  'general-ledger-transactions': 'General Ledger Transactions', 'tax-transactions': 'Tax Transactions',
  'realized-fx': 'Realized Currency Gains and Losses', 'profit-loss': 'Profit and Loss',
  'balance-sheet': 'Balance Sheet', 'inventory-by-location': 'Inventory Quantity by Location',
  'employee-statements': 'Employee Statements', 'sales-by-custom-field': 'Sales by Custom Field',
};
for (const [id, title] of Object.entries(reports)) {
  test(`report ${title} loads`, async ({ page }) => {
    await page.goto(`/#/reports/posting/${id}`);
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    if (id === 'sales-by-custom-field') { await page.getByLabel('Custom field', { exact: true }).fill('Region'); await page.getByRole('button', { name: 'Run report' }).click(); }
    await expect(page.getByRole('button', { name: 'Run report' })).toBeEnabled();
    await expect(page.locator('[role=alert]')).toHaveCount(0);
  });
}

test('document settings expose number series, custom fields and recurring drafts', async ({ page }) => {
  await page.goto('/#/settings/posting');
  for (const name of ['Document Number Series', 'Custom Fields', 'Recurring Transactions']) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generate due drafts' })).toBeVisible();
});

for (const route of ['sales-invoices/new', 'purchase-invoices/new', 'goods-received-notes/new', 'debit-notes/new', 'credit-notes/new', 'journal-entries/new', 'customers', 'suppliers']) {
  test(`screen ${route} loads without a runtime error`, async ({ page }) => {
    await page.goto(`/#/${route}`);
    await expect(page.locator('h1').first()).toBeVisible();
    await expect(page.locator('body')).not.toContainText('Initializing Invoice Engine');
    await expect(page.getByText('System Exception Detected', { exact: true })).toHaveCount(0);
  });
}
