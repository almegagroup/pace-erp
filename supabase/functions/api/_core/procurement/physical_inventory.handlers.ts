/*
 * File-ID: 20.2.1
 * File-Path: supabase/functions/api/_core/procurement/physical_inventory.handlers.ts
 * Gate: 20 (original), redesigned per feasibility doc Section 119 (2026-08-13)
 * Domain: PROCUREMENT
 * Purpose: Physical inventory document lifecycle (MI01-MI07 equivalent) — RM/PM/INT/SFG/FG,
 *          multi-location documents, batch/Packing-PO grain, escalating maker-checker,
 *          document-wide atomic Post with batch-genealogy reco adjustment.
 * Authority: Backend
 */

import type { ContextResolution } from "../../_pipeline/context.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { assertCompanyScope, isCompanyScopeAdminBypass } from "../../_shared/companyScope.ts";
import { hasBlanketApprovalOverride } from "../../_shared/approval_override.ts";
import { canMaintainCompanyResource } from "../../_shared/companyResourceAccess.ts";
import { generateMaterialDocNumber } from "../../_shared/materialDocument.ts";
import { loadApproverWorkContextIds, matchesApprover, pickScopedApproverRules } from "../../_shared/workflow_scope.ts";
import { fetchAllRows } from "../../_shared/fetchAllRows.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { takePiQuantity } from "./pi_rounding.ts";
import { matchDispatchLots } from "./pi_dispatch_lot.ts";
import { getMtsMachineStorageLocationIds } from "../../_shared/mtsMachineLocations.ts";
import { resolveUserDisplayNames } from "../../_shared/resolveUserDisplayNames.ts";
import { errorResponse, okResponse } from "../response.ts";

type JsonRecord = Record<string, unknown>;
type ProcurementHandlerContext = {
  context: Extract<ContextResolution, { status: "RESOLVED" }>;
  request_id: string;
  auth_user_id: string;
  roleCode: string;
};
type PidRow = Record<string, unknown>;
type PiItemRow = Record<string, unknown>;
type ApproverMapRow = {
  approver_user_id: string | null;
  approver_role_code: string | null;
  approver_work_context_id: string | null;
  resource_code: string | null;
  action_code: string | null;
  scope_type: string | null;
  subject_user_id: string | null;
  subject_work_context_id: string | null;
  subject_role_code: string | null;
  approval_stage: number;
};

const PID_RESOURCE = "PROC_PI_LIST";
const PID_COUNT_RESOURCE = "PROC_PI_COUNT_ENTRY";
const PID_RECOUNT_RESOURCE = "PROC_PI_RECOUNT";
const PID_MODES = new Set(["LOCATION_WISE", "ITEM_WISE", "MANUAL_WISE"]);
const PID_STATUSES = new Set(["OPEN", "COUNTED", "PENDING_APPROVAL", "POSTED", "CANCELLED"]);
const STOCK_TYPES = new Set(["UNRESTRICTED", "QUALITY_INSPECTION", "BLOCKED"]);
// §119.7 — RM/PM/INT/MTS-FG/MTS-SFG are blended (no batch dimension). SFG/FG under MTO/HPS/MTEST
// split by batch (+ Packing PO for FG) — resolved separately in getItemCandidates, not via this set.
const PI_BLENDED_MATERIAL_TYPES = new Set(["RM", "PM", "INT"]);
const PI_MATERIAL_TYPES = new Set(["RM", "PM", "INT", "SFG", "FG"]);
const BATCH_TRACKED_PO_TYPES = new Set(["MTO", "HPS", "MTEST"]);
const PI_STOCK_TYPE_SORT_ORDER = new Map([
  ["UNRESTRICTED", 1],
  ["QUALITY_INSPECTION", 2],
  ["BLOCKED", 3],
]);

function parseBody(req: Request): Promise<JsonRecord> {
  return req.json().catch(() => ({} as JsonRecord));
}

function toTrimmedString(value: unknown): string {
  return String(value ?? "").trim();
}

function toUpperTrimmedString(value: unknown): string {
  return toTrimmedString(value).toUpperCase();
}

function parsePositiveInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function parseNullableNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseNonNegativeNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function getPiStockTypeSortRank(stockType: unknown): number {
  return PI_STOCK_TYPE_SORT_ORDER.get(toUpperTrimmedString(stockType)) ?? 99;
}

function comparePiItemDisplayOrder(
  left: JsonRecord,
  right: JsonRecord,
  materialNameById?: Map<string, string>,
): number {
  const leftMaterialName = toUpperTrimmedString(
    materialNameById?.get(toTrimmedString(left.material_id))
      ?? left.material_name
      ?? left.material_pace_code
      ?? left.material_id,
  );
  const rightMaterialName = toUpperTrimmedString(
    materialNameById?.get(toTrimmedString(right.material_id))
      ?? right.material_name
      ?? right.material_pace_code
      ?? right.material_id,
  );
  if (leftMaterialName !== rightMaterialName) {
    return leftMaterialName.localeCompare(rightMaterialName);
  }

  const stockTypeDelta = getPiStockTypeSortRank(left.stock_type) - getPiStockTypeSortRank(right.stock_type);
  if (stockTypeDelta !== 0) {
    return stockTypeDelta;
  }

  const leftLocation = toUpperTrimmedString(left.storage_location_code ?? left.storage_location_id);
  const rightLocation = toUpperTrimmedString(right.storage_location_code ?? right.storage_location_id);
  if (leftLocation !== rightLocation) {
    return leftLocation.localeCompare(rightLocation);
  }

  const leftBatch = toUpperTrimmedString(left.batch_number);
  const rightBatch = toUpperTrimmedString(right.batch_number);
  if (leftBatch !== rightBatch) {
    return leftBatch.localeCompare(rightBatch);
  }

  return Number(left.line_number ?? 0) - Number(right.line_number ?? 0);
}

function getPathSegments(req: Request): string[] {
  return new URL(req.url).pathname.split("/").filter(Boolean);
}

function getDocumentIdFromPath(req: Request): string {
  return getPathSegments(req)[3] ?? "";
}

function getItemIdFromPath(req: Request): string {
  return getPathSegments(req)[5] ?? "";
}

function piErrorResponse(
  req: Request,
  ctx: ProcurementHandlerContext,
  code: string,
  status: number,
  message: string,
  extra?: JsonRecord,
): Response {
  return errorResponse(code, message, ctx.request_id, "NONE", status, extra ?? {}, req);
}

function assertProcurementReadRole(_ctx: ProcurementHandlerContext): void {
  // Protected by upstream pipeline / ACL layer.
}

function derivePIMovementType(stockType: string, difference: number): string {
  const isSurplus = difference > 0;
  switch (toUpperTrimmedString(stockType)) {
    case "QUALITY_INSPECTION":
      return isSurplus ? "P703" : "P704";
    case "BLOCKED":
      return isSurplus ? "P705" : "P706";
    default:
      return isSurplus ? "P701" : "P702";
  }
}

async function generateProcurementDocNumber(docType: string): Promise<string> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .rpc("generate_doc_number", { p_doc_type: docType });

  if (error || !data) {
    throw new Error("PROCUREMENT_DOC_NUMBER_FAILED");
  }

  return String(data);
}

async function fetchPID(documentId: string): Promise<PidRow> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("physical_inventory_document")
    .select("*")
    .eq("id", documentId)
    .single();

  if (error || !data) {
    throw new Error("PI_DOCUMENT_NOT_FOUND");
  }

  return data as PidRow;
}

async function fetchPIItems(documentId: string): Promise<PiItemRow[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("physical_inventory_item")
    .select("*")
    .eq("document_id", documentId)
    .order("line_number", { ascending: true });

  if (error) {
    throw new Error("PI_ITEM_FETCH_FAILED");
  }

  return (data ?? []) as PiItemRow[];
}

async function hydratePID(documentId: string): Promise<JsonRecord> {
  const [document, items] = await Promise.all([fetchPID(documentId), fetchPIItems(documentId)]);
  return {
    ...document,
    items,
  };
}

async function getStorageLocationScope(
  storageLocationId: string,
  companyId?: string,
): Promise<{ company_id: string }> {
  let query = serviceRoleClient
    .schema("erp_inventory")
    .from("storage_location_plant_map")
    .select("company_id")
    .eq("storage_location_id", storageLocationId)
    .eq("active", true)
    .limit(1);

  const scopedCompanyId = toTrimmedString(companyId);
  if (scopedCompanyId) {
    query = query.eq("company_id", scopedCompanyId);
  }

  const { data, error } = await query.maybeSingle();

  if (error || !data?.company_id) {
    throw new Error("PI_STORAGE_LOCATION_SCOPE_NOT_FOUND");
  }

  return {
    company_id: String(data.company_id),
  };
}

// §119.2 fix (2026-08-03, commit 65107269) kept, extended for §119.12's multi-location documents:
// document-level scope now checks the document's own company_id (always present), not a single
// storage_location_id (which is now optional/mode-dependent).
async function assertPIDocumentCompanyScope(
  ctx: ProcurementHandlerContext,
  companyId: string,
): Promise<void> {
  try {
    await assertCompanyScope(ctx, companyId);
  } catch {
    console.error("[PID] PI_SCOPE_VIOLATION (membership)", JSON.stringify({ target_company_id: companyId, session_company_id: ctx.context.companyId, user: ctx.auth_user_id }));
    throw new Error("PI_SCOPE_VIOLATION");
  }
}

// §119.2/Phase-2 write-ACL fix: membership (assertCompanyScope) is necessary but not sufficient —
// this additionally proves an action-level grant on the target resource at the SPECIFIC target
// company, not just the session's active one. `action` must match whatever the route registry
// already gates that same path with (EDIT for create/add-item/cancel/remove-item; WRITE for
// recount/submit; APPROVE for reopen/post). Reopen/Post then apply the separate approver_map-
// driven maker-checker check inside resolvePidActionAuthority().
//
// resourceCode defaults to PROC_PI_LIST (PID_RESOURCE), correct for every call site except
// MI04/MI05: §MI04-MI05-split-2026-08-14 gave those their own registry resource_codes
// (PROC_PI_COUNT_ENTRY / PROC_PI_RECOUNT) so a count-entry-only role (e.g. L2_MANAGER,
// CAP_PI_COUNT_ENTRY) doesn't need Auditor-tier PROC_PI_LIST access just to count -- but this
// function kept hardcoding PID_RESOURCE regardless, so the ROUTE-level check (registry) let a
// count-entry user through while this SECOND, internal check silently re-demanded PROC_PI_LIST
// and 403'd them. Found live 2026-08-19 (business owner, L2_MANAGER blocked entering MI04
// counts on their own assigned PID). enterCountHandler/changeCountHandler now pass their real
// resourceCode explicitly; every other caller is unaffected (still defaults to PID_RESOURCE).
async function assertPIDCompanyActionAccess(
  ctx: ProcurementHandlerContext,
  companyId: string,
  action: "EDIT" | "WRITE" | "APPROVE",
  resourceCode: string = PID_RESOURCE,
): Promise<void> {
  await assertPIDocumentCompanyScope(ctx, companyId);
  if (isCompanyScopeAdminBypass(ctx)) return;
  const allowed = await canMaintainCompanyResource(ctx, companyId, resourceCode, action);
  if (!allowed) {
    console.error("[PID] PI_SCOPE_VIOLATION", JSON.stringify({ target_company_id: companyId, session_company_id: ctx.context.companyId, resourceCode, action, user: ctx.auth_user_id }));
    throw new Error("PI_SCOPE_VIOLATION");
  }
}

async function assertPIDCompanyEditAccess(ctx: ProcurementHandlerContext, companyId: string): Promise<void> {
  return assertPIDCompanyActionAccess(ctx, companyId, "EDIT");
}

export async function assertPIDCompanyResourceAccess(
  ctx: ProcurementHandlerContext,
  companyId: string,
  resourceCode: string,
  action: "VIEW" | "WRITE",
): Promise<void> {
  await assertPIDocumentCompanyScope(ctx, companyId);
  if (isCompanyScopeAdminBypass(ctx)) return;
  const allowed = await canMaintainCompanyResource(ctx, companyId, resourceCode, action);
  if (!allowed) throw new Error("PI_SCOPE_VIOLATION");
}

export async function listPIScopedCompanyIds(ctx: ProcurementHandlerContext): Promise<string[] | null> {
  if (isCompanyScopeAdminBypass(ctx)) {
    return null;
  }

  const { data: companyRows, error: companyError } = await serviceRoleClient
    .schema("erp_map")
    .from("user_companies")
    .select("company_id")
    .eq("auth_user_id", ctx.auth_user_id);

  if (companyError) {
    throw new Error("PI_SCOPE_LOOKUP_FAILED");
  }

  return [...new Set(((companyRows ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.company_id)).filter(Boolean))];
}

async function getMaterialInfo(materialIds: string[]): Promise<Map<string, JsonRecord>> {
  if (materialIds.length === 0) {
    return new Map();
  }

  let data: JsonRecord[];
  try {
    data = await fetchInChunks<JsonRecord>(materialIds, (chunk) =>
      serviceRoleClient
        .schema("erp_master")
        .from("material_master")
        .select("id, material_type, base_uom_code, material_name, pace_code")
        .in("id", chunk));
  } catch {
    throw new Error("PI_MATERIAL_LOOKUP_FAILED");
  }

  return new Map(data.map((row) => [String(row.id), row]));
}

// §119.7 — for a batch_number, resolve its owning Process PO's po_type (SFG grain decision).
async function getProcessOrderPoTypeByBatch(batchNumbers: string[]): Promise<Map<string, JsonRecord>> {
  if (batchNumbers.length === 0) return new Map();
  let data: JsonRecord[];
  try {
    data = await fetchInChunks<JsonRecord>(batchNumbers, (chunk) =>
      serviceRoleClient
        .schema("erp_production")
        .from("process_order")
        .select("id, batch_number, po_type, actual_qty, company_id")
        .in("batch_number", chunk));
  } catch {
    throw new Error("PI_PROCESS_ORDER_LOOKUP_FAILED");
  }
  return new Map(data.map((row) => [String(row.batch_number), row]));
}

export async function getPackingOrdersByIds(packingOrderIds: string[]): Promise<Map<string, JsonRecord>> {
  if (packingOrderIds.length === 0) return new Map();
  let data: JsonRecord[];
  try {
    data = await fetchInChunks<JsonRecord>(packingOrderIds, (chunk) =>
      serviceRoleClient
        .schema("erp_production")
        .from("packing_order")
        .select("id, po_number, batch_number, actual_qty_kg, process_order_id, company_id, fill_qty_per_pack")
        .in("id", chunk));
  } catch {
    throw new Error("PI_PACKING_ORDER_LOOKUP_FAILED");
  }
  return new Map(data.map((row) => [String(row.id), row]));
}

// A legacy Opening Stock / stock-status-change row can carry a real MTO/HPS/MTEST
// batch but predate the stock-document -> PACK_PO reference that normal Packing PO
// posting writes. Resolve that gap only when the owning Process PO has exactly one
// FINAL Packing PO for this specific FG material. A batch may legitimately have more
// than one packing run for the same SKU, so an ambiguous match must stay unlinked
// rather than silently assigning the wrong Packing PO to a PID count line.
async function getUniqueFinalPackingOrderIdByProcessOrderIds(
  processOrderIds: string[],
  materialId: string,
): Promise<Map<string, string | null>> {
  const uniqueProcessOrderIds = [...new Set(processOrderIds.map(toTrimmedString).filter(Boolean))];
  if (uniqueProcessOrderIds.length === 0 || !materialId) return new Map();

  const rows = await fetchInChunks<JsonRecord>(uniqueProcessOrderIds, (idChunk) =>
    serviceRoleClient
      .schema("erp_production")
      .from("packing_order")
      .select("id, process_order_id")
      .in("process_order_id", idChunk)
      .eq("material_id", materialId)
      .eq("status", "FINAL"));

  const idsByProcessOrderId = new Map<string, string[]>();
  for (const row of rows) {
    const processOrderId = toTrimmedString(row.process_order_id);
    const packingOrderId = toTrimmedString(row.id);
    if (!processOrderId || !packingOrderId) continue;
    const matches = idsByProcessOrderId.get(processOrderId) ?? [];
    matches.push(packingOrderId);
    idsByProcessOrderId.set(processOrderId, matches);
  }

  const resolved = new Map<string, string | null>();
  for (const processOrderId of uniqueProcessOrderIds) {
    const matches = idsByProcessOrderId.get(processOrderId) ?? [];
    resolved.set(processOrderId, matches.length === 1 ? matches[0] : null);
  }
  return resolved;
}

