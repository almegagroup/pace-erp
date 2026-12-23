/*
 * File-Path: supabase/functions/api/_core/procurement/location_transfer.handlers.ts
 * Domain: PROCUREMENT / INVENTORY
 * Purpose: IN10 / IN11 location transfer request + posting workbench handlers.
 * Authority: Backend
 */

import type { ContextResolution } from "../../_pipeline/context.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { todayIsoInKolkata } from "../../_shared/dateUtils.ts";
import { assertCompanyScope, isCompanyScopeAdminBypass } from "../../_shared/companyScope.ts";
import { canMaintainCompanyResource } from "../../_shared/companyResourceAccess.ts";
import { generateMaterialDocNumber } from "../../_shared/materialDocument.ts";
import { fetchAllRows } from "../../_shared/fetchAllRows.ts";
import { getMtsMachineStorageLocationIds } from "../../_shared/mtsMachineLocations.ts";
import { errorResponse, okResponse } from "../response.ts";

type JsonRecord = Record<string, unknown>;
type ProcurementHandlerContext = {
  context: Extract<ContextResolution, { status: "RESOLVED" }>;
  request_id: string;
  auth_user_id: string;
  roleCode: string;
};
type LtrRow = Record<string, unknown>;
type LtrLineRow = Record<string, unknown>;
type LtrPostingRow = Record<string, unknown>;
type TransferLineInput = {
  id?: string | null;
  source_storage_location_id: string;
  target_storage_location_id: string;
  material_id: string;
  requested_qty: number;
  uom_code?: string | null;
  stock_type_code: string;
  batch_number?: string | null;
  source_lot_ref?: string | null;
  remarks?: string | null;
};
type PostingInput = {
  request_line_id: string;
  quantity: number;
  remarks?: string | null;
};
type AvailabilityPreviewRow = {
  client_row_id: string;
  source_storage_location_id: string;
  target_storage_location_id: string;
  material_id: string;
  stock_type_code: string;
  requested_qty: number;
  uom_code: string | null;
  batch_number: string | null;
  source_lot_ref: string | null;
  live_qty: number;
  reserved_other_qty: number;
  available_qty: number;
  valuation_rate: number;
  is_valid: boolean;
  invalid_reason: string | null;
};

const REQUEST_RESOURCE = "PROC_LOC_TRANSFER_REQ";
const POST_RESOURCE = "PROC_LOC_TRANSFER_POST";
const REVERSE_RESOURCE = "PROC_LOC_TRANSFER_REVERSE";
const REQUEST_STATUSES = new Set(["OPEN", "PARTIALLY_POSTED", "POSTED", "CANCELLED"]);
const LINE_STATUSES = new Set(["OPEN", "PARTIALLY_POSTED", "POSTED", "CANCELLED"]);
const STOCK_TYPES = new Set(["UNRESTRICTED", "QUALITY_INSPECTION", "BLOCKED"]);
const RESERVATION_ACTIVE_STATUSES = ["OPEN", "PARTIAL", "FULLY_ISSUED"];
const EPSILON = 0.000001;

function parseBody(req: Request): Promise<JsonRecord> {
  return req.json().catch(() => ({} as JsonRecord));
}

function toTrimmedString(value: unknown): string {
  return String(value ?? "").trim();
}

function toUpperTrimmedString(value: unknown): string {
  return toTrimmedString(value).toUpperCase();
}

function parseNullableNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parsePositiveNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function nowIsoString(): string {
  return new Date().toISOString();
}

function todayIsoDate(): string {
  return todayIsoInKolkata();
}

function getPathSegments(req: Request): string[] {
  return new URL(req.url).pathname.split("/").filter(Boolean);
}

function getRequestIdFromPath(req: Request): string {
  return getPathSegments(req)[3] ?? "";
}

function getPostingIdFromPath(req: Request): string {
  // /api/procurement/location-transfer-postings/:postingId/reverse
  //  0    1           2                            3          4
  return getPathSegments(req)[3] ?? "";
}

function ltrErrorResponse(
  req: Request,
  ctx: ProcurementHandlerContext,
  code: string,
  status: number,
  message: string,
  extra?: JsonRecord,
): Response {
  return errorResponse(code, message, ctx.request_id, "NONE", status, extra ?? {}, req);
}

async function assertScopedCompanyAccess(
  ctx: ProcurementHandlerContext,
  companyId: string,
  resourceCode: string,
  action: "VIEW" | "WRITE" | "EDIT" | "APPROVE",
): Promise<void> {
  try {
    await assertCompanyScope(ctx, companyId);
  } catch {
    throw new Error("LTR_SCOPE_VIOLATION");
  }
  if (isCompanyScopeAdminBypass(ctx)) return;
  const allowed = await canMaintainCompanyResource(ctx, companyId, resourceCode, action);
  if (!allowed) throw new Error("LTR_SCOPE_VIOLATION");
}

async function generateProcurementDocNumber(docType: string): Promise<string> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .rpc("generate_doc_number", { p_doc_type: docType });
  if (error || !data) throw new Error("PROCUREMENT_DOC_NUMBER_FAILED");
  return String(data);
}

async function fetchRequestRow(requestId: string): Promise<LtrRow> {
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .from("location_transfer_request")
    .select("*")
    .eq("id", requestId)
    .single();
  if (error || !data) throw new Error("LTR_REQUEST_NOT_FOUND");
  return data as LtrRow;
}

async function fetchRequestRowByNumber(companyId: string, ltrNumber: string): Promise<LtrRow> {
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .from("location_transfer_request")
    .select("*")
    .eq("company_id", companyId)
    .eq("ltr_number", ltrNumber)
    .single();
  if (error || !data) throw new Error("LTR_REQUEST_NOT_FOUND");
  return data as LtrRow;
}

async function fetchRequestLines(requestId: string): Promise<LtrLineRow[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .from("location_transfer_request_line")
    .select("*")
    .eq("request_id", requestId)
    .order("line_no", { ascending: true });
  if (error) throw new Error("LTR_LINE_FETCH_FAILED");
  return (data ?? []) as LtrLineRow[];
}

async function fetchRequestPostings(requestId: string): Promise<LtrPostingRow[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .from("location_transfer_posting")
    .select("*")
    .eq("request_id", requestId)
    .order("posted_at", { ascending: false });
  if (error) throw new Error("LTR_POSTING_FETCH_FAILED");
  return (data ?? []) as LtrPostingRow[];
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
  if (scopedCompanyId) query = query.eq("company_id", scopedCompanyId);
  const { data, error } = await query.maybeSingle();
  if (error || !data?.company_id) throw new Error("LTR_STORAGE_LOCATION_SCOPE_NOT_FOUND");
  return { company_id: String(data.company_id) };
}

