/*
 * File-Path: supabase/functions/api/_core/procurement/reinstate.shared.ts
 * Purpose: Shared pieces of the PO / STO "reinstate a cancelled document" flow (design:
 *          docs/superpowers/specs/2026-12-09-po-sto-reinstate-design.md).
 * Authority: Backend
 */
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";

type JsonRecord = Record<string, unknown>;

// DB error message (the plpgsql exception text) -> HTTP status, shared by the PO and STO reinstate handlers.
export function reinstateErrorStatus(code: string): number {
  if (code === "PROCUREMENT_PO_NOT_FOUND" || code === "STO_NOT_FOUND") return 404;
  if (code === "COMPANY_SCOPE_VIOLATION") return 403;
  if (code.includes("REASON_REQUIRED")) return 400;
  if (code.includes("BLOCKED") || code.includes("NOT_SUPPORTED")) return 422;
  return 500;
}

// A restored CSN must not come back carrying an ETA reschedule made before the cancel: MTS Planning keeps reschedules
// by key `CSN|<csn id>` and they survive a cancel (found 2026-11-28 -- CSN 3000000454 showed a stale 06/12 ETA).
// The table is append-only, so "clearing" is a new version with no rescheduled ETA, saved through the normal RPC.
// Best effort: a failure here is logged and never blocks the approval.
export async function clearStaleCsnReschedules(csnIds: string[], actor: string): Promise<number> {
  const ids = [...new Set(csnIds.filter(Boolean))];
  if (ids.length === 0) return 0;
  try {
    const rows = await fetchInChunks<JsonRecord>(ids.map((id) => `CSN|${id}`), (chunk) =>
      serviceRoleClient.schema("erp_planning").from("inbound_eta_reschedule")
        .select("company_id, reschedule_key, material_id, original_eta, rescheduled_eta")
        .eq("is_current", true).not("rescheduled_eta", "is", null).in("reschedule_key", chunk));
    // INDEPENDENT: each key is its own append-only row, no ordering between them.
    const results = await Promise.all(rows.map((row) =>
      serviceRoleClient.schema("erp_planning").rpc("save_inbound_eta_reschedule", {
        p_company_id: row.company_id,
        p_actor: actor,
        p_rows: [{
          reschedule_key: row.reschedule_key,
          material_id: row.material_id,
          original_eta: row.original_eta,
          rescheduled_eta: null,
          reason: "Cleared: document reinstated after cancel",
        }],
      })
    ));
    for (const result of results) {
      if (result.error) console.error("REINSTATE_RESCHEDULE_CLEAR_FAILED", JSON.stringify(result.error));
    }
    return rows.length;
  } catch (error) {
    console.error("REINSTATE_RESCHEDULE_CLEAR_FAILED", error);
    return 0;
  }
}
