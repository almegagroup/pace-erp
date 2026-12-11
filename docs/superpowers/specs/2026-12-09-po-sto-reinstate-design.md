# Reinstate a cancelled PO / STO (same number, through approval)

Status: DESIGN — waiting for business-owner approval. Nothing is built.
Date: 2026-12-09. Scope: Purchase Order + Stock Transfer Order (procurement).

## 1. Intent and why

A PO or STO cancelled by mistake cannot be brought back today. There is no undo anywhere in the code
(`cancelPOHandler`, `cancel_sto_atomic` only go one way). The only fix is a new PO/STO with a new number,
which also means new CSNs, a new approval and a changed number for the vendor. The business owner wants the
**same document number back, but only after an approval, exactly like a new document goes through approval.**

## 2. Goals / non-goals / anti-goals

Goals
- A "Reinstate" action on a CANCELLED PO / STO: same number, reason required, goes to PENDING_APPROVAL.
- The existing approver chain approves or rejects it (same inbox, same self-approval rule).
- On approval the **original CSNs come back with their original numbers** — no new CSN numbers.
- On rejection the document goes back to CANCELLED (never to DRAFT).
- Everything derived (order-group status, MTS planning, gate-entry eligibility, print) follows by itself.
- Full audit: who asked, why, who approved/rejected, what the original cancel was.

Non-goals
- No reinstate once any GRN / Delivery Order / dispatch exists on it (cancel is already blocked there, so a cancelled
  document normally has none — re-checked anyway).
- No editing during reinstate. Use the normal Amend after it is confirmed again.
- No bulk reinstate, no reinstate of CLOSED documents.
- CONSIGNMENT_DISTRIBUTION STOs are not reinstatable: their cancel already detached the mother CSN
  (`sto_id = NULL`, snapshot cleared), so the link cannot be rebuilt safely. The message tells the user to create a new STO.
- No hard "replacement exists" block (cannot be detected reliably) — a soft warning only.

Anti-goals (would make it a failure even if it "works")
- A second set of CSNs for the same PO/STO.
- A PO left half-way (PENDING_APPROVAL with no way back) after a reject or a withdrawal.
- The person who requested the reinstate approving it.
- A new ACL resource that ACL-MASTER (P0076) silently misses.

## 3. Facts the design rests on (verified 2026-12-09, prod + code)

- PO status check: DRAFT, PENDING_APPROVAL, APPROVED, CONFIRMED, CLOSED, CANCELLED. STO: DRAFT, PENDING_APPROVAL, CREATED, DISPATCHED, RECEIVED, CLOSED, CANCELLED.
- Prod today: 29 cancelled POs (all lines CANCELLED, 21 CSNs in CAN), 0 cancelled STOs.
- PO cancel (`po.handlers.ts` `cancelPOHandler`): header + OPEN/PARTIALLY_RECEIVED lines get the **same `nowIso`**
  (`cancelled_at` = line `last_updated_at`); CSNs in ORD/TRN/GED become `CAN` with `inactive_from_status`, `inactive_at`, `inactive_by`, `remarks`.
  It does **not** record the PO's previous status and writes no approval-log row.
- STO cancel (`erp_procurement.cancel_sto_atomic`): one transaction; CSNs get `inactive_at = now()` equal to `cancelled_at`.
- PO first approval creates CSNs (`createCsnsForPo`; Bulk POs create none). `po_order_group.status` is derived from member POs (`syncOrderGroupStatus`).
- There are four PO approve/reject entry points (`approvePOHandler`, `approvePOOrderGroupHandler`, `rejectPOHandler`, `rejectPOOrderGroupHandler`),
  two for STO (`approveSTOHandler`, `rejectSTOHandler`). A group reject sets every pending PO to DRAFT.
- `po_approval_log.action` has a CHECK (APPROVED / REJECTED / ESCALATED). `sto_approval_log` has no such CHECK.
- Cancel is gated by `PROC_PO_CREATE:EDIT` / `PROC_STO_CREATE:EDIT` in `route-acl-registry.ts`.
- MTS Planning keeps ETA reschedules by key `CSN|<csn id>` and they survive a cancel (this is how CSN 3000000454 showed a stale ETA).

## 4. Approaches considered

1. **Same number, straight into PENDING_APPROVAL, restore CSNs on approve — CHOSEN by the business owner (2026-12-09).**
   Smallest honest model of "approval like create"; reuses the existing approval inbox, approver chain and self-approval rule.
2. Back to DRAFT, user confirms again. Less code, but approval is only an optional flag at confirm, and approve would create new CSNs.
3. Separate reinstatement-request table with its own inbox. Cleanest audit, but a new table, a new screen and much more work.

## 5. Design

### 5.1 Data (one migration)
`purchase_order` and `stock_transfer_order` each get: `reinstate_pending boolean not null default false`, `reinstate_reason text`,
`reinstate_requested_by uuid`, `reinstate_requested_at timestamptz`, `last_reinstated_at timestamptz`, `last_reinstated_by uuid`.
`po_approval_log.action` CHECK gains `REINSTATE_REQUESTED`. Migration file first, then dev, then prod, with the usual
`schema_migrations` reconcile and `NOTIFY pgrst, 'reload schema'` (CLAUDE.md §8A).

