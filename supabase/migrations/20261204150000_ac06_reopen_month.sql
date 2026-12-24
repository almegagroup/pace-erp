/*
 * AC06 Reopen Month (feasibility §147).
 * - month flags + append-only audit events
 * - reopen_ac06_month(); close_ac06_month() re-close bookkeeping
 * - ACL: hidden resource ACC_SLOC_COSTING_REOPEN (WRITE=reopen, EDIT=edit/close-again while reopened)
 */
BEGIN;

ALTER TABLE erp_production.ac06_month
  ADD COLUMN IF NOT EXISTS is_reopened boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reopen_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reopened_at timestamptz,
  ADD COLUMN IF NOT EXISTS reopened_by uuid,
  ADD COLUMN IF NOT EXISTS reopen_reason text;

CREATE TABLE IF NOT EXISTS erp_production.ac06_month_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  month_id uuid NOT NULL REFERENCES erp_production.ac06_month(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES erp_master.companies(id),
  event_type text NOT NULL CHECK (event_type IN ('REOPENED', 'RATES_SAVED', 'CLOSED_AGAIN')),
  actor_id uuid,
  reason text,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ac06_month_event_month ON erp_production.ac06_month_event (month_id, created_at);
ALTER TABLE erp_production.ac06_month_event ENABLE ROW LEVEL SECURITY;
GRANT ALL ON erp_production.ac06_month_event TO service_role;

CREATE OR REPLACE FUNCTION erp_production.reopen_ac06_month(p_month_id uuid, p_actor uuid, p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = erp_production, public AS $$
DECLARE
  m erp_production.ac06_month%ROWTYPE;
  today_ist date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  this_month date := date_trunc('month', (now() AT TIME ZONE 'Asia/Kolkata'))::date;
  prev_month date := (date_trunc('month', (now() AT TIME ZONE 'Asia/Kolkata')) - interval '1 month')::date;
  arch_id uuid; snap jsonb; event_id uuid;
BEGIN
  IF COALESCE(btrim(p_reason), '') = '' THEN RAISE EXCEPTION 'AC06_REOPEN_REASON_REQUIRED'; END IF;
  SELECT * INTO m FROM erp_production.ac06_month WHERE id = p_month_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'AC06_MONTH_LOOKUP_FAILED'; END IF;
  IF m.status <> 'CLOSED' THEN RAISE EXCEPTION 'AC06_MONTH_NOT_CLOSED'; END IF;
  IF m.rate_month NOT IN (this_month, prev_month) THEN RAISE EXCEPTION 'AC06_REOPEN_WINDOW_EXPIRED'; END IF;

  SELECT id INTO arch_id FROM erp_production.ac06_month_archive WHERE source_month_id = m.id;
  IF arch_id IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'material_id', l.material_id, 'sloc_group', l.source_sloc_group_id_snapshot, 'rate', l.rate,
      'wastage_other_pct', l.wastage_other_pct, 'effective_date', l.effective_date,
      'verification_status', l.verification_status)), '[]'::jsonb)
      INTO snap FROM erp_production.ac06_month_archive_line l WHERE l.archive_id = arch_id;
    DELETE FROM erp_production.ac06_month_archive WHERE id = arch_id;
  END IF;

  UPDATE erp_production.ac06_month
     SET status = 'OPEN', closed_at = NULL, closed_by = NULL, is_reopened = true,
         reopen_count = reopen_count + 1, reopened_at = now(), reopened_by = p_actor, reopen_reason = btrim(p_reason),
         last_updated_at = now(), last_updated_by = p_actor
   WHERE id = m.id;

  INSERT INTO erp_production.ac06_month_event (month_id, company_id, event_type, actor_id, reason, detail)
  VALUES (m.id, m.company_id, 'REOPENED', p_actor, btrim(p_reason), jsonb_build_object('previous_archive_lines', COALESCE(snap, '[]'::jsonb)))
  RETURNING id INTO event_id;
  RETURN event_id;
