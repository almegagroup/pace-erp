-- Backfill for 20261204120000: relabel every existing PR19 (PARTIAL_REV) posting.
--   direction OUT -> P271 (Partial Reversal OUT)   was P102 (FG/SFG) or P261 (SFG pair leg)
--   direction IN  -> P272 (Partial Reversal IN)    was P262
-- Quantities, values, batches, dates, stock_snapshot: untouched. Only the movement code changes.
--
-- stock_ledger is append-only (rules stock_ledger_no_update / stock_ledger_no_delete, both
-- DO INSTEAD NOTHING), so the guard is taken DOWN, the rows are corrected, and the guard is put
-- back UP exactly as it was -- all inside this one transaction (same method as the GRN correction).
-- Idempotent: once relabelled nothing matches the WHERE clauses, so a re-run changes 0 rows.

-- guard down
DROP RULE IF EXISTS stock_ledger_no_update ON erp_inventory.stock_ledger;
DROP RULE IF EXISTS stock_ledger_no_delete ON erp_inventory.stock_ledger;

-- stock_ledger
UPDATE erp_inventory.stock_ledger sl
SET movement_type_code = CASE WHEN sl.direction = 'OUT' THEN 'P271' ELSE 'P272' END
FROM erp_inventory.stock_document sd
WHERE sd.id = sl.stock_document_id
  AND sd.reference_document_type = 'PARTIAL_REV'
  AND sl.movement_type_code IN ('P102', 'P261', 'P262');

-- stock_document (header carries the same code; one ledger row per document for PR19)
UPDATE erp_inventory.stock_document sd
SET movement_type_code = CASE WHEN sl.direction = 'OUT' THEN 'P271' ELSE 'P272' END
FROM erp_inventory.stock_ledger sl
WHERE sl.stock_document_id = sd.id
  AND sd.reference_document_type = 'PARTIAL_REV'
  AND sd.movement_type_code IN ('P102', 'P261', 'P262');

-- guard up (identical to the original definitions)
CREATE RULE stock_ledger_no_update AS ON UPDATE TO erp_inventory.stock_ledger DO INSTEAD NOTHING;
CREATE RULE stock_ledger_no_delete AS ON DELETE TO erp_inventory.stock_ledger DO INSTEAD NOTHING;

-- PR19's own line table (what the PR19 detail screen shows)
UPDATE erp_production.partial_batch_reversal_line
SET movement_type_code = CASE WHEN movement_type_code = 'P262' THEN 'P272' ELSE 'P271' END
WHERE movement_type_code IN ('P102', 'P261', 'P262');
