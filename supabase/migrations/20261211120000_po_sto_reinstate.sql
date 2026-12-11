-- Reinstate a cancelled PO / STO under the same number, through approval.
-- Design: docs/superpowers/specs/2026-12-09-po-sto-reinstate-design.md
--
-- Request  -> status PENDING_APPROVAL + reinstate_pending (lines back to OPEN for a PO; CSNs stay CAN until approval).
-- Approve  -> *_restore_csns brings the original CSNs back (same numbers) and clears the cancel facts.
-- Reject   -> *_reject puts the document back to CANCELLED exactly as it was.

ALTER TABLE erp_procurement.purchase_order
  ADD COLUMN IF NOT EXISTS reinstate_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reinstate_reason text,
  ADD COLUMN IF NOT EXISTS reinstate_requested_by uuid,
  ADD COLUMN IF NOT EXISTS reinstate_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_reinstated_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_reinstated_by uuid;

ALTER TABLE erp_procurement.stock_transfer_order
  ADD COLUMN IF NOT EXISTS reinstate_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reinstate_reason text,
  ADD COLUMN IF NOT EXISTS reinstate_requested_by uuid,
  ADD COLUMN IF NOT EXISTS reinstate_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_reinstated_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_reinstated_by uuid;

ALTER TABLE erp_procurement.po_approval_log DROP CONSTRAINT IF EXISTS po_approval_log_action_check;
ALTER TABLE erp_procurement.po_approval_log
  ADD CONSTRAINT po_approval_log_action_check
  CHECK (action = ANY (ARRAY['APPROVED'::text, 'REJECTED'::text, 'ESCALATED'::text, 'REINSTATE_REQUESTED'::text]));

-- ───────────────────────────── PO ─────────────────────────────