async function getMaterialInfo(materialIds: string[]): Promise<Map<string, JsonRecord>> {
  const uniqueMaterialIds = [...new Set(materialIds.map((entry) => toTrimmedString(entry)).filter(Boolean))];
  if (uniqueMaterialIds.length === 0) return new Map();
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("material_master")
    .select("id, pace_code, material_name, material_type, base_uom_code")
    .in("id", uniqueMaterialIds);
  if (error) throw new Error("LTR_MATERIAL_LOOKUP_FAILED");
  return new Map(((data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
}

// MTS FG is never tracked batch / Packing-PO wise (make-to-stock), so a
// transfer of it needs no batch or source lot. MTS is a property of the SKU,
// not of the company: a depot only receives it (STO), so look in every company
// for a PMTS Packing PO or an MTS Opening Stock document.
async function listMtsFgMaterialIds(materialIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(materialIds.map((entry) => toTrimmedString(entry)).filter(Boolean))];
  if (ids.length === 0) return new Set();
  const [packing, openingDocs] = await Promise.all([
    Promise.all(ids.map((id) => serviceRoleClient.schema("erp_production").from("packing_order")
      .select("material_id").eq("po_type", "PMTS").eq("material_id", id).limit(1))),
    serviceRoleClient.schema("erp_procurement").from("opening_stock_document")
      .select("id").eq("po_type", "MTS"),
  ]);
  if (packing.some((response) => response.error) || openingDocs.error) throw new Error("LTR_MATERIAL_LOOKUP_FAILED");
  const result = new Set(
    packing.flatMap((response) => (response.data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.material_id)),
  );
  const docIds = ((openingDocs.data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.id));
  if (docIds.length > 0) {
    const { data, error } = await serviceRoleClient.schema("erp_procurement").from("opening_stock_line")
      .select("material_id").in("document_id", docIds).in("material_id", ids);
    if (error) throw new Error("LTR_MATERIAL_LOOKUP_FAILED");
    for (const row of (data ?? []) as JsonRecord[]) result.add(toTrimmedString(row.material_id));
  }
  return result;
}

async function listCompanyMappedMaterialIds(companyId: string, materialIds: string[]): Promise<Set<string>> {
  const uniqueMaterialIds = [...new Set(materialIds.map((entry) => toTrimmedString(entry)).filter(Boolean))];
  if (uniqueMaterialIds.length === 0) return new Set();
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("material_company_ext")
    .select("material_id")
    .eq("company_id", companyId)
    .in("material_id", uniqueMaterialIds);
  if (error) throw new Error("LTR_COMPANY_MATERIAL_LOOKUP_FAILED");
  return new Set(((data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.material_id)).filter(Boolean));
}

async function getLiveStockBalance(params: {
  companyId: string;
  storageLocationId: string;
  materialId: string;
  stockTypeCode: string;
  batchNumber?: string | null;
  sourceLotRef?: string | null;
  materialType: string;
}): Promise<{ quantity: number; valuationRate: number }> {
  const batchNumber = toTrimmedString(params.batchNumber);
  const sourceLotRef = toTrimmedString(params.sourceLotRef);
  // business owner, 2026-09-26 -- same root cause found live in IN13's
  // stock_status_change.handlers.ts (CMP003, 2026-09-24): SFG/FG are the
  // only material types genuinely split into per-batch stock pools (§116);
  // RM/PM/INT are always "blended" at the stock level even though a
  // production-consumption posting against them routinely carries a
  // batch_number anyway (tagging WHICH production batch it fed, for
  // genealogy -- §83.15.1/§104.9), not because the RM/PM/INT itself has
  // multiple lots. line.batch_number is only ever required for SFG/FG here
  // (see normalizeLinesForSave above) -- an ordinary RM/PM/INT Location
  // Transfer line always calls this with batchNumber blank, and the old
  // ".is('batch_number', null)" fallback excluded every one of those
  // batch-tagged production-consumption OUT rows, inflating availableQty
  // by the full amount ever issued to production. Only SFG/FG (genuinely
  // batch-split) keep that fallback; RM/PM/INT sum every row regardless.
  const isBatchTrackedType = params.materialType === "SFG" || params.materialType === "FG";
  // Paged via fetchAllRows, not a plain .select() -- a busy material+location
  // can accumulate well over PostgREST's 1000-row default cap in its ledger
  // history, and this balance is batch-specific (or explicitly NULL-batch),
  // so it can't be swapped for stock_snapshot the way a non-batch check can
  // (stock_snapshot deliberately blends every batch into one running total).
  let data: JsonRecord[];
  try {
    data = await fetchAllRows<JsonRecord>((from, to) => {
      let query = serviceRoleClient
        .schema("erp_inventory")
        .from("stock_ledger")
        .select("direction, quantity, valuation_rate")
        .eq("company_id", params.companyId)
        .eq("storage_location_id", params.storageLocationId)
        .eq("material_id", params.materialId)
        .eq("stock_type_code", params.stockTypeCode)
        .order("ledger_seq", { ascending: true })
        .range(from, to);
      if (batchNumber) {
        query = query.eq("batch_number", batchNumber);
      } else if (isBatchTrackedType) {
        query = query.is("batch_number", null);
      }
      if (sourceLotRef) {
        query = query.eq("source_lot_ref", sourceLotRef);
      }
      return query;
    });
  } catch {
    throw new Error("LTR_STOCK_LOOKUP_FAILED");
  }
  let quantity = 0;
  let lastRate = 0;
  for (const row of data) {
    const sign = toUpperTrimmedString(row.direction) === "OUT" ? -1 : 1;
    quantity += Number(parseNullableNumber(row.quantity) ?? 0) * sign;
    if (parseNullableNumber(row.valuation_rate) !== null) {
      lastRate = Number(parseNullableNumber(row.valuation_rate) ?? lastRate);
    }
  }
  return { quantity: Number(quantity.toFixed(6)), valuationRate: lastRate };
}

async function getReservedQtyOther(params: {
  companyId: string;
  storageLocationId: string;
  materialId: string;
  batchNumber?: string | null;
  sourceLotRef?: string | null;
  excludeRequestId?: string | null;
  excludeLineId?: string | null;
}): Promise<number> {
  let query = serviceRoleClient
    .schema("erp_production")
    .from("reservation_document")
    .select("balance_qty, source_id, source_line_id")
    .eq("source_type", "LOCATION_TRANSFER")
    .eq("company_id", params.companyId)
    .eq("storage_location_id", params.storageLocationId)
    .eq("material_id", params.materialId)
    .in("status", RESERVATION_ACTIVE_STATUSES);
  const batchNumber = toTrimmedString(params.batchNumber);
  const sourceLotRef = toTrimmedString(params.sourceLotRef);
  query = batchNumber ? query.eq("batch_number", batchNumber) : query.is("batch_number", null);
  query = sourceLotRef ? query.eq("source_lot_ref", sourceLotRef) : query.is("source_lot_ref", null);
  const { data, error } = await query;
  if (error) throw new Error("LTR_RESERVATION_LOOKUP_FAILED");
  let reserved = 0;
  for (const row of (data ?? []) as JsonRecord[]) {
    if (params.excludeRequestId && toTrimmedString(row.source_id) === params.excludeRequestId) {
      if (!params.excludeLineId || toTrimmedString(row.source_line_id) === params.excludeLineId) {
        continue;
      }
    }
    reserved += Number(parseNullableNumber(row.balance_qty) ?? 0);
  }
  return Number(reserved.toFixed(6));
}

async function getLineAvailability(params: {
  companyId: string;
  storageLocationId: string;
  materialId: string;
  stockTypeCode: string;
  batchNumber?: string | null;
  sourceLotRef?: string | null;
  excludeRequestId?: string | null;
  excludeLineId?: string | null;
  materialType: string;
}): Promise<{ liveQty: number; reservedOtherQty: number; availableQty: number; valuationRate: number }> {
  const [live, reservedOtherQty] = await Promise.all([
    getLiveStockBalance({
      companyId: params.companyId,
      storageLocationId: params.storageLocationId,
      materialId: params.materialId,
      stockTypeCode: params.stockTypeCode,
      batchNumber: params.batchNumber,
      sourceLotRef: params.sourceLotRef,
      materialType: params.materialType,
    }),
    getReservedQtyOther({
      companyId: params.companyId,
      storageLocationId: params.storageLocationId,
      materialId: params.materialId,
      batchNumber: params.batchNumber,
      sourceLotRef: params.sourceLotRef,
      excludeRequestId: params.excludeRequestId,
      excludeLineId: params.excludeLineId,
    }),
  ]);
  const availableQty = Number((live.quantity - reservedOtherQty).toFixed(6));
  return {
    liveQty: live.quantity,
    reservedOtherQty,
    availableQty,
    valuationRate: live.valuationRate,
  };
}

async function normalizeLinesForSave(companyId: string, rawLines: unknown, requestId?: string | null): Promise<TransferLineInput[]> {
  const lines = Array.isArray(rawLines) ? rawLines : [];
  if (lines.length === 0) throw new Error("LTR_LINE_REQUIRED");

  const normalized = lines.map((entry) => {
    const line = (entry ?? {}) as JsonRecord;
    return {
      id: toTrimmedString(line.id) || null,
      source_storage_location_id: toTrimmedString(line.source_storage_location_id),
      target_storage_location_id: toTrimmedString(line.target_storage_location_id),
      material_id: toTrimmedString(line.material_id),
      requested_qty: Number(parsePositiveNumber(line.requested_qty) ?? 0),
      uom_code: toTrimmedString(line.uom_code) || null,
      stock_type_code: toUpperTrimmedString(line.stock_type_code),
      batch_number: toTrimmedString(line.batch_number) || null,
      source_lot_ref: toTrimmedString(line.source_lot_ref) || null,
      remarks: toTrimmedString(line.remarks) || null,
    };
  });

  const materialInfo = await getMaterialInfo(normalized.map((line) => line.material_id));
  const mappedMaterialIds = await listCompanyMappedMaterialIds(companyId, normalized.map((line) => line.material_id));

  const mtsFgIds = await listMtsFgMaterialIds(normalized.map((line) => line.material_id));

  for (const [index, line] of normalized.entries()) {
    if (
      !line.source_storage_location_id
      || !line.target_storage_location_id
      || !line.material_id
      || !(line.requested_qty > 0)
      || !STOCK_TYPES.has(line.stock_type_code)
    ) {
      throw new Error(`LTR_LINE_INVALID_${index + 1}`);
    }
    if (line.source_storage_location_id === line.target_storage_location_id) {
      throw new Error("LTR_SOURCE_TARGET_SAME");
    }
    if (!mappedMaterialIds.has(line.material_id)) {
      throw new Error("LTR_COMPANY_MATERIAL_SCOPE_INVALID");
    }
    const material = materialInfo.get(line.material_id);
    if (!material) throw new Error("LTR_MATERIAL_NOT_FOUND");
    const materialType = toUpperTrimmedString(material.material_type);
    const isMtsFg = materialType === "FG" && mtsFgIds.has(line.material_id);
    if (isMtsFg) {
      line.batch_number = null;
      line.source_lot_ref = null;
    }
    if (materialType === "SFG" && !line.batch_number) {
      throw new Error("LTR_BATCH_REQUIRED_FOR_SFG");
    }
    if (materialType === "FG" && !isMtsFg && (!line.batch_number || !line.source_lot_ref)) {
      throw new Error("LTR_LOT_REQUIRED_FOR_FG");
    }
    const [sourceScope, targetScope] = await Promise.all([
      getStorageLocationScope(line.source_storage_location_id, companyId),
      getStorageLocationScope(line.target_storage_location_id, companyId),
    ]);
    if (sourceScope.company_id !== companyId || targetScope.company_id !== companyId) {
      throw new Error("LTR_STORAGE_LOCATION_SCOPE_NOT_FOUND");
    }
    const availability = await getLineAvailability({
      companyId,
      storageLocationId: line.source_storage_location_id,
      materialId: line.material_id,
      stockTypeCode: line.stock_type_code,
      batchNumber: line.batch_number,
      sourceLotRef: line.source_lot_ref,
      excludeRequestId: requestId ?? null,
      excludeLineId: line.id ?? null,
      materialType: isMtsFg ? "MTS_FG" : materialType,
    });
    if (line.requested_qty > availability.availableQty + EPSILON) {
      throw new Error("LTR_REQUEST_QTY_EXCEEDS_AVAILABLE");
    }
    if (!line.uom_code) {
      line.uom_code = toTrimmedString(material.base_uom_code) || "KG";
    }
  }

  return normalized;
}

async function buildAvailabilityPreview(
  companyId: string,
  rawLines: unknown,
  requestId?: string | null,
): Promise<AvailabilityPreviewRow[]> {
  const lines = Array.isArray(rawLines) ? rawLines : [];
  if (lines.length === 0) return [];

  const normalized = lines.map((entry, index) => {
    const line = (entry ?? {}) as JsonRecord;
    return {
      client_row_id: toTrimmedString(line.client_row_id) || toTrimmedString(line.id) || `ROW-${index + 1}`,
      id: toTrimmedString(line.id) || null,
      source_storage_location_id: toTrimmedString(line.source_storage_location_id),
      target_storage_location_id: toTrimmedString(line.target_storage_location_id),
      material_id: toTrimmedString(line.material_id),
      requested_qty: Number(parseNullableNumber(line.requested_qty) ?? 0),
      uom_code: toTrimmedString(line.uom_code) || null,
      stock_type_code: toUpperTrimmedString(line.stock_type_code),
      batch_number: toTrimmedString(line.batch_number) || null,
      source_lot_ref: toTrimmedString(line.source_lot_ref) || null,
    };
  });

  const materialInfo = await getMaterialInfo(normalized.map((line) => line.material_id));
  const mappedMaterialIds = await listCompanyMappedMaterialIds(companyId, normalized.map((line) => line.material_id));

  const mtsFgIds = await listMtsFgMaterialIds(normalized.map((line) => line.material_id));

  const rows: AvailabilityPreviewRow[] = [];
  for (const line of normalized) {
    let invalidReason: string | null = null;
    if (!line.source_storage_location_id || !line.target_storage_location_id || !line.material_id) {
      invalidReason = "Source, target, and material are required.";
    } else if (!STOCK_TYPES.has(line.stock_type_code)) {
      invalidReason = "Invalid stock type.";
    } else if (line.source_storage_location_id === line.target_storage_location_id) {
      invalidReason = "Source and target location cannot be the same.";
    } else if (!mappedMaterialIds.has(line.material_id)) {
      invalidReason = "Material is not mapped to this company.";
    }

    let materialType = "";
    if (!invalidReason) {
      const material = materialInfo.get(line.material_id);
      if (!material) {
        invalidReason = "Material not found.";
      } else {
        materialType = toUpperTrimmedString(material.material_type);
        if (materialType === "FG" && mtsFgIds.has(line.material_id)) {
          materialType = "MTS_FG";
          line.batch_number = null;
          line.source_lot_ref = null;
        }
        if (materialType === "SFG" && !line.batch_number) {
          invalidReason = "Batch number is required for SFG materials.";
        } else if (materialType === "FG" && (!line.batch_number || !line.source_lot_ref)) {
          invalidReason = "Batch number and source lot are required for FG materials.";
        } else {
          const [sourceScope, targetScope] = await Promise.all([
            getStorageLocationScope(line.source_storage_location_id, companyId),
            getStorageLocationScope(line.target_storage_location_id, companyId),
          ]);
          if (sourceScope.company_id !== companyId || targetScope.company_id !== companyId) {
            invalidReason = "Source or target location does not belong to this company.";
          }
        }
      }
    }

    let liveQty = 0;
    let reservedOtherQty = 0;
    let availableQty = 0;
    let valuationRate = 0;
    if (!invalidReason) {
      const availability = await getLineAvailability({
        companyId,
        storageLocationId: line.source_storage_location_id,
        materialId: line.material_id,
        stockTypeCode: line.stock_type_code,
        batchNumber: line.batch_number,
        sourceLotRef: line.source_lot_ref,
        excludeRequestId: requestId ?? null,
        excludeLineId: line.id ?? null,
        materialType,
      });
      liveQty = availability.liveQty;
      reservedOtherQty = availability.reservedOtherQty;
      availableQty = availability.availableQty;
      valuationRate = availability.valuationRate;
      if (!(line.requested_qty > 0)) {
        invalidReason = "Requested quantity must be above zero.";
      } else if (line.requested_qty > availability.availableQty + EPSILON) {
        invalidReason = "Requested quantity exceeds available quantity.";
      }
    }

    rows.push({
      client_row_id: line.client_row_id,
      source_storage_location_id: line.source_storage_location_id,
      target_storage_location_id: line.target_storage_location_id,
      material_id: line.material_id,
      stock_type_code: line.stock_type_code,
      requested_qty: Number(line.requested_qty.toFixed(6)),
      uom_code: line.uom_code,
      batch_number: line.batch_number,
      source_lot_ref: line.source_lot_ref,
      live_qty: Number(liveQty.toFixed(6)),
      reserved_other_qty: Number(reservedOtherQty.toFixed(6)),
      available_qty: Number(availableQty.toFixed(6)),
      valuation_rate: valuationRate,
      is_valid: !invalidReason,
      invalid_reason: invalidReason,
    });
  }
  return rows;
}

function deriveHeaderStatusFromLines(lines: LtrLineRow[]): string {
  const hasOpen = lines.some((line) => {
    const status = toUpperTrimmedString(line.status);
    return status === "OPEN" || status === "PARTIALLY_POSTED";
  });
  const hasPosted = lines.some((line) => toUpperTrimmedString(line.status) === "POSTED");
  if (hasOpen && hasPosted) return "PARTIALLY_POSTED";
  if (hasOpen) return "OPEN";
  if (hasPosted) return "POSTED";
  return "CANCELLED";
}

function deriveLineStatus(requestedQty: number, postedQty: number): string {
  if (postedQty <= EPSILON) return "OPEN";
  if (postedQty >= requestedQty - EPSILON) return "POSTED";
  return "PARTIALLY_POSTED";
}

async function syncReservationForLine(
  requestId: string,
  lineId: string,
  line: TransferLineInput | LtrLineRow,
  companyId: string,
  postedQty: number,
  updatedBy: string,
): Promise<void> {
  const requestedQty = Number(parseNullableNumber((line as JsonRecord).requested_qty) ?? 0);
  const nextStatus =
    postedQty >= requestedQty - EPSILON
      ? "FULLY_ISSUED"
      : postedQty > EPSILON
        ? "PARTIAL"
        : "OPEN";
  const payload = {
    source_type: "LOCATION_TRANSFER",
    source_id: requestId,
    source_line_id: lineId,
    company_id: companyId,
    material_id: toTrimmedString((line as JsonRecord).material_id),
    storage_location_id: toTrimmedString((line as JsonRecord).source_storage_location_id),
    required_qty: requestedQty,
    uom_code: toTrimmedString((line as JsonRecord).uom_code) || "KG",
    required_by_date: null,
    issued_qty: Number(postedQty.toFixed(6)),
    status: nextStatus,
    batch_number: toTrimmedString((line as JsonRecord).batch_number) || null,
    source_lot_ref: toTrimmedString((line as JsonRecord).source_lot_ref) || null,
    last_updated_by: updatedBy,
    last_updated_at: nowIsoString(),
  };

  const { data: existing, error: lookupError } = await serviceRoleClient
    .schema("erp_production")
    .from("reservation_document")
    .select("id")
    .eq("source_type", "LOCATION_TRANSFER")
    .eq("source_line_id", lineId)
    .maybeSingle();
  if (lookupError) throw new Error("LTR_RESERVATION_SYNC_FAILED");

  if (existing?.id) {
    const { error } = await serviceRoleClient
      .schema("erp_production")
      .from("reservation_document")
      .update(payload)
      .eq("id", existing.id as string);
    if (error) throw new Error("LTR_RESERVATION_SYNC_FAILED");
  } else {
    const { error } = await serviceRoleClient
      .schema("erp_production")
      .from("reservation_document")
      .insert({
        ...payload,
        created_by: updatedBy,
      });
    if (error) throw new Error("LTR_RESERVATION_SYNC_FAILED");
  }
}

async function cancelReservationsForRequest(requestId: string, updatedBy: string): Promise<void> {
  const { error } = await serviceRoleClient
    .schema("erp_production")
    .from("reservation_document")
    .update({
      status: "CANCELLED",
      last_updated_by: updatedBy,
      last_updated_at: nowIsoString(),
    })
    .eq("source_type", "LOCATION_TRANSFER")
    .eq("source_id", requestId)
    .neq("status", "CANCELLED");
  if (error) throw new Error("LTR_RESERVATION_CANCEL_FAILED");
}

async function postTransferDocument(params: {
  requestId: string;
  action: "POST" | "REVERSE";
  postedBy: string;
  movements: JsonRecord[];
  context: JsonRecord;
}): Promise<void> {
  const { error } = await serviceRoleClient
    .schema("erp_inventory")
    .rpc("post_document", {
      p_reference_document_type: "LTR",
      p_reference_document_id: params.requestId,
      p_movements: params.movements,
      p_posted_by: params.postedBy,
      p_context: {
        action: params.action,
        ...params.context,
      },
    });
  if (error) {
    console.error("[location_transfer.postTransferDocument] rpc failed:", JSON.stringify(error));
    throw new Error("LTR_POST_DOCUMENT_FAILED");
  }
}

async function hydrateRequestPayload(requestId: string): Promise<JsonRecord> {
  const [requestRow, lineRows, postingRows] = await Promise.all([
    fetchRequestRow(requestId),
    fetchRequestLines(requestId),
    fetchRequestPostings(requestId),
  ]);

  const materialIds = [...new Set(lineRows.map((row) => toTrimmedString(row.material_id)).filter(Boolean))];
  const locationIds = [...new Set([
    ...lineRows.map((row) => toTrimmedString(row.source_storage_location_id)),
    ...lineRows.map((row) => toTrimmedString(row.target_storage_location_id)),
  ].filter(Boolean))];
  const userIds = [...new Set([
    toTrimmedString(requestRow.created_by),
    toTrimmedString(requestRow.last_updated_by),
    ...postingRows.map((row) => toTrimmedString(row.posted_by)),
  ].filter(Boolean))];

  const [materialRows, locationRows, userRows] = await Promise.all([
    materialIds.length
      ? serviceRoleClient.schema("erp_master").from("material_master").select("id, pace_code, material_name, material_type").in("id", materialIds)
      : Promise.resolve({ data: [] as JsonRecord[] }),
    locationIds.length
      ? serviceRoleClient.schema("erp_inventory").from("storage_location_master").select("id, code, name").in("id", locationIds)
      : Promise.resolve({ data: [] as JsonRecord[] }),
    userIds.length
      ? serviceRoleClient.schema("erp_hr").from("employee_master").select("auth_user_id, employee_code, full_name").in("auth_user_id", userIds)
      : Promise.resolve({ data: [] as JsonRecord[] }),
  ]);

  const materialMap = new Map(((materialRows.data ?? []) as JsonRecord[]).map((row) => [
    toTrimmedString(row.id),
    `${toTrimmedString(row.pace_code)} - ${toTrimmedString(row.material_name)}`.trim(),
  ]));
  const materialTypeMap = new Map(((materialRows.data ?? []) as JsonRecord[]).map((row) => [
    toTrimmedString(row.id),
    toUpperTrimmedString(row.material_type),
  ]));
  const locationMap = new Map(((locationRows.data ?? []) as JsonRecord[]).map((row) => [
    toTrimmedString(row.id),
    {
      code: toTrimmedString(row.code),
      name: toTrimmedString(row.name),
      label: `${toTrimmedString(row.code)} - ${toTrimmedString(row.name)}`.trim(),
    },
  ]));
  const userMap = new Map(((userRows.data ?? []) as JsonRecord[]).map((row) => [
    toTrimmedString(row.auth_user_id),
    `${toTrimmedString(row.employee_code)} - ${toTrimmedString(row.full_name)}`.trim(),
  ]));

  const mtsFgIds = await listMtsFgMaterialIds(materialIds);
  const lineAvailability = await Promise.all(lineRows.map((line) => getLineAvailability({
    companyId: toTrimmedString(requestRow.company_id),
    storageLocationId: toTrimmedString(line.source_storage_location_id),
    materialId: toTrimmedString(line.material_id),
    stockTypeCode: toUpperTrimmedString(line.stock_type_code),
    batchNumber: toTrimmedString(line.batch_number) || null,
    sourceLotRef: toTrimmedString(line.source_lot_ref) || null,
    excludeRequestId: requestId,
    excludeLineId: toTrimmedString(line.id),
    materialType: mtsFgIds.has(toTrimmedString(line.material_id))
      ? "MTS_FG"
      : materialTypeMap.get(toTrimmedString(line.material_id)) ?? "",
  })));

  return {
    ...requestRow,
    created_by_label: userMap.get(toTrimmedString(requestRow.created_by)) ?? null,
    last_updated_by_label: userMap.get(toTrimmedString(requestRow.last_updated_by)) ?? null,
    lines: lineRows.map((line, index) => ({
      ...line,
      material_label: materialMap.get(toTrimmedString(line.material_id)) ?? "—",
      source_storage_location: locationMap.get(toTrimmedString(line.source_storage_location_id)) ?? null,
      target_storage_location: locationMap.get(toTrimmedString(line.target_storage_location_id)) ?? null,
      available_qty: Number(lineAvailability[index]?.availableQty ?? 0),
      live_qty: Number(lineAvailability[index]?.liveQty ?? 0),
      reserved_other_qty: Number(lineAvailability[index]?.reservedOtherQty ?? 0),
      open_qty: Number((
        Number(parseNullableNumber(line.requested_qty) ?? 0)
        - Number(parseNullableNumber(line.posted_qty) ?? 0)
      ).toFixed(6)),
    })),
    postings: postingRows.map((posting) => ({
      ...posting,
      posted_by_label: userMap.get(toTrimmedString(posting.posted_by)) ?? null,
    })),
  };
}

export async function listLocationTransferRequestsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id"));
    const status = toUpperTrimmedString(url.searchParams.get("status"));
    const search = toTrimmedString(url.searchParams.get("search"));
    if (!companyId) {
      return ltrErrorResponse(req, ctx, "LTR_COMPANY_REQUIRED", 400, "company_id is required.");
    }
    await assertScopedCompanyAccess(ctx, companyId, REQUEST_RESOURCE, "VIEW");

    let query = serviceRoleClient
      .schema("erp_inventory")
      .from("location_transfer_request")
      .select("*")
      .eq("company_id", companyId)
      .order("created_at", { ascending: false });
    if (REQUEST_STATUSES.has(status)) query = query.eq("status", status);
    if (search) query = query.ilike("ltr_number", `%${search}%`);
    const { data, error } = await query;
    if (error) throw new Error("LTR_LIST_FAILED");
    return okResponse({ items: (data ?? []) as JsonRecord[] }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_LIST_FAILED";
    const code = message === "LTR_SCOPE_VIOLATION" ? "LTR_SCOPE_VIOLATION" : "LTR_LIST_FAILED";
    const status = code === "LTR_SCOPE_VIOLATION" ? 403 : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}

export async function getLocationTransferRequestHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const requestId = getRequestIdFromPath(req);
    const requestRow = await fetchRequestRow(requestId);
    await assertScopedCompanyAccess(ctx, toTrimmedString(requestRow.company_id), REQUEST_RESOURCE, "VIEW");
    return okResponse(await hydrateRequestPayload(requestId), ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_REQUEST_LOOKUP_FAILED";
    const code = message === "LTR_SCOPE_VIOLATION" ? "LTR_SCOPE_VIOLATION" : message;
    const status = code === "LTR_SCOPE_VIOLATION" ? 403 : code === "LTR_REQUEST_NOT_FOUND" ? 404 : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}

export async function createLocationTransferRequestHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const body = await parseBody(req);
    const companyId = toTrimmedString(body.company_id);
    if (!companyId) {
      return ltrErrorResponse(req, ctx, "LTR_COMPANY_REQUIRED", 400, "company_id is required.");
    }
    await assertScopedCompanyAccess(ctx, companyId, REQUEST_RESOURCE, "WRITE");
    const lines = await normalizeLinesForSave(companyId, body.lines);
    const ltrNumber = await generateProcurementDocNumber("LTR");
    const now = nowIsoString();

    const { data: requestRow, error: requestError } = await serviceRoleClient
      .schema("erp_inventory")
      .from("location_transfer_request")
      .insert({
        ltr_number: ltrNumber,
        company_id: companyId,
        request_date: toTrimmedString(body.request_date) || todayIsoDate(),
        required_by_date: toTrimmedString(body.required_by_date) || null,
        remarks: toTrimmedString(body.remarks) || null,
        created_by: ctx.auth_user_id,
        last_updated_by: ctx.auth_user_id,
        last_updated_at: now,
      })
      .select("id")
      .single();
    if (requestError || !requestRow?.id) throw new Error("LTR_CREATE_FAILED");

    const insertLines = lines.map((line, index) => ({
      request_id: requestRow.id,
      line_no: index + 1,
      source_storage_location_id: line.source_storage_location_id,
      target_storage_location_id: line.target_storage_location_id,
      material_id: line.material_id,
      requested_qty: line.requested_qty,
      posted_qty: 0,
      uom_code: line.uom_code ?? "KG",
      stock_type_code: line.stock_type_code,
      batch_number: line.batch_number ?? null,
      source_lot_ref: line.source_lot_ref ?? null,
      remarks: line.remarks ?? null,
      created_by: ctx.auth_user_id,
      last_updated_by: ctx.auth_user_id,
      last_updated_at: now,
    }));
    const { data: lineRows, error: lineError } = await serviceRoleClient
      .schema("erp_inventory")
      .from("location_transfer_request_line")
      .insert(insertLines)
      .select("*");
    if (lineError) throw new Error("LTR_LINE_CREATE_FAILED");

    for (const line of (lineRows ?? []) as LtrLineRow[]) {
      await syncReservationForLine(
        toTrimmedString(requestRow.id),
        toTrimmedString(line.id),
        line,
        companyId,
        0,
        ctx.auth_user_id,
      );
    }

    return okResponse(await hydrateRequestPayload(toTrimmedString(requestRow.id)), ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_CREATE_FAILED";
    const code =
      message === "LTR_SCOPE_VIOLATION"
        ? "LTR_SCOPE_VIOLATION"
        : message === "LTR_REQUEST_QTY_EXCEEDS_AVAILABLE"
          ? "LTR_REQUEST_QTY_EXCEEDS_AVAILABLE"
          : "LTR_CREATE_FAILED";
    const status = code === "LTR_SCOPE_VIOLATION" ? 403 : code === "LTR_REQUEST_QTY_EXCEEDS_AVAILABLE" ? 409 : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}

export async function updateLocationTransferRequestHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const requestId = getRequestIdFromPath(req);
    const body = await parseBody(req);
    const requestRow = await fetchRequestRow(requestId);
    const companyId = toTrimmedString(requestRow.company_id);
    await assertScopedCompanyAccess(ctx, companyId, REQUEST_RESOURCE, "EDIT");
    if (toUpperTrimmedString(requestRow.status) === "POSTED" || toUpperTrimmedString(requestRow.status) === "CANCELLED") {
      return ltrErrorResponse(req, ctx, "LTR_REQUEST_LOCKED", 409, "This request can no longer be edited.");
    }
    const existingLines = await fetchRequestLines(requestId);
    const lockedLineIds = new Set(
      existingLines
        .filter((line) => Number(parseNullableNumber(line.posted_qty) ?? 0) > EPSILON)
        .map((line) => toTrimmedString(line.id)),
    );
    // Lines already posted (in whole or in part) are excluded here, not rejected
    // wholesale -- §121.6 only locks that specific line's commercial identity,
    // the rest of the request (other open lines, new lines, header) stays editable.
    const incomingLines = (Array.isArray(body.lines) ? body.lines : [])
      .filter((entry) => {
        const id = toTrimmedString((entry as JsonRecord)?.id);
        return !id || !lockedLineIds.has(id);
      });
    let lines: TransferLineInput[] = [];
    if (incomingLines.length > 0) {
      lines = await normalizeLinesForSave(companyId, incomingLines, requestId);
    } else if (lockedLineIds.size === 0) {
      throw new Error("LTR_LINE_REQUIRED");
    }
    const now = nowIsoString();

    const { error: headerError } = await serviceRoleClient
      .schema("erp_inventory")
      .from("location_transfer_request")
      .update({
        request_date: toTrimmedString(body.request_date) || toTrimmedString(requestRow.request_date) || todayIsoDate(),
        required_by_date: toTrimmedString(body.required_by_date) || null,
        remarks: toTrimmedString(body.remarks) || null,
        last_updated_by: ctx.auth_user_id,
        last_updated_at: now,
      })
      .eq("id", requestId);
    if (headerError) throw new Error("LTR_UPDATE_FAILED");

    const existingLineIds = new Set(existingLines.map((line) => toTrimmedString(line.id)).filter(Boolean));
    const nextLineIds = new Set(lines.map((line) => toTrimmedString(line.id)).filter(Boolean));
    // Locked (already-posted) lines are never in `lines` -- they were deliberately
    // excluded above, not dropped by the caller. Never delete them.
    const deleteIds = [...existingLineIds].filter((id) => !nextLineIds.has(id) && !lockedLineIds.has(id));
    if (deleteIds.length > 0) {
      const { error: deleteReservationError } = await serviceRoleClient
        .schema("erp_production")
        .from("reservation_document")
        .delete()
        .in("source_line_id", deleteIds);
      if (deleteReservationError) throw new Error("LTR_RESERVATION_DELETE_FAILED");
      const { error: deleteLineError } = await serviceRoleClient
        .schema("erp_inventory")
        .from("location_transfer_request_line")
        .delete()
        .in("id", deleteIds);
      if (deleteLineError) throw new Error("LTR_LINE_DELETE_FAILED");
    }

    for (const [index, line] of lines.entries()) {
      const lineNo = index + 1;
      const linePayload = {
        request_id: requestId,
        line_no: lineNo,
        source_storage_location_id: line.source_storage_location_id,
        target_storage_location_id: line.target_storage_location_id,
        material_id: line.material_id,
        requested_qty: line.requested_qty,
        uom_code: line.uom_code ?? "KG",
        stock_type_code: line.stock_type_code,
        batch_number: line.batch_number ?? null,
        source_lot_ref: line.source_lot_ref ?? null,
        remarks: line.remarks ?? null,
        posted_qty: 0,
        status: "OPEN",
        last_updated_by: ctx.auth_user_id,
        last_updated_at: now,
      };
      if (line.id) {
        const { error: updateLineError } = await serviceRoleClient
          .schema("erp_inventory")
          .from("location_transfer_request_line")
          .update(linePayload)
          .eq("id", line.id)
          .eq("request_id", requestId);
        if (updateLineError) throw new Error("LTR_LINE_UPDATE_FAILED");
        await syncReservationForLine(requestId, line.id, linePayload, companyId, 0, ctx.auth_user_id);
      } else {
        const { data: createdLine, error: insertLineError } = await serviceRoleClient
          .schema("erp_inventory")
          .from("location_transfer_request_line")
          .insert({
            ...linePayload,
            created_by: ctx.auth_user_id,
          })
          .select("*")
          .single();
        if (insertLineError || !createdLine?.id) throw new Error("LTR_LINE_CREATE_FAILED");
        await syncReservationForLine(requestId, toTrimmedString(createdLine.id), createdLine as LtrLineRow, companyId, 0, ctx.auth_user_id);
      }
    }

    return okResponse(await hydrateRequestPayload(requestId), ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_UPDATE_FAILED";
    const code =
      message === "LTR_SCOPE_VIOLATION"
        ? "LTR_SCOPE_VIOLATION"
        : message === "LTR_REQUEST_QTY_EXCEEDS_AVAILABLE"
          ? "LTR_REQUEST_QTY_EXCEEDS_AVAILABLE"
          : message === "LTR_REQUEST_LOCKED"
            ? "LTR_REQUEST_LOCKED"
            : "LTR_UPDATE_FAILED";
    const status = code === "LTR_SCOPE_VIOLATION" ? 403 : code === "LTR_REQUEST_QTY_EXCEEDS_AVAILABLE" || code === "LTR_REQUEST_LOCKED" ? 409 : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}

export async function cancelLocationTransferRequestHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const requestId = getRequestIdFromPath(req);
    const requestRow = await fetchRequestRow(requestId);
    const companyId = toTrimmedString(requestRow.company_id);
    await assertScopedCompanyAccess(ctx, companyId, REQUEST_RESOURCE, "EDIT");
    const lines = await fetchRequestLines(requestId);
    if (lines.some((line) => Number(parseNullableNumber(line.posted_qty) ?? 0) > EPSILON)) {
      return ltrErrorResponse(req, ctx, "LTR_CANCEL_FORBIDDEN", 409, "Use IN11 reversal after posting has started.");
    }
    const now = nowIsoString();
    const { error: lineError } = await serviceRoleClient
      .schema("erp_inventory")
      .from("location_transfer_request_line")
      .update({
        status: "CANCELLED",
        last_updated_by: ctx.auth_user_id,
        last_updated_at: now,
      })
      .eq("request_id", requestId);
    if (lineError) throw new Error("LTR_CANCEL_FAILED");
    const { error: headerError } = await serviceRoleClient
      .schema("erp_inventory")
      .from("location_transfer_request")
      .update({
        status: "CANCELLED",
        cancelled_by: ctx.auth_user_id,
        cancelled_at: now,
        cancellation_reason: toTrimmedString((await parseBody(req)).reason) || null,
        last_updated_by: ctx.auth_user_id,
        last_updated_at: now,
      })
      .eq("id", requestId);
    if (headerError) throw new Error("LTR_CANCEL_FAILED");
    await cancelReservationsForRequest(requestId, ctx.auth_user_id);
    return okResponse(await hydrateRequestPayload(requestId), ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_CANCEL_FAILED";
    const code = message === "LTR_SCOPE_VIOLATION" ? "LTR_SCOPE_VIOLATION" : message === "LTR_CANCEL_FORBIDDEN" ? "LTR_CANCEL_FORBIDDEN" : "LTR_CANCEL_FAILED";
    const status = code === "LTR_SCOPE_VIOLATION" ? 403 : code === "LTR_CANCEL_FORBIDDEN" ? 409 : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}

export async function getLocationTransferWorkbenchHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const url = new URL(req.url);
    const requestId = toTrimmedString(url.searchParams.get("request_id"));
    const requestNumber = toTrimmedString(url.searchParams.get("request_number"));
    const companyId = toTrimmedString(url.searchParams.get("company_id"));
    if (!requestId && !(requestNumber && companyId)) {
      return ltrErrorResponse(req, ctx, "LTR_REQUEST_REQUIRED", 400, "request_id or company_id + request_number is required.");
    }
    const requestRow = requestId
      ? await fetchRequestRow(requestId)
      : await fetchRequestRowByNumber(companyId, requestNumber);
    await assertScopedCompanyAccess(ctx, toTrimmedString(requestRow.company_id), POST_RESOURCE, "WRITE");
    const payload = await hydrateRequestPayload(toTrimmedString(requestRow.id));
    return okResponse(payload, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_WORKBENCH_FAILED";
    const code = message === "LTR_SCOPE_VIOLATION" ? "LTR_SCOPE_VIOLATION" : message;
    const status = code === "LTR_SCOPE_VIOLATION" ? 403 : code === "LTR_REQUEST_NOT_FOUND" ? 404 : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}

export async function previewLocationTransferAvailabilityHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const body = await parseBody(req);
    const companyId = toTrimmedString(body.company_id);
    const requestId = toTrimmedString(body.request_id) || null;
    if (!companyId) {
      return ltrErrorResponse(req, ctx, "LTR_COMPANY_REQUIRED", 400, "company_id is required.");
    }
    await assertScopedCompanyAccess(ctx, companyId, REQUEST_RESOURCE, requestId ? "EDIT" : "WRITE");
    const rows = await buildAvailabilityPreview(companyId, body.lines, requestId);
    return okResponse({
      rows,
      has_invalid_rows: rows.some((row) => !row.is_valid),
    }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_AVAILABILITY_PREVIEW_FAILED";
    const code = message === "LTR_SCOPE_VIOLATION" ? "LTR_SCOPE_VIOLATION" : "LTR_AVAILABILITY_PREVIEW_FAILED";
    const status = code === "LTR_SCOPE_VIOLATION" ? 403 : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}

export async function postLocationTransferHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const body = await parseBody(req);
    const requestId = toTrimmedString(body.request_id);
    const postingLines = (Array.isArray(body.lines) ? body.lines : []).map((entry) => ({
      request_line_id: toTrimmedString((entry as JsonRecord).request_line_id),
      quantity: Number(parsePositiveNumber((entry as JsonRecord).quantity) ?? 0),
      remarks: toTrimmedString((entry as JsonRecord).remarks) || null,
    })).filter((entry) => entry.request_line_id && entry.quantity > 0) as PostingInput[];
    if (!requestId || postingLines.length === 0) {
      return ltrErrorResponse(req, ctx, "LTR_POST_INVALID", 400, "request_id and at least one posting line are required.");
    }
    const requestRow = await fetchRequestRow(requestId);
    const companyId = toTrimmedString(requestRow.company_id);
    await assertScopedCompanyAccess(ctx, companyId, POST_RESOURCE, "WRITE");
    if (toUpperTrimmedString(requestRow.status) === "CANCELLED") {
      return ltrErrorResponse(req, ctx, "LTR_POST_INVALID", 409, "Cancelled requests cannot be posted.");
    }
    const lineRows = await fetchRequestLines(requestId);
    const lineMap = new Map(lineRows.map((line) => [toTrimmedString(line.id), line]));
    // business owner, 2026-09-26: this materialType feeds getLineAvailability's
    // batch-filter fix below -- see that function's own comment.
    const materialInfoForPost = await getMaterialInfo(lineRows.map((line) => toTrimmedString(line.material_id)));
    const mtsFgIds = await listMtsFgMaterialIds(lineRows.map((line) => toTrimmedString(line.material_id)));
    const requestNumber = toTrimmedString(requestRow.ltr_number);
    const matDoc = await generateMaterialDocNumber(companyId);
    const postingDate = todayIsoDate();
    const movementTypeCode = "P311";
    const movements: JsonRecord[] = [];
    const completionLines: JsonRecord[] = [];
    // §138.6 TRANSFER writer -- a P311 landing at an MTS machine-tracked
    // location always lands the Unassigned bucket (§138.3), never a specific
    // machine. Non-MTS targets skip this entirely, same table stays untouched.
    const mtsLocationIds = await getMtsMachineStorageLocationIds(companyId);
    const machineStockLogRows: JsonRecord[] = [];
    // A P311 leaving an MTS machine-tracked location must also leave its
    // Unassigned bucket, else the bucket keeps phantom stock that IN11's
    // Distribute to Machine can later hand to a machine (found live 2026-10-29,
    // prod CMP003 GABROSA M700 @ S001). Capped at what is actually Unassigned --
    // stock already distributed to a machine is left untouched, as before.
    const unassignedLeft = new Map<string, number>(
      (await fetchUnassignedBuckets(companyId, [...mtsLocationIds])).map((row) => [
        `${row.storage_location_id}::${row.material_id}::${row.batch_number ?? ""}`,
        row.qty,
      ]),
    );

    const machineAllottedTotals = await fetchMachineAllottedTotals(companyId, [...mtsLocationIds]);

    // DEPENDENT: each line draws down the shared unassignedLeft balance, so order matters
    for (const entry of postingLines) {
      const line = lineMap.get(entry.request_line_id);
      if (!line) throw new Error("LTR_LINE_NOT_FOUND");
      if (!LINE_STATUSES.has(toUpperTrimmedString(line.status)) || toUpperTrimmedString(line.status) === "CANCELLED") {
        throw new Error("LTR_LINE_CLOSED");
      }
      const requestedQty = Number(parseNullableNumber(line.requested_qty) ?? 0);
      const postedQty = Number(parseNullableNumber(line.posted_qty) ?? 0);
      const openQty = requestedQty - postedQty;
      if (entry.quantity > openQty + EPSILON) {
        throw new Error("LTR_POST_QTY_EXCEEDS_OPEN");
      }
      const availability = await getLineAvailability({
        companyId,
        storageLocationId: toTrimmedString(line.source_storage_location_id),
        materialId: toTrimmedString(line.material_id),
        stockTypeCode: toUpperTrimmedString(line.stock_type_code),
        batchNumber: toTrimmedString(line.batch_number) || null,
        sourceLotRef: toTrimmedString(line.source_lot_ref) || null,
        excludeRequestId: requestId,
        excludeLineId: entry.request_line_id,
        materialType: mtsFgIds.has(toTrimmedString(line.material_id))
          ? "MTS_FG"
          : toUpperTrimmedString(materialInfoForPost.get(toTrimmedString(line.material_id))?.material_type),
      });
      if (entry.quantity > availability.availableQty + EPSILON) {
        throw new Error("LTR_REQUEST_QTY_EXCEEDS_AVAILABLE");
      }
      // Found live 2026-11-18 (CMP003 S002): a P311 out of stock that was already
      // allotted to a machine never reduced that machine's bucket, so Process PO
      // Page 4 later saw phantom stock. Stock sitting in a machine bucket must be
      // released to Unassigned first (IN11 Release), then it can be transferred.
      const sourceLocationForBucket = toTrimmedString(line.source_storage_location_id);
      if (mtsLocationIds.has(sourceLocationForBucket)) {
        const allotted = machineAllottedTotals.get(`${sourceLocationForBucket}::${toTrimmedString(line.material_id)}`) ?? 0;
        if (entry.quantity > availability.availableQty - allotted + EPSILON) {
          throw new Error("LTR_POST_MACHINE_ALLOTTED");
        }
      }

      const outLineRef = `${entry.request_line_id}::OUT`;
      const inLineRef = `${entry.request_line_id}::IN`;
      const commonMovement = {
        document_number: requestNumber,
        document_date: postingDate,
        posting_date: postingDate,
        movement_type_code: movementTypeCode,
        company_id: companyId,
        material_id: toTrimmedString(line.material_id),
        quantity: entry.quantity,
        base_uom_code: toTrimmedString(line.uom_code) || "KG",
        unit_value: availability.valuationRate,
        stock_type_code: toUpperTrimmedString(line.stock_type_code),
        batch_number: toTrimmedString(line.batch_number) || null,
        material_doc_number: matDoc.docNumber,
        material_doc_year: matDoc.docYear,
        reference_document_number: requestNumber,
      };
      movements.push({
        ...commonMovement,
        line_ref: outLineRef,
        storage_location_id: toTrimmedString(line.source_storage_location_id),
        direction: "OUT",
        reversal_of_id: null,
      });
      movements.push({
        ...commonMovement,
        line_ref: inLineRef,
        storage_location_id: toTrimmedString(line.target_storage_location_id),
        direction: "IN",
        reversal_of_id: null,
      });
      completionLines.push({
        request_line_id: entry.request_line_id,
        posted_qty: entry.quantity,
        uom_code: toTrimmedString(line.uom_code) || "KG",
        batch_number: toTrimmedString(line.batch_number) || null,
        source_lot_ref: toTrimmedString(line.source_lot_ref) || null,
        remarks: entry.remarks ?? null,
        movement_type_code: movementTypeCode,
        material_doc_number: matDoc.docNumber,
        material_doc_year: matDoc.docYear,
        out_line_ref: outLineRef,
        in_line_ref: inLineRef,
      });

      const sourceStorageLocationId = toTrimmedString(line.source_storage_location_id);
      if (mtsLocationIds.has(sourceStorageLocationId)) {
        const bucketKey = `${sourceStorageLocationId}::${toTrimmedString(line.material_id)}::${toTrimmedString(line.batch_number)}`;
        const left = Math.max(0, unassignedLeft.get(bucketKey) ?? 0);
        const deduct = Number(Math.min(entry.quantity, left).toFixed(6));
        if (deduct > EPSILON) {
          unassignedLeft.set(bucketKey, left - deduct);
          machineStockLogRows.push({
            company_id: companyId,
            storage_location_id: sourceStorageLocationId,
            material_id: toTrimmedString(line.material_id),
            machine_id: null,
            batch_number: toTrimmedString(line.batch_number) || null,
            qty: deduct,
            direction: "OUT",
            source_type: "TRANSFER",
            reference_document_type: "LTR",
            reference_document_id: requestId,
            created_by: ctx.auth_user_id,
          });
        }
      }

      const targetStorageLocationId = toTrimmedString(line.target_storage_location_id);
      if (mtsLocationIds.has(targetStorageLocationId)) {
        machineStockLogRows.push({
          company_id: companyId,
          storage_location_id: targetStorageLocationId,
          material_id: toTrimmedString(line.material_id),
          machine_id: null,
          batch_number: toTrimmedString(line.batch_number) || null,
          qty: entry.quantity,
          direction: "IN",
          source_type: "TRANSFER",
          reference_document_type: "LTR",
          reference_document_id: requestId,
          created_by: ctx.auth_user_id,
        });
      }
    }

    await postTransferDocument({
      requestId,
      action: "POST",
      postedBy: ctx.auth_user_id,
      movements,
      context: {
        request_id: requestId,
        posted_by: ctx.auth_user_id,
        posting_lines: completionLines,
      },
    });

    // Only logged once the real stock_ledger posting above has actually
    // succeeded -- an Unassigned-bucket arrival should never be recorded for
    // a transfer that didn't happen. machine_stock_log is a side-table
    // (§138.6), not part of post_document's own transaction, so this is a
    // best-effort follow-up write, not atomic with the posting itself.
    if (machineStockLogRows.length > 0) {
      const { error: machineLogError } = await serviceRoleClient
        .schema("erp_production")
        .from("machine_stock_log")
        .insert(machineStockLogRows);
      if (machineLogError) {
        console.error("[location_transfer.postLocationTransfer] machine_stock_log insert failed:", JSON.stringify(machineLogError));
        throw new Error("LTR_POST_MACHINE_LOG_FAILED");
      }
    }

    return okResponse(await hydrateRequestPayload(requestId), ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_POST_FAILED";
    const code =
      message === "LTR_SCOPE_VIOLATION"
        ? "LTR_SCOPE_VIOLATION"
        : message === "LTR_REQUEST_QTY_EXCEEDS_AVAILABLE" || message === "LTR_POST_QTY_EXCEEDS_OPEN" || message === "LTR_POST_MACHINE_ALLOTTED"
          ? message
          : message === "LTR_POST_DOCUMENT_FAILED" || message === "LTR_POST_MACHINE_LOG_FAILED"
            ? message
          : "LTR_POST_FAILED";
    const status =
      code === "LTR_SCOPE_VIOLATION"
        ? 403
        : code === "LTR_REQUEST_QTY_EXCEEDS_AVAILABLE" || code === "LTR_POST_QTY_EXCEEDS_OPEN" || code === "LTR_POST_MACHINE_ALLOTTED"
          ? 409
          : code === "LTR_POST_DOCUMENT_FAILED" || code === "LTR_POST_MACHINE_LOG_FAILED"
            ? 500
            : 400;
    return ltrErrorResponse(
      req, ctx, code, status,
      code === "LTR_POST_MACHINE_ALLOTTED"
        ? "This stock is allotted to a machine. Release it to Unassigned first, then transfer it."
        : message,
    );
  }
}

// ---------------------------------------------------------------------------
// §138.13/§138.13.1 -- IN11 "Distribute to Machine" (MANUAL_ALLOT attribution
// move, no stock_ledger posting -- material never physically leaves the
// storage location, only its machine_stock_log bucket tag changes).
// ---------------------------------------------------------------------------

type DistributionSplitInput = { machine_id: string; qty: number };
type DistributionInput = {
  storage_location_id: string;
  material_id: string;
  batch_number: string | null;
  splits: DistributionSplitInput[];
};
type UnassignedBucketRow = {
  storage_location_id: string;
  material_id: string;
  batch_number: string | null;
  qty: number;
};

const DISTRIBUTE_ERROR_CODES = new Set([
  "LTR_DISTRIBUTE_INVALID",
  "LTR_DISTRIBUTE_DUPLICATE_MACHINE",
  "LTR_DISTRIBUTE_MACHINE_LOCATION_MISMATCH",
  "LTR_DISTRIBUTE_QTY_EXCEEDS_UNASSIGNED",
  "LTR_DISTRIBUTE_LOCATION_NOT_MTS",
]);

// §138.13.2 -- release is the inverse attribution move of MANUAL_ALLOT. It
// returns stock from a real machine bucket to the same location's Unassigned
// bucket. It is deliberately a separate action from distribution: a user can
// only reallocate quantity after the release has passed the reservation guard.
const MACHINE_RELEASE_ERROR_CODES = new Set([
  "LTR_MACHINE_RELEASE_INVALID",
  "LTR_MACHINE_RELEASE_LOCATION_NOT_MTS",
  "LTR_MACHINE_RELEASE_MACHINE_LOCATION_MISMATCH",
  "LTR_MACHINE_RELEASE_QTY_EXCEEDS_FREE",
  "LTR_MACHINE_RELEASE_MACHINE_NOT_FOUND",
]);

type MachineReleaseInput = {
  company_id: string;
  storage_location_id: string;
  material_id: string;
  machine_id: string;
  batch_number: string | null;
  quantity: number;
};

function normalizeMachineRelease(raw: JsonRecord): MachineReleaseInput {
  return {
    company_id: toTrimmedString(raw.company_id),
    storage_location_id: toTrimmedString(raw.storage_location_id),
    material_id: toTrimmedString(raw.material_id),
    machine_id: toTrimmedString(raw.machine_id),
    batch_number: toTrimmedString(raw.batch_number) || null,
    quantity: Number(parsePositiveNumber(raw.quantity) ?? 0),
  };
}

async function getStorageLocationInfo(ids: string[]): Promise<Map<string, JsonRecord>> {
  const uniqueIds = [...new Set(ids.map((entry) => toTrimmedString(entry)).filter(Boolean))];
  const map = new Map<string, JsonRecord>();
  if (uniqueIds.length === 0) return map;
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .from("storage_location_master")
    .select("id, code, name")
    .in("id", uniqueIds);
  if (error) throw new Error("LTR_DISTRIBUTE_LOCATION_LOOKUP_FAILED");
  for (const row of (data ?? []) as JsonRecord[]) {
    map.set(toTrimmedString(row.id), {
      code: toTrimmedString(row.code),
      name: toTrimmedString(row.name),
      label: `${toTrimmedString(row.code)} - ${toTrimmedString(row.name)}`.trim(),
    });
  }
  return map;
}

// Aggregates every Unassigned-bucket (machine_id IS NULL) machine_stock_log row
// into one running balance per (storage_location, material, batch) -- this is
// the same derivation for both the list view and the write-time re-validation,
// so the two can never silently disagree.
async function fetchUnassignedBuckets(companyId: string, storageLocationIds: string[]): Promise<UnassignedBucketRow[]> {
  if (storageLocationIds.length === 0) return [];
  let data: JsonRecord[];
  try {
    data = await fetchAllRows<JsonRecord>((from, to) => serviceRoleClient
      .schema("erp_production")
      .from("machine_stock_log")
      .select("storage_location_id, material_id, batch_number, qty, direction")
      .eq("company_id", companyId)
      .is("machine_id", null)
      .in("storage_location_id", storageLocationIds)
      .range(from, to));
  } catch {
    throw new Error("LTR_DISTRIBUTE_UNASSIGNED_LOOKUP_FAILED");
  }
  const totals = new Map<string, UnassignedBucketRow>();
  for (const row of data) {
    const storageLocationId = toTrimmedString(row.storage_location_id);
    const materialId = toTrimmedString(row.material_id);
    const batchNumber = toTrimmedString(row.batch_number) || null;
    const key = `${storageLocationId}::${materialId}::${batchNumber ?? ""}`;
    const sign = toUpperTrimmedString(row.direction) === "OUT" ? -1 : 1;
    const qty = Number(parseNullableNumber(row.qty) ?? 0) * sign;
    const existing = totals.get(key);
    if (existing) {
      existing.qty = Number((existing.qty + qty).toFixed(6));
    } else {
      totals.set(key, { storage_location_id: storageLocationId, material_id: materialId, batch_number: batchNumber, qty: Number(qty.toFixed(6)) });
    }
  }
  return [...totals.values()].filter((row) => row.qty > EPSILON);
}

// Stock currently allotted to a specific machine (machine_id NOT NULL), summed
// per (storage_location, material). Positive balances only.
async function fetchMachineAllottedTotals(companyId: string, storageLocationIds: string[]): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  if (storageLocationIds.length === 0) return totals;
  let data: JsonRecord[];
  try {
    data = await fetchAllRows<JsonRecord>((from, to) => serviceRoleClient
      .schema("erp_production")
      .from("machine_stock_log")
      .select("storage_location_id, material_id, machine_id, qty, direction")
      .eq("company_id", companyId)
      .not("machine_id", "is", null)
      .in("storage_location_id", storageLocationIds)
      .range(from, to));
  } catch {
    throw new Error("LTR_POST_MACHINE_LOG_FAILED");
  }
  const perMachine = new Map<string, number>();
  for (const row of data) {
    const key = `${toTrimmedString(row.storage_location_id)}::${toTrimmedString(row.material_id)}::${toTrimmedString(row.machine_id)}`;
    const sign = toUpperTrimmedString(row.direction) === "OUT" ? -1 : 1;
    perMachine.set(key, (perMachine.get(key) ?? 0) + Number(parseNullableNumber(row.qty) ?? 0) * sign);
  }
  for (const [key, qty] of perMachine) {
    if (qty <= EPSILON) continue;
    const [loc, mat] = key.split("::");
    totals.set(`${loc}::${mat}`, Number(((totals.get(`${loc}::${mat}`) ?? 0) + qty).toFixed(6)));
  }
  return totals;
}

