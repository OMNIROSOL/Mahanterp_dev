DO $$ BEGIN
  IF current_database() <> 'posting_migration_check' THEN RAISE EXCEPTION 'Disposable database required'; END IF;
  IF (SELECT qty_owned FROM master.items WHERE item_code = 'MIGRATION') <> 17 THEN RAISE EXCEPTION 'Ownership migration failed'; END IF;
  IF (SELECT qty_on_hand FROM master.items WHERE item_code = 'MIGRATION') <> 11 THEN RAISE EXCEPTION 'Physical migration failed'; END IF;
  IF (SELECT SUM(qty_change) FROM inventory.stock_ledger WHERE item_id = '11111111-1111-1111-1111-111111111111' AND dimension <> 'owned') <> 11 THEN RAISE EXCEPTION 'Location ledger migration failed'; END IF;
  IF (SELECT qty_owned FROM master.items WHERE item_code = 'LEGACY') <> 5 THEN RAISE EXCEPTION 'Legacy receipt changed ownership'; END IF;
  IF (SELECT SUM(qty_change) FROM inventory.stock_ledger WHERE item_id = '33333333-3333-3333-3333-333333333333' AND dimension <> 'physical') <> 5 THEN RAISE EXCEPTION 'Legacy opening ownership not recorded'; END IF;
END $$;
SELECT 'Migration checks passed' AS result;
