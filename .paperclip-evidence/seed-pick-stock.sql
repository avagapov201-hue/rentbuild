-- Disposable rentbuild_test only. Synthetic pick stock for FBS-PICK-001.
INSERT INTO stock_balances (sku_id, location_id, qty) VALUES
  ('44444444-4444-4444-8444-444444444444', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 6),
  ('45454545-4545-4545-8545-454545454545', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 4)
ON CONFLICT (sku_id, location_id) DO UPDATE SET qty = EXCLUDED.qty;

INSERT INTO stock_lots (id, sku_id, location_id, lot_code, expires_on, quality, qty) VALUES
  ('b1111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-444444444444', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'LOT-PICK-001', '2027-01-01', 'good', 6),
  ('b2222222-2222-4222-8222-222222222222', '45454545-4545-4545-8545-454545454545', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'LOT-PICK-002', '2027-01-01', 'good', 4)
ON CONFLICT (sku_id, location_id, lot_code, quality)
DO UPDATE SET qty = EXCLUDED.qty, expires_on = EXCLUDED.expires_on;