/*
 * §119.7/§119.12 — book-qty + grain resolution for ONE material at ONE storage location, for a
 * given company. Aggregates `stock_ledger` (IN-OUT) grouped by stock_type — and, for batch-tracked
 * SFG/FG under MTO/HPS/MTEST, ALSO grouped by batch_number (SFG) or batch_number+packing_order_id
 * (FG, packing-order linkage read from direct PACK_PO receipts or Opening Stock
 * genealogy).  Opening Stock's P561/P565 stock documents are deliberately
 * referenced as OS, so their packing_order_id lives on opening_stock_line.
 *
 * Deliberate scope note: this is a leaner aggregate-only version of IN03's (§116) full
 * ledger-trail resolver (CurrentStockPage/getCurrentStockHandler) — PID only needs "what
 * (material, location[, batch[, packing PO]]) combinations currently have positive book stock",
 * not IN03's arbitrary multi-filter report shape. If IN03's resolver logic changes, re-check this
 * stays consistent, but do not blindly import IN03's heavier machinery here.
 */
export async function getBookSnapshotsForMaterial(
  companyId: string,
  storageLocationId: string,
  materialId: string,
  material: JsonRecord,
  ignoreZeroStock = true,
): Promise<Array<{ material_id: string; stock_type: string; book_qty: number; base_uom_code: string; batch_number: string | null; packing_order_id: string | null }>> {
  const materialType = toUpperTrimmedString(material.material_type);
  if (!PI_MATERIAL_TYPES.has(materialType)) return [];
  // Material Master is the UoM authority. Historical stock ledgers can contain
  // a legacy label (for example NOS after a material was standardised to MTR),
  // but a PID must always offer the active conversions from the master base UoM.
  const masterBaseUomCode = toTrimmedString(material.base_uom_code);

  // Paged via fetchAllRows, not a plain .select() -- this must aggregate
  // EVERY ledger row for the material+location (batch/packing-order grouping
  // below depends on seeing all of it), and a heavily-used location can hold
  // well over PostgREST's 1000-row default cap in its history.
  let rows: JsonRecord[];
  try {
    rows = await fetchAllRows<JsonRecord>((from, to) =>
      serviceRoleClient
        .schema("erp_inventory")
        .from("stock_ledger")
        .select("stock_type_code, base_uom_code, direction, quantity, batch_number, stock_document_id")
        .eq("company_id", companyId)
        .eq("storage_location_id", storageLocationId)
        .eq("material_id", materialId)
        .order("ledger_seq", { ascending: true })
        .range(from, to));
  } catch {
    throw new Error("PI_STOCK_LEDGER_LOOKUP_FAILED");
  }
  // Historical opening-stock ledger rows can retain their originally entered
  // UoM (for example NOS) even after the material base is MTR. PID stores and
  // posts its quantities in the active Material Master base UoM, so normalise
  // those legacy rows before aggregating; never merely relabel their numbers.
  const ledgerUomCodes = [...new Set(
    rows.map((row) => toTrimmedString(row.base_uom_code)).filter((code) => code && code !== masterBaseUomCode),
  )];
  const ledgerToMasterFactorByUom = new Map<string, number>();
  if (masterBaseUomCode && ledgerUomCodes.length > 0) {
    const { data: conversionRows, error: conversionError } = await serviceRoleClient
      .schema("erp_master")
      .from("material_uom_conversion")
      .select("from_uom_code, conversion_factor")
      .eq("material_id", materialId)
      .eq("to_uom_code", masterBaseUomCode)
      .eq("active", true)
      .in("from_uom_code", ledgerUomCodes);
    if (conversionError) throw new Error("PI_MATERIAL_UOM_LOOKUP_FAILED");
    for (const conversion of (conversionRows ?? []) as JsonRecord[]) {
      const factor = Number(conversion.conversion_factor ?? 0);
      if (Number.isFinite(factor) && factor > 0) {
        ledgerToMasterFactorByUom.set(toTrimmedString(conversion.from_uom_code), factor);
      }
    }
  }
  const isBlended = PI_BLENDED_MATERIAL_TYPES.has(materialType);

  // FG needs the packing_order_id per ledger row — resolved via stock_document once, batched.
  let pkoByDocId = new Map<string, string>();
  let openingPkoByLedgerBatchKey = new Map<string, string>();
  let uniqueDirectPkoIdByBatch = new Map<string, string | null>();
  const dispatchPkoByRow = new Map<JsonRecord, string>();
  const directPkoIdForRow = (row: JsonRecord): string | null => {
    const documentId = toTrimmedString(row.stock_document_id);
    const batchNumber = toTrimmedString(row.batch_number);
    return pkoByDocId.get(documentId)
      || openingPkoByLedgerBatchKey.get(`${documentId}::${batchNumber}`)
      || null;
  };
  if (materialType === "FG" && !isBlended) {
    const docIds = [...new Set(rows.map((r) => toTrimmedString(r.stock_document_id)).filter(Boolean))];
    if (docIds.length > 0) {
      let docRows: JsonRecord[];
      try {
        docRows = await fetchInChunks<JsonRecord>(docIds, (chunk) =>
          serviceRoleClient
            .schema("erp_inventory")
            .from("stock_document")
            .select("id, reference_document_type, reference_document_id")
            .in("id", chunk));
      } catch {
        throw new Error("PI_STOCK_DOCUMENT_LOOKUP_FAILED");
      }
      pkoByDocId = new Map(
        ((docRows ?? []) as JsonRecord[])
          .filter((d) => toTrimmedString(d.reference_document_type) === "PACK_PO")
          .map((d) => [toTrimmedString(d.id), toTrimmedString(d.reference_document_id)]),
      );

      // IN03 also resolves P561/P565 Opening Stock rows through the source
      // opening_stock_line. Keep PID at that same genealogy grain: an OS
      // stock-document alone has no packing_order_id, but its document +
      // material + batch line may have one.
      const stockDocumentById = new Map(
        ((docRows ?? []) as JsonRecord[]).map((doc) => [toTrimmedString(doc.id), doc]),
      );
      const openingDocumentIds = [...new Set(
        ((docRows ?? []) as JsonRecord[])
          .filter((doc) => toTrimmedString(doc.reference_document_type) === "OS")
          .map((doc) => toTrimmedString(doc.reference_document_id))
          .filter(Boolean),
      )];
      if (openingDocumentIds.length > 0) {
        let openingLines: JsonRecord[];
        try {
          openingLines = await fetchInChunks<JsonRecord>(openingDocumentIds, (chunk) =>
            serviceRoleClient
              .schema("erp_procurement")
              .from("opening_stock_line")
              .select("document_id, batch_number, packing_order_id")
              .in("document_id", chunk)
              .eq("material_id", materialId)
              .not("packing_order_id", "is", null));
        } catch {
          throw new Error("PI_OPENING_STOCK_LOOKUP_FAILED");
        }
        const openingPkoByDocumentBatchKey = new Map(
          ((openingLines ?? []) as JsonRecord[]).map((line) => [
            `${toTrimmedString(line.document_id)}::${toTrimmedString(line.batch_number)}`,
            toTrimmedString(line.packing_order_id),
          ]),
        );
        for (const row of rows) {
          const stockDocumentId = toTrimmedString(row.stock_document_id);
          const batchNumber = toTrimmedString(row.batch_number);
          const stockDocument = stockDocumentById.get(stockDocumentId);
          if (!stockDocumentId || !batchNumber || toTrimmedString(stockDocument?.reference_document_type) !== "OS") continue;
          const packingOrderId = openingPkoByDocumentBatchKey.get(
            `${toTrimmedString(stockDocument.reference_document_id)}::${batchNumber}`,
          );
          if (packingOrderId) openingPkoByLedgerBatchKey.set(`${stockDocumentId}::${batchNumber}`, packingOrderId);
        }
      }

      // Sales/dispatch OUT rows normally do not carry PACK_PO on their own stock
      // document. When a batch was received from exactly one Packing PO, inherit
      // that lineage so IN and OUT net in the same PID group. With several receipt
      // POs for one batch, the delivery order line says which one was dispatched.
      const invoiceIdByDocId = new Map(
        ((docRows ?? []) as JsonRecord[])
          .filter((d) => toTrimmedString(d.reference_document_type) === "SALES_INVOICE")
          .map((d) => [toTrimmedString(d.id), toTrimmedString(d.reference_document_id)]),
      );
      const invoiceIds = [...new Set([...invoiceIdByDocId.values()].filter(Boolean))];
      if (invoiceIds.length > 0) {
        let invoices: JsonRecord[];
        let dcLines: JsonRecord[];
        try {
          invoices = await fetchInChunks<JsonRecord>(invoiceIds, (chunk) =>
            serviceRoleClient.schema("erp_procurement").from("sales_invoice")
              .select("id, dc_id").in("id", chunk));
          const dcIds = [...new Set(invoices.map((i) => toTrimmedString(i.dc_id)).filter(Boolean))];
          dcLines = await fetchInChunks<JsonRecord>(dcIds, (chunk) =>
            serviceRoleClient.schema("erp_procurement").from("delivery_challan_line")
              .select("dc_id, batch_number, packing_order_id, quantity")
              .in("dc_id", chunk).eq("material_id", materialId).not("packing_order_id", "is", null));
        } catch {
          throw new Error("PI_DISPATCH_LOT_LOOKUP_FAILED");
        }
        const invoiceIdByDcId = new Map(invoices.map((i) => [toTrimmedString(i.dc_id), toTrimmedString(i.id)]));
        const dispatchRows = rows.filter((row) => invoiceIdByDocId.has(toTrimmedString(row.stock_document_id)));
        const lots = matchDispatchLots(
          dispatchRows.map((row) => ({
            invoiceId: invoiceIdByDocId.get(toTrimmedString(row.stock_document_id)) ?? "",
            batchNumber: toTrimmedString(row.batch_number),
            direction: toUpperTrimmedString(row.direction),
            quantity: parseNullableNumber(row.quantity) ?? 0,
          })),
          dcLines.map((line) => ({
            invoiceId: invoiceIdByDcId.get(toTrimmedString(line.dc_id)) ?? "",
            batchNumber: toTrimmedString(line.batch_number),
            packingOrderId: toTrimmedString(line.packing_order_id),
            quantity: parseNullableNumber(line.quantity) ?? 0,
          })),
        );
        dispatchRows.forEach((row, index) => {
          const lot = lots[index];
          if (lot) dispatchPkoByRow.set(row, lot);
        });
      }
      const pkoIdsByBatch = new Map<string, Set<string>>();
      for (const row of rows) {
        const batchNumber = toTrimmedString(row.batch_number);
        const directPkoId = directPkoIdForRow(row);
        if (!batchNumber || !directPkoId) continue;
        const ids = pkoIdsByBatch.get(batchNumber) ?? new Set<string>();
        ids.add(directPkoId);
        pkoIdsByBatch.set(batchNumber, ids);
      }
      uniqueDirectPkoIdByBatch = new Map(
        [...pkoIdsByBatch.entries()].map(([batchNumber, pkoIds]) => [
          batchNumber,
          pkoIds.size === 1 ? [...pkoIds][0] : null,
        ]),
      );
    }
  }

  // For batch-tracked SFG, whether it's batch-tracked at all depends on the OWNING Process PO's
  // po_type — resolve once for every distinct batch seen.
  let poTypeByBatch = new Map<string, JsonRecord>();
  let uniqueLegacyPackingOrderIdByProcessOrderId = new Map<string, string | null>();
  if ((materialType === "SFG" || materialType === "FG")) {
    const batches = [...new Set(rows.map((r) => toTrimmedString(r.batch_number)).filter(Boolean))];
    poTypeByBatch = await getProcessOrderPoTypeByBatch(batches);
    if (materialType === "FG") {
      const batchTrackedProcessOrderIds = [...new Set(
        [...poTypeByBatch.values()]
          .filter((owner) => BATCH_TRACKED_PO_TYPES.has(toUpperTrimmedString(owner.po_type)))
          .map((owner) => toTrimmedString(owner.id))
          .filter(Boolean),
      )];
      uniqueLegacyPackingOrderIdByProcessOrderId = await getUniqueFinalPackingOrderIdByProcessOrderIds(
        batchTrackedProcessOrderIds,
        materialId,
      );
    }
  }

  const aggregates = new Map<string, { stock_type: string; qty: number; base_uom_code: string; batch_number: string | null; packing_order_id: string | null }>();
  const fgNetQtyByBatch = new Map<string, number>();
  for (const row of rows) {
    const stockType = toUpperTrimmedString(row.stock_type_code);
    if (!STOCK_TYPES.has(stockType)) continue;
    const sign = toUpperTrimmedString(row.direction) === "OUT" ? -1 : 1;
    const ledgerUomCode = toTrimmedString(row.base_uom_code);
    const conversionFactor = ledgerToMasterFactorByUom.get(ledgerUomCode) ?? 1;
    const qty = Number((parseNullableNumber(row.quantity) ?? 0) * sign * conversionFactor);
    const batchNumber = toTrimmedString(row.batch_number) || null;

    if (materialType === "FG" && batchNumber) {
      const batchKey = `${stockType}::${batchNumber}`;
      const netQty = fgNetQtyByBatch.get(batchKey) ?? 0;
      fgNetQtyByBatch.set(batchKey, Number((netQty + qty).toFixed(4)));
    }

    let key: string;
    let effectiveBatch: string | null = null;
    let effectivePko: string | null = null;

    if (materialType === "SFG" && batchNumber) {
      const owner = poTypeByBatch.get(batchNumber);
      const ownerPoType = toUpperTrimmedString(owner?.po_type);
      if (BATCH_TRACKED_PO_TYPES.has(ownerPoType)) {
        effectiveBatch = batchNumber;
        key = `${stockType}::${batchNumber}`;
      } else {
        key = stockType; // MTS SFG — blended
      }
    } else if (materialType === "FG" && batchNumber) {
      const owner = poTypeByBatch.get(batchNumber);
      const ownerPoType = toUpperTrimmedString(owner?.po_type);
      if (BATCH_TRACKED_PO_TYPES.has(ownerPoType)) {
        const directPkoId = directPkoIdForRow(row);
        const legacyPkoId = uniqueLegacyPackingOrderIdByProcessOrderId.get(toTrimmedString(owner?.id)) || null;
        const batchPkoId = uniqueDirectPkoIdByBatch.get(batchNumber) || null;
        const pkoId = directPkoId || batchPkoId || dispatchPkoByRow.get(row) || legacyPkoId;
        effectiveBatch = batchNumber;
        effectivePko = pkoId;
        key = `${stockType}::${batchNumber}::${pkoId ?? ""}`;
      } else {
        key = stockType; // MTS FG — blended
      }
    } else {
      key = stockType; // RM/PM/INT — always blended
    }

    const current = aggregates.get(key) ?? {
      stock_type: stockType,
      qty: 0,
      base_uom_code: masterBaseUomCode || toTrimmedString(row.base_uom_code),
      batch_number: effectiveBatch,
      packing_order_id: effectivePko,
    };
    current.qty = Number((current.qty + qty).toFixed(4));
    if (!current.base_uom_code) current.base_uom_code = masterBaseUomCode || toTrimmedString(row.base_uom_code);
    aggregates.set(key, current);
  }

  return [...aggregates.values()]
    .filter((entry) => {
      if (!ignoreZeroStock || entry.qty <= 0) return !ignoreZeroStock;
      // A missing PO reference on an OUT movement must not allow a fully
      // depleted FG batch to survive as a positive receipt-only PID row.
      if (materialType === "FG" && entry.batch_number) {
        return (fgNetQtyByBatch.get(`${entry.stock_type}::${entry.batch_number}`) ?? entry.qty) > 0;
      }
      return true;
    })
    .map((entry) => ({
      material_id: materialId,
      stock_type: entry.stock_type,
      book_qty: Number(entry.qty.toFixed(4)),
      base_uom_code: entry.base_uom_code || toTrimmedString(material.base_uom_code),
      batch_number: entry.batch_number,
      packing_order_id: entry.packing_order_id,
    }));
}

type ItemCandidate = {
  material_id: string;
  stock_type: string;
  book_qty: number;
  base_uom_code: string;
  storage_location_id: string;
  batch_number: string | null;
  packing_order_id: string | null;
};