### 5.2 Request (new route, one atomic DB function per document type — §8D)
`POST /api/procurement/purchase-orders/:id/reinstate` and `POST /api/procurement/stos/:id/reinstate`, body `{ reason }`.
ACL: the **same grant as cancel** (`PROC_PO_CREATE:EDIT`, `PROC_STO_CREATE:EDIT`) — reinstate is the inverse of cancel, so no new resource and nothing for ACL-MASTER to miss. Company scope is checked on the document's own company (STO: sending or receiving, as cancel does).

Eligibility (all re-checked in the DB function): status CANCELLED; not `reinstate_pending`; PO: no line with a receipt; STO: not CONSIGNMENT_DISTRIBUTION and no non-cancelled DO line; reason not empty.

In one transaction:
- status → PENDING_APPROVAL, `reinstate_pending = true`, requester/reason/time stored; `approved_at/by` cleared (as a fresh confirm does).
- PO: lines that cancel set (`line_status = CANCELLED` and `last_updated_at = purchase_order.cancelled_at`) go back to OPEN. STO: Bulk `cutoff_date` set by the cancel is cleared.
- Approval-log row `REINSTATE_REQUESTED` (CANCELLED → PENDING_APPROVAL) whose remarks carry the reason **and the original cancellation** (who, when, why) — this is where that history is kept.
- CSNs are **not** touched yet (they stay CAN until approval).
After the function: `syncOrderGroupStatus` for a PO in a group.
Soft warning returned to the screen (not a block): other non-cancelled POs/STOs with the same vendor (or company pair) and material created after `cancelled_at`.

### 5.3 Approve (hook in all four PO paths + `approveSTOHandler`)
If `reinstate_pending`:
- status → CONFIRMED (STO: CREATED), `approved_*` set, `reinstate_pending = false`, `last_reinstated_*` set, `cancelled_*` cleared (the facts live in the log row above).
- CSNs: restore every CSN of this PO/STO that the cancel inactivated — `status = CAN`, `inactive_reason_code = CAN`, `inactive_by = cancelled_by`,
  and `inactive_at` within 60 s after `cancelled_at` (STO: equal) — to its `inactive_from_status`; clear `inactive_*`, set remarks null, write the CSN field history.
  If there is **no** such CSN (PO was cancelled while DRAFT, or Bulk) run the existing first-approval path (`createCsnsForPo` / STO equivalent) instead. Never both.
- Self-approval: approver must differ from `reinstate_requested_by`, on top of the existing head-role check.
- Clear MTS Planning reschedules for the restored CSN keys via `save_inbound_eta_reschedule` (null ETA, append-only) so a stale ETA cannot come back.
- Approval-log `APPROVED`.

### 5.4 Reject (hook in `rejectPOHandler`, `rejectPOOrderGroupHandler`, `rejectSTOHandler`)
If `reinstate_pending`: status → CANCELLED (never DRAFT), PO lines → CANCELLED again, `reinstate_pending = false`, CSNs untouched, remarks required, log `REJECTED` (PENDING_APPROVAL → CANCELLED).
A group reject must treat reinstate-pending POs this way and ordinary pending POs as today.

### 5.5 Withdrawal and re-cancel
Calling cancel on a `reinstate_pending` document is accepted and simply clears the flag (header, lines, CSNs are already cancelled-state) — the requester's way to withdraw.
A reinstated document can be cancelled and reinstated again; each round writes its own log rows.

### 5.6 Screens
- PO and STO detail/list: "Reinstate" button when status is CANCELLED and the user holds the cancel grant; a reason box; the soft-warning list is shown before confirming.
- Pending documents show a "Reinstate request" tag (with reason and requester) on the detail and in the approval inbox; approve/reject buttons are the existing ones.
- Print: a PENDING_APPROVAL document is not printable (existing rule) and prints normally once CONFIRMED/CREATED.

### 5.7 What fixes itself (verified, no change needed)
MTS Planning/Requirement (cancelled POs excluded, pending/confirmed included), Gate Entry (needs OPEN lines), Print group (CANCELLED/CONFIRMED sets), order-group status.

## 6. Edge cases
| Case | Behaviour |
|---|---|
| PO cancelled while DRAFT | no CSNs to restore → normal CSN creation on approve |
| Bulk PO | no CSNs ever; lines/status only |
| A different CSN of the PO was cancelled earlier for its own reason | not restored (fails the actor/time match) |
| PO in an order group | group status follows members; group approve/reject handle the reinstate PO per 5.3/5.4 |
| Replacement PO already made | soft warning only; the business owner decides |
| GRN / DO appeared after cancel (should be impossible) | request refused |

## 7. Verification
`deno check` before/after on every touched handler, eslint on touched pages, all `scripts/*-guard.mjs` (route-ACL registry, JSX no-undef, company-scope),
migration-integrity check on dev and prod. Dev data tests, each rolled back: PO cancelled from CONFIRMED (with CSNs), from DRAFT, in a group, Bulk, STO; request → approve and request → reject; self-approval refused.
Only after that, one real prod PO is reinstated with the business owner watching.

## 8. Left to the builder (my calls, mark if changed)
- 60-second window for the CSN-restore match (PO cancel stamps header/lines with one timestamp and CSNs a few ms later).
- Where `cancelled_*` is read in the UI/reports before clearing it on approval (grep first; if any report depends on it, keep it and rely on `status` instead).
- STO CSNs are created only when the STO moves to CREATED (`transitionSto` → `prepareCsnsForSto` → `transition_sto_atomic(p_csns)`),
  so an STO cancelled from DRAFT/PENDING_APPROVAL has no CSNs. The restore branch must pass an empty `p_csns` when it restored the old ones and the normal list only when there was nothing to restore.
