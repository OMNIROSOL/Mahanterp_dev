const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const dotenv = require('dotenv');

const number = value => Number(value || 0);
function summarizeAudit(data) {
  const findings = [];
  for (const row of data.items) {
    if (Math.abs(number(row.unrecordedQuantity)) > 0.0001) findings.push({ type: 'unrecorded-opening-or-movement', itemCode: row.itemCode, quantity: number(row.unrecordedQuantity), action: 'Verify opening quantities and missing movements before correcting balances.' });
    if (row.quantityOwned != null && Math.abs(number(row.quantityOwned) - number(row.ledgerOwned)) > 0.0001) findings.push({ type: 'ownership-ledger-mismatch', itemCode: row.itemCode, stored: number(row.quantityOwned), ledger: number(row.ledgerOwned), action: 'Reconcile ownership movements without changing physical custody.' });
  }
  for (const row of data.missingStockDocuments) findings.push({ type: 'missing-invoice-stock-entry', ...row, action: 'Verify the invoice and opening balance before rebuilding its ownership entry.' });
  for (const row of data.unpostedDocuments) findings.push({ type: 'missing-document-journal', ...row, action: 'Verify the document before posting its journal.' });
  for (const row of data.legacyCosts) findings.push({ type: 'legacy-landed-cost', id: row.id, itemCode: row.itemCode, additionalCost: number(row.landedCost) - number(row.purchaseCost), appliedUnitCost: number(row.costPerUnit), action: 'Supply a verified opening inventory value and reconcile subsequent movements; do not infer it from the overwritten average cost.' });
  return { status: findings.length ? 'review_required' : 'consistent', findings, correctionsApplied: false };
}

async function audit(client) {
  await client.query('BEGIN READ ONLY');
  try {
    const migrated = (await client.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='master' AND table_name='items' AND column_name='qty_owned'`)).rowCount > 0;
    const owned = migrated ? 'i.qty_owned' : 'NULL::numeric';
    const ledgerOwned = migrated ? `(SELECT COALESCE(SUM(s.qty_change),0) FROM inventory.stock_ledger s WHERE s.item_id=i.id AND s.dimension<>'physical')` : 'NULL::numeric';
    const items = (await client.query(`SELECT i.id, i.item_code AS "itemCode", i.qty_on_hand AS "quantityOnHand", ${owned} AS "quantityOwned", ${ledgerOwned} AS "ledgerOwned", i.purchase_price AS "averageCost",
      i.qty_on_hand - COALESCE((SELECT SUM(s.qty_change) FROM inventory.stock_ledger s WHERE s.item_id=i.id ${migrated ? "AND s.dimension<>'owned'" : ''}),0) AS "unrecordedQuantity",
      COALESCE((SELECT SUM(s.qty_change) FROM inventory.stock_ledger s WHERE s.item_id=i.id AND s.transaction_type='Opening Balance'),0) AS "recordedOpeningQuantity",
      COALESCE((SELECT SUM(l.qty) FROM purchase.purchase_invoice_items l JOIN purchase.invoices p ON p.id=l.invoice_id WHERE l.item_id=i.id AND p.status NOT IN ('Draft','Cancelled','Void')),0) AS "purchasedQuantity",
      COALESCE((SELECT SUM(l.qty) FROM sales.invoice_items l JOIN sales.invoices p ON p.id=l.invoice_id WHERE l.item_id=i.id AND p.status NOT IN ('Draft','Cancelled','Void')),0) AS "soldQuantity"
      FROM master.items i ORDER BY i.item_code`)).rows;
    const missingStockDocuments = (await client.query(`SELECT 'purchase-invoice' AS type, p.id, p.reference FROM purchase.invoices p WHERE p.status NOT IN ('Draft','Cancelled','Void') AND EXISTS (SELECT 1 FROM purchase.purchase_invoice_items l WHERE l.invoice_id=p.id AND l.item_id IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM inventory.stock_ledger s WHERE s.source_document_id=p.id AND s.transaction_type='Purchase Invoice')
      UNION ALL SELECT 'sales-invoice',p.id,p.reference FROM sales.invoices p WHERE p.status NOT IN ('Draft','Cancelled','Void') AND EXISTS (SELECT 1 FROM sales.invoice_items l WHERE l.invoice_id=p.id) AND NOT EXISTS (SELECT 1 FROM inventory.stock_ledger s WHERE s.source_document_id=p.id AND s.transaction_type='Sales Invoice') ORDER BY type,reference`)).rows;
    const unpostedDocuments = (await client.query(`SELECT 'purchase-invoice' AS type,p.id,p.reference FROM purchase.invoices p WHERE p.status NOT IN ('Draft','Cancelled','Void') AND NOT EXISTS (SELECT 1 FROM finance.ledger_entries l WHERE l.source_document_id=p.id)
      UNION ALL SELECT 'sales-invoice',p.id,p.reference FROM sales.invoices p WHERE p.status NOT IN ('Draft','Cancelled','Void') AND NOT EXISTS (SELECT 1 FROM finance.ledger_entries l WHERE l.source_document_id=p.id) ORDER BY type,reference`)).rows;
    const legacyCosts = (await client.query(`SELECT c.id,i.item_code AS "itemCode",c.purchase_cost AS "purchaseCost",c.landed_cost AS "landedCost",c.cost_per_unit AS "costPerUnit" FROM purchase.procurement_costing c LEFT JOIN master.items i ON i.id=c.item_id WHERE COALESCE(c.costing_meta->>'postingVersion','') <> '1'`)).rows;
    const totals = (await client.query(`SELECT COALESCE(SUM(debit),0) AS debit,COALESCE(SUM(credit),0) AS credit FROM finance.ledger_entries`)).rows[0];
    const data = { migrated, items, missingStockDocuments, unpostedDocuments, legacyCosts, totals };
    return { ...data, ...summarizeAudit(data) };
  } finally { await client.query('ROLLBACK'); }
}

async function main() {
  const root = path.resolve(__dirname, '../..');
  const url = new URL(dotenv.parse(fs.readFileSync(path.join(root, 'server/.env'))).DATABASE_URL);
  const manifestFile = process.argv[2];
  if (manifestFile) {
    const manifest = JSON.parse(fs.readFileSync(manifestFile));
    if (!/^mahant_posting_review_\d+$/.test(manifest.reviewDatabase)) throw new Error('Review database manifest required');
    url.pathname = `/${manifest.reviewDatabase}`;
  }
  const client = new Client({ connectionString: url.href });
  try {
    await client.connect();
    const report = { generatedAt: new Date().toISOString(), database: url.pathname.slice(1), readOnly: true, ...await audit(client) };
    const directory = path.join(root, 'artifacts/acceptance'); fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const reportFile = path.join(directory, manifestFile ? 'review-reconciliation.json' : 'source-reconciliation.json');
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ reportFile, status: report.status, itemCount: report.items.length, missingStockDocuments: report.missingStockDocuments.length, unpostedDocuments: report.unpostedDocuments.length, legacyCosts: report.legacyCosts.length, correctionsApplied: false }, null, 2));
  } finally { await client.end(); }
}
module.exports = { summarizeAudit, audit };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