// LOCATION_WISE: every material at ONE location, across every stock type that ever moved there
// (§MI01-ignore-zero-2026-08-14) — ignoreZeroStock=true (default) keeps the original behavior
// (only positive-book-qty combos); false includes net-zero combos too, so a full sweep can catch
// phantom stock (system says 0, physically something's there) as well as confirm true zeros.
async function getLocationWiseCandidates(companyId: string, storageLocationId: string, ignoreZeroStock = true): Promise<ItemCandidate[]> {
  // Paged -- a busy location's ledger history can exceed 1000 rows, and a
  // plain .select() here would silently drop whichever materials' first
  // ledger row happened to land past the cap out of the PID candidate list.
  let ledgerMaterialRows: JsonRecord[];
  try {
    ledgerMaterialRows = await fetchAllRows<JsonRecord>((from, to) =>
      serviceRoleClient
        .schema("erp_inventory")
        .from("stock_ledger")
        .select("material_id")
        .eq("company_id", companyId)
        .eq("storage_location_id", storageLocationId)
        .order("ledger_seq", { ascending: true })
        .range(from, to));
  } catch {
    throw new Error("PI_STOCK_LEDGER_LOOKUP_FAILED");
  }
  const materialIds = [...new Set(ledgerMaterialRows.map((r) => toTrimmedString(r.material_id)).filter(Boolean))];
  const materialInfo = await getMaterialInfo(materialIds);

  const results: ItemCandidate[] = [];
  for (const materialId of materialIds) {
    const material = materialInfo.get(materialId);
    if (!material) continue;
    const snaps = await getBookSnapshotsForMaterial(companyId, storageLocationId, materialId, material, ignoreZeroStock);
    for (const snap of snaps) {
      results.push({ ...snap, storage_location_id: storageLocationId });
    }
  }
  return results;
}

// ITEM_WISE (§119.12): caller supplies [{material_id, stock_type, storage_location_id}] — each can
// be at a DIFFERENT location within the same company. Batch/PO auto-split still applies per item.
async function getItemWiseCandidates(
  companyId: string,
  rawItems: Array<{ material_id: string; stock_type: string; storage_location_id: string }>,
): Promise<ItemCandidate[]> {
  const materialInfo = await getMaterialInfo([...new Set(rawItems.map((i) => i.material_id))]);
  const results: ItemCandidate[] = [];
  for (const target of rawItems) {
    const material = materialInfo.get(target.material_id);
    if (!material) continue;
    const snaps = await getBookSnapshotsForMaterial(companyId, target.storage_location_id, target.material_id, material);
    const matches = snaps.filter((s) => s.stock_type === target.stock_type);
    if (matches.length > 0) {
      for (const snap of matches) {
        results.push({ ...snap, storage_location_id: target.storage_location_id });
      }
    } else {
      // Not currently in stock at this location — "found but not in system" case (§119.12 step 2).
      // book_qty=0, allowed for RM/PM/INT and blended SFG/FG only (batch/PO can't be guessed).
      if (PI_BLENDED_MATERIAL_TYPES.has(toUpperTrimmedString(material.material_type))) {
        results.push({
          material_id: target.material_id,
          stock_type: target.stock_type,
          book_qty: 0,
          base_uom_code: toTrimmedString(material.base_uom_code),
          storage_location_id: target.storage_location_id,
          batch_number: null,
          packing_order_id: null,
        });
      }
    }
  }
  return results;
}

async function listCompanyMappedMaterialIds(
  companyId: string,
  materialIds: string[],
): Promise<Set<string>> {
  const uniqueMaterialIds = [...new Set(materialIds.map((entry) => toTrimmedString(entry)).filter(Boolean))];
  if (uniqueMaterialIds.length === 0) {
    return new Set();
  }

  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("material_company_ext")
    .select("material_id")
    .eq("company_id", companyId)
    .in("material_id", uniqueMaterialIds);

  if (error) {
    throw new Error("PI_COMPANY_MATERIAL_LOOKUP_FAILED");
  }

  return new Set(((data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.material_id)).filter(Boolean));
}

async function getManualWiseCandidates(
  companyId: string,
  rawItems: Array<{ material_id: string; stock_type: string; storage_location_id: string }>,
): Promise<ItemCandidate[]> {
  const targets = rawItems.filter((entry) => entry.material_id && entry.storage_location_id && STOCK_TYPES.has(entry.stock_type));
  const materialInfo = await getMaterialInfo([...new Set(targets.map((entry) => entry.material_id))]);
  const mappedMaterialIds = await listCompanyMappedMaterialIds(companyId, targets.map((entry) => entry.material_id));
  const results: ItemCandidate[] = [];

  for (const target of targets) {
    const material = materialInfo.get(target.material_id);
    if (!material) {
      throw new Error("PI_ITEM_MATERIAL_INVALID");
    }
    if (!mappedMaterialIds.has(target.material_id)) {
      throw new Error("PI_COMPANY_MATERIAL_SCOPE_INVALID");
    }

    const locScope = await getStorageLocationScope(target.storage_location_id, companyId);
    if (locScope.company_id !== companyId) {
      throw new Error("PI_STORAGE_LOCATION_SCOPE_NOT_FOUND");
    }

    const snaps = await getBookSnapshotsForMaterial(companyId, target.storage_location_id, target.material_id, material);
    const matches = snaps.filter((entry) => entry.stock_type === target.stock_type);
    if (matches.length > 0) {
      for (const snap of matches) {
        results.push({ ...snap, storage_location_id: target.storage_location_id });
      }
      continue;
    }

    results.push({
      material_id: target.material_id,
      stock_type: target.stock_type,
      book_qty: 0,
      base_uom_code: toTrimmedString(material.base_uom_code),
      storage_location_id: target.storage_location_id,
      batch_number: null,
      packing_order_id: null,
    });
  }

  return results;
}

async function checkPostingBlock(
  companyId: string,
  materialId: string,
  storageLocationId: string,
  stockType: string,
  batchNumber: string | null,
): Promise<{ pi_document_id: string; document_number: string } | null> {
  let query = serviceRoleClient
    .schema("erp_inventory")
    .from("physical_inventory_block")
    .select("pi_document_id")
    .eq("company_id", companyId)
    .eq("material_id", materialId)
    .eq("storage_location_id", storageLocationId)
    .eq("stock_type", stockType);
  query = batchNumber ? query.eq("batch_number", batchNumber) : query.is("batch_number", null);
  const { data, error } = await query.maybeSingle();

  if (error) {
    throw new Error("PI_BLOCK_LOOKUP_FAILED");
  }
  if (!data?.pi_document_id) return null;

  const { data: doc, error: docError } = await serviceRoleClient
    .schema("erp_procurement")
    .from("physical_inventory_document")
    .select("id, document_number, status")
    .eq("id", String(data.pi_document_id))
    .maybeSingle();
  if (docError) {
    throw new Error("PI_BLOCK_LOOKUP_FAILED");
  }

  const documentStatus = toUpperTrimmedString(doc?.status);
  const isActiveBlockDocument = documentStatus === "OPEN" || documentStatus === "COUNTED" || documentStatus === "PENDING_APPROVAL";
  if (!doc?.id || !isActiveBlockDocument) {
    let cleanupQuery = serviceRoleClient
      .schema("erp_inventory")
      .from("physical_inventory_block")
      .delete()
      .eq("material_id", materialId)
      .eq("storage_location_id", storageLocationId)
      .eq("stock_type", stockType)
      .eq("pi_document_id", String(data.pi_document_id));
    cleanupQuery = batchNumber ? cleanupQuery.eq("batch_number", batchNumber) : cleanupQuery.is("batch_number", null);
    const { error: cleanupError } = await cleanupQuery;
    if (cleanupError) {
      throw new Error("PI_BLOCK_RELEASE_FAILED");
    }
    return null;
  }

  return {
    pi_document_id: String(data.pi_document_id),
    document_number: toTrimmedString(doc?.document_number),
  };
}

function blockedResponse(req: Request, ctx: ProcurementHandlerContext, block: { pi_document_id: string; document_number: string }): Response {
  // §119.9 decision 2 — informative, not a bare 409: caller learns WHICH PID document is
  // responsible so the frontend can show a proper modal instead of a generic toast.
  return piErrorResponse(
    req,
    ctx,
    "MATERIAL_POSTING_BLOCKED",
    409,
    `This item is blocked by active Physical Inventory ${block.document_number}.`,
    { pi_document_id: block.pi_document_id, pi_document_number: block.document_number },
  );
}

function getPIBlockKey(candidate: { material_id: string; storage_location_id: string; stock_type: string; batch_number: string | null }): string {
  return `${candidate.material_id}::${candidate.storage_location_id}::${candidate.stock_type}::${candidate.batch_number ?? ""}`;
}

function buildUniquePIBlockPayload(
  companyId: string,
  candidates: Array<{ material_id: string; storage_location_id: string; stock_type: string; batch_number: string | null }>,
  documentId: string,
): Array<{ company_id: string; material_id: string; storage_location_id: string; stock_type: string; batch_number: string | null; pi_document_id: string }> {
  const unique = new Map<string, { company_id: string; material_id: string; storage_location_id: string; stock_type: string; batch_number: string | null; pi_document_id: string }>();
  for (const candidate of candidates) {
    const key = getPIBlockKey(candidate);
    if (!unique.has(key)) {
      unique.set(key, {
        company_id: companyId,
        material_id: candidate.material_id,
        storage_location_id: candidate.storage_location_id,
        stock_type: candidate.stock_type,
        batch_number: candidate.batch_number,
        pi_document_id: documentId,
      });
    }
  }
  return [...unique.values()];
}

async function cleanupPIDDraftCreation(documentId: string): Promise<void> {
  const { error: blockCleanupError } = await serviceRoleClient
    .schema("erp_inventory")
    .from("physical_inventory_block")
    .delete()
    .eq("pi_document_id", documentId);
  if (blockCleanupError) {
    throw new Error("PI_CREATE_ROLLBACK_FAILED");
  }

  const { error: itemCleanupError } = await serviceRoleClient
    .schema("erp_procurement")
    .from("physical_inventory_item")
    .delete()
    .eq("document_id", documentId);
  if (itemCleanupError) {
    throw new Error("PI_CREATE_ROLLBACK_FAILED");
  }

  const { error: documentCleanupError } = await serviceRoleClient
    .schema("erp_procurement")
    .from("physical_inventory_document")
    .delete()
    .eq("id", documentId);
  if (documentCleanupError) {
    throw new Error("PI_CREATE_ROLLBACK_FAILED");
  }
}

async function cleanupPIDItemCreation(
  documentId: string,
  itemId: string,
  materialId: string,
  storageLocationId: string,
  stockType: string,
  batchNumber: string | null,
): Promise<void> {
  let blockCleanupQuery = serviceRoleClient
    .schema("erp_inventory")
    .from("physical_inventory_block")
    .delete()
    .eq("pi_document_id", documentId)
    .eq("material_id", materialId)
    .eq("storage_location_id", storageLocationId)
    .eq("stock_type", stockType);
  blockCleanupQuery = batchNumber ? blockCleanupQuery.eq("batch_number", batchNumber) : blockCleanupQuery.is("batch_number", null);
  const { error: blockCleanupError } = await blockCleanupQuery;
  if (blockCleanupError) {
    throw new Error("PI_ITEM_ADD_ROLLBACK_FAILED");
  }

  const { error: itemCleanupError } = await serviceRoleClient
    .schema("erp_procurement")
    .from("physical_inventory_item")
    .delete()
    .eq("id", itemId)
    .eq("document_id", documentId);
  if (itemCleanupError) {
    throw new Error("PI_ITEM_ADD_ROLLBACK_FAILED");
  }
}

async function countNullPhysicalQty(documentId: string): Promise<number> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("physical_inventory_item")
    .select("id")
    .eq("document_id", documentId)
    .is("physical_qty", null);

  if (error) {
    throw new Error("PI_ITEM_COUNT_LOOKUP_FAILED");
  }

  return Number((data ?? []).length);
}

async function loadPidApproverRules(companyId: string): Promise<ApproverMapRow[]> {
  const { data, error } = await serviceRoleClient
    .schema("acl")
    .from("approver_map")
    .select("approver_user_id, approver_role_code, approver_work_context_id, resource_code, action_code, scope_type, subject_user_id, subject_work_context_id, subject_role_code, approval_stage")
    .eq("resource_code", PID_RESOURCE)
    .eq("action_code", "APPROVE")
    .eq("company_id", companyId);

  if (error) {
    throw new Error("PI_APPROVER_LOOKUP_FAILED");
  }

  return (data as ApproverMapRow[] | null) ?? [];
}

async function getUserRoleCode(userId: string): Promise<string | null> {
  const { data, error } = await serviceRoleClient
    .schema("erp_acl")
    .from("user_roles")
    .select("role_code")
    .eq("auth_user_id", userId)
    .maybeSingle();

  if (error || !data) return null;
  return String((data as Record<string, unknown>).role_code ?? "") || null;
}

// §119.5 / 2026-08-15 correction — IN01 approval must now follow the same generic
// approver_map-driven mechanism as PO/STO, keyed to the person who explicitly submits the
// document for approval (`submitted_by`). Counting may be multi-user, but the maker-checker
// workflow itself formally starts at Submit, not at every earlier count keystroke.
async function resolvePidActionAuthority(
  ctx: ProcurementHandlerContext,
  document: PidRow,
): Promise<{ allowed: boolean; selfApproval?: boolean }> {
  if (isCompanyScopeAdminBypass(ctx) || hasBlanketApprovalOverride(ctx)) {
    return { allowed: true };
  }

  const companyId = toTrimmedString(document.company_id);
  const submittedBy = toTrimmedString(document.submitted_by);
  if (!submittedBy) {
    throw new Error("PI_SUBMITTER_REQUIRED");
  }

  if (submittedBy === ctx.auth_user_id) {
    return { allowed: false, selfApproval: true };
  }

  const rules = await loadPidApproverRules(companyId);
  if (rules.length === 0) {
    return { allowed: false };
  }

  const submitterRoleCode = await getUserRoleCode(submittedBy);
  const scopedRules = pickScopedApproverRules(
    {
      resource_code: PID_RESOURCE,
      action_code: "APPROVE",
      requester_auth_user_id: submittedBy,
      requester_role_code: submitterRoleCode,
    },
    rules,
  );

  const allowed = scopedRules.length > 0
    ? matchesApprover(scopedRules, {
      auth_user_id: ctx.auth_user_id,
      roleCode: ctx.roleCode,
      approverWorkContextIds: await loadApproverWorkContextIds(serviceRoleClient, ctx.auth_user_id, companyId),
    })
    : false;

  return { allowed };
}