function normalizeDistributions(rawDistributions: unknown): DistributionInput[] {
  const list = Array.isArray(rawDistributions) ? rawDistributions : [];
  return list.map((entry) => {
    const distribution = (entry ?? {}) as JsonRecord;
    const rawSplits = Array.isArray(distribution.splits) ? distribution.splits : [];
    return {
      storage_location_id: toTrimmedString(distribution.storage_location_id),
      material_id: toTrimmedString(distribution.material_id),
      batch_number: toTrimmedString(distribution.batch_number) || null,
      splits: rawSplits.map((splitEntry) => ({
        machine_id: toTrimmedString((splitEntry as JsonRecord)?.machine_id),
        qty: Number(parsePositiveNumber((splitEntry as JsonRecord)?.qty) ?? 0),
      })),
    };
  });
}

// §138.13.1 -- item grid feeding the "Distribute to Machine" drawer: every
// Unassigned-bucket balance across this company's MTS machine-tracked
// locations. An empty result is exactly the condition that keeps the IN11
// button disabled -- whether because the company has no MTS location at all,
// or because every location's Unassigned bucket is already fully distributed.
export async function listUnassignedMachineStockHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id"));
    if (!companyId) {
      return ltrErrorResponse(req, ctx, "LTR_COMPANY_REQUIRED", 400, "company_id is required.");
    }
    await assertScopedCompanyAccess(ctx, companyId, POST_RESOURCE, "VIEW");

    const mtsLocationIds = await getMtsMachineStorageLocationIds(companyId);
    const buckets = await fetchUnassignedBuckets(companyId, [...mtsLocationIds]);

    const [materialInfo, locationInfo] = await Promise.all([
      getMaterialInfo(buckets.map((row) => row.material_id)),
      getStorageLocationInfo(buckets.map((row) => row.storage_location_id)),
    ]);

    const rows = buckets
      .map((row) => {
        const material = materialInfo.get(row.material_id);
        const location = locationInfo.get(row.storage_location_id);
        return {
          storage_location_id: row.storage_location_id,
          storage_location_label: (location?.label as string) ?? "—",
          material_id: row.material_id,
          material_label: material
            ? `${toTrimmedString(material.pace_code)} - ${toTrimmedString(material.material_name)}`.trim()
            : "—",
          batch_number: row.batch_number,
          unassigned_qty: row.qty,
        };
      })
      .sort((a, b) => a.material_label.localeCompare(b.material_label));

    return okResponse({ data: rows }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_DISTRIBUTE_LIST_FAILED";
    const code = message === "LTR_SCOPE_VIOLATION" ? "LTR_SCOPE_VIOLATION" : "LTR_DISTRIBUTE_LIST_FAILED";
    const status = code === "LTR_SCOPE_VIOLATION" ? 403 : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}