CREATE OR REPLACE FUNCTION erp_procurement.reinstate_po_request(p_po_id uuid, p_reason text, p_actor uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE h erp_procurement.purchase_order;
BEGIN
  IF nullif(btrim(p_reason), '') IS NULL THEN RAISE EXCEPTION 'PO_REINSTATE_REASON_REQUIRED'; END IF;
  SELECT * INTO h FROM erp_procurement.purchase_order WHERE id = p_po_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PROCUREMENT_PO_NOT_FOUND'; END IF;
  IF h.status <> 'CANCELLED' OR h.reinstate_pending THEN RAISE EXCEPTION 'PO_REINSTATE_BLOCKED'; END IF;
  -- Cancel is already refused after a GRN receipt; re-checked here so a bad row can never slip through.
  IF EXISTS (SELECT 1 FROM erp_procurement.purchase_order_line l WHERE l.po_id = h.id AND l.open_qty < l.ordered_qty) THEN
    RAISE EXCEPTION 'PO_REINSTATE_BLOCKED';
  END IF;

  UPDATE erp_procurement.purchase_order
     SET status = 'PENDING_APPROVAL', reinstate_pending = true, reinstate_reason = btrim(p_reason),
         reinstate_requested_by = p_actor, reinstate_requested_at = now(),
         approved_at = NULL, approved_by = NULL, last_updated_at = now(), last_updated_by = p_actor
   WHERE id = h.id;

  -- Lines the cancel set carry the header's own cancelled_at (same timestamp variable in cancelPOHandler).
  UPDATE erp_procurement.purchase_order_line
     SET line_status = 'OPEN', remarks = NULL, last_updated_at = now()
   WHERE po_id = h.id AND line_status = 'CANCELLED'
     AND (last_updated_at = h.cancelled_at OR remarks IS NOT DISTINCT FROM h.cancellation_reason);

  INSERT INTO erp_procurement.po_approval_log (po_id, action, from_status, to_status, remarks, actioned_by)
  VALUES (h.id, 'REINSTATE_REQUESTED', 'CANCELLED', 'PENDING_APPROVAL',
          format('Reinstate requested: %s | Was cancelled %s by %s: %s', btrim(p_reason), h.cancelled_at, h.cancelled_by, h.cancellation_reason),
          p_actor);
END
$function$;

CREATE OR REPLACE FUNCTION erp_procurement.reinstate_po_restore_csns(p_po_id uuid, p_actor uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE h erp_procurement.purchase_order; r record; n integer := 0;
BEGIN
  SELECT * INTO h FROM erp_procurement.purchase_order WHERE id = p_po_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PROCUREMENT_PO_NOT_FOUND'; END IF;
  IF NOT h.reinstate_pending THEN RAISE EXCEPTION 'PO_REINSTATE_BLOCKED'; END IF;

  -- Only the CSNs this PO's own cancel inactivated: same actor, stamped within a minute after the header.
  FOR r IN
    SELECT id, inactive_from_status FROM erp_procurement.consignment_note
     WHERE po_id = h.id AND status = 'CAN' AND inactive_reason_code = 'CAN' AND inactive_from_status IS NOT NULL
       AND inactive_by IS NOT DISTINCT FROM h.cancelled_by
       AND inactive_at >= h.cancelled_at AND inactive_at <= h.cancelled_at + interval '60 seconds'
     FOR UPDATE
  LOOP
    UPDATE erp_procurement.consignment_note
       SET status = r.inactive_from_status, inactive_reason_code = NULL, inactive_from_status = NULL,
           inactive_at = NULL, inactive_by = NULL, remarks = NULL, last_updated_at = now(), last_updated_by = p_actor
     WHERE id = r.id;
    INSERT INTO erp_procurement.csn_field_history (csn_id, field_name, old_value, new_value, changed_by)
    VALUES (r.id, 'status', 'CAN', r.inactive_from_status, p_actor),
           (r.id, 'inactive_from_status', r.inactive_from_status, NULL, p_actor);
    n := n + 1;
  END LOOP;

  UPDATE erp_procurement.purchase_order
     SET reinstate_pending = false, last_reinstated_at = now(), last_reinstated_by = p_actor,
         cancelled_at = NULL, cancelled_by = NULL, cancellation_reason = NULL
   WHERE id = h.id;
  RETURN n;
END
$function$;

CREATE OR REPLACE FUNCTION erp_procurement.reinstate_po_reject(p_po_id uuid, p_actor uuid, p_remarks text)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE h erp_procurement.purchase_order;
BEGIN
  SELECT * INTO h FROM erp_procurement.purchase_order WHERE id = p_po_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PROCUREMENT_PO_NOT_FOUND'; END IF;
  IF NOT h.reinstate_pending THEN RAISE EXCEPTION 'PO_REINSTATE_BLOCKED'; END IF;

  UPDATE erp_procurement.purchase_order
     SET status = 'CANCELLED', reinstate_pending = false, last_updated_at = now(), last_updated_by = p_actor
   WHERE id = h.id;
  -- Put the lines back exactly as the cancel left them so a later reinstate can find them again.
  UPDATE erp_procurement.purchase_order_line
     SET line_status = 'CANCELLED', remarks = h.cancellation_reason, last_updated_at = h.cancelled_at
   WHERE po_id = h.id AND line_status = 'OPEN';

  INSERT INTO erp_procurement.po_approval_log (po_id, action, from_status, to_status, remarks, actioned_by)
  VALUES (h.id, 'REJECTED', 'PENDING_APPROVAL', 'CANCELLED', p_remarks, p_actor);
END
$function$;

-- ───────────────────────────── STO ─────────────────────────────

CREATE OR REPLACE FUNCTION erp_procurement.reinstate_sto_request(p_sto_id uuid, p_reason text, p_actor uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE h erp_procurement.stock_transfer_order;
BEGIN
  IF nullif(btrim(p_reason), '') IS NULL THEN RAISE EXCEPTION 'STO_REINSTATE_REASON_REQUIRED'; END IF;
  SELECT * INTO h FROM erp_procurement.stock_transfer_order WHERE id = p_sto_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'STO_NOT_FOUND'; END IF;
  IF h.status <> 'CANCELLED' OR h.reinstate_pending THEN RAISE EXCEPTION 'STO_REINSTATE_BLOCKED'; END IF;
  -- The cancel of a consignment-distribution STO detached the mother CSN from it; that link cannot be rebuilt.
  IF h.sto_type = 'CONSIGNMENT_DISTRIBUTION' THEN RAISE EXCEPTION 'STO_REINSTATE_NOT_SUPPORTED'; END IF;
  IF EXISTS (SELECT 1 FROM erp_procurement.delivery_challan_line dl
             JOIN erp_procurement.stock_transfer_order_line l ON l.id = dl.sto_line_id
             JOIN erp_procurement.delivery_challan d ON d.id = dl.dc_id
             WHERE l.sto_id = h.id AND d.status <> 'CANCELLED') THEN
    RAISE EXCEPTION 'STO_REINSTATE_BLOCKED';
  END IF;

  UPDATE erp_procurement.stock_transfer_order
     SET status = 'PENDING_APPROVAL', reinstate_pending = true, reinstate_reason = btrim(p_reason),
         reinstate_requested_by = p_actor, reinstate_requested_at = now(),
         approved_at = NULL, approved_by = NULL, cutoff_date = NULL, last_updated_at = now(), last_updated_by = p_actor
   WHERE id = h.id;

  INSERT INTO erp_procurement.sto_approval_log (sto_id, action, from_status, to_status, remarks, actioned_by)
  VALUES (h.id, 'REINSTATE_REQUESTED', 'CANCELLED', 'PENDING_APPROVAL',
          format('Reinstate requested: %s | Was cancelled %s by %s: %s', btrim(p_reason), h.cancelled_at, h.cancelled_by, h.cancellation_reason),
          p_actor);
END
$function$;

CREATE OR REPLACE FUNCTION erp_procurement.reinstate_sto_restore_csns(p_sto_id uuid, p_actor uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE h erp_procurement.stock_transfer_order; r record; n integer := 0;
BEGIN
  SELECT * INTO h FROM erp_procurement.stock_transfer_order WHERE id = p_sto_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'STO_NOT_FOUND'; END IF;
  IF NOT h.reinstate_pending THEN RAISE EXCEPTION 'STO_REINSTATE_BLOCKED'; END IF;

  -- cancel_sto_atomic stamps the header and its CSNs with the same now() (one transaction).
  FOR r IN
    SELECT id, inactive_from_status FROM erp_procurement.consignment_note
     WHERE sto_id = h.id AND status = 'CAN' AND inactive_reason_code = 'CAN' AND inactive_from_status IS NOT NULL
       AND inactive_at = h.cancelled_at
     FOR UPDATE
  LOOP
    UPDATE erp_procurement.consignment_note
       SET status = r.inactive_from_status, inactive_reason_code = NULL, inactive_from_status = NULL,
           inactive_at = NULL, inactive_by = NULL, remarks = NULL, last_updated_at = now(), last_updated_by = p_actor
     WHERE id = r.id;
    INSERT INTO erp_procurement.csn_field_history (csn_id, field_name, old_value, new_value, changed_by)
    VALUES (r.id, 'status', 'CAN', r.inactive_from_status, p_actor),
           (r.id, 'inactive_from_status', r.inactive_from_status, NULL, p_actor);
    n := n + 1;
  END LOOP;

  UPDATE erp_procurement.stock_transfer_order
     SET reinstate_pending = false, last_reinstated_at = now(), last_reinstated_by = p_actor,
         cancelled_at = NULL, cancelled_by = NULL, cancellation_reason = NULL
   WHERE id = h.id;
  RETURN n;
END
$function$;

CREATE OR REPLACE FUNCTION erp_procurement.reinstate_sto_reject(p_sto_id uuid, p_actor uuid, p_remarks text)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE h erp_procurement.stock_transfer_order;
BEGIN
  SELECT * INTO h FROM erp_procurement.stock_transfer_order WHERE id = p_sto_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'STO_NOT_FOUND'; END IF;
  IF NOT h.reinstate_pending THEN RAISE EXCEPTION 'STO_REINSTATE_BLOCKED'; END IF;

  UPDATE erp_procurement.stock_transfer_order
     SET status = 'CANCELLED', reinstate_pending = false, last_updated_at = now(), last_updated_by = p_actor
   WHERE id = h.id;

  INSERT INTO erp_procurement.sto_approval_log (sto_id, action, from_status, to_status, remarks, actioned_by)
  VALUES (h.id, 'REJECTED', 'PENDING_APPROVAL', 'CANCELLED', p_remarks, p_actor);
END
$function$;

REVOKE ALL ON FUNCTION erp_procurement.reinstate_po_request(uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION erp_procurement.reinstate_po_restore_csns(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION erp_procurement.reinstate_po_reject(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION erp_procurement.reinstate_sto_request(uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION erp_procurement.reinstate_sto_restore_csns(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION erp_procurement.reinstate_sto_reject(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erp_procurement.reinstate_po_request(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION erp_procurement.reinstate_po_restore_csns(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION erp_procurement.reinstate_po_reject(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION erp_procurement.reinstate_sto_request(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION erp_procurement.reinstate_sto_restore_csns(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION erp_procurement.reinstate_sto_reject(uuid, uuid, text) TO service_role;

NOTIFY pgrst, 'reload schema';
