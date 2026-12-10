-- Consignment (Distribution) STO: the sub-CSN that becomes the STO's CSN kept the ORIGINAL PO
-- quantity in po_qty (e.g. 24 MT) even though the STO line is only the share given to this
-- company (10 MT / 14 MT). CSN Tracker's Order Qty / Balance Qty read po_qty, so both STOs of
-- one 24 MT PO showed 24 MT. INTER_PLANT STO CSNs already use po_qty = STO line quantity
-- (buildCsnForInterPlantStoLine); the consignment path now does the same. The original value
-- stays in sto_source_snapshot for audit.

CREATE OR REPLACE FUNCTION erp_procurement.create_sto_atomic(p_header jsonb, p_lines jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE h erp_procurement.stock_transfer_order; l jsonb; lid uuid; c erp_procurement.consignment_note;
BEGIN
  IF jsonb_array_length(p_lines) = 0 OR p_header->>'created_by' IS NULL THEN RAISE EXCEPTION 'STO_CREATE_INVALID'; END IF;
  IF p_header->>'sending_company_id' = p_header->>'receiving_company_id' THEN RAISE EXCEPTION 'STO_COMPANIES_MUST_DIFFER'; END IF;
  IF (p_header->>'sto_type' = 'INTER_PLANT' AND p_header->>'status' <> 'DRAFT') OR
     (p_header->>'sto_type' = 'CONSIGNMENT_DISTRIBUTION' AND p_header->>'status' <> 'CREATED') THEN RAISE EXCEPTION 'STO_CREATE_STATE_INVALID'; END IF;
  INSERT INTO erp_procurement.stock_transfer_order (sto_number, sto_date, sto_type, sending_company_id, receiving_company_id, sending_cost_center_id, receiving_cost_center_id, related_csn_id, status, is_opening_sto, delivery_type, remarks, group_number, created_by, last_updated_by) SELECT r.sto_number, r.sto_date, r.sto_type, r.sending_company_id, r.receiving_company_id, r.sending_cost_center_id, r.receiving_cost_center_id, r.related_csn_id, r.status, r.is_opening_sto, r.delivery_type, r.remarks, r.group_number, r.created_by, r.last_updated_by FROM jsonb_populate_record(NULL::erp_procurement.stock_transfer_order, p_header) r RETURNING * INTO h;
  -- Lock source CSNs consistently to serialize competing transforms.
  PERFORM id FROM erp_procurement.consignment_note WHERE id IN
    (SELECT (value->>'source_csn_id')::uuid FROM jsonb_array_elements(p_lines) WHERE value->>'source_csn_id' IS NOT NULL)
    ORDER BY id FOR UPDATE;
  FOR l IN SELECT value FROM jsonb_array_elements(p_lines) LOOP
    IF h.sto_type = 'CONSIGNMENT_DISTRIBUTION' THEN
      SELECT * INTO c FROM erp_procurement.consignment_note WHERE id = (l->>'source_csn_id')::uuid;
      IF NOT FOUND OR c.mother_csn_id IS NULL OR c.sto_id IS NOT NULL OR c.status NOT IN ('ORD','TRN') THEN RAISE EXCEPTION 'CSN_STO_LINK_BLOCKED'; END IF;
      IF NOT EXISTS (SELECT 1 FROM erp_procurement.consignment_note m WHERE m.id=c.mother_csn_id AND m.company_id=h.sending_company_id)
        OR (c.consignee_company_id IS NOT NULL AND c.consignee_company_id <> h.receiving_company_id)
        OR c.material_id <> (l->>'material_id')::uuid OR c.po_uom_code <> l->>'uom_code'
        OR coalesce(nullif(c.dispatch_qty,0),c.po_qty) <> (l->>'quantity')::numeric
        THEN RAISE EXCEPTION 'CSN_STO_SOURCE_MISMATCH'; END IF;
    END IF;
    l := l || jsonb_build_object('sto_id',h.id,'has_rebate',coalesce((l->>'has_rebate')::boolean,false),
      'gst_amount',round((l->>'quantity')::numeric * (l->>'transfer_price')::numeric * coalesce((l->>'gst_rate')::numeric,0)/100,4));
    INSERT INTO erp_procurement.stock_transfer_order_line (sto_id, line_number, material_id, sending_storage_location_id, receiving_storage_location_id, quantity, uom_code, transfer_price, transfer_price_currency, currency_code, payment_term_id, freight_term, gst_terms, gst_rate, gst_amount, remarks, has_rebate, rebate_rate, rebate_rate_uom_basis, rebate_remarks, expected_delivery_date, balance_qty, conversion_cost_per_unit) SELECT r.sto_id, r.line_number, r.material_id, r.sending_storage_location_id, r.receiving_storage_location_id, r.quantity, r.uom_code, r.transfer_price, r.transfer_price_currency, r.currency_code, r.payment_term_id, r.freight_term, r.gst_terms, r.gst_rate, r.gst_amount, r.remarks, r.has_rebate, r.rebate_rate, r.rebate_rate_uom_basis, r.rebate_remarks, r.expected_delivery_date, r.balance_qty, r.conversion_cost_per_unit FROM jsonb_populate_record(NULL::erp_procurement.stock_transfer_order_line, l) r RETURNING id INTO lid;
    IF h.sto_type = 'CONSIGNMENT_DISTRIBUTION' THEN
      UPDATE erp_procurement.consignment_note SET sto_source_snapshot=to_jsonb(c),
        sto_id=h.id, sto_line_id=lid, company_id=h.receiving_company_id, vendor_id=h.sending_company_id,
        consignee_company_id=NULL, csn_type='DOMESTIC', delivery_type=h.delivery_type,
        status='ORD', po_qty=(l->>'quantity')::numeric, dispatch_qty=0, total_dispatch_qty=0,
        -- The sub-CSN inherited the mother's import shipment/document data; as a plant-to-plant STO
        -- CSN none of it applies (its own dispatch/invoice come from the DO + Tally invoice sync).
        etd=NULL, etd_is_manual_override=false, bl_number=NULL, bl_date=NULL, boe_number=NULL, boe_date=NULL,
        boe_exchange_rate=NULL, scheduled_eta_to_port=NULL, eta_at_port=NULL, eta_at_port_is_manual_override=false,
        ata_at_port=NULL, post_clearance_lr_date=NULL, eta_to_plant_calculated=NULL,
        invoice_number=NULL, invoice_date=NULL, vessel_name=NULL, voyage_number=NULL,
        payment_term_id=(l->>'payment_term_id')::uuid,
        lc_required=false, last_updated_by=h.created_by, last_updated_at=now()
      WHERE id=c.id;
    END IF;
  END LOOP;
  RETURN to_jsonb(h);
END;
$function$;

-- Backfill: consignment-STO CSNs created before this fix still carry the full PO quantity.
UPDATE erp_procurement.consignment_note c
SET po_qty = l.quantity, last_updated_at = now()
FROM erp_procurement.stock_transfer_order_line l
JOIN erp_procurement.stock_transfer_order o ON o.id = l.sto_id
WHERE c.sto_line_id = l.id
  AND o.sto_type = 'CONSIGNMENT_DISTRIBUTION'
  AND c.po_qty <> l.quantity;

-- Existing Distribution-STO CSNs not yet dispatched: drop the inherited mother shipment data.
UPDATE erp_procurement.consignment_note c
SET etd=NULL, etd_is_manual_override=false, bl_number=NULL, bl_date=NULL, boe_number=NULL, boe_date=NULL,
    boe_exchange_rate=NULL, scheduled_eta_to_port=NULL, eta_at_port=NULL, eta_at_port_is_manual_override=false,
    ata_at_port=NULL, post_clearance_lr_date=NULL, eta_to_plant_calculated=NULL,
    invoice_number=NULL, invoice_date=NULL, vessel_name=NULL, voyage_number=NULL, last_updated_at=now()
FROM erp_procurement.stock_transfer_order o
WHERE o.id=c.sto_id AND o.sto_type='CONSIGNMENT_DISTRIBUTION' AND c.mother_csn_id IS NOT NULL AND c.status='ORD';

-- GRN post used to blank BL Date / BOE on import CSNs; restore from the CSN field history.
UPDATE erp_procurement.consignment_note c
SET bl_date = COALESCE(c.bl_date, (SELECT h.new_value::date FROM erp_procurement.csn_field_history h WHERE h.csn_id=c.id AND h.field_name='bl_date' AND h.new_value IS NOT NULL AND h.new_value<>'' ORDER BY h.changed_at DESC LIMIT 1)),
    boe_number = COALESCE(c.boe_number, (SELECT h.new_value FROM erp_procurement.csn_field_history h WHERE h.csn_id=c.id AND h.field_name='boe_number' AND h.new_value IS NOT NULL AND h.new_value<>'' ORDER BY h.changed_at DESC LIMIT 1)),
    boe_date = COALESCE(c.boe_date, (SELECT h.new_value::date FROM erp_procurement.csn_field_history h WHERE h.csn_id=c.id AND h.field_name='boe_date' AND h.new_value IS NOT NULL AND h.new_value<>'' ORDER BY h.changed_at DESC LIMIT 1)),
    last_updated_at = now()
WHERE c.status='GRD' AND c.csn_type='IMPORT' AND c.mother_csn_id IS NULL
  AND (c.bl_date IS NULL OR c.boe_number IS NULL OR c.boe_date IS NULL);
