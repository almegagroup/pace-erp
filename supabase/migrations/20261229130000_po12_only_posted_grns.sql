-- PO12 Tab 1 / Settlement: only POSTED GRNs (business owner, 2026-12-29).
--
-- The Tab 1 list and the Settlement "Pending" list had no status filter, so a
-- SPLIT GRN showed next to its own child GRNs (same material counted twice) and
-- REVERSED GRNs showed as pending. create_settlement_invoice() did not check
-- status either, so those rows could be invoiced.

CREATE OR REPLACE FUNCTION erp_procurement.crcp_candidate_goods_receipts(p_company_id uuid)
RETURNS SETOF erp_procurement.goods_receipt
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $function$
  SELECT g.*
  FROM erp_procurement.goods_receipt AS g
  LEFT JOIN erp_procurement.purchase_order AS po ON po.id = g.po_id
  LEFT JOIN erp_procurement.stock_transfer_order AS s ON s.id = g.sto_id
  WHERE g.status = 'POSTED'
    AND COALESCE(po.company_id, s.receiving_company_id) IS NOT NULL
    AND COALESCE(po.company_id, s.receiving_company_id) <> g.company_id
    AND (p_company_id = COALESCE(po.company_id, s.receiving_company_id)
         OR p_company_id = g.company_id
         OR p_company_id = g.ship_to_company_id);
$function$;

CREATE OR REPLACE FUNCTION erp_procurement.create_settlement_invoice(
  p_grn_ids uuid[],
  p_tally_invoice_number text,
  p_tally_invoice_date date,
  p_posting_date date,
  p_invoice_quantity numeric,
  p_rate_per_uom numeric,
  p_currency_code text,
  p_freight_term text,
  p_payment_term_id uuid,
  p_gst_rate numeric,
  p_gst_treatment text,
  p_gst_type text,
  p_gst_amount numeric,
  p_sending_cost_center_id uuid,
  p_receiving_cost_center_id uuid,
  p_has_rebate boolean,
  p_rebate_rate numeric,
  p_rebate_rate_uom_basis text,
  p_rebate_remarks text,
  p_remarks text,
  p_actor uuid
)
RETURNS erp_procurement.settlement_invoice
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_bill_to_company_id uuid;
  v_actual_receiver_company_id uuid;
  v_running_total numeric;
  v_settlement_number text;
  v_row erp_procurement.settlement_invoice%ROWTYPE;
BEGIN
  IF p_grn_ids IS NULL OR array_length(p_grn_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'SETTLEMENT_NO_GRN_SELECTED';
  END IF;

  -- Lock the checked GRN rows for the duration of this transaction --
  -- serializes concurrent Settlement creates against the same GRN set, the
  -- same discipline every other atomic posting function in this codebase
  -- uses (CLAUDE.md §8B's doc-number UPDATE...RETURNING pattern).
  PERFORM 1 FROM erp_procurement.goods_receipt
  WHERE id = ANY(p_grn_ids)
  FOR UPDATE;

  -- Only a POSTED receipt can be invoiced. A SPLIT GRN's quantity is carried by
  -- its child GRNs (invoicing both would bill the same material twice) and a
  -- REVERSED GRN was never received. Checked after the row lock above.
  IF EXISTS (
    SELECT 1 FROM erp_procurement.goods_receipt WHERE id = ANY(p_grn_ids) AND status <> 'POSTED'
  ) THEN
    RAISE EXCEPTION 'SETTLEMENT_GRN_NOT_POSTED';
  END IF;

  -- Derive Bill-To / Actual-Receiver from the checked GRNs themselves --
  -- never a separate header field. Every checked GRN must agree on both
  -- (validated explicitly below); these two scalars are simply one of them.
  -- uuid has no built-in max()/min() aggregate in Postgres -- array_agg(...)[1]
  -- picks an arbitrary one, which is fine since the checks just below require
  -- every row to already agree on a single value.
  SELECT (array_agg(COALESCE(po.company_id, sto.receiving_company_id)))[1],
         (array_agg(gr.company_id))[1],
         sum(gr.received_qty)
  INTO v_bill_to_company_id, v_actual_receiver_company_id, v_running_total
  FROM erp_procurement.goods_receipt gr
  LEFT JOIN erp_procurement.purchase_order po ON po.id = gr.po_id
  LEFT JOIN erp_procurement.stock_transfer_order sto ON sto.id = gr.sto_id
  WHERE gr.id = ANY(p_grn_ids);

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

  IF (SELECT count(DISTINCT gr.company_id) FROM erp_procurement.goods_receipt gr WHERE gr.id = ANY(p_grn_ids)) <> 1 THEN
    RAISE EXCEPTION 'SETTLEMENT_MIXED_ACTUAL_RECEIVER_COMPANY';
  END IF;

  IF v_bill_to_company_id IS NULL OR v_actual_receiver_company_id IS NULL THEN
    RAISE EXCEPTION 'SETTLEMENT_COMPANY_RESOLUTION_FAILED';
  END IF;

  IF v_bill_to_company_id = v_actual_receiver_company_id THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_A_DISCREPANCY';
  END IF;

  -- Match rule, hard gate: Invoice Quantity must exactly equal the running
  -- total of the checked rows' own Quantity (received_qty). Rounded to 6dp
  -- to tolerate float noise, same tolerance as the rest of this codebase's
  -- quantity comparisons.
  IF round(COALESCE(v_running_total, 0), 6) <> round(p_invoice_quantity, 6) THEN
    RAISE EXCEPTION 'SETTLEMENT_QUANTITY_MISMATCH';
  END IF;

  v_settlement_number := erp_procurement.generate_doc_number('SETTLEMENT');

  INSERT INTO erp_procurement.settlement_invoice (
    settlement_number, tally_invoice_number, tally_invoice_date, posting_date,
    bill_to_company_id, actual_receiver_company_id,
    invoice_quantity, rate_per_uom, currency_code,
    freight_term, payment_term_id,
    gst_rate, gst_treatment, gst_type, gst_amount,
    sending_cost_center_id, receiving_cost_center_id,
    has_rebate, rebate_rate, rebate_rate_uom_basis, rebate_remarks,
    remarks, created_by
  ) VALUES (
    v_settlement_number, p_tally_invoice_number, p_tally_invoice_date, p_posting_date,
    v_bill_to_company_id, v_actual_receiver_company_id,
    p_invoice_quantity, p_rate_per_uom, COALESCE(p_currency_code, 'INR'),
    p_freight_term, p_payment_term_id,
    p_gst_rate, p_gst_treatment, p_gst_type, p_gst_amount,
    p_sending_cost_center_id, p_receiving_cost_center_id,
    COALESCE(p_has_rebate, false), p_rebate_rate, p_rebate_rate_uom_basis, p_rebate_remarks,
    p_remarks, p_actor
  )
  RETURNING * INTO v_row;

  UPDATE erp_procurement.goods_receipt
  SET settlement_invoice_id = v_row.id
  WHERE id = ANY(p_grn_ids);

  RETURN v_row;
END;
$$;

NOTIFY pgrst, 'reload schema';
