-- PO12 Settlement guards (business owner, 2026-12-29):
--   1. A settled GRN cannot be split (reverse the Settlement Invoice first).
--   2. A Bill-To company cannot use the same Tally Invoice Number + Date twice.

CREATE UNIQUE INDEX IF NOT EXISTS settlement_invoice_tally_unique
  ON erp_procurement.settlement_invoice (bill_to_company_id, lower(btrim(tally_invoice_number)), tally_invoice_date)
  WHERE status = 'POSTED';

CREATE OR REPLACE FUNCTION erp_procurement.complete_grn_commercial_split(
  p_original_grn_id uuid,
  p_splits jsonb,
  p_actor uuid,
  p_reason text DEFAULT 'Commercial invoice split'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = erp_procurement, erp_inventory, public
AS $function$
DECLARE
  v_source erp_procurement.goods_receipt%ROWTYPE;
  v_split jsonb;
  v_row erp_procurement.goods_receipt%ROWTYPE;
  v_total_qty numeric := 0;
  v_child_ids jsonb := '[]'::jsonb;
  v_valuation jsonb;
BEGIN
  IF p_splits IS NULL OR jsonb_typeof(p_splits) <> 'array' OR jsonb_array_length(p_splits) < 2 THEN
    RAISE EXCEPTION 'GRN_SPLIT_INVALID';
  END IF;

  SELECT * INTO v_source
  FROM erp_procurement.goods_receipt
  WHERE id = p_original_grn_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GRN_SPLIT_ORIGINAL_NOT_FOUND: %', p_original_grn_id;
  END IF;
  IF v_source.status <> 'POSTED' THEN
    RAISE EXCEPTION 'GRN_SPLIT_ORIGINAL_NOT_POSTED';
  END IF;
  -- Children would inherit the parent's settlement link and be invoiced twice.
  IF v_source.settlement_invoice_id IS NOT NULL THEN
    RAISE EXCEPTION 'GRN_SPLIT_SETTLEMENT_EXISTS';
  END IF;
  IF v_source.stock_ledger_id IS NULL THEN
    RAISE EXCEPTION 'GRN_SPLIT_SOURCE_LEDGER_NOT_FOUND';
  END IF;
  IF EXISTS (SELECT 1 FROM erp_procurement.goods_receipt WHERE split_source_grn_id = p_original_grn_id) THEN
    RAISE EXCEPTION 'GRN_SPLIT_ALREADY_COMPLETED';
  END IF;

  SELECT COALESCE(SUM(NULLIF(value->>'received_qty', '')::numeric), 0)
  INTO v_total_qty
  FROM jsonb_array_elements(p_splits);
  IF abs(v_total_qty - COALESCE(v_source.received_qty, 0)) > 0.0001 THEN
    RAISE EXCEPTION 'GRN_SPLIT_QTY_MISMATCH';
  END IF;

  -- SPLIT, not REVERSED: the physical receipt (movement_type_code,
  -- stock_document_id, stock_ledger_id, QA document) still stands; only its
  -- invoices moved to the child GRNs below.
  UPDATE erp_procurement.goods_receipt
  SET status = 'SPLIT',
      split_at = now(),
      split_by = p_actor,
      split_reason = COALESCE(NULLIF(p_reason, ''), 'Commercial invoice split'),
      last_updated_at = now()
  WHERE id = p_original_grn_id;

  FOR v_split IN SELECT value FROM jsonb_array_elements(p_splits)
  LOOP
    v_row := jsonb_populate_record(
      NULL::erp_procurement.goods_receipt,
      v_split || jsonb_build_object(
        'status', 'POSTED',
        'gate_entry_line_id', NULL,
        'source_gate_entry_line_id', v_source.gate_entry_line_id,
        'split_source_grn_id', p_original_grn_id,
        'stock_document_id', NULL,
        'stock_ledger_id', NULL,
        'movement_type_code', v_source.movement_type_code,
        'reversal_grn_id', NULL,
        'reversal_approved_by', NULL,
        'reversal_approved_at', NULL,
        'reversal_reason', NULL,
        'split_at', NULL,
        'split_by', NULL,
        'split_reason', NULL
      )
    );
    INSERT INTO erp_procurement.goods_receipt SELECT (v_row).*;
    v_child_ids := v_child_ids || jsonb_build_array(jsonb_build_object(
      'id', v_row.id, 'grn_number', v_row.grn_number, 'received_qty', v_row.received_qty,
      'invoice_number', v_row.invoice_number
    ));
  END LOOP;

  v_valuation := erp_procurement.recalculate_commercial_split_valuation(
    p_original_grn_id, p_actor, COALESCE(NULLIF(p_reason, ''), 'Commercial invoice split valuation')
  );

  RETURN jsonb_build_object(
    'original_grn_id', p_original_grn_id,
    'new_grns', v_child_ids,
    'split_source_valuation', v_valuation
  );
END;
$function$;

REVOKE ALL ON FUNCTION erp_procurement.complete_grn_commercial_split(uuid, jsonb, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erp_procurement.complete_grn_commercial_split(uuid, jsonb, uuid, text) TO service_role;

NOTIFY pgrst, 'reload schema';