function isItemFullyProcessed(item: PiItemRow): boolean {
  const physicalQty = parseNullableNumber(item.physical_qty);
  const differenceQty = parseNullableNumber(item.difference_qty) ?? 0;
  return physicalQty !== null && (differenceQty === 0 || Boolean(item.posted_stock_document_id));
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// MI01 — Create
// ═══════════════════════════════════════════════════════════════════════════════════════

export async function createPIDHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    const companyId = toTrimmedString(body.company_id);
    const storageLocationId = toTrimmedString(body.storage_location_id);
    const countDate = toTrimmedString(body.count_date);
    const postingDate = toTrimmedString(body.posting_date) || countDate;
    const mode = toUpperTrimmedString(body.mode);
    const notes = toTrimmedString(body.notes);
    const isOpeningStockSource = body.is_opening_stock_source === true;
    // §MI01-ignore-zero-2026-08-14 — LOCATION_WISE only (ITEM_WISE already has its own explicit
    // "found but not in system" zero-qty handling per row, §119.12). Defaults true (unchanged
    // existing behavior) unless the caller explicitly opts into a full sweep.
    const ignoreZeroStock = body.ignore_zero_stock !== false;
    const rawItems = Array.isArray(body.items) ? (body.items as JsonRecord[]) : [];

    if (!companyId || !countDate || !postingDate || !PID_MODES.has(mode)) {
      return piErrorResponse(req, ctx, "PI_CREATE_INVALID", 400, "company_id, count_date, posting_date, and valid mode are required.");
    }
    if (mode === "LOCATION_WISE" && !storageLocationId) {
      return piErrorResponse(req, ctx, "PI_CREATE_INVALID", 400, "storage_location_id is required for LOCATION_WISE mode.");
    }

    await assertPIDCompanyEditAccess(ctx, companyId);

    let candidates: ItemCandidate[];
    if (mode === "LOCATION_WISE") {
      const locScope = await getStorageLocationScope(storageLocationId, companyId);
      if (locScope.company_id !== companyId) {
        return piErrorResponse(req, ctx, "PI_CREATE_INVALID", 400, "storage_location_id does not belong to company_id.");
      }
      candidates = await getLocationWiseCandidates(companyId, storageLocationId, ignoreZeroStock);
    } else if (mode === "ITEM_WISE") {
      const targetItems = rawItems
        .map((entry) => ({
          material_id: toTrimmedString(entry.material_id),
          stock_type: toUpperTrimmedString(entry.stock_type),
          storage_location_id: toTrimmedString(entry.storage_location_id),
        }))
        .filter((entry) => entry.material_id && entry.storage_location_id && STOCK_TYPES.has(entry.stock_type));
      candidates = targetItems.length > 0 ? await getItemWiseCandidates(companyId, targetItems) : [];
    } else {
      const targetItems = rawItems
        .map((entry) => ({
          material_id: toTrimmedString(entry.material_id),
          stock_type: toUpperTrimmedString(entry.stock_type),
          storage_location_id: toTrimmedString(entry.storage_location_id),
        }))
        .filter((entry) => entry.material_id && entry.storage_location_id && STOCK_TYPES.has(entry.stock_type));
      candidates = targetItems.length > 0 ? await getManualWiseCandidates(companyId, targetItems) : [];
    }

    if (mode !== "LOCATION_WISE" && candidates.length === 0) {
      return piErrorResponse(req, ctx, "PI_CREATE_INVALID", 400, "At least one valid PI item is required for this mode.");
    }

    const materialNameById = new Map(
      [...(await getMaterialInfo([...new Set(candidates.map((candidate) => candidate.material_id))])).entries()]
        .map(([materialId, material]) => [materialId, toTrimmedString(material.material_name) || toTrimmedString(material.pace_code) || materialId]),
    );
    candidates.sort((left, right) => comparePiItemDisplayOrder(left as unknown as JsonRecord, right as unknown as JsonRecord, materialNameById));

    // §119.12 step 6 — check every staged combo's block BEFORE creating anything.
    for (const candidate of candidates) {
      const block = await checkPostingBlock(companyId, candidate.material_id, candidate.storage_location_id, candidate.stock_type, candidate.batch_number);
      if (block) return blockedResponse(req, ctx, block);
    }

    const documentNumber = await generateProcurementDocNumber("PI");
    const { data: document, error: documentError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_document")
      .insert({
        document_number: documentNumber,
        company_id: companyId,
        storage_location_id: mode === "LOCATION_WISE" ? storageLocationId : null,
        count_date: countDate,
        posting_date: postingDate,
        mode,
        status: "OPEN",
        notes: notes || null,
        is_opening_stock_source: isOpeningStockSource,
        created_by: ctx.auth_user_id,
      })
      .select("*")
      .single();

    if (documentError || !document) {
      return piErrorResponse(req, ctx, "PI_CREATE_FAILED", 500, "Unable to create physical inventory document.");
    }

    if (candidates.length > 0) {
      const itemPayload = candidates.map((candidate, index) => ({
        document_id: document.id,
        line_number: index + 1,
        material_id: candidate.material_id,
        stock_type: candidate.stock_type,
        storage_location_id: candidate.storage_location_id,
        batch_number: candidate.batch_number,
        packing_order_id: candidate.packing_order_id,
        book_qty: candidate.book_qty,
        base_uom_code: candidate.base_uom_code,
      }));

      const { error: itemError } = await serviceRoleClient
        .schema("erp_procurement")
        .from("physical_inventory_item")
        .insert(itemPayload);

      if (itemError) {
        await cleanupPIDDraftCreation(String(document.id));
        return piErrorResponse(req, ctx, "PI_ITEM_CREATE_FAILED", 500, "Unable to create physical inventory items.");
      }

      const blockPayload = buildUniquePIBlockPayload(companyId, candidates, String(document.id));
      const { error: blockError } = await serviceRoleClient
        .schema("erp_inventory")
        .from("physical_inventory_block")
        .insert(blockPayload);

      if (blockError) {
        await cleanupPIDDraftCreation(String(document.id));
        const status = String(blockError.code || "").startsWith("23") ? 409 : 500;
        return piErrorResponse(
          req,
          ctx,
          status === 409 ? "MATERIAL_POSTING_BLOCKED" : "PI_BLOCK_CREATE_FAILED",
          status,
          status === 409 ? "Material has an active physical inventory count in progress." : "Unable to create physical inventory posting blocks.",
        );
      }
    }

    return okResponse(await hydratePID(String(document.id)), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_CREATE_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "MATERIAL_POSTING_BLOCKED" ? 409 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// List / Get / Print-detail (MI03)
// ═══════════════════════════════════════════════════════════════════════════════════════

export async function listPIDsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const status = toUpperTrimmedString(url.searchParams.get("status"));
    // §Q2-2026-09-29 (business owner) — IN01 list page needs a Count Date range so a supervisor
    // can pull "everything created for tomorrow's count" the same day it's generated, not just
    // the most recent 100 documents.
    const countDateFrom = toTrimmedString(url.searchParams.get("count_date_from"));
    const countDateTo = toTrimmedString(url.searchParams.get("count_date_to"));
    const limit = parsePositiveInt(url.searchParams.get("limit"), 100);

    let query = serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_document")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);

    if (status && PID_STATUSES.has(status)) {
      query = query.eq("status", status);
    }
    if (countDateFrom) query = query.gte("count_date", countDateFrom);
    if (countDateTo) query = query.lte("count_date", countDateTo);

    const scopedCompanyIds = await listPIScopedCompanyIds(ctx);
    if (scopedCompanyIds && scopedCompanyIds.length === 0) {
      return okResponse({ items: [] }, ctx.request_id, req);
    }
    if (scopedCompanyIds) {
      query = query.in("company_id", scopedCompanyIds);
    }

    const { data, error } = await query;
    if (error) {
      return piErrorResponse(req, ctx, "PI_LIST_FAILED", 500, "Unable to list physical inventory documents.");
    }

    const rows = (data ?? []) as PidRow[];
    const documentIds = rows.map((row) => String(row.id)).filter(Boolean);
    const counts = new Map<string, { item_count: number; counted_count: number }>();

    if (documentIds.length > 0) {
      const { data: items, error: itemError } = await serviceRoleClient
        .schema("erp_procurement")
        .from("physical_inventory_item")
        .select("document_id, physical_qty")
        .in("document_id", documentIds);

      if (itemError) {
        return piErrorResponse(req, ctx, "PI_LIST_COUNTS_FAILED", 500, "Unable to load item counts.");
      }

      for (const item of items ?? []) {
        const documentId = String(item.document_id ?? "");
        if (!documentId) continue;
        const current = counts.get(documentId) ?? { item_count: 0, counted_count: 0 };
        current.item_count += 1;
        if (item.physical_qty !== null && item.physical_qty !== undefined) {
          current.counted_count += 1;
        }
        counts.set(documentId, current);
      }
    }

    // §8A — companies/locations resolved for display, never raw UUIDs.
    const companyIds = [...new Set(rows.map((r) => toTrimmedString(r.company_id)).filter(Boolean))];
    const { data: companyRows } = companyIds.length
      ? await serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name").in("id", companyIds)
      : { data: [] };
    const companyMap = new Map(((companyRows ?? []) as JsonRecord[]).map((c) => [String(c.id), c]));

    // Only LOCATION_WISE PIDs carry a header-level storage_location_id
    // (ITEM_WISE/MANUAL_WISE span multiple locations per line instead) --
    // found live 2026-09-30, CMP003: the column was always populated
    // correctly at create time, but this list handler's own `.select("*")`
    // returned it as a raw UUID and the frontend grid never had a column
    // for it at all, so the list never showed which location a PID covers.
    const locationIds = [...new Set(rows.map((r) => toTrimmedString(r.storage_location_id)).filter(Boolean))];
    let locationRows: JsonRecord[];
    try {
      locationRows = locationIds.length
        ? await fetchInChunks<JsonRecord>(locationIds, (idChunk) =>
          serviceRoleClient.schema("erp_inventory").from("storage_location_master")
            .select("id, code, name").in("id", idChunk))
        : [];
    } catch {
      return piErrorResponse(req, ctx, "PI_LIST_LOCATION_LOOKUP_FAILED", 500, "Unable to resolve storage locations.");
    }
    const locationMap = new Map(locationRows.map((l) => [String(l.id), l]));

    return okResponse(
      {
        items: rows.map((row) => {
          const company = companyMap.get(toTrimmedString(row.company_id));
          const location = locationMap.get(toTrimmedString(row.storage_location_id));
          return {
            ...row,
            company_code: company?.company_code ?? null,
            company_name: company?.company_name ?? null,
            storage_location_code: location?.code ?? null,
            storage_location_name: location?.name ?? null,
            item_count: counts.get(String(row.id))?.item_count ?? 0,
            counted_count: counts.get(String(row.id))?.counted_count ?? 0,
          };
        }),
      },
      ctx.request_id,
      req,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_LIST_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// MI04/MI05 standalone entry (§MI04-MI05-sidebar-restore) — user types the PID number on the
// page itself (SAP T-code style) instead of the URL already carrying an :id. Looks the document
// up WITHOUT company scoping first so a cross-company hit can return a specific, honest message
// ("this PID is not for your company") instead of an indistinguishable 404.
export async function resolvePIDByNumberHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  return resolvePIDByNumberForResource(req, ctx, PID_RESOURCE);
}

async function resolvePIDByNumberForResource(
  req: Request,
  ctx: ProcurementHandlerContext,
  resourceCode: string,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const documentNumber = toTrimmedString(url.searchParams.get("document_number"));
    if (!documentNumber) {
      return piErrorResponse(req, ctx, "PI_DOCUMENT_NUMBER_REQUIRED", 400, "PID number is required.");
    }

    const { data, error } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_document")
      .select("id, company_id, status, count_date, mode")
      .eq("document_number", documentNumber)
      .maybeSingle();

    if (error) {
      return piErrorResponse(req, ctx, "PI_RESOLVE_FAILED", 500, "Unable to look up this PID number.");
    }
    if (!data?.id) {
      return piErrorResponse(req, ctx, "PI_NOT_FOUND", 404, "No physical inventory document found with this number.");
    }

    const companyId = toTrimmedString(data.company_id);
    const scopedCompanyIds = await listPIScopedCompanyIds(ctx);
    if (scopedCompanyIds && !scopedCompanyIds.includes(companyId)) {
      return piErrorResponse(req, ctx, "PI_WRONG_COMPANY", 403, "This PID is not for your company.");
    }
    await assertPIDCompanyResourceAccess(ctx, companyId, resourceCode, "VIEW");

    const { data: companyRow } = await serviceRoleClient
      .schema("erp_master")
      .from("companies")
      .select("company_code, company_name")
      .eq("id", companyId)
      .maybeSingle();

    return okResponse(
      {
        id: data.id,
        document_number: documentNumber,
        company_id: companyId,
        company_code: companyRow?.company_code ?? null,
        company_name: companyRow?.company_name ?? null,
        status: data.status,
        count_date: data.count_date ?? null,
        mode: data.mode ?? null,
      },
      ctx.request_id,
      req,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_RESOLVE_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

export async function resolvePIDByNumberForCountHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  return resolvePIDByNumberForResource(req, ctx, PID_COUNT_RESOURCE);
}

export async function resolvePIDByNumberForRecountHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  return resolvePIDByNumberForResource(req, ctx, PID_RECOUNT_RESOURCE);
}

export async function getPIDHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  return getPIDForResource(req, ctx, PID_RESOURCE, "VIEW");
}

async function getPIDForResource(
  req: Request,
  ctx: ProcurementHandlerContext,
  resourceCode: string,
  action: "VIEW" | "WRITE",
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const documentId = getDocumentIdFromPath(req);
    if (!documentId) {
      return piErrorResponse(req, ctx, "PI_ID_REQUIRED", 400, "Physical inventory document id is required.");
    }

    const document = await fetchPID(documentId);
    await assertPIDCompanyResourceAccess(ctx, toTrimmedString(document.company_id), resourceCode, action);
    const hydrated = await hydratePID(documentId);

    // §8A — resolve material/location names in bulk, never raw UUIDs in the response.
    const items = (hydrated.items as JsonRecord[]) ?? [];
    const materialIds = [...new Set(items.map((i) => toTrimmedString(i.material_id)).filter(Boolean))];
    const locationIds = [...new Set([
      toTrimmedString(document.storage_location_id),
      ...items.map((i) => toTrimmedString(i.storage_location_id)),
    ].filter(Boolean))];

    // FG Scenario 2 (variable-fill MTO/HPS/MTEST barrels/IBCs, §UoM-2026-08-14) — an item's
    // packing_order carries the per-instance fill (fill_qty_per_pack), since there is no
    // material-level fixed conversion for these pack codes (Bag/Barrel qty varies PO to PO,
    // §83.14 balance-barrel). Frontend uses this as a "Per-Pack Qty" default and lets the
    // counter type "Num Pack" blind — it does NOT expose num_packs from the PO record itself,
    // that would just be the book count again.
    const packingOrderIds = [...new Set(items.map((i) => toTrimmedString(i.packing_order_id)).filter(Boolean))];
    const companyId = toTrimmedString(document.company_id);
    const [materialRows, locationRows, packingOrderRows, companyRows] = await Promise.all([
      materialIds.length
        // §PID-print-2026-08-14 — external_code, for the Print (MI21) sheet's own "External
        // Code" column. Per §83.3 this is reporting-only and RM/PM often has none — the
        // frontend must fall back to "—", never assume every material carries it.
        ? serviceRoleClient.schema("erp_master").from("material_master").select("id, pace_code, material_name, material_type, external_code").in("id", materialIds)
        : Promise.resolve({ data: [] as JsonRecord[] }),
      locationIds.length
        ? serviceRoleClient.schema("erp_inventory").from("storage_location_master").select("id, code, name").in("id", locationIds)
        : Promise.resolve({ data: [] as JsonRecord[] }),
      packingOrderIds.length
        ? serviceRoleClient.schema("erp_production").from("packing_order").select("id, po_number, fill_qty_per_pack").in("id", packingOrderIds)
        : Promise.resolve({ data: [] as JsonRecord[] }),
      // §8A — getPIDHandler never resolved company_name/company_code at all (only the list and
      // resolve-by-number endpoints did), so Detail/Print/MI04/MI05 always showed a blank
      // Company field. Fixed alongside the storage-location column-name bug found in the same pass.
      companyId
        ? serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name").eq("id", companyId).maybeSingle()
        : Promise.resolve({ data: null as JsonRecord | null }),
    ]);

    const materialMap = new Map(((materialRows.data ?? []) as JsonRecord[]).map((m) => [String(m.id), m]));
    const locationMap = new Map(((locationRows.data ?? []) as JsonRecord[]).map((l) => [String(l.id), l]));
    const packingOrderMap = new Map(((packingOrderRows.data ?? []) as JsonRecord[]).map((p) => [String(p.id), p]));
    const company = companyRows.data as JsonRecord | null;
    const sortedItems = items
      .map((item) => {
        const material = materialMap.get(toTrimmedString(item.material_id));
        const location = locationMap.get(toTrimmedString(item.storage_location_id));
        const packingOrder = packingOrderMap.get(toTrimmedString(item.packing_order_id));
        return {
          ...item,
          material_pace_code: material?.pace_code ?? null,
          material_name: material?.material_name ?? null,
          material_type: material?.material_type ?? null,
          material_external_code: material?.external_code ?? null,
          storage_location_code: location?.code ?? null,
          storage_location_name: location?.name ?? null,
          packing_order_number: packingOrder?.po_number ?? null,
          packing_order_fill_qty_per_pack: packingOrder?.fill_qty_per_pack ?? null,
        };
      })
      .sort((left, right) => comparePiItemDisplayOrder(left, right))
      .map((item, index) => ({
        ...item,
        line_number: index + 1,
      }));

    // §119 blind-count principle (business owner, 2026-09-29) — MI04 AND MI05 must both be
    // genuinely blind, not just hidden in the UI. Strip book_qty/difference_qty from the wire
    // payload itself for both count-entry resources so a network-tools-savvy counter can't see
    // the book figure either. MI02/MI03 (PID_RESOURCE) and MI20 keep them — those are review/
    // reporting surfaces, not the blind-entry moment.
    const isBlindCountResource = resourceCode === PID_COUNT_RESOURCE || resourceCode === PID_RECOUNT_RESOURCE;
    const responseItems = isBlindCountResource
      ? sortedItems.map(({ book_qty: _bookQty, difference_qty: _differenceQty, ...rest }) => rest)
      : sortedItems;

    return okResponse(
      {
        ...hydrated,
        company_code: company?.company_code ?? null,
        company_name: company?.company_name ?? null,
        storage_location_code: locationMap.get(toTrimmedString(document.storage_location_id))?.code ?? null,
        storage_location_name: locationMap.get(toTrimmedString(document.storage_location_id))?.name ?? null,
        items: responseItems,
      },
      ctx.request_id,
      req,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_FETCH_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "PI_DOCUMENT_NOT_FOUND" ? 404 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

export async function getPIDCountWorkspaceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  return getPIDForResource(req, ctx, PID_COUNT_RESOURCE, "VIEW");
}

export async function getPIDRecountWorkspaceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  return getPIDForResource(req, ctx, PID_RECOUNT_RESOURCE, "VIEW");
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// MI02 — item add / remove / document cancel
// ═══════════════════════════════════════════════════════════════════════════════════════

export async function addPIItemHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const documentId = getDocumentIdFromPath(req);
    const body = await parseBody(req);
    const materialId = toTrimmedString(body.material_id);
    const stockType = toUpperTrimmedString(body.stock_type);
    const storageLocationId = toTrimmedString(body.storage_location_id);

    if (!documentId || !materialId || !storageLocationId || !STOCK_TYPES.has(stockType)) {
      return piErrorResponse(req, ctx, "PI_ITEM_ADD_INVALID", 400, "document id, material_id, storage_location_id, and valid stock_type are required.");
    }

    const document = await fetchPID(documentId);
    await assertPIDCompanyEditAccess(ctx, toTrimmedString(document.company_id));
    if (toUpperTrimmedString(document.status) !== "OPEN") {
      return piErrorResponse(req, ctx, "PI_ITEM_ADD_BLOCKED", 409, "Items can only be added while PI document is OPEN.");
    }

    const locScope = await getStorageLocationScope(storageLocationId, toTrimmedString(document.company_id));
    if (locScope.company_id !== toTrimmedString(document.company_id)) {
      return piErrorResponse(req, ctx, "PI_ITEM_ADD_INVALID", 400, "storage_location_id does not belong to this document's company.");
    }

    const materialInfo = await getMaterialInfo([materialId]);
    const material = materialInfo.get(materialId);
    if (!material || !PI_MATERIAL_TYPES.has(toUpperTrimmedString(material.material_type))) {
      return piErrorResponse(req, ctx, "PI_ITEM_MATERIAL_INVALID", 400, "Only RM, PM, Intermediate, SFG, and FG materials are allowed.");
    }

    const snaps = await getBookSnapshotsForMaterial(toTrimmedString(document.company_id), storageLocationId, materialId, material);
    const matches = snaps.filter((s) => s.stock_type === stockType);
    const targets = matches.length > 0
      ? matches
      : PI_BLENDED_MATERIAL_TYPES.has(toUpperTrimmedString(material.material_type))
        ? [{ material_id: materialId, stock_type: stockType, book_qty: 0, base_uom_code: toTrimmedString(material.base_uom_code), batch_number: null, packing_order_id: null }]
        : [];

    if (targets.length === 0) {
      return piErrorResponse(req, ctx, "PI_ITEM_NOT_FOUND_AT_LOCATION", 404, "No stock found for this material/stock type at the selected location.");
    }

    for (const target of targets) {
      const block = await checkPostingBlock(toTrimmedString(document.company_id), materialId, storageLocationId, stockType, target.batch_number);
      if (block) return blockedResponse(req, ctx, block);
    }

    const existingItems = await fetchPIItems(documentId);
    const insertedItems: JsonRecord[] = [];
    let lineOffset = existingItems.length;

    // DEPENDENT: line_number must stay sequential and blocks must not double-insert for the
    // same (material, location, batch) if this material spans multiple batches/POs.
    for (const target of targets) {
      lineOffset += 1;
      const { data: item, error: itemError } = await serviceRoleClient
        .schema("erp_procurement")
        .from("physical_inventory_item")
        .insert({
          document_id: documentId,
          line_number: lineOffset,
          material_id: materialId,
          stock_type: stockType,
          storage_location_id: storageLocationId,
          batch_number: target.batch_number,
          packing_order_id: target.packing_order_id,
          book_qty: Number((target.book_qty ?? 0).toFixed(4)),
          base_uom_code: target.base_uom_code || toTrimmedString(material.base_uom_code),
        })
        .select("*")
        .single();

      if (itemError || !item) {
        const status = String(itemError?.code || "").startsWith("23") ? 409 : 500;
        return piErrorResponse(req, ctx, status === 409 ? "PI_ITEM_ALREADY_EXISTS" : "PI_ITEM_ADD_FAILED", status, status === 409 ? "PI item already exists for this material/location/batch." : "Unable to add PI item.");
      }

      const { error: blockError } = await serviceRoleClient
        .schema("erp_inventory")
        .from("physical_inventory_block")
        .insert({
          company_id: toTrimmedString(document.company_id),
          material_id: materialId,
          storage_location_id: storageLocationId,
          stock_type: stockType,
          batch_number: target.batch_number,
          pi_document_id: documentId,
        });

      if (blockError) {
        const existingBlock = await checkPostingBlock(toTrimmedString(document.company_id), materialId, storageLocationId, stockType, target.batch_number ?? null);
        if (existingBlock?.pi_document_id === documentId) {
          insertedItems.push(item);
          continue;
        }
        await cleanupPIDItemCreation(documentId, String(item.id), materialId, storageLocationId, stockType, target.batch_number ?? null);
        const status = String(blockError.code || "").startsWith("23") ? 409 : 500;
        return piErrorResponse(
          req,
          ctx,
          status === 409 ? "MATERIAL_POSTING_BLOCKED" : "PI_BLOCK_CREATE_FAILED",
          status,
          status === 409 ? "Material has an active physical inventory count in progress." : "Unable to create physical inventory posting block.",
        );
      }

      insertedItems.push(item);
    }

    return okResponse({ items: insertedItems }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_ITEM_ADD_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "MATERIAL_POSTING_BLOCKED" ? 409 : code === "PI_DOCUMENT_NOT_FOUND" ? 404 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// MI02 — remove an uncounted item (§119.11: counted items cannot be casually removed).
export async function removePIItemHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const documentId = getDocumentIdFromPath(req);
    const itemId = getItemIdFromPath(req);
    if (!documentId || !itemId) {
      return piErrorResponse(req, ctx, "PI_ITEM_REMOVE_INVALID", 400, "document id and item id are required.");
    }

    const document = await fetchPID(documentId);
    await assertPIDCompanyEditAccess(ctx, toTrimmedString(document.company_id));
    if (toUpperTrimmedString(document.status) !== "OPEN") {
      return piErrorResponse(req, ctx, "PI_ITEM_REMOVE_BLOCKED", 409, "Items can only be removed while PI document is OPEN.");
    }

    const { data: item, error: itemError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_item")
      .select("*")
      .eq("id", itemId)
      .eq("document_id", documentId)
      .maybeSingle();
    if (itemError) throw new Error("PI_ITEM_REMOVE_FAILED");
    if (!item) return piErrorResponse(req, ctx, "PI_ITEM_NOT_FOUND", 404, "Item not found on this document.");
    if (item.physical_qty !== null && item.physical_qty !== undefined) {
      return piErrorResponse(req, ctx, "PI_ITEM_ALREADY_COUNTED", 409, "A counted item cannot be removed — request a recount and enter zero if it is genuinely absent.");
    }

    const { error: deleteError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_item")
      .delete()
      .eq("id", itemId);
    if (deleteError) throw new Error("PI_ITEM_REMOVE_FAILED");

    let blockQuery = serviceRoleClient
      .schema("erp_inventory")
      .from("physical_inventory_block")
      .delete()
      .eq("pi_document_id", documentId)
      .eq("material_id", String(item.material_id))
      .eq("storage_location_id", String(item.storage_location_id))
      .eq("stock_type", toUpperTrimmedString(item.stock_type));
    blockQuery = item.batch_number
      ? blockQuery.eq("batch_number", String(item.batch_number))
      : blockQuery.is("batch_number", null);
    const { error: blockDeleteError } = await blockQuery;
    if (blockDeleteError) throw new Error("PI_BLOCK_RELEASE_FAILED");

    return okResponse(await hydratePID(documentId), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_ITEM_REMOVE_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "PI_DOCUMENT_NOT_FOUND" ? 404 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// MI02 — cancel the whole document (only while OPEN, nothing posted yet).
export async function cancelPIDHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const documentId = getDocumentIdFromPath(req);
    const body = await parseBody(req);
    const reason = toTrimmedString(body.reason);
    if (!documentId || !reason) {
      return piErrorResponse(req, ctx, "PI_CANCEL_INVALID", 400, "document id and reason are required.");
    }

    const document = await fetchPID(documentId);
    await assertPIDCompanyEditAccess(ctx, toTrimmedString(document.company_id));
    if (toUpperTrimmedString(document.status) !== "OPEN") {
      return piErrorResponse(req, ctx, "PI_CANCEL_BLOCKED", 409, "Only an OPEN document (nothing posted) can be cancelled.");
    }

    const { error: blockDeleteError } = await serviceRoleClient
      .schema("erp_inventory")
      .from("physical_inventory_block")
      .delete()
      .eq("pi_document_id", documentId);
    if (blockDeleteError) throw new Error("PI_BLOCK_RELEASE_FAILED");

    const { error: cancelError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_document")
      .update({
        status: "CANCELLED",
        cancel_reason: reason,
        cancelled_by: ctx.auth_user_id,
        cancelled_at: new Date().toISOString(),
      })
      .eq("id", documentId);
    if (cancelError) throw new Error("PI_CANCEL_FAILED");

    return okResponse(await hydratePID(documentId), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_CANCEL_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "PI_DOCUMENT_NOT_FOUND" ? 404 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// MI04 — blind count entry (IN08), MI05 — Change Count (IN09)
// §MI04-MI05-split-2026-08-14 — business owner directive: make these genuinely separate SAP-
// style transactions, not just two frontend pages calling the same endpoint. Each now has its
// own route, its own status guard (MI04 strictly OPEN-only, MI05 strictly COUNTED-only — no
// endpoint accepts both anymore), and its own ACL resource_code in route-acl-registry.ts. The
// two share the same authority grants (business owner: "ACL decision-এর কোনো change হবেনা") —
// only the resource identity is now real, not the access rules.
// ═══════════════════════════════════════════════════════════════════════════════════════

function buildCountUpdatePayload(ctx: ProcurementHandlerContext, body: JsonRecord): { isZeroStock: boolean; physicalQty: number | null; enteredUomCode: string | null; enteredQty: number | null } {
  // §119.6 — Zero Stock checkbox: pure frontend mutual-exclusion, no new column. If the
  // checkbox is ticked the frontend sends is_zero_stock:true and no physical_qty (or 0) —
  // either way this always resolves to physical_qty=0.
  const isZeroStock = body.is_zero_stock === true;
  const physicalQty = isZeroStock ? 0 : parseNonNegativeNumber(body.physical_qty);
  // Multi-UoM (§119.8): caller may send entered_qty+entered_uom_code (already converted to
  // base UoM client-side via UomQuantityInput, same as IN05 Opening Stock) alongside
  // physical_qty for audit.
  const enteredUomCode = toTrimmedString(body.entered_uom_code) || null;
  const enteredQty = parseNullableNumber(body.entered_qty);
  return { isZeroStock, physicalQty, enteredUomCode, enteredQty };
}

// MI04 (IN08) — the blind first pass. Strictly OPEN only; once every item has a decision the
// document flips to COUNTED and this endpoint refuses everything from then on (MI05 takes over).
export async function enterCountHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const documentId = getDocumentIdFromPath(req);
    const itemId = getItemIdFromPath(req);
    const body = await parseBody(req);
    const { isZeroStock, physicalQty, enteredUomCode, enteredQty } = buildCountUpdatePayload(ctx, body);

    if (!documentId || !itemId || physicalQty === null) {
      return piErrorResponse(req, ctx, "PI_COUNT_INVALID", 400, "Valid physical_qty >= 0 (or is_zero_stock) is required.");
    }

    const document = await fetchPID(documentId);
    await assertPIDCompanyActionAccess(ctx, toTrimmedString(document.company_id), "WRITE", "PROC_PI_COUNT_ENTRY");
    const status = toUpperTrimmedString(document.status);
    if (status !== "OPEN") {
      return piErrorResponse(req, ctx, "PI_COUNT_BLOCKED", 409, "MI04 count entry is only available while the document is OPEN — every item already has a decision, use MI05 (Change Count) instead.");
    }

    const { data: item, error: itemError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_item")
      .update({
        physical_qty: physicalQty,
        counted_by: ctx.auth_user_id,
        counted_at: new Date().toISOString(),
        is_recount_requested: false,
        entered_uom_code: enteredUomCode,
        entered_qty: enteredUomCode ? enteredQty : null,
      })
      .eq("id", itemId)
      .eq("document_id", documentId)
      .is("posted_stock_document_id", null)
      .select("*")
      .single();

    if (itemError || !item) {
      return piErrorResponse(req, ctx, "PI_COUNT_SAVE_FAILED", 500, "Unable to save physical count.");
    }

    const nullCount = await countNullPhysicalQty(documentId);
    if (nullCount === 0) {
      const { error: documentError } = await serviceRoleClient
        .schema("erp_procurement")
        .from("physical_inventory_document")
        .update({ status: "COUNTED" })
        .eq("id", documentId)
        .eq("status", "OPEN");

      if (documentError) {
        return piErrorResponse(req, ctx, "PI_COUNT_STATUS_UPDATE_FAILED", 500, "Unable to update PI document status.");
      }
    }

    return okResponse(await hydratePID(documentId), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_COUNT_SAVE_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "PI_DOCUMENT_NOT_FOUND" ? 404 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// MI05 (IN09) — Change Count. Strictly COUNTED only (MI04 must have already locked). Same write
// shape as MI04 but a distinct endpoint/resource, matching real SAP's separate transaction.
export async function changeCountHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const documentId = getDocumentIdFromPath(req);
    const itemId = getItemIdFromPath(req);
    const body = await parseBody(req);
    const { isZeroStock: _isZeroStock, physicalQty, enteredUomCode, enteredQty } = buildCountUpdatePayload(ctx, body);

    if (!documentId || !itemId || physicalQty === null) {
      return piErrorResponse(req, ctx, "PI_COUNT_INVALID", 400, "Valid physical_qty >= 0 (or is_zero_stock) is required.");
    }

    const document = await fetchPID(documentId);
    await assertPIDCompanyActionAccess(ctx, toTrimmedString(document.company_id), "WRITE", "PROC_PI_RECOUNT");
    const status = toUpperTrimmedString(document.status);
    if (status !== "COUNTED") {
      return piErrorResponse(req, ctx, "PI_CHANGE_COUNT_BLOCKED", 409, "MI05 Change Count is only available once the document is fully COUNTED (MI04 locked) — reopen it first if it is Pending Approval.");
    }

    const { data: item, error: itemError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_item")
      .update({
        physical_qty: physicalQty,
        counted_by: ctx.auth_user_id,
        counted_at: new Date().toISOString(),
        is_recount_requested: false,
        entered_uom_code: enteredUomCode,
        entered_qty: enteredUomCode ? enteredQty : null,
      })
      .eq("id", itemId)
      .eq("document_id", documentId)
      .is("posted_stock_document_id", null)
      .select("*")
      .single();

    if (itemError || !item) {
      return piErrorResponse(req, ctx, "PI_CHANGE_COUNT_SAVE_FAILED", 500, "Unable to save changed count.");
    }

    return okResponse(await hydratePID(documentId), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_CHANGE_COUNT_SAVE_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "PI_DOCUMENT_NOT_FOUND" ? 404 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

export async function requestRecountHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const documentId = getDocumentIdFromPath(req);
    const itemId = getItemIdFromPath(req);
    const document = await fetchPID(documentId);
    await assertPIDCompanyActionAccess(ctx, toTrimmedString(document.company_id), "WRITE");

    const status = toUpperTrimmedString(document.status);
    if (["POSTED", "PENDING_APPROVAL", "CANCELLED"].includes(status)) {
      return piErrorResponse(req, ctx, "PI_RECOUNT_BLOCKED", 409, "Recount is only available while the document is OPEN or COUNTED — reopen it first if it is Pending Approval.");
    }

    const { data: item, error: itemError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_item")
      .update({
        physical_qty: null,
        counted_by: null,
        counted_at: null,
        is_recount_requested: true,
      })
      .eq("id", itemId)
      .eq("document_id", documentId)
      .is("posted_stock_document_id", null)
      .select("*")
      .single();

    if (itemError || !item) {
      return piErrorResponse(req, ctx, "PI_RECOUNT_FAILED", 500, "Unable to request recount.");
    }

    if (status === "COUNTED") {
      const { error: documentError } = await serviceRoleClient
        .schema("erp_procurement")
        .from("physical_inventory_document")
        .update({ status: "OPEN" })
        .eq("id", documentId);

      if (documentError) {
        return piErrorResponse(req, ctx, "PI_RECOUNT_STATUS_UPDATE_FAILED", 500, "Unable to reopen PI document.");
      }
    }

    return okResponse(await hydratePID(documentId), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_RECOUNT_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "PI_DOCUMENT_NOT_FOUND" ? 404 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// Submit for Approval / Reopen (§119.6 state machine)
// ═══════════════════════════════════════════════════════════════════════════════════════

export async function submitPIDForApprovalHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const documentId = getDocumentIdFromPath(req);
    const document = await fetchPID(documentId);
    // §119.6 — Submit is the count-entry actor's own action (see the matching
    // registry comment); PROC_PI_COUNT_ENTRY, not PROC_PI_LIST, is the resource
    // that role actually holds. Found live 2026-08-19 alongside the MI04/MI05 fix.
    await assertPIDCompanyActionAccess(ctx, toTrimmedString(document.company_id), "WRITE", "PROC_PI_COUNT_ENTRY");

    if (toUpperTrimmedString(document.status) !== "COUNTED") {
      return piErrorResponse(req, ctx, "PI_SUBMIT_BLOCKED", 409, "Only a fully COUNTED document (every item counted or zero-confirmed) can be submitted for approval.");
    }

    const { error } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_document")
      .update({
        status: "PENDING_APPROVAL",
        submitted_by: ctx.auth_user_id,
        submitted_at: new Date().toISOString(),
      })
      .eq("id", documentId)
      .eq("status", "COUNTED");

    if (error) {
      return piErrorResponse(req, ctx, "PI_SUBMIT_FAILED", 500, "Unable to submit for approval.");
    }

    return okResponse(await hydratePID(documentId), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_SUBMIT_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "PI_DOCUMENT_NOT_FOUND" ? 404 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

export async function reopenPIDHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const documentId = getDocumentIdFromPath(req);
    const body = await parseBody(req);
    const reason = toTrimmedString(body.reason);
    if (!reason) {
      return piErrorResponse(req, ctx, "PI_REOPEN_REASON_REQUIRED", 400, "A reason is required to reopen a submitted PID.");
    }

    const document = await fetchPID(documentId);
    await assertPIDCompanyActionAccess(ctx, toTrimmedString(document.company_id), "APPROVE");

    if (toUpperTrimmedString(document.status) !== "PENDING_APPROVAL") {
      return piErrorResponse(req, ctx, "PI_REOPEN_BLOCKED", 409, "Only a document Pending Approval can be reopened.");
    }

    // §119.5/§119.6 — Reopen authority = exactly whoever can Post this specific document.
    const authority = await resolvePidActionAuthority(ctx, document);
    if (!authority.allowed) {
      return piErrorResponse(
        req,
        ctx,
        "PI_REOPEN_AUTHORITY_REQUIRED",
        403,
        authority.selfApproval
          ? "You submitted this document yourself — someone else must reopen it."
          : "You are not a configured approver for this document.",
      );
    }

    const { error: logError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_reopen_log")
      .insert({ document_id: documentId, reopened_by: ctx.auth_user_id, reason });
    if (logError) throw new Error("PI_REOPEN_LOG_FAILED");

    const { error } = await serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_document")
      .update({ status: "COUNTED" })
      .eq("id", documentId)
      .eq("status", "PENDING_APPROVAL");

    if (error) {
      return piErrorResponse(req, ctx, "PI_REOPEN_FAILED", 500, "Unable to reopen PI document.");
    }

    return okResponse(await hydratePID(documentId), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_REOPEN_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "PI_DOCUMENT_NOT_FOUND" ? 404 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// Current stock per company/location/material/stock-type, keyed like the posting loop's rateKey.
async function fetchCurrentQuantities(
  companyId: string,
  keys: Array<{ materialId: string; slocId: string; stockType: string }>,
): Promise<Map<string, number>> {
  const quantities = new Map<string, number>();
  const materialIds = [...new Set(keys.map((key) => key.materialId))];
  if (materialIds.length === 0) return quantities;
  const rows = await fetchInChunks<JsonRecord>(materialIds, (idChunk) =>
    serviceRoleClient.schema("erp_inventory").from("stock_snapshot")
      .select("material_id, storage_location_id, stock_type_code, quantity")
      .eq("company_id", companyId).is("batch_id", null).in("material_id", idChunk));
  for (const row of rows) {
    const key = `${toTrimmedString(row.material_id)}|${toTrimmedString(row.storage_location_id)}|${toUpperTrimmedString(row.stock_type_code)}`;
    quantities.set(key, (quantities.get(key) ?? 0) + Number(row.quantity ?? 0));
  }
  return quantities;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// MI07 — Post Differences (document-wide atomic, §119.9)
// ═══════════════════════════════════════════════════════════════════════════════════════

type MovementSpec = Record<string, unknown>;

async function postDocument(args: {
  referenceDocumentType: string;
  referenceDocumentId: string;
  movements: MovementSpec[];
  postedBy: string;
  context: Record<string, unknown>;
}): Promise<{ postings: Array<{ line_ref: string; stock_document_id: string; stock_ledger_id: string; valuation_rate: number | null }> }> {
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .rpc("post_document", {
      p_reference_document_type: args.referenceDocumentType,
      p_reference_document_id: args.referenceDocumentId,
      p_movements: args.movements,
      p_posted_by: args.postedBy,
      p_context: args.context,
    });
  if (error) {
    console.error("[physical_inventory.postDocument] rpc failed:", JSON.stringify(error));
    throw new Error("PI_POST_RPC_FAILED");
  }
  const postings = (data as { postings?: unknown } | null)?.postings;
  return { postings: (Array.isArray(postings) ? postings : []) as Array<{ line_ref: string; stock_document_id: string; stock_ledger_id: string; valuation_rate: number | null }> };
}

// §119.10 — live WAR rate at post time (never cached), so PID automatically tracks whatever the
// WAR/costing engine looks like later (§111 Landed Cost, etc.) without PID's own code changing.
async function fetchCurrentValuationRates(
  companyId: string,
  keys: Array<{ materialId: string; slocId: string; stockType: string }>,
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (keys.length === 0) return map;
  const materialIds = [...new Set(keys.map((k) => k.materialId))];
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .from("stock_snapshot")
    .select("material_id, storage_location_id, stock_type_code, valuation_rate")
    .eq("company_id", companyId)
    .in("material_id", materialIds);
  if (error) throw new Error("PI_VALUATION_RATE_LOOKUP_FAILED");
  for (const row of (data ?? []) as JsonRecord[]) {
    const key = `${toTrimmedString(row.material_id)}|${toTrimmedString(row.storage_location_id)}|${toUpperTrimmedString(row.stock_type_code)}`;
    map.set(key, Number(row.valuation_rate ?? 0));
  }
  return map;
}

export async function postDifferencesHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const documentId = getDocumentIdFromPath(req);
    const document = await fetchPID(documentId);
    await assertPIDCompanyActionAccess(ctx, toTrimmedString(document.company_id), "APPROVE");

    // §119.9 correction — Post only fires from PENDING_APPROVAL now (document-wide atomic,
    // every item is guaranteed counted since COUNTED->PENDING_APPROVAL already required 100%).
    if (toUpperTrimmedString(document.status) !== "PENDING_APPROVAL") {
      return piErrorResponse(req, ctx, "PI_POST_BLOCKED", 409, "PI document must be Pending Approval (submitted) before posting.");
    }

    // §119.5 — escalating maker-checker authority check.
    const authority = await resolvePidActionAuthority(ctx, document);
    if (!authority.allowed) {
      return piErrorResponse(
        req,
        ctx,
        "PI_POST_AUTHORITY_REQUIRED",
        403,
        authority.selfApproval
          ? "You submitted this document yourself — someone else must post it."
          : "You are not a configured approver for this document.",
      );
    }

    // §MI07-batch-2026-08-14 — business owner directive: keep atomicity, but scope it to
    // whichever items were selected in THIS Post action, not the whole document. item_ids is
    // required and non-empty — the frontend always sends an explicit selection (select-all
    // included), never an implicit "post everything".
    const body = await parseBody(req);
    const requestedItemIds = new Set(
      Array.isArray(body.item_ids) ? (body.item_ids as unknown[]).map((v) => toTrimmedString(v)).filter(Boolean) : [],
    );
    if (requestedItemIds.size === 0) {
      return piErrorResponse(req, ctx, "PI_POST_ITEM_IDS_REQUIRED", 400, "item_ids (the selected batch) is required and cannot be empty.");
    }

    const items = await fetchPIItems(documentId);
    const companyId = toTrimmedString(document.company_id);

    const unknownIds = [...requestedItemIds].filter((id) => !items.some((item) => String(item.id) === id));
    if (unknownIds.length > 0) {
      return piErrorResponse(req, ctx, "PI_POST_ITEM_IDS_INVALID", 400, "One or more item_ids do not belong to this document.");
    }
    const batchItems = items.filter((item) => requestedItemIds.has(String(item.id)));
    const uncountedInBatch = batchItems.filter((item) => item.physical_qty === null || item.physical_qty === undefined);
    if (uncountedInBatch.length > 0) {
      return piErrorResponse(req, ctx, "PI_POST_BATCH_NOT_COUNTED", 409, "Every selected item must already have a physical count.");
    }
    const alreadyPostedInBatch = batchItems.filter((item) => Boolean(item.posted_stock_document_id));
    if (alreadyPostedInBatch.length > 0) {
      return piErrorResponse(req, ctx, "PI_POST_BATCH_ALREADY_POSTED", 409, "One or more selected items are already posted.");
    }

    // §119.14.1 — per-row "Reco?" opt-in. Only items explicitly ticked in this Post action
    // get apply_reco_adjustment persisted true; everything else stays at its default false
    // (plain 701/702 against SFG/FG stock only, no RM/PM/INT reco cascade).
    const recoItemIds = new Set(
      Array.isArray(body.reco_item_ids) ? (body.reco_item_ids as unknown[]).map((v) => toTrimmedString(v)).filter(Boolean) : [],
    );
    const idsToFlag = [...recoItemIds].filter((id) => requestedItemIds.has(id));
    if (idsToFlag.length > 0) {
      const { error: flagError } = await serviceRoleClient
        .schema("erp_procurement")
        .from("physical_inventory_item")
        .update({ apply_reco_adjustment: true })
        .in("id", idsToFlag);
      if (flagError) throw new Error("PI_RECO_FLAG_UPDATE_FAILED");
      for (const item of batchItems) {
        if (idsToFlag.includes(String(item.id))) {
          (item as JsonRecord).apply_reco_adjustment = true;
        }
      }
    }

    const piMatDoc = await generateMaterialDocNumber(companyId);
    const materialIds = [...new Set(items.map((i) => toTrimmedString(i.material_id)))];
    const materialInfo = await getMaterialInfo(materialIds);
    const rateKeys = batchItems
      .filter((item) => (parseNullableNumber(item.difference_qty) ?? 0) !== 0)
      .map((item) => ({ materialId: toTrimmedString(item.material_id), slocId: toTrimmedString(item.storage_location_id), stockType: toUpperTrimmedString(item.stock_type) }));
    const rateMap = await fetchCurrentValuationRates(companyId, rateKeys);

    const movements: MovementSpec[] = [];
    const available = await fetchCurrentQuantities(companyId, rateKeys);

    // DEPENDENT: each line draws down the same running stock, in the order the movements are posted.
    for (const item of batchItems) {
      const differenceQty = parseNullableNumber(item.difference_qty) ?? 0;
      if (differenceQty === 0) continue; // no ledger movement needed — block release for these
                                          // is handled document-wide inside complete_pid_post,
                                          // regardless of batch selection.
      const movementType = derivePIMovementType(String(item.stock_type), differenceQty);
      const rateKey = `${toTrimmedString(item.material_id)}|${toTrimmedString(item.storage_location_id)}|${toUpperTrimmedString(item.stock_type)}`;
      const rate = rateMap.get(rateKey) ?? 0;
      const quantity = takePiQuantity(available, rateKey, differenceQty);
      if (quantity === 0) {
        // The whole difference was rounding dust against an empty stock: there is nothing to post,
        // so square the book figure with the count and let the line behave as zero-difference.
        const { error: dustError } = await serviceRoleClient
          .schema("erp_procurement").from("physical_inventory_item")
          .update({ book_qty: item.physical_qty })
          .eq("id", String(item.id)).is("posted_stock_document_id", null);
        if (dustError) throw new Error("PI_POST_ROUNDING_UPDATE_FAILED");
        (item as JsonRecord).difference_qty = 0;
        continue;
      }
      movements.push({
        line_ref: String(item.id),
        document_number: document.document_number,
        document_date: document.count_date,
        posting_date: document.posting_date,
        movement_type_code: movementType,
        company_id: companyId,
        storage_location_id: item.storage_location_id,
        material_id: item.material_id,
        quantity: Math.abs(quantity),
        base_uom_code: item.base_uom_code,
        unit_value: rate,
        stock_type_code: item.stock_type,
        direction: differenceQty > 0 ? "IN" : "OUT",
        reversal_of_id: null,
        batch_number: item.batch_number ?? null,
        material_doc_number: piMatDoc.docNumber,
        material_doc_year: piMatDoc.docYear,
        reference_document_number: document.document_number,
      });
    }

    // §119.14 — batch-tracked SFG/FG genealogy adjustment (reco-only, main RM/PM/INT stock
    // untouched), scoped to this batch's items only. Built here (TS does the arithmetic, same
    // discipline as complete_process_po_verify/§107.8) and handed to complete_pid_post.
    const genealogy = await buildGenealogyAdjustments(companyId, String(document.document_number), batchItems, materialInfo);

    // §138.7 — any variance at an MTS machine-tracked location always corrects the location's
    // Unassigned bucket (machine_id: null), never a specific machine. PID never attributes a
    // variance to a machine itself -- if the real cause is machine-specific, the user re-balances
    // it afterward via IN11's Distribute to Machine (§138.13.1, MANUAL_ALLOT). Same pattern as
    // Opening Stock (§138.3).
    const mtsLocationIds = await getMtsMachineStorageLocationIds(companyId);
    const machineStockLogRows: JsonRecord[] = batchItems
      .filter((item) => (parseNullableNumber(item.difference_qty) ?? 0) !== 0 && mtsLocationIds.has(toTrimmedString(item.storage_location_id)))
      .map((item) => {
        const differenceQty = parseNullableNumber(item.difference_qty) ?? 0;
        return {
          company_id: companyId,
          storage_location_id: toTrimmedString(item.storage_location_id),
          material_id: toTrimmedString(item.material_id),
          machine_id: null,
          batch_number: item.batch_number ?? null,
          qty: Math.abs(differenceQty),
          direction: differenceQty > 0 ? "IN" : "OUT",
          source_type: "PID_ADJUSTMENT",
          reference_document_type: "PI",
          reference_document_id: documentId,
          created_by: ctx.auth_user_id,
        } as JsonRecord;
      });

    if (movements.length === 0 && genealogy.processOrderRecoRows.length === 0 && genealogy.packingOrderRecoRows.length === 0) {
      // Selected batch was entirely zero-diff and nothing to adjust — still must release those
      // items' blocks and check whether the whole document is now done. post_document requires
      // >=1 movement, so there's nothing for it to post here — mirror complete_pid_post's own
      // block-release + conditional-status logic directly (no ledger activity means no
      // atomicity risk either).
      const batchMaterialLocationBatch = batchItems.map((item) => ({
        material_id: toTrimmedString(item.material_id),
        storage_location_id: toTrimmedString(item.storage_location_id),
        stock_type: toUpperTrimmedString(item.stock_type),
        batch_number: item.batch_number ?? null,
      }));
      for (const combo of batchMaterialLocationBatch) {
        let delQuery = serviceRoleClient
          .schema("erp_inventory").from("physical_inventory_block").delete()
          .eq("pi_document_id", documentId)
          .eq("material_id", combo.material_id)
          .eq("storage_location_id", combo.storage_location_id)
          .eq("stock_type", combo.stock_type);
        delQuery = combo.batch_number ? delQuery.eq("batch_number", combo.batch_number) : delQuery.is("batch_number", null);
        const { error: delErr } = await delQuery;
        if (delErr) throw new Error("PI_BLOCK_RELEASE_FAILED");
      }
      const { data: remaining } = await serviceRoleClient
        .schema("erp_procurement").from("physical_inventory_item").select("id")
        .eq("document_id", documentId).neq("difference_qty", 0).is("posted_stock_document_id", null).limit(1);
      if (!remaining || remaining.length === 0) {
        const { error: docError } = await serviceRoleClient
          .schema("erp_procurement").from("physical_inventory_document")
          .update({ status: "POSTED", posted_by: ctx.auth_user_id, posted_at: new Date().toISOString() })
          .eq("id", documentId);
        if (docError) throw new Error("PI_POST_STATUS_UPDATE_FAILED");
      }
      return okResponse(await hydratePID(documentId), ctx.request_id, req);
    }

    await postDocument({
      referenceDocumentType: "PI",
      referenceDocumentId: documentId,
      movements,
      postedBy: ctx.auth_user_id,
      context: {
        posted_by: ctx.auth_user_id,
        process_order_reco_rows: genealogy.processOrderRecoRows,
        packing_order_reco_rows: genealogy.packingOrderRecoRows,
        process_order_header_updates: genealogy.processOrderHeaderUpdates,
        packing_order_header_updates: genealogy.packingOrderHeaderUpdates,
      },
    });

    // Only logged once the real stock_ledger posting above has actually succeeded --
    // machine_stock_log is a side-table (§138.6), not part of post_document's own transaction,
    // so this is a best-effort follow-up write, not atomic with the posting itself (same pattern
    // as location_transfer.handlers.ts's postLocationTransfer).
    if (machineStockLogRows.length > 0) {
      const { error: machineLogError } = await serviceRoleClient
        .schema("erp_production")
        .from("machine_stock_log")
        .insert(machineStockLogRows);
      if (machineLogError) {
        console.error("[physical_inventory.postDifferences] machine_stock_log insert failed:", JSON.stringify(machineLogError));
        throw new Error("PI_POST_MACHINE_LOG_FAILED");
      }
    }

    return okResponse(await hydratePID(documentId), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_POST_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : code === "PI_DOCUMENT_NOT_FOUND" ? 404 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// §119.14 — for every item that is (a) SFG or FG, (b) batch-tracked (batch_number set), and
// (c) has a non-zero difference: compute the batch's reco delta rows + header total delta.
// Ratio is signed (positive=gain, negative=loss) so both directions share one code path.
async function buildGenealogyAdjustments(
  companyId: string,
  piDocumentNumber: string,
  items: PiItemRow[],
  materialInfo: Map<string, JsonRecord>,
): Promise<{
  processOrderRecoRows: JsonRecord[];
  packingOrderRecoRows: JsonRecord[];
  processOrderHeaderUpdates: JsonRecord[];
  packingOrderHeaderUpdates: JsonRecord[];
}> {
  const processOrderRecoRows: JsonRecord[] = [];
  const packingOrderRecoRows: JsonRecord[] = [];
  const processOrderHeaderUpdates: JsonRecord[] = [];
  const packingOrderHeaderUpdates: JsonRecord[] = [];

  // §119.14.1 — reco cascade is opt-in per row (apply_reco_adjustment), not automatic.
  // Small batch-tracked SFG/FG residuals are routine; forcing a proportional RM/PM/INT
  // reco write for every one of them was too aggressive. Unchecked rows still post
  // 701/702 against the SFG/FG stock itself (movements above), just skip this cascade.
  const batchTrackedItems = items.filter((item) => {
    const differenceQty = parseNullableNumber(item.difference_qty) ?? 0;
    const materialType = toUpperTrimmedString(materialInfo.get(toTrimmedString(item.material_id))?.material_type);
    return differenceQty !== 0
      && toTrimmedString(item.batch_number)
      && (materialType === "SFG" || materialType === "FG")
      && item.apply_reco_adjustment === true;
  });
  if (batchTrackedItems.length === 0) {
    return { processOrderRecoRows, packingOrderRecoRows, processOrderHeaderUpdates, packingOrderHeaderUpdates };
  }

  for (const item of batchTrackedItems) {
    const materialType = toUpperTrimmedString(materialInfo.get(toTrimmedString(item.material_id))?.material_type);
    const differenceQty = parseNullableNumber(item.difference_qty) ?? 0;
    const batchNumber = toTrimmedString(item.batch_number);

    if (materialType === "SFG") {
      const [processOrder] = [...(await getProcessOrderPoTypeByBatch([batchNumber])).values()];
      if (!processOrder || processOrder.company_id !== companyId) continue;
      const currentTotal = Number(processOrder.actual_qty ?? 0);
      if (!currentTotal) continue;
      const ratio = differenceQty / currentTotal;

      const { data: recoRows, error: recoErr } = await serviceRoleClient
        .schema("erp_production")
        .from("process_order_line_reco")
        .select("process_order_line_id, material_id, line_material_type, actual_qty, ap_approved_qty, variance_qty, company_id, po_number, batch_number, po_type, prodshade_material_id, machine_id, segment_code, storage_location_id")
        .eq("process_order_id", String(processOrder.id))
        .eq("is_voided", false)
        .in("source_txn_type", ["PRODUCTION", "OPENING", "PID_ADJUSTMENT"])
        .in("line_material_type", ["RM", "INT"]);
      if (recoErr) throw new Error("PI_GENEALOGY_RECO_LOOKUP_FAILED");

      for (const row of (recoRows ?? []) as JsonRecord[]) {
        const delta = Number(row.actual_qty ?? 0) * ratio;
        if (!delta) continue;
        processOrderRecoRows.push({
          company_id: row.company_id,
          po_number: row.po_number,
          batch_number: row.batch_number,
          po_type: row.po_type,
          prodshade_material_id: row.prodshade_material_id,
          machine_id: row.machine_id,
          segment_code: row.segment_code,
          process_order_id: String(processOrder.id),
          process_order_line_id: row.process_order_line_id,
          material_id: row.material_id,
          line_material_type: row.line_material_type,
          storage_location_id: row.storage_location_id,
          standard_qty: 0,
          actual_qty: delta,
          approved_status: "YES",
          ap_approved_qty: Number(row.ap_approved_qty ?? 0) * ratio,
          variance_qty: Number(row.variance_qty ?? 0) * ratio,
          reference_document_number: piDocumentNumber,
        });
      }
      processOrderHeaderUpdates.push({ process_order_id: String(processOrder.id), delta_qty: differenceQty });
    }

    if (materialType === "FG" && item.packing_order_id) {
      const packingOrderMap = await getPackingOrdersByIds([String(item.packing_order_id)]);
      const packingOrder = packingOrderMap.get(String(item.packing_order_id));
      if (!packingOrder || packingOrder.company_id !== companyId) continue;
      const currentTotal = Number(packingOrder.actual_qty_kg ?? 0);
      if (!currentTotal) continue;
      const ratio = differenceQty / currentTotal;

      const { data: recoRows, error: recoErr } = await serviceRoleClient
        .schema("erp_production")
        .from("packing_order_line_reco")
        .select("packing_order_line_id, material_id, actual_qty, ap_approved_qty, variance_qty, company_id, po_number, batch_number, po_type, sku_material_id, formulation_material_id")
        .eq("packing_order_id", String(packingOrder.id))
        .eq("is_voided", false)
        .in("source_txn_type", ["PRODUCTION", "OPENING", "PID_ADJUSTMENT"]);
      if (recoErr) throw new Error("PI_GENEALOGY_RECO_LOOKUP_FAILED");

      for (const row of (recoRows ?? []) as JsonRecord[]) {
        const delta = Number(row.actual_qty ?? 0) * ratio;
        if (!delta) continue;
        packingOrderRecoRows.push({
          company_id: row.company_id,
          po_number: row.po_number,
          sku_material_id: row.sku_material_id,
          batch_number: row.batch_number,
          po_type: row.po_type,
          packing_order_id: String(packingOrder.id),
          packing_order_line_id: row.packing_order_line_id,
          material_id: row.material_id,
          formulation_material_id: row.formulation_material_id,
          standard_qty: 0,
          actual_qty: delta,
          approved_status: "YES",
          ap_approved_qty: Number(row.ap_approved_qty ?? 0) * ratio,
          variance_qty: Number(row.variance_qty ?? 0) * ratio,
          reference_document_number: piDocumentNumber,
        });
      }
      packingOrderHeaderUpdates.push({ packing_order_id: String(packingOrder.id), delta_qty: differenceQty });
    }
  }

  return { processOrderRecoRows, packingOrderRecoRows, processOrderHeaderUpdates, packingOrderHeaderUpdates };
}

// §119.12 step 2 — Create page (ITEM_WISE) preview: for a selected material, show every
// location currently holding stock (+ batch/PO grain already resolved), so the Auditor can
// tick which ones to add to the staged list. Read-only, no document created here.
export async function getMaterialLocationBreakdownHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id"));
    const materialId = toTrimmedString(url.searchParams.get("material_id"));
    if (!companyId || !materialId) {
      return piErrorResponse(req, ctx, "PI_MATERIAL_LOCATIONS_INVALID", 400, "company_id and material_id are required.");
    }
    // Route registry gates this GET at PROC_PI_LIST:EDIT (helper lookup for the Create/Add-Item
    // flow, Auditor-only tier) — must re-check EDIT at the *target* company_id, not just
    // membership, same reasoning as every other EDIT-tier PID handler (see assertPIDCompanyActionAccess
    // doc comment above): the pipeline gate only proves EDIT at the caller's active session company.
    await assertPIDCompanyActionAccess(ctx, companyId, "EDIT");

    const materialInfo = await getMaterialInfo([materialId]);
    const material = materialInfo.get(materialId);
    if (!material || !PI_MATERIAL_TYPES.has(toUpperTrimmedString(material.material_type))) {
      return piErrorResponse(req, ctx, "PI_ITEM_MATERIAL_INVALID", 400, "Only RM, PM, Intermediate, SFG, and FG materials are allowed.");
    }

    // Paged -- a heavily-produced/consumed material's ledger history can
    // exceed 1000 rows, and a plain .select() here would silently drop
    // whichever locations' first ledger row happened to land past the cap.
    let locRows: JsonRecord[];
    try {
      locRows = await fetchAllRows<JsonRecord>((from, to) =>
        serviceRoleClient
          .schema("erp_inventory")
          .from("stock_ledger")
          .select("storage_location_id")
          .eq("company_id", companyId)
          .eq("material_id", materialId)
          .order("ledger_seq", { ascending: true })
          .range(from, to));
    } catch {
      throw new Error("PI_MATERIAL_LOCATIONS_FAILED");
    }
    const locationIds = [...new Set(locRows.map((r) => toTrimmedString(r.storage_location_id)).filter(Boolean))];

    const breakdown: JsonRecord[] = [];
    for (const locationId of locationIds) {
      const snaps = await getBookSnapshotsForMaterial(companyId, locationId, materialId, material);
      for (const snap of snaps) breakdown.push({ ...snap, storage_location_id: locationId });
    }

    const { data: locationRows } = locationIds.length
      ? await serviceRoleClient.schema("erp_inventory").from("storage_location_master").select("id, code, name").in("id", locationIds)
      : { data: [] as JsonRecord[] };
    const locationMap = new Map(((locationRows ?? []) as JsonRecord[]).map((l) => [String(l.id), l]));

    return okResponse({
      material: { id: materialId, pace_code: material.pace_code, material_name: material.material_name, material_type: material.material_type, base_uom_code: material.base_uom_code },
      items: breakdown.map((row) => ({
        ...row,
        storage_location_code: locationMap.get(toTrimmedString(row.storage_location_id))?.code ?? null,
        storage_location_name: locationMap.get(toTrimmedString(row.storage_location_id))?.name ?? null,
      })),
    }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_MATERIAL_LOCATIONS_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// MI20 — Difference Report (IN07, §119.15). Standalone, cross-document, company-scoped,
// shows BOTH posted and pending differences (matches SAP MI20 — useful for review before Post).
// ═══════════════════════════════════════════════════════════════════════════════════════

function parseMultiValueParams(url: URL, pluralKey: string, singularKey?: string): string[] {
  const collected = [
    ...url.searchParams.getAll(pluralKey),
    singularKey ? url.searchParams.get(singularKey) ?? "" : "",
  ];
  return [...new Set(
    collected
      .flatMap((entry) => String(entry ?? "").split(","))
      .map((entry) => toTrimmedString(entry))
      .filter(Boolean),
  )];
}

export async function listPIDifferencesHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const requestedCompanyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const storageLocationIds = parseMultiValueParams(url, "storage_location_ids", "storage_location_id");
    const materialIds = parseMultiValueParams(url, "material_ids", "material_id");
    // §Q6-2026-09-29 (business owner) — SAP MI20's selection screen supports a range/multi-select
    // on Document Number and Batch Number, not just one substring — exact-match lists, same
    // pattern as the material/location filters above. document_number (singular) stays as a
    // substring fallback for a quick free-type search; document_numbers (plural) is the
    // exact-match list the new MultiValueFilterField picker sends.
    const documentNumbers = parseMultiValueParams(url, "document_numbers");
    const documentNumber = toTrimmedString(url.searchParams.get("document_number"));
    const batchNumbers = parseMultiValueParams(url, "batch_numbers");
    const status = toUpperTrimmedString(url.searchParams.get("status"));
    const differenceType = toUpperTrimmedString(url.searchParams.get("difference_type")); // GAIN/LOSS/ZERO
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));
    const limit = parsePositiveInt(url.searchParams.get("limit"), 200);

    // §116/117 "wrong company source" lesson — scope from the caller's own memberships,
    // never an admin/global company list. Empty request = every allowed company.
    const scopedCompanyIds = await listPIScopedCompanyIds(ctx);
    let effectiveCompanyIds: string[] | null;
    if (requestedCompanyIds.length > 0) {
      if (scopedCompanyIds && requestedCompanyIds.some((id) => !scopedCompanyIds.includes(id))) {
        return piErrorResponse(req, ctx, "PI_SCOPE_VIOLATION", 403, "One or more requested companies are outside your access.");
      }
      effectiveCompanyIds = requestedCompanyIds;
    } else {
      effectiveCompanyIds = scopedCompanyIds;
    }
    if (effectiveCompanyIds && effectiveCompanyIds.length === 0) {
      return okResponse({ items: [] }, ctx.request_id, req);
    }

    let docQuery = serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_document")
      .select("id, document_number, company_id, storage_location_id, count_date, posting_date, mode, status")
      .order("posting_date", { ascending: false })
      .limit(limit);
    if (effectiveCompanyIds) docQuery = docQuery.in("company_id", effectiveCompanyIds);
    if (documentNumbers.length > 0) docQuery = docQuery.in("document_number", documentNumbers);
    else if (documentNumber) docQuery = docQuery.ilike("document_number", `%${documentNumber}%`);
    if (status && PID_STATUSES.has(status)) docQuery = docQuery.eq("status", status);
    if (dateFrom) docQuery = docQuery.gte("posting_date", dateFrom);
    if (dateTo) docQuery = docQuery.lte("posting_date", dateTo);

    const { data: docRows, error: docError } = await docQuery;
    if (docError) throw new Error("PI_DIFF_REPORT_FAILED");
    const documents = (docRows ?? []) as PidRow[];
    if (documents.length === 0) return okResponse({ items: [] }, ctx.request_id, req);

    const documentIds = documents.map((d) => String(d.id));
    let itemQuery = serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_item")
      .select("id, document_id, material_id, stock_type, storage_location_id, batch_number, packing_order_id, book_qty, physical_qty, difference_qty, base_uom_code, posted_stock_document_id, counted_by, counted_at, entered_qty, entered_uom_code")
      .in("document_id", documentIds);
    if (storageLocationIds.length > 0) itemQuery = itemQuery.in("storage_location_id", storageLocationIds);
    if (materialIds.length > 0) itemQuery = itemQuery.in("material_id", materialIds);
    if (batchNumbers.length > 0) itemQuery = itemQuery.in("batch_number", batchNumbers);

    const { data: itemRows, error: itemError } = await itemQuery;
    if (itemError) throw new Error("PI_DIFF_REPORT_FAILED");
    let items = (itemRows ?? []) as PiItemRow[];

    if (differenceType === "GAIN") items = items.filter((i) => (parseNullableNumber(i.difference_qty) ?? 0) > 0);
    else if (differenceType === "LOSS") items = items.filter((i) => (parseNullableNumber(i.difference_qty) ?? 0) < 0);
    else if (differenceType === "ZERO") items = items.filter((i) => (parseNullableNumber(i.difference_qty) ?? 0) === 0);

    // §8A — bulk-resolve every FK, never raw UUIDs.
    const docMap = new Map(documents.map((d) => [String(d.id), d]));
    const companyIds = [...new Set(documents.map((d) => toTrimmedString(d.company_id)).filter(Boolean))];
    const locationIds = [...new Set(items.map((i) => toTrimmedString(i.storage_location_id)).filter(Boolean))];
    const matIds = [...new Set(items.map((i) => toTrimmedString(i.material_id)).filter(Boolean))];
    // §Q1-followup-2026-09-29 — same FG identity gap as MI04/MI05/MI02-MI03: an FG item is
    // keyed by batch_number + packing_order_id together (§83.14 balance-barrel), so this
    // report needs the Packing PO number resolved too, not just batch_number.
    const packingOrderIds = [...new Set(items.map((i) => toTrimmedString(i.packing_order_id)).filter(Boolean))];
    // §Q6-2026-09-29 — SAP MI20 shows who counted each line; ours resolved counted_by/counted_at
    // onto the item row but never surfaced a display name to the caller.
    const countedByIds = [...new Set(items.map((i) => toTrimmedString(i.counted_by)).filter(Boolean))];

    const [companyRows, locationRows, materialRows, packingOrderMap, countedByDisplayMap, materialUomRows] = await Promise.all([
      companyIds.length ? serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name").in("id", companyIds) : Promise.resolve({ data: [] as JsonRecord[] }),
      locationIds.length ? serviceRoleClient.schema("erp_inventory").from("storage_location_master").select("id, code, name").in("id", locationIds) : Promise.resolve({ data: [] as JsonRecord[] }),
      matIds.length ? serviceRoleClient.schema("erp_master").from("material_master").select("id, pace_code, material_name, material_type, external_code, base_uom_code").in("id", matIds) : Promise.resolve({ data: [] as JsonRecord[] }),
      getPackingOrdersByIds(packingOrderIds),
      resolveUserDisplayNames(countedByIds),
      fetchInChunks<JsonRecord>(matIds, (chunk) =>
        serviceRoleClient.schema("erp_master").from("material_uom_conversion")
          .select("material_id, from_uom_code, to_uom_code, conversion_factor")
          .in("material_id", chunk)
          .eq("active", true)),
    ]);
    const companyMap = new Map(((companyRows.data ?? []) as JsonRecord[]).map((c) => [String(c.id), c]));
    const locationMap = new Map(((locationRows.data ?? []) as JsonRecord[]).map((l) => [String(l.id), l]));
    const materialMap = new Map(((materialRows.data ?? []) as JsonRecord[]).map((m) => [String(m.id), m]));
    const nosDisplayFactorByMaterialId = new Map<string, number>();
    const entryFactorByKey = new Map<string, number>();
    for (const conversion of materialUomRows) {
      const material = materialMap.get(toTrimmedString(conversion.material_id));
      const factor = Number(conversion.conversion_factor ?? 0);
      if (factor > 0 && toTrimmedString(conversion.to_uom_code) === toTrimmedString(material?.base_uom_code)) {
        entryFactorByKey.set(`${toTrimmedString(conversion.material_id)}|${toTrimmedString(conversion.from_uom_code)}`, factor);
      }
      if (toTrimmedString(conversion.from_uom_code) === "NOS"
        && toTrimmedString(material?.base_uom_code) === "MTR"
        && toTrimmedString(conversion.to_uom_code) === toTrimmedString(material?.base_uom_code)
        && Number.isFinite(factor) && factor > 0) {
        nosDisplayFactorByMaterialId.set(toTrimmedString(conversion.material_id), factor);
      }
    }

    // §MI20 (2026-08-19) — SAP's own MI20 shows a Difference Value (money), not
    // just qty/%; this report never carried one. POSTED items get the ACTUAL
    // rate that was really used at posting time (stock_ledger.valuation_rate
    // for that item's own posted_stock_document_id, a historical fact, never
    // recomputed later). PENDING items get today's live rate via the same
    // fetchCurrentValuationRates() the real Post handler itself uses to value
    // the posting — an honest preview, not a promise, since WAR can still move
    // before this actually posts. Batch is intentionally not part of the key
    // for pending items (matches stock_snapshot's own known blended-not-per-
    // batch limitation, §104.9's already-documented gap — not new here).
    const postedItems = items.filter((i) => i.posted_stock_document_id);
    const pendingItems = items.filter((i) => !i.posted_stock_document_id);
    const postedDocIds = [...new Set(postedItems.map((i) => toTrimmedString(i.posted_stock_document_id)).filter(Boolean))];
    // fetchCurrentValuationRates() takes one company at a time (stock_snapshot
    // is queried per-company) -- this report can legitimately span several
    // companies at once (no company_id filter = every scoped company), so
    // resolve pending rates per-company and merge into one map keyed with the
    // company id included, to avoid one company's rates silently overwriting
    // or being read for another's rows.
    const [postedLedgerRows, ...pendingRateMapsByCompany] = await Promise.all([
      postedDocIds.length
        ? fetchInChunks<JsonRecord>(postedDocIds, (chunk) =>
          serviceRoleClient.schema("erp_inventory").from("stock_ledger").select("stock_document_id, valuation_rate").in("stock_document_id", chunk))
          .then((rows) => ({ data: rows }))
        : Promise.resolve({ data: [] as JsonRecord[] }),
      ...companyIds.map((cid) =>
        fetchCurrentValuationRates(
          cid,
          pendingItems
            .filter((i) => toTrimmedString(docMap.get(toTrimmedString(i.document_id))?.company_id) === cid)
            .map((i) => ({
              materialId: toTrimmedString(i.material_id),
              slocId: toTrimmedString(i.storage_location_id),
              stockType: toUpperTrimmedString(i.stock_type),
            })),
        ).then((rateMap) => ({ cid, rateMap })),
      ),
    ]);
    const postedRateByDocId = new Map<string, number>();
    for (const row of (postedLedgerRows.data ?? []) as JsonRecord[]) {
      const docId = toTrimmedString(row.stock_document_id);
      if (docId && !postedRateByDocId.has(docId)) postedRateByDocId.set(docId, Number(row.valuation_rate ?? 0));
    }
    const pendingRateByCompanyKey = new Map<string, number>();
    for (const entry of pendingRateMapsByCompany) {
      for (const [key, rate] of entry.rateMap.entries()) {
        pendingRateByCompanyKey.set(`${entry.cid}|${key}`, rate);
      }
    }

    const result = items.map((item) => {
      const doc = docMap.get(toTrimmedString(item.document_id));
      const company = companyMap.get(toTrimmedString(doc?.company_id));
      const location = locationMap.get(toTrimmedString(item.storage_location_id));
      const material = materialMap.get(toTrimmedString(item.material_id));
      const differenceQty = parseNullableNumber(item.difference_qty) ?? 0;
      const displayFactor = toTrimmedString(item.base_uom_code) === toTrimmedString(material?.base_uom_code)
        ? (nosDisplayFactorByMaterialId.get(toTrimmedString(item.material_id)) ?? 1)
        : 1;
      const toDisplayQty = (quantity: number | null): number | null => quantity === null ? null : Number((quantity / displayFactor).toFixed(4));
      const displayBookQty = toDisplayQty(parseNullableNumber(item.book_qty));
      const displayPhysicalQty = toDisplayQty(parseNullableNumber(item.physical_qty));
      const displayDifferenceQty = Number((differenceQty / displayFactor).toFixed(4));
      const valuationRate = item.posted_stock_document_id
        ? (postedRateByDocId.get(toTrimmedString(item.posted_stock_document_id)) ?? 0)
        : (pendingRateByCompanyKey.get(`${toTrimmedString(doc?.company_id)}|${toTrimmedString(item.material_id)}|${toTrimmedString(item.storage_location_id)}|${toUpperTrimmedString(item.stock_type)}`) ?? 0);
      // The unit the count was typed in on IN08/IN09; book and difference are shown in it too.
      // Pack-PO lines are counted as packs x per-pack qty, so their entry unit is PACK.
      const perPack = Number(packingOrderMap.get(toTrimmedString(item.packing_order_id))?.fill_qty_per_pack ?? 0);
      const typedUom = toTrimmedString(item.entered_uom_code);
      const isCounted = item.physical_qty !== null && item.physical_qty !== undefined;
      let entryUom: string | null = null;
      let entryFactor = 1;
      if (isCounted && perPack > 0) {
        entryUom = "PACK";
        entryFactor = perPack;
      } else if (isCounted) {
        const typedFactor = typedUom === toTrimmedString(item.base_uom_code)
          ? 1
          : entryFactorByKey.get(`${toTrimmedString(item.material_id)}|${typedUom}`);
        entryUom = typedFactor ? typedUom : toTrimmedString(item.base_uom_code);
        entryFactor = typedFactor || 1;
      }
      const toEntryQty = (quantity: number | null): number | null =>
        entryUom === null || quantity === null ? null : Number((quantity / entryFactor).toFixed(4));
      return {
        entry_book_qty: toEntryQty(parseNullableNumber(item.book_qty)),
        entry_physical_qty: toEntryQty(parseNullableNumber(item.physical_qty)),
        entry_difference_qty: toEntryQty(differenceQty),
        entry_uom_code: entryUom,
        pi_document_id: doc?.id ?? null,
        pi_document_number: doc?.document_number ?? null,
        pi_status: doc?.status ?? null,
        count_date: doc?.count_date ?? null,
        posting_date: doc?.posting_date ?? null,
        company_code: company?.company_code ?? null,
        company_name: company?.company_name ?? null,
        storage_location_code: location?.code ?? null,
        storage_location_name: location?.name ?? null,
        material_pace_code: material?.pace_code ?? null,
        material_name: material?.material_name ?? null,
        material_external_code: material?.external_code ?? null,
        batch_number: item.batch_number ?? null,
        packing_order_number: packingOrderMap.get(toTrimmedString(item.packing_order_id))?.po_number ?? null,
        counted_by_display: countedByDisplayMap.get(toTrimmedString(item.counted_by)) ?? null,
        counted_at: item.counted_at ?? null,
        stock_type: item.stock_type,
        book_qty: displayBookQty,
        physical_qty: displayPhysicalQty,
        difference_qty: displayDifferenceQty,
        difference_pct: item.book_qty ? Number(((differenceQty / Number(item.book_qty)) * 100).toFixed(2)) : null,
        valuation_rate: valuationRate,
        difference_value: Number((differenceQty * valuationRate).toFixed(2)),
        base_uom_code: displayFactor === 1 ? item.base_uom_code : "NOS",
        movement_type: item.posted_stock_document_id
          ? derivePIMovementType(String(item.stock_type), differenceQty)
          : null,
        posted: Boolean(item.posted_stock_document_id),
        // Found live 2026-08-14 — a CANCELLED document's items never posted (cancel is only
        // allowed from OPEN, before posting), but `posted` alone reads as "Pending" forever,
        // which misleadingly implies it will eventually post. Give the caller the real status.
        status_label: item.posted_stock_document_id
          ? "POSTED"
          : toUpperTrimmedString(doc?.status) === "CANCELLED"
          ? "CANCELLED"
          : "PENDING",
      };
    });

    return okResponse({ items: result }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_DIFF_REPORT_FAILED";
    const status = code === "PI_SCOPE_VIOLATION" ? 403 : 500;
    return piErrorResponse(req, ctx, code, status, code);
  }
}

// §Q6-2026-09-29 — typeahead search backing MI20's Document Number MultiValueFilterField,
// same shape/pattern as stock_reports.handlers.ts's searchStockLedgerBatchNumbers/
// searchStockLedgerPackingPoNumbers (this module has its own company-scope helper
// (listPIScopedCompanyIds) instead of that file's resolveCompanyScopeList, so mirrored
// rather than imported).
export async function searchPIDocumentNumbersHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const q = toTrimmedString(url.searchParams.get("q"));
    const requestedCompanyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const scopedCompanyIds = await listPIScopedCompanyIds(ctx);
    let effectiveCompanyIds: string[] | null;
    if (requestedCompanyIds.length > 0) {
      if (scopedCompanyIds && requestedCompanyIds.some((id) => !scopedCompanyIds.includes(id))) {
        return piErrorResponse(req, ctx, "PI_SCOPE_VIOLATION", 403, "One or more requested companies are outside your access.");
      }
      effectiveCompanyIds = requestedCompanyIds;
    } else {
      effectiveCompanyIds = scopedCompanyIds;
    }
    if (effectiveCompanyIds && effectiveCompanyIds.length === 0) {
      return okResponse({ data: [] }, ctx.request_id, req);
    }

    let query = serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_document")
      .select("document_number")
      .order("document_number", { ascending: false })
      .limit(50);
    if (effectiveCompanyIds) query = query.in("company_id", effectiveCompanyIds);
    if (q) query = query.ilike("document_number", `%${q}%`);

    const { data, error } = await query;
    if (error) throw new Error("PI_DOC_NUMBER_SEARCH_FAILED");
    const values = [...new Set(((data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.document_number)).filter(Boolean))]
      .map((value) => ({ value, label: value }));
    return okResponse({ data: values }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_DOC_NUMBER_SEARCH_FAILED";
    return piErrorResponse(req, ctx, code, code === "PI_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

// §Q6-2026-09-29 — typeahead search backing MI20's Batch Number MultiValueFilterField.
// physical_inventory_item has no company_id column of its own — scope by first resolving
// this caller's allowed documents, then searching items under those documents only.
export async function searchPIBatchNumbersHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const q = toTrimmedString(url.searchParams.get("q"));
    const requestedCompanyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const scopedCompanyIds = await listPIScopedCompanyIds(ctx);
    let effectiveCompanyIds: string[] | null;
    if (requestedCompanyIds.length > 0) {
      if (scopedCompanyIds && requestedCompanyIds.some((id) => !scopedCompanyIds.includes(id))) {
        return piErrorResponse(req, ctx, "PI_SCOPE_VIOLATION", 403, "One or more requested companies are outside your access.");
      }
      effectiveCompanyIds = requestedCompanyIds;
    } else {
      effectiveCompanyIds = scopedCompanyIds;
    }
    if (effectiveCompanyIds && effectiveCompanyIds.length === 0) {
      return okResponse({ data: [] }, ctx.request_id, req);
    }

    let docQuery = serviceRoleClient.schema("erp_procurement").from("physical_inventory_document").select("id");
    if (effectiveCompanyIds) docQuery = docQuery.in("company_id", effectiveCompanyIds);
    const { data: docRows, error: docError } = await docQuery;
    if (docError) throw new Error("PI_BATCH_SEARCH_FAILED");
    const documentIds = ((docRows ?? []) as JsonRecord[]).map((row) => String(row.id));
    if (documentIds.length === 0) return okResponse({ data: [] }, ctx.request_id, req);

    let itemQuery = serviceRoleClient
      .schema("erp_procurement")
      .from("physical_inventory_item")
      .select("batch_number")
      .not("batch_number", "is", null)
      .in("document_id", documentIds)
      .order("batch_number", { ascending: true })
      .limit(200);
    if (q) itemQuery = itemQuery.ilike("batch_number", `%${q}%`);

    const { data, error } = await itemQuery;
    if (error) throw new Error("PI_BATCH_SEARCH_FAILED");
    const values = [...new Set(((data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.batch_number)).filter(Boolean))]
      .slice(0, 50)
      .map((value) => ({ value, label: value }));
    return okResponse({ data: values }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "PI_BATCH_SEARCH_FAILED";
    return piErrorResponse(req, ctx, code, code === "PI_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}
