-- PO25 Material Requirement by Group — PROD ACL/menu rollout (operational MCP SQL, not a migration).
-- Owner 2026-12-08: everyone may open it (CAP_EVERYONE_REPORTS VIEW), Procurement menu, TX PO25.
-- One transaction: menu rows, new ACL version per active company, capture, snapshot, activate, menu rebuild, verify.
BEGIN;

CREATE TEMP TABLE o_before ON COMMIT DROP AS
SELECT p.auth_user_id, p.company_id, p.work_context_id, p.resource_code, p.action_code, p.decision, p.decision_reason, p.menu_visible
FROM acl.precomputed_acl_view p JOIN acl.acl_versions v USING (acl_version_id) WHERE v.is_active;

INSERT INTO erp_menu.menu_master (menu_code, resource_code, title, description, route_path, menu_type, universe, is_system, display_order, is_active, created_by, tx_code)
SELECT 'PROC_MTS_MATERIAL_REQ_BY_GROUP','PROC_MTS_MATERIAL_REQ_BY_GROUP','Material Requirement by Group',
 'PO25 -- RM / PM / INT needed per child group (under mother group) for a period, from the PO21 plan',
 '/dashboard/procurement/material-requirement-by-group','PAGE','ACL',false,24,true,'system','PO25'
WHERE NOT EXISTS (SELECT 1 FROM erp_menu.menu_master WHERE resource_code='PROC_MTS_MATERIAL_REQ_BY_GROUP');

INSERT INTO acl.menu_master (id, menu_code, display_name, description, is_system)
SELECT m.id, m.menu_code, m.title, 'PO25 report view', false
FROM erp_menu.menu_master m WHERE m.resource_code='PROC_MTS_MATERIAL_REQ_BY_GROUP'
  AND NOT EXISTS (SELECT 1 FROM acl.menu_master a WHERE a.menu_code=m.menu_code);

INSERT INTO erp_menu.menu_tree (parent_menu_id, child_menu_id, display_order, created_by)
SELECT '0041bbdf-a64c-4889-aa4f-223d256dc5f9', m.id, 24, 'system'
FROM erp_menu.menu_master m WHERE m.resource_code='PROC_MTS_MATERIAL_REQ_BY_GROUP'
  AND NOT EXISTS (SELECT 1 FROM erp_menu.menu_tree t WHERE t.child_menu_id=m.id);

INSERT INTO acl.capability_menu_actions (capability_code, menu_id, action, allowed, menu_visible)
SELECT 'CAP_EVERYONE_REPORTS', a.id, 'VIEW', true, true
FROM acl.menu_master a WHERE a.menu_code='PROC_MTS_MATERIAL_REQ_BY_GROUP'
  AND NOT EXISTS (SELECT 1 FROM acl.capability_menu_actions x WHERE x.capability_code='CAP_EVERYONE_REPORTS' AND x.menu_id=a.id AND x.action='VIEW');

CREATE TEMP TABLE o_old ON COMMIT DROP AS SELECT * FROM acl.acl_versions WHERE is_active;

DO $rollout$
DECLARE v record; new_id uuid; nn integer; u record;
BEGIN
  FOR v IN SELECT * FROM o_old ORDER BY company_id LOOP
    SELECT COALESCE(MAX(version_number),0)+1 INTO nn FROM acl.acl_versions WHERE company_id=v.company_id;
    INSERT INTO acl.acl_versions (company_id, version_number, description, is_active, created_by)
    VALUES (v.company_id, nn, 'PO25 Material Requirement by Group: everyone VIEW', false, v.created_by)
    RETURNING acl_version_id INTO new_id;
    PERFORM acl.capture_acl_version_source(new_id, v.company_id, v.created_by);
    PERFORM acl.generate_acl_snapshot(new_id, v.company_id);
    UPDATE acl.acl_versions SET is_active=false WHERE acl_version_id=v.acl_version_id;
    UPDATE acl.acl_versions SET is_active=true WHERE acl_version_id=new_id;
    FOR u IN SELECT DISTINCT auth_user_id, company_id, work_context_id FROM erp_acl.user_work_contexts WHERE company_id=v.company_id LOOP
      PERFORM public.rebuild_acl_menu_snapshot(u.auth_user_id, u.company_id, u.work_context_id);
    END LOOP;
  END LOOP;
END $rollout$;

DO $verify$
BEGIN
  IF EXISTS (
    (SELECT * FROM o_before WHERE resource_code<>'PROC_MTS_MATERIAL_REQ_BY_GROUP' EXCEPT
      SELECT p.auth_user_id,p.company_id,p.work_context_id,p.resource_code,p.action_code,p.decision,p.decision_reason,p.menu_visible
      FROM acl.precomputed_acl_view p JOIN acl.acl_versions v USING (acl_version_id) WHERE v.is_active AND p.resource_code<>'PROC_MTS_MATERIAL_REQ_BY_GROUP')
    UNION ALL
    (SELECT p.auth_user_id,p.company_id,p.work_context_id,p.resource_code,p.action_code,p.decision,p.decision_reason,p.menu_visible
      FROM acl.precomputed_acl_view p JOIN acl.acl_versions v USING (acl_version_id) WHERE v.is_active AND p.resource_code<>'PROC_MTS_MATERIAL_REQ_BY_GROUP'
      EXCEPT SELECT * FROM o_before WHERE resource_code<>'PROC_MTS_MATERIAL_REQ_BY_GROUP')
  ) THEN RAISE EXCEPTION 'PO25 rollout would change unrelated ACL decisions'; END IF;
  IF NOT EXISTS (SELECT 1 FROM acl.precomputed_acl_view p JOIN acl.acl_versions v USING (acl_version_id)
     WHERE v.is_active AND p.resource_code='PROC_MTS_MATERIAL_REQ_BY_GROUP' AND p.action_code='VIEW' AND p.decision='ALLOW')
  THEN RAISE EXCEPTION 'PO25 VIEW not ALLOWed for anyone'; END IF;
END $verify$;

COMMIT;
