-- PR19 Partial Batch Reversal gets its OWN movement types and its OWN Stock History
-- column (business owner, 2026-12-04).
--
-- Before: PR19 reused P102 (FG/SFG out), P262 (RM/INT/PM/SFG back in) and P261 (SFG pair
-- leg). Stock History therefore showed a salvage as "Inward" (negative) for the FG and as
-- "Consumption" (negative) for every RM, which looks like a bug and hides the salvage.
--
-- After: P271 "Partial Reversal OUT" (stock leaves: FG / SFG batch taken apart) and
--        P272 "Partial Reversal IN"  (stock returns: RM / INT / PM, plus the SFG net-zero pair
--        leg), both mapped to the new Stock History bucket PARTIAL_REV, shown right after Inward.
--
-- Companion migration 20261204121000 relabels the existing PARTIAL_REV rows.

-- 1. Movement types ------------------------------------------------------------------------
INSERT INTO erp_inventory.movement_type_master
  (code, name, direction, source_stock_type, target_stock_type,
   reference_document_required, reference_document_type, role_restricted, approval_required, is_custom, active)
VALUES
  ('P271', 'Partial Reversal OUT (PR19)', 'OUT', 'UNRESTRICTED', NULL, true, 'PARTIAL_REV', false, false, false, true),
  ('P272', 'Partial Reversal IN (PR19)',  'IN',  NULL, 'UNRESTRICTED', true, 'PARTIAL_REV', false, false, false, true)
ON CONFLICT (code) DO NOTHING;

-- 2. Stock History bucket ------------------------------------------------------------------
ALTER TABLE erp_inventory.stock_history_bucket_map
  DROP CONSTRAINT IF EXISTS stock_history_bucket_map_bucket_code_check;
ALTER TABLE erp_inventory.stock_history_bucket_map
  ADD CONSTRAINT stock_history_bucket_map_bucket_code_check
  CHECK (bucket_code = ANY (ARRAY['INWARD','PARTIAL_REV','CONS','SALE_DISPATCH','PID','QA','REJECT',
                                  'RETURN','RTV','SCRAP','REPROCESS','TRANSFER']));

INSERT INTO erp_inventory.stock_history_bucket_map (movement_type_code, bucket_code, is_opening_source)
VALUES ('P271', 'PARTIAL_REV', false), ('P272', 'PARTIAL_REV', false)
ON CONFLICT (movement_type_code) DO NOTHING;

-- 3. FG movement report: PR19 FG legs stay in the "production" column ---------------------
CREATE OR REPLACE FUNCTION erp_inventory.fg_movement_summary(p_company_ids uuid[], p_from date, p_to date)
 RETURNS TABLE(company_id uuid, material_id uuid, opening numeric, production numeric, pid numeric, other numeric, dispatch numeric, closing numeric, in_qa numeric, blocked numeric)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'erp_inventory', 'erp_master', 'public'
AS $function$
  WITH led AS (
    SELECT l.company_id, l.material_id, l.stock_type_code, l.posting_date, l.movement_type_code,
           l.posted_quantity AS q,
           CASE WHEN l.posting_date >= p_from
                THEN COALESCE((SELECT sd.reference_document_type FROM erp_inventory.stock_document sd WHERE sd.id = l.stock_document_id), '')
                ELSE '' END AS ref
    FROM erp_inventory.stock_ledger l
    JOIN erp_master.material_master m ON m.id = l.material_id AND m.material_type = 'FG'
    WHERE l.company_id = ANY (p_company_ids) AND l.posting_date <= p_to
  ),
  agg AS (
    SELECT company_id, material_id,
      SUM(q) FILTER (WHERE stock_type_code = 'UNRESTRICTED' AND posting_date < p_from) AS opening,
      SUM(q) FILTER (WHERE stock_type_code = 'UNRESTRICTED' AND posting_date >= p_from
                      AND movement_type_code IN ('P101', 'P102', 'P271', 'P272') AND ref IN ('PROC_PO', 'PACK_PO', 'PARTIAL_REV')) AS production,
      SUM(q) FILTER (WHERE stock_type_code = 'UNRESTRICTED' AND posting_date >= p_from AND ref = 'PI') AS pid,
      -SUM(q) FILTER (WHERE stock_type_code = 'UNRESTRICTED' AND posting_date >= p_from
                       AND movement_type_code IN ('P601', 'P602')) AS dispatch,
      SUM(q) FILTER (WHERE stock_type_code = 'UNRESTRICTED' AND posting_date >= p_from
                      AND ref <> 'PI' AND movement_type_code NOT IN ('P601', 'P602')
                      AND NOT (movement_type_code IN ('P101', 'P102', 'P271', 'P272') AND ref IN ('PROC_PO', 'PACK_PO', 'PARTIAL_REV'))) AS other,
      SUM(q) FILTER (WHERE stock_type_code = 'UNRESTRICTED') AS closing,
      SUM(q) FILTER (WHERE stock_type_code = 'QUALITY_INSPECTION') AS in_qa,
      SUM(q) FILTER (WHERE stock_type_code = 'BLOCKED') AS blocked
    FROM led GROUP BY company_id, material_id
  )
  SELECT a.company_id, a.material_id,
         COALESCE(a.opening, 0), COALESCE(a.production, 0), COALESCE(a.pid, 0), COALESCE(a.other, 0),
         COALESCE(a.dispatch, 0), COALESCE(a.closing, 0), COALESCE(a.in_qa, 0), COALESCE(a.blocked, 0)
  FROM agg a
  WHERE COALESCE(a.opening, 0) <> 0 OR COALESCE(a.production, 0) <> 0 OR COALESCE(a.pid, 0) <> 0 OR COALESCE(a.other, 0) <> 0
     OR COALESCE(a.dispatch, 0) <> 0 OR COALESCE(a.closing, 0) <> 0 OR COALESCE(a.in_qa, 0) <> 0 OR COALESCE(a.blocked, 0) <> 0;
