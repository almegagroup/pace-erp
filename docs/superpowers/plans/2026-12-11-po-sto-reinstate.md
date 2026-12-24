# PO / STO Reinstate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A cancelled PO/STO can be reinstated under the same number; it goes to PENDING_APPROVAL, and on approval the original CSNs come back.

**Architecture:** One migration adds reinstate columns and plpgsql functions (request / restore-and-clear / reject, for PO and STO). Backend adds two request handlers and hooks the existing approve/reject/cancel handlers; frontend adds a Reinstate button and a pending tag. Executed natively in this session (the business owner said "Approve, build").

**Tech Stack:** Postgres (Supabase), Deno TypeScript handlers (`supabase/functions/api`), React (`frontend/src`).

**Spec:** `docs/superpowers/specs/2026-12-09-po-sto-reinstate-design.md`

## Global Constraints

- Same grant as cancel: `PROC_PO_CREATE:EDIT`, `PROC_STO_CREATE:EDIT`. No new ACL resource.
- Reject of a reinstate returns the document to **CANCELLED**, never DRAFT.
- Requester cannot approve their own reinstate (`reinstate_requested_by`).
- CSN restore matches PO CSNs by `status='CAN'`, `inactive_reason_code='CAN'`, `inactive_by = cancelled_by`, `inactive_at` in `[cancelled_at, cancelled_at + 60 s]`; STO by `inactive_at = cancelled_at`.
- Restore OR create CSNs, never both. Bulk PO creates none.
- CONSIGNMENT_DISTRIBUTION STO is not reinstatable.
- Schema change: migration file first, apply to dev then prod, reconcile `schema_migrations`, `NOTIFY pgrst, 'reload schema'` (CLAUDE.md §8A).
- Multi-step writes live in plpgsql functions (§8D). No `post_stock_movement` involved.

## Review Focus

- Group approve/reject containing a mix of ordinary pending POs and a reinstate PO (reject must send only the reinstate PO to CANCELLED).
- Reinstate of a PO cancelled while DRAFT (no CSNs) — approve must create CSNs once.
- Cancel pressed on a reinstate-pending PO/STO (withdrawal) must not re-stamp `cancelled_at`, or the later CSN match breaks.
- STO cancelled from DRAFT (no CSNs) vs from CREATED (CSNs in CAN).
- Reject then reinstate again: line `last_updated_at` must still equal `cancelled_at`.

---

### Task 1: Migration — columns, log CHECK, DB functions

**Files:** Create `supabase/migrations/20261211120000_po_sto_reinstate.sql`

**Interfaces (Produces):**
- `erp_procurement.reinstate_po_request(p_po_id uuid, p_reason text, p_actor uuid) returns void`
- `erp_procurement.reinstate_po_restore_csns(p_po_id uuid, p_actor uuid) returns integer` — restores CSNs, clears `reinstate_pending`/`cancelled_*`, sets `last_reinstated_*`; returns restored CSN count
- `erp_procurement.reinstate_po_reject(p_po_id uuid, p_actor uuid, p_remarks text) returns void`
- `erp_procurement.reinstate_sto_request(p_sto_id uuid, p_reason text, p_actor uuid) returns void`
- `erp_procurement.reinstate_sto_restore_csns(p_sto_id uuid, p_actor uuid) returns integer`
- `erp_procurement.reinstate_sto_reject(p_sto_id uuid, p_actor uuid, p_remarks text) returns void`
- Error codes: `PO_REINSTATE_BLOCKED`, `PO_REINSTATE_REASON_REQUIRED`, `STO_REINSTATE_BLOCKED`, `STO_REINSTATE_NOT_SUPPORTED`, `STO_REINSTATE_REASON_REQUIRED`

- [ ] Add to `purchase_order` and `stock_transfer_order`: `reinstate_pending boolean not null default false`, `reinstate_reason text`, `reinstate_requested_by uuid`, `reinstate_requested_at timestamptz`, `last_reinstated_at timestamptz`, `last_reinstated_by uuid`. Replace `po_approval_log_action_check` with one that also allows `REINSTATE_REQUESTED`.
- [ ] PO request: refuse unless status `CANCELLED`, not pending, reason non-empty, no line with `open_qty < ordered_qty`; set PENDING_APPROVAL + flags, clear `approved_*`; lines `CANCELLED` with `last_updated_at = cancelled_at` (or `remarks = cancellation_reason`) → `OPEN`, remarks null; write `po_approval_log` `REINSTATE_REQUESTED` whose remarks carry the reason and the original cancellation (who/when/why).
- [ ] PO restore: restore matching CSNs to `inactive_from_status`, clear `inactive_*` and remarks, insert `csn_field_history` rows for `status` and `inactive_from_status`; then clear flags and `cancelled_*`, set `last_reinstated_*`.
- [ ] PO reject: status → CANCELLED, lines OPEN → CANCELLED with `last_updated_at = cancelled_at` and `remarks = cancellation_reason`, flag cleared, log `REJECTED` (PENDING_APPROVAL → CANCELLED).
- [ ] STO request/restore/reject: same shape; request refuses CONSIGNMENT_DISTRIBUTION and any non-cancelled DO line, clears `cutoff_date`, logs `REINSTATE_REQUESTED` in `sto_approval_log`; restore matches CSNs on `sto_id`, `status='CAN'`, `inactive_at = cancelled_at`.
- [ ] `REVOKE ALL ... FROM PUBLIC; GRANT EXECUTE ... TO service_role;` for all six, then `NOTIFY pgrst, 'reload schema'`.
- [ ] Verify on dev in rolled-back transactions (DO block ending in `RAISE EXCEPTION`): a PO cancelled from CONFIRMED with CSNs → request → restore returns the CSN count and statuses match `inactive_from_status`; a DRAFT-cancelled PO → restore returns 0; request → reject returns to CANCELLED with lines CANCELLED and `last_updated_at = cancelled_at`; a second request after the reject succeeds.

