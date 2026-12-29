-- PO12 Settlement: material-wise invoice lines, freight and round off (business owner, 2026-12-29).

ALTER TABLE erp_procurement.settlement_invoice
  ALTER COLUMN invoice_quantity DROP NOT NULL,
  ALTER COLUMN rate_per_uom DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS freight_amount numeric(20, 4) NULL,
  ADD COLUMN IF NOT EXISTS freight_gst_rate numeric(8, 2) NULL,
  ADD COLUMN IF NOT EXISTS freight_gst_treatment text NULL
    CHECK (freight_gst_treatment IS NULL OR freight_gst_treatment IN ('INCLUSIVE', 'EXCLUSIVE')),
  ADD COLUMN IF NOT EXISTS freight_taxable_value numeric(20, 4) NULL,
  ADD COLUMN IF NOT EXISTS freight_gst_amount numeric(20, 4) NULL,
  ADD COLUMN IF NOT EXISTS round_off numeric(20, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_invoice_value numeric(20, 4) NULL;

CREATE TABLE IF NOT EXISTS erp_procurement.settlement_invoice_line (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_invoice_id uuid NOT NULL REFERENCES erp_procurement.settlement_invoice(id) ON DELETE CASCADE,
  line_number           integer NOT NULL,
  material_id           uuid NOT NULL,
  uom_code              text NULL,
  hsn_code              text NULL,
  quantity              numeric(20, 6) NOT NULL CHECK (quantity > 0),
  rate_per_uom          numeric(20, 4) NOT NULL CHECK (rate_per_uom > 0),
  gst_rate              numeric(8, 2) NOT NULL DEFAULT 0 CHECK (gst_rate >= 0),
  taxable_value         numeric(20, 4) NOT NULL,
  gst_amount            numeric(20, 4) NOT NULL,
  UNIQUE (settlement_invoice_id, material_id)
);
ALTER TABLE erp_procurement.settlement_invoice_line ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_procurement.settlement_invoice_line FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON erp_procurement.settlement_invoice_line TO service_role;

DROP FUNCTION IF EXISTS erp_procurement.create_settlement_invoice(
  uuid[], text, date, date, numeric, numeric, text, text, uuid, numeric, text, text, numeric,
  uuid, uuid, boolean, numeric, text, text, text, uuid);

CREATE OR REPLACE FUNCTION erp_procurement.create_settlement_invoice(
  p_header jsonb, p_grn_ids uuid[], p_lines jsonb, p_actor uuid
)
RETURNS erp_procurement.settlement_invoice
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_bill_to uuid;
  v_receiver uuid;
  v_row erp_procurement.settlement_invoice%ROWTYPE;
  v_group record;
  v_line jsonb;
  v_line_no integer := 0;
  v_qty numeric;
  v_rate numeric;
  v_gst_rate numeric;
  v_gross numeric;
  v_taxable numeric;
  v_gst numeric;
  v_taxable_total numeric := 0;
  v_gst_total numeric := 0;
  v_qty_total numeric := 0;
  v_uoms integer;
  v_inclusive boolean := (p_header->>'gst_treatment') = 'INCLUSIVE';
  v_freight numeric := NULLIF(p_header->>'freight_amount', '')::numeric;
  v_freight_rate numeric := NULLIF(p_header->>'freight_gst_rate', '')::numeric;
  v_freight_treatment text := NULLIF(p_header->>'freight_gst_treatment', '');
  v_freight_taxable numeric;
  v_freight_gst numeric;
  v_round_off numeric := COALESCE(NULLIF(p_header->>'round_off', '')::numeric, 0);
BEGIN
  IF p_grn_ids IS NULL OR array_length(p_grn_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'SETTLEMENT_NO_GRN_SELECTED';
  END IF;

  PERFORM 1 FROM erp_procurement.goods_receipt WHERE id = ANY(p_grn_ids) FOR UPDATE;

  IF (SELECT count(*) FROM erp_procurement.goods_receipt WHERE id = ANY(p_grn_ids) AND status = 'POSTED')
     <> (SELECT count(DISTINCT x) FROM unnest(p_grn_ids) AS x) THEN
    RAISE EXCEPTION 'SETTLEMENT_GRN_NOT_POSTED';
  END IF;

  IF EXISTS (
    SELECT 1 FROM erp_procurement.goods_receipt WHERE id = ANY(p_grn_ids) AND settlement_invoice_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'SETTLEMENT_GRN_ALREADY_SETTLED';
  END IF;

  IF (
    SELECT count(DISTINCT COALESCE(po.company_id, sto.receiving_company_id))
    FROM erp_procurement.goods_receipt gr
    LEFT JOIN erp_procurement.purchase_order po ON po.id = gr.po_id
    LEFT JOIN erp_procurement.stock_transfer_order sto ON sto.id = gr.sto_id
    WHERE gr.id = ANY(p_grn_ids)
  ) <> 1 THEN
    RAISE EXCEPTION 'SETTLEMENT_MIXED_BILL_TO_COMPANY';
  END IF;

  IF (SELECT count(DISTINCT company_id) FROM erp_procurement.goods_receipt WHERE id = ANY(p_grn_ids)) <> 1 THEN
    RAISE EXCEPTION 'SETTLEMENT_MIXED_ACTUAL_RECEIVER_COMPANY';
  END IF;

  SELECT COALESCE(po.company_id, sto.receiving_company_id), gr.company_id
  INTO v_bill_to, v_receiver
  FROM erp_procurement.goods_receipt gr
  LEFT JOIN erp_procurement.purchase_order po ON po.id = gr.po_id
  LEFT JOIN erp_procurement.stock_transfer_order sto ON sto.id = gr.sto_id
  WHERE gr.id = ANY(p_grn_ids)
  LIMIT 1;

  IF v_bill_to IS NULL OR v_receiver IS NULL THEN
    RAISE EXCEPTION 'SETTLEMENT_COMPANY_RESOLUTION_FAILED';
  END IF;
  IF v_bill_to = v_receiver THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_A_DISCREPANCY';
  END IF;

  -- Exactly one invoice line per material found on the ticked GRNs.
  IF jsonb_array_length(COALESCE(p_lines, '[]'::jsonb))
       <> (SELECT count(DISTINCT material_id) FROM erp_procurement.goods_receipt WHERE id = ANY(p_grn_ids))
     OR (SELECT count(DISTINCT l->>'material_id') FROM jsonb_array_elements(p_lines) AS l)
       <> jsonb_array_length(p_lines) THEN
    RAISE EXCEPTION 'SETTLEMENT_LINES_MISMATCH';
  END IF;

  IF v_freight IS NOT NULL THEN
    IF v_freight <= 0 THEN RAISE EXCEPTION 'SETTLEMENT_INVALID_AMOUNTS'; END IF;
    IF v_freight_rate IS NULL THEN
      v_freight_treatment := NULL;
    END IF;
    v_freight_taxable := CASE WHEN v_freight_treatment = 'INCLUSIVE'
      THEN round(v_freight / (1 + v_freight_rate / 100), 2) ELSE round(v_freight, 2) END;
    v_freight_gst := CASE WHEN v_freight_rate IS NULL THEN 0
      WHEN v_freight_treatment = 'INCLUSIVE' THEN round(v_freight, 2) - v_freight_taxable
      ELSE round(v_freight_taxable * v_freight_rate / 100, 2) END;
  ELSE
    v_freight_rate := NULL;
    v_freight_treatment := NULL;
  END IF;

  INSERT INTO erp_procurement.settlement_invoice (
    settlement_number, tally_invoice_number, tally_invoice_date, posting_date,
    bill_to_company_id, actual_receiver_company_id, currency_code, freight_term, payment_term_id,
    gst_treatment, gst_type, sending_cost_center_id, receiving_cost_center_id,
    has_rebate, rebate_rate, rebate_rate_uom_basis, rebate_remarks, remarks, created_by,
    freight_amount, freight_gst_rate, freight_gst_treatment, freight_taxable_value, freight_gst_amount, round_off
  ) VALUES (
    erp_procurement.generate_doc_number('SETTLEMENT'),
    btrim(p_header->>'tally_invoice_number'),
    (p_header->>'tally_invoice_date')::date,
    COALESCE(NULLIF(p_header->>'posting_date', ''), p_header->>'tally_invoice_date')::date,
    v_bill_to, v_receiver,
    COALESCE(NULLIF(p_header->>'currency_code', ''), 'INR'),
    NULLIF(p_header->>'freight_term', ''),
    NULLIF(p_header->>'payment_term_id', '')::uuid,
    NULLIF(p_header->>'gst_treatment', ''),
    NULLIF(p_header->>'gst_type', ''),
    NULLIF(p_header->>'sending_cost_center_id', '')::uuid,
    NULLIF(p_header->>'receiving_cost_center_id', '')::uuid,
    COALESCE((p_header->>'has_rebate')::boolean, false),
    NULLIF(p_header->>'rebate_rate', '')::numeric,
    NULLIF(p_header->>'rebate_rate_uom_basis', ''),
    NULLIF(p_header->>'rebate_remarks', ''),
    NULLIF(p_header->>'remarks', ''),
    p_actor,
    v_freight, v_freight_rate, v_freight_treatment, v_freight_taxable, v_freight_gst, v_round_off
  )
  RETURNING * INTO v_row;

  FOR v_group IN
    SELECT material_id, sum(received_qty) AS qty, min(uom_code) AS uom_code,
           count(DISTINCT uom_code) AS uom_count, min(hsn_code) AS hsn_code
    FROM erp_procurement.goods_receipt
    WHERE id = ANY(p_grn_ids)
    GROUP BY material_id
    ORDER BY material_id
  LOOP
    SELECT l INTO v_line FROM jsonb_array_elements(p_lines) AS l WHERE l->>'material_id' = v_group.material_id::text;
    IF v_line IS NULL THEN RAISE EXCEPTION 'SETTLEMENT_LINES_MISMATCH'; END IF;
    IF v_group.uom_count > 1 THEN RAISE EXCEPTION 'SETTLEMENT_MIXED_UOM'; END IF;
    v_qty := NULLIF(v_line->>'invoice_quantity', '')::numeric;
    v_rate := NULLIF(v_line->>'rate_per_uom', '')::numeric;
    v_gst_rate := COALESCE(NULLIF(v_line->>'gst_rate', '')::numeric, 0);
    IF v_qty IS NULL OR round(v_qty, 6) <> round(v_group.qty, 6) THEN
      RAISE EXCEPTION 'SETTLEMENT_QUANTITY_MISMATCH';
    END IF;
    IF v_rate IS NULL OR v_rate <= 0 OR v_gst_rate < 0 THEN
      RAISE EXCEPTION 'SETTLEMENT_INVALID_AMOUNTS';
    END IF;

    v_gross := round(v_qty * v_rate, 2);
    v_taxable := CASE WHEN v_inclusive THEN round(v_gross / (1 + v_gst_rate / 100), 2) ELSE v_gross END;
    v_gst := CASE WHEN v_inclusive THEN v_gross - v_taxable ELSE round(v_gross * v_gst_rate / 100, 2) END;
    v_line_no := v_line_no + 1;

    INSERT INTO erp_procurement.settlement_invoice_line (
      settlement_invoice_id, line_number, material_id, uom_code, hsn_code, quantity,
      rate_per_uom, gst_rate, taxable_value, gst_amount
    ) VALUES (
      v_row.id, v_line_no, v_group.material_id, v_group.uom_code, v_group.hsn_code, v_qty,
      v_rate, v_gst_rate, v_taxable, v_gst
    );

    v_taxable_total := v_taxable_total + v_taxable;
    v_gst_total := v_gst_total + v_gst;
    v_qty_total := v_qty_total + v_qty;
  END LOOP;

  SELECT count(DISTINCT uom_code) INTO v_uoms FROM erp_procurement.goods_receipt WHERE id = ANY(p_grn_ids);

  UPDATE erp_procurement.settlement_invoice
  SET invoice_quantity = CASE WHEN v_uoms = 1 THEN v_qty_total END,
      gst_amount = v_gst_total + COALESCE(v_freight_gst, 0),
      total_invoice_value = round(v_taxable_total + v_gst_total
        + COALESCE(v_freight_taxable, 0) + COALESCE(v_freight_gst, 0) + v_round_off, 2)
  WHERE id = v_row.id
  RETURNING * INTO v_row;

  UPDATE erp_procurement.goods_receipt SET settlement_invoice_id = v_row.id WHERE id = ANY(p_grn_ids);

  RETURN v_row;
END;
$function$;

REVOKE ALL ON FUNCTION erp_procurement.create_settlement_invoice(jsonb, uuid[], jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION erp_procurement.create_settlement_invoice(jsonb, uuid[], jsonb, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
