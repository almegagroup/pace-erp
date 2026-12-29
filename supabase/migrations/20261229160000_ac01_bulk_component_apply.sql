-- Bulk Component Map: add / remove landed cost lines for one GRN in one transaction.
-- Removed lines are kept in landed_cost_line_removal_log.

CREATE TABLE IF NOT EXISTS erp_procurement.landed_cost_line_removal_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grn_id uuid NOT NULL,
  lc_id uuid NOT NULL,
  line_kind text NOT NULL CHECK (line_kind IN ('COST', 'DEDUCTION')),
  line jsonb NOT NULL,
  removed_by uuid NOT NULL,
  removed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE erp_procurement.landed_cost_line_removal_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_procurement.landed_cost_line_removal_log FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON erp_procurement.landed_cost_line_removal_log TO service_role;

CREATE OR REPLACE FUNCTION erp_procurement.apply_bulk_landed_components(
  p_grn_id uuid,
  p_itc_owner_company_id uuid,
  p_cost_lines jsonb,
  p_deduction_lines jsonb,
  p_remove_cost_types text[],
  p_remove_deduction_type_ids uuid[],
  p_actor uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_grn record;
  v_lc_id uuid;
  v_line jsonb;
  v_line_number integer;
  v_qty_base numeric;
  v_total numeric;
  v_removed integer := 0;
  v_count integer;
BEGIN
  SELECT id, company_id, vendor_id, considered_qty, received_qty, per_pack_qty
  INTO v_grn
  FROM erp_procurement.goods_receipt
  WHERE id = p_grn_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BULK_MAP_GRN_NOT_FOUND';
  END IF;

  SELECT id INTO v_lc_id FROM erp_procurement.landed_cost
  WHERE grn_id = p_grn_id ORDER BY created_at DESC LIMIT 1;

  IF v_lc_id IS NULL THEN
    IF jsonb_array_length(p_cost_lines) = 0 AND jsonb_array_length(p_deduction_lines) = 0 THEN
      RETURN jsonb_build_object('lc_id', NULL, 'total_cost', 0, 'removed', 0);
    END IF;
    INSERT INTO erp_procurement.landed_cost
      (lc_number, lc_date, company_id, vendor_id, grn_id, status, itc_owner_company_id, created_by)
    VALUES
      (erp_procurement.generate_doc_number('LC'), CURRENT_DATE, v_grn.company_id, v_grn.vendor_id, p_grn_id, 'DRAFT',
       p_itc_owner_company_id, p_actor)
    RETURNING id INTO v_lc_id;
  END IF;

  WITH gone AS (
    DELETE FROM erp_procurement.landed_cost_line l
    WHERE l.lc_id = v_lc_id AND l.cost_type = ANY (p_remove_cost_types)
    RETURNING l.*
  )
  INSERT INTO erp_procurement.landed_cost_line_removal_log (grn_id, lc_id, line_kind, line, removed_by)
  SELECT p_grn_id, v_lc_id, 'COST', to_jsonb(gone), p_actor FROM gone;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_removed := v_removed + v_count;

  WITH gone AS (
    DELETE FROM erp_procurement.landed_cost_deduction_line d
    WHERE d.lc_id = v_lc_id AND d.deduction_type_id = ANY (p_remove_deduction_type_ids)
    RETURNING d.*
  )
  INSERT INTO erp_procurement.landed_cost_line_removal_log (grn_id, lc_id, line_kind, line, removed_by)
  SELECT p_grn_id, v_lc_id, 'DEDUCTION', to_jsonb(gone), p_actor FROM gone;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_removed := v_removed + v_count;

  SELECT COALESCE(max(line_number), 0) INTO v_line_number
  FROM erp_procurement.landed_cost_line WHERE lc_id = v_lc_id;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_cost_lines)
  LOOP
    v_line_number := v_line_number + 1;
    INSERT INTO erp_procurement.landed_cost_line (
      lc_id, line_number, cost_type, cha_id, bill_reference, bill_date, description, amount,
      entry_mode, has_gst, gst_treatment, gst_rate, party_type
    ) VALUES (
      v_lc_id, v_line_number, v_line->>'cost_type', NULLIF(v_line->>'cha_id', '')::uuid,
      NULLIF(v_line->>'bill_reference', ''), NULLIF(v_line->>'bill_date', '')::date, NULLIF(v_line->>'description', ''),
      (v_line->>'amount')::numeric, NULLIF(v_line->>'entry_mode', ''),
      COALESCE((v_line->>'has_gst')::boolean, false), NULLIF(v_line->>'gst_treatment', ''),
      NULLIF(v_line->>'gst_rate', '')::numeric, NULLIF(v_line->>'party_type', '')
    );
  END LOOP;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_deduction_lines)
  LOOP
    INSERT INTO erp_procurement.landed_cost_deduction_line (
      lc_id, deduction_type_id, amount, percentage, round_off, in_landed, created_by, party_type
    ) VALUES (
      v_lc_id, (v_line->>'deduction_type_id')::uuid, NULLIF(v_line->>'amount', '')::numeric,
      NULLIF(v_line->>'percentage', '')::numeric, NULLIF(v_line->>'round_off', '')::numeric,
      COALESCE((v_line->>'in_landed')::boolean, false), p_actor, NULLIF(v_line->>'party_type', '')
    );
  END LOOP;

  v_qty_base := COALESCE(v_grn.considered_qty, v_grn.received_qty, 0)
    * CASE WHEN COALESCE(v_grn.per_pack_qty, 0) > 0 THEN v_grn.per_pack_qty ELSE 1 END;

  -- Same maths as save_ac01_grn_cost.
  SELECT
    COALESCE((
      SELECT sum(
        CASE WHEN l.cost_type = 'ADDITIONAL_DUTY_IGST' THEN 0 ELSE
          l.amount
          * CASE WHEN l.entry_mode = 'PER_UOM' THEN v_qty_base ELSE 1 END
          / CASE WHEN l.has_gst AND l.gst_treatment = 'INCLUSIVE' AND COALESCE(l.gst_rate, 0) > 0
                 THEN 1 + l.gst_rate / 100 ELSE 1 END
        END)
      FROM erp_procurement.landed_cost_line l WHERE l.lc_id = v_lc_id), 0)
    + COALESCE((
      SELECT sum(d.amount + COALESCE(d.round_off, 0))
      FROM erp_procurement.landed_cost_deduction_line d
      WHERE d.lc_id = v_lc_id AND d.in_landed AND d.amount IS NOT NULL), 0)
  INTO v_total;

  UPDATE erp_procurement.landed_cost
  SET total_cost = v_total, last_updated_at = now()
  WHERE id = v_lc_id;

  UPDATE erp_procurement.goods_receipt
  SET invoice_verified_by = p_actor, invoice_verified_at = now()
  WHERE id = p_grn_id;

  RETURN jsonb_build_object('lc_id', v_lc_id, 'total_cost', v_total, 'removed', v_removed);
END;
$function$;

REVOKE ALL ON FUNCTION erp_procurement.apply_bulk_landed_components(uuid, uuid, jsonb, jsonb, text[], uuid[], uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION erp_procurement.apply_bulk_landed_components(uuid, uuid, jsonb, jsonb, text[], uuid[], uuid)
  TO service_role;

NOTIFY pgrst, 'reload schema';