### Task 2: Backend — request handlers, routes, ACL

**Files:** Modify `_core/procurement/po.handlers.ts`, `_core/procurement/sto.handlers.ts`, `_routes/procurement.routes.ts`, `_acl/route-acl-registry.ts`

**Interfaces (Produces):**
- `export async function reinstatePOHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response>` — `POST /api/procurement/purchase-orders/:id/reinstate`, body `{ reason }`; returns the enriched PO plus `warnings: [{ po_number, vendor }]`
- `export async function reinstateSTOHandler(req, ctx)` — `POST /api/procurement/stos/:id/reinstate`, body `{ reason }`; returns the hydrated STO

- [ ] Handlers: assert company scope (STO: `assertStoVisibleToContext`), reason required, call the request RPC, map `PO_REINSTATE_*`/`STO_REINSTATE_*` codes to 400/403/422, then `syncOrderGroupStatus` for a PO in a group. PO warning = non-cancelled POs of the same vendor and any of this PO's materials created after `cancelled_at`.
- [ ] Routes and registry entries mirroring the cancel ones (`PROC_PO_CREATE`/`PROC_STO_CREATE`, `EDIT`).
- [ ] `deno check` before/after (zero new errors); `node scripts/route-acl-registry-guard.mjs`.

### Task 3: Backend — hook approve / reject / cancel

**Files:** Modify `po.handlers.ts` (`approvePOHandler`, `approvePOOrderGroupHandler`, `rejectPOHandler`, `rejectPOOrderGroupHandler`, `cancelPOHandler`), `sto.handlers.ts` (`approveSTOHandler`, `rejectSTOHandler`, `cancelSTOHandler`, `transitionSto`)

**Interfaces:**
- Consumes: Task 1 functions.
- Produces: `transitionSto(sto, nextStatus, actor, remarks, options?: { skipCsnCreation?: boolean })`

- [ ] PO approve (single and group): for a PO with `reinstate_pending`, refuse when approver is `reinstate_requested_by` (`PROCUREMENT_SELF_APPROVAL_FORBIDDEN`), call `reinstate_po_restore_csns` before the existing CONFIRMED update, and skip `createCsnsForPo` when it returned > 0.
- [ ] PO reject (single and group): for a `reinstate_pending` PO call `reinstate_po_reject` (remarks required) instead of the DRAFT update; ordinary pending POs unchanged.
- [ ] STO approve: same self-approval rule; call `reinstate_sto_restore_csns`; pass `skipCsnCreation` when > 0. STO reject: `reinstate_sto_reject`.
- [ ] `cancelPOHandler` / `cancelSTOHandler` on a `reinstate_pending` document call the reject function ("Withdrawn") and return, so `cancelled_at` is not re-stamped.
- [ ] After a restore, append a null-ETA reschedule for each restored CSN via `erp_planning.save_inbound_eta_reschedule` (key `CSN|<id>`, material and `original_eta` from the CSN) — only for keys that have a current non-null reschedule.
- [ ] `deno check` before/after; `node scripts/company-scope-write-acl-guard.mjs`.

### Task 4: Frontend

**Files:** Modify `procurementApi.js`, `po/PODetailPage.jsx`, `sto/STODetailPage.jsx`, `po/POOrderGroupDetailPage.jsx`

**Interfaces (Produces):** `reinstatePurchaseOrder(id, { reason })`, `reinstateSTO(id, { reason })` in `procurementApi.js`.

- [ ] "Reinstate" action when `status === "CANCELLED"` (PO page; STO page for non-CONSIGNMENT_DISTRIBUTION), `openActionPrompt` for the reason, show any returned `warnings` in the success notice, then refresh.
- [ ] "Reinstate request" tag with reason on the PO detail header and on PO rows in the order-group page when `reinstate_pending`.
- [ ] `npx eslint` on touched files; `node scripts/jsx-no-undef-guard.mjs`; `node scripts/frontend-payload-guard.mjs`.

### Task 5: Apply and verify

- [ ] Apply the migration to dev, then prod (`execute_sql` + `schema_migrations` row + `NOTIFY pgrst`), run `node scripts/migration-integrity-check.mjs` SQL on both.
- [ ] Re-run Task 1's rolled-back tests on prod data shapes (read-only DO blocks that `RAISE EXCEPTION`).
- [ ] Final `deno check`, eslint and all guards; report what was not click-tested.