// §138.13.1 -- the "Assign" action itself. Pure attribution: no stock_ledger
// posting, no movement_type (§138.6's MANUAL_ALLOT) -- a paired OUT (Unassigned)
// + IN (target machine) row per split, sharing one reference_document_id,
// written in a single bulk INSERT so the whole request's splits land atomically
// (all distributions in one request either all land or none do).
export async function postMachineDistributionHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const body = await parseBody(req);
    const companyId = toTrimmedString(body.company_id);
    if (!companyId) {
      return ltrErrorResponse(req, ctx, "LTR_COMPANY_REQUIRED", 400, "company_id is required.");
    }
    await assertScopedCompanyAccess(ctx, companyId, POST_RESOURCE, "WRITE");

    const distributions = normalizeDistributions(body.distributions).filter(
      (entry) => entry.storage_location_id && entry.material_id && entry.splits.length > 0,
    );
    if (distributions.length === 0) {
      return ltrErrorResponse(req, ctx, "LTR_DISTRIBUTE_INVALID", 400, "At least one item with at least one machine split is required.");
    }

    const mtsLocationIds = await getMtsMachineStorageLocationIds(companyId);
    const storageLocationIds = [...new Set(distributions.map((entry) => entry.storage_location_id))];
    for (const locationId of storageLocationIds) {
      if (!mtsLocationIds.has(locationId)) {
        throw new Error("LTR_DISTRIBUTE_LOCATION_NOT_MTS");
      }
    }

    const currentBuckets = await fetchUnassignedBuckets(companyId, storageLocationIds);
    const bucketByKey = new Map(
      currentBuckets.map((row) => [`${row.storage_location_id}::${row.material_id}::${row.batch_number ?? ""}`, row.qty]),
    );

    const machineIds = [...new Set(distributions.flatMap((entry) => entry.splits.map((split) => split.machine_id)).filter(Boolean))];
    const { data: machineRows } = machineIds.length
      ? await serviceRoleClient.schema("erp_master").from("machine_master").select("id, storage_location_id").in("id", machineIds)
      : { data: [] as JsonRecord[] };
    const machineLocationById = new Map(
      ((machineRows ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), toTrimmedString(row.storage_location_id)]),
    );

    const distributionMaterialInfo = await getMaterialInfo(distributions.map((entry) => entry.material_id));
    // Validate every distribution + split before writing anything -- all-or-nothing.
    const insertRows: JsonRecord[] = [];
    for (const distribution of distributions) {
      if (!distribution.splits.every((split) => split.machine_id && split.qty > 0)) {
        throw new Error("LTR_DISTRIBUTE_INVALID");
      }
      const seenMachineIds = new Set<string>();
      for (const split of distribution.splits) {
        if (seenMachineIds.has(split.machine_id)) throw new Error("LTR_DISTRIBUTE_DUPLICATE_MACHINE");
        seenMachineIds.add(split.machine_id);
        if (machineLocationById.get(split.machine_id) !== distribution.storage_location_id) {
          throw new Error("LTR_DISTRIBUTE_MACHINE_LOCATION_MISMATCH");
        }
      }
      const key = `${distribution.storage_location_id}::${distribution.material_id}::${distribution.batch_number ?? ""}`;
      const available = bucketByKey.get(key) ?? 0;
      const requestedTotal = distribution.splits.reduce((sum, split) => sum + split.qty, 0);
      if (requestedTotal > available + EPSILON) throw new Error("LTR_DISTRIBUTE_QTY_EXCEEDS_UNASSIGNED");
      // The bucket is only a side-table; real stock lives in the ledger. Never
      // hand a machine more than the location physically holds (a stale bucket
      // once let a machine take 100.2 kg the ledger no longer had).
      // INDEPENDENT-ish but tiny (one call per distributed item); kept sequential for clarity.
      const ledgerBalance = await getLiveStockBalance({
        companyId,
        storageLocationId: distribution.storage_location_id,
        materialId: distribution.material_id,
        stockTypeCode: "UNRESTRICTED",
        batchNumber: distribution.batch_number,
        materialType: toUpperTrimmedString(distributionMaterialInfo.get(distribution.material_id)?.material_type),
      });
      if (requestedTotal > ledgerBalance.quantity + EPSILON) throw new Error("LTR_DISTRIBUTE_QTY_EXCEEDS_UNASSIGNED");

      for (const split of distribution.splits) {
        const commonFields = {
          company_id: companyId,
          storage_location_id: distribution.storage_location_id,
          material_id: distribution.material_id,
          batch_number: distribution.batch_number,
          qty: Number(split.qty.toFixed(6)),
          source_type: "MANUAL_ALLOT",
          reference_document_type: "MANUAL_ALLOT",
          reference_document_id: crypto.randomUUID(),
          created_by: ctx.auth_user_id,
        };
        insertRows.push({ ...commonFields, machine_id: null, direction: "OUT" });
        insertRows.push({ ...commonFields, machine_id: split.machine_id, direction: "IN" });
      }
    }

    const { error: insertError } = await serviceRoleClient
      .schema("erp_production")
      .from("machine_stock_log")
      .insert(insertRows);
    if (insertError) {
      console.error("[location_transfer.postMachineDistribution] insert failed:", JSON.stringify(insertError));
      throw new Error("LTR_DISTRIBUTE_FAILED");
    }

    return okResponse({ ok: true, rows_inserted: insertRows.length }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_DISTRIBUTE_FAILED";
    const code =
      message === "LTR_SCOPE_VIOLATION"
        ? "LTR_SCOPE_VIOLATION"
        : DISTRIBUTE_ERROR_CODES.has(message)
          ? message
          : "LTR_DISTRIBUTE_FAILED";
    const status =
      code === "LTR_SCOPE_VIOLATION"
        ? 403
        : code === "LTR_DISTRIBUTE_QTY_EXCEEDS_UNASSIGNED"
          ? 409
          : code === "LTR_DISTRIBUTE_FAILED"
            ? 500
            : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}

