/*
 * File-Path: supabase/functions/api/_core/procurement/do_unified.handlers.ts
 * Domain: PROCUREMENT / Sales
 * Purpose: DO (Delivery Order, TX SO03) §133.12 unified redesign — a DO is
 *          now per-VEHICLE and can carry lines from multiple SO/STO
 *          documents at once (previously exactly one source document per
 *          DO, §113.13's delivery_order.handlers.ts — left untouched for
 *          historical single-source DOs, this file is purely additive).
 *          Page 1 "Add SO"/"Add STO" drawer content lives here; the line
 *          source branches by dispatch_type per §133.12-addendum:
 *          DEPENDENT_* reads through sales_order_map_allocation (an FO or
 *          manual-customer-address mapping, §133.9), INDEPENDENT_* reads
 *          straight from sales_order_line (Ship-To already fixed at SO
 *          create, no mapping step exists for these).
 * Authority: Backend
 */

import type { ContextResolution } from "../../_pipeline/context.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { errorResponse, okResponse } from "../response.ts";
import { assertCompanyScope } from "../../_shared/companyScope.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { todayIsoInKolkata } from "../../_shared/dateUtils.ts";
import { isManualDocumentDateWithinWindow, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE } from "../../_shared/manualDocumentDateWindow.ts";
import { readAclSnapshotDecisionAny } from "../../_shared/acl_snapshot.ts";
import { hasPhysicalInventoryBlock, hasPhysicalInventoryBlockForBatch } from "../../_shared/physicalInventoryBlock.ts";
import { getAvailableQty } from "./delivery_order.handlers.ts";
import { deriveSalesInvoiceGstType, getSnapshotForIssue } from "./sales_order.handlers.ts";
import { syncDdDeliveryOrderReservation } from "./dd_reservation.ts";
import {
  assertPhase3PostingDateMatch,
  isHistoricalBackfillInvoiceDate,
  resolveBackfillPhase,
  resolvePhase1PostingDate,
  type BackfillClassification,
} from "../../_shared/dispatchBackfillPosting.ts";
import { canUseDependentDepotBacklogTallyDate, canUseFgStoBacklogTallyDate, ddTallyDateFloor, isDdTallyDateWithinGrace } from "../../_shared/dispatchBacklogWindow.ts";

type JsonRecord = Record<string, unknown>;
type ProcurementHandlerContext = {
  context: Extract<ContextResolution, { status: "RESOLVED" }>;
  request_id: string;
  auth_user_id: string;
  roleCode: string;
};

const DEPENDENT_DISPATCH_TYPES = new Set(["DEPENDENT_DIRECT", "DEPENDENT_DEPOT", "DEPENDENT_NO_INBOUND"]);
const QTY_TOL = 0.0001;
// §133.13 -- same set delivery_order.handlers.ts's createPgiInvoiceHandler
// uses (not exported there, small enough to duplicate rather than widen
// that file's export surface for one Set).
const EXCLUSIVE_FREIGHT_TERMS = new Set(["FREIGHT_SEPARATE", "FREIGHT_AT_ACTUALS", "EX_TRANSPORTER_GODOWN"]);
const STO_FREIGHT_TERMS = new Set(["FOR", "FREIGHT_SEPARATE", "FREIGHT_AT_ACTUALS", "EX_TRANSPORTER_GODOWN"]);
const GST_TREATMENTS = new Set(["INCLUSIVE", "EXCLUSIVE"]);

function toTrimmedString(value: unknown): string {
  return String(value ?? "").trim();
}
function toUpperTrimmedString(value: unknown): string {
  return toTrimmedString(value).toUpperCase();
}
function parsePositiveNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}
function parseNullableNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function parseBody(req: Request): Promise<JsonRecord> {
  return req.json().catch(() => ({} as JsonRecord));
}
function getIdFromPath(req: Request): string {
  return new URL(req.url).pathname.split("/").filter(Boolean)[3] ?? "";
}
function todayIsoDate(): string {
  return todayIsoInKolkata();
}
function doErrorResponse(req: Request, ctx: ProcurementHandlerContext, code: string, status: number, message: string): Response {
  return errorResponse(code, message, ctx.request_id, "NONE", status, {}, req);
}
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The ordinary SO03 handler remains the source of truth for every validation
// and for the payload passed to the established atomic create RPC.  Bulk DO
// save opts into this tiny bridge only after those checks have passed.  The
// database wrapper records the group outcome in the *same transaction* as
// the existing create RPC, so a lost HTTP response can be reconciled safely.
function readBulkSubmissionContext(body: JsonRecord): {
  submissionId: string;
  groupKey: string;
  fingerprint: string;
  patch: JsonRecord;
} | null {
  const submissionId = toTrimmedString(body.bulk_submission_id);
  const groupKey = toTrimmedString(body.bulk_submission_group_key);
  const fingerprint = toTrimmedString(body.bulk_submission_fingerprint);
  const patch = body.bulk_submission_patch && typeof body.bulk_submission_patch === "object"
    && !Array.isArray(body.bulk_submission_patch) ? body.bulk_submission_patch as JsonRecord : {};
  if (!submissionId && !groupKey && !fingerprint) return null;
  if (!UUID_PATTERN.test(submissionId) || !UUID_PATTERN.test(groupKey) || !/^[a-f0-9]{64}$/i.test(fingerprint)) {
    throw new Error("DO_BULK_SUBMISSION_IDENTITY_INVALID");
  }
  return { submissionId, groupKey, fingerprint: fingerprint.toLowerCase(), patch };
}

async function saveBulkSubmissionGroupAtomic(
  submission: NonNullable<ReturnType<typeof readBulkSubmissionContext>>,
  companyId: string,
  actorId: string,
  sourceReference: string,
  deferred: boolean,
  payload: JsonRecord,
): Promise<{ dcId: string; reused: boolean }> {
  const { data, error } = await serviceRoleClient.schema("erp_procurement").rpc("save_bulk_delivery_order_submission_group_atomic", {
    p_submission_id: submission.submissionId,
    p_group_key: submission.groupKey,
    p_company_id: companyId,
    p_actor: actorId,
    p_source_reference: sourceReference,
    p_deferred: deferred,
    p_payload_fingerprint: submission.fingerprint,
    p_header: payload.header,
    p_sources: payload.sources,
    p_lines: payload.lines,
    p_patch: submission.patch,
  });
  const outcome = data && typeof data === "object" && !Array.isArray(data) ? data as JsonRecord : null;
  if (error || !outcome) throw new Error("DO_BULK_SUBMISSION_ATOMIC_SAVE_FAILED");
  if (toUpperTrimmedString(outcome.status) !== "CREATED" || !toTrimmedString(outcome.dc_id)) {
    throw new Error(toTrimmedString(outcome.error_code) || "DO_BULK_CREATE_FAILED");
  }
  return { dcId: toTrimmedString(outcome.dc_id), reused: outcome.reused === true };
}

async function generateProcurementDocNumber(docType: string): Promise<string> {
  const { data, error } = await serviceRoleClient.schema("erp_procurement").rpc("generate_doc_number", { p_doc_type: docType });
  if (error || !data) throw new Error("PROCUREMENT_DOC_NUMBER_FAILED");
  return String(data);
}

// §133.12 — a line/allocation's remaining balance = its own total qty minus
// every non-cancelled DO's already-drawn quantity against it by default.  A
// Depot SO is the explicit exception: the owner locked that a cancelled Depot
// DO consumes its SO quantity permanently, so its direct SO-line calculation
// opts in to including cancelled rows. Generalizes
// delivery_order.handlers.ts's old fetchLockedLineIds (a boolean lock) into
// a running sum, since one vehicle no longer has to take a line's entire
// remaining balance at once (§133.12 Page 1 point 3).
async function computeDrawnQtyByColumn(
  column: "so_line_id" | "sto_line_id" | "so_map_allocation_id" | "packing_order_id",
  ids: string[],
  excludeDcId?: string,
  includeCancelled = false,
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (ids.length === 0) return map;
  const rows = await fetchInChunks<JsonRecord>(ids, (chunk) => {
    let query = serviceRoleClient
      .schema("erp_procurement")
      .from("delivery_challan_line")
      .select(`${column}, quantity, delivery_challan!inner(status)`)
      .in(column, chunk);
    if (!includeCancelled) query = query.neq("delivery_challan.status", "CANCELLED");
    if (excludeDcId) query = query.neq("dc_id", excludeDcId);
    return query;
  });
  for (const row of rows) {
    const key = toTrimmedString(row[column]);
    if (!key) continue;
    map.set(key, (map.get(key) ?? 0) + Number(row.quantity ?? 0));
  }
  return map;
}

// A Packing PO can be allocated to more than one FO. Keep the FO-specific
// dispatched total separate from its overall production-output balance.
async function computeDrawnQtyByFoPackingOrder(packingOrderIds: string[], excludeDcId?: string): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (packingOrderIds.length === 0) return map;
  const lines = await fetchInChunks<JsonRecord>(packingOrderIds, (chunk) => {
    let query = serviceRoleClient.schema("erp_procurement").from("delivery_challan_line")
      .select("packing_order_id, so_map_allocation_id, quantity, delivery_challan!inner(status)")
      .in("packing_order_id", chunk).neq("delivery_challan.status", "CANCELLED");
    if (excludeDcId) query = query.neq("dc_id", excludeDcId);
    return query;
  });
  const allocationIds = [...new Set(lines.map((row) => toTrimmedString(row.so_map_allocation_id)).filter(Boolean))];
  const allocations = allocationIds.length
    ? await fetchInChunks<JsonRecord>(allocationIds, (chunk) => serviceRoleClient.schema("erp_procurement")
      .from("sales_order_map_allocation").select("id, fo_id").in("id", chunk))
    : [];
  const foByAllocationId = new Map(allocations.map((row) => [toTrimmedString(row.id), toTrimmedString(row.fo_id)]));
  for (const line of lines) {
    const foId = foByAllocationId.get(toTrimmedString(line.so_map_allocation_id));
    const packingOrderId = toTrimmedString(line.packing_order_id);
    if (!foId || !packingOrderId) continue;
    const key = `${foId}:${packingOrderId}`;
    map.set(key, (map.get(key) ?? 0) + Number(line.quantity ?? 0));
  }
  return map;
}

// §136 follow-up (2026-09-04) -- reservation_document now carries batch_
// number/packing_order_id (migration 20260904100000), so a Packing PO's own
// reserved qty can finally be read from the real reservation ledger instead
// of live-recomputing it from other delivery_challan_line rows. CANCELLED
// reservations correctly drop out; OPEN/PARTIAL/FULLY_ISSUED all represent
// stock that has genuinely left this Packing PO's balance.
async function computeReservedQtyByPackingOrder(packingOrderIds: string[], excludeDcId?: string): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (packingOrderIds.length === 0) return map;
  let excludedDcLineIds: Set<string> | null = null;
  if (excludeDcId) {
    const { data } = await serviceRoleClient.schema("erp_procurement").from("delivery_challan_line")
      .select("id").eq("dc_id", excludeDcId);
    excludedDcLineIds = new Set(((data ?? []) as JsonRecord[]).map((row) => String(row.id)));
  }
  const rows = await fetchInChunks<JsonRecord>(packingOrderIds, (chunk) =>
    serviceRoleClient.schema("erp_production").from("reservation_document")
      .select("packing_order_id, required_qty, dc_line_id").in("packing_order_id", chunk).neq("status", "CANCELLED"));
  for (const row of rows) {
    if (excludedDcLineIds && excludedDcLineIds.has(toTrimmedString(row.dc_line_id))) continue;
    const key = toTrimmedString(row.packing_order_id);
    if (!key) continue;
    map.set(key, (map.get(key) ?? 0) + Number(row.required_qty ?? 0));
  }
  return map;
}

// The dispatchable quantity is the actual FG output, not a planning value.
// FINAL Packing POs normally mirror this on actual_qty_kg, but legacy POs can
// have a stale zero header even though their FG line (and P101 posting) exists.
// Using the persisted FG line keeps picker and submit-time validation aligned
// with the physical production output and with later COR6 FG corrections.
async function computeProducedFgQtyByPackingOrder(packingOrderIds: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (packingOrderIds.length === 0) return map;
  const rows = await fetchInChunks<JsonRecord>(packingOrderIds, (chunk) =>
    serviceRoleClient.schema("erp_production").from("packing_order_line")
      .select("packing_order_id, actual_qty, total_qty")
      .in("packing_order_id", chunk)
      .eq("line_type", "FG"),
  );
  for (const row of rows) {
    const packingOrderId = toTrimmedString(row.packing_order_id);
    if (!packingOrderId) continue;
    const quantity = row.actual_qty == null
      ? Number(row.total_qty ?? 0)
      : Number(row.actual_qty);
    map.set(packingOrderId, (map.get(packingOrderId) ?? 0) + quantity);
  }
  return map;
}

