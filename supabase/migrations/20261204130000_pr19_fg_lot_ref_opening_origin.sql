-- PR19 on an opening-origin / return-origin FG batch left the FG OUT leg with a blank
-- source_lot_ref: the trigger only inherits the lot through reversal_document_id, and those
-- batches have no original Packing-PO posting to point at (reversalOfId = NULL, §104.9).
-- Reports then showed the Material Document number as "Packing PO Number" whenever the
-- date filter excluded the batch's own opening/return row.
--
-- Fix: for a PARTIAL_REV FG OUT leg with no reversal link, take the lot from the batch's
-- Packing PO -- but ONLY when that is unambiguous (exactly one Packing PO for this SKU and
-- batch). Several Packing POs on one batch (balance-barrel case) stay blank, same as before,
-- rather than guessing.
--
-- Existing 4 rows (PR19 9600000001/03/04/05) are backfilled with the same rule; stock_ledger
-- guard goes down and back up in this one transaction (same method as the movement-type backfill).

CREATE OR REPLACE FUNCTION erp_inventory.derive_source_lot_ref()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_doc erp_inventory.stock_document%ROWTYPE;
  v_po  text;
  v_cnt int;
BEGIN
  -- caller যা-ই পাঠাক, উপেক্ষা করা হয় — মান সবসময় derive হয়
  SELECT * INTO v_doc FROM erp_inventory.stock_document WHERE id = NEW.stock_document_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  -- ১. Reversal/correction: মূল posting যে লটের, এটাও সেই লটের।
  --    এতেই PR19 / COR6 / Packing PO reverse আপনাআপনি ঠিক থাকে — ওরা সবাই
  --    reversal_document_id পাঠায়, তাই আলাদা কোনো কাজ লাগে না।
  IF v_doc.reversal_document_id IS NOT NULL THEN
    SELECT d.source_lot_ref INTO NEW.source_lot_ref
    FROM erp_inventory.stock_document d WHERE d.id = v_doc.reversal_document_id;

  -- ২. নতুন FG লট তৈরি
  ELSIF v_doc.reference_document_type = 'PACK_PO'
    AND v_doc.movement_type_code = 'P101'
    AND NEW.direction = 'IN' THEN
    NEW.source_lot_ref := v_doc.reference_document_number;

  -- ৩. PR19 on an opening/return-origin FG batch: no original posting to inherit from.
  --    Use the batch's Packing PO if there is exactly one for this SKU + batch.
  ELSIF v_doc.reference_document_type = 'PARTIAL_REV'
    AND NEW.direction = 'OUT'
    AND NEW.batch_number IS NOT NULL THEN
    SELECT count(*), min(po.po_number) INTO v_cnt, v_po
    FROM erp_production.packing_order po
    WHERE po.material_id = NEW.material_id
      AND po.batch_number = NEW.batch_number
      AND po.status = 'FINAL';
    IF v_cnt = 1 THEN
      NEW.source_lot_ref := v_po;
    END IF;
  END IF;

  -- document row-এও একই মান রাখা হচ্ছে, যাতে report দুই দিক থেকেই পড়তে পারে
  IF NEW.source_lot_ref IS NOT NULL THEN
    UPDATE erp_inventory.stock_document
    SET source_lot_ref = NEW.source_lot_ref
    WHERE id = NEW.stock_document_id AND source_lot_ref IS DISTINCT FROM NEW.source_lot_ref;
  END IF;

  RETURN NEW;
END;
$function$;

-- Backfill (idempotent: only rows still blank are touched)
DROP RULE IF EXISTS stock_ledger_no_update ON erp_inventory.stock_ledger;
DROP RULE IF EXISTS stock_ledger_no_delete ON erp_inventory.stock_ledger;

WITH target AS (
  SELECT sl.id AS ledger_id, sd.id AS doc_id,
         (SELECT min(po.po_number) FROM erp_production.packing_order po
           WHERE po.material_id = sl.material_id AND po.batch_number = sl.batch_number AND po.status = 'FINAL') AS po_number,
         (SELECT count(*) FROM erp_production.packing_order po
           WHERE po.material_id = sl.material_id AND po.batch_number = sl.batch_number AND po.status = 'FINAL') AS n_po
  FROM erp_inventory.stock_ledger sl
  JOIN erp_inventory.stock_document sd ON sd.id = sl.stock_document_id
  WHERE sd.reference_document_type = 'PARTIAL_REV'
    AND sl.direction = 'OUT'
    AND sl.source_lot_ref IS NULL
    AND sl.batch_number IS NOT NULL
), upd AS (
  UPDATE erp_inventory.stock_ledger sl
  SET source_lot_ref = t.po_number
  FROM target t
  WHERE sl.id = t.ledger_id AND t.n_po = 1
  RETURNING t.doc_id, sl.source_lot_ref
)
UPDATE erp_inventory.stock_document sd
SET source_lot_ref = u.source_lot_ref
FROM upd u
WHERE sd.id = u.doc_id AND sd.source_lot_ref IS DISTINCT FROM u.source_lot_ref;

CREATE RULE stock_ledger_no_update AS ON UPDATE TO erp_inventory.stock_ledger DO INSTEAD NOTHING;
CREATE RULE stock_ledger_no_delete AS ON DELETE TO erp_inventory.stock_ledger DO INSTEAD NOTHING;
