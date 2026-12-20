-- Apply once before starting the updated server. No trial data is deleted.
BEGIN;
CREATE TABLE IF NOT EXISTS master.system_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now());
INSERT INTO inventory.locations (name) VALUES ('Main Warehouse') ON CONFLICT (name) DO NOTHING;
ALTER TABLE master.items ALTER COLUMN purchase_price TYPE DECIMAL(18,6);
ALTER TABLE inventory.inventory_unit_costs ALTER COLUMN unit_cost TYPE DECIMAL(18,6);
ALTER TABLE master.items ADD COLUMN qty_owned DECIMAL(15,4) NOT NULL DEFAULT 0;
ALTER TABLE inventory.stock_ledger ADD COLUMN dimension TEXT NOT NULL DEFAULT 'physical';
ALTER TABLE inventory.stock_ledger ADD COLUMN unit_cost_base DECIMAL(18,6);
ALTER TABLE purchase.goods_received_notes ADD COLUMN IF NOT EXISTS purchase_invoice_id UUID;

-- Preserve opening quantities while removing invoice movements from physical stock.
-- Receipt/delivery and transfer movements affect custody, not ownership.
UPDATE master.items i SET qty_owned = COALESCE(i.qty_on_hand, 0) - COALESCE((
  SELECT SUM(s.qty_change) FROM inventory.stock_ledger s WHERE s.item_id = i.id
  AND s.transaction_type IN ('GRN', 'Goods Received', 'Delivery Note', 'Transfer Out', 'Transfer In')
), 0);
UPDATE master.items i SET qty_on_hand = COALESCE(i.qty_on_hand, 0) - COALESCE((
  SELECT SUM(s.qty_change) FROM inventory.stock_ledger s WHERE s.item_id = i.id
  AND s.transaction_type IN ('Purchase Invoice', 'Sales Invoice')
), 0);
UPDATE inventory.stock_ledger SET dimension = 'owned'
WHERE transaction_type IN ('Purchase Invoice', 'Sales Invoice');
UPDATE inventory.stock_ledger SET dimension = 'both'
WHERE transaction_type IN ('Opening Balance', 'Credit Note', 'Debit Note', 'Write-Off', 'System Adjustment');
-- Legacy opening quantities without a ledger location are assigned to Main Warehouse.
INSERT INTO inventory.stock_ledger (item_id, location_id, qty_change, transaction_type, dimension)
SELECT i.id, l.id, COALESCE(i.qty_on_hand, 0) - COALESCE((
  SELECT SUM(s.qty_change) FROM inventory.stock_ledger s WHERE s.item_id = i.id AND s.dimension <> 'owned'
), 0), 'Opening Balance', 'both'
FROM master.items i CROSS JOIN inventory.locations l
WHERE l.name = 'Main Warehouse' AND ABS(COALESCE(i.qty_on_hand, 0) - COALESCE((
  SELECT SUM(s.qty_change) FROM inventory.stock_ledger s WHERE s.item_id = i.id AND s.dimension <> 'owned'
), 0)) > 0.00001;
UPDATE inventory.stock_ledger s SET unit_cost_base = COALESCE((
  SELECT SUM(l.qty * l.unit_price * COALESCE(i.exchange_rate, 1)) / NULLIF(SUM(l.qty), 0)
  FROM purchase.purchase_invoice_items l JOIN purchase.invoices i ON i.id = l.invoice_id
  WHERE l.invoice_id = s.source_document_id AND l.item_id = s.item_id
), (SELECT purchase_price FROM master.items WHERE id = s.item_id))
WHERE s.transaction_type = 'Purchase Invoice';

CREATE TABLE IF NOT EXISTS finance.journal_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), reference TEXT UNIQUE NOT NULL,
  date DATE NOT NULL DEFAULT CURRENT_DATE, description TEXT,
  currency TEXT DEFAULT 'ZMW', exchange_rate DECIMAL(15,6) DEFAULT 1,
  total_debit DECIMAL(15,2) DEFAULT 0, total_credit DECIMAL(15,2) DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS finance.journal_entry_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id UUID NOT NULL REFERENCES finance.journal_entries(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES finance.chart_of_accounts(id),
  description TEXT, debit DECIMAL(15,2) DEFAULT 0, credit DECIMAL(15,2) DEFAULT 0,
  foreign_debit DECIMAL(15,2) DEFAULT 0, foreign_credit DECIMAL(15,2) DEFAULT 0,
  currency TEXT DEFAULT 'ZMW', exchange_rate DECIMAL(15,6) DEFAULT 1
);
ALTER TABLE finance.journal_entry_lines ADD COLUMN IF NOT EXISTS customer_id UUID;
ALTER TABLE finance.journal_entry_lines ADD COLUMN IF NOT EXISTS supplier_id UUID;
ALTER TABLE finance.ledger_entries ADD COLUMN IF NOT EXISTS customer_id UUID;
ALTER TABLE finance.ledger_entries ADD COLUMN IF NOT EXISTS supplier_id UUID;
ALTER TABLE finance.chart_of_accounts ADD COLUMN IF NOT EXISTS bank_details JSONB;
INSERT INTO finance.chart_of_accounts (code, name, account_type, is_payment_account, currency)
SELECT seed.code, seed.name, seed.account_type, seed.payment, 'ZMW' FROM (VALUES
  ('1000', 'Cash on hand', 'Asset', true),
  ('1500', 'Fixed assets', 'Asset', false),
  ('3000', 'Capital', 'Equity', false),
  ('3100', 'Retained earnings', 'Equity', false),
  ('6200', 'Rent', 'Expense', false),
  ('6210', 'Utilities', 'Expense', false),
  ('6220', 'Office expenses', 'Expense', false)
) AS seed(code, name, account_type, payment)
WHERE NOT EXISTS (SELECT 1 FROM finance.chart_of_accounts a WHERE a.code = seed.code OR lower(a.name) = lower(seed.name));
COMMIT;