// The reservation rule intentionally mirrors MTS Page 4's bucket policy:
// PROCESS_PO reservations belong only to that Process PO's selected machine;
// every other open reservation remains location-wide.  Thus a release can
// never move quantity out of a bucket that is already committed to a Process
// PO on that same machine.
async function getMachineReleaseAvailability(params: Omit<MachineReleaseInput, "quantity">): Promise<{
  machine_qty: number;
  open_reservation_qty: number;
  releasable_qty: number;
}> {
  const mtsLocationIds = await getMtsMachineStorageLocationIds(params.company_id);
  if (!mtsLocationIds.has(params.storage_location_id)) {
    throw new Error("LTR_MACHINE_RELEASE_LOCATION_NOT_MTS");
  }

  const { data: machine, error: machineError } = await serviceRoleClient
    .schema("erp_master")
    .from("machine_master")
    .select("id, company_id, storage_location_id")
    .eq("id", params.machine_id)
    .maybeSingle();
  if (machineError || !machine) throw new Error("LTR_MACHINE_RELEASE_MACHINE_NOT_FOUND");
  if (
    toTrimmedString((machine as JsonRecord).company_id) !== params.company_id
    || toTrimmedString((machine as JsonRecord).storage_location_id) !== params.storage_location_id
  ) {
    throw new Error("LTR_MACHINE_RELEASE_MACHINE_LOCATION_MISMATCH");
  }

  let bucketRows: JsonRecord[];
  try {
    bucketRows = await fetchAllRows<JsonRecord>((from, to) => {
      let query = serviceRoleClient
        .schema("erp_production")
        .from("machine_stock_log")
        .select("qty, direction")
        .eq("company_id", params.company_id)
        .eq("storage_location_id", params.storage_location_id)
        .eq("material_id", params.material_id)
        .eq("machine_id", params.machine_id)
        .range(from, to);
      query = params.batch_number ? query.eq("batch_number", params.batch_number) : query.is("batch_number", null);
      return query;
    });
  } catch {
    throw new Error("LTR_MACHINE_RELEASE_LOOKUP_FAILED");
  }
  const machineQty = Number(bucketRows.reduce((sum, row) => (
    sum + (toUpperTrimmedString(row.direction) === "OUT" ? -1 : 1) * Number(parseNullableNumber(row.qty) ?? 0)
  ), 0).toFixed(6));

  const { data: reservationRows, error: reservationError } = await serviceRoleClient
    .schema("erp_production")
    .from("reservation_document")
    .select("balance_qty, source_type, source_id")
    .eq("company_id", params.company_id)
    .eq("storage_location_id", params.storage_location_id)
    .eq("material_id", params.material_id)
    .in("status", ["OPEN", "PARTIAL"]);
  if (reservationError) throw new Error("LTR_MACHINE_RELEASE_RESERVATION_LOOKUP_FAILED");
  const reservations = (reservationRows ?? []) as JsonRecord[];
  const processOrderIds = [...new Set(reservations
    .filter((row) => toUpperTrimmedString(row.source_type) === "PROCESS_PO")
    .map((row) => toTrimmedString(row.source_id))
    .filter(Boolean))];
  const machineByProcessOrderId = new Map<string, string | null>();
  if (processOrderIds.length > 0) {
    const { data: processOrders, error: processOrderError } = await serviceRoleClient
      .schema("erp_production")
      .from("process_order")
      .select("id, machine_id")
      .in("id", processOrderIds);
    if (processOrderError) throw new Error("LTR_MACHINE_RELEASE_RESERVATION_LOOKUP_FAILED");
    for (const processOrder of (processOrders ?? []) as JsonRecord[]) {
      machineByProcessOrderId.set(toTrimmedString(processOrder.id), toTrimmedString(processOrder.machine_id) || null);
    }
  }
  const openReservationQty = Number(reservations.reduce((sum, row) => {
    if (toUpperTrimmedString(row.source_type) === "PROCESS_PO") {
      const reservationMachineId = machineByProcessOrderId.get(toTrimmedString(row.source_id));
      if (reservationMachineId === undefined || reservationMachineId !== params.machine_id) return sum;
    }
    return sum + Number(parseNullableNumber(row.balance_qty) ?? 0);
  }, 0).toFixed(6));
  return {
    machine_qty: machineQty,
    open_reservation_qty: openReservationQty,
    releasable_qty: Number(Math.max(0, machineQty - openReservationQty).toFixed(6)),
  };
}

export async function getMachineReleaseAvailabilityHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const url = new URL(req.url);
    const params = normalizeMachineRelease({
      company_id: url.searchParams.get("company_id"),
      storage_location_id: url.searchParams.get("storage_location_id"),
      material_id: url.searchParams.get("material_id"),
      machine_id: url.searchParams.get("machine_id"),
      batch_number: url.searchParams.get("batch_number"),
      quantity: 1,
    });
    if (!params.company_id || !params.storage_location_id || !params.material_id || !params.machine_id) {
      throw new Error("LTR_MACHINE_RELEASE_INVALID");
    }
    await assertScopedCompanyAccess(ctx, params.company_id, POST_RESOURCE, "VIEW");
    const availability = await getMachineReleaseAvailability(params);
    return okResponse({ data: availability }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_MACHINE_RELEASE_LOOKUP_FAILED";
    const code = message === "LTR_SCOPE_VIOLATION"
      ? message
      : MACHINE_RELEASE_ERROR_CODES.has(message)
        ? message
        : "LTR_MACHINE_RELEASE_LOOKUP_FAILED";
    return ltrErrorResponse(req, ctx, code, code === "LTR_SCOPE_VIOLATION" ? 403 : 400, message);
  }
}

export async function postMachineReleaseHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const release = normalizeMachineRelease(await parseBody(req));
    if (!release.company_id || !release.storage_location_id || !release.material_id || !release.machine_id || release.quantity <= 0) {
      throw new Error("LTR_MACHINE_RELEASE_INVALID");
    }
    await assertScopedCompanyAccess(ctx, release.company_id, POST_RESOURCE, "WRITE");

    // The RPC repeats the availability calculation immediately before the
    // paired write. The UI's GET result is informative only and is never
    // trusted as an authority to release stock.
    const { data, error } = await serviceRoleClient
      .schema("erp_production")
      .rpc("release_machine_stock_allocation", {
        p_company_id: release.company_id,
        p_storage_location_id: release.storage_location_id,
        p_material_id: release.material_id,
        p_machine_id: release.machine_id,
        p_batch_number: release.batch_number,
        p_quantity: Number(release.quantity.toFixed(6)),
        p_created_by: ctx.auth_user_id,
      });
    if (error) {
      const message = toTrimmedString(error.message);
      if (MACHINE_RELEASE_ERROR_CODES.has(message)) throw new Error(message);
      console.error("[location_transfer.postMachineRelease] rpc failed:", JSON.stringify(error));
      throw new Error("LTR_MACHINE_RELEASE_FAILED");
    }
    return okResponse({ ok: true, ...(data as JsonRecord) }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_MACHINE_RELEASE_FAILED";
    const code = message === "LTR_SCOPE_VIOLATION"
      ? message
      : MACHINE_RELEASE_ERROR_CODES.has(message)
        ? message
        : "LTR_MACHINE_RELEASE_FAILED";
    const status = code === "LTR_SCOPE_VIOLATION" ? 403 : code === "LTR_MACHINE_RELEASE_QTY_EXCEEDS_FREE" ? 409 : code === "LTR_MACHINE_RELEASE_FAILED" ? 500 : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}

export async function reverseLocationTransferPostingHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const postingId = getPostingIdFromPath(req);
    const { data: posting, error: postingError } = await serviceRoleClient
      .schema("erp_inventory")
      .from("location_transfer_posting")
      .select("*")
      .eq("id", postingId)
      .single();
    if (postingError || !posting) throw new Error("LTR_POSTING_NOT_FOUND");
    const requestRow = await fetchRequestRow(toTrimmedString((posting as JsonRecord).request_id));
    const companyId = toTrimmedString(requestRow.company_id);
    await assertScopedCompanyAccess(ctx, companyId, REVERSE_RESOURCE, "WRITE");
    if (toTrimmedString((posting as JsonRecord).reversal_of_posting_id)) {
      return ltrErrorResponse(req, ctx, "LTR_REVERSE_INVALID", 409, "A reversal cannot be reversed again.");
    }
    const { data: reversalExists } = await serviceRoleClient
      .schema("erp_inventory")
      .from("location_transfer_posting")
      .select("id")
      .eq("reversal_of_posting_id", postingId)
      .maybeSingle();
    if (reversalExists?.id) {
      return ltrErrorResponse(req, ctx, "LTR_REVERSE_INVALID", 409, "This posting has already been reversed.");
    }

    const line = (await fetchRequestLines(toTrimmedString((posting as JsonRecord).request_id)))
      .find((row) => toTrimmedString(row.id) === toTrimmedString((posting as JsonRecord).request_line_id));
    if (!line) throw new Error("LTR_LINE_NOT_FOUND");

    const matDoc = await generateMaterialDocNumber(companyId);
    const quantity = Number(parseNullableNumber((posting as JsonRecord).posted_qty) ?? 0);
    const stockTypeCode = toUpperTrimmedString(line.stock_type_code);
    const uomCode = toTrimmedString((posting as JsonRecord).uom_code) || toTrimmedString(line.uom_code) || "KG";
    const sourceStorageLocationId = toTrimmedString(line.source_storage_location_id);
    const targetStorageLocationId = toTrimmedString(line.target_storage_location_id);
    const materialId = toTrimmedString(line.material_id);
    const batchNumber = toTrimmedString((posting as JsonRecord).batch_number) || toTrimmedString(line.batch_number) || null;
    const reversalMaterialInfo = await getMaterialInfo([materialId]);
    const targetBalance = await getLiveStockBalance({
      companyId,
      storageLocationId: targetStorageLocationId,
      materialId,
      stockTypeCode,
      batchNumber,
      sourceLotRef: toTrimmedString((posting as JsonRecord).source_lot_ref) || toTrimmedString(line.source_lot_ref) || null,
      materialType: (await listMtsFgMaterialIds([materialId])).has(materialId)
        ? "MTS_FG"
        : toUpperTrimmedString(reversalMaterialInfo.get(materialId)?.material_type),
    });
    if (quantity > targetBalance.quantity + EPSILON) {
      return ltrErrorResponse(req, ctx, "LTR_REVERSE_INVALID", 409, "Target location no longer has enough quantity to reverse.");
    }

    // §138.6 TRANSFER writer, reversal side -- if the target was MTS-tracked,
    // the original posting logged an Unassigned-bucket IN (below). Reversing
    // it must log a matching OUT, but only if that much is STILL sitting
    // Unassigned -- some of it may already have been distributed to a
    // machine (§138.13.1's MANUAL_ALLOT) since the original transfer, in
    // which case reversal is blocked here rather than silently leaving the
    // Unassigned bucket negative.
    const mtsLocationIdsForReversal = await getMtsMachineStorageLocationIds(companyId);
    const targetIsMtsTracked = mtsLocationIdsForReversal.has(targetStorageLocationId);
    if (targetIsMtsTracked) {
      const unassignedBuckets = await fetchUnassignedBuckets(companyId, [targetStorageLocationId]);
      const unassignedQty = unassignedBuckets.find(
        (bucket) => bucket.material_id === materialId && (bucket.batch_number ?? null) === batchNumber,
      )?.qty ?? 0;
      if (quantity > unassignedQty + EPSILON) {
        return ltrErrorResponse(
          req,
          ctx,
          "LTR_REVERSE_MACHINE_LOG_INSUFFICIENT",
          409,
          "Part of this transfer has already been distributed to a machine (IN11's Distribute to Machine) -- pull it back to Unassigned first.",
        );
      }
    }

    const reverseBody = await parseBody(req);
    const requestNumber = toTrimmedString(requestRow.ltr_number);
    const postingDate = todayIsoDate();
    const requestLineId = toTrimmedString((posting as JsonRecord).request_line_id);
    const outLineRef = `${requestLineId}::REV::OUT::${postingId}`;
    const inLineRef = `${requestLineId}::REV::IN::${postingId}`;

    await postTransferDocument({
      requestId: toTrimmedString((posting as JsonRecord).request_id),
      action: "REVERSE",
      postedBy: ctx.auth_user_id,
      movements: [
        {
          line_ref: outLineRef,
          document_number: requestNumber,
          document_date: postingDate,
          posting_date: postingDate,
          movement_type_code: "P312",
          company_id: companyId,
          storage_location_id: targetStorageLocationId,
          material_id: materialId,
          quantity,
          base_uom_code: uomCode,
          unit_value: targetBalance.valuationRate,
          stock_type_code: stockTypeCode,
          direction: "OUT",
          reversal_of_id: null,
          batch_number: batchNumber,
          material_doc_number: matDoc.docNumber,
          material_doc_year: matDoc.docYear,
          reference_document_number: requestNumber,
        },
        {
          line_ref: inLineRef,
          document_number: requestNumber,
          document_date: postingDate,
          posting_date: postingDate,
          movement_type_code: "P312",
          company_id: companyId,
          storage_location_id: sourceStorageLocationId,
          material_id: materialId,
          quantity,
          base_uom_code: uomCode,
          unit_value: targetBalance.valuationRate,
          stock_type_code: stockTypeCode,
          direction: "IN",
          reversal_of_id: null,
          batch_number: batchNumber,
          material_doc_number: matDoc.docNumber,
          material_doc_year: matDoc.docYear,
          reference_document_number: requestNumber,
        },
      ],
      context: {
        request_id: toTrimmedString((posting as JsonRecord).request_id),
        posted_by: ctx.auth_user_id,
        posting_lines: [
          {
            request_line_id: requestLineId,
            posted_qty: quantity,
            uom_code: uomCode,
            batch_number: batchNumber,
            source_lot_ref: toTrimmedString((posting as JsonRecord).source_lot_ref) || null,
            remarks: toTrimmedString(reverseBody.remarks) || null,
            movement_type_code: "P312",
            material_doc_number: matDoc.docNumber,
            material_doc_year: matDoc.docYear,
            reversal_of_posting_id: postingId,
            out_line_ref: outLineRef,
            in_line_ref: inLineRef,
          },
        ],
      },
    });

    // Source side of the original posting: if it deducted the source's
    // Unassigned bucket, give back that much (never more than what was deducted
    // and not yet restored by an earlier partial reversal of the same request).
    if (mtsLocationIdsForReversal.has(sourceStorageLocationId)) {
      let sourceRows: JsonRecord[];
      try {
        sourceRows = await fetchAllRows<JsonRecord>((from, to) => serviceRoleClient
          .schema("erp_production")
          .from("machine_stock_log")
          .select("qty, direction, batch_number")
          .eq("company_id", companyId)
          .eq("storage_location_id", sourceStorageLocationId)
          .eq("material_id", materialId)
          .is("machine_id", null)
          .eq("source_type", "TRANSFER")
          .eq("reference_document_id", toTrimmedString((posting as JsonRecord).request_id))
          .range(from, to));
      } catch {
        throw new Error("LTR_REVERSE_MACHINE_LOG_FAILED");
      }
      const deductedNet = sourceRows
        .filter((row) => (toTrimmedString(row.batch_number) || null) === batchNumber)
        .reduce((sum, row) => sum + Number(parseNullableNumber(row.qty) ?? 0) * (toUpperTrimmedString(row.direction) === "OUT" ? 1 : -1), 0);
      const restore = Number(Math.min(quantity, deductedNet).toFixed(6));
      if (restore > EPSILON) {
        const { error: restoreError } = await serviceRoleClient
          .schema("erp_production")
          .from("machine_stock_log")
          .insert({
            company_id: companyId,
            storage_location_id: sourceStorageLocationId,
            material_id: materialId,
            machine_id: null,
            batch_number: batchNumber,
            qty: restore,
            direction: "IN",
            source_type: "TRANSFER",
            reference_document_type: "LTR",
            reference_document_id: toTrimmedString((posting as JsonRecord).request_id),
            created_by: ctx.auth_user_id,
          });
        if (restoreError) {
          console.error("[location_transfer.reverseLocationTransferPosting] source machine_stock_log restore failed:", JSON.stringify(restoreError));
          throw new Error("LTR_REVERSE_MACHINE_LOG_FAILED");
        }
      }
    }

    if (targetIsMtsTracked) {
      const { error: machineLogError } = await serviceRoleClient
        .schema("erp_production")
        .from("machine_stock_log")
        .insert({
          company_id: companyId,
          storage_location_id: targetStorageLocationId,
          material_id: materialId,
          machine_id: null,
          batch_number: batchNumber,
          qty: quantity,
          direction: "OUT",
          source_type: "TRANSFER",
          reference_document_type: "LTR",
          reference_document_id: toTrimmedString((posting as JsonRecord).request_id),
          created_by: ctx.auth_user_id,
        });
      if (machineLogError) {
        console.error("[location_transfer.reverseLocationTransferPosting] machine_stock_log insert failed:", JSON.stringify(machineLogError));
        throw new Error("LTR_REVERSE_MACHINE_LOG_FAILED");
      }
    }

    return okResponse(await hydrateRequestPayload(toTrimmedString((posting as JsonRecord).request_id)), ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LTR_REVERSE_FAILED";
    const code =
      message === "LTR_SCOPE_VIOLATION"
        ? "LTR_SCOPE_VIOLATION"
        : message === "LTR_REVERSE_INVALID"
          ? "LTR_REVERSE_INVALID"
          : message === "LTR_POST_DOCUMENT_FAILED" || message === "LTR_REVERSE_MACHINE_LOG_FAILED"
            ? message
            : "LTR_REVERSE_FAILED";
    const status =
      code === "LTR_SCOPE_VIOLATION"
        ? 403
        : code === "LTR_REVERSE_INVALID"
          ? 409
          : code === "LTR_POST_DOCUMENT_FAILED" || code === "LTR_REVERSE_MACHINE_LOG_FAILED"
            ? 500
            : 400;
    return ltrErrorResponse(req, ctx, code, status, message);
  }
}
