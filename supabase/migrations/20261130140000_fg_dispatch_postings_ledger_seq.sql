-- SO06 FG Movement Report: fg_dispatch_postings returns one row per dispatch posting, and a busy month has far more than the
-- 1000 rows PostgREST returns per request (CMP003 Nov 2026: 2007). The handler silently got only the first 1000, so a SKU whose
-- postings fell outside them showed a Total Dispatch but 0 in every dispatch-type column.
-- ledger_seq gives the rows a unique, stable order so the handler can page through all of them with .range().
DROP FUNCTION IF EXISTS erp_inventory.fg_dispatch_postings(uuid[], date, date);

CREATE FUNCTION erp_inventory.fg_dispatch_postings(p_company_ids uuid[], p_from date, p_to date)
 RETURNS TABLE(company_id uuid, material_id uuid, invoice_id uuid, posting_date date, qty numeric, ledger_seq bigint)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'erp_inventory', 'erp_master', 'public'
AS $function$
  SELECT l.company_id, l.material_id, sd.reference_document_id, l.posting_date, -l.posted_quantity, l.ledger_seq::bigint
  FROM erp_inventory.stock_ledger l
  JOIN erp_master.material_master m ON m.id = l.material_id AND m.material_type = 'FG'
  JOIN erp_inventory.stock_document sd ON sd.id = l.stock_document_id
  WHERE l.company_id = ANY (p_company_ids)
    AND l.posting_date >= p_from AND l.posting_date <= p_to
    AND l.stock_type_code = 'UNRESTRICTED'
    AND l.movement_type_code IN ('P601', 'P602')
  ORDER BY l.ledger_seq;
$function$;

REVOKE ALL ON FUNCTION erp_inventory.fg_dispatch_postings(uuid[], date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erp_inventory.fg_dispatch_postings(uuid[], date, date) TO service_role;

NOTIFY pgrst, 'reload schema';
