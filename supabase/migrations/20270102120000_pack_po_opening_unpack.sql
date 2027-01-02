-- Reversing an opening-stock (PR23) Packing PO as "unpack": FG goes back to SFG. The two movements and the
-- PO's REVERSED status commit together through post_document().
CREATE OR REPLACE FUNCTION erp_production.complete_pack_po_action(
  p_reference_document_id uuid, p_postings jsonb, p_context jsonb
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'erp_production', 'public'
AS $$
BEGIN
  IF p_context->>'action' IS DISTINCT FROM 'OPENING_UNPACK' THEN
    RETURN;
  END IF;
  UPDATE erp_production.packing_order
     SET status = 'REVERSED',
         reversed_by = (p_context->>'user_id')::uuid, reversed_at = now(),
         last_updated_by = (p_context->>'user_id')::uuid, last_updated_at = now()
   WHERE id = p_reference_document_id AND status = 'FINAL';
  IF NOT FOUND THEN
    -- already reversed (double click / retry): roll the movements back
    RAISE EXCEPTION 'PROD_PACK_ALREADY_REVERSED';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION erp_production.complete_pack_po_action(uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION erp_production.complete_pack_po_action(uuid, jsonb, jsonb) TO service_role;

UPDATE erp_inventory.posting_source_registry
   SET completion_schema = 'erp_production', completion_function = 'complete_pack_po_action'
 WHERE reference_document_type = 'PACK_PO';

NOTIFY pgrst, 'reload schema';