async function attachMaterialDisplay(rows: JsonRecord[]): Promise<JsonRecord[]> {
  const materialIds = [...new Set(rows.map((row) => toTrimmedString(row.material_id)).filter(Boolean))];
  const { data } = materialIds.length
    ? await serviceRoleClient.schema("erp_master").from("material_master").select("id, material_name, document_name, material_type, hsn_code").in("id", materialIds)
    : { data: [] as JsonRecord[] };
  const map = new Map(((data ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
  return rows.map((row) => {
    const material = map.get(toTrimmedString(row.material_id));
    return {
      ...row,
      material_display: material ? toTrimmedString(material.material_name) || null : null,
      document_name: material ? toTrimmedString(material.document_name) || null : null,
      line_material_type: material?.material_type ?? null,
    };
  });
}

// §136 (2026-09-04) -- MTO/HPS/MTEST FG dispatched WITHOUT an FO (Independent
// Party, Independent Party Asian-billed, Depot-fixed-no-allocation, or a
// Dependent SO mapped to a Customer Address/Depot rather than an FO) never
// had any batch/Packing-PO selection at all: the line just drew a blended
// qty off its own SO-line balance, with no way to know -- or reserve --
// which physical batch fulfilled it. SO Map's own job stays "resolve the
// Ship-To" only (FO/Address/Depot) and never touches batch/Packing PO;
// this is a DO Create-only concern, mirroring the FO path's existing
// packing_po_options shape exactly (same field names, so the frontend
// picker in DO01CreatePage.jsx needs zero changes) but sourced from this
// SKU's Unrestricted-available Packing POs (status=FINAL, remaining read
// off reservation_document -- see migration 20260904100000) instead of one
// FO's own allocations. MTS is explicitly out of scope (not yet designed).
async function attachNonFoPackingPoOptions(lines: JsonRecord[]): Promise<JsonRecord[]> {
  const eligibleMaterialIds = [...new Set(
    lines
      .filter((line) => ["MTO", "HPS", "MTEST"].includes(toUpperTrimmedString(line.fg_type)))
      .map((line) => toTrimmedString(line.material_id))
      .filter(Boolean),
  )];
  if (eligibleMaterialIds.length === 0) return lines;

  const pkoRows = await fetchInChunks<JsonRecord>(eligibleMaterialIds, (chunk) =>
    serviceRoleClient.schema("erp_production").from("packing_order")
      .select("id, po_number, process_order_id, pack_code_id, batch_number, material_id, actual_qty_kg, fill_qty_per_pack, status")
      .in("material_id", chunk).eq("status", "FINAL"));
  if (pkoRows.length === 0) return lines;

  const pkoIds = pkoRows.map((row) => String(row.id));
  const [reservedByPko, producedFgQtyByPko] = await Promise.all([
    computeReservedQtyByPackingOrder(pkoIds),
    computeProducedFgQtyByPackingOrder(pkoIds),
  ]);

  const pkoMaterialIds = [...new Set(pkoRows.map((row) => toTrimmedString(row.material_id)).filter(Boolean))];
  const { data: pkoMaterials } = pkoMaterialIds.length
    ? await serviceRoleClient.schema("erp_master").from("material_master").select("id, document_name").in("id", pkoMaterialIds)
    : { data: [] as JsonRecord[] };
  const pkoMaterialMap = new Map(((pkoMaterials ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
  const packCodeIds = [...new Set(pkoRows.map((row) => toTrimmedString(row.pack_code_id)).filter(Boolean))];
  const { data: packCodeRows } = packCodeIds.length
    ? await serviceRoleClient.schema("erp_production").from("pack_code_master").select("id, pack_code").in("id", packCodeIds)
    : { data: [] as JsonRecord[] };
  const packCodeMap = new Map(((packCodeRows ?? []) as JsonRecord[]).map((row) => [String(row.id), toTrimmedString(row.pack_code)]));
  const processOrderIds = [...new Set(pkoRows.map((row) => toTrimmedString(row.process_order_id)).filter(Boolean))];
  const processOrderRows = processOrderIds.length
    ? await fetchInChunks<JsonRecord>(processOrderIds, (chunk) => serviceRoleClient.schema("erp_production").from("process_order")
      .select("id, po_number, stroke_master_id, priority").in("id", chunk))
    : [];
  const processOrderMap = new Map(processOrderRows.map((row) => [String(row.id), row]));
  const strokeMasterIds = [...new Set(processOrderRows.map((row) => toTrimmedString(row.stroke_master_id)).filter(Boolean))];
  const strokeMasterRows = strokeMasterIds.length
    ? await fetchInChunks<JsonRecord>(strokeMasterIds, (chunk) => serviceRoleClient.schema("erp_production").from("stroke_master")
      .select("id, stroke_number, prodshade_material_id").in("id", chunk))
    : [];
  const strokeMasterMap = new Map(strokeMasterRows.map((row) => [String(row.id), row]));
  const prodshadeMaterialIds = [...new Set(strokeMasterRows.map((row) => toTrimmedString(row.prodshade_material_id)).filter(Boolean))];
  const { data: prodshadeMaterials } = prodshadeMaterialIds.length
    ? await serviceRoleClient.schema("erp_master").from("material_master").select("id, material_name").in("id", prodshadeMaterialIds)
    : { data: [] as JsonRecord[] };
  const prodshadeMaterialMap = new Map(((prodshadeMaterials ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));

  const optionsByMaterialId = new Map<string, JsonRecord[]>();
  for (const pko of pkoRows) {
    const reserved = reservedByPko.get(String(pko.id)) ?? 0;
    const producedQty = producedFgQtyByPko.get(String(pko.id)) ?? Number(pko.actual_qty_kg ?? 0);
    const remaining = Number((producedQty - reserved).toFixed(6));
    if (remaining <= QTY_TOL) continue;
    const materialId = toTrimmedString(pko.material_id);
    const processOrder = processOrderMap.get(toTrimmedString(pko.process_order_id));
    const strokeMaster = processOrder ? strokeMasterMap.get(toTrimmedString(processOrder.stroke_master_id)) : null;
    const prodshade = strokeMaster ? prodshadeMaterialMap.get(toTrimmedString(strokeMaster.prodshade_material_id)) : null;
    if (!optionsByMaterialId.has(materialId)) optionsByMaterialId.set(materialId, []);
    optionsByMaterialId.get(materialId)!.push({
      packing_order_id: pko.id,
      po_number: pko.po_number,
      batch_number: pko.batch_number,
      fill_qty_per_pack: pko.fill_qty_per_pack,
      remaining_qty: remaining,
      document_name: toTrimmedString(pkoMaterialMap.get(materialId)?.document_name) || null,
      prodshade_display: prodshade ? toTrimmedString(prodshade.material_name) || null : null,
      actual_stroke: strokeMaster ? toTrimmedString(strokeMaster.stroke_number) || null : null,
      process_order_number: processOrder ? toTrimmedString(processOrder.po_number) || null : null,
      packing_code: packCodeMap.get(toTrimmedString(pko.pack_code_id)) || null,
      is_urgent: processOrder?.priority === "URGENT",
    });
  }

  return lines.map((line) => {
    const options = optionsByMaterialId.get(toTrimmedString(line.material_id));
    return options && options.length > 0 ? { ...line, packing_po_options: options } : line;
  });
}

// Page 1 "Add SO" — returns either (a) a flat SO-line list with remaining
// qty (INDEPENDENT_* dispatch types, no mapping step), or (b) the SO's
// active SO-Map allocations grouped by FO/address with remaining qty
// (DEPENDENT_* types). FG lines carry their already-known batch_number/
// packing_order_id straight off sales_order_line when SO Map (or SO
// create) already set them.
export async function listDoAddSoOptionsHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const url = new URL(req.url);
    const soId = toTrimmedString(url.searchParams.get("so_id"));
    if (!soId) return doErrorResponse(req, ctx, "DO_ADD_SO_ID_MISSING", 400, "so_id is required.");

    const { data: so, error: soError } = await serviceRoleClient
      .schema("erp_procurement").from("sales_order").select("*").eq("id", soId).maybeSingle();
    if (soError || !so) return doErrorResponse(req, ctx, "DO_SOURCE_NOT_FOUND", 404, "Sales order not found.");
    try {
      await assertCompanyScope(ctx, toTrimmedString((so as JsonRecord).company_id));
    } catch {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    if (!["CREATED", "ISSUED"].includes(toTrimmedString((so as JsonRecord).status).toUpperCase())) {
      return doErrorResponse(req, ctx, "DO_SOURCE_NOT_DISPATCHABLE", 400, "This sales order is not in a dispatchable status.");
    }

    const { data: lines, error: linesError } = await serviceRoleClient
      .schema("erp_procurement").from("sales_order_line").select("*").eq("so_id", soId).order("line_number", { ascending: true });
    if (linesError) return doErrorResponse(req, ctx, "DO_SOURCE_LINES_FAILED", 500, "Unable to load SO lines.");
    const lineRows = (lines ?? []) as JsonRecord[];
    const lineMap = new Map(lineRows.map((row) => [String(row.id), row]));

    const dispatchType = toTrimmedString((so as JsonRecord).dispatch_type).toUpperCase();
    const billToDisplay = [
      toTrimmedString((so as JsonRecord).bill_to_name),
      toTrimmedString((so as JsonRecord).bill_to_address),
    ].filter(Boolean).join(", ") || null;
    const shipToDisplay = [
      toTrimmedString((so as JsonRecord).ship_to_name),
      toTrimmedString((so as JsonRecord).ship_to_address),
    ].filter(Boolean).join(", ") || billToDisplay;

    if (!DEPENDENT_DISPATCH_TYPES.has(dispatchType)) {
      // INDEPENDENT_PARTY / INDEPENDENT_PARTY_ASIAN_BILLED — Ship-To already
      // fixed at SO create, draw straight from sales_order_line.
      const drawnByLine = await computeDrawnQtyByColumn("so_line_id", lineRows.map((row) => String(row.id)));
      const withRemaining = lineRows.map((row) => {
        const total = Number(row.base_qty ?? row.quantity ?? 0);
        const drawn = drawnByLine.get(String(row.id)) ?? 0;
        return { ...row, source_kind: "SO_LINE_DIRECT", remaining_qty: Number((total - drawn).toFixed(6)) };
      }).filter((row) => row.remaining_qty > QTY_TOL);
      return okResponse({
        dispatch_type: dispatchType,
        mapping_required: false,
        groups: [{
          key: "direct",
          label: "Ship-To already fixed on this SO",
          bill_to_display: billToDisplay,
          ship_to_display: shipToDisplay,
          lines: await attachNonFoPackingPoOptions(await attachMaterialDisplay(withRemaining)),
        }],
      }, ctx.request_id, req);
    }

    // A Depot has one fixed Ship-To chosen on the SO itself. It is never a
    // quantity allocation workflow: old SO Map rows are historical evidence
    // only and must not shrink this SO line's next dispatchable balance.
    // This covers Dependent Depot and No-Inbound Depot alike, identified by
    // their resolved Bill-To rather than a fragile dispatch-type shortcut.
    if (toUpperTrimmedString((so as JsonRecord).bill_to_type) === "DEPOT") {
      const depotSoLineIds = lineRows.map((row) => String(row.id));
      const drawnByLine = await computeDrawnQtyByColumn("so_line_id", depotSoLineIds, undefined, true);
      const withRemaining = lineRows.map((row) => {
        const total = Number(row.base_qty ?? row.quantity ?? 0);
        const drawn = drawnByLine.get(String(row.id)) ?? 0;
        return { ...row, source_kind: "SO_LINE_DEPOT", remaining_qty: Number((total - drawn).toFixed(6)) };
      }).filter((row) => row.remaining_qty > QTY_TOL);
      return okResponse({
        dispatch_type: dispatchType,
        mapping_required: false,
        groups: [{
          key: "depot",
          label: "Depot Ship-To fixed on this SO",
          bill_to_display: billToDisplay,
          ship_to_display: shipToDisplay,
          lines: await attachNonFoPackingPoOptions(await attachMaterialDisplay(withRemaining)),
        }],
      }, ctx.request_id, req);
    }

    // DEPENDENT_DIRECT / non-Depot DEPENDENT_NO_INBOUND — read through SO
    // Map's active allocations, grouped by FO or customer address.
    const { data: allocations, error: allocError } = await serviceRoleClient
      .schema("erp_procurement").from("sales_order_map_allocation")
      .select("*").eq("so_id", soId).eq("status", "ACTIVE");
    if (allocError) return doErrorResponse(req, ctx, "DO_SO_MAP_ALLOCATION_FETCH_FAILED", 500, "Unable to load SO Map allocations.");
    const allocationRows = (allocations ?? []) as JsonRecord[];
    const drawnByAllocation = await computeDrawnQtyByColumn("so_map_allocation_id", allocationRows.map((row) => String(row.id)));

    const foIds = [...new Set(allocationRows.map((row) => toTrimmedString(row.fo_id)).filter(Boolean))];
    const addressIds = [...new Set(allocationRows.map((row) => toTrimmedString(row.customer_address_id)).filter(Boolean))];
    const [{ data: foRows, error: foError }, { data: addressRows, error: addressError }] = await Promise.all([
      foIds.length
        ? serviceRoleClient.schema("erp_production").from("plan_feed").select("id, fo_number, party_id, party_name, customer_address_id").in("id", foIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
      addressIds.length
        ? serviceRoleClient.schema("erp_master").from("customer_address").select("id, customer_id, site_name, address_line, town, state").in("id", addressIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
    ]);
    if (foError) return doErrorResponse(req, ctx, "DO_FO_LOOKUP_FAILED", 500, "Unable to load FO details.");
    if (addressError) return doErrorResponse(req, ctx, "DO_ADDRESS_LOOKUP_FAILED", 500, "Unable to load customer address details.");
    const foMap = new Map(((foRows ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
    const foAddressIds = [...new Set(((foRows ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.customer_address_id)).filter(Boolean))];
    const { data: foAddressRows, error: foAddressError } = foAddressIds.length
      ? await serviceRoleClient.schema("erp_master").from("customer_address").select("id, customer_id, site_name, address_line, town, state").in("id", foAddressIds)
      : { data: [] as JsonRecord[], error: null };
    if (foAddressError) return doErrorResponse(req, ctx, "DO_ADDRESS_LOOKUP_FAILED", 500, "Unable to load FO Ship-To address details.");
    const addressRowsTyped = [...((addressRows ?? []) as JsonRecord[]), ...((foAddressRows ?? []) as JsonRecord[])];
    const addressMap = new Map(addressRowsTyped.map((row) => [String(row.id), row]));
    const addressCustomerIds = [...new Set(addressRowsTyped.map((row) => toTrimmedString(row.customer_id)).filter(Boolean))];
    const { data: addressCustomers, error: addressCustomerError } = addressCustomerIds.length
      ? await serviceRoleClient.schema("erp_master").from("customer_master").select("id, customer_code, customer_name").in("id", addressCustomerIds)
      : { data: [] as JsonRecord[], error: null };
    if (addressCustomerError) return doErrorResponse(req, ctx, "DO_ADDRESS_CUSTOMER_LOOKUP_FAILED", 500, "Unable to load customer details for addresses.");
    const addressCustomerMap = new Map(((addressCustomers ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));

    type GroupAcc = { key: string; label: string; bill_to_display: string | null; ship_to_display: string | null; lines: JsonRecord[] };
    const groups = new Map<string, GroupAcc>();
    for (const alloc of allocationRows) {
      const remaining = Number(alloc.allocated_qty ?? 0) - (drawnByAllocation.get(String(alloc.id)) ?? 0);
      if (remaining <= QTY_TOL) continue;
      const foId = toTrimmedString(alloc.fo_id);
      const addressId = toTrimmedString(alloc.customer_address_id);
      const depotId = toTrimmedString(alloc.depot_code_id);
      const groupKey = foId ? `fo:${foId}` : depotId ? `depot:${depotId}` : `addr:${addressId}`;
      if (!groups.has(groupKey)) {
        if (foId) {
          const fo = foMap.get(foId);
          const shipTo = fo ? addressMap.get(toTrimmedString(fo.customer_address_id)) : null;
          groups.set(groupKey, {
            key: groupKey,
            label: fo ? `FO ${fo.fo_number}` : "FO",
            bill_to_display: billToDisplay,
            ship_to_display: shipTo ? [shipTo.site_name, shipTo.address_line, shipTo.town, shipTo.state].filter(Boolean).join(", ") : null,
            lines: [],
          });
        } else if (depotId) {
          groups.set(groupKey, {
            key: groupKey,
            label: "Fixed Depot",
            bill_to_display: billToDisplay,
            ship_to_display: shipToDisplay,
            lines: [],
          });
        } else {
          const address = addressMap.get(addressId);
          const customer = address ? addressCustomerMap.get(toTrimmedString(address.customer_id)) : null;
          groups.set(groupKey, {
            key: groupKey,
            label: address ? `${address.site_name || address.town || "Address"}` : "Customer Address",
            bill_to_display: billToDisplay || (customer ? `${customer.customer_code ?? ""} — ${customer.customer_name ?? ""}`.trim() : null),
            ship_to_display: address ? [address.site_name, address.address_line, address.town, address.state].filter(Boolean).join(", ") : null,
            lines: [],
          });
        }
      }
      const sourceLine = lineMap.get(toTrimmedString(alloc.so_line_id));
      if (!sourceLine) continue;
      groups.get(groupKey)!.lines.push({
        ...sourceLine,
        source_kind: "SO_MAP_ALLOCATION",
        so_map_allocation_id: alloc.id,
        plan_feed_item_id: toTrimmedString(alloc.plan_feed_item_id) || null,
        remaining_qty: Number(remaining.toFixed(6)),
      });
    }

    // §133.18 -- an FO-linked FG/SFG line can have MORE THAN ONE Packing PO
    // allocated to it (plan_feed_packing_order_allocation, qty-level). Which
    // one(s) a given DO draws from, and how much, is the user's own choice
    // at this exact step (business owner locked 2026-08-28: manual pick, not
    // FIFO -- all of an FO's Packing POs can legitimately be used, even
    // across separate DOs). Resolve every FO's allocated Packing POs here so
    // the picker can offer them, each with its own remaining balance
    // (actual_qty_kg minus whatever earlier non-cancelled DO lines already
    // drew from that specific Packing PO).
    const packingPoOptionsByFoAndMaterial = new Map<string, JsonRecord[]>();
    // Precise join for the §133.9 SKU-mismatch case (SO line's own material_id
    // deliberately differs from the physical Packing PO's material_id, e.g.
    // FO 5157392976 on CMP006 — the FO item that both this SO Map allocation
    // AND the Packing PO allocation point at, regardless of material). Falls
    // back to the material-based map above only for legacy rows that predate
    // plan_feed_item_id (migration 20260829080000) and were never backfilled.
    const packingPoOptionsByPlanFeedItem = new Map<string, JsonRecord[]>();
    if (foIds.length > 0) {
      const foAllocRows = await fetchInChunks<JsonRecord>(foIds, (chunk) =>
        serviceRoleClient.schema("erp_production").from("plan_feed_packing_order_allocation")
          .select("plan_feed_id, packing_order_id, allocated_qty_kg, plan_feed_item_id").in("plan_feed_id", chunk));
      const pkoIds = [...new Set(foAllocRows.map((row) => toTrimmedString(row.packing_order_id)).filter(Boolean))];
      const [pkoRows, drawnByPko, drawnByFoPko, producedFgQtyByPko] = await Promise.all([
        pkoIds.length
          ? fetchInChunks<JsonRecord>(pkoIds, (chunk) => serviceRoleClient.schema("erp_production").from("packing_order")
              .select("id, po_number, process_order_id, pack_code_id, batch_number, material_id, actual_qty_kg, fill_qty_per_pack, status").in("id", chunk))
          : Promise.resolve([] as JsonRecord[]),
        computeReservedQtyByPackingOrder(pkoIds),
        computeDrawnQtyByFoPackingOrder(pkoIds),
        computeProducedFgQtyByPackingOrder(pkoIds),
      ]);
      const pkoMap = new Map(pkoRows.map((row) => [String(row.id), row]));
      const pkoMaterialIds = [...new Set(pkoRows.map((row) => toTrimmedString(row.material_id)).filter(Boolean))];
      const { data: pkoMaterials } = pkoMaterialIds.length
        ? await serviceRoleClient.schema("erp_master").from("material_master").select("id, document_name").in("id", pkoMaterialIds)
        : { data: [] as JsonRecord[] };
      const pkoMaterialMap = new Map(((pkoMaterials ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
      const packCodeIds = [...new Set(pkoRows.map((row) => toTrimmedString(row.pack_code_id)).filter(Boolean))];
      const { data: packCodeRows } = packCodeIds.length
        ? await serviceRoleClient.schema("erp_production").from("pack_code_master").select("id, pack_code").in("id", packCodeIds)
        : { data: [] as JsonRecord[] };
      const packCodeMap = new Map(((packCodeRows ?? []) as JsonRecord[]).map((row) => [String(row.id), toTrimmedString(row.pack_code)]));
      const processOrderIds = [...new Set(pkoRows.map((row) => toTrimmedString(row.process_order_id)).filter(Boolean))];
      const processOrderRows = processOrderIds.length
        ? await fetchInChunks<JsonRecord>(processOrderIds, (chunk) => serviceRoleClient.schema("erp_production").from("process_order")
          .select("id, po_number, stroke_master_id, priority").in("id", chunk))
        : [];
      const processOrderMap = new Map(processOrderRows.map((row) => [String(row.id), row]));
      const strokeMasterIds = [...new Set(processOrderRows.map((row) => toTrimmedString(row.stroke_master_id)).filter(Boolean))];
      const strokeMasterRows = strokeMasterIds.length
        ? await fetchInChunks<JsonRecord>(strokeMasterIds, (chunk) => serviceRoleClient.schema("erp_production").from("stroke_master")
          .select("id, stroke_number, prodshade_material_id").in("id", chunk))
        : [];
      const strokeMasterMap = new Map(strokeMasterRows.map((row) => [String(row.id), row]));
      const prodshadeMaterialIds = [...new Set(strokeMasterRows.map((row) => toTrimmedString(row.prodshade_material_id)).filter(Boolean))];
      const { data: prodshadeMaterials } = prodshadeMaterialIds.length
        ? await serviceRoleClient.schema("erp_master").from("material_master").select("id, material_name").in("id", prodshadeMaterialIds)
        : { data: [] as JsonRecord[] };
      const prodshadeMaterialMap = new Map(((prodshadeMaterials ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
      for (const alloc of foAllocRows) {
        const pko = pkoMap.get(toTrimmedString(alloc.packing_order_id));
        if (!pko || toUpperTrimmedString(pko.status) !== "FINAL") continue;
        const drawn = drawnByPko.get(String(pko.id)) ?? 0;
        const foAllocated = Number(alloc.allocated_qty_kg ?? 0);
        const foDrawn = drawnByFoPko.get(`${toTrimmedString(alloc.plan_feed_id)}:${String(pko.id)}`) ?? 0;
        const producedQty = producedFgQtyByPko.get(String(pko.id)) ?? Number(pko.actual_qty_kg ?? 0);
        const remaining = Number(Math.min(producedQty - drawn, foAllocated - foDrawn).toFixed(6));
        if (remaining <= QTY_TOL) continue;
        const key = `${toTrimmedString(alloc.plan_feed_id)}:${toTrimmedString(pko.material_id)}`;
        if (!packingPoOptionsByFoAndMaterial.has(key)) packingPoOptionsByFoAndMaterial.set(key, []);
        const itemId = toTrimmedString(alloc.plan_feed_item_id);
        if (itemId && !packingPoOptionsByPlanFeedItem.has(itemId)) packingPoOptionsByPlanFeedItem.set(itemId, []);
        const processOrder = processOrderMap.get(toTrimmedString(pko.process_order_id));
        const strokeMaster = processOrder ? strokeMasterMap.get(toTrimmedString(processOrder.stroke_master_id)) : null;
        const prodshade = strokeMaster ? prodshadeMaterialMap.get(toTrimmedString(strokeMaster.prodshade_material_id)) : null;
        const optionRecord = {
          packing_order_id: pko.id,
          po_number: pko.po_number,
          batch_number: pko.batch_number,
          fill_qty_per_pack: pko.fill_qty_per_pack,
          remaining_qty: remaining,
          // §133.9 SKU-mismatch: this Packing PO's own physical material can
          // legitimately differ from the SO line's ordered material (that's
          // the whole point of the mismatch confirmation) -- the frontend
          // needs this to build the picked DO line against the REAL material
          // (storage-location lookup, availability check), not the ordered one.
          material_id: toTrimmedString(pko.material_id) || null,
          document_name: toTrimmedString(pkoMaterialMap.get(toTrimmedString(pko.material_id))?.document_name) || null,
          prodshade_display: prodshade ? toTrimmedString(prodshade.material_name) || null : null,
          actual_stroke: strokeMaster ? toTrimmedString(strokeMaster.stroke_number) || null : null,
          process_order_number: processOrder ? toTrimmedString(processOrder.po_number) || null : null,
          packing_code: packCodeMap.get(toTrimmedString(pko.pack_code_id)) || null,
          // §136 (2026-09-04) -- lets the picker ask for the mandatory
          // Urgent Yes/No decision right when this Packing PO is picked.
          is_urgent: processOrder?.priority === "URGENT",
        };
        packingPoOptionsByFoAndMaterial.get(key)!.push(optionRecord);
        if (itemId) packingPoOptionsByPlanFeedItem.get(itemId)!.push(optionRecord);
      }
    }

    const groupList = await Promise.all(
      [...groups.values()].map(async (group) => ({ ...group, lines: await attachMaterialDisplay(group.lines) })),
    );

    // Attach packing_po_options per line. Preferred key: plan_feed_item_id
    // (the real FO-item link both this SO Map allocation and the Packing PO
    // allocation share — correct even under a confirmed §133.9 SKU mismatch,
    // where the line's own material_id deliberately differs from the
    // Packing PO's own material_id). Falls back to (FO id, material_id) only
    // for legacy allocations with no plan_feed_item_id.
    for (const groupKey of groups.keys()) {
      const foId = groupKey.startsWith("fo:") ? groupKey.slice(3) : null;
      const resolvedGroup = groupList.find((g) => g.key === groupKey);
      if (!resolvedGroup) continue;
      if (foId) {
        resolvedGroup.lines = resolvedGroup.lines.map((line) => {
          const itemId = toTrimmedString(line.plan_feed_item_id);
          const materialId = toTrimmedString(line.material_id);
          const options = itemId
            ? (packingPoOptionsByPlanFeedItem.get(itemId) ?? [])
            : (packingPoOptionsByFoAndMaterial.get(`${foId}:${materialId}`) ?? []);
          return options.length > 0 ? { ...line, packing_po_options: options } : line;
        });
      } else {
        // §136 -- Customer Address / Fixed Depot groups have no FO at all,
        // so an MTO/HPS/MTEST FG line here still needs its own Packing PO
        // picker, sourced from this SKU's Unrestricted-available batches.
        resolvedGroup.lines = await attachNonFoPackingPoOptions(resolvedGroup.lines);
      }
    }

    return okResponse({ dispatch_type: dispatchType, mapping_required: true, groups: groupList }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "DO_ADD_SO_OPTIONS_FAILED";
    return doErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

// Page 1 "Add STO" — unchanged shape from the legacy single-source flow
// (STO has no SO-Map-style mapping concept, §133.9's mapping rules are
// SO-only), just qty-based remaining balance instead of a boolean lock.
export async function listDoAddStoOptionsHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const url = new URL(req.url);
    const stoId = toTrimmedString(url.searchParams.get("sto_id"));
    if (!stoId) return doErrorResponse(req, ctx, "DO_ADD_STO_ID_MISSING", 400, "sto_id is required.");

    const { data: sto, error: stoError } = await serviceRoleClient
      .schema("erp_procurement").from("stock_transfer_order").select("*").eq("id", stoId).maybeSingle();
    if (stoError || !sto) return doErrorResponse(req, ctx, "DO_SOURCE_NOT_FOUND", 404, "STO not found.");
    try {
      await assertCompanyScope(ctx, toTrimmedString((sto as JsonRecord).sending_company_id));
    } catch {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    if (!["CREATED", "DISPATCHED"].includes(toTrimmedString((sto as JsonRecord).status).toUpperCase())) {
      return doErrorResponse(req, ctx, "DO_SOURCE_NOT_DISPATCHABLE", 400, "This STO is not in a dispatchable status.");
    }

    const { data: lines, error: linesError } = await serviceRoleClient
      .schema("erp_procurement").from("stock_transfer_order_line").select("*").eq("sto_id", stoId).order("line_number", { ascending: true });
    if (linesError) return doErrorResponse(req, ctx, "DO_SOURCE_LINES_FAILED", 500, "Unable to load STO lines.");
    const lineRows = (lines ?? []) as JsonRecord[];
    const drawnByLine = await computeDrawnQtyByColumn("sto_line_id", lineRows.map((row) => String(row.id)));
    const withRemaining = lineRows.map((row) => {
      const total = Number(row.quantity ?? 0);
      const drawn = drawnByLine.get(String(row.id)) ?? 0;
      return { ...row, source_kind: "STO_LINE_DIRECT", remaining_qty: Number((total - drawn).toFixed(6)) };
    }).filter((row) => row.remaining_qty > QTY_TOL);

    const receivingCompanyId = toTrimmedString((sto as JsonRecord).receiving_company_id);
    const { data: receivingCompany, error: receivingCompanyError } = receivingCompanyId
      ? await serviceRoleClient.schema("erp_master").from("companies").select("id, company_name, full_address").eq("id", receivingCompanyId).maybeSingle()
      : { data: null as JsonRecord | null, error: null };
    if (receivingCompanyError) return doErrorResponse(req, ctx, "DO_RECEIVING_COMPANY_LOOKUP_FAILED", 500, "Unable to load receiving company.");

    return okResponse({
      groups: [{
        key: "sto",
        label: `STO ${toTrimmedString((sto as JsonRecord).sto_number)}`,
        bill_to_display: receivingCompany ? [toTrimmedString(receivingCompany.company_name), toTrimmedString(receivingCompany.full_address)].filter(Boolean).join(" — ") || null : null,
        ship_to_display: receivingCompany ? [toTrimmedString(receivingCompany.company_name), toTrimmedString(receivingCompany.full_address)].filter(Boolean).join(" — ") || null : null,
        lines: await attachMaterialDisplay(withRemaining),
      }],
    }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "DO_ADD_STO_OPTIONS_FAILED";
    return doErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

// §133.12 Page 2 — storage location dropdown + Available Qty for one
// material. Default resolution: material_plant_ext.default_storage_
// location_id (same default GRN landing already uses) is marked first/
// default when it also carries stock; every other UNRESTRICTED-stocked
// location for this material+company is offered too (multi-location split,
// §133.12 Page 2's "100 KG দরকার, R003-এ 75, S003-এ 40" example).
export async function listDoStorageOptionsHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id"));
    const materialId = toTrimmedString(url.searchParams.get("material_id"));
    // Edit DO real gap fixed (2026-09-06) -- same self-reservation exclusion
    // as prepareAndValidateDoLines's getAvailableQty call, so an unchanged
    // line's own already-reserved qty doesn't make its current storage
    // location silently disappear from this dropdown.
    const excludeDcId = toTrimmedString(url.searchParams.get("exclude_dc_id")) || undefined;
    if (!companyId || !materialId) {
      return doErrorResponse(req, ctx, "DO_LOCATION_FILTERS_REQUIRED", 400, "company_id and material_id are required.");
    }
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }

    const [{ data: snapshotRows, error: snapshotError }, { data: defaultRow, error: defaultError }] = await Promise.all([
      serviceRoleClient
        .schema("erp_inventory").from("stock_snapshot")
        .select("storage_location_id, quantity")
        .eq("company_id", companyId).eq("material_id", materialId).eq("stock_type_code", "UNRESTRICTED")
        .is("batch_id", null).gt("quantity", 0),
      serviceRoleClient
        .schema("erp_master").from("material_plant_ext")
        .select("default_storage_location_id")
        .eq("company_id", companyId).eq("material_id", materialId).maybeSingle(),
    ]);
    if (snapshotError) return doErrorResponse(req, ctx, "DO_LOCATION_LOOKUP_FAILED", 500, "Unable to look up storage locations.");
    if (defaultError) return doErrorResponse(req, ctx, "DO_DEFAULT_LOCATION_LOOKUP_FAILED", 500, "Unable to look up the default storage location.");
    const defaultLocationId = toTrimmedString((defaultRow as JsonRecord | null)?.default_storage_location_id);

    const locationIds = [...new Set(((snapshotRows ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.storage_location_id)).filter(Boolean))];
    if (defaultLocationId && !locationIds.includes(defaultLocationId)) locationIds.push(defaultLocationId);

    const [{ data: locations, error: locationError }, availabilityEntries] = await Promise.all([
      locationIds.length
        ? serviceRoleClient.schema("erp_inventory").from("storage_location_master").select("id, code, name").in("id", locationIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
      Promise.all(locationIds.map(async (locationId) => [locationId, await getAvailableQty(companyId, locationId, materialId, excludeDcId)] as const)),
    ]);
    if (locationError) return doErrorResponse(req, ctx, "DO_LOCATION_LOOKUP_FAILED", 500, "Unable to resolve storage location names.");
    const locationMap = new Map(((locations ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
    const availabilityMap = new Map(availabilityEntries);

    const items = locationIds
      .map((locationId) => {
        const location = locationMap.get(locationId);
        return {
          storage_location_id: locationId,
          location_display: location ? `${location.code ?? ""} — ${location.name ?? ""}`.trim() : null,
          available_qty: availabilityMap.get(locationId) ?? 0,
          is_default: locationId === defaultLocationId,
        };
      })
      .filter((row) => row.available_qty > QTY_TOL)
      .sort((a, b) => (a.is_default === b.is_default ? 0 : a.is_default ? -1 : 1));

    return okResponse({ items }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "DO_LOCATION_LOOKUP_FAILED";
    return doErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

// company-scope-write-acl-guard.mjs pattern (same template as sales_order.
// handlers.ts's canMaintainSo01Create / so_map.handlers.ts's
// canMaintainSoMap) — assertCompanyScope only proves company MEMBERSHIP,
// not that the caller's ACL grant at this SPECIFIC target company is WRITE
// for PROC_DO_CREATE. A multi-company Stores/Logistics user with WRITE at
// their session's company but only membership elsewhere must not be able
// to create a DO for a company they don't have that grant at.
async function canMaintainDoCreate(
  ctx: ProcurementHandlerContext,
  companyId: string,
  actionCode: "WRITE" | "EDIT" = "WRITE",
): Promise<boolean> {
  if (ctx.context.isAdmin) return true;
  if (!companyId) return false;
  let workContextIds: string[];
  if (companyId === ctx.context.companyId) {
    workContextIds = ctx.context.workContextIds && ctx.context.workContextIds.length > 0
      ? ctx.context.workContextIds
      : ctx.context.workContextId ? [ctx.context.workContextId] : [];
  } else {
    const { data: workContextRows, error: workContextError } = await serviceRoleClient
      .schema("erp_acl").from("user_work_contexts")
      .select("work_context:work_context_id!inner(work_context_id, is_active)")
      .eq("auth_user_id", ctx.auth_user_id).eq("company_id", companyId);
    if (workContextError) return false;
    workContextIds = ((workContextRows ?? []) as Array<{ work_context: unknown }>)
      .map((row) => {
        const wc = Array.isArray(row.work_context) ? row.work_context[0] : row.work_context;
        return wc && typeof wc === "object" ? (wc as { work_context_id: string; is_active: boolean }) : null;
      })
      .filter((wc): wc is { work_context_id: string; is_active: boolean } => Boolean(wc && wc.is_active === true))
      .map((wc) => wc.work_context_id);
  }
  if (workContextIds.length === 0) return false;

  const { data: versionRow, error: versionError } = await serviceRoleClient
    .schema("acl").from("acl_versions").select("acl_version_id")
    .eq("company_id", companyId).eq("is_active", true).single();
  if (versionError || !versionRow?.acl_version_id) return false;

  const { data, error } = await readAclSnapshotDecisionAny({
    db: serviceRoleClient,
    aclVersionId: versionRow.acl_version_id as string,
    authUserId: ctx.auth_user_id,
    companyId,
    workContextIds,
    resourceCode: "PROC_DO_CREATE",
    actionCode,
  });
  if (error || !data) return false;
  return data.decision === "ALLOW";
}

type PreparedDoLine = {
  materialId: string;
  quantity: number;
  storageLocationId: string;
  soLineId: string | null;
  stoLineId: string | null;
  soMapAllocationId: string | null;
  batchNumber: string | null;
  expiryDate: string | null;
  packingOrderId: string | null;
  uomCode: string;
  unitValue: number;
  gstRate: number;
  gstAmount: number;
  // §133.21 -- original SO-time rate choice, frozen here purely for
  // Invoice/PGI preview display. unitValue/uomCode above stay per-base-UOM
  // (what every downstream stock/value calculation actually uses); these
  // three exist only so the invoice can show "Rate 500 / Per BBL" instead of
  // always converting to a per-KG figure, even when the SO was entered as
  // Pack UoM or Fixed. Null for STO lines (no rate_basis concept there).
  displayRateBasis: string | null;
  displayRate: number | null;
  displayUomCode: string | null;
  // §136 (2026-09-04) -- YES/NO, mandatory whenever this line draws from a
  // Packing PO whose source Process PO is priority=URGENT; null otherwise
  // (not asked). PGI's own posting-date resolution reads this per line.
  urgentDispatchDecision: "YES" | "NO" | null;
  // §133.21 follow-up (2026-09-02) -- this line's own pack count (this
  // Packing PO's drawn quantity ÷ per_pack_qty), for the same
  // display-only reason: delivery_challan_line never carried Pack Qty at
  // all before this, so Invoice/PGI's preview only ever showed base KG.
  packQty: number | null;
  packUomCode: string | null;
  shipToCustomerId: string | null;
  shipToName: string | null;
  shipToAddress: string | null;
  shipToState: string | null;
  shipToGstNumber: string | null;
  sourceType: "SALES_ORDER" | "STO";
  sourceId: string;
};

type PreparedDoLineSet = {
  prepared: PreparedDoLine[];
  soIdsForSources: Set<string>;
  stoIdsForSources: Set<string>;
  netWeight: number;
  dcType: "SALES" | "STO" | "MIXED";
};

// Shared by Create and Edit — re-validates every line server-side (never
// trusts the Page 1/2 client-side preview for anything that matters):
// remaining balance against its source (SO line, SO Map allocation, or STO
// line) and Available stock at the chosen location, exactly like Page 1/2's
// own endpoints computed it, just re-checked fresh at the moment of commit.
// Throws Error(code) on any validation failure — callers catch and map the
// same way createDeliveryOrderUnifiedHandler's own catch block already does.
// Edit calls this only AFTER tearing down its own old lines/reservations
// (§133.12), so "remaining balance" here is never polluted by the very
// lines this same DO is about to replace.
async function prepareAndValidateDoLines(companyId: string, rawLines: JsonRecord[], excludeDcId?: string, deferStockReservation = false): Promise<PreparedDoLineSet> {
  const soLineIds = [...new Set(rawLines.map((l) => toTrimmedString(l.so_line_id)).filter(Boolean))];
    const stoLineIds = [...new Set(rawLines.map((l) => toTrimmedString(l.sto_line_id)).filter(Boolean))];
    const allocationIds = [...new Set(rawLines.map((l) => toTrimmedString(l.so_map_allocation_id)).filter(Boolean))];

    const [soLineRows, stoLineRows, allocationRows, drawnBySoLine, drawnByStoLine, drawnByAllocation] = await Promise.all([
      soLineIds.length
        ? fetchInChunks<JsonRecord>(soLineIds, (chunk) => serviceRoleClient.schema("erp_procurement").from("sales_order_line").select("*").in("id", chunk))
        : Promise.resolve([] as JsonRecord[]),
      stoLineIds.length
        ? fetchInChunks<JsonRecord>(stoLineIds, (chunk) => serviceRoleClient.schema("erp_procurement").from("stock_transfer_order_line").select("*").in("id", chunk))
        : Promise.resolve([] as JsonRecord[]),
      allocationIds.length
        ? fetchInChunks<JsonRecord>(allocationIds, (chunk) => serviceRoleClient.schema("erp_procurement").from("sales_order_map_allocation").select("*").in("id", chunk))
        : Promise.resolve([] as JsonRecord[]),
      computeDrawnQtyByColumn("so_line_id", soLineIds, excludeDcId),
      computeDrawnQtyByColumn("sto_line_id", stoLineIds, excludeDcId),
      computeDrawnQtyByColumn("so_map_allocation_id", allocationIds, excludeDcId),
    ]);
    // SO Map submissions identify the allocation, not necessarily its underlying
    // SO line. Load those source lines too before validating the allocation.
    const directlyLoadedSoLineIds = new Set(soLineRows.map((row) => String(row.id)));
    const allocationSoLineIds = [...new Set(
      allocationRows.map((row) => toTrimmedString(row.so_line_id)).filter(Boolean),
    )];
    const missingAllocationSoLineIds = allocationSoLineIds.filter((id) => !directlyLoadedSoLineIds.has(id));
    const allocationSourceLineRows = missingAllocationSoLineIds.length
      ? await fetchInChunks<JsonRecord>(
        missingAllocationSoLineIds,
        (chunk) => serviceRoleClient.schema("erp_procurement").from("sales_order_line").select("*").in("id", chunk),
      )
      : [];
    const soLineMap = new Map(
      [...soLineRows, ...allocationSourceLineRows].map((row) => [String(row.id), row]),
    );
    const stoLineMap = new Map(stoLineRows.map((row) => [String(row.id), row]));
    const allocationMap = new Map(allocationRows.map((row) => [String(row.id), row]));
    // Depot dispatch is deliberately direct from the SO line. Resolve the
    // owning SO once here so submit-time validation cannot be tricked back
    // into an old SO Map allocation by a stale browser payload.
    const sourceSoIds = [...new Set(
      [...soLineMap.values()].map((row) => toTrimmedString(row.so_id)).filter(Boolean),
    )];
    const { data: sourceSoRows, error: sourceSoError } = sourceSoIds.length
      ? await serviceRoleClient.schema("erp_procurement").from("sales_order")
        .select("id, bill_to_type").in("id", sourceSoIds)
      : { data: [] as JsonRecord[], error: null };
    if (sourceSoError) throw new Error("DO_SOURCE_SO_FETCH_FAILED");
    const depotSoIds = new Set(
      ((sourceSoRows ?? []) as JsonRecord[])
        .filter((row) => toUpperTrimmedString(row.bill_to_type) === "DEPOT")
        .map((row) => toTrimmedString(row.id)),
    );
    const depotSoLineIds = [...new Set(
      [...soLineMap.values()]
        .filter((row) => depotSoIds.has(toTrimmedString(row.so_id)))
        .map((row) => toTrimmedString(row.id))
        .filter(Boolean),
    )];
    const drawnByDepotSoLine = await computeDrawnQtyByColumn(
      "so_line_id", depotSoLineIds, excludeDcId, true,
    );

    // §133.18 -- never trust a client-submitted packing_order_id for an
    // FO-linked line without checking it's actually one of that FO's own
    // allocated Packing POs, with real remaining balance (external draws +
    // whatever this same submission already uses against it, since one
    // submission can legitimately split across several lines/materials
    // drawing from the same Packing PO's own multiple SKUs -- rare but not
    // disallowed).
    const submittedPkoIds = [...new Set(rawLines.map((l) => toTrimmedString(l.packing_order_id)).filter(Boolean))];
    const [validFoPkoPairs, pkoRowsForValidation, drawnByPko, drawnByFoPko, producedFgQtyByPko] = await Promise.all([
      submittedPkoIds.length
        ? fetchInChunks<JsonRecord>(submittedPkoIds, (chunk) => serviceRoleClient.schema("erp_production").from("plan_feed_packing_order_allocation")
            .select("plan_feed_id, packing_order_id, allocated_qty_kg").in("packing_order_id", chunk))
        : Promise.resolve([] as JsonRecord[]),
      submittedPkoIds.length
        ? fetchInChunks<JsonRecord>(submittedPkoIds, (chunk) => serviceRoleClient.schema("erp_production").from("packing_order")
            .select("id, material_id, actual_qty_kg, status").in("id", chunk))
        : Promise.resolve([] as JsonRecord[]),
      computeReservedQtyByPackingOrder(submittedPkoIds, excludeDcId),
      computeDrawnQtyByFoPackingOrder(submittedPkoIds, excludeDcId),
      computeProducedFgQtyByPackingOrder(submittedPkoIds),
    ]);

    // §136 (2026-09-04) -- which of these Packing POs trace back to an
    // URGENT-priority Process PO (only ones that even carry a process_order_id
    // are relevant -- MTS/MTEST-sourced batches never get this treatment).
    const urgentPkoIdSet = new Set<string>();
    if (submittedPkoIds.length) {
      const pkoWithSourceRows = await fetchInChunks<JsonRecord>(submittedPkoIds, (chunk) =>
        serviceRoleClient.schema("erp_production").from("packing_order").select("id, process_order_id").in("id", chunk));
      const sourceProcessOrderIds = [...new Set(pkoWithSourceRows.map((row) => toTrimmedString(row.process_order_id)).filter(Boolean))];
      const urgentProcessOrderIdSet = new Set<string>();
      if (sourceProcessOrderIds.length) {
        const urgentSourceRows = await fetchInChunks<JsonRecord>(sourceProcessOrderIds, (chunk) =>
          serviceRoleClient.schema("erp_production").from("process_order").select("id").eq("priority", "URGENT").in("id", chunk));
        for (const row of urgentSourceRows) urgentProcessOrderIdSet.add(String(row.id));
      }
      for (const row of pkoWithSourceRows) {
        if (urgentProcessOrderIdSet.has(toTrimmedString(row.process_order_id))) urgentPkoIdSet.add(String(row.id));
      }
    }
    const validFoPkoPairSet = new Set(validFoPkoPairs.map((row) => `${toTrimmedString(row.plan_feed_id)}:${toTrimmedString(row.packing_order_id)}`));
    const allocatedByFoPko = new Map(validFoPkoPairs.map((row) => [
      `${toTrimmedString(row.plan_feed_id)}:${toTrimmedString(row.packing_order_id)}`,
      Number(row.allocated_qty_kg ?? 0),
    ]));
    const pkoRemainingMap = new Map(pkoRowsForValidation.map((row) => [
      String(row.id),
      toUpperTrimmedString(row.status) === "FINAL"
        ? (producedFgQtyByPko.get(String(row.id)) ?? Number(row.actual_qty_kg ?? 0)) - (drawnByPko.get(String(row.id)) ?? 0)
        : 0,
    ]));
    // §136 -- non-FO Packing PO picker's own material cross-check (no FO
    // involved, so validFoPkoPairSet doesn't apply here at all).
    const pkoMaterialForValidation = new Map(pkoRowsForValidation.map((row) => [String(row.id), toTrimmedString(row.material_id)]));
    const pkoUsedInThisSubmission = new Map<string, number>();
    const foPkoUsedInThisSubmission = new Map<string, number>();
    // Found live 2026-09-02 (business owner, FO 5157405986 -- an FO's Mapped
    // Qty split exactly across two Packing POs): the PPO-pair maps above
    // already prevent over-drawing a single (FO, Packing PO) pair across
    // sibling lines in one submission, but this line's own SO Map allocation
    // remaining-balance check (below) only ever compared against PRIOR DOs
    // (drawnByAllocation, fetched once before this loop) -- never against a
    // sibling line drawing from the SAME allocation via a DIFFERENT Packing
    // PO in this same submission. Harmless while every FO's Packing-PO
    // allocations happen to sum exactly to its own Mapped Qty (true today),
    // but that's a Plan Feed-side invariant this handler shouldn't silently
    // depend on -- this makes the <= check exact regardless.
    const allocationUsedInThisSubmission = new Map<string, number>();
    const directSoUsedInThisSubmission = new Map<string, number>();
    const stoUsedInThisSubmission = new Map<string, number>();
    const stoPackUnitCache = new Map<string, StoPackUnit | null>();
    const stockUsedInThisSubmission = new Map<string, number>();

    // SO ids referenced (directly or via an allocation) + STO ids, for the
    // new delivery_challan_source rows (§133.12) and company-scope re-check
    // per source (a multi-company user could otherwise mix a line from a
    // company they can't touch into a DO scoped to one they can).
    const soIdsForSources = new Set<string>();
    const stoIdsForSources = new Set<string>();

    const prepared: PreparedDoLine[] = [];
    for (let index = 0; index < rawLines.length; index += 1) {
      const raw = rawLines[index];
      const quantity = parsePositiveNumber(raw.quantity);
      const storageLocationId = toTrimmedString(raw.storage_location_id);
      if (!quantity || !storageLocationId) {
        throw new Error("DO_LINE_INVALID");
      }

      let soMapAllocationId = toTrimmedString(raw.so_map_allocation_id);
      let soLineId = toTrimmedString(raw.so_line_id);
      const stoLineId = toTrimmedString(raw.sto_line_id);

      // A legacy/stale client may still submit a Depot allocation id. Its
      // source is the SO line, never the allocation ceiling; normalize it
      // before choosing the validation branch and before persisting the line.
      if (soMapAllocationId) {
        const mappedSourceLineId = toTrimmedString(allocationMap.get(soMapAllocationId)?.so_line_id);
        if (mappedSourceLineId && depotSoLineIds.includes(mappedSourceLineId)) {
          soLineId = mappedSourceLineId;
          soMapAllocationId = "";
        }
      }

      let materialId: string;
      let uomCode: string;
      let remaining: number;
      let sourceType: "SALES_ORDER" | "STO";
      let sourceId: string;
      let batchNumber: string | null = toTrimmedString(raw.batch_number) || null;
      let expiryDate: string | null = toTrimmedString(raw.expiry_date) || null;
      let packingOrderId: string | null = toTrimmedString(raw.packing_order_id) || null;
      let salesSourceLine: JsonRecord | null = null;
      let usesDirectSoLine = false;

      if (soMapAllocationId) {
        const allocation = allocationMap.get(soMapAllocationId);
        if (!allocation) throw new Error("DO_SO_MAP_ALLOCATION_NOT_FOUND");
        const sourceLine = soLineMap.get(toTrimmedString(allocation.so_line_id));
        if (!sourceLine) throw new Error("DO_SOURCE_LINE_NOT_FOUND");
        materialId = toTrimmedString(sourceLine.material_id);
        salesSourceLine = sourceLine;
        uomCode = toTrimmedString(sourceLine.uom_code);
        remaining = Number(allocation.allocated_qty ?? 0) - (drawnByAllocation.get(soMapAllocationId) ?? 0)
          - (allocationUsedInThisSubmission.get(soMapAllocationId) ?? 0);
        sourceType = "SALES_ORDER";
        sourceId = toTrimmedString(allocation.so_id);
        if (!batchNumber) batchNumber = toTrimmedString(sourceLine.batch_number) || null;
        if (!packingOrderId) packingOrderId = toTrimmedString(sourceLine.packing_order_id) || null;
        // §133.18 -- manual Packing PO choice for an SO-Map-allocation line:
        // verify it's a real, balance-remaining Packing PO. Two shapes share
        // this branch (both source_kind SO_MAP_ALLOCATION): an FO-linked
        // allocation (allocation.fo_id set) and a Fixed-Depot/No-Inbound
        // allocation (§133.9, fo_id NULL -- routed through SO Map but with
        // no FO/plan_feed_packing_order_allocation pairing to check at all).
        // Found live 2026-09-05 (business owner, CMP003, Fixed Depot group):
        // this always required allocation.fo_id whenever a Packing PO was
        // picked, hard-blocking every Depot line with DO_PACKING_ORDER_
        // NOT_ALLOCATED_TO_FO even though it never had -- or needed -- an FO.
        if (packingOrderId) {
          const foId = toTrimmedString(allocation.fo_id);
          if (foId) {
            // FO-linked: must be one of THIS FO's own allocated Packing POs
            // (not some other FO's).
            if (!validFoPkoPairSet.has(`${foId}:${packingOrderId}`)) {
              throw new Error("DO_PACKING_ORDER_NOT_ALLOCATED_TO_FO");
            }
          } else {
            // No FO at all -- same never-trust-the-client material check the
            // plain non-FO (soLineId) branch below already does, since there
            // is no FO-side pairing/mismatch-confirmation mechanism here.
            if (pkoMaterialForValidation.get(packingOrderId) !== materialId) {
              throw new Error("DO_PACKING_ORDER_MATERIAL_MISMATCH");
            }
          }
          // §133.9 SKU-mismatch (FO-linked only): once a specific Packing PO
          // is chosen, the physically dispatched material is THAT Packing
          // PO's own material, not necessarily the SO line's ordered
          // material -- a confirmed mismatch means these can legitimately
          // differ (found live 2026-09-05, FO 5158064918: SO line ordered
          // FG-00291 "Admix sample 10 kg", actual Packing PO 9400000190 was
          // FG-00292 "Admix sample 20 kg"). Never trust sourceLine.material_id
          // once a real Packing PO is on the line -- storage-location lookup
          // and the stock-availability check below must run against the
          // real material. Harmless no-op for the No-FO branch above, which
          // already asserted the two are equal.
          const pkoMaterialId = pkoMaterialForValidation.get(packingOrderId);
          if (pkoMaterialId) materialId = pkoMaterialId;
          const alreadyUsed = pkoUsedInThisSubmission.get(packingOrderId) ?? 0;
          const pkoRemaining = (pkoRemainingMap.get(packingOrderId) ?? 0) - alreadyUsed;
          if (pkoRemaining < quantity - QTY_TOL) {
            throw new Error("DO_PACKING_ORDER_INSUFFICIENT_BALANCE");
          }
          pkoUsedInThisSubmission.set(packingOrderId, alreadyUsed + quantity);
          if (foId) {
            const foPkoKey = `${foId}:${packingOrderId}`;
            const foAlreadyUsed = foPkoUsedInThisSubmission.get(foPkoKey) ?? 0;
            const foAllocationRemaining = (allocatedByFoPko.get(foPkoKey) ?? 0)
              - (drawnByFoPko.get(foPkoKey) ?? 0) - foAlreadyUsed;
            if (foAllocationRemaining < quantity - QTY_TOL) {
              throw new Error("DO_PACKING_ORDER_ALLOCATION_EXCEEDED");
            }
            foPkoUsedInThisSubmission.set(foPkoKey, foAlreadyUsed + quantity);
          }
        }
      } else if (soLineId) {
        const sourceLine = soLineMap.get(soLineId);
        if (!sourceLine) throw new Error("DO_SOURCE_LINE_NOT_FOUND");
        materialId = toTrimmedString(sourceLine.material_id);
        salesSourceLine = sourceLine;
        uomCode = toTrimmedString(sourceLine.uom_code);
        const historicalDrawn = depotSoLineIds.includes(soLineId)
          ? (drawnByDepotSoLine.get(soLineId) ?? 0)
          : (drawnBySoLine.get(soLineId) ?? 0);
        remaining = Number(sourceLine.base_qty ?? sourceLine.quantity ?? 0) - historicalDrawn
          - (directSoUsedInThisSubmission.get(soLineId) ?? 0);
        usesDirectSoLine = true;
        sourceType = "SALES_ORDER";
        sourceId = toTrimmedString(sourceLine.so_id);
        if (!batchNumber) batchNumber = toTrimmedString(sourceLine.batch_number) || null;
        if (!packingOrderId) packingOrderId = toTrimmedString(sourceLine.packing_order_id) || null;
        // §136 -- this branch previously accepted a client-submitted
        // packing_order_id with ZERO server-side re-check (unlike the
        // soMapAllocationId/FO branch above, which §133.18 already guards).
        // A non-FO MTO/HPS/MTEST FG line's Packing PO choice now gets the
        // same never-trust-the-client treatment: it must actually be this
        // exact material's own Packing PO, with real remaining balance
        // after accounting for both earlier DOs and any sibling line in
        // this same submission already drawing from it.
        if (packingOrderId) {
          if (pkoMaterialForValidation.get(packingOrderId) !== materialId) {
            throw new Error("DO_PACKING_ORDER_MATERIAL_MISMATCH");
          }
          const alreadyUsed = pkoUsedInThisSubmission.get(packingOrderId) ?? 0;
          const pkoRemaining = (pkoRemainingMap.get(packingOrderId) ?? 0) - alreadyUsed;
          if (pkoRemaining < quantity - QTY_TOL) {
            throw new Error("DO_PACKING_ORDER_INSUFFICIENT_BALANCE");
          }
          pkoUsedInThisSubmission.set(packingOrderId, alreadyUsed + quantity);
        }
      } else if (stoLineId) {
        const sourceLine = stoLineMap.get(stoLineId);
        if (!sourceLine) throw new Error("DO_SOURCE_LINE_NOT_FOUND");
        // STO commercial values use the same base-UOM snapshot as SO lines.
        // The sender's DO / invoice rate is the transfer price the user entered, nothing more. The AC04
        // conversion cost (conversion_cost_per_unit) belongs to the RECEIVER's valuation only (GRN).
        materialId = toTrimmedString(sourceLine.material_id);
        // DEPENDENT-free but sequential on purpose: a handful of DO lines, each material resolved once (cached).
        const stoPackUnit = await resolveStoPackUnit(materialId, stoPackUnitCache);
        salesSourceLine = {
          ...sourceLine,
          rate: Number(Number(sourceLine.transfer_price ?? 0).toFixed(6)),
          rate_basis: "BASE_UOM",
          per_pack_qty: stoPackUnit?.perPackQty ?? null,
          pack_uom_code: stoPackUnit?.packUomCode ?? null,
        };
        uomCode = toTrimmedString(sourceLine.uom_code);
        remaining = Number(sourceLine.quantity ?? 0) - (drawnByStoLine.get(stoLineId) ?? 0) - (stoUsedInThisSubmission.get(stoLineId) ?? 0);
        sourceType = "STO";
        sourceId = toTrimmedString(sourceLine.sto_id);
      } else {
        throw new Error("DO_LINE_SOURCE_MISSING");
      }

      if (quantity > remaining + QTY_TOL) {
        throw new Error("DO_QTY_EXCEEDS_BALANCE");
      }
      if (soMapAllocationId) {
        allocationUsedInThisSubmission.set(soMapAllocationId, (allocationUsedInThisSubmission.get(soMapAllocationId) ?? 0) + quantity);
      }
      if (usesDirectSoLine && soLineId) {
        directSoUsedInThisSubmission.set(soLineId, (directSoUsedInThisSubmission.get(soLineId) ?? 0) + quantity);
      }
      if (!deferStockReservation) {
        const stockKey = `${storageLocationId}|${materialId}`;
        const available = await getAvailableQty(companyId, storageLocationId, materialId, excludeDcId) - (stockUsedInThisSubmission.get(stockKey) ?? 0);
        if (quantity > available + QTY_TOL) {
          throw new Error("INSUFFICIENT_STOCK");
        }
        stockUsedInThisSubmission.set(stockKey, (stockUsedInThisSubmission.get(stockKey) ?? 0) + quantity);
      }
      if (stoLineId) stoUsedInThisSubmission.set(stoLineId, (stoUsedInThisSubmission.get(stoLineId) ?? 0) + quantity);
      if (sourceType === "SALES_ORDER") soIdsForSources.add(sourceId); else stoIdsForSources.add(sourceId);
      const rawRate = Number(salesSourceLine?.rate ?? 0);
      const rateBasis = toUpperTrimmedString(salesSourceLine?.rate_basis);
      const sourceBaseQty = Number(salesSourceLine?.base_qty ?? salesSourceLine?.quantity ?? 0);
      const perPackQty = Number(salesSourceLine?.per_pack_qty ?? 0);
      // All DO/Invoice figures are base-quantity based. Convert a Pack or
      // fixed SO price to its proportional value before freezing this slice.
      const unitValue = rateBasis === "PACK_UOM" && perPackQty > 0
        ? rawRate / perPackQty
        : rateBasis === "FIXED" && sourceBaseQty > 0
          ? rawRate / sourceBaseQty
          : rawRate;
      // GST for an STO is deliberately unresolved at DO creation.  The
      // selling/accounts user makes the explicit tax decision in SO02; a
      // historical 0% snapshot must never impersonate that decision.
      const gstRate = sourceType === "STO" ? 0 : Number(salesSourceLine?.gst_rate ?? 0);
      const gstAmount = Number((unitValue * quantity * gstRate / 100).toFixed(4));
      // §133.21 -- freeze exactly what the SO line was entered as, for
      // display only (see PreparedDoLine comment above).
      const displayRateBasis = salesSourceLine ? (rateBasis || null) : null;
      const displayRate = salesSourceLine ? rawRate : null;
      const displayUomCode = rateBasis === "PACK_UOM"
        ? (toTrimmedString(salesSourceLine?.pack_uom_code) || null)
        : rateBasis === "BASE_UOM"
          ? (toTrimmedString(salesSourceLine?.uom_code) || null)
          : null;
      // This specific line's own drawn pack count -- e.g. when an FO's
      // Mapped Qty is split across two Packing POs, this is that ONE
      // Packing PO's pack count, not the FO's overall total.
      const packQty = perPackQty > 0 ? Number((quantity / perPackQty).toFixed(6)) : null;
      const packUomCode = toTrimmedString(salesSourceLine?.pack_uom_code) || null;

      // §136 (2026-09-04) -- mandatory Yes/No whenever this line is
      // urgent-sourced (never inherited automatically -- one urgent batch
      // can legitimately split across an urgent FO and a completely normal
      // one, confirmed with the business owner); ignored/null otherwise.
      const isUrgentSourced = Boolean(packingOrderId && urgentPkoIdSet.has(packingOrderId));
      const submittedUrgentDecision = toUpperTrimmedString(raw.urgent_dispatch_decision);
      let urgentDispatchDecision: "YES" | "NO" | null = null;
      if (isUrgentSourced) {
        if (submittedUrgentDecision !== "YES" && submittedUrgentDecision !== "NO") {
          throw new Error("DO_LINE_URGENT_DECISION_REQUIRED");
        }
        urgentDispatchDecision = submittedUrgentDecision;
      }

      prepared.push({
        materialId, quantity, storageLocationId,
        soLineId: soLineId || (soMapAllocationId ? toTrimmedString(allocationMap.get(soMapAllocationId)?.so_line_id) : null) || null,
        stoLineId: stoLineId || null,
        soMapAllocationId: soMapAllocationId || null,
        batchNumber, expiryDate, packingOrderId, uomCode, unitValue, gstRate, gstAmount,
        displayRateBasis, displayRate, displayUomCode, packQty, packUomCode,
        shipToCustomerId: null, shipToName: null, shipToAddress: null, shipToState: null, shipToGstNumber: null,
        sourceType, sourceId, urgentDispatchDecision,
      });
    }

    // Cross-company guard — every referenced SO/STO must belong to companyId.
    const { data: referencedSos, error: referencedSosError } = soIdsForSources.size
      ? await serviceRoleClient.schema("erp_procurement").from("sales_order").select("id, company_id").in("id", [...soIdsForSources])
      : { data: [] as JsonRecord[], error: null };
    if (referencedSosError) throw new Error("DO_SOURCE_COMPANY_CHECK_FAILED");
    if (((referencedSos ?? []) as JsonRecord[]).some((row) => toTrimmedString(row.company_id) !== companyId)) {
      throw new Error("DO_SOURCE_COMPANY_MISMATCH");
    }
    const { data: referencedStos, error: referencedStosError } = stoIdsForSources.size
      ? await serviceRoleClient.schema("erp_procurement").from("stock_transfer_order").select("id, sending_company_id").in("id", [...stoIdsForSources])
      : { data: [] as JsonRecord[], error: null };
    if (referencedStosError) throw new Error("DO_SOURCE_COMPANY_CHECK_FAILED");
    if (((referencedStos ?? []) as JsonRecord[]).some((row) => toTrimmedString(row.sending_company_id) !== companyId)) {
      throw new Error("DO_SOURCE_COMPANY_MISMATCH");
    }

    const netWeight = Number(prepared.reduce((sum, line) => sum + line.quantity, 0).toFixed(4));
    const dcType: "SALES" | "STO" | "MIXED" = soIdsForSources.size > 0 && stoIdsForSources.size > 0 ? "MIXED" : soIdsForSources.size > 0 ? "SALES" : "STO";

    return { prepared, soIdsForSources, stoIdsForSources, netWeight, dcType };
}

async function freezeDoSalesShipTo(prepared: PreparedDoLine[]): Promise<void> {
  for (const line of prepared) {
    if (line.sourceType !== "SALES_ORDER") continue;
    const { data: so, error: soError } = await serviceRoleClient.schema("erp_procurement").from("sales_order")
      .select("customer_id, ship_to_name, ship_to_address, ship_to_state, ship_to_gst_number").eq("id", line.sourceId).single();
    if (soError || !so) throw new Error("DO_SOURCE_SO_FETCH_FAILED");
    line.shipToCustomerId = toTrimmedString((so as JsonRecord).customer_id) || null;
    line.shipToName = toTrimmedString((so as JsonRecord).ship_to_name) || null;
    line.shipToAddress = toTrimmedString((so as JsonRecord).ship_to_address) || null;
    line.shipToState = toTrimmedString((so as JsonRecord).ship_to_state) || null;
    line.shipToGstNumber = toTrimmedString((so as JsonRecord).ship_to_gst_number) || null;
    if (!line.soMapAllocationId) continue;
    const { data: allocation, error: allocationError } = await serviceRoleClient.schema("erp_procurement").from("sales_order_map_allocation")
      .select("fo_id, customer_address_id").eq("id", line.soMapAllocationId).single();
    if (allocationError || !allocation) throw new Error("DO_SO_MAP_ALLOCATION_NOT_FOUND");
    let addressId = toTrimmedString((allocation as JsonRecord).customer_address_id);
    const foId = toTrimmedString((allocation as JsonRecord).fo_id);
    if (!addressId && foId) {
      const { data: fo, error: foError } = await serviceRoleClient.schema("erp_production").from("plan_feed")
        .select("customer_address_id").eq("id", foId).single();
      if (foError || !fo) throw new Error("DO_FO_SHIP_TO_LOOKUP_FAILED");
      addressId = toTrimmedString((fo as JsonRecord).customer_address_id);
    }
    if (!addressId) continue;
    const { data: address, error: addressError } = await serviceRoleClient.schema("erp_master").from("customer_address")
      .select("customer_id, site_name, address_line, town, state, pin_code").eq("id", addressId).single();
    if (addressError || !address) throw new Error("DO_SHIP_TO_ADDRESS_LOOKUP_FAILED");
    const customerId = toTrimmedString((address as JsonRecord).customer_id);
    const { data: customer, error: customerError } = await serviceRoleClient.schema("erp_master").from("customer_master")
      .select("customer_name, gst_number").eq("id", customerId).single();
    if (customerError || !customer) throw new Error("DO_SHIP_TO_CUSTOMER_LOOKUP_FAILED");
    line.shipToCustomerId = customerId;
    line.shipToName = toTrimmedString((customer as JsonRecord).customer_name) || toTrimmedString((address as JsonRecord).site_name) || null;
    line.shipToAddress = ["address_line", "town", "pin_code"].map((key) => toTrimmedString((address as JsonRecord)[key])).filter(Boolean).join(", ") || null;
    line.shipToState = toTrimmedString((address as JsonRecord).state) || null;
    line.shipToGstNumber = toTrimmedString((customer as JsonRecord).gst_number) || null;
  }
}

function buildDoAtomicPayload(
  companyId: string,
  dcNumber: string | null,
  body: JsonRecord,
  prepared: PreparedDoLine[],
  soIdsForSources: Set<string>,
  stoIdsForSources: Set<string>,
  netWeight: number,
  dcType: "SALES" | "STO" | "MIXED",
): JsonRecord {
  return {
    header: {
      dc_number: dcNumber,
      dc_date: todayIsoDate(),
      dc_type: dcType,
      selling_company_id: companyId,
      vehicle_number: toTrimmedString(body.vehicle_number) || null,
      transporter_id: toTrimmedString(body.transporter_id) || null,
      transporter_name_freetext: toTrimmedString(body.transporter_name_freetext) || null,
      lr_number: toTrimmedString(body.lr_number) || null,
      lr_date: toTrimmedString(body.lr_date) || null,
      dispatch_date: toTrimmedString(body.dispatch_date) || null,
      gross_weight: parsePositiveNumber(body.gross_weight),
      net_weight: netWeight,
      driver_number: toTrimmedString(body.driver_number) || null,
      driver_contact_number: toTrimmedString(body.driver_contact_number) || null,
      remarks: toTrimmedString(body.remarks) || null,
    },
    sources: [
      ...[...soIdsForSources].map((source_id) => ({ source_type: "SALES_ORDER", source_id })),
      ...[...stoIdsForSources].map((source_id) => ({ source_type: "STO", source_id })),
    ],
    lines: prepared.map((line, index) => ({
      line_number: index + 1,
      material_id: line.materialId,
      so_line_id: line.soLineId,
      sto_line_id: line.stoLineId,
      so_map_allocation_id: line.soMapAllocationId,
      quantity: line.quantity,
      uom_code: line.uomCode,
      storage_location_id: line.storageLocationId,
      batch_number: line.batchNumber,
      expiry_date: line.expiryDate,
      packing_order_id: line.packingOrderId,
      unit_value: line.unitValue,
      gst_rate: line.gstRate,
      gst_amount: line.gstAmount,
      line_total: Number((line.quantity * line.unitValue + line.gstAmount).toFixed(4)),
      display_rate_basis: line.displayRateBasis,
      display_rate: line.displayRate,
      display_uom_code: line.displayUomCode,
      pack_qty: line.packQty,
      pack_uom_code: line.packUomCode,
      ship_to_customer_id: line.shipToCustomerId,
      ship_to_name: line.shipToName,
      ship_to_address: line.shipToAddress,
      ship_to_state: line.shipToState,
      ship_to_gst_number: line.shipToGstNumber,
      source_type: line.sourceType,
      source_id: line.sourceId,
      urgent_dispatch_decision: line.urgentDispatchDecision,
    })),
  };
}

// §133.12 Page 3 — Save. Header is created here; line validation is shared
// with Edit via prepareAndValidateDoLines above.
export async function createDeliveryOrderUnifiedHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const body = await parseBody(req);
    const companyId = toTrimmedString(body.company_id);
    const rawLines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];
    if (!companyId || rawLines.length === 0) {
      return doErrorResponse(req, ctx, "DO_CREATE_INVALID", 400, "company_id and at least one line are required.");
    }
    const lrDate = toTrimmedString(body.lr_date);
    if (lrDate && !isManualDocumentDateWithinWindow(lrDate)) {
      return doErrorResponse(req, ctx, "DO_MANUAL_DATE_OUTSIDE_ALLOWED_WINDOW", 400, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE);
    }
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    if (!(await canMaintainDoCreate(ctx, companyId, "WRITE"))) {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Create-DO access at this company.");
    }

    const { prepared, soIdsForSources, stoIdsForSources, netWeight, dcType } = await prepareAndValidateDoLines(companyId, rawLines);
    await freezeDoSalesShipTo(prepared);

    const payload = buildDoAtomicPayload(companyId, await generateProcurementDocNumber("DC"), body, prepared, soIdsForSources, stoIdsForSources, netWeight, dcType);
    const bulkSubmission = readBulkSubmissionContext(body);
    let dcId: string;
    let bulkReused = false;
    if (bulkSubmission) {
      const saved = await saveBulkSubmissionGroupAtomic(
        bulkSubmission,
        companyId,
        ctx.auth_user_id,
        toTrimmedString(body.bulk_submission_source_reference),
        false,
        payload,
      );
      dcId = saved.dcId;
      bulkReused = saved.reused;
    } else {
      const { data, error } = await serviceRoleClient.schema("erp_procurement").rpc("save_delivery_order_unified_atomic", {
        p_action: "CREATE", p_dc_id: null, p_header: payload.header, p_sources: payload.sources, p_lines: payload.lines, p_actor: ctx.auth_user_id,
      });
      if (error || !data) return doErrorResponse(req, ctx, "DO_CREATE_FAILED", 500, "Unable to create delivery order.");
      dcId = String(data);
    }
    // dispatch_date is a later additive column, so the established atomic
    // RPC intentionally remains source-compatible.  Persist it separately
    // only when the normal SO03 form supplied it.
    const dispatchDate = toTrimmedString(body.dispatch_date);
    if (!bulkSubmission && dispatchDate) {
      const { error: dispatchDateError } = await serviceRoleClient.schema("erp_procurement").from("delivery_challan")
        .update({ dispatch_date: dispatchDate }).eq("id", dcId);
      if (dispatchDateError) return doErrorResponse(req, ctx, "DO_DISPATCH_DATE_SAVE_FAILED", 500, "Unable to save Dispatch Date.");
    }
    const hydrated = await hydrateDeliveryOrderUnified(dcId);
    return okResponse(bulkSubmission ? { ...hydrated, bulk_submission: { reused: bulkReused, submission_id: bulkSubmission.submissionId, group_key: bulkSubmission.groupKey } } : hydrated, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "DO_CREATE_FAILED";
    const status = code === "COMPANY_SCOPE_VIOLATION" ? 403
      : ["DO_QTY_EXCEEDS_BALANCE", "INSUFFICIENT_STOCK", "DO_CREATE_INVALID", "DO_LINE_INVALID", "DO_LINE_SOURCE_MISSING", "DO_SOURCE_COMPANY_MISMATCH", "DO_PACKING_ORDER_NOT_ALLOCATED_TO_FO", "DO_PACKING_ORDER_INSUFFICIENT_BALANCE", "DO_PACKING_ORDER_ALLOCATION_EXCEEDED"].includes(code) ? 400
      : code.includes("NOT_FOUND") ? 404
      : 500;
    return doErrorResponse(req, ctx, code, status, code);
  }
}

// Additive entry point for the normal SO03 Create DO screen.  It deliberately
// leaves the established createDeliveryOrderUnifiedHandler untouched: ordinary
// DC/RM/PM/INT/MTO/HPS/MTEST and Direct non-DD orders are delegated to that
// handler byte-for-byte.  Only an SO explicitly marked DD gets the commercial
// invoice-now / stock-PGI-later creation contract.
export async function createDeliveryOrderDirectDispatchHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const body = await parseBody(req);
    const rawLines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];
    const allocationIds = [...new Set(rawLines.map((line) => toTrimmedString(line.so_map_allocation_id)).filter(Boolean))];
    if (!allocationIds.length) {
      return await createDeliveryOrderUnifiedHandler(new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(body) }), ctx);
    }
    const { data: allocationRows, error: allocationError } = await serviceRoleClient
      .schema("erp_procurement").from("sales_order_map_allocation").select("id, so_id").in("id", allocationIds);
    if (allocationError || (allocationRows ?? []).length !== allocationIds.length) {
      return doErrorResponse(req, ctx, "DO_DD_SOURCE_ALLOCATION_NOT_FOUND", 404, "A selected SO Map allocation no longer exists.");
    }
    const soIds = [...new Set((allocationRows as JsonRecord[]).map((row) => toTrimmedString(row.so_id)).filter(Boolean))];
    const { data: soRows, error: soError } = await serviceRoleClient
      .schema("erp_procurement").from("sales_order").select("id, dispatch_type, is_dd_dispatch").in("id", soIds);
    if (soError || (soRows ?? []).length !== soIds.length) {
      return doErrorResponse(req, ctx, "DO_DD_SOURCE_SO_NOT_FOUND", 404, "A source Sales Order no longer exists.");
    }
    const sources = (soRows ?? []) as JsonRecord[];
    const hasDd = sources.some((row) => toUpperTrimmedString(row.dispatch_type) === "DEPENDENT_DIRECT" && row.is_dd_dispatch === true);
    if (!hasDd) {
      return await createDeliveryOrderUnifiedHandler(new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(body) }), ctx);
    }
    // A physical dispatch cannot mix a DD-commercial source with a normal
    // source: their stock/posting lifecycles differ.  The normal SO03 screen
    // remains available to create each compatible DO separately.
    if (sources.length !== 1 || sources.some((row) => toUpperTrimmedString(row.dispatch_type) !== "DEPENDENT_DIRECT" || row.is_dd_dispatch !== true)) {
      return doErrorResponse(req, ctx, "DO_DD_MIXED_SOURCE_NOT_ALLOWED", 400, "A DD Direct Delivery Order may contain only DD Direct SO lines.");
    }
    return await createDeferredVdcBulkDeliveryOrder(req, ctx, body);
  } catch (error) {
    const code = error instanceof Error ? error.message : "DO_DD_CREATE_FAILED";
    return doErrorResponse(req, ctx, code, code.includes("NOT_FOUND") ? 404 : 500, code);
  }
}

// Internal bridge for the additive VDC Bulk-DO workflow. It is deliberately
// not routed: do_bulk.handlers.ts calls it only after it has independently
// resolved the SO as DEPENDENT_DIRECT. Every VDC Bulk DO is commercial-only
// at creation, whether or not the upload already contains Truck/Dispatch
// data. Ordinary DO01 requests always use the
// handler above and therefore cannot suppress stock validation/reservation.
export async function createDeferredVdcBulkDeliveryOrder(
  req: Request,
  ctx: ProcurementHandlerContext,
  body: JsonRecord,
): Promise<Response> {
  try {
    const companyId = toTrimmedString(body.company_id);
    const rawLines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];
    if (!companyId || rawLines.length === 0) return doErrorResponse(req, ctx, "DO_CREATE_INVALID", 400, "company_id and at least one line are required.");
    const lrDate = toTrimmedString(body.lr_date);
    if (lrDate && !isManualDocumentDateWithinWindow(lrDate)) {
      return doErrorResponse(req, ctx, "DO_MANUAL_DATE_OUTSIDE_ALLOWED_WINDOW", 400, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE);
    }
    try { await assertCompanyScope(ctx, companyId); }
    catch { return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company."); }
    if (!(await canMaintainDoCreate(ctx, companyId, "WRITE"))) {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Create-DO access at this company.");
    }
    const { prepared, soIdsForSources, stoIdsForSources, netWeight, dcType } = await prepareAndValidateDoLines(companyId, rawLines, undefined, true);
    if (dcType !== "SALES" || stoIdsForSources.size !== 0) {
      return doErrorResponse(req, ctx, "VDC_BULK_SOURCE_INVALID", 400, "Deferred reservation is available only for VDC sales-order lines.");
    }
    await freezeDoSalesShipTo(prepared);
    const payload = buildDoAtomicPayload(companyId, await generateProcurementDocNumber("DC"), body, prepared, soIdsForSources, stoIdsForSources, netWeight, dcType);
    const bulkSubmission = readBulkSubmissionContext(body);
    let dcId: string;
    let bulkReused = false;
    if (bulkSubmission) {
      const saved = await saveBulkSubmissionGroupAtomic(
        bulkSubmission,
        companyId,
        ctx.auth_user_id,
        toTrimmedString(body.bulk_submission_source_reference),
        true,
        payload,
      );
      dcId = saved.dcId;
      bulkReused = saved.reused;
    } else {
      const { data, error } = await serviceRoleClient.schema("erp_procurement").rpc("save_vdc_deferred_bulk_delivery_order_atomic", {
        p_header: payload.header, p_sources: payload.sources, p_lines: payload.lines, p_actor: ctx.auth_user_id,
      });
      if (error || !data) return doErrorResponse(req, ctx, "DO_CREATE_FAILED", 500, "Unable to create delivery order.");
      dcId = String(data);
    }
    // This is the durable lifecycle marker consumed by SO02 and Pending Truck
    // & Dispatch Date.  It intentionally does not mean "bulk uploaded":
    // normal SO03 DD creation uses this same additive contract.
    const dispatchDate = toTrimmedString(body.dispatch_date);
    if (!bulkSubmission) {
      const { error: deferredFlagError } = await serviceRoleClient.schema("erp_procurement").from("delivery_challan")
        .update({ pgi_deferred: true, ...(dispatchDate ? { dispatch_date: dispatchDate } : {}) }).eq("id", dcId);
      if (deferredFlagError) return doErrorResponse(req, ctx, "DO_DD_LIFECYCLE_MARK_FAILED", 500, "Unable to set the DD dispatch lifecycle.");
    }
    // DD reservation rule: reserve now only when Truck Number and Dispatch
    // Date are both on the DO. The DO itself is already saved, and the sync
    // is idempotent (re-run by every later Truck/Dispatch change and by PGI),
    // so a failure here is logged rather than reported as a failed create.
    await syncDdDeliveryOrderReservation(dcId, ctx.auth_user_id);
    const hydrated = await hydrateDeliveryOrderUnified(dcId);
    return okResponse(bulkSubmission ? { ...hydrated, bulk_submission: { reused: bulkReused, submission_id: bulkSubmission.submissionId, group_key: bulkSubmission.groupKey } } : hydrated, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "DO_CREATE_FAILED";
    const status = code === "COMPANY_SCOPE_VIOLATION" ? 403
      : ["DO_QTY_EXCEEDS_BALANCE", "DO_CREATE_INVALID", "DO_LINE_INVALID", "DO_LINE_SOURCE_MISSING", "DO_SOURCE_COMPANY_MISMATCH", "VDC_BULK_SOURCE_INVALID"].includes(code) ? 400
      : code.includes("NOT_FOUND") ? 404 : 500;
    return doErrorResponse(req, ctx, code, status, code);
  }
}

// §133.12 — "Invoicing হওয়ার আগে পর্যন্ত DO freely Edit/Cancel করা যায়".
// Edit fully replaces the line set (simplest correct approach given a line
// can move material/qty/location arbitrarily): tear down this DO's own old
// lines/reservations first (never touching any OTHER DO's reservations,
// thanks to the dc_line_id link), undo their CSN sync, THEN re-run the exact
// same prepareAndValidateDoLines validation Create uses against a clean
// slate — so "remaining balance" is never polluted by the very lines this
// same DO is about to replace. Same non-transactional multi-step shape the
// rest of this codebase's pre-§8D-step-4 handlers already have — not a new
// class of risk, just consistent with the existing baseline.
export async function updateDeliveryOrderUnifiedHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const dcId = getIdFromPath(req);
    if (!dcId) return doErrorResponse(req, ctx, "DO_ID_REQUIRED", 400, "Delivery order id is required.");
    const body = await parseBody(req);
    const rawLines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];
    if (rawLines.length === 0) return doErrorResponse(req, ctx, "DO_EDIT_INVALID", 400, "At least one line is required.");
    const lrDate = toTrimmedString(body.lr_date);
    if (lrDate && !isManualDocumentDateWithinWindow(lrDate)) {
      return doErrorResponse(req, ctx, "DO_MANUAL_DATE_OUTSIDE_ALLOWED_WINDOW", 400, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE);
    }

    const { data: dc, error: dcError } = await serviceRoleClient
      .schema("erp_procurement").from("delivery_challan").select("*").eq("id", dcId).maybeSingle();
    if (dcError || !dc) return doErrorResponse(req, ctx, "DO_NOT_FOUND", 404, "Delivery order not found.");
    const companyId = toTrimmedString((dc as JsonRecord).selling_company_id);
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    if (!(await canMaintainDoCreate(ctx, companyId, "EDIT"))) {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Edit-DO access at this company.");
    }
    if (toUpperTrimmedString((dc as JsonRecord).status) !== "CREATED") {
      return doErrorResponse(req, ctx, "DO_EDIT_BLOCKED", 400, "Only a DO that has not yet been PGI'd/invoiced or cancelled can be edited.");
    }

    // Validate against every other DO while excluding this editable DO's own
    // lines; the transaction below then replaces its full line set safely.
    const { prepared, soIdsForSources, stoIdsForSources, netWeight, dcType } = await prepareAndValidateDoLines(companyId, rawLines, dcId);
    await freezeDoSalesShipTo(prepared);
    const payload = buildDoAtomicPayload(companyId, null, body, prepared, soIdsForSources, stoIdsForSources, netWeight, dcType);
    const { error } = await serviceRoleClient.schema("erp_procurement").rpc("save_delivery_order_unified_atomic", {
      p_action: "UPDATE", p_dc_id: dcId, p_header: payload.header, p_sources: payload.sources, p_lines: payload.lines, p_actor: ctx.auth_user_id,
    });
    if (error) return doErrorResponse(req, ctx, "DO_EDIT_FAILED", 500, "Unable to update delivery order.");
    const dispatchDate = toTrimmedString(body.dispatch_date);
    const { error: dispatchDateError } = await serviceRoleClient.schema("erp_procurement").from("delivery_challan")
      .update({ dispatch_date: dispatchDate || null }).eq("id", dcId);
    if (dispatchDateError) return doErrorResponse(req, ctx, "DO_DISPATCH_DATE_SAVE_FAILED", 500, "Unable to save Dispatch Date.");
    // The edit re-creates a reservation for every line; for a DD DO the rule
    // is "reserved only with Truck + Dispatch Date", so bring it back in line.
    // No-op for a non-DD DO.
    const ddSync = await syncDdDeliveryOrderReservation(dcId, ctx.auth_user_id);
    if (!ddSync.ok) return doErrorResponse(req, ctx, "DD_RESERVATION_SYNC_FAILED", 500, "Delivery order saved, but its DD reservation could not be updated.");
    return okResponse(await hydrateDeliveryOrderUnified(dcId), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "DO_EDIT_FAILED";
    const status = code === "DO_NOT_FOUND" ? 404
      : code === "COMPANY_SCOPE_VIOLATION" ? 403
      : ["DO_QTY_EXCEEDS_BALANCE", "INSUFFICIENT_STOCK", "DO_EDIT_INVALID", "DO_LINE_INVALID", "DO_LINE_SOURCE_MISSING", "DO_SOURCE_COMPANY_MISMATCH", "DO_EDIT_BLOCKED", "DO_PACKING_ORDER_NOT_ALLOCATED_TO_FO", "DO_PACKING_ORDER_INSUFFICIENT_BALANCE", "DO_PACKING_ORDER_ALLOCATION_EXCEEDED"].includes(code) ? 400
      : code.includes("NOT_FOUND") ? 404
      : 500;
    return doErrorResponse(req, ctx, code, status, code);
  }
}

// Multi-source hydration — no single customer/ship-to at header level
// (§133.12-addendum: those resolve fresh per invoice-group at PGI time, not
// snapshotted here). Groups lines by their originating SO/STO for display.
export async function hydrateDeliveryOrderUnified(dcId: string): Promise<JsonRecord> {
  const { data: dc, error: dcError } = await serviceRoleClient.schema("erp_procurement").from("delivery_challan").select("*").eq("id", dcId).single();
  if (dcError || !dc) throw new Error("DO_NOT_FOUND");
  const [{ data: lines, error: linesError }, { data: sources, error: sourcesError }] = await Promise.all([
    serviceRoleClient.schema("erp_procurement").from("delivery_challan_line").select("*").eq("dc_id", dcId).order("line_number", { ascending: true }),
    serviceRoleClient.schema("erp_procurement").from("delivery_challan_source").select("*").eq("dc_id", dcId),
  ]);
  if (linesError) throw new Error("DO_LINE_FETCH_FAILED");
  if (sourcesError) throw new Error("DO_SOURCE_FETCH_FAILED");
  const lineRows = (lines ?? []) as JsonRecord[];
  let sourceRows = (sources ?? []) as JsonRecord[];

  // A pre-§133.12 single-source DO has no delivery_challan_source rows
  // (the table didn't exist when it was created) — synthesize the one row
  // it would have had, from its own header sales_order_id/sto_id, so this
  // unified hydrator works for old and new DOs alike (migration comment's
  // documented promise).
  if (sourceRows.length === 0) {
    if (dc.sales_order_id) sourceRows = [{ source_type: "SALES_ORDER", source_id: dc.sales_order_id }];
    else if (dc.sto_id) sourceRows = [{ source_type: "STO", source_id: dc.sto_id }];
  }

  const soIds = sourceRows.filter((s) => s.source_type === "SALES_ORDER").map((s) => toTrimmedString(s.source_id));
  const stoIds = sourceRows.filter((s) => s.source_type === "STO").map((s) => toTrimmedString(s.source_id));
  const locationIds = [...new Set(lineRows.map((row) => toTrimmedString(row.storage_location_id)).filter(Boolean))];
  // §133.12 Edit real gap closed (2026-09-03) — a DO line never persists its
  // own fg_type/per_pack_qty/packing_code (only pack_qty and packing_order_id
  // are stored, per createDeliveryOrderUnifiedHandler's insert payload), so
  // reopening an existing FG/SFG line for Edit had nothing to reconstruct
  // isPackDrivenFg() from and silently lost its Pack Qty/Total Packs
  // treatment. fg_type/per_pack_qty come back off the same so_line_id
  // already stored on the line (sales_order_line still has both, in the
  // exact MTO/HPS/MTEST vocabulary the frontend expects); packing_code comes
  // off the same packing_order_id via pack_code_master, matching exactly how
  // listDoAddSoOptionsHandler resolves it for a brand-new pick.
  const soLineIds = [...new Set(lineRows.map((row) => toTrimmedString(row.so_line_id)).filter(Boolean))];
  const packingOrderIds = [...new Set(lineRows.map((row) => toTrimmedString(row.packing_order_id)).filter(Boolean))];
  const [
    { data: sos, error: sosError },
    { data: stos, error: stosError },
    { data: transporter, error: transporterError },
    hydratedLines,
    { data: locations, error: locationsError },
    { data: soLineExtras, error: soLineExtrasError },
    { data: packingOrders, error: packingOrdersError },
  ] = await Promise.all([
    soIds.length ? serviceRoleClient.schema("erp_procurement").from("sales_order").select("id, so_number, so_date, customer_id, bill_to_name, ship_to_name").in("id", soIds) : Promise.resolve({ data: [] as JsonRecord[], error: null }),
    stoIds.length ? serviceRoleClient.schema("erp_procurement").from("stock_transfer_order").select("id, sto_number, sto_date, receiving_company_id").in("id", stoIds) : Promise.resolve({ data: [] as JsonRecord[], error: null }),
    dc.transporter_id
      ? serviceRoleClient.schema("erp_master").from("transporter_master").select("id, transporter_code, transporter_name").eq("id", dc.transporter_id as string).maybeSingle()
      : Promise.resolve({ data: null as JsonRecord | null, error: null }),
    attachMaterialDisplay(lineRows),
    locationIds.length ? serviceRoleClient.schema("erp_inventory").from("storage_location_master").select("id, code, name").in("id", locationIds) : Promise.resolve({ data: [] as JsonRecord[], error: null }),
    soLineIds.length ? serviceRoleClient.schema("erp_procurement").from("sales_order_line").select("id, fg_type, per_pack_qty").in("id", soLineIds) : Promise.resolve({ data: [] as JsonRecord[], error: null }),
    packingOrderIds.length ? serviceRoleClient.schema("erp_production").from("packing_order").select("id, po_number, pack_code_id, process_order_id").in("id", packingOrderIds) : Promise.resolve({ data: [] as JsonRecord[], error: null }),
  ]);
  if (sosError) throw new Error("DO_SO_LOOKUP_FAILED");
  if (stosError) throw new Error("DO_STO_LOOKUP_FAILED");
  if (transporterError) throw new Error("DO_TRANSPORTER_LOOKUP_FAILED");
  if (locationsError) throw new Error("DO_LOCATION_LOOKUP_FAILED");
  if (soLineExtrasError) throw new Error("DO_SO_LINE_LOOKUP_FAILED");
  if (packingOrdersError) throw new Error("DO_PACKING_ORDER_LOOKUP_FAILED");
  const locationMap = new Map(((locations ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
  const soLineExtraMap = new Map(((soLineExtras ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
  const packingOrderMap = new Map(((packingOrders ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
  const packCodeIds = [...new Set(((packingOrders ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.pack_code_id)).filter(Boolean))];
  const { data: packCodeRows, error: packCodeError } = packCodeIds.length
    ? await serviceRoleClient.schema("erp_production").from("pack_code_master").select("id, pack_code").in("id", packCodeIds)
    : { data: [] as JsonRecord[], error: null };
  if (packCodeError) throw new Error("DO_PACK_CODE_LOOKUP_FAILED");
  const packCodeMap = new Map(((packCodeRows ?? []) as JsonRecord[]).map((row) => [String(row.id), toTrimmedString(row.pack_code)]));
  // §136 (2026-09-04) -- same is_urgent resolution listDoAddSoOptionsHandler
  // uses for a brand-new pick, so re-editing an existing line still shows
  // whether it needs the Urgent Yes/No decision.
  const sourceProcessOrderIds = [...new Set(((packingOrders ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.process_order_id)).filter(Boolean))];
  const { data: sourceProcessOrders, error: sourceProcessOrdersError } = sourceProcessOrderIds.length
    ? await serviceRoleClient.schema("erp_production").from("process_order").select("id, priority").in("id", sourceProcessOrderIds)
    : { data: [] as JsonRecord[], error: null };
  if (sourceProcessOrdersError) throw new Error("DO_PROCESS_ORDER_LOOKUP_FAILED");
  const urgentProcessOrderIdSet = new Set(
    ((sourceProcessOrders ?? []) as JsonRecord[]).filter((row) => row.priority === "URGENT").map((row) => String(row.id)),
  );
  const soRows = (sos ?? []) as JsonRecord[];
  const stoRows = (stos ?? []) as JsonRecord[];

  // §133.12-addendum — Bill-To/Ship-To are never snapshotted on the DO
  // itself; this is a display-only preview per source (a customer for SO,
  // the receiving company for STO), not authoritative for anything Invoice
  // computes fresh at PGI time.
  const customerIds = [...new Set(soRows.map((row) => toTrimmedString(row.customer_id)).filter(Boolean))];
  const receivingCompanyIds = [...new Set(stoRows.map((row) => toTrimmedString(row.receiving_company_id)).filter(Boolean))];
  const [{ data: customers, error: customersError }, { data: receivingCompanies, error: receivingCompaniesError }] = await Promise.all([
    customerIds.length ? serviceRoleClient.schema("erp_master").from("customer_master").select("id, customer_code, customer_name").in("id", customerIds) : Promise.resolve({ data: [] as JsonRecord[], error: null }),
    receivingCompanyIds.length ? serviceRoleClient.schema("erp_master").from("companies").select("id, company_name, full_address").in("id", receivingCompanyIds) : Promise.resolve({ data: [] as JsonRecord[], error: null }),
  ]);
  if (customersError) throw new Error("DO_CUSTOMER_LOOKUP_FAILED");
  if (receivingCompaniesError) throw new Error("DO_RECEIVING_COMPANY_LOOKUP_FAILED");
  const { data: amendments, error: amendmentsError } = await serviceRoleClient.schema("erp_procurement")
    .from("delivery_challan_dispatch_amendment")
    .select("id, amendment_reason, old_transporter_id, new_transporter_id, old_vehicle_number, new_vehicle_number, old_lr_number, new_lr_number, old_lr_date, new_lr_date, old_driver_number, new_driver_number, old_driver_contact_number, new_driver_contact_number, old_remarks, new_remarks, old_gross_weight, new_gross_weight, amended_by, amended_at")
    .eq("dc_id", dcId).order("amended_at", { ascending: false });
  if (amendmentsError) throw new Error("DO_DISPATCH_AMENDMENT_FETCH_FAILED");
  const customerMap = new Map(((customers ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
  const receivingCompanyMap = new Map(((receivingCompanies ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
  function soPartyDisplay(row: JsonRecord): string | null {
    const customer = customerMap.get(toTrimmedString(row.customer_id));
    if (customer) return `${customer.customer_code ?? ""} — ${customer.customer_name ?? ""}`.trim();
    return toTrimmedString(row.bill_to_name) || toTrimmedString(row.ship_to_name) || null;
  }
  function stoPartyDisplay(row: JsonRecord): string | null {
    const company = receivingCompanyMap.get(toTrimmedString(row.receiving_company_id));
    return company ? [toTrimmedString(company.company_name), toTrimmedString(company.full_address)].filter(Boolean).join(" — ") || null : null;
  }

  return {
    ...dc,
    transporter_display: (transporter as JsonRecord | null)
      ? toTrimmedString((transporter as JsonRecord).transporter_name) || null
      : (toTrimmedString(dc.transporter_name_freetext) || null),
    sources: [
      ...soRows.map((row) => ({ source_type: "SALES_ORDER", source_id: row.id, document_number: row.so_number, document_date: row.so_date, party_display: soPartyDisplay(row) })),
      ...stoRows.map((row) => ({ source_type: "STO", source_id: row.id, document_number: row.sto_number, document_date: row.sto_date, party_display: stoPartyDisplay(row) })),
    ],
    lines: hydratedLines.map((row) => {
      const location = locationMap.get(toTrimmedString(row.storage_location_id));
      const soLineExtra = soLineExtraMap.get(toTrimmedString(row.so_line_id));
      const packingOrder = packingOrderMap.get(toTrimmedString(row.packing_order_id));
      return {
        ...row,
        storage_location_display: location ? `${location.code ?? ""} — ${location.name ?? ""}`.trim() : null,
        fg_type: soLineExtra?.fg_type ?? null,
        per_pack_qty: soLineExtra?.per_pack_qty ?? null,
        // R-01 real gap fixed (2026-09-06) -- a DO line only ever stores
        // packing_order_id; reopening it for Edit had no po_number to show,
        // and DO01CreatePage.jsx's display fell back to the raw UUID.
        packing_order_number: packingOrder ? (toTrimmedString(packingOrder.po_number) || null) : null,
        packing_code: packingOrder ? (packCodeMap.get(toTrimmedString(packingOrder.pack_code_id)) ?? null) : null,
        is_urgent: packingOrder ? urgentProcessOrderIdSet.has(toTrimmedString(packingOrder.process_order_id)) : false,
      };
    }),
    dispatch_amendments: (amendments ?? []) as JsonRecord[],
  };
}

export async function getDeliveryOrderUnifiedHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const dcId = getIdFromPath(req);
    if (!dcId) return doErrorResponse(req, ctx, "DO_ID_REQUIRED", 400, "Delivery order id is required.");
    const dc = await hydrateDeliveryOrderUnified(dcId);
    try {
      await assertCompanyScope(ctx, toTrimmedString((dc as JsonRecord).selling_company_id));
    } catch {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    return okResponse(dc, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "DO_FETCH_FAILED";
    return doErrorResponse(req, ctx, code, code === "DO_NOT_FOUND" ? 404 : code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

// ── §133.13 -- Invoice/PGI (SO02) IBN-driven multi-invoice generation ──────
//
// Supersedes delivery_order.handlers.ts's createPgiInvoiceHandler for any DO
// created via the §133.12 multi-source engine (that legacy handler reads
// dc.sales_order_id/sto_id/customer_id header fields, which a multi-source
// DO never populates -- it was already structurally broken for these DOs,
// this closes that gap as part of building IBN grouping anyway). The legacy
// handler stays untouched for historical single-source DOs reachable only
// through the old /sales-invoices/pgi route.
//
// IBN → Invoice grouping rule (feasibility §133.13, LOCKED):
//   - STO lines: one invoice per STO, no IBN ever.
//   - SO lines whose SO has ibn_required = false: one invoice per SO.
//   - SO lines whose SO has ibn_required = true: split further -- one
//     invoice per distinct FO (via sales_order_map_allocation.fo_id), plus
//     one invoice for all of that SO's non-FO lines together (they all
//     share one Ship-To per SO, so "per delivery address" collapses to one
//     bucket here).
//   - SO and STO never merge into the same invoice.

// An STO line is stored in the material's BASE unit (KG). The business verifies a dispatch in the pack unit
// (1450 BAG), so every STO DO line also freezes its pack quantity + pack UoM. The pack unit is the material's
// fixed (non-variable) conversion row to its base UoM; when the SKU has more than one, the one matching its
// pack code's outer (dispatch) UoM wins, and an ambiguous SKU simply gets no pack figures (never a guess).
type StoPackUnit = { perPackQty: number; packUomCode: string };
async function resolveStoPackUnit(materialId: string, cache: Map<string, StoPackUnit | null>): Promise<StoPackUnit | null> {
  if (cache.has(materialId)) return cache.get(materialId) ?? null;
  const { data: material } = await serviceRoleClient.schema("erp_master").from("material_master")
    .select("base_uom_code, pack_code").eq("id", materialId).maybeSingle();
  const baseUom = toTrimmedString((material as JsonRecord | null)?.base_uom_code);
  const { data: conversions } = baseUom
    ? await serviceRoleClient.schema("erp_master").from("material_uom_conversion")
        .select("from_uom_code, to_uom_code, conversion_factor, variable_conversion").eq("material_id", materialId)
    : { data: [] as JsonRecord[] };
  const usable = ((conversions ?? []) as JsonRecord[]).filter((row) =>
    toTrimmedString(row.to_uom_code) === baseUom && toTrimmedString(row.from_uom_code) !== baseUom
    && row.variable_conversion !== true && Number(row.conversion_factor) > 0);
  let chosen: JsonRecord | null = usable.length === 1 ? usable[0] : null;
  if (!chosen && usable.length > 1) {
    const packCode = toTrimmedString((material as JsonRecord | null)?.pack_code);
    const { data: pack } = packCode
      ? await serviceRoleClient.schema("erp_production").from("pack_code_master").select("outer_uom_code").eq("pack_code", packCode).maybeSingle()
      : { data: null };
    const outer = toTrimmedString((pack as JsonRecord | null)?.outer_uom_code);
    chosen = usable.find((row) => toTrimmedString(row.from_uom_code) === outer) ?? null;
  }
  const result = chosen ? { perPackQty: Number(chosen.conversion_factor), packUomCode: toTrimmedString(chosen.from_uom_code) } : null;
  cache.set(materialId, result);
  return result;
}

export async function canMaintainSalesInvoice(ctx: ProcurementHandlerContext, companyId: string, actionCode: "VIEW" | "WRITE" | "EDIT" = "WRITE"): Promise<boolean> {
  if (ctx.context.isAdmin) return true;
  if (!companyId) return false;
  let workContextIds: string[];
  if (companyId === ctx.context.companyId) {
    workContextIds = ctx.context.workContextIds && ctx.context.workContextIds.length > 0
      ? ctx.context.workContextIds
      : ctx.context.workContextId ? [ctx.context.workContextId] : [];
  } else {
    const { data: workContextRows, error: workContextError } = await serviceRoleClient
      .schema("erp_acl").from("user_work_contexts")
      .select("work_context:work_context_id!inner(work_context_id, is_active)")
      .eq("auth_user_id", ctx.auth_user_id).eq("company_id", companyId);
    if (workContextError) return false;
    workContextIds = ((workContextRows ?? []) as Array<{ work_context: unknown }>)
      .map((row) => {
        const wc = Array.isArray(row.work_context) ? row.work_context[0] : row.work_context;
        return wc && typeof wc === "object" ? (wc as { work_context_id: string; is_active: boolean }) : null;
      })
      .filter((wc): wc is { work_context_id: string; is_active: boolean } => Boolean(wc && wc.is_active === true))
      .map((wc) => wc.work_context_id);
  }
  if (workContextIds.length === 0) return false;

  const { data: versionRow, error: versionError } = await serviceRoleClient
    .schema("acl").from("acl_versions").select("acl_version_id")
    .eq("company_id", companyId).eq("is_active", true).single();
  if (versionError || !versionRow?.acl_version_id) return false;

  const { data, error } = await readAclSnapshotDecisionAny({
    db: serviceRoleClient,
    aclVersionId: versionRow.acl_version_id as string,
    authUserId: ctx.auth_user_id,
    companyId,
    workContextIds,
    resourceCode: "PROC_INV_LIST",
    actionCode,
  });
  if (error || !data) return false;
  return data.decision === "ALLOW";
}

type ProcInvoiceGroupLine = {
  dc_line_id: string;
  material_id: string;
  material_display: string | null;
  document_name: string | null;
  hsn_code: string | null;
  line_material_type: string | null;
  quantity: number;
  uom_code: string;
  unit_value: number;
  // §133.21 -- original SO-time rate/basis/UOM, display-only. Fall back to
  // unit_value/uom_code above for older DO lines saved before this existed.
  display_rate_basis: string | null;
  display_rate: number | null;
  display_uom_code: string | null;
  // §133.21 follow-up (2026-09-02) -- this line's own Packing PO's pack
  // count, display-only. Null for older DO lines and for non-pack-driven
  // (RM/PM/INT/STO) lines.
  pack_qty: number | null;
  pack_uom_code: string | null;
  gst_rate: number | null;
  gst_amount: number;
  line_total: number;
  batch_number: string | null;
  storage_location_id: string;
  so_line_id: string | null;
  sto_line_id: string | null;
  // §133.18/§133.14 -- resolved at DO-line time when this line drew from a
  // specific Packing PO batch (MTO/HPS/MTEST FG/SFG dispatch). NULL for
  // plain RM/PM/INT lines and for STO -- those never have a batch behind
  // them, which is exactly the signal Dispatch-Reco uses to pick which of
  // its two write shapes applies to a given line.
  packing_order_id: string | null;
  // §136 (2026-09-04) -- YES/NO/null, straight off delivery_challan_line.
  urgent_dispatch_decision: "YES" | "NO" | null;
};

type ProcPartyDetail = { name: string | null; address: string | null; state: string | null; gst_number: string | null };

type ProcInvoiceGroup = {
  group_key: string;
  source_type: "SALES_ORDER" | "STO";
  dispatch_type: string | null;
  allows_backlog_tally_date: boolean;
  // Earliest Tally Invoice Date accepted without Urgent/backlog (Dependent Direct only: Today-2); null = same-day rule.
  tally_date_floor: string | null;
  is_fg_sto: boolean;
  is_dependent_depot: boolean;
  so_id: string | null;
  sto_id: string | null;
  document_number: string | null;
  document_date: string | null;
  source_display_number: string | null;
  customer_po_number: string | null;
  customer_po_date: string | null;
  customer_id: string | null;
  payment_term_id: string | null;
  freight_term: string | null;
  ibn_required: boolean;
  fo_id: string | null;
  fo_number: string | null;
  fo_date: string | null;
  parent_company_display: string | null;
  vdc_dc_display: string | null;
  seller: ProcPartyDetail;
  bill_to: ProcPartyDetail;
  ship_to: ProcPartyDetail;
  lines: ProcInvoiceGroupLine[];
  net_weight: number;
  total_taxable_value: number;
  total_gst_amount: number;
  total_cgst_amount: number;
  total_sgst_amount: number;
  total_igst_amount: number;
  gst_type: "CGST_SGST" | "IGST";
  // Found live 2026-09-03 (business owner) -- SO01's own per-line Round Off
  // (§ sales_order_line.round_off_amount, entered whether the SO has one
  // line or several) never carried through to PGI/Invoice, which has its
  // own separate, always-empty Round Off input. Sum of the underlying SO
  // lines' round_off_amount for THIS group only (a group can be a subset of
  // the SO's lines under IBN grouping) -- the frontend defaults its Round
  // Off field to this, still editable before posting.
  so_round_off_amount: number;
};

// Groups a DO's lines into invoice-groups per the rule above. Used by both
// the read-only preview (Page 3 table) and the actual POST (which re-derives
// this fresh -- never trusts a client-submitted grouping) so the two can
// never drift apart.
export async function computeInvoiceGroups(dcId: string): Promise<{ dc: JsonRecord; groups: ProcInvoiceGroup[] }> {
  const { data: dc, error: dcError } = await serviceRoleClient
    .schema("erp_procurement").from("delivery_challan").select("*").eq("id", dcId).single();
  if (dcError || !dc) throw new Error("DO_NOT_FOUND");

  const { data: dcLines, error: dcLinesError } = await serviceRoleClient
    .schema("erp_procurement").from("delivery_challan_line").select("*").eq("dc_id", dcId).order("line_number", { ascending: true });
  if (dcLinesError) throw new Error("DO_LINE_FETCH_FAILED");
  const lines = (dcLines ?? []) as JsonRecord[];
  if (lines.length === 0) throw new Error("DO_EMPTY");

  const stoLineIds = [...new Set(lines.filter((l) => toTrimmedString(l.sto_line_id)).map((l) => toTrimmedString(l.sto_line_id)))];
  const soLineIds = [...new Set(lines.filter((l) => !toTrimmedString(l.sto_line_id) && toTrimmedString(l.so_line_id)).map((l) => toTrimmedString(l.so_line_id)))];
  const soMapAllocationIds = [...new Set(lines.filter((l) => !toTrimmedString(l.sto_line_id) && toTrimmedString(l.so_map_allocation_id)).map((l) => toTrimmedString(l.so_map_allocation_id)))];

  const [stoLineRows, soLineRows, mapAllocRows] = await Promise.all([
    stoLineIds.length ? fetchInChunks<JsonRecord>(stoLineIds, (chunk) => serviceRoleClient.schema("erp_procurement").from("stock_transfer_order_line").select("id, sto_id, payment_term_id, freight_term").in("id", chunk)) : Promise.resolve([] as JsonRecord[]),
    soLineIds.length ? fetchInChunks<JsonRecord>(soLineIds, (chunk) => serviceRoleClient.schema("erp_procurement").from("sales_order_line").select("id, so_id, hsn_code, round_off_amount").in("id", chunk)) : Promise.resolve([] as JsonRecord[]),
    soMapAllocationIds.length ? fetchInChunks<JsonRecord>(soMapAllocationIds, (chunk) => serviceRoleClient.schema("erp_procurement").from("sales_order_map_allocation").select("id, so_id, fo_id, customer_address_id").in("id", chunk)) : Promise.resolve([] as JsonRecord[]),
  ]);
  const stoLineToSto = new Map(stoLineRows.map((r) => [String(r.id), toTrimmedString(r.sto_id)]));
  const stoLineById = new Map(stoLineRows.map((r) => [String(r.id), r]));
  const soLineToSo = new Map(soLineRows.map((r) => [String(r.id), toTrimmedString(r.so_id)]));
  const soLineById = new Map(soLineRows.map((r) => [String(r.id), r]));
  const foIdsForShipTo = [...new Set(mapAllocRows.map((r) => toTrimmedString(r.fo_id)).filter(Boolean))];
  const { data: foShipToRows, error: foShipToError } = foIdsForShipTo.length
    ? await serviceRoleClient.schema("erp_production").from("plan_feed").select("id, customer_address_id").in("id", foIdsForShipTo)
    : { data: [] as JsonRecord[], error: null };
  if (foShipToError) throw new Error("DO_FO_SHIP_TO_LOOKUP_FAILED");
  const addressIdByFo = new Map(((foShipToRows ?? []) as JsonRecord[]).map((r) => [String(r.id), toTrimmedString(r.customer_address_id)]));
  const mapAllocMap = new Map(mapAllocRows.map((r) => {
    const foId = toTrimmedString(r.fo_id) || null;
    return [String(r.id), {
      soId: toTrimmedString(r.so_id), foId,
      customerAddressId: toTrimmedString(r.customer_address_id) || (foId ? addressIdByFo.get(foId) || null : null),
    }];
  }));
  const shipToAddressIds = [...new Set([...mapAllocMap.values()].map((r) => r.customerAddressId).filter(Boolean))];
  const { data: shipToAddressRows, error: shipToAddressError } = shipToAddressIds.length
    ? await serviceRoleClient.schema("erp_master").from("customer_address").select("id, customer_id, site_name, address_line, town, state, pin_code").in("id", shipToAddressIds)
    : { data: [] as JsonRecord[], error: null };
  if (shipToAddressError) throw new Error("DO_SHIP_TO_ADDRESS_LOOKUP_FAILED");
  const shipToAddressMap = new Map(((shipToAddressRows ?? []) as JsonRecord[]).map((r) => [String(r.id), r]));
  const shipToCustomerIds = [...new Set(((shipToAddressRows ?? []) as JsonRecord[]).map((r) => toTrimmedString(r.customer_id)).filter(Boolean))];
  const { data: shipToCustomerRows, error: shipToCustomerError } = shipToCustomerIds.length
    ? await serviceRoleClient.schema("erp_master").from("customer_master").select("id, customer_name, gst_number").in("id", shipToCustomerIds)
    : { data: [] as JsonRecord[], error: null };
  if (shipToCustomerError) throw new Error("DO_SHIP_TO_CUSTOMER_LOOKUP_FAILED");
  const shipToCustomerMap = new Map(((shipToCustomerRows ?? []) as JsonRecord[]).map((r) => [String(r.id), r]));

  const soIds = new Set<string>();
  const stoIds = new Set<string>();
  const foIds = new Set<string>();
  for (const line of lines) {
    const stoLineId = toTrimmedString(line.sto_line_id);
    if (stoLineId) {
      const stoId = stoLineToSto.get(stoLineId);
      if (stoId) stoIds.add(stoId);
      continue;
    }
    const soLineId = toTrimmedString(line.so_line_id);
    const soMapAllocationId = toTrimmedString(line.so_map_allocation_id);
    if (soLineId) {
      const soId = soLineToSo.get(soLineId);
      if (soId) soIds.add(soId);
    }
    if (soMapAllocationId) {
      const alloc = mapAllocMap.get(soMapAllocationId);
      if (alloc) {
        soIds.add(alloc.soId);
        if (alloc.foId) foIds.add(alloc.foId);
      }
    }
  }

  const [soRows, stoRows, foRows] = await Promise.all([
    soIds.size ? fetchInChunks<JsonRecord>([...soIds], (chunk) => serviceRoleClient.schema("erp_procurement").from("sales_order").select("id, so_number, so_date, dispatch_type, customer_po_number, customer_po_date, customer_id, bill_to_name, bill_to_address, bill_to_state, bill_to_gst_number, ship_to_name, ship_to_address, ship_to_state, ship_to_gst_number, bill_to_parent_company_id, bill_to_vdc_id, bill_to_depot_code_id, freight_term, payment_term_id, ibn_required").in("id", chunk)) : Promise.resolve([] as JsonRecord[]),
    stoIds.size ? fetchInChunks<JsonRecord>([...stoIds], (chunk) => serviceRoleClient.schema("erp_procurement").from("stock_transfer_order").select("id, sto_number, sto_date, sto_type, receiving_company_id").in("id", chunk)) : Promise.resolve([] as JsonRecord[]),
    foIds.size ? fetchInChunks<JsonRecord>([...foIds], (chunk) => serviceRoleClient.schema("erp_production").from("plan_feed").select("id, fo_number, order_date").in("id", chunk)) : Promise.resolve([] as JsonRecord[]),
  ]);
  const soMap = new Map(soRows.map((r) => [String(r.id), r]));
  const stoMap = new Map(stoRows.map((r) => [String(r.id), r]));
  const foMap = new Map(foRows.map((r) => [String(r.id), r]));
  const parentIds = [...new Set(soRows.map((r) => toTrimmedString(r.bill_to_parent_company_id)).filter(Boolean))];
  const depotIds = [...new Set(soRows.flatMap((r) => [toTrimmedString(r.bill_to_vdc_id), toTrimmedString(r.bill_to_depot_code_id)]).filter(Boolean))];
  const [{ data: parents }, { data: depots }] = await Promise.all([
    parentIds.length ? serviceRoleClient.schema("erp_master").from("fg_parent_company").select("id, company_name").in("id", parentIds) : Promise.resolve({ data: [] as JsonRecord[] }),
    depotIds.length ? serviceRoleClient.schema("erp_master").from("fg_depot_code").select("id, code, description").in("id", depotIds) : Promise.resolve({ data: [] as JsonRecord[] }),
  ]);
  const parentMap = new Map(((parents ?? []) as JsonRecord[]).map((r) => [String(r.id), r]));
  const depotMap = new Map(((depots ?? []) as JsonRecord[]).map((r) => [String(r.id), r]));

  const receivingCompanyIds = [...new Set(stoRows.map((r) => toTrimmedString(r.receiving_company_id)).filter(Boolean))];
  const { data: receivingCompanies, error: receivingCompaniesError } = receivingCompanyIds.length
    ? await serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name, state_name, full_address, gst_number").in("id", receivingCompanyIds)
    : { data: [] as JsonRecord[], error: null };
  if (receivingCompaniesError) throw new Error("DO_RECEIVING_COMPANY_LOOKUP_FAILED");
  const receivingCompanyMap = new Map(((receivingCompanies ?? []) as JsonRecord[]).map((r) => [String(r.id), r]));

  const companyId = toTrimmedString(dc.selling_company_id);
  const { data: sellingCompany, error: sellingCompanyError } = await serviceRoleClient
    .schema("erp_master").from("companies").select("company_code, company_name, full_address, state_name, gst_number").eq("id", companyId).maybeSingle();
  if (sellingCompanyError) throw new Error("PGI_INVOICE_TAX_CONTEXT_FAILED");
  const companyStateName = toTrimmedString(sellingCompany?.state_name) || null;
  if (!companyStateName) throw new Error("PGI_INVOICE_SELLING_COMPANY_STATE_MISSING");
  const seller: ProcPartyDetail = {
    name: toTrimmedString(sellingCompany?.company_name) || null,
    address: toTrimmedString(sellingCompany?.full_address) || null,
    state: companyStateName,
    gst_number: toTrimmedString(sellingCompany?.gst_number) || null,
  };

  const hydratedLines = await attachMaterialDisplay(lines);
  const hydratedByLineId = new Map(hydratedLines.map((r) => [String(r.id), r]));

  // Bucket every line into its invoice-group key (see rule comment above).
  type BucketMeta = { source_type: "SALES_ORDER" | "STO"; so_id: string; sto_id: string; fo_id: string | null };
  const buckets = new Map<string, { meta: BucketMeta; lines: JsonRecord[] }>();
  for (const line of lines) {
    const stoLineId = toTrimmedString(line.sto_line_id);
    let key: string;
    let meta: BucketMeta;
    if (stoLineId) {
      const stoId = stoLineToSto.get(stoLineId) || "";
      key = `STO:${stoId}`;
      meta = { source_type: "STO", so_id: "", sto_id: stoId, fo_id: null };
    } else {
      const soLineId = toTrimmedString(line.so_line_id);
      const soMapAllocationId = toTrimmedString(line.so_map_allocation_id);
      const soId = soLineId ? (soLineToSo.get(soLineId) || "") : (soMapAllocationId ? (mapAllocMap.get(soMapAllocationId)?.soId || "") : "");
      const rawFoId = soMapAllocationId ? (mapAllocMap.get(soMapAllocationId)?.foId ?? null) : null;
      const ibnRequired = Boolean(soMap.get(soId)?.ibn_required);
      const foId = ibnRequired ? rawFoId : null;
      // FO is the IBN bucket.  Without an FO, §133.13 requires one IBN
      // and one invoice per frozen DO Ship-To location, never one per SO.
      const shipToKey = [line.ship_to_customer_id, line.ship_to_name, line.ship_to_address, line.ship_to_state].map(toTrimmedString).filter(Boolean).join(":");
      key = ibnRequired ? (foId ? `SO:${soId}:FO:${foId}` : `SO:${soId}:SHIP_TO:${shipToKey || String(line.id)}`) : `SO:${soId}`;
      meta = { source_type: "SALES_ORDER", so_id: soId, sto_id: "", fo_id: foId };
    }
    if (!buckets.has(key)) buckets.set(key, { meta, lines: [] });
    buckets.get(key)!.lines.push(line);
  }

  const groups: ProcInvoiceGroup[] = [];
  for (const [groupKey, bucket] of buckets) {
    const { meta } = bucket;
    const groupLines: ProcInvoiceGroupLine[] = bucket.lines.map((line) => {
      const hydrated = hydratedByLineId.get(String(line.id)) ?? line;
      return {
        dc_line_id: String(line.id),
        material_id: toTrimmedString(line.material_id),
        material_display: (hydrated.material_display as string | null) ?? null,
        document_name: (hydrated.document_name as string | null) ?? null,
        // SO01's saved line value is the sales document's HSN snapshot;
        // Material Master is only the fallback for older/non-SO lines.
        hsn_code: toTrimmedString(soLineById.get(toTrimmedString(line.so_line_id))?.hsn_code) || toTrimmedString(hydrated.hsn_code) || null,
        line_material_type: (hydrated.line_material_type as string | null) ?? null,
        quantity: Number(line.quantity ?? 0),
        uom_code: toTrimmedString(line.uom_code),
        unit_value: Number(line.unit_value ?? 0),
        display_rate_basis: toTrimmedString(line.display_rate_basis) || null,
        display_rate: line.display_rate != null ? Number(line.display_rate) : null,
        display_uom_code: toTrimmedString(line.display_uom_code) || null,
        pack_qty: line.pack_qty != null ? Number(line.pack_qty) : null,
        pack_uom_code: toTrimmedString(line.pack_uom_code) || null,
        // STO DO lines can carry old GST columns for compatibility, but they
        // are never an SO02 tax decision.  Returning null/zero here prevents
        // a legacy 0% snapshot from being mistaken for an exemption.
        gst_rate: toTrimmedString(line.sto_line_id) ? null : (line.gst_rate != null ? Number(line.gst_rate) : null),
        gst_amount: toTrimmedString(line.sto_line_id) ? 0 : Number(line.gst_amount ?? 0),
        line_total: toTrimmedString(line.sto_line_id)
          ? Number((Number(line.quantity ?? 0) * Number(line.unit_value ?? 0)).toFixed(4))
          : Number(line.line_total ?? 0),
        batch_number: toTrimmedString(line.batch_number) || null,
        storage_location_id: toTrimmedString(line.storage_location_id),
        so_line_id: toTrimmedString(line.so_line_id) || null,
        sto_line_id: toTrimmedString(line.sto_line_id) || null,
        packing_order_id: toTrimmedString(line.packing_order_id) || null,
        // §136 (2026-09-04) -- lets the Page 3 preview show whether the group
        // needs (and has) the Urgent bypass before the user even tries to post.
        urgent_dispatch_decision: (line.urgent_dispatch_decision as "YES" | "NO" | null) ?? null,
      };
    });

    let documentNumber: string | null = null;
    let documentDate: string | null = null;
    let sourceDisplayNumber: string | null = null;
    let customerPoNumber: string | null = null;
    let customerPoDate: string | null = null;
    let customerId: string | null = null;
    let paymentTermId: string | null = null;
    let freightTerm: string | null = null;
    let ibnRequired = false;
    let foNumber: string | null = null;
    let foDate: string | null = null;
    let parentCompanyDisplay: string | null = null;
    let vdcDcDisplay: string | null = null;
    let billTo: ProcPartyDetail = { name: null, address: null, state: null, gst_number: null };
    let shipTo: ProcPartyDetail = { name: null, address: null, state: null, gst_number: null };

    if (meta.source_type === "STO") {
      const stoRow = meta.sto_id ? stoMap.get(meta.sto_id) : null;
      documentNumber = (stoRow?.sto_number as string) ?? null;
      documentDate = (stoRow?.sto_date as string) ?? null;
      // An STO is the receiving company's order document.  There is no
      // customer PO on an STO, so print the STO number in the invoice's
      // Buyer’s Order No. field.
      customerPoNumber = documentNumber;
      sourceDisplayNumber = documentNumber;
      const stoCommercialLines = bucket.lines
        .map((line) => stoLineById.get(toTrimmedString(line.sto_line_id)))
        .filter((line): line is JsonRecord => Boolean(line));
      const freightTerms = [...new Set(stoCommercialLines.map((line) => toUpperTrimmedString(line.freight_term)).filter(Boolean))];
      if (freightTerms.length !== 1) {
        throw new Error(freightTerms.length === 0 ? "STO_FREIGHT_TERM_MISSING" : "STO_FREIGHT_TERM_CONFLICT");
      }
      freightTerm = freightTerms[0];
      const paymentTerms = [...new Set(stoCommercialLines.map((line) => toTrimmedString(line.payment_term_id)).filter(Boolean))];
      if (paymentTerms.length > 1) throw new Error("STO_PAYMENT_TERM_CONFLICT");
      paymentTermId = paymentTerms[0] || null;
      const company = stoRow ? receivingCompanyMap.get(toTrimmedString(stoRow.receiving_company_id)) : null;
      if (company) {
        const companyDetail: ProcPartyDetail = {
          name: toTrimmedString(company.company_name) || null,
          address: toTrimmedString(company.full_address) || null,
          state: toTrimmedString(company.state_name) || null,
          gst_number: toTrimmedString(company.gst_number) || null,
        };
        billTo = companyDetail;
        shipTo = companyDetail;
      }
    } else {
      const soRow = meta.so_id ? soMap.get(meta.so_id) : null;
      const parent = soRow ? parentMap.get(toTrimmedString(soRow.bill_to_parent_company_id)) : null;
      const depot = soRow ? (depotMap.get(toTrimmedString(soRow.bill_to_vdc_id)) ?? depotMap.get(toTrimmedString(soRow.bill_to_depot_code_id))) : null;
      parentCompanyDisplay = toTrimmedString(parent?.company_name) || null;
      vdcDcDisplay = depot ? [toTrimmedString(depot.code), toTrimmedString(depot.description)].filter(Boolean).join(" - ") : null;
      documentNumber = (soRow?.so_number as string) ?? null;
      documentDate = (soRow?.so_date as string) ?? null;
      customerPoNumber = soRow ? (toTrimmedString(soRow.customer_po_number) || null) : null;
      customerPoDate = soRow ? (toTrimmedString(soRow.customer_po_date) || null) : null;
      sourceDisplayNumber = customerPoNumber || documentNumber;
      customerId = soRow ? (toTrimmedString(soRow.customer_id) || null) : null;
      paymentTermId = soRow ? (toTrimmedString(soRow.payment_term_id) || null) : null;
      freightTerm = soRow ? (toUpperTrimmedString(soRow.freight_term) || null) : null;
      ibnRequired = Boolean(soRow?.ibn_required);
      if (meta.fo_id) {
        const foRow = foMap.get(meta.fo_id);
        foNumber = (foRow?.fo_number as string) ?? null;
        foDate = (foRow?.order_date as string) ?? null;
      }
      billTo = {
        name: soRow ? (toTrimmedString(soRow.bill_to_name) || null) : null,
        address: soRow ? (toTrimmedString(soRow.bill_to_address) || null) : null,
        state: soRow ? (toTrimmedString(soRow.bill_to_state) || null) : null,
        gst_number: soRow ? (toTrimmedString(soRow.bill_to_gst_number) || null) : null,
      };
      shipTo = {
        name: soRow ? (toTrimmedString(soRow.ship_to_name) || null) : null,
        address: soRow ? (toTrimmedString(soRow.ship_to_address) || null) : null,
        state: soRow ? (toTrimmedString(soRow.ship_to_state) || null) : null,
        gst_number: soRow ? (toTrimmedString(soRow.ship_to_gst_number) || null) : null,
      };
      const allocationId = toTrimmedString(bucket.lines[0]?.so_map_allocation_id);
      const mappedAddressId = allocationId ? mapAllocMap.get(allocationId)?.customerAddressId : null;
      const mappedAddress = mappedAddressId ? shipToAddressMap.get(mappedAddressId) : null;
      if (mappedAddress) {
        const mappedCustomer = shipToCustomerMap.get(toTrimmedString(mappedAddress.customer_id));
        const addressText = [mappedAddress.address_line, mappedAddress.town, mappedAddress.pin_code]
          .map(toTrimmedString).filter(Boolean).join(", ") || null;
        shipTo = {
          name: toTrimmedString(mappedCustomer?.customer_name) || toTrimmedString(mappedAddress.site_name) || null,
          address: addressText,
          state: toTrimmedString(mappedAddress.state) || null,
          gst_number: toTrimmedString(mappedCustomer?.gst_number) || null,
        };
      }
      // The DO is the legal dispatch snapshot. Prefer its frozen consignee
      // over any subsequently edited Plan Feed/MM04 address.
      const dcShipTo = (bucket.lines[0] ?? {}) as JsonRecord;
      if (toTrimmedString(dcShipTo.ship_to_state)) {
        shipTo = {
          name: toTrimmedString(dcShipTo.ship_to_name) || null,
          address: toTrimmedString(dcShipTo.ship_to_address) || null,
          state: toTrimmedString(dcShipTo.ship_to_state) || null,
          gst_number: toTrimmedString(dcShipTo.ship_to_gst_number) || null,
        };
      }
    }

    const counterpartyStateName = shipTo.state;
    if (!counterpartyStateName) {
      throw new Error(meta.source_type === "STO" ? "PGI_INVOICE_RECEIVING_COMPANY_STATE_MISSING" : "DO_SHIP_TO_STATE_MISSING");
    }
    const gstType = deriveSalesInvoiceGstType(companyStateName, counterpartyStateName);

    const netWeight = Number(groupLines.reduce((sum, l) => sum + l.quantity, 0).toFixed(4));
    const totalTaxableValue = Number(groupLines.reduce((sum, l) => sum + l.quantity * l.unit_value, 0).toFixed(4));
    const totalGstAmount = Number(groupLines.reduce((sum, l) => sum + l.gst_amount, 0).toFixed(4));
    const totalCgstAmount = gstType === "CGST_SGST" ? Number((totalGstAmount / 2).toFixed(4)) : 0;
    const totalSgstAmount = gstType === "CGST_SGST" ? Number((totalGstAmount / 2).toFixed(4)) : 0;
    const totalIgstAmount = gstType === "IGST" ? totalGstAmount : 0;
    // round_off_amount lives on the SO LINE, not per dispatch -- dedupe by
    // so_line_id first (a line split across multiple DC lines, e.g. two
    // Packing POs off one FO, must only count its own round off once).
    const soRoundOffAmount = Number([...new Set(groupLines.map((l) => l.so_line_id).filter(Boolean))]
      .reduce((sum, id) => sum + Number(soLineById.get(id as string)?.round_off_amount ?? 0), 0)
      .toFixed(4));
    const dispatchType = meta.source_type === "SALES_ORDER"
      ? (toUpperTrimmedString(soMap.get(meta.so_id)?.dispatch_type) || null)
      : null;
    // Use the same identity as FG STO CSN numbering: INTER_PLANT and every
    // dispatched material is FG. A normal RM/PM/INT STO remains unchanged.
    const stoRow = meta.source_type === "STO" && meta.sto_id ? stoMap.get(meta.sto_id) : null;
    const isFgSto = Boolean(stoRow)
      && toUpperTrimmedString(stoRow?.sto_type) === "INTER_PLANT"
      && bucket.lines.length > 0
      && bucket.lines.every((line) => toUpperTrimmedString(hydratedByLineId.get(String(line.id))?.line_material_type) === "FG");
    const allowsBacklogTallyDate = canUseDependentDepotBacklogTallyDate(dispatchType, todayIsoDate())
      || canUseFgStoBacklogTallyDate(isFgSto, todayIsoDate());

    groups.push({
      group_key: groupKey,
      source_type: meta.source_type,
      dispatch_type: dispatchType,
      // Client-side validation consumes this server-derived policy flag, so
      // the invoice form cannot drift from the authoritative PGI rule.
      allows_backlog_tally_date: allowsBacklogTallyDate,
      tally_date_floor: dispatchType === "DEPENDENT_DIRECT" ? ddTallyDateFloor(todayIsoDate()) : null,
      is_fg_sto: isFgSto,
      is_dependent_depot: dispatchType === "DEPENDENT_DEPOT",
      so_id: meta.so_id || null,
      sto_id: meta.sto_id || null,
      document_number: documentNumber,
      document_date: documentDate,
      source_display_number: sourceDisplayNumber,
      customer_po_number: customerPoNumber,
      customer_po_date: customerPoDate,
      customer_id: customerId,
      payment_term_id: paymentTermId,
      freight_term: freightTerm,
      ibn_required: ibnRequired,
      fo_id: meta.fo_id,
      fo_number: foNumber,
      fo_date: foDate,
      parent_company_display: parentCompanyDisplay,
      vdc_dc_display: vdcDcDisplay,
      seller,
      bill_to: billTo,
      ship_to: shipTo,
      lines: groupLines,
      net_weight: netWeight,
      total_taxable_value: totalTaxableValue,
      total_gst_amount: totalGstAmount,
      total_cgst_amount: totalCgstAmount,
      total_sgst_amount: totalSgstAmount,
      total_igst_amount: totalIgstAmount,
      gst_type: gstType,
      so_round_off_amount: soRoundOffAmount,
    });
  }

  groups.sort((a, b) => (a.document_number || "").localeCompare(b.document_number || "") || a.group_key.localeCompare(b.group_key));
  return { dc: dc as JsonRecord, groups };
}

// §133.14 Part B -- Dispatch-Reco. Two write shapes (feasibility Section
// C/F, both LOCKED 2026-08-28):
//   1. A line with a resolved packing_order_id (§133.18 -- only ever set
//      for an MTO/HPS/MTEST FG/SFG dispatch drawing from a specific batch)
//      gets the full 2-level ratio chain: packingPoRatio (this Packing PO's
//      own packed qty ÷ the SUM of every FINAL Packing PO's own packed qty
//      drawn from the SAME batch -- §135.6-E, 2026-09-10, ONE shared ratio
//      for Standard/Actual/AP-Approved alike) x invoiceRatio (this
//      dispatch's qty ÷ that Packing PO's own total output -- KG-based for
//      RM/INT, pack-count-based for PM, since PM consumption scales
//      per-pack not per-KG). See computeDispatchRecoRows()'s own inline
//      comment for the full "why" -- supersedes the 2026-09-09 design
//      where each metric divided by its own raw batch total.
//   2. A plain RM/PM/INT line with no packing_order_id, when this group's
//      SO is dispatch_category=RPS -- straight pass-through, ap_approved_qty
//      = dispatch qty, no ratio, no batch. Whether the Bill-To is Asian
//      Paints (§133.18-locked set: Dependent Direct/Depot/No-Inbound or
//      Independent-Party-Asian-billed) no longer gates whether the row gets
//      written at all -- it only sets is_asian_billed (§135.12, corrected
//      2026-09-09: a plain INDEPENDENT_PARTY RM/PM/INT sale is a real sale
//      too, just not one Asian Paints is billed for -- omitting it from
//      dispatch_reco entirely hid real dispatched quantity from every
//      downstream reco consumer, not just AC10).
// STO groups get nothing here (RPS/Shape 2 is an SO-only concept).
const ASIAN_BILLED_DISPATCH_TYPES = new Set(["DEPENDENT_DIRECT", "DEPENDENT_DEPOT", "DEPENDENT_NO_INBOUND", "INDEPENDENT_PARTY_ASIAN_BILLED"]);
const DISPATCH_RECO_MATERIAL_TYPES = new Set(["RM", "PM", "INT"]);

type DispatchRecoLine = {
  so_id: string | null;
  so_number: string | null;
  fo_id: string | null;
  fo_number: string | null;
  dispatch_category: string | null;
  process_order_id: string | null;
  process_order_number: string | null;
  batch_number: string | null;
  packing_order_id: string | null;
  packing_order_number: string | null;
  po_type: string | null;
  dispatch_qty_kg: number;
  material_id: string;
  line_material_type: string;
  standard_qty: number | null;
  actual_qty: number | null;
  ap_approved_qty: number | null;
  is_asian_billed: boolean;
};

// §135.6-O: "largest remainder" rounding -- round every entry to 6 decimals
// normally, then force the single LARGEST raw value to absorb whatever
// residual is left so the group sums EXACTLY to `target`, not just closely.
// Same technique commonly used to split an invoice/tax total across line
// items. Callers must skip this entirely (not call it) when there is no
// real basis to derive from (e.g. a zero total) -- it always forces the
// total to exactly `target`, which is only correct when target genuinely
// belongs to this set of materials.
function roundWithResidual(rawByMaterial: Map<string, number>, target: number): Map<string, number> {
  const rounded = new Map<string, number>();
  for (const [materialId, raw] of rawByMaterial) rounded.set(materialId, Number(raw.toFixed(6)));
  if (rawByMaterial.size === 0) return rounded;
  let largestMaterialId = "";
  let largestValue = -Infinity;
  for (const [materialId, raw] of rawByMaterial) {
    if (raw > largestValue) { largestValue = raw; largestMaterialId = materialId; }
  }
  let sumOfOthers = 0;
  for (const [materialId, value] of rounded) if (materialId !== largestMaterialId) sumOfOthers += value;
  rounded.set(largestMaterialId, Number((target - sumOfOthers).toFixed(6)));
  return rounded;
}

export async function computeDispatchRecoRows(group: ProcInvoiceGroup): Promise<DispatchRecoLine[]> {
  if (group.source_type !== "SALES_ORDER" || !group.so_id) return [];

  const { data: soRow, error: soError } = await serviceRoleClient
    .schema("erp_procurement").from("sales_order").select("dispatch_type, dispatch_category").eq("id", group.so_id).maybeSingle();
  if (soError) throw new Error("DISPATCH_RECO_SO_LOOKUP_FAILED");
  const dispatchType = toUpperTrimmedString(soRow?.dispatch_type);
  const dispatchCategory = toTrimmedString(soRow?.dispatch_category) || null;
  const isAsianBilled = ASIAN_BILLED_DISPATCH_TYPES.has(dispatchType);

  const rows: DispatchRecoLine[] = [];
  const batchLines = group.lines.filter((l) => l.packing_order_id);
  const plainLines = group.lines.filter((l) => !l.packing_order_id);

  // Shape 2 -- simple RPS passthrough, any Bill-To (§135.12).
  if (dispatchCategory === "RPS") {
    for (const line of plainLines) {
      if (!line.line_material_type || !DISPATCH_RECO_MATERIAL_TYPES.has(line.line_material_type)) continue;
      rows.push({
        so_id: group.so_id, so_number: group.document_number, fo_id: group.fo_id, fo_number: group.fo_number,
        dispatch_category: dispatchCategory,
        process_order_id: null, process_order_number: null, batch_number: null,
        packing_order_id: null, packing_order_number: null, po_type: null,
        dispatch_qty_kg: line.quantity, material_id: line.material_id, line_material_type: line.line_material_type,
        standard_qty: null, actual_qty: null, ap_approved_qty: line.quantity,
        is_asian_billed: isAsianBilled,
      });
    }
  }

  // Shape 1 -- full ratio chain, per batch-linked line.
  const pkoIds = [...new Set(batchLines.map((l) => l.packing_order_id as string))];
  if (pkoIds.length > 0) {
    const { data: pkoRows, error: pkoError } = await serviceRoleClient
      .schema("erp_production").from("packing_order")
      .select("id, po_number, po_type, batch_number, process_order_id, actual_qty_kg, num_packs, fill_qty_per_pack")
      .in("id", pkoIds);
    if (pkoError) throw new Error("DISPATCH_RECO_PACKING_ORDER_LOOKUP_FAILED");
    const pkoMap = new Map(((pkoRows ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));

    const processOrderIds = [...new Set(((pkoRows ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.process_order_id)).filter(Boolean))];
    const [{ data: procRows, error: procError }, { data: procLineRecoRows, error: procLineRecoError }, { data: packLineRecoRows, error: packLineRecoError }] = await Promise.all([
      processOrderIds.length
        ? serviceRoleClient.schema("erp_production").from("process_order").select("id, po_number, actual_qty").in("id", processOrderIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
      processOrderIds.length
        ? serviceRoleClient.schema("erp_production").from("process_order_line_reco")
            .select("process_order_id, material_id, line_material_type, standard_qty, actual_qty, ap_approved_qty")
            .in("process_order_id", processOrderIds).eq("is_voided", false)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
      serviceRoleClient.schema("erp_production").from("packing_order_line_reco")
        .select("packing_order_id, material_id, standard_qty, actual_qty, ap_approved_qty")
        .in("packing_order_id", pkoIds).eq("is_voided", false),
    ]);
    if (procError) throw new Error("DISPATCH_RECO_PROCESS_ORDER_LOOKUP_FAILED");
    if (procLineRecoError) throw new Error("DISPATCH_RECO_PROCESS_LINE_RECO_LOOKUP_FAILED");
    if (packLineRecoError) throw new Error("DISPATCH_RECO_PACK_LINE_RECO_LOOKUP_FAILED");
    const procMap = new Map(((procRows ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));

    // §135.6-L (2026-09-10, business owner, supersedes the same-morning
    // §135.6-E packingPoRatio x invoiceRatioKg design below for RM+INT):
    // each RM/INT material's dispatch-level Standard/Actual/AP-Approved is
    // its OWN SHARE of that metric's process-order-wide total (that
    // material's standard/actual/ap_approved_qty, divided by the SUM of
    // every RM+INT line's SAME metric for that SAME process order),
    // multiplied directly by THIS invoice's own physically dispatched kg
    // (line.quantity) -- never by anything derived from packed or produced
    // quantities.
    //
    // §135.6-E's packed-qty ratio was built to stop material silently
    // vanishing when a batch's real output wasn't 100% packed (verified
    // live: batch BMAM0926/00012, 9% missing) -- but its fix was to
    // ABSORB the unpacked portion's cost into whatever WAS packed and
    // dispatched. Business owner's direct commercial answer overturns that
    // premise: "ami 5kg er taka nebo, 7kg er na" -- material sitting in
    // PACE's own undispatched stock must never be billed to Asian Paints
    // via a dispatch that didn't actually include it. Verified by hand
    // against a real batch (Process PO 9300000232, batch BMAM0826/00010,
    // produced 7kg total, its one Packing PO packed+dispatched only 5kg):
    // summing every RM+INT line's (Item/Total)*Dispatch reproduces exactly
    // 5.000kg, not 7kg -- the un-packed 2kg's own material cost simply
    // never appears in ANY dispatch until (if ever) that residue itself
    // gets packed and dispatched later, in THAT future period -- the same
    // "each event reflects in its own period" principle already locked
    // for AC10's PGI-reversal period set-off. This DOES reintroduce the
    // BMAM0926/00012 "9% missing" shape -- that is now understood as
    // correct (unbilled residue, not vanished data), not a bug.
    // §135.6-M (2026-09-10, found while root-causing a real AC10 discrepancy
    // report): process_order_line_reco is APPEND-ON-CORS by design (see
    // opening comment) -- more than one row can legitimately share the same
    // (process_order_id, material_id) at once (an original Verify line PLUS
    // a later COR6 correction line, both is_voided=false, together
    // representing that material's TRUE batch total). The per-material
    // totals below already SUM across every such row correctly. But the
    // per-row loop further down used to iterate procLineRecoRows RAW
    // (one push per underlying row), so a material with 2 active rows
    // produced 2 SEPARATE dispatch_reco rows instead of one correctly
    // combined row -- harmless in principle (both rows' values still sum to
    // the right total), but a backfill/recompute that doesn't also
    // correctly re-derive EACH row's own share breaks that guarantee (found
    // exactly this: a stale backfill pass had left both rows showing the
    // SAME wrong value). Grouping by material_id first and computing ONE
    // ratio per material removes the ambiguity entirely -- exactly one
    // dispatch_reco row per material per Packing PO line, always.
    const rmIntByProcessOrder = new Map<string, Map<string, { type: string; standard: number; actual: number; ap: number }>>();
    const rmIntTotalsByProcessOrder = new Map<string, { standard: number; actual: number; ap: number }>();
    for (const reco of (procLineRecoRows ?? []) as JsonRecord[]) {
      const type = toTrimmedString(reco.line_material_type);
      if (type !== "RM" && type !== "INT") continue;
      const poKey = toTrimmedString(reco.process_order_id);
      const materialId = toTrimmedString(reco.material_id);
      const byMaterial = rmIntByProcessOrder.get(poKey) ?? new Map();
      const materialTotals = byMaterial.get(materialId) ?? { type, standard: 0, actual: 0, ap: 0 };
      materialTotals.standard += Number(reco.standard_qty ?? 0);
      materialTotals.actual += Number(reco.actual_qty ?? 0);
      materialTotals.ap += Number(reco.ap_approved_qty ?? 0);
      byMaterial.set(materialId, materialTotals);
      rmIntByProcessOrder.set(poKey, byMaterial);

      const totals = rmIntTotalsByProcessOrder.get(poKey) ?? { standard: 0, actual: 0, ap: 0 };
      totals.standard += Number(reco.standard_qty ?? 0);
      totals.actual += Number(reco.actual_qty ?? 0);
      totals.ap += Number(reco.ap_approved_qty ?? 0);
      rmIntTotalsByProcessOrder.set(poKey, totals);
    }

    for (const line of batchLines) {
      const pko = pkoMap.get(line.packing_order_id as string);
      if (!pko) continue;
      const proc = procMap.get(toTrimmedString(pko.process_order_id));
      const fillQtyPerPack = Number(pko.fill_qty_per_pack ?? 0);
      const dispatchedPacks = fillQtyPerPack > 0 ? line.quantity / fillQtyPerPack : 0;
      const numPacks = Number(pko.num_packs ?? 0);
      const invoiceRatioPacks = numPacks > 0 ? dispatchedPacks / numPacks : 0;

      const rmIntTotals = rmIntTotalsByProcessOrder.get(toTrimmedString(pko.process_order_id)) ?? { standard: 0, actual: 0, ap: 0 };
      const rmIntMaterials = rmIntByProcessOrder.get(toTrimmedString(pko.process_order_id)) ?? new Map();

      // §135.6-O (2026-09-10, business owner): rounding each material's own
      // share to 6 decimals independently leaves the GROUP's own total a
      // few millionths of a kg off the real Dispatch Qty (mathematically
      // unavoidable when N numbers are each rounded independently and then
      // summed -- verified live, ~0.000001-0.000002kg on real batches).
      // Business owner: the RM+INT total must equal Dispatch Qty EXACTLY,
      // not just closely. Standard "largest remainder" rounding (the same
      // technique used to split an invoice/tax total across line items so
      // the parts sum exactly to the whole): round every material
      // normally, then force the single LARGEST material's own value to
      // absorb whatever residual is left, so the group's total reconciles
      // exactly while every other material keeps its own honestly rounded
      // share. Applied to Standard/Actual/AP-Approved independently (each
      // metric's own "largest" material can differ under real variance).
      // NOT applied to Dosage % -- that column stays the raw entered
      // process_order_line_reco.dosage_pct figure, a different (planning)
      // concept from these actuals-derived quantities, deliberately left
      // untouched.
      const rawStandard = new Map<string, number>();
      const rawActual = new Map<string, number>();
      const rawAp = new Map<string, number>();
      for (const [materialId, item] of rmIntMaterials) {
        const standardRatio = rmIntTotals.standard > 0 ? item.standard / rmIntTotals.standard : 0;
        const actualRatio = rmIntTotals.actual > 0 ? item.actual / rmIntTotals.actual : 0;
        const apRatio = rmIntTotals.ap > 0 ? item.ap / rmIntTotals.ap : 0;
        rawStandard.set(materialId, standardRatio * line.quantity);
        rawActual.set(materialId, actualRatio * line.quantity);
        rawAp.set(materialId, apRatio * line.quantity);
      }
      const zeroMap = (raw: Map<string, number>) => new Map([...raw.keys()].map((id) => [id, 0]));
      const roundedStandard = rmIntTotals.standard > 0 ? roundWithResidual(rawStandard, line.quantity) : zeroMap(rawStandard);
      const roundedActual = rmIntTotals.actual > 0 ? roundWithResidual(rawActual, line.quantity) : zeroMap(rawActual);
      const roundedAp = rmIntTotals.ap > 0 ? roundWithResidual(rawAp, line.quantity) : zeroMap(rawAp);

      for (const [materialId, item] of rmIntMaterials) {
        rows.push({
          so_id: group.so_id, so_number: group.document_number, fo_id: group.fo_id, fo_number: group.fo_number,
          dispatch_category: dispatchCategory,
          process_order_id: toTrimmedString(pko.process_order_id) || null, process_order_number: (proc?.po_number as string) ?? null, batch_number: toTrimmedString(pko.batch_number) || null,
          packing_order_id: String(pko.id), packing_order_number: toTrimmedString(pko.po_number) || null, po_type: toTrimmedString(pko.po_type) || null,
          dispatch_qty_kg: line.quantity, material_id: materialId, line_material_type: item.type,
          standard_qty: roundedStandard.get(materialId) ?? 0,
          actual_qty: roundedActual.get(materialId) ?? 0,
          ap_approved_qty: roundedAp.get(materialId) ?? 0,
          is_asian_billed: true, // Shape 1 only ever exists for a batch-linked MTO/HPS/MTEST FG dispatch -- always Asian Paints' own FG production.
        });
      }
      for (const reco of ((packLineRecoRows ?? []) as JsonRecord[]).filter((r) => toTrimmedString(r.packing_order_id) === String(pko.id))) {
        rows.push({
          so_id: group.so_id, so_number: group.document_number, fo_id: group.fo_id, fo_number: group.fo_number,
          dispatch_category: dispatchCategory,
          process_order_id: toTrimmedString(pko.process_order_id) || null, process_order_number: (proc?.po_number as string) ?? null, batch_number: toTrimmedString(pko.batch_number) || null,
          packing_order_id: String(pko.id), packing_order_number: toTrimmedString(pko.po_number) || null, po_type: toTrimmedString(pko.po_type) || null,
          dispatch_qty_kg: line.quantity, material_id: toTrimmedString(reco.material_id), line_material_type: "PM",
          standard_qty: Number((Number(reco.standard_qty ?? 0) * invoiceRatioPacks).toFixed(6)),
          actual_qty: Number((Number(reco.actual_qty ?? 0) * invoiceRatioPacks).toFixed(6)),
          ap_approved_qty: Number((Number(reco.ap_approved_qty ?? 0) * invoiceRatioPacks).toFixed(6)),
          is_asian_billed: true,
        });
      }
    }
  }

  return rows;
}

// Page 3 -- read-only, computes every invoice-group this DO would split
// into right now, with full preview data (Bill-To/Ship-To, FO, net weight,
// GST split) for the per-row drawer to render before anything is posted.
export async function previewInvoiceGroupsHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const dcId = getIdFromPath(req);
    if (!dcId) return doErrorResponse(req, ctx, "DO_ID_REQUIRED", 400, "Delivery order id is required.");
    const { dc, groups } = await computeInvoiceGroups(dcId);
    const companyId = toTrimmedString(dc.selling_company_id);
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    if (!(await canMaintainSalesInvoice(ctx, companyId, "VIEW"))) {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Invoice/PGI view access at this company.");
    }
    const dcStatus = toUpperTrimmedString(dc.status);
    if (!new Set(["CREATED", "DISPATCHED"]).has(dcStatus)) {
      return doErrorResponse(req, ctx, "DO_NOT_READY_FOR_PGI", 400, "Only a CREATED or DISPATCHED delivery order can be viewed here.");
    }

    // §133.13 note (2026-09-09 fix): a multi-group DO can have SOME of its
    // groups already POSTED while the DC itself is still CREATED -- either
    // the normal "post one group at a time" flow, or a partial failure
    // (comment on postPgiInvoiceGroupsHandler: DC only flips to DISPATCHED
    // once every group succeeds, but the earlier groups that DID succeed are
    // already real, posted invoices). This lookup must therefore run for ANY
    // dcStatus this handler accepts (CREATED or DISPATCHED) -- gating it to
    // DISPATCHED-only meant a genuinely-posted group's own Tally Invoice
    // Number/Date/IBN never came back while the DC sat at CREATED, so
    // re-opening that group (e.g. found by searching its own Tally Invoice
    // Number) showed those exact fields blank, as if wiped.
    const { data: invoiceRows, error: invoiceError } = await serviceRoleClient.schema("erp_procurement").from("sales_invoice")
      .select("id, invoice_number, invoice_date, status, so_id, sto_id, fo_id, tally_invoice_number, tally_invoice_date, inbound_number, e_way_bill_applicable, e_way_bill_number, freight_to_pay, freight_included, freight_amount, freight_mode, freight_rate, freight_gst_included, freight_gst_treatment, freight_gst_rate, freight_tax_method, freight_amount_basis, freight_taxable_value, freight_cgst_amount, freight_sgst_amount, freight_igst_amount, additional_cost_total, round_off_amount, total_invoice_value, remarks")
      .eq("dc_id", dcId);
    if (invoiceError) return doErrorResponse(req, ctx, "PGI_INVOICE_GROUPS_FETCH_FAILED", 500, "Unable to load posted invoice groups.");
    const invoiceHistory = (invoiceRows ?? []) as JsonRecord[];
    const invoiceIds = invoiceHistory.map((invoice) => toTrimmedString(invoice.id)).filter(Boolean);
    const { data: postedInvoiceLines, error: postedInvoiceLinesError } = invoiceIds.length
      ? await serviceRoleClient.schema("erp_procurement").from("sales_invoice_line")
        .select("invoice_id, dc_line_id, gst_treatment, gst_rate, cgst_rate, sgst_rate, igst_rate, taxable_value, freight_taxable_allocation, cgst_amount, sgst_amount, igst_amount, line_total")
        .in("invoice_id", invoiceIds)
      : { data: [] as JsonRecord[], error: null };
    if (postedInvoiceLinesError) return doErrorResponse(req, ctx, "PGI_INVOICE_GROUPS_FETCH_FAILED", 500, "Unable to load posted invoice line tax values.");
    const invoiceLinesByInvoiceId = new Map<string, JsonRecord[]>();
    for (const line of (postedInvoiceLines ?? []) as JsonRecord[]) {
      const invoiceId = toTrimmedString(line.invoice_id);
      invoiceLinesByInvoiceId.set(invoiceId, [...(invoiceLinesByInvoiceId.get(invoiceId) ?? []), line]);
    }
    const viewGroups = groups.map((group) => {
      const matchingInvoices = invoiceHistory.filter((row) =>
        toTrimmedString(row.so_id) === toTrimmedString(group.so_id)
        && toTrimmedString(row.sto_id) === toTrimmedString(group.sto_id)
        && toTrimmedString(row.fo_id) === toTrimmedString(group.fo_id));
      const postedInvoice = matchingInvoices.find((row) => toUpperTrimmedString(row.status) === "POSTED") ?? null;
      const cancelledInvoice = matchingInvoices.find((row) => toUpperTrimmedString(row.status) === "CANCELLED") ?? null;
      return {
        ...group,
        posted_invoice: postedInvoice ? { ...postedInvoice, lines: invoiceLinesByInvoiceId.get(toTrimmedString(postedInvoice.id)) ?? [] } : null,
        cancelled_invoice: cancelledInvoice,
      };
    });
    return okResponse({
      dc_id: dcId,
      dc_number: dc.dc_number,
      dc_date: dc.dc_date,
      view_only: dcStatus === "DISPATCHED",
      groups: viewGroups,
    }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PGI_INVOICE_GROUPS_PREVIEW_FAILED";
    const status = code === "DO_NOT_FOUND" ? 404
      : code === "COMPANY_SCOPE_VIOLATION" ? 403
      : code.includes("REQUIRED") || code.includes("MISSING") || code.includes("CONFLICT") || code === "DO_EMPTY" || code === "DO_NOT_READY_FOR_PGI" ? 400
      : 500;
    return doErrorResponse(req, ctx, code, status, code);
  }
}

type InvoiceGroupInput = {
  group_key: string;
  tally_invoice_number: string;
  tally_invoice_date: string;
  inbound_number?: string;
  e_way_bill_applicable?: boolean;
  e_way_bill_number?: string;
  freight?: {
    to_pay?: boolean;
    included?: boolean;
    mode?: "AD_HOC" | "RATE";
    amount?: number;
    rate?: number;
    gst_included?: boolean;
    gst_treatment?: "INCLUSIVE" | "EXCLUSIVE";
    gst_rate?: number;
    // STO-only: item-GST authority stays in SO02, and freight has an
    // explicit commercial method instead of borrowing an SO freight rule.
    tax_method?: "ADD_TO_TAXABLE_VALUE" | "TAX_SEPARATELY" | "NO_GST";
  };
  sto_tax_lines?: Array<{
    dc_line_id: string;
    gst_treatment: "INCLUSIVE" | "EXCLUSIVE";
    gst_rate: number;
  }>;
  additional_costs?: Array<{
    category_id: string;
    amount: number;
    gst_included?: boolean;
    gst_treatment?: "INCLUSIVE" | "EXCLUSIVE";
    gst_rate?: number;
  }>;
  round_off_amount?: number;
  remarks?: string;
};

type ResolvedStoInvoiceLine = {
  line_number: number;
  so_line_id: string | null;
  dc_line_id: string;
  material_id: string;
  quantity: number;
  uom_code: string;
  rate: number;
  display_rate_basis: string | null;
  display_rate: number | null;
  display_uom_code: string | null;
  pack_qty: number | null;
  pack_uom_code: string | null;
  gst_treatment: "INCLUSIVE" | "EXCLUSIVE";
  gst_rate: number;
  cgst_rate: number;
  sgst_rate: number;
  igst_rate: number;
  taxable_value: number;
  freight_taxable_allocation: number;
  cgst_amount: number | null;
  sgst_amount: number | null;
  igst_amount: number | null;
  line_total: number;
};

type ResolvedStoCommercials = {
  lines: ResolvedStoInvoiceLine[];
  freight_to_pay: boolean;
  freight_included: boolean;
  freight_amount: number | null;
  freight_mode: "AD_HOC" | null;
  freight_gst_included: boolean;
  freight_gst_treatment: "INCLUSIVE" | "EXCLUSIVE" | null;
  freight_gst_rate: number | null;
  freight_gst_amount: number | null;
  freight_tax_method: "ADD_TO_TAXABLE_VALUE" | "TAX_SEPARATELY" | "NO_GST" | null;
  freight_amount_basis: "AGREED_SEPARATE" | "ACTUAL_TRANSPORTER" | "FIRST_MILE" | "TO_PAY" | "FOR_INCLUDED";
  freight_taxable_value: number;
  freight_cgst_amount: number;
  freight_sgst_amount: number;
  freight_igst_amount: number;
  total_taxable_value: number;
  total_cgst_amount: number;
  total_sgst_amount: number;
  total_igst_amount: number;
  total_gst_amount: number;
  freight_invoice_contribution: number;
};

function parseExplicitGstRate(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Number(parsed.toFixed(4)) : null;
}

function splitGstForGroup(gstType: "CGST_SGST" | "IGST", amount: number): { cgst: number; sgst: number; igst: number } {
  if (gstType === "CGST_SGST") {
    const cgst = Number((amount / 2).toFixed(4));
    return { cgst, sgst: Number((amount - cgst).toFixed(4)), igst: 0 };
  }
  return { cgst: 0, sgst: 0, igst: Number(amount.toFixed(4)) };
}

// The STO commercial calculation intentionally lives in SO02's server path.
// It never reads delivery_challan_line.gst_* because old values (especially
// 0%) are snapshots without a user tax decision.  The same result is sent to
// the atomic posting function, so preview and persisted invoice values share
// one authoritative calculation.
function resolveStoInvoiceCommercials(group: ProcInvoiceGroup, input: InvoiceGroupInput): ResolvedStoCommercials {
  const submittedTaxes = Array.isArray(input.sto_tax_lines) ? input.sto_tax_lines : [];
  const taxByDcLineId = new Map<string, { gst_treatment: "INCLUSIVE" | "EXCLUSIVE"; gst_rate: number }>();
  for (const submitted of submittedTaxes) {
    const dcLineId = toTrimmedString(submitted.dc_line_id);
    const treatment = GST_TREATMENTS.has(String(submitted.gst_treatment)) ? submitted.gst_treatment : null;
    const rate = parseExplicitGstRate(submitted.gst_rate);
    if (!dcLineId || !treatment || rate === null || taxByDcLineId.has(dcLineId)) {
      throw new Error("STO_SO02_ITEM_GST_INVALID");
    }
    taxByDcLineId.set(dcLineId, { gst_treatment: treatment, gst_rate: rate });
  }
  if (taxByDcLineId.size !== group.lines.length || group.lines.some((line) => !taxByDcLineId.has(line.dc_line_id))) {
    throw new Error("STO_SO02_ITEM_GST_REQUIRED");
  }

  const lines: ResolvedStoInvoiceLine[] = group.lines.map((line, index) => {
    const tax = taxByDcLineId.get(line.dc_line_id)!;
    const grossValue = Number((line.quantity * line.unit_value).toFixed(4));
    const taxable = tax.gst_treatment === "INCLUSIVE"
      ? Number((grossValue / (1 + tax.gst_rate / 100)).toFixed(4))
      : grossValue;
    const gstAmount = tax.gst_treatment === "INCLUSIVE"
      ? Number((grossValue - taxable).toFixed(4))
      : Number((taxable * tax.gst_rate / 100).toFixed(4));
    const split = splitGstForGroup(group.gst_type, gstAmount);
    return {
      line_number: index + 1,
      so_line_id: line.so_line_id,
      dc_line_id: line.dc_line_id,
      material_id: line.material_id,
      quantity: line.quantity,
      uom_code: line.uom_code,
      rate: line.unit_value,
      display_rate_basis: line.display_rate_basis,
      display_rate: line.display_rate,
      display_uom_code: line.display_uom_code,
      pack_qty: line.pack_qty,
      pack_uom_code: line.pack_uom_code,
      gst_treatment: tax.gst_treatment,
      gst_rate: tax.gst_rate,
      cgst_rate: group.gst_type === "CGST_SGST" ? Number((tax.gst_rate / 2).toFixed(4)) : 0,
      sgst_rate: group.gst_type === "CGST_SGST" ? Number((tax.gst_rate / 2).toFixed(4)) : 0,
      igst_rate: group.gst_type === "IGST" ? tax.gst_rate : 0,
      taxable_value: taxable,
      freight_taxable_allocation: 0,
      cgst_amount: group.gst_type === "CGST_SGST" ? split.cgst : null,
      sgst_amount: group.gst_type === "CGST_SGST" ? split.sgst : null,
      igst_amount: group.gst_type === "IGST" ? split.igst : null,
      line_total: tax.gst_treatment === "INCLUSIVE" ? grossValue : Number((taxable + gstAmount).toFixed(4)),
    };
  });

  const freightTerm = toUpperTrimmedString(group.freight_term);
  if (!STO_FREIGHT_TERMS.has(freightTerm)) {
    throw new Error("STO_FREIGHT_TERM_INVALID");
  }
  const freight = input.freight ?? {};
  const freightToPayRequested = freight.to_pay === true;
  const freightIncludedRequested = freight.included === true;
  let freightToPay = false;
  let freightIncluded = false;
  let freightAmount: number | null = null;
  let freightTaxMethod: ResolvedStoCommercials["freight_tax_method"] = null;
  let freightAmountBasis: ResolvedStoCommercials["freight_amount_basis"] = "FOR_INCLUDED";
  let freightGstTreatment: "INCLUSIVE" | "EXCLUSIVE" | null = null;
  let freightGstRate: number | null = null;
  let freightGstAmount: number | null = null;
  let freightTaxableValue = 0;
  let freightCgstAmount = 0;
  let freightSgstAmount = 0;
  let freightIgstAmount = 0;
  let freightInvoiceContribution = 0;

  if (freightTerm === "FOR") {
    if (freightToPayRequested || freightIncludedRequested) throw new Error("STO_FOR_FREIGHT_NOT_ALLOWED");
  } else {
    const toPayAllowed = freightTerm === "FREIGHT_SEPARATE" || freightTerm === "FREIGHT_AT_ACTUALS";
    if (freightToPayRequested) {
      if (!toPayAllowed) throw new Error("STO_FREIGHT_TO_PAY_NOT_ALLOWED");
      freightToPay = true;
      freightAmountBasis = "TO_PAY";
    } else {
      if (!freightIncludedRequested) throw new Error("STO_FREIGHT_AMOUNT_REQUIRED");
      freightIncluded = true;
      freightAmount = parsePositiveNumber(freight.amount);
      if (!freightAmount) throw new Error("STO_FREIGHT_AMOUNT_REQUIRED");
      freightAmountBasis = freightTerm === "FREIGHT_SEPARATE"
        ? "AGREED_SEPARATE"
        : freightTerm === "FREIGHT_AT_ACTUALS"
          ? "ACTUAL_TRANSPORTER"
          : freightTerm === "EX_TRANSPORTER_GODOWN"
            ? "FIRST_MILE"
            : "FOR_INCLUDED";
      const submittedMethod = String(freight.tax_method ?? "");
      if (!["ADD_TO_TAXABLE_VALUE", "TAX_SEPARATELY", "NO_GST"].includes(submittedMethod)) {
        throw new Error("STO_FREIGHT_TAX_METHOD_REQUIRED");
      }
      freightTaxMethod = submittedMethod as ResolvedStoCommercials["freight_tax_method"];
      if (freightTaxMethod === "ADD_TO_TAXABLE_VALUE") {
        const materialTaxableTotal = lines.reduce((sum, line) => sum + line.taxable_value, 0);
        if (!(materialTaxableTotal > 0)) throw new Error("STO_FREIGHT_ALLOCATION_INVALID");
        let remainingFreight = freightAmount;
        lines.forEach((line, index) => {
          const allocation = index === lines.length - 1
            ? Number(remainingFreight.toFixed(4))
            : Number((freightAmount! * line.taxable_value / materialTaxableTotal).toFixed(4));
          remainingFreight = Number((remainingFreight - allocation).toFixed(4));
          const freightGst = Number((allocation * line.gst_rate / 100).toFixed(4));
          const split = splitGstForGroup(group.gst_type, freightGst);
          line.taxable_value = Number((line.taxable_value + allocation).toFixed(4));
          line.freight_taxable_allocation = allocation;
          line.cgst_amount = line.cgst_amount === null ? null : Number((line.cgst_amount + split.cgst).toFixed(4));
          line.sgst_amount = line.sgst_amount === null ? null : Number((line.sgst_amount + split.sgst).toFixed(4));
          line.igst_amount = line.igst_amount === null ? null : Number((line.igst_amount + split.igst).toFixed(4));
          line.line_total = Number((line.line_total + allocation + freightGst).toFixed(4));
          freightCgstAmount = Number((freightCgstAmount + split.cgst).toFixed(4));
          freightSgstAmount = Number((freightSgstAmount + split.sgst).toFixed(4));
          freightIgstAmount = Number((freightIgstAmount + split.igst).toFixed(4));
        });
        freightTaxableValue = freightAmount;
        freightGstAmount = Number((freightCgstAmount + freightSgstAmount + freightIgstAmount).toFixed(4));
        freightInvoiceContribution = Number((freightAmount + freightGstAmount).toFixed(4));
      } else if (freightTaxMethod === "TAX_SEPARATELY") {
        freightGstTreatment = GST_TREATMENTS.has(String(freight.gst_treatment)) ? freight.gst_treatment! : null;
        freightGstRate = parseExplicitGstRate(freight.gst_rate);
        if (!freightGstTreatment || freightGstRate === null) throw new Error("STO_FREIGHT_GST_REQUIRED");
        freightTaxableValue = freightGstTreatment === "INCLUSIVE"
          ? Number((freightAmount / (1 + freightGstRate / 100)).toFixed(4))
          : freightAmount;
        freightGstAmount = freightGstTreatment === "INCLUSIVE"
          ? Number((freightAmount - freightTaxableValue).toFixed(4))
          : Number((freightTaxableValue * freightGstRate / 100).toFixed(4));
        const split = splitGstForGroup(group.gst_type, freightGstAmount);
        freightCgstAmount = split.cgst;
        freightSgstAmount = split.sgst;
        freightIgstAmount = split.igst;
        freightInvoiceContribution = freightGstTreatment === "INCLUSIVE"
          ? freightAmount
          : Number((freightAmount + freightGstAmount).toFixed(4));
      } else {
        freightInvoiceContribution = freightAmount;
      }
    }
  }

  const totalTaxableValue = Number((lines.reduce((sum, line) => sum + line.taxable_value, 0) + (freightTaxMethod === "TAX_SEPARATELY" ? freightTaxableValue : 0)).toFixed(4));
  const lineCgst = lines.reduce((sum, line) => sum + Number(line.cgst_amount ?? 0), 0);
  const lineSgst = lines.reduce((sum, line) => sum + Number(line.sgst_amount ?? 0), 0);
  const lineIgst = lines.reduce((sum, line) => sum + Number(line.igst_amount ?? 0), 0);
  const totalCgstAmount = Number((lineCgst + (freightTaxMethod === "TAX_SEPARATELY" ? freightCgstAmount : 0)).toFixed(4));
  const totalSgstAmount = Number((lineSgst + (freightTaxMethod === "TAX_SEPARATELY" ? freightSgstAmount : 0)).toFixed(4));
  const totalIgstAmount = Number((lineIgst + (freightTaxMethod === "TAX_SEPARATELY" ? freightIgstAmount : 0)).toFixed(4));
  const totalGstAmount = Number((totalCgstAmount + totalSgstAmount + totalIgstAmount).toFixed(4));

  return {
    lines,
    freight_to_pay: freightToPay,
    freight_included: freightIncluded,
    freight_amount: freightAmount,
    freight_mode: freightIncluded ? "AD_HOC" : null,
    freight_gst_included: freightTaxMethod === "TAX_SEPARATELY",
    freight_gst_treatment: freightGstTreatment,
    freight_gst_rate: freightGstRate,
    freight_gst_amount: freightGstAmount,
    freight_tax_method: freightTaxMethod,
    freight_amount_basis: freightAmountBasis,
    freight_taxable_value: freightTaxableValue,
    freight_cgst_amount: freightCgstAmount,
    freight_sgst_amount: freightSgstAmount,
    freight_igst_amount: freightIgstAmount,
    total_taxable_value: totalTaxableValue,
    total_cgst_amount: totalCgstAmount,
    total_sgst_amount: totalSgstAmount,
    total_igst_amount: totalIgstAmount,
    total_gst_amount: totalGstAmount,
    freight_invoice_contribution: freightInvoiceContribution,
  };
}

// Cancelling is append-only: each original P601 receives a matching P602,
// while invoice/reconciliation records retain their audit history.  The RPC
// executes every selected group in one transaction, so a multi-select cancel
// never leaves only some groups reversed.
export async function cancelPgiInvoiceGroupsHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const dcId = getIdFromPath(req);
    if (!dcId) return doErrorResponse(req, ctx, "DO_ID_REQUIRED", 400, "Delivery order id is required.");
    const body = await parseBody(req);
    const reason = toTrimmedString(body.reason);
    const invoiceIds = Array.isArray(body.invoice_ids)
      ? [...new Set(body.invoice_ids.map((id) => toTrimmedString(id)).filter(Boolean))]
      : [];
    if (!reason) return doErrorResponse(req, ctx, "PGI_INVOICE_REVERSE_REASON_REQUIRED", 400, "Cancellation reason is required.");
    if (invoiceIds.length === 0) return doErrorResponse(req, ctx, "PGI_INVOICE_GROUPS_REQUIRED", 400, "Select at least one posted invoice group.");

    const { data: dc, error: dcError } = await serviceRoleClient.schema("erp_procurement").from("delivery_challan")
      .select("id, selling_company_id, status").eq("id", dcId).single();
    if (dcError || !dc) return doErrorResponse(req, ctx, "DO_NOT_FOUND", 404, "Delivery order not found.");
    const companyId = toTrimmedString((dc as JsonRecord).selling_company_id);
    try { await assertCompanyScope(ctx, companyId); } catch { return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company."); }
    if (!(await canMaintainSalesInvoice(ctx, companyId, "EDIT"))) return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Invoice/PGI cancellation access at this company.");

    const { data: invoiceRows, error: invoiceError } = await serviceRoleClient.schema("erp_procurement").from("sales_invoice")
      .select("id, invoice_number, invoice_date, company_id, dc_id, status")
      .eq("dc_id", dcId).in("id", invoiceIds);
    if (invoiceError) return doErrorResponse(req, ctx, "PGI_INVOICE_GROUPS_FETCH_FAILED", 500, "Unable to load selected invoices.");
    const invoices = (invoiceRows ?? []) as JsonRecord[];
    if (invoices.length !== invoiceIds.length || invoices.some((invoice) => toUpperTrimmedString(invoice.status) !== "POSTED")) {
      return doErrorResponse(req, ctx, "PGI_INVOICE_REVERSE_BLOCKED", 400, "Only posted invoice groups from this delivery order can be cancelled.");
    }

    const { data: sourceDocs, error: sourceDocError } = await serviceRoleClient.schema("erp_inventory").from("stock_document")
      .select("id, reference_document_id, material_id, source_location_id, quantity, base_uom_code, valuation_rate, reversal_document_id")
      .eq("reference_document_type", "SALES_INVOICE").eq("movement_type_code", "P601").in("reference_document_id", invoiceIds);
    if (sourceDocError) return doErrorResponse(req, ctx, "PGI_INVOICE_LEDGER_LOOKUP_FAILED", 500, "Unable to load original stock postings.");
    const originalDocs = ((sourceDocs ?? []) as JsonRecord[]).filter((row) => !row.reversal_document_id);
    const sourceDocIds = originalDocs.map((row) => String(row.id));
    const { data: ledgerRows, error: ledgerError } = sourceDocIds.length
      ? await serviceRoleClient.schema("erp_inventory").from("stock_ledger").select("stock_document_id, batch_number").in("stock_document_id", sourceDocIds)
      : { data: [] as JsonRecord[], error: null };
    if (ledgerError) return doErrorResponse(req, ctx, "PGI_INVOICE_LEDGER_LOOKUP_FAILED", 500, "Unable to load stock batch details.");
    const batchByDocumentId = new Map(((ledgerRows ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.stock_document_id), row.batch_number ?? null]));

    const payloadGroups = invoices.map((invoice) => {
      const legs = originalDocs.filter((leg) => toTrimmedString(leg.reference_document_id) === toTrimmedString(invoice.id));
      if (legs.length === 0) throw new Error("PGI_INVOICE_NO_POSTINGS_FOUND");
      return {
        invoice_id: invoice.id,
        invoice_number: invoice.invoice_number,
        invoice_date: invoice.invoice_date,
        company_id: invoice.company_id,
        dc_id: invoice.dc_id,
        reason,
        movements: legs.map((leg) => ({
          storage_location_id: leg.source_location_id,
          material_id: leg.material_id,
          quantity: Number(leg.quantity ?? 0),
          base_uom_code: leg.base_uom_code,
          unit_value: Number(leg.valuation_rate ?? 0),
          batch_number: batchByDocumentId.get(toTrimmedString(leg.id)) ?? null,
          reversal_of_id: leg.id,
          line_ref: leg.id,
        })),
      };
    });

    const { error: reversalError } = await serviceRoleClient.schema("erp_inventory")
      .rpc("reverse_sales_invoice_groups_atomic", { p_groups: payloadGroups, p_posted_by: ctx.auth_user_id });
    if (reversalError) return doErrorResponse(req, ctx, "PGI_REVERSAL_POST_FAILED", 500, reversalError.message || "Unable to reverse selected invoice groups.");
    return okResponse({ dc_id: dcId, cancelled_invoice_ids: invoiceIds }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PGI_INVOICE_GROUPS_CANCEL_FAILED";
    const status = code === "DO_NOT_FOUND" ? 404 : code === "COMPANY_SCOPE_VIOLATION" ? 403 : code.includes("REQUIRED") || code.includes("BLOCKED") || code.includes("NO_POSTINGS") ? 400 : 500;
    return doErrorResponse(req, ctx, code, status, code);
  }
}

// A posted DO may receive logistics-only corrections. Freight, quantity,
// stock and invoice values are intentionally absent from this payload.
// §136 (2026-09-03) — extended to also cover Driver Number/Contact, Remarks,
// and Gross Weight: same class of low-risk logistics field (never touches
// stock or invoice value) as Transporter/Vehicle/LR, previously left with no
// correction path at all once a DO reached DISPATCHED.
export async function amendDispatchDetailsHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const dcId = getIdFromPath(req);
    if (!dcId) return doErrorResponse(req, ctx, "DO_ID_REQUIRED", 400, "Delivery order id is required.");
    const body = await parseBody(req);
    const reason = toTrimmedString(body.reason);
    if (!reason) return doErrorResponse(req, ctx, "DISPATCH_AMENDMENT_REASON_REQUIRED", 400, "Amendment reason is required.");
    const { data: dc, error: dcError } = await serviceRoleClient.schema("erp_procurement").from("delivery_challan")
      .select("id, selling_company_id, status, transporter_id, vehicle_number, lr_number, lr_date, driver_number, driver_contact_number, remarks, gross_weight").eq("id", dcId).single();
    if (dcError || !dc) return doErrorResponse(req, ctx, "DO_NOT_FOUND", 404, "Delivery order not found.");
    const current = dc as JsonRecord;
    const companyId = toTrimmedString(current.selling_company_id);
    try { await assertCompanyScope(ctx, companyId); } catch { return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company."); }
    if (!(await canMaintainSalesInvoice(ctx, companyId, "EDIT"))) return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Invoice/PGI amendment access at this company.");
    if (toUpperTrimmedString(current.status) !== "DISPATCHED") return doErrorResponse(req, ctx, "DISPATCH_AMENDMENT_BLOCKED", 400, "Dispatch details can be amended only after PGI.");

    const grossWeight = parseNullableNumber(body.gross_weight);
    if (body.gross_weight !== undefined && body.gross_weight !== "" && body.gross_weight !== null && grossWeight === null) {
      return doErrorResponse(req, ctx, "DISPATCH_AMENDMENT_GROSS_WEIGHT_INVALID", 400, "Gross Weight must be a valid number.");
    }
    const next = {
      transporter_id: toTrimmedString(body.transporter_id) || null,
      vehicle_number: toTrimmedString(body.vehicle_number) || null,
      lr_number: toTrimmedString(body.lr_number) || null,
      lr_date: toTrimmedString(body.lr_date) || null,
      driver_number: toTrimmedString(body.driver_number) || null,
      driver_contact_number: toTrimmedString(body.driver_contact_number) || null,
      remarks: toTrimmedString(body.remarks) || null,
      gross_weight: grossWeight,
    };
    if (next.lr_date && !isManualDocumentDateWithinWindow(next.lr_date)) {
      return doErrorResponse(req, ctx, "DO_MANUAL_DATE_OUTSIDE_ALLOWED_WINDOW", 400, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE);
    }
    const changed = toTrimmedString(current.transporter_id) !== toTrimmedString(next.transporter_id)
      || toTrimmedString(current.vehicle_number) !== toTrimmedString(next.vehicle_number)
      || toTrimmedString(current.lr_number) !== toTrimmedString(next.lr_number)
      || toTrimmedString(current.lr_date) !== toTrimmedString(next.lr_date)
      || toTrimmedString(current.driver_number) !== toTrimmedString(next.driver_number)
      || toTrimmedString(current.driver_contact_number) !== toTrimmedString(next.driver_contact_number)
      || toTrimmedString(current.remarks) !== toTrimmedString(next.remarks)
      || Number(current.gross_weight ?? 0) !== Number(next.gross_weight ?? 0);
    if (!changed) return doErrorResponse(req, ctx, "DISPATCH_AMENDMENT_NO_CHANGE", 400, "Change at least one dispatch detail field.");

    const { error: amendmentError } = await serviceRoleClient.schema("erp_procurement").rpc("amend_delivery_challan_dispatch_details", {
      p_dc_id: dcId,
      p_transporter_id: next.transporter_id,
      p_vehicle_number: next.vehicle_number,
      p_lr_number: next.lr_number,
      p_lr_date: next.lr_date,
      p_driver_number: next.driver_number,
      p_driver_contact_number: next.driver_contact_number,
      p_remarks: next.remarks,
      p_gross_weight: next.gross_weight,
      p_reason: reason,
      p_amended_by: ctx.auth_user_id,
    });
    if (amendmentError) return doErrorResponse(req, ctx, "DISPATCH_AMENDMENT_UPDATE_FAILED", 500, amendmentError.message || "Unable to amend dispatch details.");
    return okResponse(await hydrateDeliveryOrderUnified(dcId), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "DISPATCH_AMENDMENT_FAILED";
    const status = code === "DO_NOT_FOUND" ? 404 : code === "COMPANY_SCOPE_VIOLATION" ? 403 : code.includes("REQUIRED") || code.includes("BLOCKED") || code.includes("NO_CHANGE") ? 400 : 500;
    return doErrorResponse(req, ctx, code, status, code);
  }
}

// "Post Goods & Create Invoice" -- one click, whole DO. Re-derives groups
// server-side (never trusts the client's own grouping), requires exact
// coverage (every computed group must have matching input, no more no
// less), then posts each group as its own post_document/
// complete_pgi_invoice_action call. §8D note: only WITHIN one group's own
// call is atomicity guaranteed by the transaction -- ACROSS groups, if
// group 3 of 5 fails, groups 1-2 are already real, fully valid, fully
// reversible invoices (not phantom half-writes); the DC only flips to
// DISPATCHED once every group succeeds (is_final_group on the last call).
export async function postPgiInvoiceGroupsHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const dcId = getIdFromPath(req);
    if (!dcId) return doErrorResponse(req, ctx, "DO_ID_REQUIRED", 400, "Delivery order id is required.");
    const body = await parseBody(req);
    const submittedGroups = Array.isArray(body.groups) ? (body.groups as InvoiceGroupInput[]) : [];
    if (submittedGroups.length === 0) return doErrorResponse(req, ctx, "PGI_INVOICE_GROUPS_REQUIRED", 400, "At least one invoice group is required.");

    const { dc, groups } = await computeInvoiceGroups(dcId);
    const companyId = toTrimmedString(dc.selling_company_id);
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    if (!(await canMaintainSalesInvoice(ctx, companyId, "WRITE"))) {
      return doErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Invoice/PGI create access at this company.");
    }
    const dcStatus = toUpperTrimmedString(dc.status);
    if (!new Set(["CREATED", "DISPATCHED"]).has(dcStatus)) {
      return doErrorResponse(req, ctx, "DO_NOT_READY_FOR_PGI", 400, "Only a CREATED delivery order or a cancelled group on a DISPATCHED delivery order can be invoiced.");
    }

    const inputByKey = new Map(submittedGroups.map((g) => [toTrimmedString(g.group_key), g]));
    if (inputByKey.size !== submittedGroups.length) return doErrorResponse(req, ctx, "PGI_INVOICE_GROUP_DUPLICATE_KEY", 400, "Duplicate group_key in submission.");
    const selectedGroups = groups.filter((group) => inputByKey.has(group.group_key));
    if (selectedGroups.length !== submittedGroups.length) return doErrorResponse(req, ctx, "PGI_INVOICE_GROUP_MISMATCH", 400, "Submitted invoice groups do not match this delivery order's current lines -- reload and retry.");
    if (dcStatus === "CREATED") {
      if (selectedGroups.length !== groups.length) return doErrorResponse(req, ctx, "PGI_INVOICE_GROUP_MISSING", 400, "Enter invoice details for every group before the first PGI posting.");
    } else {
      const { data: historicalInvoiceRows, error: historicalInvoiceError } = await serviceRoleClient.schema("erp_procurement").from("sales_invoice")
        .select("so_id, sto_id, fo_id, status").eq("dc_id", dcId);
      if (historicalInvoiceError) return doErrorResponse(req, ctx, "PGI_INVOICE_GROUPS_FETCH_FAILED", 500, "Unable to verify cancelled invoice groups.");
      const historicalInvoices = (historicalInvoiceRows ?? []) as JsonRecord[];
      for (const group of selectedGroups) {
        const matches = historicalInvoices.filter((invoice) => toTrimmedString(invoice.so_id) === toTrimmedString(group.so_id)
          && toTrimmedString(invoice.sto_id) === toTrimmedString(group.sto_id)
          && toTrimmedString(invoice.fo_id) === toTrimmedString(group.fo_id));
        if (!matches.some((invoice) => toUpperTrimmedString(invoice.status) === "CANCELLED") || matches.some((invoice) => toUpperTrimmedString(invoice.status) === "POSTED")) {
          return doErrorResponse(req, ctx, "PGI_INVOICE_GROUP_RECREATE_BLOCKED", 400, "Only a cancelled invoice group can be recreated.");
        }
      }
    }

    const categoryIds = [...new Set(submittedGroups.flatMap((g) => (g.additional_costs ?? []).map((a) => toTrimmedString(a.category_id)).filter(Boolean)))];
    if (categoryIds.length) {
      const { data: categoryRows, error: categoryError } = await serviceRoleClient
        .schema("erp_procurement").from("additional_cost_category").select("id").in("id", categoryIds);
      if (categoryError) return doErrorResponse(req, ctx, "ADDITIONAL_COST_CATEGORY_LOOKUP_FAILED", 500, "Unable to verify additional cost categories.");
      const validIds = new Set((categoryRows ?? []).map((r: JsonRecord) => String(r.id)));
      for (const id of categoryIds) {
        if (!validIds.has(id)) return doErrorResponse(req, ctx, "ADDITIONAL_COST_CATEGORY_INVALID", 400, `Unknown additional cost category ${id}.`);
      }
    }

    const results: JsonRecord[] = [];
    const postGroups: JsonRecord[] = [];
    for (let index = 0; index < selectedGroups.length; index++) {
      const group = selectedGroups[index];
      const input = inputByKey.get(group.group_key)!;
      const isFinalGroup = index === selectedGroups.length - 1;
      const alreadyPostedNote = results.length > 0 ? ` (${results.length} invoice(s) from this same action already posted -- reverse them individually if you need to undo, do not retry blindly.)` : "";

      const tallyInvoiceNumber = toTrimmedString(input.tally_invoice_number);
      const tallyInvoiceDate = toTrimmedString(input.tally_invoice_date);
      if (!tallyInvoiceNumber || !tallyInvoiceDate) {
        return doErrorResponse(req, ctx, "PGI_INVOICE_TALLY_FIELDS_REQUIRED", 400, `Tally Invoice Number and Date are required for ${group.document_number}.${alreadyPostedNote}`);
      }
      if (!isManualDocumentDateWithinWindow(tallyInvoiceDate)) {
        return doErrorResponse(req, ctx, "PGI_MANUAL_DATE_OUTSIDE_ALLOWED_WINDOW", 400, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE);
      }
      const inboundNumber = toTrimmedString(input.inbound_number);
      if (group.ibn_required && !inboundNumber) {
        return doErrorResponse(req, ctx, "PGI_INVOICE_IBN_REQUIRED", 400, `Inbound Number (IBN) is required for ${group.document_number}.${alreadyPostedNote}`);
      }
      const eWayBillApplicable = input.e_way_bill_applicable === true;
      const eWayBillNumber = eWayBillApplicable ? (toTrimmedString(input.e_way_bill_number) || null) : null;

      const isStoCommercialGroup = group.source_type === "STO";
      let stoCommercials: ResolvedStoCommercials | null = null;
      let freightToPay = false;
      let freightIncluded = false;
      let freightMode: "AD_HOC" | "RATE" | null = null;
      let freightRate: number | null = null;
      let freightAmount: number | null = null;
      let freightGstIncluded = false;
      let freightGstTreatment: "INCLUSIVE" | "EXCLUSIVE" | null = null;
      let freightGstRate: number | null = null;
      let freightGstAmount: number | null = null;
      let freightInvoiceContribution = 0;
      if (isStoCommercialGroup) {
        try {
          stoCommercials = resolveStoInvoiceCommercials(group, input);
        } catch (commercialError) {
          const code = commercialError instanceof Error ? commercialError.message : "STO_SO02_COMMERCIAL_INVALID";
          return doErrorResponse(req, ctx, code, 400, `${code} (${group.document_number}).${alreadyPostedNote}`);
        }
        freightToPay = stoCommercials.freight_to_pay;
        freightIncluded = stoCommercials.freight_included;
        freightMode = stoCommercials.freight_mode;
        freightAmount = stoCommercials.freight_amount;
        freightGstIncluded = stoCommercials.freight_gst_included;
        freightGstTreatment = stoCommercials.freight_gst_treatment;
        freightGstRate = stoCommercials.freight_gst_rate;
        freightGstAmount = stoCommercials.freight_gst_amount;
        // Freight included in assessable value, or taxed separately, is
        // already represented in STO totals below. Only a non-taxable
        // freight amount remains an extra contribution to the invoice.
        freightInvoiceContribution = stoCommercials.freight_tax_method === "NO_GST"
          ? stoCommercials.freight_invoice_contribution
          : 0;
      } else {
        const freightEligible = Boolean(group.freight_term && EXCLUSIVE_FREIGHT_TERMS.has(group.freight_term));
        const freightInput = input.freight ?? {};
        // To-pay freight belongs to the customer/carrier settlement, never to
        // this sales invoice. Ignore any attempted amount from a crafted payload.
        freightToPay = freightEligible && freightInput.to_pay === true;
        freightIncluded = freightEligible && !freightToPay && freightInput.included === true;
        if (freightIncluded) {
          freightMode = freightInput.mode === "RATE" ? "RATE" : "AD_HOC";
          if (freightMode === "RATE") {
            freightRate = parsePositiveNumber(freightInput.rate);
            if (!freightRate) return doErrorResponse(req, ctx, "PGI_INVOICE_FREIGHT_RATE_REQUIRED", 400, `Freight rate is required for ${group.document_number}.${alreadyPostedNote}`);
            freightAmount = Number((freightRate * group.net_weight).toFixed(4));
          } else {
            freightAmount = parsePositiveNumber(freightInput.amount);
            if (!freightAmount) return doErrorResponse(req, ctx, "PGI_INVOICE_FREIGHT_AMOUNT_REQUIRED", 400, `Freight amount is required for ${group.document_number}.${alreadyPostedNote}`);
          }
          freightGstIncluded = freightInput.gst_included === true;
          if (freightGstIncluded) {
            freightGstTreatment = GST_TREATMENTS.has(String(freightInput.gst_treatment)) ? (freightInput.gst_treatment as "INCLUSIVE" | "EXCLUSIVE") : "EXCLUSIVE";
            freightGstRate = parsePositiveNumber(freightInput.gst_rate) ?? 0;
            freightGstAmount = freightGstTreatment === "INCLUSIVE"
              ? Number((freightAmount - freightAmount / (1 + freightGstRate / 100)).toFixed(4))
              : Number((freightAmount * (freightGstRate / 100)).toFixed(4));
          }
        }
        freightInvoiceContribution = freightIncluded
          ? Number(((freightAmount ?? 0) + (freightGstIncluded && freightGstTreatment === "EXCLUSIVE" ? (freightGstAmount ?? 0) : 0)).toFixed(4))
          : 0;
      }

      const additionalCostInputs = Array.isArray(input.additional_costs) ? input.additional_costs : [];
      const additionalCostLines = additionalCostInputs.map((ac) => {
        const amount = parsePositiveNumber(ac.amount) ?? 0;
        const gstIncluded = ac.gst_included === true;
        const gstTreatment = gstIncluded && GST_TREATMENTS.has(String(ac.gst_treatment)) ? (ac.gst_treatment as "INCLUSIVE" | "EXCLUSIVE") : null;
        const gstRate = gstIncluded ? (parsePositiveNumber(ac.gst_rate) ?? 0) : null;
        const gstAmount = gstIncluded
          ? (gstTreatment === "INCLUSIVE" ? Number((amount - amount / (1 + (gstRate ?? 0) / 100)).toFixed(4)) : Number((amount * ((gstRate ?? 0) / 100)).toFixed(4)))
          : null;
        const lineTotal = gstIncluded && gstTreatment === "EXCLUSIVE" ? Number((amount + (gstAmount ?? 0)).toFixed(4)) : amount;
        return { category_id: toTrimmedString(ac.category_id), amount, gst_included: gstIncluded, gst_treatment: gstTreatment, gst_rate: gstRate, gst_amount: gstAmount, line_total: lineTotal };
      });
      for (const ac of additionalCostLines) {
        if (!ac.category_id || !(ac.amount > 0)) {
          return doErrorResponse(req, ctx, "PGI_INVOICE_ADDITIONAL_COST_INVALID", 400, `Every additional cost line needs a category and a positive amount (${group.document_number}).${alreadyPostedNote}`);
        }
      }
      const additionalCostTotal = Number(additionalCostLines.reduce((sum, ac) => sum + ac.line_total, 0).toFixed(4));

      const resolvedTaxableValue = stoCommercials?.total_taxable_value ?? group.total_taxable_value;
      const resolvedCgstAmount = stoCommercials?.total_cgst_amount ?? group.total_cgst_amount;
      const resolvedSgstAmount = stoCommercials?.total_sgst_amount ?? group.total_sgst_amount;
      const resolvedIgstAmount = stoCommercials?.total_igst_amount ?? group.total_igst_amount;
      const resolvedGstAmount = stoCommercials?.total_gst_amount ?? group.total_gst_amount;
      const preRoundValue = resolvedTaxableValue + resolvedGstAmount + freightInvoiceContribution + additionalCostTotal;
      const roundOffAmount = Number((parseNullableNumber(input.round_off_amount) ?? 0).toFixed(4));
      const totalInvoiceValue = Number((preRoundValue + roundOffAmount).toFixed(2));

      // §133.16 Part B -- Go-live Catch-up Backfill (TEMPORARY, time-boxed,
      // isolated entirely in dispatchBackfillPosting.ts -- delete that file
      // + this block once Phase 3 is the business owner's confirmed
      // permanent state). Phase 1 (now through 7 Sept 2026): auto-resolve
      // posting_date per Dispatch Category for August historical invoices
      // only; September-or-later invoices retain their Tally Invoice Date.
      // Phase 2 (8-15 Sept): today's real date, no enforcement yet. Phase 3
      // (after 15 Sept): hard-block unless Tally Invoice Date equals today.
      // MTEST resolves to the SO's own `so_date` (group.document_date for a
      // SALES_ORDER group) -- corrected 2026-08-28, was a random day in
      // 28-31 August unconditionally, which mis-dated a genuine same-day
      // MTEST dispatch entered for real.
      const today = todayIsoDate();
      const backfillPhase = resolveBackfillPhase(today);
      let resolvedPostingDate = today;

      // §136 (2026-09-04) -- permanent Urgent Dispatch exception, independent
      // of the backfill phase above (that mechanism is a separate, one-time
      // go-live catch-up device -- see dispatchBackfillPosting.ts's own
      // note). Any line in this group whose DO line was marked
      // urgent_dispatch_decision=YES means the whole group posts at the
      // Tally Invoice Date, bypassing the same-day match rule entirely.
      const groupDcLineIds = [...new Set(group.lines.map((l) => l.dc_line_id).filter(Boolean))];
      const urgentDecisionRows = groupDcLineIds.length
        ? await fetchInChunks<JsonRecord>(groupDcLineIds, (chunk) =>
            serviceRoleClient.schema("erp_procurement").from("delivery_challan_line")
              .select("id, urgent_dispatch_decision").in("id", chunk))
        : [];
      const groupHasUrgentYes = urgentDecisionRows.some((row) => row.urgent_dispatch_decision === "YES");

      if (groupHasUrgentYes) {
        resolvedPostingDate = tallyInvoiceDate;
      } else if (backfillPhase === "PHASE_1" && isHistoricalBackfillInvoiceDate(tallyInvoiceDate)) {
        const batchPkoIds = [...new Set(group.lines.map((l) => l.packing_order_id).filter((id): id is string => Boolean(id)))];
        const { data: backfillPkoRows, error: backfillPkoError } = batchPkoIds.length
          ? await serviceRoleClient.schema("erp_production").from("packing_order").select("id, po_type, finalized_at").in("id", batchPkoIds)
          : { data: [] as JsonRecord[], error: null };
        if (backfillPkoError) return doErrorResponse(req, ctx, "PGI_BACKFILL_PACKING_ORDER_LOOKUP_FAILED", 500, "Unable to load Packing PO details for posting-date resolution.");
        const mtoHpsPko = ((backfillPkoRows ?? []) as JsonRecord[]).find((row) => ["PMTO", "PHPS"].includes(toUpperTrimmedString(row.po_type)) && row.finalized_at);
        const classification: BackfillClassification = {
          hasMtoHpsBatch: Boolean(mtoHpsPko),
          hasMtestBatch: ((backfillPkoRows ?? []) as JsonRecord[]).some((row) => toUpperTrimmedString(row.po_type) === "PTEST"),
          mtoHpsPackingPoFinalizedAtIso: mtoHpsPko ? String(mtoHpsPko.finalized_at) : null,
          mtestSoDate: group.document_date,
        };
        resolvedPostingDate = resolvePhase1PostingDate(classification, tallyInvoiceDate);
      } else if (backfillPhase === "PHASE_1") {
        resolvedPostingDate = tallyInvoiceDate;
      // Business-authorised, time-boxed recovery: Dependent Depot and FG STO
      // PGI may retain their historical Tally date through 30 Nov 2026
      // (allows_backlog_tally_date is only true inside that window). From 1 Dec
      // the Phase-3 rule resumes for both.
      // FG STO and Dependent Depot (business owner, 2026-11-03): within that
      // window the stock PGI itself is posted ON the Tally Invoice Date (which
      // equals LR/Dispatch date for these), not today.
      } else if (backfillPhase === "PHASE_3" && (group.is_fg_sto || group.is_dependent_depot) && group.allows_backlog_tally_date) {
        if (tallyInvoiceDate > today) {
          return doErrorResponse(req, ctx, "PGI_TALLY_DATE_IN_FUTURE", 400, `Tally Invoice Date cannot be after today for ${group.document_number}.${alreadyPostedNote}`);
        }
        resolvedPostingDate = tallyInvoiceDate;
      } else if (backfillPhase === "PHASE_3" && isDdTallyDateWithinGrace(group.dispatch_type, tallyInvoiceDate, today)) {
        // Dependent Direct: Tally Invoice Date within Today-2..Today is accepted; posting date stays today.
      } else if (backfillPhase === "PHASE_3" && !group.allows_backlog_tally_date) {
        try {
          assertPhase3PostingDateMatch(tallyInvoiceDate, today);
        } catch {
          return doErrorResponse(req, ctx, "PGI_BACKFILL_WINDOW_CLOSED_DATE_MISMATCH", 400, `Tally Invoice Date must equal today's date for ${group.document_number} -- backdated posting is no longer allowed.${alreadyPostedNote}`);
        }
      }

      const movements: JsonRecord[] = [];
      for (const line of group.lines) {
        // MTO/HPS/MTEST FG/SFG dispatches carry their Packing PO's exact batch.
        // A PID against a different batch at F003 must neither block this PGI nor
        // make the generic (unbatched) lookup return multiple rows. RM/PM/INT
        // remain blended and therefore intentionally retain the generic check.
        const isBatchTrackedFgOrSfg = ["FG", "SFG"].includes(toUpperTrimmedString(line.line_material_type));
        const postingBlocked = isBatchTrackedFgOrSfg
          ? await hasPhysicalInventoryBlockForBatch(
            companyId,
            line.material_id,
            line.storage_location_id,
            "UNRESTRICTED",
            toTrimmedString(line.batch_number) || null,
          )
          : await hasPhysicalInventoryBlock(companyId, line.material_id, line.storage_location_id, "UNRESTRICTED");
        if (postingBlocked) return doErrorResponse(req, ctx, "MATERIAL_POSTING_BLOCKED", 409, `Material has an active physical inventory count in progress (${group.document_number}).${alreadyPostedNote}`);
        let snapshot: JsonRecord;
        try {
          snapshot = await getSnapshotForIssue(companyId, line.storage_location_id, line.material_id);
        } catch {
          return doErrorResponse(req, ctx, "INSUFFICIENT_STOCK", 400, `No unrestricted stock found for a line in ${group.document_number}.${alreadyPostedNote}`);
        }
        if (Number(snapshot.quantity ?? 0) < line.quantity) {
          return doErrorResponse(req, ctx, "INSUFFICIENT_STOCK", 400, `Insufficient stock for a line in ${group.document_number}.${alreadyPostedNote}`);
        }
        movements.push({
          document_number: "",
          document_date: "",
          posting_date: resolvedPostingDate,
          movement_type_code: "P601",
          company_id: companyId,
          storage_location_id: line.storage_location_id,
          material_id: line.material_id,
          quantity: line.quantity,
          base_uom_code: line.uom_code,
          unit_value: Number(snapshot.valuation_rate ?? 0),
          stock_type_code: "UNRESTRICTED",
          direction: "OUT",
          // Preserve batch genealogy on the stock movement.  This is null for
          // ordinary non-batch dispatches, which is an intentional distinction.
          batch_number: line.batch_number,
          line_ref: line.dc_line_id,
        });
      }

      const invoiceId = crypto.randomUUID();
      const invoiceDate = todayIsoDate();

      const invoiceLinesPayload = stoCommercials?.lines ?? group.lines.map((line, lineIndex) => {
        const taxableValue = Number((line.quantity * line.unit_value).toFixed(4));
        const cgstAmount = group.gst_type === "CGST_SGST" ? Number((line.gst_amount / 2).toFixed(4)) : null;
        const sgstAmount = group.gst_type === "CGST_SGST" ? Number((line.gst_amount / 2).toFixed(4)) : null;
        const igstAmount = group.gst_type === "IGST" ? line.gst_amount : null;
        return {
          line_number: lineIndex + 1,
          so_line_id: line.so_line_id,
          dc_line_id: line.dc_line_id,
          material_id: line.material_id,
          quantity: line.quantity,
          uom_code: line.uom_code,
          rate: line.unit_value,
          // §133.21 -- carried through to the permanent posted invoice line
          // too, so the invoice detail view doesn't regress once posted.
          display_rate_basis: line.display_rate_basis,
          display_rate: line.display_rate,
          display_uom_code: line.display_uom_code,
          pack_qty: line.pack_qty,
          pack_uom_code: line.pack_uom_code,
          taxable_value: taxableValue,
          gst_treatment: null,
          gst_rate: line.gst_rate,
          cgst_rate: group.gst_type === "CGST_SGST" && line.gst_rate !== null ? Number((line.gst_rate / 2).toFixed(4)) : 0,
          sgst_rate: group.gst_type === "CGST_SGST" && line.gst_rate !== null ? Number((line.gst_rate / 2).toFixed(4)) : 0,
          igst_rate: group.gst_type === "IGST" ? line.gst_rate : 0,
          freight_taxable_allocation: 0,
          cgst_amount: cgstAmount,
          sgst_amount: sgstAmount,
          igst_amount: igstAmount,
          line_total: line.line_total,
        };
      });

      const reservationsPayload = group.lines
        .map((line) => ({ dc_line_id: line.dc_line_id, source_line_id: line.so_line_id || line.sto_line_id, issued_qty: line.quantity }))
        .filter((r) => r.source_line_id);

      // §133.14 Part B -- computed fresh per group, written in the same
      // transaction as this group's own P601 posting (§8D) via the
      // completion function below.
      const dispatchRecoRows = await computeDispatchRecoRows(group);
      const dispatchRecoLinesPayload = dispatchRecoRows.map((row) => ({
        ...row,
        dc_number: toTrimmedString((dc as JsonRecord).dc_number) || null,
        tally_invoice_number: tallyInvoiceNumber,
        tally_invoice_date: tallyInvoiceDate,
        inbound_number: inboundNumber || null,
      }));

      const context = {
        action: "CREATE",
        dc_id: dcId,
        is_final_group: isFinalGroup,
        invoice: {
          // The atomic database function allocates this only after every
          // validation has passed, so a failed PGI cannot consume a serial.
          invoice_number: null,
          invoice_date: invoiceDate,
          company_id: companyId,
          customer_id: group.customer_id,
          sto_id: group.sto_id,
          dc_id: dcId,
          so_id: group.so_id,
          payment_term_id: group.payment_term_id,
          gst_type: group.gst_type,
          bill_to_name: group.bill_to.name,
          bill_to_address: group.bill_to.address,
          bill_to_state: group.bill_to.state,
          bill_to_gst_number: group.bill_to.gst_number,
          ship_to_name: group.ship_to.name,
          ship_to_address: group.ship_to.address,
          ship_to_state: group.ship_to.state,
          ship_to_gst_number: group.ship_to.gst_number,
          tally_invoice_number: tallyInvoiceNumber,
          tally_invoice_date: tallyInvoiceDate,
          freight_to_pay: freightToPay,
          freight_included: freightIncluded,
          freight_amount: freightAmount,
          freight_mode: freightMode,
          freight_rate: freightRate,
          freight_net_weight: freightIncluded ? group.net_weight : null,
          freight_gst_included: freightGstIncluded,
          freight_gst_treatment: freightGstTreatment,
          freight_gst_rate: freightGstRate,
          freight_gst_amount: freightGstAmount,
          source_freight_term: isStoCommercialGroup ? group.freight_term : null,
          freight_tax_method: stoCommercials?.freight_tax_method ?? null,
          freight_amount_basis: stoCommercials?.freight_amount_basis ?? null,
          freight_taxable_value: stoCommercials?.freight_taxable_value ?? null,
          freight_cgst_amount: stoCommercials?.freight_cgst_amount ?? null,
          freight_sgst_amount: stoCommercials?.freight_sgst_amount ?? null,
          freight_igst_amount: stoCommercials?.freight_igst_amount ?? null,
          additional_cost_total: additionalCostTotal,
          round_off_amount: roundOffAmount,
          inbound_number: inboundNumber || null,
          fo_id: group.fo_id,
          fo_number: group.fo_number,
          fo_date: group.fo_date,
          e_way_bill_applicable: eWayBillApplicable,
          e_way_bill_number: eWayBillNumber,
          total_taxable_value: resolvedTaxableValue,
          total_cgst_amount: resolvedCgstAmount,
          total_sgst_amount: resolvedSgstAmount,
          total_igst_amount: resolvedIgstAmount,
          total_gst_amount: resolvedGstAmount,
          total_invoice_value: totalInvoiceValue,
          posted_by: ctx.auth_user_id,
          remarks: toTrimmedString(input.remarks) || null,
          created_by: ctx.auth_user_id,
        },
        lines: invoiceLinesPayload,
        additional_cost_lines: additionalCostLines,
        dispatch_reco_lines: dispatchRecoLinesPayload,
        reservations: reservationsPayload,
      };

      postGroups.push({ invoice_id: invoiceId, movements, context });
      results.push({ invoice_id: invoiceId, invoice_number: null, group_key: group.group_key, document_number: group.document_number });
    }

    // One database call owns every group. A failure in any group's P601,
    // invoice, reservation, or reconciliation write rolls all groups back.
    const { error: postGroupsError } = await serviceRoleClient.schema("erp_inventory")
      .rpc("post_sales_invoice_groups_atomic", { p_groups: postGroups, p_posted_by: ctx.auth_user_id });
    if (postGroupsError) {
      // The posting transaction itself refuses a second active invoice for a DO group (migration 20261114120000) --
      // a refused duplicate rolls back its stock issue and its numbers, so it is a clean conflict, not a failure.
      if ((postGroupsError.message ?? "").includes("DO_ALREADY_INVOICED")) {
        return doErrorResponse(req, ctx, "DO_ALREADY_INVOICED", 409, "This delivery order already has an active invoice.");
      }
      return doErrorResponse(req, ctx, "PGI_POST_FAILED", 500, postGroupsError.message || "Unable to post PGI and invoice.");
    }

    return okResponse({ dc_id: dcId, invoices: results }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PGI_INVOICE_GROUPS_POST_FAILED";
    const status = code === "DO_NOT_FOUND" ? 404
      : code === "COMPANY_SCOPE_VIOLATION" ? 403
      : code.includes("REQUIRED") || code.includes("INVALID") || code.includes("NOT_READY") || code === "INSUFFICIENT_STOCK" || code === "DO_EMPTY" || code.includes("MISSING") || code.includes("MISMATCH") || code.includes("CONFLICT") ? 400
      : 500;
    return doErrorResponse(req, ctx, code, status, code);
  }
}

// Additive SO02 guard.  The long-standing atomic PGI handler above remains
// unchanged for every existing process.  This wrapper only applies the DD
// policy to Direct SOs before delegating the exact same submitted payload.
export async function postPgiInvoiceGroupsDispatchAwareHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  const body = await parseBody(req);
  const dcId = getIdFromPath(req);
  if (!dcId) return doErrorResponse(req, ctx, "DO_ID_REQUIRED", 400, "Delivery order id is required.");
  try {
    const { data: dcData, error: dcError } = await serviceRoleClient.schema("erp_procurement").from("delivery_challan")
      .select("id, sales_order_id, vehicle_number, dispatch_date, pgi_deferred").eq("id", dcId).maybeSingle();
    if (dcError || !dcData) return doErrorResponse(req, ctx, "DO_NOT_FOUND", 404, "Delivery order not found.");
    const dc = dcData as JsonRecord;
    if (dc.pgi_deferred === true) {
      return doErrorResponse(req, ctx, "DD_INVOICE_ONLY_REQUIRED", 400, "This DD Direct delivery order must post its invoice through the Invoice-only path.");
    }
    const { data: sourceRows, error: sourceError } = await serviceRoleClient.schema("erp_procurement").from("delivery_challan_source")
      .select("source_type, source_id").eq("dc_id", dcId);
    if (sourceError) return doErrorResponse(req, ctx, "DO_SOURCE_FETCH_FAILED", 500, "Unable to verify Delivery Order sources.");
    const soIds = [...new Set(((sourceRows ?? []) as JsonRecord[])
      .filter((source) => toUpperTrimmedString(source.source_type) === "SALES_ORDER")
      .map((source) => toTrimmedString(source.source_id)).filter(Boolean))];
    if (!soIds.length && toTrimmedString(dc.sales_order_id)) soIds.push(toTrimmedString(dc.sales_order_id));
    if (soIds.length) {
      const { data: soRows, error: soError } = await serviceRoleClient.schema("erp_procurement").from("sales_order")
        .select("id, dispatch_type, is_dd_dispatch").in("id", soIds);
      if (soError) return doErrorResponse(req, ctx, "DO_SOURCE_SO_FETCH_FAILED", 500, "Unable to verify Sales Order dispatch policy.");
      const requiresAtomicDirectFields = ((soRows ?? []) as JsonRecord[]).some((so) =>
        toUpperTrimmedString(so.dispatch_type) === "DEPENDENT_DIRECT" && so.is_dd_dispatch !== true);
      if (requiresAtomicDirectFields && (!toTrimmedString(dc.vehicle_number) || !toTrimmedString(dc.dispatch_date))) {
        return doErrorResponse(req, ctx, "DIRECT_TRUCK_DISPATCH_REQUIRED", 400, "Truck Number and Dispatch Date are both required before Invoice and PGI can post for a non-DD Direct SO.");
      }
    }
    return await postPgiInvoiceGroupsHandler(new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(body) }), ctx);
  } catch (error) {
    const code = error instanceof Error ? error.message : "DIRECT_DISPATCH_POST_FAILED";
    return doErrorResponse(req, ctx, code, code.includes("NOT_FOUND") ? 404 : 500, code);
  }
}