END;
$$;
REVOKE ALL ON FUNCTION erp_production.reopen_ac06_month(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION erp_production.reopen_ac06_month(uuid, uuid, text) TO service_role;

-- close_ac06_month: same body as the live version + re-close bookkeeping.
CREATE OR REPLACE FUNCTION erp_production.close_ac06_month(p_month_id uuid, p_closed_by uuid DEFAULT NULL::uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = erp_production, public AS $$
DECLARE
  source_month erp_production.ac06_month%ROWTYPE;
  archive_id uuid;
BEGIN
  SELECT * INTO source_month FROM erp_production.ac06_month WHERE id = p_month_id FOR UPDATE;
  IF NOT FOUND OR source_month.status <> 'OPEN' THEN
    RAISE EXCEPTION 'AC06_MONTH_CLOSED';
  END IF;

  INSERT INTO erp_production.ac06_month_archive(source_month_id, company_id, rate_month, archived_by)
  VALUES (source_month.id, source_month.company_id, source_month.rate_month, p_closed_by)
  RETURNING id INTO archive_id;

  INSERT INTO erp_production.ac06_month_archive_line(
    archive_id, material_id, material_code_snapshot, material_external_code_snapshot, material_name_snapshot,
    base_uom_code_snapshot, source_sloc_group_id_snapshot, source_sloc_group_name_snapshot, costing_group_id_snapshot,
    costing_group_name_snapshot, rate, wastage_other_pct, verification_status, rate_changed_at, verified_at, verified_by,
    excluded_from_rate_input, display_order, effective_date
  )
  SELECT archive_id, line.material_id, material.pace_code, material.external_code, material.material_name,
         material.base_uom_code, line.source_sloc_group_id, sloc.group_name, line.costing_group_id, line.costing_group_name_snapshot,
         line.rate, line.wastage_other_pct, line.verification_status, line.rate_changed_at, line.verified_at, line.verified_by,
         line.excluded_from_rate_input, line.display_order, line.effective_date
    FROM erp_production.ac06_month_line line
    LEFT JOIN erp_master.material_master material ON material.id = line.material_id
    JOIN erp_production.ac06_sloc_group sloc ON sloc.id = line.source_sloc_group_id
   WHERE line.month_id = source_month.id;

  INSERT INTO erp_production.ac06_month_archive_group_config(
    archive_id, source_sloc_group_id_snapshot, source_sloc_group_name_snapshot,
    costing_group_id_snapshot, costing_group_name_snapshot, material_id
  )
  SELECT archive_id, config.source_sloc_group_id, config.source_sloc_group_name_snapshot,
         config.costing_group_id, config.costing_group_name_snapshot, config.material_id
    FROM erp_production.ac06_month_group_config config
   WHERE config.month_id = source_month.id;

  UPDATE erp_production.ac06_month
     SET status = 'CLOSED', closed_at = now(), closed_by = p_closed_by, is_reopened = false,
         last_updated_at = now(), last_updated_by = p_closed_by
   WHERE id = source_month.id;

  IF source_month.is_reopened THEN
    INSERT INTO erp_production.ac06_month_event (month_id, company_id, event_type, actor_id)
    VALUES (source_month.id, source_month.company_id, 'CLOSED_AGAIN', p_closed_by);
  END IF;
  RETURN archive_id;
END;
$$;
REVOKE ALL ON FUNCTION erp_production.close_ac06_month(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION erp_production.close_ac06_month(uuid, uuid) TO service_role;

-- ── ACL: hidden operation resource + capability ─────────────────────────────
INSERT INTO erp_menu.menu_master (menu_code, resource_code, title, description, route_path, menu_type, universe, is_system, display_order, is_active, created_by, tx_code)
VALUES ('ACC_SLOC_COSTING_REOPEN', 'ACC_SLOC_COSTING_REOPEN', 'AC06 Reopen Month Operation', 'Hidden AC06 reopen/edit-after-reopen operation.', '/__acl/ac06-reopen', 'PAGE', 'ACL', true, 0, false, 'system', NULL)
ON CONFLICT (menu_code) DO NOTHING;
INSERT INTO acl.menu_master (menu_code, display_name, description, is_system)
VALUES ('ACC_SLOC_COSTING_REOPEN', 'AC06 Reopen Month Operation', 'Hidden AC06 reopen/edit-after-reopen operation.', true)
ON CONFLICT (menu_code) DO NOTHING;
INSERT INTO acl.module_resource_map (module_code, resource_code) VALUES ('MOD_ACCOUNTS', 'ACC_SLOC_COSTING_REOPEN') ON CONFLICT DO NOTHING;
INSERT INTO acl.capabilities (capability_code, capability_name, description, is_system)
VALUES ('CAP_AC06_REOPEN', 'AC06 Reopen Month', 'Reopen a closed AC06 month, edit rates while reopened, close again (Auditor/Director/ACL-MASTER).', true)
ON CONFLICT (capability_code) DO NOTHING;
INSERT INTO acl.role_capabilities (role_code, capability_code)
VALUES ('DIRECTOR', 'CAP_AC06_REOPEN'), ('L1_AUDITOR', 'CAP_AC06_REOPEN'), ('L2_AUDITOR', 'CAP_AC06_REOPEN')
ON CONFLICT DO NOTHING;
-- Mirror exactly the work contexts that already carry AC06 authority for these audiences.
INSERT INTO acl.work_context_capabilities (work_context_id, capability_code)
SELECT DISTINCT wcc.work_context_id, 'CAP_AC06_REOPEN'
  FROM acl.work_context_capabilities wcc
 WHERE wcc.capability_code IN ('CAP_AC06_CLOSE_AUDITOR', 'CAP_AC06_VIEW_DIRECTOR', 'CAP_AC06_ACL_MASTER')
ON CONFLICT DO NOTHING;
INSERT INTO acl.capability_menu_actions (capability_code, menu_id, action, allowed, menu_visible)
SELECT 'CAP_AC06_REOPEN', mm.id, a.action, true, false
  FROM acl.menu_master mm CROSS JOIN (VALUES ('WRITE'), ('EDIT')) AS a(action)
 WHERE mm.menu_code = 'ACC_SLOC_COSTING_REOPEN'
ON CONFLICT DO NOTHING;

-- New immutable ACL version per company whose contexts just received the capability.
DO $$
DECLARE cur record; next_id uuid;
BEGIN
  FOR cur IN
    SELECT DISTINCT av.acl_version_id, av.company_id, av.version_number, av.created_by
      FROM acl.acl_versions av
      JOIN erp_acl.work_contexts wc ON wc.company_id = av.company_id
      JOIN acl.work_context_capabilities wcc ON wcc.work_context_id = wc.work_context_id AND wcc.capability_code = 'CAP_AC06_REOPEN'
     WHERE av.is_active
  LOOP
    INSERT INTO acl.acl_versions (company_id, version_number, description, is_active, created_by)
    VALUES (cur.company_id, cur.version_number + 1, 'AC06 reopen month authority', false, cur.created_by)
    RETURNING acl_version_id INTO next_id;
    PERFORM acl.capture_acl_version_source(next_id, cur.company_id, cur.created_by);
    PERFORM acl.generate_acl_snapshot(next_id, cur.company_id);
    UPDATE acl.acl_versions SET is_active = false WHERE acl_version_id = cur.acl_version_id;
    UPDATE acl.acl_versions SET is_active = true WHERE acl_version_id = next_id;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