$function$;

CREATE OR REPLACE FUNCTION erp_inventory.fg_movement_other(p_company_ids uuid[], p_from date, p_to date)
 RETURNS TABLE(company_id uuid, material_id uuid, cat text, qty numeric)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'erp_inventory', 'erp_master', 'public'
AS $function$
  WITH led AS (
    SELECT l.company_id, l.material_id, l.movement_type_code, l.posted_quantity AS q,
           COALESCE((SELECT sd.reference_document_type FROM erp_inventory.stock_document sd WHERE sd.id = l.stock_document_id), '') AS ref
    FROM erp_inventory.stock_ledger l
    JOIN erp_master.material_master m ON m.id = l.material_id AND m.material_type = 'FG'
    WHERE l.company_id = ANY (p_company_ids) AND l.posting_date >= p_from AND l.posting_date <= p_to
      AND l.stock_type_code = 'UNRESTRICTED' AND l.movement_type_code NOT IN ('P601', 'P602')
  )
  SELECT led.company_id, led.material_id,
         CASE WHEN led.movement_type_code IN ('P101', 'P102') THEN led.movement_type_code || '|' || led.ref ELSE led.movement_type_code END AS cat,
         SUM(led.q) AS qty
  FROM led
  WHERE led.ref <> 'PI' AND NOT (led.movement_type_code IN ('P101', 'P102', 'P271', 'P272') AND led.ref IN ('PROC_PO', 'PACK_PO', 'PARTIAL_REV'))
  GROUP BY 1, 2, 3
  HAVING SUM(led.q) <> 0;
$function$;

-- 4. MTS FG cost: a PR19 return of RM still nets off the original issue ---------------------
CREATE OR REPLACE FUNCTION erp_production.recompute_mts_fg_cost(p_process_order_id uuid, p_corrections jsonb)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'erp_production', 'erp_inventory', 'public'
AS $function$
DECLARE
  v_actual_qty numeric;
  v_total_value numeric;
BEGIN
  SELECT actual_qty INTO v_actual_qty
  FROM erp_production.process_order
  WHERE id = p_process_order_id AND po_type = 'MTS';

  IF NOT FOUND OR v_actual_qty IS NULL OR v_actual_qty <= 0 THEN
    RAISE EXCEPTION 'VALUATION_RECALC_MTS_PROCESS_ORDER_INVALID';
  END IF;

  WITH issue AS (
    SELECT sl.id AS stock_ledger_id, sd.id AS stock_document_id, sl.quantity,
           sl.valuation_rate
    FROM erp_inventory.stock_ledger sl
    JOIN erp_inventory.stock_document sd ON sd.id = sl.stock_document_id
    WHERE sd.reference_document_type = 'PROC_PO'
      AND sd.reference_document_id = p_process_order_id
      AND sl.movement_type_code = 'P261'
      AND sl.direction = 'OUT'
  ), reversal AS (
    SELECT sd.reversal_document_id AS original_document_id,
           sum(sl.quantity) AS quantity
    FROM erp_inventory.stock_document sd
    JOIN erp_inventory.stock_ledger sl ON sl.stock_document_id = sd.id
    WHERE sl.movement_type_code IN ('P262', 'P272')
      AND sl.direction = 'IN'
      AND sd.reversal_document_id IS NOT NULL
    GROUP BY sd.reversal_document_id
  ), correction AS (
    SELECT (entry->>'stock_ledger_id')::uuid AS stock_ledger_id,
           (entry->>'corrected_rate')::numeric AS corrected_rate
    FROM jsonb_array_elements(COALESCE(p_corrections, '[]'::jsonb)) entry
  )
  SELECT sum((issue.quantity - COALESCE(reversal.quantity, 0))
             * COALESCE(correction.corrected_rate, issue.valuation_rate))
  INTO v_total_value
  FROM issue
  LEFT JOIN reversal ON reversal.original_document_id = issue.stock_document_id
  LEFT JOIN correction ON correction.stock_ledger_id = issue.stock_ledger_id;

  IF v_total_value IS NULL THEN
    RAISE EXCEPTION 'VALUATION_RECALC_MTS_ISSUES_NOT_FOUND';
  END IF;

  RETURN v_total_value / v_actual_qty;
END;
$function$;

NOTIFY pgrst, 'reload schema';
