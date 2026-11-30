-- Plan Feed: store the FO's own PO Type (MTO_HPS / MTS / MTEST) on plan_feed.
--
-- Until now an FO's type was always derived live from its party's
-- customer_master.fo_customer_type, so changing a party's type silently
-- re-typed every past FO of that party (found live 2026-11-30: FO 5162658591
-- showed MTEST in the Total Table while its batches were real MTO Process POs).
-- From now on the type is captured when the FO is created (and re-captured only
-- when the FO's party is changed, or the type is changed on the FO itself).

ALTER TABLE erp_production.plan_feed
  ADD COLUMN IF NOT EXISTS fo_customer_type text;

ALTER TABLE erp_production.plan_feed
  DROP CONSTRAINT IF EXISTS plan_feed_fo_customer_type_check;
ALTER TABLE erp_production.plan_feed
  ADD CONSTRAINT plan_feed_fo_customer_type_check
  CHECK (fo_customer_type IS NULL OR fo_customer_type IN ('MTO_HPS', 'MTS', 'MTEST'));

-- Backfill: best available truth is the party's current type (ZTEST == MTEST).
UPDATE erp_production.plan_feed pf
SET fo_customer_type = CASE upper(cm.fo_customer_type)
      WHEN 'ZTEST' THEN 'MTEST'
      ELSE upper(cm.fo_customer_type)
    END
FROM erp_master.customer_master cm
WHERE cm.id = pf.party_id
  AND pf.fo_customer_type IS NULL
  AND upper(cm.fo_customer_type) IN ('MTO_HPS', 'MTS', 'MTEST', 'ZTEST');

NOTIFY pgrst, 'reload schema';
