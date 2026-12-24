-- PO24 "Item Stock" tab: per company + item -- Current Stock (Unrestricted), QA Stock, In-transit, Open Qty.
-- Open Qty = open balance of CONFIRMED POs' OPEN / PARTIALLY_RECEIVED lines only (cancelled POs and knocked-off lines add nothing).
-- In-transit = dispatched CSNs (TRN / GED) not yet received, CONFIRMED POs only. Blocked stock is deliberately not shown.
-- All quantities are in the item's base UoM; a PO line in another UoM is converted through material_uom_conversion
-- (uom_mixed = true when a line could not be converted and was taken 1:1).
CREATE OR REPLACE FUNCTION erp_procurement.po_item_stock_report(p_company_ids uuid[], p_material_ids uuid[])
 RETURNS TABLE(company_id uuid, company_code text, material_id uuid, material_name text, uom_code text,
               current_stock numeric, qa_stock numeric, in_transit numeric, open_qty numeric, uom_mixed boolean)
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'erp_procurement', 'erp_master', 'erp_inventory', 'public'
AS $function$
  WITH stock AS (
    SELECT s.company_id, s.material_id,
           SUM(CASE WHEN s.stock_type_code = 'UNRESTRICTED' THEN s.quantity ELSE 0 END) AS current_stock,
           SUM(CASE WHEN s.stock_type_code = 'QUALITY_INSPECTION' THEN s.quantity ELSE 0 END) AS qa_stock
    FROM erp_inventory.stock_snapshot s
    WHERE s.company_id = ANY (p_company_ids) AND s.material_id = ANY (p_material_ids)
    GROUP BY s.company_id, s.material_id
  ),
  po_lines AS (
    SELECT po.company_id, l.material_id, l.id AS line_id, l.line_status, l.open_qty,
           CASE WHEN l.po_uom_code IS NOT DISTINCT FROM m.base_uom_code THEN 1
                ELSE (SELECT c.conversion_factor FROM erp_master.material_uom_conversion c
                       WHERE c.material_id = l.material_id AND c.from_uom_code = l.po_uom_code
                         AND c.to_uom_code = m.base_uom_code AND c.active AND COALESCE(c.variable_conversion, false) = false
                       LIMIT 1)
           END AS factor
    FROM erp_procurement.purchase_order po
    JOIN erp_procurement.purchase_order_line l ON l.po_id = po.id
    JOIN erp_master.material_master m ON m.id = l.material_id
    WHERE po.status = 'CONFIRMED' AND po.company_id = ANY (p_company_ids) AND l.material_id = ANY (p_material_ids)
  ),
  open_po AS (
    SELECT pl.company_id, pl.material_id,
           SUM(CASE WHEN pl.line_status IN ('OPEN', 'PARTIALLY_RECEIVED')
                    THEN GREATEST(COALESCE(pl.open_qty, 0), 0) * COALESCE(pl.factor, 1) ELSE 0 END) AS open_qty,
           BOOL_OR(pl.factor IS NULL AND pl.line_status IN ('OPEN', 'PARTIALLY_RECEIVED')) AS uom_mixed
    FROM po_lines pl
    GROUP BY pl.company_id, pl.material_id
  ),
  transit AS (
    SELECT pl.company_id, pl.material_id,
           SUM(GREATEST(COALESCE(c.dispatch_qty, 0) - COALESCE(c.total_received_qty, 0), 0) * COALESCE(pl.factor, 1)) AS in_transit,
           BOOL_OR(pl.factor IS NULL) AS uom_mixed
    FROM erp_procurement.consignment_note c
    JOIN po_lines pl ON pl.line_id = c.po_line_id
    WHERE c.status IN ('TRN', 'GED') AND c.company_id = ANY (p_company_ids)
    GROUP BY pl.company_id, pl.material_id
  ),
  keys AS (
    SELECT st.company_id, st.material_id FROM stock st
    UNION SELECT o.company_id, o.material_id FROM open_po o
    UNION SELECT t.company_id, t.material_id FROM transit t
  )
  SELECT k.company_id, co.company_code, k.material_id,
         COALESCE(NULLIF(m.document_name, ''), m.material_name) AS material_name, m.base_uom_code,
         COALESCE(st.current_stock, 0), COALESCE(st.qa_stock, 0), COALESCE(t.in_transit, 0), COALESCE(o.open_qty, 0),
         COALESCE(o.uom_mixed, false) OR COALESCE(t.uom_mixed, false)
  FROM keys k
  JOIN erp_master.companies co ON co.id = k.company_id
  JOIN erp_master.material_master m ON m.id = k.material_id
  LEFT JOIN stock st ON st.company_id = k.company_id AND st.material_id = k.material_id
  LEFT JOIN open_po o ON o.company_id = k.company_id AND o.material_id = k.material_id
  LEFT JOIN transit t ON t.company_id = k.company_id AND t.material_id = k.material_id
  ORDER BY co.company_code, material_name;
$function$;

REVOKE ALL ON FUNCTION erp_procurement.po_item_stock_report(uuid[], uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erp_procurement.po_item_stock_report(uuid[], uuid[]) TO service_role;
NOTIFY pgrst, 'reload schema';
