-- "Import - cleared by vendor" (business owner, 2026-12-23).
--
-- Works like High Sea Sale: the PO stays on the Indian vendor, carries a Mother
-- Company, runs the Import CSN and uses the Mother Company's import lead time.
-- The difference: the vendor clears customs and bills PACE with GST, so invoice
-- verification treats the invoice as a domestic one (e.g. Wacker Chemie Korea ->
-- Wacker India -> PACE). The same vendor's plain domestic POs are unaffected.

ALTER TABLE erp_procurement.purchase_order
  DROP CONSTRAINT IF EXISTS ck_po_import_trade_type;
ALTER TABLE erp_procurement.purchase_order
  ADD CONSTRAINT ck_po_import_trade_type
  CHECK (import_trade_type IS NULL OR import_trade_type IN (
    'DIRECT_IMPORT', 'HIGH_SEA_SALE', 'BONDED_WAREHOUSE', 'EPCG_ADVANCE_AUTH', 'VENDOR_CLEARED'
  ));

ALTER TABLE erp_procurement.purchase_order
  DROP CONSTRAINT IF EXISTS ck_po_hss_mother_requires_hss;
ALTER TABLE erp_procurement.purchase_order
  ADD CONSTRAINT ck_po_hss_mother_requires_hss
  CHECK (hss_mother_vendor_id IS NULL OR import_trade_type IN ('HIGH_SEA_SALE', 'VENDOR_CLEARED'));

NOTIFY pgrst, 'reload schema';
