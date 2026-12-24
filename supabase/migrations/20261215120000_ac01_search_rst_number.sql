-- AC01 search: a GRN can also be found by its RST (weighbridge slip) number.
-- Same function as before; only the extra RST predicate is new.
CREATE OR REPLACE FUNCTION erp_procurement.ac01_visible_goods_receipts(p_company_id uuid, p_search text DEFAULT NULL::text)
 RETURNS SETOF erp_procurement.goods_receipt
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT g.*
  FROM erp_procurement.goods_receipt AS g
  WHERE (
      p_company_id IS NULL
      OR g.company_id = p_company_id
      OR EXISTS (SELECT 1 FROM erp_procurement.landed_cost AS lc
                 WHERE lc.grn_id = g.id AND lc.itc_owner_company_id = p_company_id)
      OR EXISTS (SELECT 1 FROM erp_procurement.purchase_order AS po
                 WHERE po.id = g.po_id AND po.company_id = p_company_id AND COALESCE(po.crcp_enabled, false))
      OR EXISTS (SELECT 1 FROM erp_procurement.stock_transfer_order AS s
                 WHERE s.id = g.sto_id AND s.receiving_company_id = p_company_id AND COALESCE(s.crcp_enabled, false))
    )
    AND (
      NULLIF(btrim(p_search), '') IS NULL
      OR strpos(lower(COALESCE(g.grn_number, '')), lower(btrim(p_search))) > 0
      OR strpos(lower(COALESCE(g.invoice_number, '')), lower(btrim(p_search))) > 0
      OR strpos(lower(COALESCE(g.lr_number, '')), lower(btrim(p_search))) > 0
      OR strpos(lower(COALESCE(g.rst_number, '')), lower(btrim(p_search))) > 0
      OR EXISTS (SELECT 1 FROM erp_master.vendor_master AS v
                 WHERE v.id = g.vendor_id AND strpos(lower(COALESCE(v.vendor_name, '')), lower(btrim(p_search))) > 0)
      OR EXISTS (SELECT 1 FROM erp_master.material_master AS m
                 WHERE m.id = g.material_id
                   AND (strpos(lower(COALESCE(m.material_name, '')), lower(btrim(p_search))) > 0
                        OR strpos(lower(COALESCE(m.external_code, '')), lower(btrim(p_search))) > 0))
    );
$function$;
