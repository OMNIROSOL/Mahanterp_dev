-- This fixture may run only in the disposable migration-check database.
DO $$ BEGIN
  IF current_database() <> 'posting_migration_check' THEN RAISE EXCEPTION 'Disposable database required'; END IF;
END $$;
INSERT INTO master.items (id, item_code, item_name, qty_on_hand, purchase_price)
VALUES ('11111111-1111-1111-1111-111111111111', 'MIGRATION', 'Migration fixture', 21, 20);
INSERT INTO inventory.locations (id, name) VALUES ('22222222-2222-2222-2222-222222222222', 'Migration warehouse');
INSERT INTO inventory.stock_ledger (item_id, location_id, qty_change, transaction_type) VALUES
('11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222', 10, 'Purchase Invoice'),
('11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222', 6, 'GRN'),
('11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222', -2, 'Delivery Note');
INSERT INTO master.items (id, item_code, item_name, qty_on_hand, purchase_price)
VALUES ('33333333-3333-3333-3333-333333333333', 'LEGACY', 'Legacy custody fixture', 8, 20);
INSERT INTO inventory.stock_ledger (item_id, location_id, qty_change, transaction_type) VALUES
('33333333-3333-3333-3333-333333333333', '22222222-2222-2222-2222-222222222222', 5, 'Opening Balance'),
('33333333-3333-3333-3333-333333333333', '22222222-2222-2222-2222-222222222222', 3, 'Goods Received');
