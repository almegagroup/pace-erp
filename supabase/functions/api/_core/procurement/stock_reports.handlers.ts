/*
 * File-ID: 24.1
 * File-Path: supabase/functions/api/_core/procurement/stock_reports.handlers.ts
 * Gate: 24
 * Phase: 24
 * Domain: PROCUREMENT
 * Purpose: Core stock reports - stock ledger, current stock snapshot, and stock valuation.
 * Authority: Backend
 */

import type { ContextResolution } from "../../_pipeline/context.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { formatDateTimeInKolkata } from "../../_shared/dateUtils.ts";
import { assertCompanyScope } from "../../_shared/companyScope.ts";
import { resolveUserDisplayNames } from "../../_shared/resolveUserDisplayNames.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { fetchAllRows } from "../../_shared/fetchAllRows.ts";
import { getMtsMachineStorageLocationIds } from "../../_shared/mtsMachineLocations.ts";
import { errorResponse, okResponse } from "../response.ts";
import {
  getCurrentProcurementPlanningStatusByLocation,
  type ProcurementPlanningStockCoverage,
} from "./planning.handlers.ts";

type JsonRecord = Record<string, unknown>;
type StockReportHandlerContext = {
  context: Extract<ContextResolution, { status: "RESOLVED" }>;
  request_id: string;
  auth_user_id: string;
  roleCode: string;
};

type ValuationRow = {
  material_id: string;
  company_id: string;
  base_uom_code: string;
  total_qty: number;
  total_value: number;
  weighted_avg_rate: number;
};

type CurrentStockMaterialRow = {
  id: string;
  pace_code: string;
  external_code: string;
  material_name: string;
  document_name: string;
  material_type: string;
  base_uom_code: string;
  pack_code: string;
};

type CurrentStockDraftRow = {
  company_id: string;
  material_id: string;
  storage_location_id: string;
  batch_number: string | null;
  packing_po_number: string | null;
  unrestricted_qty: number;
  qi_qty: number;
  blocked_qty: number;
  intransit_qty: number;
  base_uom_code: string;
  material_type: string;
  path_kind: "A" | "B" | "C";
  fill_qty_per_pack: number | null;
  num_packs: number | null;
};

type StockLedgerRow = {
  id: string;
  ledger_seq: number;
  stock_document_id: string;
  posting_date: string;
  company_id: string;
  storage_location_id: string;
  material_id: string;
  batch_number: string | null;
  movement_type_code: string;
  direction: string;
  quantity: number;
  posted_quantity: number;
  base_uom_code: string;
  value: number;
  posted_value: number;
  valuation_rate: number;
  created_at: string | null;
  created_by: string;
};

function toTrimmedString(value: unknown): string {
  return String(value ?? "").trim();
}

function parsePositiveInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function parseNonNegativeInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function normalizeNumber(value: unknown, decimals = 6): number {
  const parsed = Number(value ?? 0);
  const safeValue = Number.isFinite(parsed) ? parsed : 0;
  return Number(safeValue.toFixed(decimals));
}

function reportErrorResponse(
  req: Request,
  ctx: StockReportHandlerContext,
  code: string,
  status: number,
  message: string,
): Response {
  return errorResponse(code, message, ctx.request_id, "NONE", status, {}, req);
}

function assertProcurementReadRole(_ctx: StockReportHandlerContext): void {
  // Protected by upstream pipeline/ACL layer.
}

function normalizeStockTypeFilter(value: string): string {
  return value.toUpperCase() === "QA" ? "QUALITY_INSPECTION" : value;
}

function parseBooleanFlag(value: unknown): boolean {
  const normalized = toTrimmedString(value).toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

function parseIsoDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function validateRequiredDateRange(dateFrom: string, dateTo: string): "OK" | "MISSING" | "INVALID" | "TOO_WIDE" {
  if (!dateFrom || !dateTo) {
    return "MISSING";
  }
  const from = parseIsoDate(dateFrom);
  const to = parseIsoDate(dateTo);
  if (!from || !to || to.getTime() < from.getTime()) {
    return "INVALID";
  }
  const diffDays = Math.floor((to.getTime() - from.getTime()) / 86400000);
  return diffDays > 365 ? "TOO_WIDE" : "OK";
}

function resolveMaterialLabel(material: JsonRecord | undefined): string {
  // "Material" is the material-master name/code. Document name is a separate
  // commercial description column and must never replace the material itself.
  return toTrimmedString(material?.material_name) || toTrimmedString(material?.external_code) || toTrimmedString(material?.pace_code);
}

type SalesInvoicePackingDetail = {
  batch_number: string | null;
  po_number: string | null;
  fill_qty_per_pack: number | null;
};

// A sales invoice line retains its DC line, which retains the Packing PO and
// batch. This lets the ledger report accurately display both for older P601
// entries posted before the movement itself started carrying batch_number.
async function buildSalesInvoicePackingMap(docs: JsonRecord[]): Promise<Map<string, SalesInvoicePackingDetail>> {
  const invoiceIds = [...new Set(docs
    .filter((doc) => toTrimmedString(doc.reference_document_type).toUpperCase() === "SALES_INVOICE")
    .map((doc) => toTrimmedString(doc.reference_document_id))
    .filter(Boolean))];
  if (invoiceIds.length === 0) return new Map();

  const invoiceLines = await fetchInChunks<JsonRecord>(invoiceIds, (chunk) => serviceRoleClient
    .schema("erp_procurement").from("sales_invoice_line")
    .select("invoice_id, line_number, dc_line_id").in("invoice_id", chunk));
  const dcLineIds = [...new Set(invoiceLines.map((line) => toTrimmedString(line.dc_line_id)).filter(Boolean))];
  if (dcLineIds.length === 0) return new Map();

  const dcLines = await fetchInChunks<JsonRecord>(dcLineIds, (chunk) => serviceRoleClient
    .schema("erp_procurement").from("delivery_challan_line")
    .select("id, batch_number, packing_order_id").in("id", chunk));
  const pkoIds = [...new Set(dcLines.map((line) => toTrimmedString(line.packing_order_id)).filter(Boolean))];
  const packingOrders = pkoIds.length > 0
    ? await fetchInChunks<JsonRecord>(pkoIds, (chunk) => serviceRoleClient
      .schema("erp_production").from("packing_order")
      .select("id, po_number, fill_qty_per_pack").in("id", chunk))
    : [];
  const dcLineById = new Map(dcLines.map((line) => [toTrimmedString(line.id), line]));
  const pkoById = new Map(packingOrders.map((row) => [toTrimmedString(row.id), row]));
  const details = new Map<string, SalesInvoicePackingDetail>();
  for (const line of invoiceLines) {
    const dcLine = dcLineById.get(toTrimmedString(line.dc_line_id));
    if (!dcLine) continue;
    const pko = pkoById.get(toTrimmedString(dcLine.packing_order_id));
    details.set(`${toTrimmedString(line.invoice_id)}:${toTrimmedString(line.line_number)}`, {
      batch_number: toTrimmedString(dcLine.batch_number) || null,
      po_number: toTrimmedString(pko?.po_number) || null,
      fill_qty_per_pack: pko ? Number(pko.fill_qty_per_pack ?? 0) || null : null,
    });
  }
  return details;
}

// Opening Stock (IN05) FG lines carry a real packing_order_id (the PR23
// genealogy record this opening balance represents), but the posting they
// produce is tagged reference_document_type='OS' (not 'PACK_PO'), and
// derive_source_lot_ref() (migration 20260719210000) only derives
// source_lot_ref for reference_document_type='PACK_PO' + P101 + IN --
// Opening Stock's P561/P565 postings never match that, so source_lot_ref
// stays NULL for them. Without this map, resolveLotRef() below falls all
// the way through to doc.document_number -- the MATERIAL document's own
// short year-scoped number (e.g. "00000019") -- which is what IN02/IN03
// were wrongly showing as "Packing PO Number" (found live 2026-08-11).
// Built once per report request from the already-fetched stock_document
// rows; keyed by (opening_stock_document_id, material_id, batch_number)
// since one Opening Stock document has many lines.
async function buildOpeningStockLotMap(docs: JsonRecord[]): Promise<Map<string, string>> {
  const openingDocIds = [...new Set(
    docs
      .filter((doc) => toTrimmedString(doc.reference_document_type) === "OS")
      .map((doc) => toTrimmedString(doc.reference_document_id))
      .filter(Boolean),
  )];
  if (openingDocIds.length === 0) return new Map();

  const { data: lines, error: linesError } = await serviceRoleClient
    .schema("erp_procurement")
    .from("opening_stock_line")
    .select("document_id, material_id, batch_number, packing_order_id")
    .in("document_id", openingDocIds)
    .not("packing_order_id", "is", null);
  if (linesError || !lines) return new Map();

  const packingOrderIds = [...new Set(
    (lines as JsonRecord[]).map((line) => toTrimmedString(line.packing_order_id)).filter(Boolean),
  )];
  if (packingOrderIds.length === 0) return new Map();

  const { data: packingOrders } = await serviceRoleClient
    .schema("erp_production")
    .from("packing_order")
    .select("id, po_number")
    .in("id", packingOrderIds);
  const poNumberById = new Map(
    ((packingOrders ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), toTrimmedString(row.po_number)]),
  );

  const lotMap = new Map<string, string>();
  for (const line of lines as JsonRecord[]) {
    const poNumber = poNumberById.get(toTrimmedString(line.packing_order_id));
    if (!poNumber) continue;
    const key = `${toTrimmedString(line.document_id)}::${toTrimmedString(line.material_id)}::${toTrimmedString(line.batch_number)}`;
    lotMap.set(key, poNumber);
  }
  return lotMap;
}

// Opening Stock FG rows retain their originating PO type on the opening-stock
// document, not on the immutable stock ledger rows. MTS stock is intentionally
// blended: it must not acquire a batch/packing-PO identity from the opening
// document number. Its user-facing quantity still uses the material's outer
// pack UOM after conversion from the ledger's KG quantity.
async function buildOpeningStockPoTypeMap(docs: JsonRecord[]): Promise<Map<string, string>> {
  const openingDocIds = [...new Set(
    docs
      .filter((doc) => toTrimmedString(doc.reference_document_type) === "OS")
      .map((doc) => toTrimmedString(doc.reference_document_id))
      .filter(Boolean),
  )];
  if (openingDocIds.length === 0) return new Map();

  const { data: openingDocs, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("opening_stock_document")
    .select("id, po_type")
    .in("id", openingDocIds);
  if (error || !openingDocs) return new Map();

  return new Map(
    (openingDocs as JsonRecord[]).map((row): [string, string] => [
      toTrimmedString(row.id),
      toTrimmedString(row.po_type).toUpperCase(),
    ]),
  );
}

// Which of these FG materials are MTS SKUs for this company: every SKU a PMTS
// Packing PO has produced, plus every SKU on an MTS Opening Stock document.
// Decided per MATERIAL, never per ledger row -- an MTS FG receipt is posted by
// the Process PO Verify under a Material Document number (e.g. 00000550), not a
// Packing PO number, so resolving a row's own lot ref to a Packing PO fails and
// the row used to leak out as a batch/Packing-PO line (found live 2026-10-07,
// CMP003 54250607320). An SKU is made by exactly one production type, so the
// material-level answer is the same for every one of its ledger rows.
export async function loadMtsFgMaterialIds(companyId: string, materialIds: string[]): Promise<Set<string>> {
  const result = new Set<string>();
  if (materialIds.length === 0) return result;
  const { data: mtsOpeningDocs, error: openingDocError } = await serviceRoleClient
    .schema("erp_procurement")
    .from("opening_stock_document")
    .select("id")
    .eq("company_id", companyId)
    .eq("po_type", "MTS");
  if (openingDocError) throw new Error("MTS_FG_MATERIAL_LOOKUP_FAILED");
  const openingDocIds = ((mtsOpeningDocs ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.id)).filter(Boolean);
  const [packingRows, openingLineRows] = await Promise.all([
    fetchInChunks<JsonRecord>(materialIds, (idChunk) =>
      serviceRoleClient
        .schema("erp_production")
        .from("packing_order")
        .select("material_id")
        .eq("company_id", companyId)
        .eq("po_type", "PMTS")
        .in("material_id", idChunk)),
    fetchInChunks<JsonRecord>(openingDocIds, (idChunk) =>
      serviceRoleClient
        .schema("erp_procurement")
        .from("opening_stock_line")
        .select("material_id")
        .in("document_id", idChunk)),
  ]);
  for (const row of [...packingRows, ...openingLineRows]) {
    const id = toTrimmedString(row.material_id);
    if (id) result.add(id);
  }
  return result;
}

// Sales Return P651 documents point directly at a sales_return_item. PR23 can
// backfill that item's packing_order_id after the immutable stock rows exist,
// so IN02/IN03 resolve the live relation instead of rewriting ledger history.
async function buildSalesReturnLotMap(docs: JsonRecord[]): Promise<Map<string, string>> {
  const itemIds = [...new Set(
    docs
      .filter((doc) => toTrimmedString(doc.reference_document_type) === "SALES_RETURN")
      .map((doc) => toTrimmedString(doc.reference_document_id))
      .filter(Boolean),
  )];
  if (itemIds.length === 0) return new Map();

  let items: JsonRecord[];
  try {
    items = await fetchInChunks<JsonRecord>(itemIds, (idChunk) => serviceRoleClient
      .schema("erp_procurement")
      .from("sales_return_item")
      .select("id, packing_order_id")
      .in("id", idChunk)
      .not("packing_order_id", "is", null));
  } catch {
    return new Map();
  }
  const packingOrderIds = [...new Set(items.map((row) => toTrimmedString(row.packing_order_id)).filter(Boolean))];
  if (packingOrderIds.length === 0) return new Map();

  let packingOrders: JsonRecord[];
  try {
    packingOrders = await fetchInChunks<JsonRecord>(packingOrderIds, (idChunk) => serviceRoleClient
      .schema("erp_production")
      .from("packing_order")
      .select("id, po_number")
      .in("id", idChunk));
  } catch {
    return new Map();
  }
  const poNumberById = new Map<string, string>(
    packingOrders.map((row): [string, string] => [toTrimmedString(row.id), toTrimmedString(row.po_number)]),
  );
  const map = new Map<string, string>();
  for (const item of items) {
    const poNumber = poNumberById.get(toTrimmedString(item.packing_order_id));
    if (poNumber) map.set(toTrimmedString(item.id), poNumber);
  }
  return map;
}

// Shared by both IN02 (stock ledger) and IN03 (current stock) — same
// fallback chain as fgStockBreakdownHandler's resolveLotRef(). Kept as one
// function per the task brief's explicit "don't duplicate" instruction.
//
// batchPoMap (added 2026-09-03) is the second line of defense, checked
// AFTER source_lot_ref/PACK_PO/OS all miss, BEFORE falling through to the
// current posting's own document_number. Found live: an IN13 Blocked ->
// Unrestricted approval (reference_document_type='STOCK_STATUS_CHANGE') has
// no source_lot_ref and isn't PACK_PO/OS, so it fell all the way through to
// its OWN stock_document.document_number (e.g. "00000182") -- creating a
// brand-new, unrelated "Packing PO Number" bucket for that same batch
// instead of staying grouped under the batch's real originating Packing PO.
// Same bug shape as the 2026-08-11 Opening-Stock fix above, except this one
// is open-ended: ANY reference_document_type this function doesn't
// specifically know about (STO, RTV, Location Transfer, future modules...)
// hits the exact same fallthrough. A batch's link to its originating
// Packing PO is permanent once established at Opening/PACK_PO receipt --
// no later status-change/transfer/QA action ever changes it -- so instead
// of special-casing every current and future reference type, this inherits
// whatever PO the SAME (material, batch) already resolved to elsewhere in
// the same result set. See buildBatchPoMap below for how it's populated;
// only covers reference types that resolve within the CURRENT result set,
// so an unusual stock-type-only filter that excludes every row carrying the
// batch's real receipt could still fall through -- a real but narrower gap
// than the one this closes.
// Strict half of the chain: only ever returns a genuinely-earned PO number
// (source_lot_ref / PACK_PO reference / Opening-Stock genealogy) or "" —
// NEVER the document_number fallback. buildBatchPoMap below relies on that
// distinction to tell "resolved" apart from "fell through".
function resolveLotRefStrict(
  doc: JsonRecord | undefined,
  materialId: string,
  batchNumber: string | null,
  openingLotMap: Map<string, string>,
  salesReturnLotMap: Map<string, string>,
): string {
  if (!doc) return "";
  const lot = toTrimmedString(doc.source_lot_ref);
  if (lot) return lot;
  if (toTrimmedString(doc.reference_document_type) === "PACK_PO") {
    const ref = toTrimmedString(doc.reference_document_number);
    if (ref) return ref;
  }
  if (toTrimmedString(doc.reference_document_type) === "OS") {
    const key = `${toTrimmedString(doc.reference_document_id)}::${materialId}::${toTrimmedString(batchNumber)}`;
    const openingPoNumber = openingLotMap.get(key);
    if (openingPoNumber) return openingPoNumber;
  }
  if (toTrimmedString(doc.reference_document_type) === "SALES_RETURN") {
    const poNumber = salesReturnLotMap.get(toTrimmedString(doc.reference_document_id));
    if (poNumber) return poNumber;
  }
  return "";
}

function resolveLotRef(
  doc: JsonRecord | undefined,
  materialId: string,
  batchNumber: string | null,
  openingLotMap: Map<string, string>,
  salesReturnLotMap: Map<string, string>,
  batchPoMap?: Map<string, string>,
): string {
  if (!doc) return "";
  const strict = resolveLotRefStrict(doc, materialId, batchNumber, openingLotMap, salesReturnLotMap);
  if (strict) return strict;
  const trimmedBatch = toTrimmedString(batchNumber);
  if (batchPoMap && trimmedBatch) {
    const inherited = batchPoMap.get(`${materialId}::${trimmedBatch}`);
    if (inherited) return inherited;
  }
  return toTrimmedString(doc.document_number);
}

// Builds the materialId::batchNumber -> Packing PO map resolveLotRef's last
// fallback uses. Runs ONLY the strict chain (source_lot_ref/PACK_PO/OS) over
// every row in the current result set -- never the document_number
// fallback itself, or a batch with zero genuinely-resolvable rows would let
// its own fallthrough document number seed the map and "inherit" a lie.
// Keeps the first PO found per batch (all rows for one real batch should
// always agree, so first-wins is just a cheap way to skip already-mapped
// keys).
function buildBatchPoMap(
  ledgerRows: JsonRecord[],
  docMap: Map<string, JsonRecord>,
  openingLotMap: Map<string, string>,
  salesReturnLotMap: Map<string, string>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of ledgerRows) {
    const materialId = toTrimmedString(row.material_id);
    const batchNumber = toTrimmedString(row.batch_number);
    if (!materialId || !batchNumber) continue;
    const key = `${materialId}::${batchNumber}`;
    if (map.has(key)) continue;
    const resolved = resolveLotRefStrict(docMap.get(toTrimmedString(row.stock_document_id)), materialId, batchNumber, openingLotMap, salesReturnLotMap);
    if (resolved) map.set(key, resolved);
  }
  return map;
}

// IN13 Stock Status Change lot picker. Batch / Packing PO wise balance of one
// SFG/FG material at one location, grouped exactly the way IN03 groups it (MTS
// FG = one blended line), so the two pages always show the same numbers.
export async function getStockLotBalances(params: {
  companyId: string;
  materialId: string;
  storageLocationId: string;
  materialType: string;
}): Promise<JsonRecord[]> {
  const ledgerRows = await fetchAllRows<JsonRecord>((from, to) =>
    serviceRoleClient
      .schema("erp_inventory")
      .from("stock_ledger")
      .select("material_id, stock_type_code, batch_number, quantity, direction, stock_document_id")
      .eq("company_id", params.companyId)
      .eq("material_id", params.materialId)
      .eq("storage_location_id", params.storageLocationId)
      .order("ledger_seq", { ascending: true })
      .range(from, to));
  const docIds = [...new Set(ledgerRows.map((row) => toTrimmedString(row.stock_document_id)).filter(Boolean))];
  const docRows = await fetchInChunks<JsonRecord>(docIds, (idChunk) =>
    serviceRoleClient
      .schema("erp_inventory")
      .from("stock_document")
      .select("id, document_number, item_number, source_lot_ref, reference_document_type, reference_document_number, reference_document_id")
      .in("id", idChunk));
  const docMap = new Map(docRows.map((row) => [toTrimmedString(row.id), row]));
  const [openingLotMap, openingPoTypeMap, salesReturnLotMap, salesInvoicePackingMap, mtsFgMaterialIds] = await Promise.all([
    buildOpeningStockLotMap(docRows),
    buildOpeningStockPoTypeMap(docRows),
    buildSalesReturnLotMap(docRows),
    buildSalesInvoicePackingMap(docRows),
    params.materialType === "FG" ? loadMtsFgMaterialIds(params.companyId, [params.materialId]) : Promise.resolve(new Set<string>()),
  ]);
  const batchPoMap = buildBatchPoMap(ledgerRows, docMap, openingLotMap, salesReturnLotMap);
  const resolved = ledgerRows.map((row) => {
    const doc = docMap.get(toTrimmedString(row.stock_document_id));
    const invoicePacking = toTrimmedString(doc?.reference_document_type).toUpperCase() === "SALES_INVOICE"
      ? salesInvoicePackingMap.get(`${toTrimmedString(doc?.reference_document_id)}:${toTrimmedString(doc?.item_number)}`)
      : null;
    const poNumber = params.materialType === "FG"
      ? invoicePacking?.po_number || resolveLotRef(doc, params.materialId, toTrimmedString(row.batch_number) || null, openingLotMap, salesReturnLotMap, batchPoMap)
      : "";
    return { row, doc, poNumber };
  });
  const poNumbers = [...new Set(resolved.map((entry) => entry.poNumber).filter(Boolean))];
  const poRows = await fetchInChunks<JsonRecord>(poNumbers, (chunk) =>
    serviceRoleClient
      .schema("erp_production")
      .from("packing_order")
      .select("po_number, source_po_type, fill_qty_per_pack")
      .in("po_number", chunk));
  const poMap = new Map(poRows.map((row) => [toTrimmedString(row.po_number), row]));

  const lots = new Map<string, JsonRecord>();
  for (const { row, doc, poNumber } of resolved) {
    const stockType = toTrimmedString(row.stock_type_code).toUpperCase();
    if (!["UNRESTRICTED", "QUALITY_INSPECTION", "BLOCKED"].includes(stockType)) continue;
    const packingOrder = poMap.get(poNumber);
    const isMts = params.materialType === "FG" && (
      mtsFgMaterialIds.has(params.materialId)
      || toTrimmedString(packingOrder?.source_po_type).toUpperCase() === "MTS"
      || (toTrimmedString(doc?.reference_document_type).toUpperCase() === "OS"
        && openingPoTypeMap.get(toTrimmedString(doc?.reference_document_id)) === "MTS")
    );
    const batchNumber = isMts ? "" : toTrimmedString(row.batch_number);
    const packingPoNumber = !isMts && packingOrder ? poNumber : "";
    const key = `${isMts}::${batchNumber}::${packingPoNumber}`;
    let lot = lots.get(key);
    if (!lot) {
      lot = {
        batch_number: batchNumber,
        packing_po_number: packingPoNumber,
        fill_qty_per_pack: isMts ? null : Number(packingOrder?.fill_qty_per_pack ?? 0) || null,
        is_mts: isMts,
        UNRESTRICTED: 0,
        QUALITY_INSPECTION: 0,
        BLOCKED: 0,
      };
      lots.set(key, lot);
    }
    const sign = toTrimmedString(row.direction).toUpperCase() === "OUT" ? -1 : 1;
    lot[stockType] = Number((Number(lot[stockType]) + sign * Number(row.quantity ?? 0)).toFixed(6));
  }
  return [...lots.values()]
    .filter((lot) => ["UNRESTRICTED", "QUALITY_INSPECTION", "BLOCKED"].some((key) => Math.abs(Number(lot[key])) > 0.000001))
    .sort((left, right) =>
      String(left.batch_number).localeCompare(String(right.batch_number))
      || String(left.packing_po_number).localeCompare(String(right.packing_po_number)));
}

// Is this FG material MTS stock for this company (blended, never batch-split)?
export async function isMtsFgMaterial(companyId: string, materialId: string): Promise<boolean> {
  return (await loadMtsFgMaterialIds(companyId, [materialId])).has(materialId);
}

function resolveAltUomConversion(material: JsonRecord | undefined, conversions: JsonRecord[]): JsonRecord | null {
  const baseUomCode = toTrimmedString(material?.base_uom_code);
  const purchaseUom = toTrimmedString(material?.purchase_uom_code);
  return conversions.find((conv) =>
    !conv.variable_conversion
    && toTrimmedString(conv.from_uom_code) === purchaseUom
    && toTrimmedString(conv.to_uom_code) === baseUomCode
  ) ?? conversions.find((conv) =>
    !conv.variable_conversion
    && toTrimmedString(conv.to_uom_code) === baseUomCode
  ) ?? null;
}

function formatDateTimeDisplay(value: string | null): string | null {
  return formatDateTimeInKolkata(value);
}

async function searchDistinctTextValues(params: {
  schema: string;
  table: string;
  column: string;
  q: string;
  companyScopeIds: string[] | null;
  req: Request;
  ctx: StockReportHandlerContext;
  failureCode: string;
  failureMessage: string;
}): Promise<Response> {
  const { schema, table, column, q, companyScopeIds, req, ctx, failureCode, failureMessage } = params;
  let query = serviceRoleClient
    .schema(schema)
    .from(table)
    .select(column)
    .not(column, "is", null)
    .order(column, { ascending: true })
    .limit(50);

  if (companyScopeIds) {
    query = query.in("company_id", companyScopeIds);
  }
  if (q) {
    query = (query as unknown as { ilike: (columnName: string, pattern: string) => typeof query })
      .ilike(column, `%${q}%`);
  }

  const { data, error } = await query;
  if (error) {
    return reportErrorResponse(req, ctx, failureCode, 500, failureMessage);
  }

  const values = [...new Set(((data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row[column])).filter(Boolean))]
    .slice(0, 50)
    .map((value) => ({ value, label: value }));
  return okResponse({ data: values, total: values.length }, ctx.request_id, req);
}

function parseMultiValueParams(
  url: URL,
  pluralKey: string,
  singularKey?: string,
  transform?: (value: string) => string,
): string[] {
  const collected = [
    ...url.searchParams.getAll(pluralKey),
    singularKey ? url.searchParams.get(singularKey) ?? "" : "",
  ];
  const normalize = transform ?? ((value) => value);
  return [...new Set(
    collected
      .flatMap((entry) => String(entry ?? "").split(","))
      .map((entry) => normalize(toTrimmedString(entry)))
      .filter(Boolean),
  )];
}

async function loadAllowedCompanyIds(ctx: StockReportHandlerContext): Promise<string[] | null> {
  if (ctx.context.isAdmin === true || ctx.roleCode === "SA" || ctx.roleCode === "GA") {
    return null;
  }
  const { data: userCompanies, error } = await serviceRoleClient
    .schema("erp_map")
    .from("user_companies")
    .select("company_id")
    .eq("auth_user_id", ctx.auth_user_id);
  if (error) {
    throw new Error("COMPANY_SCOPE_LOOKUP_FAILED");
  }
  return [...new Set(((userCompanies ?? []) as JsonRecord[]).map((row) => String(row.company_id ?? "")).filter(Boolean))];
}

async function resolveCompanyScopeList(
  ctx: StockReportHandlerContext,
  requestedCompanyIds: string[],
): Promise<string[] | null> {
  const normalizedRequested = [...new Set(requestedCompanyIds.map((value) => toTrimmedString(value)).filter(Boolean))];
  const allowedCompanyIds = await loadAllowedCompanyIds(ctx);
  if (normalizedRequested.length === 0) {
    return allowedCompanyIds;
  }
  if (!allowedCompanyIds) {
    return normalizedRequested;
  }
  const denied = normalizedRequested.find((companyId) => !allowedCompanyIds.includes(companyId));
  if (denied) {
    throw new Error("COMPANY_SCOPE_VIOLATION");
  }
  return normalizedRequested;
}

// Business decision (2026-08-04): IN02/IN03 show exactly one company's data
// per request, never a blended cross-company view — a caller must pass
// exactly one company_id, and it must be in their own erp_map.user_companies
// (or SA/GA, who may still pass any single real company). The frontend
// already enforces "pick one" via TransactionCompanySelector, but that's not
// a substitute for a server-side check — a direct API call could otherwise
// omit company_id (falls back to "all my companies", a blend) or pass
// several. Reuses resolveCompanyScopeList's membership check, then adds the
// "must be exactly one" rule on top.
async function resolveMandatorySingleCompanyId(
  ctx: StockReportHandlerContext,
  requestedCompanyIds: string[],
): Promise<string> {
  const normalizedRequested = [...new Set(requestedCompanyIds.map((value) => toTrimmedString(value)).filter(Boolean))];
  if (normalizedRequested.length !== 1) {
    throw new Error("COMPANY_ID_REQUIRED_SINGLE");
  }
  const scoped = await resolveCompanyScopeList(ctx, normalizedRequested);
  // scoped is either the normalized single-entry array (non-admin, passed
  // membership check) or, for SA/GA/admin, resolveCompanyScopeList returns
  // normalizedRequested unchanged too (allowedCompanyIds is null for them) —
  // either way it's the one company_id the caller asked for.
  return scoped?.[0] ?? normalizedRequested[0];
}

function companyErrorStatus(code: string): number | null {
  if (code === "COMPANY_SCOPE_VIOLATION") return 403;
  if (code === "COMPANY_ID_REQUIRED_SINGLE") return 400;
  return null;
}

function initializeCurrentStockDraftRow(params: {
  company_id: string;
  material_id: string;
  storage_location_id: string;
  batch_number: string | null;
  packing_po_number: string | null;
  base_uom_code: string;
  material_type: string;
  path_kind: "A" | "B" | "C";
  fill_qty_per_pack?: number | null;
  num_packs?: number | null;
}): CurrentStockDraftRow {
  return {
    company_id: params.company_id,
    material_id: params.material_id,
    storage_location_id: params.storage_location_id,
    batch_number: params.batch_number,
    packing_po_number: params.packing_po_number,
    unrestricted_qty: 0,
    qi_qty: 0,
    blocked_qty: 0,
    intransit_qty: 0,
    base_uom_code: params.base_uom_code,
    material_type: params.material_type,
    path_kind: params.path_kind,
    fill_qty_per_pack: params.fill_qty_per_pack ?? null,
    num_packs: params.num_packs ?? null,
  };
}

function appendStockTypeQuantity(row: CurrentStockDraftRow, stockTypeCode: string, quantity: number): void {
  const normalized = normalizeStockTypeFilter(stockTypeCode);
  if (normalized === "UNRESTRICTED") {
    row.unrestricted_qty = normalizeNumber(row.unrestricted_qty + quantity);
  } else if (normalized === "QUALITY_INSPECTION") {
    row.qi_qty = normalizeNumber(row.qi_qty + quantity);
  } else if (normalized === "BLOCKED") {
    row.blocked_qty = normalizeNumber(row.blocked_qty + quantity);
  } else if (normalized === "IN_TRANSIT") {
    row.intransit_qty = normalizeNumber(row.intransit_qty + quantity);
  }
}

function isZeroBalanceRow(row: CurrentStockDraftRow): boolean {
  return (
    Math.abs(Number(row.unrestricted_qty ?? 0)) < 0.000001 &&
    Math.abs(Number(row.qi_qty ?? 0)) < 0.000001 &&
    Math.abs(Number(row.blocked_qty ?? 0)) < 0.000001 &&
    Math.abs(Number(row.intransit_qty ?? 0)) < 0.000001
  );
}

type UomOption = { kind: "BASE" | "OUTER" | "INNER" | "PO"; uom_code: string; factor: number };

// Shared by IN03 (Current Stock) and IN14 (Stock History): every figure is returned in BASE units
// and the screen converts to the unit the user picks, so these options are all it needs.
//   FG       -> BASE, OUTER (pack's outer UOM), INNER (primary-container unit, e.g. PKT)
//   RM/PM/.. -> BASE, PO (purchase UOM; if none is set, the single fixed alternate UOM)
// Only fixed (non-variable) active conversions into the base UOM qualify.
// Default unit: FG in `outerDefaultMaterialIds` = outer; PM = PO UoM; everything else = base
// (`legacyMtrNosDefault` keeps IN03's older "MTR material shows NOS" default for non-PM types).
function buildMaterialUomOptions(params: {
  materialMap: Map<string, JsonRecord>;
  conversionRows: JsonRecord[];
  outerUomsByPackCode: Map<string, Set<string>>;
  outerDefaultMaterialIds: Set<string>;
  legacyMtrNosDefault?: boolean;
}): { optionsByMaterialId: Map<string, UomOption[]>; defaultUomByMaterialId: Map<string, string> } {
  const { materialMap, conversionRows, outerUomsByPackCode, outerDefaultMaterialIds } = params;
  const fixedByMaterialId = new Map<string, Array<{ uomCode: string; factor: number }>>();
  for (const conversion of conversionRows) {
    const materialId = toTrimmedString(conversion.material_id);
    const material = materialMap.get(materialId);
    const factor = Number(conversion.conversion_factor ?? 0);
    const fromUomCode = toTrimmedString(conversion.from_uom_code);
    if (!material || conversion.variable_conversion || !Number.isFinite(factor) || factor <= 0
      || !fromUomCode || fromUomCode === toTrimmedString(material.base_uom_code)
      || toTrimmedString(conversion.to_uom_code) !== toTrimmedString(material.base_uom_code)) continue;
    const list = fixedByMaterialId.get(materialId) ?? [];
    if (!list.some((entry) => entry.uomCode === fromUomCode)) list.push({ uomCode: fromUomCode, factor });
    fixedByMaterialId.set(materialId, list);
  }
  const optionsByMaterialId = new Map<string, UomOption[]>();
  const defaultUomByMaterialId = new Map<string, string>();
  for (const [materialId, material] of materialMap) {
    const baseUomCode = toTrimmedString(material.base_uom_code);
    const materialType = toTrimmedString(material.material_type);
    const conversions = fixedByMaterialId.get(materialId) ?? [];
    const options: UomOption[] = [{ kind: "BASE", uom_code: baseUomCode, factor: 1 }];
    let defaultUom = baseUomCode;
    if (materialType === "FG") {
      const outerUoms = outerUomsByPackCode.get(toTrimmedString(material.pack_code));
      const outer = conversions.find((entry) => outerUoms?.has(entry.uomCode));
      if (outer) {
        options.push({ kind: "OUTER", uom_code: outer.uomCode, factor: outer.factor });
        if (outerDefaultMaterialIds.has(materialId)) defaultUom = outer.uomCode;
        const inner = conversions
          .filter((entry) => entry.uomCode !== outer.uomCode && entry.factor < outer.factor)
          .sort((left, right) => left.factor - right.factor)[0];
        if (inner) options.push({ kind: "INNER", uom_code: inner.uomCode, factor: inner.factor });
      }
    } else {
      const purchaseUom = toTrimmedString(material.purchase_uom_code);
      const po = conversions.find((entry) => entry.uomCode === purchaseUom)
        ?? (conversions.length === 1 ? conversions[0] : undefined);
      if (po) {
        options.push({ kind: "PO", uom_code: po.uomCode, factor: po.factor });
        if (materialType === "PM") defaultUom = po.uomCode;
      }
      if (params.legacyMtrNosDefault && materialType !== "PM" && baseUomCode === "MTR") {
        const nos = conversions.find((entry) => entry.uomCode === "NOS");
        if (nos) defaultUom = "NOS";
      }
    }
    optionsByMaterialId.set(materialId, options);
    defaultUomByMaterialId.set(materialId, defaultUom);
  }
  return { optionsByMaterialId, defaultUomByMaterialId };
}

function convertFgQtyToPrimary(quantityKg: number, fillQtyPerPack: number | null): number {
  const fillQty = Number(fillQtyPerPack ?? 0);
  if (!Number.isFinite(fillQty) || fillQty <= 0) {
    return normalizeNumber(quantityKg);
  }
  return normalizeNumber(quantityKg / fillQty);
}

// §112 (Shape 3 — plain read) — these report handlers take company_id from a
// GET query string with zero validation before this fix: an empty company_id
// returned every company's stock, and an explicit foreign company_id returned
// that company's stock unchecked. Mirrors the allowedCompanyIds pattern
// already used in process_order/packing_order listXHandler: SA/GA/admin see
// everything; everyone else gets scoped to their own erp_map.user_companies,
// and an explicit out-of-scope company_id throws COMPANY_SCOPE_VIOLATION.
async function resolveCompanyScope(
  ctx: StockReportHandlerContext,
  requestedCompanyId: string,
): Promise<{ companyId: string; allowedCompanyIds: string[] | null }> {
  const companyId = toTrimmedString(requestedCompanyId);
  if (companyId) {
    await assertCompanyScope(ctx, companyId);
    return { companyId, allowedCompanyIds: null };
  }
  if (ctx.context.isAdmin === true || ctx.roleCode === "SA" || ctx.roleCode === "GA") {
    return { companyId, allowedCompanyIds: null };
  }
  const { data: userCompanies, error } = await serviceRoleClient
    .schema("erp_map")
    .from("user_companies")
    .select("company_id")
    .eq("auth_user_id", ctx.auth_user_id);
  if (error) {
    throw new Error("COMPANY_SCOPE_LOOKUP_FAILED");
  }
  const allowedCompanyIds = ((userCompanies ?? []) as JsonRecord[]).map((row) => String(row.company_id ?? ""));
  return { companyId, allowedCompanyIds };
}

export async function getStockLedgerReportHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);

    const url = new URL(req.url);
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));
    const dateRangeState = validateRequiredDateRange(dateFrom, dateTo);
    if (dateRangeState === "MISSING") {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_DATE_RANGE_REQUIRED", 400, "date_from and date_to are required.");
    }
    if (dateRangeState === "INVALID") {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_DATE_RANGE_INVALID", 400, "date_from/date_to are invalid.");
    }
    if (dateRangeState === "TOO_WIDE") {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_DATE_RANGE_TOO_WIDE", 400, "Date range cannot exceed 365 days.");
    }

    const companyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const materialIds = parseMultiValueParams(url, "material_ids", "material_id");
    const storageLocationIds = parseMultiValueParams(url, "storage_location_ids", "storage_location_id");
    const batchNumbers = parseMultiValueParams(url, "batch_numbers", "batch_number");
    const packingPoNumbers = parseMultiValueParams(url, "packing_po_numbers", "packing_po_number");
    const movementTypeCodes = parseMultiValueParams(url, "movement_type_codes", "movement_type_code", (value) => value.toUpperCase());
    const companyId = await resolveMandatorySingleCompanyId(ctx, companyIds);

    // Paged via fetchAllRows -- the §117 "endless fetch" design (a mandatory
    // date range instead of pagination, so the client-side Excel export
    // always has the full filtered set) only works if the server side
    // actually returns every matching row. A plain .select() here silently
    // capped at PostgREST's 1000-row default the moment an active company's
    // date range crossed that many postings -- exactly the bug class this
    // report was designed to avoid, just not actually wired up that way.
    let ledgerData: JsonRecord[];
    try {
      ledgerData = await fetchAllRows<JsonRecord>((from, to) => {
        let query = serviceRoleClient
          .schema("erp_inventory")
          .from("stock_ledger")
          .select("id, ledger_seq, stock_document_id, posting_date, company_id, storage_location_id, material_id, batch_number, movement_type_code, direction, quantity, posted_quantity, base_uom_code, value, posted_value, valuation_rate, created_at, created_by")
          .eq("company_id", companyId)
          .order("posting_date", { ascending: true })
          .order("ledger_seq", { ascending: true })
          .range(from, to);
        query = (query as unknown as { gte: (column: string, value: string) => typeof query }).gte("posting_date", dateFrom);
        query = (query as unknown as { lte: (column: string, value: string) => typeof query }).lte("posting_date", dateTo);
        if (materialIds.length > 0) {
          query = query.in("material_id", materialIds);
        }
        if (storageLocationIds.length > 0) {
          query = query.in("storage_location_id", storageLocationIds);
        }
        if (batchNumbers.length > 0) {
          query = query.in("batch_number", batchNumbers);
        }
        if (movementTypeCodes.length > 0) {
          query = query.in("movement_type_code", movementTypeCodes);
        }
        return query;
      });
    } catch {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_FETCH_FAILED", 500, "Unable to fetch stock ledger report.");
    }

    const ledgerRows = ledgerData.map((row) => ({
      id: toTrimmedString(row.id),
      ledger_seq: Number(row.ledger_seq ?? 0),
      stock_document_id: toTrimmedString(row.stock_document_id),
      posting_date: toTrimmedString(row.posting_date),
      company_id: toTrimmedString(row.company_id),
      storage_location_id: toTrimmedString(row.storage_location_id),
      material_id: toTrimmedString(row.material_id),
      batch_number: toTrimmedString(row.batch_number) || null,
      movement_type_code: toTrimmedString(row.movement_type_code).toUpperCase(),
      direction: toTrimmedString(row.direction).toUpperCase(),
      quantity: Number(row.quantity ?? 0),
      posted_quantity: Number(row.posted_quantity ?? 0),
      base_uom_code: toTrimmedString(row.base_uom_code),
      value: Number(row.value ?? 0),
      posted_value: Number(row.posted_value ?? 0),
      valuation_rate: Number(row.valuation_rate ?? 0),
      created_at: toTrimmedString(row.created_at) || null,
      created_by: toTrimmedString(row.created_by),
    } satisfies StockLedgerRow));

    const stockDocumentIds = [...new Set(ledgerRows.map((row) => row.stock_document_id).filter(Boolean))];
    const materialIdsForLookup = [...new Set(ledgerRows.map((row) => row.material_id).filter(Boolean))];
    const slocIdsForLookup = [...new Set(ledgerRows.map((row) => row.storage_location_id).filter(Boolean))];
    const companyIdsForLookup = [...new Set(ledgerRows.map((row) => row.company_id).filter(Boolean))];

    // stockDocumentIds/materialIdsForLookup scale 1:1 with the row count -- a wide date range
    // with no movement-type filter can put hundreds of distinct ids in a single .in() call,
    // which PostgREST sends as a GET request with the id list encoded in the URL. Found live
    // 2026-08-19: ~400 distinct stock_document_id values built a URL long enough to be
    // rejected before ever reaching Postgres/PostgREST (no server-side log trail either,
    // since the request never got that far) -- chunked via fetchInChunks to keep each request
    // small regardless of result-set size. See _shared/chunkedIn.ts.
    let stockDocRows: JsonRecord[];
    let materialRows: JsonRecord[];
    let slocRows: JsonRecord[];
    let companyRows: JsonRecord[];
    let conversionRows: JsonRecord[];
    try {
      [stockDocRows, materialRows, slocRows, companyRows, conversionRows] = await Promise.all([
        fetchInChunks<JsonRecord>(stockDocumentIds, (idChunk) =>
          serviceRoleClient
            .schema("erp_inventory")
            .from("stock_document")
            .select("id, document_number, item_number, document_year, reference_document_type, reference_document_number, reference_document_id, reversal_document_id, source_lot_ref, posted_by")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(materialIdsForLookup, (idChunk) =>
          serviceRoleClient
            .schema("erp_master")
            .from("material_master")
            .select("id, pace_code, external_code, material_name, document_name, material_type, base_uom_code, purchase_uom_code, pack_code")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(slocIdsForLookup, (idChunk) =>
          serviceRoleClient
            .schema("erp_inventory")
            .from("storage_location_master")
            .select("id, code")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(companyIdsForLookup, (idChunk) =>
          serviceRoleClient
            .schema("erp_master")
            .from("companies")
            .select("id, company_code, company_name")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(materialIdsForLookup, (idChunk) =>
          serviceRoleClient
            .schema("erp_master")
            .from("material_uom_conversion")
            .select("material_id, from_uom_code, to_uom_code, conversion_factor, variable_conversion")
            .in("material_id", idChunk)
            .eq("active", true)),
      ]);
    } catch {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_FETCH_FAILED", 500, "Unable to fetch stock ledger report.");
    }

    const docMap = new Map(stockDocRows.map((row) => [toTrimmedString(row.id), row]));
    const materialMap = new Map(materialRows.map((row) => [toTrimmedString(row.id), row]));
    const slocMap = new Map(slocRows.map((row) => [toTrimmedString(row.id), row]));
    const companyMap = new Map(companyRows.map((row) => [toTrimmedString(row.id), row]));
    const conversionsByMaterialId = new Map<string, JsonRecord[]>();
    for (const row of conversionRows) {
      const materialId = toTrimmedString(row.material_id);
      if (!materialId) continue;
      if (!conversionsByMaterialId.has(materialId)) {
        conversionsByMaterialId.set(materialId, []);
      }
      conversionsByMaterialId.get(materialId)?.push(row);
    }
    const openingLotMap = await buildOpeningStockLotMap(stockDocRows);
    const salesReturnLotMap = await buildSalesReturnLotMap(stockDocRows);
    const salesInvoicePackingMap = await buildSalesInvoicePackingMap(stockDocRows);
    // Found live 2026-09-03 -- see resolveLotRef's own comment (same fix as
    // getCurrentStockHandler/IN03 below).
    const batchPoMap = buildBatchPoMap(ledgerRows, docMap, openingLotMap, salesReturnLotMap);

    const userIds = new Set<string>();
    const fgPoNumbers = new Set<string>();
    const packCodes = new Set<string>();
    for (const row of ledgerRows) {
      if (row.created_by) {
        userIds.add(row.created_by);
      }
      const doc = docMap.get(row.stock_document_id);
      const postedBy = toTrimmedString(doc?.posted_by);
      if (postedBy) {
        userIds.add(postedBy);
      }
      const material = materialMap.get(row.material_id);
      if (toTrimmedString(material?.material_type) === "FG") {
        const poNumber = resolveLotRef(doc, row.material_id, row.batch_number, openingLotMap, salesReturnLotMap, batchPoMap);
        if (poNumber) fgPoNumbers.add(poNumber);
      }
      const packCode = toTrimmedString(material?.pack_code);
      if (packCode) {
        packCodes.add(packCode);
      }
    }

    const [userDisplayMap, packingOrderResp, packCodeResp] = await Promise.all([
      resolveUserDisplayNames([...userIds]),
      fgPoNumbers.size > 0
        ? serviceRoleClient.schema("erp_production").from("packing_order").select("po_number, fill_qty_per_pack").in("po_number", [...fgPoNumbers])
        : Promise.resolve({ data: [], error: null }),
      packCodes.size > 0
        ? serviceRoleClient.schema("erp_production").from("pack_code_master").select("pack_code, outer_uom_code").in("pack_code", [...packCodes])
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (packingOrderResp.error || packCodeResp.error) {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_FETCH_FAILED", 500, "Unable to fetch stock ledger report.");
    }

    const packingOrderMap = new Map(((packingOrderResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.po_number), row]));
    const packCodeMap = new Map(((packCodeResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.pack_code), toTrimmedString(row.outer_uom_code)]));

    const referenceIdsByType = new Map<string, Set<string>>();
    for (const row of ledgerRows) {
      const doc = docMap.get(row.stock_document_id);
      const refType = toTrimmedString(doc?.reference_document_type).toUpperCase();
      const refId = toTrimmedString(doc?.reference_document_id);
      if (!refType || !refId) continue;
      if (!referenceIdsByType.has(refType)) {
        referenceIdsByType.set(refType, new Set<string>());
      }
      referenceIdsByType.get(refType)?.add(refId);
    }

    const vendorCustomerLabelByRef = new Map<string, string | null>();
    const vendorCustomerFetches: Promise<void>[] = [];

    if ((referenceIdsByType.get("GRN")?.size ?? 0) > 0) {
      vendorCustomerFetches.push((async () => {
        const refIds = [...(referenceIdsByType.get("GRN") ?? new Set<string>())];
        const grnResp = await serviceRoleClient.schema("erp_procurement").from("goods_receipt").select("id, vendor_id").in("id", refIds);
        if (grnResp.error) throw new Error("STOCK_LEDGER_VENDOR_RESOLVE_FAILED");
        const vendorIds = [...new Set(((grnResp.data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.vendor_id)).filter(Boolean))];
        const vendorResp = vendorIds.length > 0
          ? await serviceRoleClient.schema("erp_master").from("vendor_master").select("id, vendor_code, vendor_name").in("id", vendorIds)
          : { data: [], error: null };
        if (vendorResp.error) throw new Error("STOCK_LEDGER_VENDOR_RESOLVE_FAILED");
        const vendorMap = new Map(((vendorResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
        for (const row of (grnResp.data ?? []) as JsonRecord[]) {
          const vendor = vendorMap.get(toTrimmedString(row.vendor_id));
          vendorCustomerLabelByRef.set(
            `GRN:${toTrimmedString(row.id)}`,
            vendor ? `${toTrimmedString(vendor.vendor_code) || "—"} — ${toTrimmedString(vendor.vendor_name)}` : null,
          );
        }
      })());
    }

    if ((referenceIdsByType.get("RTV")?.size ?? 0) > 0) {
      vendorCustomerFetches.push((async () => {
        const refIds = [...(referenceIdsByType.get("RTV") ?? new Set<string>())];
        const rtvResp = await serviceRoleClient.schema("erp_procurement").from("return_to_vendor").select("id, vendor_id").in("id", refIds);
        if (rtvResp.error) throw new Error("STOCK_LEDGER_VENDOR_RESOLVE_FAILED");
        const vendorIds = [...new Set(((rtvResp.data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.vendor_id)).filter(Boolean))];
        const vendorResp = vendorIds.length > 0
          ? await serviceRoleClient.schema("erp_master").from("vendor_master").select("id, vendor_code, vendor_name").in("id", vendorIds)
          : { data: [], error: null };
        if (vendorResp.error) throw new Error("STOCK_LEDGER_VENDOR_RESOLVE_FAILED");
        const vendorMap = new Map(((vendorResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
        for (const row of (rtvResp.data ?? []) as JsonRecord[]) {
          const vendor = vendorMap.get(toTrimmedString(row.vendor_id));
          vendorCustomerLabelByRef.set(
            `RTV:${toTrimmedString(row.id)}`,
            vendor ? `${toTrimmedString(vendor.vendor_code) || "—"} — ${toTrimmedString(vendor.vendor_name)}` : null,
          );
        }
      })());
    }

    if ((referenceIdsByType.get("SALES_INVOICE")?.size ?? 0) > 0) {
      vendorCustomerFetches.push((async () => {
        const refIds = [...(referenceIdsByType.get("SALES_INVOICE") ?? new Set<string>())];
        const invoiceResp = await serviceRoleClient.schema("erp_procurement").from("sales_invoice")
          .select("id, customer_id, bill_to_name").in("id", refIds);
        if (invoiceResp.error) throw new Error("STOCK_LEDGER_CUSTOMER_RESOLVE_FAILED");
        const customerIds = [...new Set(((invoiceResp.data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.customer_id)).filter(Boolean))];
        const customerResp = customerIds.length > 0
          ? await serviceRoleClient.schema("erp_master").from("customer_master").select("id, customer_code, customer_name").in("id", customerIds)
          : { data: [], error: null };
        if (customerResp.error) throw new Error("STOCK_LEDGER_CUSTOMER_RESOLVE_FAILED");
        const customerMap = new Map(((customerResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
        for (const row of (invoiceResp.data ?? []) as JsonRecord[]) {
          const customer = customerMap.get(toTrimmedString(row.customer_id));
          vendorCustomerLabelByRef.set(
            `SALES_INVOICE:${toTrimmedString(row.id)}`,
            customer
              ? `${toTrimmedString(customer.customer_code) || "—"} — ${toTrimmedString(customer.customer_name)}`
              : toTrimmedString(row.bill_to_name) || null,
          );
        }
      })());
    }

    if (vendorCustomerFetches.length > 0) {
      await Promise.all(vendorCustomerFetches);
    }

    // "Output Material": what a production posting was made FOR. A Process PO
    // (PROC_PO) posting -> the SFG/Prodshade it produces; a Packing PO (PACK_PO)
    // posting -> the FG SKU. Resolved from the PO number carried in the
    // document's reference_document_number. Every other reference type
    // (GRN, OS, RTV, ...) has no output material and stays blank ("—").
    const processPoNumbers = new Set<string>();
    const packPoNumbers = new Set<string>();
    for (const doc of docMap.values()) {
      const refType = toTrimmedString(doc.reference_document_type).toUpperCase();
      const refNumber = toTrimmedString(doc.reference_document_number);
      if (!refNumber) continue;
      if (refType === "PROC_PO") processPoNumbers.add(refNumber);
      else if (refType === "PACK_PO") packPoNumbers.add(refNumber);
    }
    const outputMaterialByPo = new Map<string, string>();
    if (processPoNumbers.size > 0 || packPoNumbers.size > 0) {
      let processPoRows: JsonRecord[];
      let packPoRows: JsonRecord[];
      try {
        [processPoRows, packPoRows] = await Promise.all([
          fetchInChunks<JsonRecord>([...processPoNumbers], (chunk) =>
            serviceRoleClient.schema("erp_production").from("process_order")
              .select("po_number, material_id").eq("company_id", companyId).in("po_number", chunk)),
          fetchInChunks<JsonRecord>([...packPoNumbers], (chunk) =>
            serviceRoleClient.schema("erp_production").from("packing_order")
              .select("po_number, material_id").eq("company_id", companyId).in("po_number", chunk)),
        ]);
      } catch {
        return reportErrorResponse(req, ctx, "STOCK_LEDGER_FETCH_FAILED", 500, "Unable to fetch stock ledger report.");
      }
      const outputMaterialIdByKey = new Map<string, string>();
      for (const po of processPoRows) outputMaterialIdByKey.set(`PROC_PO:${toTrimmedString(po.po_number)}`, toTrimmedString(po.material_id));
      for (const po of packPoRows) outputMaterialIdByKey.set(`PACK_PO:${toTrimmedString(po.po_number)}`, toTrimmedString(po.material_id));
      const outputMaterialIds = [...new Set([...outputMaterialIdByKey.values()].filter(Boolean))];
      let outputMaterialRows: JsonRecord[];
      try {
        outputMaterialRows = await fetchInChunks<JsonRecord>(outputMaterialIds, (chunk) =>
          serviceRoleClient.schema("erp_master").from("material_master")
            .select("id, pace_code, external_code, material_name").in("id", chunk));
      } catch {
        return reportErrorResponse(req, ctx, "STOCK_LEDGER_FETCH_FAILED", 500, "Unable to fetch stock ledger report.");
      }
      const outputMaterialLabelById = new Map(outputMaterialRows.map((m) => [toTrimmedString(m.id), resolveMaterialLabel(m)]));
      for (const [key, materialId] of outputMaterialIdByKey) {
        const label = outputMaterialLabelById.get(materialId);
        if (label) outputMaterialByPo.set(key, label);
      }
    }

    const rows = ledgerRows.map((row) => {
      const doc = docMap.get(row.stock_document_id);
      const material = materialMap.get(row.material_id);
      const sloc = slocMap.get(row.storage_location_id);
      const company = companyMap.get(row.company_id);
      const materialType = toTrimmedString(material?.material_type);
      const materialLabel = resolveMaterialLabel(material) || "—";
      const documentName = toTrimmedString(material?.document_name) || null;
      const refType = toTrimmedString(doc?.reference_document_type).toUpperCase();
      const refId = toTrimmedString(doc?.reference_document_id);
      const invoicePacking = refType === "SALES_INVOICE"
        ? salesInvoicePackingMap.get(`${refId}:${toTrimmedString(doc?.item_number)}`)
        : null;
      // Signed: negative for OUT, positive for IN (posted_quantity/posted_value are GENERATED
      // columns on stock_ledger -- see feasibility doc Section 124). pack_quantity below is a
      // straight division of baseQuantity, so it inherits the correct sign too.
      const baseQuantity = normalizeNumber(row.posted_quantity);
      const conversion = resolveAltUomConversion(material, conversionsByMaterialId.get(row.material_id) ?? []);
      const altFactor = Number(conversion?.conversion_factor ?? 0);
      const fgPoNumber = materialType === "FG"
        ? invoicePacking?.po_number || resolveLotRef(doc, row.material_id, row.batch_number, openingLotMap, salesReturnLotMap, batchPoMap)
        : "";
      const fgPo = fgPoNumber ? packingOrderMap.get(fgPoNumber) : null;
      const packUomCode = packCodeMap.get(toTrimmedString(material?.pack_code)) || null;
      let packQuantity: number | null = null;
      let resolvedPackUomCode: string | null = null;

      if (materialType === "FG") {
        const fillQtyPerPack = Number(invoicePacking?.fill_qty_per_pack ?? fgPo?.fill_qty_per_pack ?? 0);
        packQuantity = fillQtyPerPack > 0 ? normalizeNumber(baseQuantity / fillQtyPerPack) : null;
        resolvedPackUomCode = packUomCode;
      } else if (materialType !== "SFG" && conversion && altFactor > 0) {
        packQuantity = normalizeNumber(baseQuantity / altFactor);
        resolvedPackUomCode = toTrimmedString(conversion.from_uom_code) || null;
      }

      const postedBy = toTrimmedString(doc?.posted_by);
      const resolvedUserId = postedBy || row.created_by;
      const rawUserLabel = userDisplayMap.get(resolvedUserId) ?? "";
      const userLabel = rawUserLabel && rawUserLabel !== resolvedUserId ? rawUserLabel : null;

      return {
        id: row.id,
        row_key: `${toTrimmedString(doc?.document_number)}__${toTrimmedString(doc?.item_number)}__${row.ledger_seq}`,
        material_document_number: toTrimmedString(doc?.document_number) || "—",
        material_document_item: toTrimmedString(doc?.item_number) || "—",
        material_document_year: toTrimmedString(doc?.document_year) || "—",
        posting_date: row.posting_date || "—",
        company: company ? toTrimmedString(company.company_code) || "—" : "—",
        material_type: materialType || "—",
        material: materialLabel,
        external_code: toTrimmedString(material?.external_code) || "—",
        document_name: documentName || "—",
        storage_location: toTrimmedString(sloc?.code) || "—",
        batch_number: row.batch_number || invoicePacking?.batch_number || "—",
        movement_type: toTrimmedString(row.movement_type_code) || "—",
        base_quantity: baseQuantity,
        base_uom_code: row.base_uom_code || "—",
        pack_quantity: packQuantity,
        pack_uom_code: resolvedPackUomCode,
        value: normalizeNumber(row.posted_value, 4),
        direction: row.direction || "—",
        reference_document: toTrimmedString(doc?.reference_document_number) || "—",
        output_material: outputMaterialByPo.get(`${refType}:${toTrimmedString(doc?.reference_document_number)}`) || "—",
        packing_po_number: fgPoNumber || "—",
        vendor_customer: vendorCustomerLabelByRef.get(`${refType}:${refId}`) || "—",
        user_display: userLabel || "—",
        entry_date_time: formatDateTimeDisplay(row.created_at) || "—",
      };
    });
    const filteredRows = packingPoNumbers.length > 0
      ? rows.filter((row) => packingPoNumbers.includes(toTrimmedString(row.packing_po_number)))
      : rows;

    return okResponse({ data: filteredRows, total: filteredRows.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STOCK_LEDGER_FETCH_FAILED";
    return reportErrorResponse(req, ctx, code, companyErrorStatus(code) ?? 500, "Unable to fetch stock ledger report.");
  }
}

// §138.8 — IN02 "Machine wise stock" drawer (business owner, 2026-09-22). Same
// filter criteria as the main Stock Ledger search above, but reads
// erp_production.machine_stock_log directly instead of stock_ledger --
// machine_stock_log already IS the machine-attributed ledger (§138.6), so
// there is no ambiguous stock_ledger-row-to-machine_stock_log-row join
// needed. The report still scopes log rows to locations mapped to an explicit
// MTS machine, so an old log row from a non-MTS shop floor can never leak into
// the machine-wise report. The main report's own rows/state are untouched;
// this is a fully separate query.
export async function getStockLedgerMachineWiseHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));
    const dateRangeState = validateRequiredDateRange(dateFrom, dateTo);
    if (dateRangeState === "MISSING") {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_DATE_RANGE_REQUIRED", 400, "date_from and date_to are required.");
    }
    if (dateRangeState === "INVALID") {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_DATE_RANGE_INVALID", 400, "date_from/date_to are invalid.");
    }
    if (dateRangeState === "TOO_WIDE") {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_DATE_RANGE_TOO_WIDE", 400, "Date range cannot exceed 365 days.");
    }

    const companyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const materialIds = parseMultiValueParams(url, "material_ids", "material_id");
    const storageLocationIds = parseMultiValueParams(url, "storage_location_ids", "storage_location_id");
    const batchNumbers = parseMultiValueParams(url, "batch_numbers", "batch_number");
    const companyId = await resolveMandatorySingleCompanyId(ctx, companyIds);
    const mtsStorageLocationIds = await getMtsMachineStorageLocationIds(companyId);
    if (mtsStorageLocationIds.size === 0) {
      return okResponse({ data: [], total: 0 }, ctx.request_id, req);
    }
    const effectiveStorageLocationIds = storageLocationIds.length > 0
      ? storageLocationIds.filter((id) => mtsStorageLocationIds.has(id))
      : [...mtsStorageLocationIds];
    if (effectiveStorageLocationIds.length === 0) {
      return okResponse({ data: [], total: 0 }, ctx.request_id, req);
    }

    let logData: JsonRecord[];
    try {
      logData = await fetchAllRows<JsonRecord>((from, to) => {
        let query = serviceRoleClient
          .schema("erp_production")
          .from("machine_stock_log")
          .select("id, company_id, storage_location_id, material_id, machine_id, batch_number, qty, direction, source_type, reference_document_type, reference_document_id, created_at, created_by")
          .eq("company_id", companyId)
          .in("storage_location_id", effectiveStorageLocationIds)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to);
        query = (query as unknown as { gte: (column: string, value: string) => typeof query }).gte("created_at", `${dateFrom}T00:00:00.000Z`);
        query = (query as unknown as { lte: (column: string, value: string) => typeof query }).lte("created_at", `${dateTo}T23:59:59.999Z`);
        if (materialIds.length > 0) query = query.in("material_id", materialIds);
        if (batchNumbers.length > 0) query = query.in("batch_number", batchNumbers);
        return query;
      });
    } catch {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_MACHINE_WISE_FETCH_FAILED", 500, "Unable to fetch machine-wise stock ledger.");
    }

    if (logData.length === 0) {
      return okResponse({ data: [], total: 0 }, ctx.request_id, req);
    }

    const materialIdsForLookup = [...new Set(logData.map((row) => toTrimmedString(row.material_id)).filter(Boolean))];
    const slocIdsForLookup = [...new Set(logData.map((row) => toTrimmedString(row.storage_location_id)).filter(Boolean))];
    const machineIdsForLookup = [...new Set(logData.map((row) => toTrimmedString(row.machine_id)).filter(Boolean))];
    const userIds = [...new Set(logData.map((row) => toTrimmedString(row.created_by)).filter(Boolean))];
    // Only the CONSUMPTION writer (runMtsProcessOrderVerify) tags reference_document_type
    // "PROCESS_PO" -- TRANSFER/MANUAL_ALLOT tag "LTR"/"MANUAL_ALLOT" instead (location_transfer
    // handlers), which have no single friendly document-number lookup as clean as a PO
    // number, so only this one reference type is resolved to a display number; the others
    // still show their type badge, same "not applicable stays null" convention as PR24.
    const processOrderIds = [...new Set(
      logData
        .filter((row) => toTrimmedString(row.reference_document_type) === "PROCESS_PO")
        .map((row) => toTrimmedString(row.reference_document_id))
        .filter(Boolean),
    )];

    let materialRows: JsonRecord[];
    let slocRows: JsonRecord[];
    let machineRows: JsonRecord[];
    let processOrderRows: JsonRecord[];
    let userDisplayMap: Map<string, string>;
    try {
      [materialRows, slocRows, machineRows, processOrderRows, userDisplayMap] = await Promise.all([
        fetchInChunks<JsonRecord>(materialIdsForLookup, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("material_master")
            .select("id, pace_code, external_code, material_name, document_name, material_type, base_uom_code")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(slocIdsForLookup, (idChunk) =>
          serviceRoleClient.schema("erp_inventory").from("storage_location_master")
            .select("id, code").in("id", idChunk)),
        fetchInChunks<JsonRecord>(machineIdsForLookup, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("machine_master")
            .select("id, machine_code, machine_name").in("id", idChunk)),
        fetchInChunks<JsonRecord>(processOrderIds, (idChunk) =>
          serviceRoleClient.schema("erp_production").from("process_order")
            .select("id, po_number").in("id", idChunk)),
        resolveUserDisplayNames(userIds),
      ]);
    } catch {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_MACHINE_WISE_ENRICH_FAILED", 500, "Unable to fetch machine-wise stock ledger.");
    }

    const materialMap = new Map(materialRows.map((row) => [toTrimmedString(row.id), row]));
    const slocMap = new Map(slocRows.map((row) => [toTrimmedString(row.id), row]));
    const machineMap = new Map(machineRows.map((row) => [toTrimmedString(row.id), row]));
    const processOrderMap = new Map(processOrderRows.map((row) => [toTrimmedString(row.id), row]));

    const rows = logData.map((row) => {
      const material = materialMap.get(toTrimmedString(row.material_id));
      const sloc = slocMap.get(toTrimmedString(row.storage_location_id));
      const machineId = toTrimmedString(row.machine_id);
      const machine = machineId ? machineMap.get(machineId) : null;
      const refType = toTrimmedString(row.reference_document_type);
      const refId = toTrimmedString(row.reference_document_id);
      const referenceDocumentNumber = refType === "PROCESS_PO"
        ? (toTrimmedString(processOrderMap.get(refId)?.po_number) || null)
        : null;
      return {
        id: row.id,
        created_at: row.created_at,
        material_id: row.material_id,
        material_name: material?.material_name ?? null,
        document_name: material?.document_name ?? null,
        pace_code: material?.pace_code ?? null,
        external_code: material?.external_code ?? null,
        material_type: material?.material_type ?? null,
        base_uom_code: material?.base_uom_code ?? null,
        storage_location_code: toTrimmedString(sloc?.code) || null,
        // NULL machine_id is the Unassigned bucket (§138.3) -- an explicit
        // label rather than a blank cell, since blank-vs-Unassigned would
        // otherwise be indistinguishable in the grid.
        machine_code: machine?.machine_code ?? null,
        machine_name: machine?.machine_name ?? null,
        machine_label: machine
          ? [toTrimmedString(machine.machine_code), toTrimmedString(machine.machine_name)].filter(Boolean).join(" - ")
          : "Unassigned",
        batch_number: row.batch_number ?? null,
        qty: Number(row.qty ?? 0),
        direction: row.direction,
        source_type: row.source_type,
        reference_document_type: refType || null,
        reference_document_number: referenceDocumentNumber,
        created_by_display: userDisplayMap.get(toTrimmedString(row.created_by)) || null,
      };
    });

    return okResponse({ data: rows, total: rows.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STOCK_LEDGER_MACHINE_WISE_FAILED";
    return reportErrorResponse(req, ctx, code, companyErrorStatus(code) ?? 500, "Unable to fetch machine-wise stock ledger.");
  }
}

export async function getCurrentStockHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);

    const url = new URL(req.url);
    const companyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const materialIds = parseMultiValueParams(url, "material_ids", "material_id");
    const storageLocationIds = parseMultiValueParams(url, "storage_location_ids");
    const batchNumbers = parseMultiValueParams(url, "batch_numbers");
    const packingPoNumbers = parseMultiValueParams(url, "packing_po_numbers");
    const materialTypes = parseMultiValueParams(url, "material_types", undefined, (value) => value.toUpperCase());
    const stockTypes = parseMultiValueParams(
      url,
      "stock_types",
      "stock_type_code",
      (value) => normalizeStockTypeFilter(value.toUpperCase()),
    );
    const showZero = parseBooleanFlag(url.searchParams.get("show_zero"));

    const requestedMaterialTypes = materialTypes.length
      ? materialTypes.filter((value) => ["RM", "PM", "INT", "SFG", "FG"].includes(value))
      : ["RM", "PM", "INT", "SFG", "FG"];
    const requestedStockTypes = stockTypes.length
      ? stockTypes.filter((value) => ["UNRESTRICTED", "QUALITY_INSPECTION", "BLOCKED", "IN_TRANSIT"].includes(value))
      : ["UNRESTRICTED", "QUALITY_INSPECTION", "BLOCKED", "IN_TRANSIT"];
    const companyId = await resolveMandatorySingleCompanyId(ctx, companyIds);

    let materialQuery = serviceRoleClient
      .schema("erp_master")
      .from("material_master")
      .select("id, pace_code, external_code, material_name, document_name, material_type, base_uom_code, purchase_uom_code, pack_code");
    if (requestedMaterialTypes.length > 0) {
      materialQuery = materialQuery.in("material_type", requestedMaterialTypes);
    }
    if (materialIds.length > 0) {
      materialQuery = materialQuery.in("id", materialIds);
    }
    const { data: materialRows, error: materialError } = await materialQuery;
    if (materialError) {
      return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
    }

    const scopedMaterials = (materialRows ?? []) as JsonRecord[];
    if (scopedMaterials.length === 0) {
      return okResponse({ data: [], total: 0 }, ctx.request_id, req);
    }

    const materialMap = new Map<string, CurrentStockMaterialRow>();
    const pathAMaterialIds: string[] = [];
    const ledgerMaterialIds: string[] = [];
    const packCodes = new Set<string>();
    for (const rawMaterial of scopedMaterials) {
      const material = rawMaterial as unknown as CurrentStockMaterialRow;
      materialMap.set(material.id, material);
      if (material.pack_code) {
        packCodes.add(material.pack_code);
      }
      if (["RM", "PM", "INT"].includes(material.material_type)) {
        pathAMaterialIds.push(material.id);
      }
      if (["SFG", "FG"].includes(material.material_type)) {
        ledgerMaterialIds.push(material.id);
      }
    }

    const draftRows = new Map<string, CurrentStockDraftRow>();
    const getOrCreateRow = (row: CurrentStockDraftRow) => {
      const key = [
        row.path_kind,
        row.company_id,
        row.material_id,
        row.storage_location_id,
        row.batch_number ?? "",
        row.packing_po_number ?? "",
      ].join("__");
      if (!draftRows.has(key)) {
        draftRows.set(key, row);
      }
      return draftRows.get(key)!;
    };

    if (pathAMaterialIds.length > 0 && batchNumbers.length === 0 && packingPoNumbers.length === 0) {
      // Found live 2026-09-22 (CMP003, "All materials"/"RM+PM+INT+SFG+FG" checked, IN03) --
      // pathAMaterialIds is every RM/PM/INT material system-wide when no material_id filter is
      // given (materialQuery above has no company scope either), so this was a plain .in() with
      // potentially thousands of ids in one GET query string -- the exact §8E cliff already fixed
      // below for ledgerMaterialIds (SFG/FG), but missed here. Symptom in prod: PostgREST's own
      // "Warp server error: Thread killed by timeout manager", not a clean 4xx, so it silently
      // manifested as CURRENT_STOCK_FETCH_FAILED with nothing in postgres_logs to explain why.
      let typedSnapshotRows: JsonRecord[];
      try {
        typedSnapshotRows = await fetchInChunks<JsonRecord>(pathAMaterialIds, (idChunk) => {
          let snapshotQuery = serviceRoleClient
            .schema("erp_inventory")
            .from("stock_snapshot")
            .select("company_id, material_id, storage_location_id, stock_type_code, quantity, base_uom_code")
            .in("material_id", idChunk)
            .in("stock_type_code", requestedStockTypes)
            .eq("company_id", companyId);
          if (storageLocationIds.length > 0) {
            snapshotQuery = snapshotQuery.in("storage_location_id", storageLocationIds);
          }
          if (!showZero) {
            snapshotQuery = (snapshotQuery as unknown as { gt: (column: string, value: number) => typeof snapshotQuery })
              .gt("quantity", 0);
          }
          return snapshotQuery;
        });
      } catch {
        return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
      }
      for (const snapshot of typedSnapshotRows) {
        const materialId = toTrimmedString(snapshot.material_id);
        const material = materialMap.get(materialId);
        if (!material) continue;
        const row = getOrCreateRow(initializeCurrentStockDraftRow({
          company_id: toTrimmedString(snapshot.company_id),
          material_id: materialId,
          storage_location_id: toTrimmedString(snapshot.storage_location_id),
          batch_number: null,
          packing_po_number: null,
          base_uom_code: toTrimmedString(snapshot.base_uom_code) || material.base_uom_code || "",
          material_type: material.material_type,
          path_kind: "A",
        }));
        appendStockTypeQuantity(row, toTrimmedString(snapshot.stock_type_code), Number(snapshot.quantity ?? 0));
      }
    }

    if (ledgerMaterialIds.length > 0) {
      // Found live 2026-09-01 (CMP006, IN03 "SFG" filter): materialQuery above
      // (line ~894) resolves scopedMaterials by material_type ONLY, never
      // scoped to a company, so ledgerMaterialIds is every SFG/FG material
      // system-wide -- 170 SFG + 355 FG in prod today. A plain .in() puts that
      // whole id list in the GET URL (§8E, chunkedIn.ts) with no server-side
      // trail when it's rejected before reaching Postgres, so this always hit
      // whichever company happened to be checked when the filter grew past
      // the URL-length cliff, not something tied to CMP006 specifically.
      let typedLedgerRows: JsonRecord[];
      try {
        typedLedgerRows = await fetchInChunks<JsonRecord>(ledgerMaterialIds, (idChunk) => {
          let ledgerQuery = serviceRoleClient
            .schema("erp_inventory")
            .from("stock_ledger")
            .select("company_id, material_id, storage_location_id, stock_type_code, batch_number, quantity, direction, stock_document_id")
            .in("material_id", idChunk)
            .in("stock_type_code", requestedStockTypes)
            .eq("company_id", companyId);
          if (storageLocationIds.length > 0) {
            ledgerQuery = ledgerQuery.in("storage_location_id", storageLocationIds);
          }
          if (batchNumbers.length > 0) {
            ledgerQuery = ledgerQuery.in("batch_number", batchNumbers);
          }
          return ledgerQuery;
        });
      } catch {
        return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
      }
      // §8E follow-up, found live 2026-09-30 (CMP003, IN03, all material/stock types, show_zero) --
      // this docIds list was still a plain unchunked .in() even after the 2026-09-22 fix chunked
      // the ledger query itself above. docIds is one entry per DISTINCT stock_document_id across
      // every SFG/FG ledger row this company has ever posted (705 for CMP003 alone) -- the exact
      // same URL-length cliff §8E already documents, just one step further downstream.
      const docIds = [...new Set(typedLedgerRows.map((row) => toTrimmedString(row.stock_document_id)).filter(Boolean))];
      let docRows: JsonRecord[];
      try {
        docRows = await fetchInChunks<JsonRecord>(docIds, (idChunk) =>
          serviceRoleClient
            .schema("erp_inventory")
            .from("stock_document")
            .select("id, document_number, item_number, source_lot_ref, reference_document_type, reference_document_number, reference_document_id")
            .in("id", idChunk));
      } catch {
        return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
      }
      const docMap = new Map(docRows.map((row) => [toTrimmedString(row.id), row]));
      const openingLotMap = await buildOpeningStockLotMap(docRows);
      const openingPoTypeMap = await buildOpeningStockPoTypeMap(docRows);
      const salesReturnLotMap = await buildSalesReturnLotMap(docRows);
      // A sales issue's immutable stock row carries the invoice and item number, while its
      // actual Packing PO lives on the invoice line's DC line. Reuse IN02's exact lineage
      // instead of assigning a multi-PO batch's issue to whichever PO happens to be first.
      const salesInvoicePackingMap = await buildSalesInvoicePackingMap(docRows);
      // Found live 2026-09-03 -- see resolveLotRef's own comment. Without
      // this, any posting whose reference_document_type isn't PACK_PO/OS
      // (an IN13 Stock Status Change approval, in the case that surfaced
      // this) invents a phantom "Packing PO Number" bucket from its own
      // unrelated document_number instead of staying under the batch's real
      // Packing PO.
      const batchPoMap = buildBatchPoMap(typedLedgerRows, docMap, openingLotMap, salesReturnLotMap);
      const poNumbers = [...new Set(
        typedLedgerRows
          .map((row) => {
            const stockDocument = docMap.get(toTrimmedString(row.stock_document_id));
            const invoicePacking = toTrimmedString(stockDocument?.reference_document_type).toUpperCase() === "SALES_INVOICE"
              ? salesInvoicePackingMap.get(`${toTrimmedString(stockDocument?.reference_document_id)}:${toTrimmedString(stockDocument?.item_number)}`)
              : null;
            return invoicePacking?.po_number || resolveLotRef(
              stockDocument,
              toTrimmedString(row.material_id),
              toTrimmedString(row.batch_number) || null,
              openingLotMap,
              salesReturnLotMap,
              batchPoMap,
            );
          })
          .filter(Boolean),
      )];
      // §8E follow-up (same 2026-09-30 finding as docIds above) -- poNumbers is derived from
      // every distinct lot ref across this company's whole SFG/FG ledger history, unbounded the
      // same way.
      let poRows: JsonRecord[];
      try {
        poRows = await fetchInChunks<JsonRecord>(poNumbers, (chunk) =>
          serviceRoleClient
            .schema("erp_production")
            .from("packing_order")
            .select("po_number, source_po_type, num_packs, fill_qty_per_pack")
            .in("po_number", chunk));
      } catch {
        return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
      }
      const poMap = new Map(poRows.map((row) => [toTrimmedString(row.po_number), row]));
      let mtsFgMaterialIds: Set<string>;
      try {
        mtsFgMaterialIds = await loadMtsFgMaterialIds(companyId, ledgerMaterialIds);
      } catch {
        return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
      }

      for (const ledger of typedLedgerRows) {
        const materialId = toTrimmedString(ledger.material_id);
        const material = materialMap.get(materialId);
        if (!material) continue;
        const signedQty = toTrimmedString(ledger.direction).toUpperCase() === "IN"
          ? Number(ledger.quantity ?? 0)
          : -Number(ledger.quantity ?? 0);
        const batchNumber = toTrimmedString(ledger.batch_number) || null;
        const stockDocument = docMap.get(toTrimmedString(ledger.stock_document_id));
        const invoicePacking = toTrimmedString(stockDocument?.reference_document_type).toUpperCase() === "SALES_INVOICE"
          ? salesInvoicePackingMap.get(`${toTrimmedString(stockDocument?.reference_document_id)}:${toTrimmedString(stockDocument?.item_number)}`)
          : null;
        const resolvedPoNumber = invoicePacking?.po_number || resolveLotRef(
          stockDocument,
          materialId,
          batchNumber,
          openingLotMap,
          salesReturnLotMap,
          batchPoMap,
        ) || null;
        const packingOrder = resolvedPoNumber ? poMap.get(resolvedPoNumber) : undefined;
        const sourcePoType = toTrimmedString(packingOrder?.source_po_type).toUpperCase();
        const isMtsOpeningStock = toTrimmedString(stockDocument?.reference_document_type).toUpperCase() === "OS"
          && openingPoTypeMap.get(toTrimmedString(stockDocument?.reference_document_id)) === "MTS";

        if (material.material_type === "SFG") {
          if (packingPoNumbers.length > 0) continue;
          const row = getOrCreateRow(initializeCurrentStockDraftRow({
            company_id: toTrimmedString(ledger.company_id),
            material_id: materialId,
            storage_location_id: toTrimmedString(ledger.storage_location_id),
            batch_number: batchNumber,
            packing_po_number: null,
            base_uom_code: material.base_uom_code || "",
            material_type: material.material_type,
            path_kind: "B",
          }));
          appendStockTypeQuantity(row, toTrimmedString(ledger.stock_type_code), signedQty);
          continue;
        }

        if (mtsFgMaterialIds.has(materialId) || sourcePoType === "MTS" || isMtsOpeningStock) {
          // MTS FG is blended stock. Its stock position is not attributable to
          // an individual batch or Packing PO, including MTS Opening Stock.
          // Material-level check first (mtsFgMaterialIds): an MTS FG receipt
          // posted by Process PO Verify carries a Material Document number, so
          // its row-level Packing PO lookup (sourcePoType) cannot see it.
          if (batchNumbers.length > 0 || packingPoNumbers.length > 0) continue;
          const row = getOrCreateRow(initializeCurrentStockDraftRow({
            company_id: toTrimmedString(ledger.company_id),
            material_id: materialId,
            storage_location_id: toTrimmedString(ledger.storage_location_id),
            batch_number: null,
            packing_po_number: null,
            base_uom_code: material.base_uom_code || "",
            material_type: material.material_type,
            path_kind: "A",
          }));
          appendStockTypeQuantity(row, toTrimmedString(ledger.stock_type_code), signedQty);
          continue;
        }

        if (packingPoNumbers.length > 0 && (!resolvedPoNumber || !packingPoNumbers.includes(resolvedPoNumber))) {
          continue;
        }
        const row = getOrCreateRow(initializeCurrentStockDraftRow({
          company_id: toTrimmedString(ledger.company_id),
          material_id: materialId,
          storage_location_id: toTrimmedString(ledger.storage_location_id),
          batch_number: batchNumber,
          packing_po_number: resolvedPoNumber,
          base_uom_code: material.base_uom_code || "",
          material_type: material.material_type,
          path_kind: "C",
          fill_qty_per_pack: Number(packingOrder?.fill_qty_per_pack ?? 0) || null,
          num_packs: Number(packingOrder?.num_packs ?? 0) || null,
        }));
        appendStockTypeQuantity(row, toTrimmedString(ledger.stock_type_code), signedQty);
      }
    }

    // In Transit (business owner lock, 2026-09-01): two sources feed the SAME
    // number, both scoped to the RECEIVING company -- goods not yet physically
    // on our own books but committed to arrive:
    //   1. Inbound purchase consignments still at CSN status TRN (dispatched by
    //      the vendor, not yet Gate-Entry'd/GRN'd -- consignee_company_id is the
    //      receiving company; mother CSN rows excluded so a split shipment isn't
    //      double-counted against its own children).
    //   2. Plant Transfer Orders still at status IN_TRANSIT, target_company_id =
    //      this company -- deliberately a SEPARATE query from the existing
    //      IN_TRANSIT stock_snapshot rows below (those are the SOURCE company's
    //      own view, posted at source_sloc_id; this is the destination
    //      company's view of the same commitment, which has no stock_snapshot
    //      row of its own since the material has no location here yet).
    // Neither source has a real storage location (nothing has arrived), so each
    // material's total is placed at: (a) the location its most recent P101 (GRN
    // receipt) posted to for this company, or (b) if it's never been received
    // here before, whichever location currently holds the most Unrestricted
    // qty of that material, or (c) left blank if neither exists.
    if (pathAMaterialIds.length > 0 && requestedStockTypes.includes("IN_TRANSIT")
      && batchNumbers.length === 0 && packingPoNumbers.length === 0) {
      const inTransitByMaterial = new Map<string, number>();
      const addInTransit = (materialId: string, qty: number) => {
        if (!materialId || !Number.isFinite(qty) || qty === 0) return;
        inTransitByMaterial.set(materialId, normalizeNumber((inTransitByMaterial.get(materialId) ?? 0) + qty));
      };

      // Found live 2026-09-01: a CSN's receiving company is NOT uniformly one
      // column. A plain vendor-PO CSN (sto_id null) has company_id ==
      // consignee_company_id == the receiving company. An STO-linked CSN
      // (sto_id set -- an inter-company transfer routed through the same
      // gate/CSN tracking mechanism) has company_id == the SENDING company and
      // consignee_company_id is null; its real receiving company only exists on
      // stock_transfer_order.receiving_company_id. No company filter is pushed
      // into this query for that reason -- TRN-status rows are always few
      // (dev: 3 total) -- receiving company is resolved and filtered in JS below.
      let csnRows: JsonRecord[];
      let ptoRows: JsonRecord[];
      try {
        [csnRows, ptoRows] = await Promise.all([
          fetchInChunks<JsonRecord>(pathAMaterialIds, (idChunk) =>
            serviceRoleClient
              .schema("erp_procurement")
              .from("consignment_note")
              .select("material_id, dispatch_qty, company_id, consignee_company_id, sto_id")
              .eq("status", "TRN")
              .not("is_mother_csn", "is", true)
              .in("material_id", idChunk)),
          fetchInChunks<JsonRecord>(pathAMaterialIds, (idChunk) =>
            serviceRoleClient
              .schema("erp_procurement")
              .from("plant_transfer_order")
              .select("material_id, transfer_qty")
              .eq("target_company_id", companyId)
              .eq("status", "IN_TRANSIT")
              .in("material_id", idChunk)),
        ]);
      } catch {
        return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
      }

      const stoIds = [...new Set(csnRows.map((row) => toTrimmedString(row.sto_id)).filter(Boolean))];
      const stoReceivingCompanyMap = new Map<string, string>();
      if (stoIds.length > 0) {
        let stoRows: JsonRecord[];
        try {
          stoRows = await fetchInChunks<JsonRecord>(stoIds, (idChunk) =>
            serviceRoleClient
              .schema("erp_procurement")
              .from("stock_transfer_order")
              .select("id, receiving_company_id")
              .in("id", idChunk));
        } catch {
          return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
        }
        for (const sto of stoRows) {
          stoReceivingCompanyMap.set(toTrimmedString(sto.id), toTrimmedString(sto.receiving_company_id));
        }
      }

      for (const csn of csnRows) {
        const stoId = toTrimmedString(csn.sto_id);
        const receivingCompanyId = stoId
          ? stoReceivingCompanyMap.get(stoId) || ""
          : toTrimmedString(csn.consignee_company_id) || toTrimmedString(csn.company_id);
        if (receivingCompanyId !== companyId) continue;
        addInTransit(toTrimmedString(csn.material_id), Number(csn.dispatch_qty ?? 0));
      }
      for (const pto of ptoRows) addInTransit(toTrimmedString(pto.material_id), Number(pto.transfer_qty ?? 0));

      const inTransitMaterialIds = [...inTransitByMaterial.keys()].filter((id) => Math.abs(inTransitByMaterial.get(id) ?? 0) > 0.000001);
      if (inTransitMaterialIds.length > 0) {
        const placementByMaterial = new Map<string, string>();

        let p101Rows: JsonRecord[];
        try {
          p101Rows = await fetchInChunks<JsonRecord>(inTransitMaterialIds, (idChunk) =>
            serviceRoleClient
              .schema("erp_inventory")
              .from("stock_ledger")
              .select("material_id, storage_location_id, ledger_seq")
              .eq("company_id", companyId)
              .eq("movement_type_code", "P101")
              .eq("direction", "IN")
              .in("material_id", idChunk)
              .order("ledger_seq", { ascending: false }));
        } catch {
          return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
        }
        // Rows arrive most-recent-first per the ORDER BY above; keeping only the
        // first hit per material_id keeps the single most recent P101 location.
        for (const p101 of p101Rows) {
          const materialId = toTrimmedString(p101.material_id);
          if (!materialId || placementByMaterial.has(materialId)) continue;
          const slocId = toTrimmedString(p101.storage_location_id);
          if (slocId) placementByMaterial.set(materialId, slocId);
        }

        const unresolvedMaterialIds = inTransitMaterialIds.filter((id) => !placementByMaterial.has(id));
        if (unresolvedMaterialIds.length > 0) {
          let unrestrictedRows: JsonRecord[];
          try {
            unrestrictedRows = await fetchInChunks<JsonRecord>(unresolvedMaterialIds, (idChunk) =>
              serviceRoleClient
                .schema("erp_inventory")
                .from("stock_snapshot")
                .select("material_id, storage_location_id, quantity")
                .eq("company_id", companyId)
                .eq("stock_type_code", "UNRESTRICTED")
                .is("batch_id", null)
                .in("material_id", idChunk)
                .order("quantity", { ascending: false }));
          } catch {
            return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
          }
          for (const snap of unrestrictedRows) {
            const materialId = toTrimmedString(snap.material_id);
            if (!materialId || placementByMaterial.has(materialId)) continue;
            const slocId = toTrimmedString(snap.storage_location_id);
            if (slocId) placementByMaterial.set(materialId, slocId);
          }
        }

        for (const materialId of inTransitMaterialIds) {
          const material = materialMap.get(materialId);
          if (!material) continue;
          const row = getOrCreateRow(initializeCurrentStockDraftRow({
            company_id: companyId,
            material_id: materialId,
            storage_location_id: placementByMaterial.get(materialId) ?? "",
            batch_number: null,
            packing_po_number: null,
            base_uom_code: material.base_uom_code || "",
            material_type: material.material_type,
            path_kind: "A",
          }));
          appendStockTypeQuantity(row, "IN_TRANSIT", inTransitByMaterial.get(materialId) ?? 0);
        }
      }
    }

    let rows = [...draftRows.values()];
    if (!showZero) {
      rows = rows.filter((row) => !isZeroBalanceRow(row));
    }

    // Keep the selected company's display code available even when the stock
    // rows are empty: alert-review mode can add a zero-stock group member
    // solely to show its planning context.
    const companyIdsForLookup = [companyId];
    const slocIdsForLookup = [...new Set(rows.map((row) => row.storage_location_id).filter(Boolean))];
    const reportMaterialIds = [...new Set(rows.map((row) => row.material_id).filter(Boolean))];
    const [companyResp, slocResp, packResp, reportUomResp] = await Promise.all([
      companyIdsForLookup.length
        ? serviceRoleClient.schema("erp_master").from("companies").select("id, company_code").in("id", companyIdsForLookup)
        : Promise.resolve({ data: [], error: null }),
      slocIdsForLookup.length
        ? serviceRoleClient.schema("erp_inventory").from("storage_location_master").select("id, code").in("id", slocIdsForLookup)
        : Promise.resolve({ data: [], error: null }),
      packCodes.size > 0
        ? serviceRoleClient.schema("erp_production").from("pack_code_master").select("pack_code, outer_uom_code").in("pack_code", [...packCodes])
        : Promise.resolve({ data: [], error: null }),
      reportMaterialIds.length > 0
        ? serviceRoleClient.schema("erp_master").from("material_uom_conversion")
          .select("material_id, from_uom_code, to_uom_code, conversion_factor, variable_conversion")
          .in("material_id", reportMaterialIds)
          .eq("active", true)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (companyResp.error || slocResp.error || packResp.error || reportUomResp.error) {
      return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
    }
    const companyMap = new Map(((companyResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), toTrimmedString(row.company_code)]));
    const slocMap = new Map(((slocResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), toTrimmedString(row.code)]));
    const packCodeMap = new Map(((packResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.pack_code), toTrimmedString(row.outer_uom_code)]));
    const outerUomCodesByPackCode = new Map<string, Set<string>>();
    for (const rawPack of (packResp.data ?? []) as JsonRecord[]) {
      const packCode = toTrimmedString(rawPack.pack_code);
      const outerUomCode = toTrimmedString(rawPack.outer_uom_code);
      if (!packCode || !outerUomCode) continue;
      const outerUomCodes = outerUomCodesByPackCode.get(packCode) ?? new Set<string>();
      outerUomCodes.add(outerUomCode);
      outerUomCodesByPackCode.set(packCode, outerUomCodes);
    }
    const fgPathAMaterialIds = new Set(
      rows.filter((row) => row.path_kind === "A" && row.material_type === "FG").map((row) => row.material_id),
    );
    const { optionsByMaterialId: uomOptionsByMaterialId, defaultUomByMaterialId } = buildMaterialUomOptions({
      materialMap,
      conversionRows: (reportUomResp.data ?? []) as JsonRecord[],
      outerUomsByPackCode: outerUomCodesByPackCode,
      outerDefaultMaterialIds: fgPathAMaterialIds,
      legacyMtrNosDefault: true,
    });

    const pathAReservationMap = new Map<string, number>();
    const pathARows = rows.filter((row) => row.path_kind === "A");
    if (pathARows.length > 0) {
      // material_id list scales with distinct materials in the current-stock result set --
      // chunked for the same reason as the IN02/PR24 fix (see _shared/chunkedIn.ts).
      const pathACompanyIds = [...new Set(pathARows.map((row) => row.company_id))];
      const pathAMaterialIds = [...new Set(pathARows.map((row) => row.material_id))];
      const pathASlocIds = [...new Set(pathARows.map((row) => row.storage_location_id).filter(Boolean))];
      let reservationRows: JsonRecord[];
      try {
        reservationRows = await fetchInChunks<JsonRecord>(pathAMaterialIds, (materialChunk) => {
          let q = serviceRoleClient
            .schema("erp_production")
            .from("reservation_document")
            .select("company_id, material_id, storage_location_id, balance_qty")
            .eq("status", "OPEN")
            .in("company_id", pathACompanyIds)
            .in("material_id", materialChunk);
          if (pathASlocIds.length > 0) q = q.in("storage_location_id", pathASlocIds);
          return q;
        });
      } catch {
        return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
      }
      for (const reservation of reservationRows) {
        const key = [
          toTrimmedString(reservation.company_id),
          toTrimmedString(reservation.material_id),
          toTrimmedString(reservation.storage_location_id),
        ].join("__");
        pathAReservationMap.set(key, normalizeNumber((pathAReservationMap.get(key) ?? 0) + Number(reservation.balance_qty ?? 0)));
      }
    }

    const pathBCReservationMap = new Map<string, number>();
    const pathBCRows = rows.filter((row) => row.path_kind !== "A");
    if (pathBCRows.length > 0) {
      // Same chunking rationale as the Path A block above.
      const pathBCCompanyIds = [...new Set(pathBCRows.map((row) => row.company_id))];
      const pathBCMaterialIds = [...new Set(pathBCRows.map((row) => row.material_id))];
      const pathBCSlocIds = [...new Set(pathBCRows.map((row) => row.storage_location_id).filter(Boolean))];
      const pathBCBatches = [...new Set(pathBCRows.map((row) => row.batch_number).filter(Boolean))] as string[];
      let reservationRows: JsonRecord[];
      try {
        reservationRows = await fetchInChunks<JsonRecord>(pathBCMaterialIds, (materialChunk) => {
          let q = serviceRoleClient
            .schema("erp_production")
            .from("reservation_document")
            .select("company_id, material_id, storage_location_id, batch_number, balance_qty")
            .eq("status", "OPEN")
            .in("company_id", pathBCCompanyIds)
            .in("material_id", materialChunk);
          if (pathBCSlocIds.length > 0) q = q.in("storage_location_id", pathBCSlocIds);
          if (pathBCBatches.length > 0) q = q.in("batch_number", pathBCBatches);
          return q;
        });
      } catch {
        return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
      }
      for (const reservation of reservationRows) {
        const key = [
          toTrimmedString(reservation.company_id),
          toTrimmedString(reservation.material_id),
          toTrimmedString(reservation.storage_location_id),
          toTrimmedString(reservation.batch_number),
        ].join("__");
        pathBCReservationMap.set(key, normalizeNumber((pathBCReservationMap.get(key) ?? 0) + Number(reservation.balance_qty ?? 0)));
      }
    }

    // IN03 is a live stock snapshot, so it can surface the current planning
    // month's material + SLoc status without turning a historical report into
    // a moving target. The helper is read-only and returns an empty map for a
    // company without an existing PO11 plan.
    // Planning colour is an enhancement to IN03, never a reason to withhold
    // the stock report. If PO11's read-only lookup is temporarily unavailable,
    // return the stock normally without alert dots and record the cause for
    // diagnosis.
    let planningStatusByMaterialLocation = new Map<string, ProcurementPlanningStockCoverage>();
    try {
      planningStatusByMaterialLocation = await getCurrentProcurementPlanningStatusByLocation(companyId);
    } catch (planningStatusError) {
      console.error("CURRENT_STOCK_PLANNING_STATUS_FAILED", {
        request_id: ctx.request_id,
        company_id: companyId,
        error: planningStatusError instanceof Error ? planningStatusError.message : "UNKNOWN",
      });
    }

    const responseRows = rows.map((row) => {
      const material = materialMap.get(row.material_id);
      const companyCode = companyMap.get(row.company_id) ?? "";
      const slocCode = slocMap.get(row.storage_location_id) ?? "";
      const documentName = toTrimmedString(material?.document_name);
      // "Material" is the material-master name/code (matches resolveMaterialLabel's
      // rule, used elsewhere in this file) -- document name is the separate
      // commercial-description column above and must never replace it.
      const materialLabel = toTrimmedString(material?.material_name)
        || toTrimmedString(material?.external_code)
        || toTrimmedString(material?.pace_code);
      const reservedBaseQty = row.path_kind === "A"
        ? pathAReservationMap.get([row.company_id, row.material_id, row.storage_location_id].join("__")) ?? 0
        : pathBCReservationMap.get([row.company_id, row.material_id, row.storage_location_id, row.batch_number ?? ""].join("__")) ?? 0;
      // Base units throughout; the screen converts (see buildMaterialUomOptions). A Packing-PO FG row
      // (path C) is scoped to ONE Packing PO, so its outer unit uses that PO's own fill size.
      const baseUomCode = row.base_uom_code || toTrimmedString(material?.base_uom_code);
      let uomOptions: UomOption[];
      let defaultUomCode: string;
      if (row.path_kind === "C") {
        uomOptions = [{ kind: "BASE", uom_code: baseUomCode, factor: 1 }];
        defaultUomCode = baseUomCode;
        const outerUomCode = packCodeMap.get(toTrimmedString(material?.pack_code));
        const fillQty = Number(row.fill_qty_per_pack ?? 0);
        if (outerUomCode && Number.isFinite(fillQty) && fillQty > 0) {
          uomOptions.push({ kind: "OUTER", uom_code: outerUomCode, factor: fillQty });
          defaultUomCode = outerUomCode;
        }
      } else {
        uomOptions = uomOptionsByMaterialId.get(row.material_id) ?? [{ kind: "BASE", uom_code: baseUomCode, factor: 1 }];
        defaultUomCode = defaultUomByMaterialId.get(row.material_id) || baseUomCode;
      }
      const unrestrictedQty = normalizeNumber(row.unrestricted_qty);
      const qiQty = normalizeNumber(row.qi_qty);
      const blockedQty = normalizeNumber(row.blocked_qty);
      const intransitQty = normalizeNumber(row.intransit_qty);
      const reservedQty = normalizeNumber(reservedBaseQty);
      const planningCoverage = planningStatusByMaterialLocation.get(`${row.material_id}::${row.storage_location_id}`);
      const planning_status = planningCoverage?.status ?? "NORMAL";

      return {
        row_key: [
          companyCode,
          material?.pace_code ?? row.material_id,
          slocCode,
          row.batch_number ?? "",
          row.packing_po_number ?? "",
          row.path_kind,
        ].join("__"),
        material_id: row.material_id,
        company_code: companyCode,
        material_type: material?.material_type ?? row.material_type,
        material_label: materialLabel,
        external_code: toTrimmedString(material?.external_code),
        document_name: documentName,
        uom_code: baseUomCode,
        base_uom_code: baseUomCode,
        default_uom_code: defaultUomCode,
        uom_options: uomOptions,
        storage_location_code: slocCode,
        batch_number: row.batch_number,
        packing_po_number: row.packing_po_number,
        unrestricted_qty: unrestrictedQty,
        reserved_qty: reservedQty,
        net_available_qty: normalizeNumber(unrestrictedQty - reservedQty),
        qi_qty: qiQty,
        blocked_qty: blockedQty,
        intransit_qty: intransitQty,
        planning_status,
        planning_item_group_id: planningCoverage?.planning_item_group_id ?? null,
        planning_item_group_name: planningCoverage?.planning_item_group_name ?? null,
        planning_context_only: false,
      };
    });

    // The ordinary IN03 grid stays a stock report. The Critical /
    // Replenishment review mode, however, must be able to show every member
    // of an alerted Item Group -- including a member with zero current stock
    // and therefore no ordinary IN03 row. These context-only rows remain
    // hidden from the main view and become visible only in that review mode.
    const alertingGroupIds = new Set<string>();
    const firstCoverageByGroupMaterial = new Map<string, {
      material_id: string;
      storage_location_id: string;
      coverage: ProcurementPlanningStockCoverage;
    }>();
    for (const [coverageKey, coverage] of planningStatusByMaterialLocation) {
      const groupId = coverage.planning_item_group_id;
      if (!groupId) continue;
      if (coverage.status === "WARNING" || coverage.status === "CRITICAL") {
        alertingGroupIds.add(groupId);
      }
      const [materialId, storageLocationId] = coverageKey.split("::");
      const memberKey = `${groupId}::${materialId}`;
      if (!firstCoverageByGroupMaterial.has(memberKey)) {
        firstCoverageByGroupMaterial.set(memberKey, {
          material_id: materialId,
          storage_location_id: storageLocationId,
          coverage,
        });
      }
    }
    const missingContextMaterialIds = [...new Set(
      [...firstCoverageByGroupMaterial.values()]
        .map((member) => member.material_id)
        .filter((materialId) => !materialMap.has(materialId)),
    )];
    const missingContextSlocIds = [...new Set(
      [...firstCoverageByGroupMaterial.values()]
        .map((member) => member.storage_location_id)
        .filter((storageLocationId) => storageLocationId && !slocMap.has(storageLocationId)),
    )];
    const [contextMaterialResp, contextSlocResp] = await Promise.all([
      missingContextMaterialIds.length > 0
        ? serviceRoleClient
          .schema("erp_master")
          .from("material_master")
          .select("id, pace_code, external_code, material_name, document_name, material_type, base_uom_code, pack_code")
          .in("id", missingContextMaterialIds)
        : Promise.resolve({ data: [], error: null }),
      missingContextSlocIds.length > 0
        ? serviceRoleClient
          .schema("erp_inventory")
          .from("storage_location_master")
          .select("id, code")
          .in("id", missingContextSlocIds)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (contextMaterialResp.error || contextSlocResp.error) {
      return reportErrorResponse(req, ctx, "CURRENT_STOCK_FETCH_FAILED", 500, "Unable to fetch current stock.");
    }
    for (const rawMaterial of (contextMaterialResp.data ?? []) as JsonRecord[]) {
      const material = rawMaterial as unknown as CurrentStockMaterialRow;
      materialMap.set(material.id, material);
    }
    for (const rawSloc of (contextSlocResp.data ?? []) as JsonRecord[]) {
      slocMap.set(toTrimmedString(rawSloc.id), toTrimmedString(rawSloc.code));
    }
    const representedGroupMaterials = new Set(
      responseRows
        .filter((row) => row.planning_item_group_id)
        .map((row) => `${row.planning_item_group_id}::${row.material_id}`),
    );
    const companyCode = companyMap.get(companyId) ?? "";
    for (const [memberKey, member] of firstCoverageByGroupMaterial) {
      if (!alertingGroupIds.has(member.coverage.planning_item_group_id || "") || representedGroupMaterials.has(memberKey)) {
        continue;
      }
      const material = materialMap.get(member.material_id);
      if (!material) continue;
      const documentName = toTrimmedString(material.document_name);
      const materialLabel = toTrimmedString(material.material_name)
        || toTrimmedString(material.external_code)
        || toTrimmedString(material.pace_code);
      responseRows.push({
        row_key: [companyCode, material.pace_code ?? member.material_id, member.storage_location_id, "PLANNING_GROUP_CONTEXT"].join("__"),
        material_id: member.material_id,
        company_code: companyCode,
        material_type: material.material_type,
        material_label: materialLabel,
        external_code: toTrimmedString(material.external_code),
        document_name: documentName,
        uom_code: material.base_uom_code,
        base_uom_code: material.base_uom_code,
        default_uom_code: material.base_uom_code,
        uom_options: [{ kind: "BASE" as const, uom_code: material.base_uom_code, factor: 1 }],
        storage_location_code: slocMap.get(member.storage_location_id) ?? "—",
        batch_number: null,
        packing_po_number: null,
        unrestricted_qty: 0,
        reserved_qty: 0,
        net_available_qty: 0,
        qi_qty: 0,
        blocked_qty: 0,
        intransit_qty: 0,
        planning_status: member.coverage.status,
        planning_item_group_id: member.coverage.planning_item_group_id,
        planning_item_group_name: member.coverage.planning_item_group_name,
        planning_context_only: true,
      });
    }

    responseRows.sort((left, right) =>
      String(left.company_code).localeCompare(String(right.company_code))
      || String(left.material_type).localeCompare(String(right.material_type))
      || String(left.material_label).localeCompare(String(right.material_label))
      || String(left.storage_location_code).localeCompare(String(right.storage_location_code))
      || String(left.batch_number ?? "").localeCompare(String(right.batch_number ?? ""))
      || String(left.packing_po_number ?? "").localeCompare(String(right.packing_po_number ?? ""))
    );

    return okResponse(
      {
        data: responseRows,
        total: responseRows.length,
      },
      ctx.request_id,
      req,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "CURRENT_STOCK_FETCH_FAILED";
    return reportErrorResponse(req, ctx, code, companyErrorStatus(code) ?? 500, "Unable to fetch current stock.");
  }
}

// §138.8 — IN03 "Machine wise stock" drawer (business owner, 2026-09-22). Same
// filter criteria as the main Current Stock search above, but aggregates
// erp_production.machine_stock_log into a CURRENT balance per (material,
// storage_location, machine) instead of reading stock_snapshot -- there is
// no date range here (IN03 is a point-in-time snapshot, not a movement log,
// unlike IN02's drawer). machine_stock_log only ever exists for MTS
// machine-tracked locations, so this naturally returns only machine-tracked
// rows with no extra filter needed. Only the Unrestricted-equivalent qty
// splits by machine (business owner confirmed, 2026-09-22) -- shop-floor
// staged RM/PM is always Unrestricted by nature (QI/Blocked material is
// never staged at a machine), so machine_stock_log's own balance already
// IS that qty; Reserved/QI/Blocked/Net Available have no machine dimension
// and are intentionally not shown here at all.
export async function getCurrentStockMachineWiseHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const requestedMaterialIds = parseMultiValueParams(url, "material_ids", "material_id");
    const materialTypes = parseMultiValueParams(url, "material_types", undefined, (value) => value.toUpperCase());
    const storageLocationIds = parseMultiValueParams(url, "storage_location_ids");
    const batchNumbers = parseMultiValueParams(url, "batch_numbers");
    const showZero = parseBooleanFlag(url.searchParams.get("show_zero"));
    const companyId = await resolveMandatorySingleCompanyId(ctx, companyIds);
    const mtsStorageLocationIds = await getMtsMachineStorageLocationIds(companyId);
    if (mtsStorageLocationIds.size === 0) {
      return okResponse({ data: [], total: 0 }, ctx.request_id, req);
    }
    const effectiveStorageLocationIds = storageLocationIds.length > 0
      ? storageLocationIds.filter((id) => mtsStorageLocationIds.has(id))
      : [...mtsStorageLocationIds];
    if (effectiveStorageLocationIds.length === 0) {
      return okResponse({ data: [], total: 0 }, ctx.request_id, req);
    }

    // Limit the report to explicit MTS-mapped locations, then resolve the
    // selected material types because machine_stock_log has no material_type
    // column. This keeps the drawer aligned with IN03's MTS scope and filters.
    // SFG and INT are never machine-wise stock here (business owner, 2026-10-07):
    // only the RM/PM staged at a machine (and FG) belong in this drawer, so those
    // two types are not even selectable -- a filter asking for them returns nothing.
    const MACHINE_WISE_MATERIAL_TYPES = ["RM", "PM", "FG"];
    const requestedMaterialTypes = materialTypes.length
      ? materialTypes.filter((value) => MACHINE_WISE_MATERIAL_TYPES.includes(value))
      : MACHINE_WISE_MATERIAL_TYPES;
    if (requestedMaterialTypes.length === 0) {
      return okResponse({ data: [], total: 0 }, ctx.request_id, req);
    }
    let materialIds = requestedMaterialIds;
    try {
      let typeMaterialQuery = serviceRoleClient
        .schema("erp_master")
        .from("material_master")
        .select("id");
      if (requestedMaterialTypes.length > 0) {
        typeMaterialQuery = typeMaterialQuery.in("material_type", requestedMaterialTypes);
      }
      const { data: typeMaterials, error: typeError } = await typeMaterialQuery;
      if (typeError) {
        return reportErrorResponse(req, ctx, "CURRENT_STOCK_MACHINE_WISE_FETCH_FAILED", 500, "Unable to fetch machine-wise current stock.");
      }
      const typeMaterialIds = new Set(((typeMaterials ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.id)));
      materialIds = requestedMaterialIds.length > 0
        ? requestedMaterialIds.filter((id) => typeMaterialIds.has(id))
        : [...typeMaterialIds];
      if (materialIds.length === 0) {
        return okResponse({ data: [], total: 0 }, ctx.request_id, req);
      }
    } catch {
      return reportErrorResponse(req, ctx, "CURRENT_STOCK_MACHINE_WISE_FETCH_FAILED", 500, "Unable to fetch machine-wise current stock.");
    }

    let logData: JsonRecord[];
    try {
      logData = await fetchAllRows<JsonRecord>((from, to) => {
        let query = serviceRoleClient
          .schema("erp_production")
          .from("machine_stock_log")
          .select("storage_location_id, material_id, machine_id, batch_number, qty, direction")
          .eq("company_id", companyId)
          .in("storage_location_id", effectiveStorageLocationIds)
          .order("id", { ascending: true })
          .range(from, to);
        if (batchNumbers.length > 0) query = query.in("batch_number", batchNumbers);
        return query;
      });
    } catch {
      return reportErrorResponse(req, ctx, "CURRENT_STOCK_MACHINE_WISE_FETCH_FAILED", 500, "Unable to fetch machine-wise current stock.");
    }

    // machine_stock_log is MTS-location-only and deliberately small, whereas
    // material_master may contain hundreds of allowed IDs. Sending the full
    // material universe in PostgREST's `material_id=in.(...)` makes the GET
    // URL exceed the gateway limit (observed on IN03 for CMP005), turning an
    // otherwise valid empty/result query into a 400. Keep the location query
    // bounded and apply the resolved material-type scope in memory instead.
    const allowedMaterialIds = new Set(materialIds);
    const scopedLogData = logData.filter((row) => allowedMaterialIds.has(toTrimmedString(row.material_id)));

    type BalanceAgg = {
      materialId: string;
      storageLocationId: string;
      machineId: string | null;
      batchNumber: string | null;
      qty: number;
    };
    const balances = new Map<string, BalanceAgg>();
    for (const row of scopedLogData) {
      const materialId = toTrimmedString(row.material_id);
      const storageLocationId = toTrimmedString(row.storage_location_id);
      const machineId = toTrimmedString(row.machine_id) || null;
      const batchNumber = toTrimmedString(row.batch_number) || null;
      const key = [materialId, storageLocationId, machineId ?? "", batchNumber ?? ""].join("__");
      const sign = toTrimmedString(row.direction).toUpperCase() === "OUT" ? -1 : 1;
      const qty = Number(row.qty ?? 0) * sign;
      const existing = balances.get(key);
      if (existing) {
        existing.qty = Number((existing.qty + qty).toFixed(6));
      } else {
        balances.set(key, { materialId, storageLocationId, machineId, batchNumber, qty: Number(qty.toFixed(6)) });
      }
    }

    const balanceRows = [...balances.values()].filter((row) => showZero || Math.abs(row.qty) > 0.0000005);
    if (balanceRows.length === 0) {
      return okResponse({ data: [], total: 0 }, ctx.request_id, req);
    }

    const materialIdsForLookup = [...new Set(balanceRows.map((row) => row.materialId).filter(Boolean))];
    const slocIdsForLookup = [...new Set(balanceRows.map((row) => row.storageLocationId).filter(Boolean))];
    const machineIdsForLookup = [...new Set(balanceRows.map((row) => row.machineId).filter((id): id is string => Boolean(id)))];

    let materialRows: JsonRecord[];
    let slocRows: JsonRecord[];
    let machineRows: JsonRecord[];
    try {
      [materialRows, slocRows, machineRows] = await Promise.all([
        fetchInChunks<JsonRecord>(materialIdsForLookup, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("material_master")
            .select("id, pace_code, external_code, material_name, document_name, material_type, base_uom_code")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(slocIdsForLookup, (idChunk) =>
          serviceRoleClient.schema("erp_inventory").from("storage_location_master")
            .select("id, code").in("id", idChunk)),
        fetchInChunks<JsonRecord>(machineIdsForLookup, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("machine_master")
            .select("id, machine_code, machine_name").in("id", idChunk)),
      ]);
    } catch {
      return reportErrorResponse(req, ctx, "CURRENT_STOCK_MACHINE_WISE_ENRICH_FAILED", 500, "Unable to fetch machine-wise current stock.");
    }
    const materialMap = new Map(materialRows.map((row) => [toTrimmedString(row.id), row]));
    const slocMap = new Map(slocRows.map((row) => [toTrimmedString(row.id), row]));
    const machineMap = new Map(machineRows.map((row) => [toTrimmedString(row.id), row]));

    const rows = balanceRows.map((row) => {
      const material = materialMap.get(row.materialId);
      const sloc = slocMap.get(row.storageLocationId);
      const machine = row.machineId ? machineMap.get(row.machineId) : null;
      return {
        material_id: row.materialId,
        storage_location_id: row.storageLocationId,
        machine_id: row.machineId,
        material_name: material?.material_name ?? null,
        document_name: material?.document_name ?? null,
        pace_code: material?.pace_code ?? null,
        external_code: material?.external_code ?? null,
        material_type: material?.material_type ?? null,
        base_uom_code: material?.base_uom_code ?? null,
        storage_location_code: toTrimmedString(sloc?.code) || null,
        machine_code: machine?.machine_code ?? null,
        machine_name: machine?.machine_name ?? null,
        machine_label: machine
          ? [toTrimmedString(machine.machine_code), toTrimmedString(machine.machine_name)].filter(Boolean).join(" - ")
          : "Unassigned",
        batch_number: row.batchNumber,
        unrestricted_qty: row.qty,
      };
    });
    rows.sort((a, b) =>
      String(a.material_name ?? "").localeCompare(String(b.material_name ?? ""))
      || String(a.storage_location_code ?? "").localeCompare(String(b.storage_location_code ?? ""))
      || String(a.machine_label ?? "").localeCompare(String(b.machine_label ?? "")));

    return okResponse({ data: rows, total: rows.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "CURRENT_STOCK_MACHINE_WISE_FAILED";
    return reportErrorResponse(req, ctx, code, companyErrorStatus(code) ?? 500, "Unable to fetch machine-wise current stock.");
  }
}

export async function searchCurrentStockBatchNumbersHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const q = toTrimmedString(url.searchParams.get("q"));
    const companyScopeIds = await resolveCompanyScopeList(ctx, parseMultiValueParams(url, "company_ids", "company_id"));

    let query = serviceRoleClient
      .schema("erp_inventory")
      .from("stock_ledger")
      .select("batch_number")
      .not("batch_number", "is", null)
      .order("batch_number", { ascending: true })
      .limit(50);
    if (companyScopeIds) {
      query = query.in("company_id", companyScopeIds);
    }
    if (q) {
      query = (query as unknown as { ilike: (column: string, value: string) => typeof query })
        .ilike("batch_number", `${q}%`);
    }
    const { data, error } = await query;
    if (error) {
      return reportErrorResponse(req, ctx, "CURRENT_STOCK_BATCH_SEARCH_FAILED", 500, "Unable to search batch numbers.");
    }
    const values = [...new Set(((data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.batch_number)).filter(Boolean))]
      .slice(0, 50)
      .map((value) => ({ value, label: value }));
    return okResponse({ data: values, total: values.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "CURRENT_STOCK_BATCH_SEARCH_FAILED";
    return reportErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, "Unable to search batch numbers.");
  }
}

export async function searchCurrentStockPackingPoNumbersHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const q = toTrimmedString(url.searchParams.get("q"));
    const companyScopeIds = await resolveCompanyScopeList(ctx, parseMultiValueParams(url, "company_ids", "company_id"));

    let query = serviceRoleClient
      .schema("erp_production")
      .from("packing_order")
      .select("po_number")
      .order("po_number", { ascending: true })
      .limit(50);
    if (companyScopeIds) {
      query = query.in("company_id", companyScopeIds);
    }
    if (q) {
      query = (query as unknown as { ilike: (column: string, value: string) => typeof query })
        .ilike("po_number", `${q}%`);
    }
    const { data, error } = await query;
    if (error) {
      return reportErrorResponse(req, ctx, "CURRENT_STOCK_PO_SEARCH_FAILED", 500, "Unable to search packing PO numbers.");
    }
    const values = [...new Set(((data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.po_number)).filter(Boolean))]
      .slice(0, 50)
      .map((value) => ({ value, label: value }));
    return okResponse({ data: values, total: values.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "CURRENT_STOCK_PO_SEARCH_FAILED";
    return reportErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, "Unable to search packing PO numbers.");
  }
}

export async function searchStockLedgerBatchNumbersHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const q = toTrimmedString(url.searchParams.get("q"));
    const companyScopeIds = await resolveCompanyScopeList(ctx, parseMultiValueParams(url, "company_ids", "company_id"));
    return await searchDistinctTextValues({
      schema: "erp_inventory",
      table: "stock_ledger",
      column: "batch_number",
      q,
      companyScopeIds,
      req,
      ctx,
      failureCode: "STOCK_LEDGER_BATCH_SEARCH_FAILED",
      failureMessage: "Unable to search batch numbers.",
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : "STOCK_LEDGER_BATCH_SEARCH_FAILED";
    return reportErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, "Unable to search batch numbers.");
  }
}

export async function searchStockLedgerPackingPoNumbersHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const q = toTrimmedString(url.searchParams.get("q"));
    const companyScopeIds = await resolveCompanyScopeList(ctx, parseMultiValueParams(url, "company_ids", "company_id"));
    return await searchDistinctTextValues({
      schema: "erp_production",
      table: "packing_order",
      column: "po_number",
      q,
      companyScopeIds,
      req,
      ctx,
      failureCode: "STOCK_LEDGER_PO_SEARCH_FAILED",
      failureMessage: "Unable to search packing PO numbers.",
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : "STOCK_LEDGER_PO_SEARCH_FAILED";
    return reportErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, "Unable to search packing PO numbers.");
  }
}

export async function listStockLedgerMovementTypesHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const { data, error } = await serviceRoleClient
      .schema("erp_inventory")
      .from("movement_type_master")
      .select("code, name")
      .eq("active", true)
      .order("code", { ascending: true });
    if (error) {
      return reportErrorResponse(req, ctx, "STOCK_LEDGER_MOVEMENT_TYPES_FAILED", 500, "Unable to fetch movement types.");
    }
    const rows = ((data ?? []) as JsonRecord[]).map((row) => {
      const code = toTrimmedString(row.code).toUpperCase();
      const name = toTrimmedString(row.name);
      return { value: code, label: name ? `${code} — ${name}` : code };
    });
    return okResponse({ data: rows, total: rows.length }, ctx.request_id, req);
  } catch {
    return reportErrorResponse(req, ctx, "STOCK_LEDGER_MOVEMENT_TYPES_FAILED", 500, "Unable to fetch movement types.");
  }
}

export async function getStockValuationHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);

    const url = new URL(req.url);
    const materialId = toTrimmedString(url.searchParams.get("material_id"));

    const { companyId, allowedCompanyIds } = await resolveCompanyScope(
      ctx,
      url.searchParams.get("company_id") ?? "",
    );

    let query = serviceRoleClient
      .schema("erp_inventory")
      .from("stock_snapshot")
      .select("material_id, company_id, base_uom_code, quantity, value")
      .gt("quantity", 0);

    if (companyId) {
      query = query.eq("company_id", companyId);
    } else if (allowedCompanyIds) {
      query = query.in("company_id", allowedCompanyIds);
    }
    if (materialId) {
      query = query.eq("material_id", materialId);
    }

    const { data, error } = await query;
    if (error) {
      return reportErrorResponse(
        req,
        ctx,
        "STOCK_VALUATION_FETCH_FAILED",
        500,
        "Unable to fetch stock valuation.",
      );
    }

    const aggMap = new Map<string, ValuationRow>();
    for (const rawRow of data ?? []) {
      const row = rawRow as JsonRecord;
      const rowMaterialId = String(row.material_id);
      const rowCompanyId = String(row.company_id);
      const key = `${rowMaterialId}__${rowCompanyId}`;
      if (!aggMap.has(key)) {
        aggMap.set(key, {
          material_id: rowMaterialId,
          company_id: rowCompanyId,
          base_uom_code: String(row.base_uom_code),
          total_qty: 0,
          total_value: 0,
          weighted_avg_rate: 0,
        });
      }
      const agg = aggMap.get(key);
      if (!agg) continue;
      agg.total_qty += Number(row.quantity);
      agg.total_value += Number(row.value);
    }

    const result: ValuationRow[] = [];
    for (const agg of aggMap.values()) {
      agg.total_qty = normalizeNumber(agg.total_qty);
      agg.total_value = normalizeNumber(agg.total_value, 2);
      agg.weighted_avg_rate = agg.total_qty > 0
        ? normalizeNumber(agg.total_value / agg.total_qty)
        : 0;
      result.push(agg);
    }

    result.sort(
      (left, right) =>
        left.material_id.localeCompare(right.material_id)
        || left.company_id.localeCompare(right.company_id),
    );

    const grandTotalValue = Math.round(
      result.reduce((sum, row) => sum + Number(row.total_value), 0) * 100,
    ) / 100;

    return okResponse(
      {
        data: result,
        total: result.length,
        grand_total_value: grandTotalValue,
      },
      ctx.request_id,
      req,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "STOCK_VALUATION_FETCH_FAILED";
    return reportErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, "Unable to fetch stock valuation.");
  }
}

// IN12 — Reservation List, SAP MB25-equivalent (feasibility §125). Feeds IN13
// (Stock Status Change)'s "affected reservations" warning. Material column is
// name-only (resolveMaterialLabel, no pace_code prefix) to match IN03, not
// IN02's old combined format — see §125 for the found inconsistency.
const RESERVATION_SOURCE_TYPE_LABELS: Record<string, string> = {
  PROCESS_PO: "Process PO",
  PACKING_PO: "Packing PO",
  SALES_ORDER: "Sales order",
  STO: "STO",
  LOCATION_TRANSFER: "Location transfer",
};

type ReservationRow = {
  id: string;
  reservation_number: string;
  source_type: string;
  source_id: string;
  source_line_id: string;
  company_id: string;
  material_id: string;
  storage_location_id: string;
  batch_number: string | null;
  required_qty: number;
  uom_code: string;
  required_by_date: string | null;
  issued_qty: number;
  balance_qty: number;
  status: string;
  created_by: string;
  created_at: string | null;
};

export async function listReservationsHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);

    const url = new URL(req.url);
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));
    const dateRangeState = validateRequiredDateRange(dateFrom, dateTo);
    if (dateRangeState === "MISSING") {
      return reportErrorResponse(req, ctx, "RESERVATION_LIST_DATE_RANGE_REQUIRED", 400, "date_from and date_to are required.");
    }
    if (dateRangeState === "INVALID") {
      return reportErrorResponse(req, ctx, "RESERVATION_LIST_DATE_RANGE_INVALID", 400, "date_from/date_to are invalid.");
    }
    if (dateRangeState === "TOO_WIDE") {
      return reportErrorResponse(req, ctx, "RESERVATION_LIST_DATE_RANGE_TOO_WIDE", 400, "Date range cannot exceed 365 days.");
    }

    const companyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const materialIds = parseMultiValueParams(url, "material_ids", "material_id");
    const storageLocationIds = parseMultiValueParams(url, "storage_location_ids", "storage_location_id");
    const batchNumbers = parseMultiValueParams(url, "batch_numbers", "batch_number");
    const sourceTypes = parseMultiValueParams(url, "source_types", "source_type", (value) => value.toUpperCase());
    const statuses = parseMultiValueParams(url, "statuses", "status", (value) => value.toUpperCase());
    const companyId = await resolveMandatorySingleCompanyId(ctx, companyIds);

    let query = serviceRoleClient
      .schema("erp_production")
      .from("reservation_document")
      .select("id, reservation_number, source_type, source_id, source_line_id, company_id, material_id, storage_location_id, batch_number, required_qty, uom_code, required_by_date, issued_qty, balance_qty, status, created_by, created_at")
      .eq("company_id", companyId)
      .order("created_at", { ascending: false });
    query = (query as unknown as { gte: (column: string, value: string) => typeof query }).gte("created_at", dateFrom);
    query = (query as unknown as { lte: (column: string, value: string) => typeof query }).lte("created_at", `${dateTo}T23:59:59.999Z`);

    if (materialIds.length > 0) query = query.in("material_id", materialIds);
    if (storageLocationIds.length > 0) query = query.in("storage_location_id", storageLocationIds);
    if (batchNumbers.length > 0) query = query.in("batch_number", batchNumbers);
    if (sourceTypes.length > 0) query = query.in("source_type", sourceTypes);
    if (statuses.length > 0) query = query.in("status", statuses);

    const { data, error } = await query;
    if (error) {
      return reportErrorResponse(req, ctx, "RESERVATION_LIST_FETCH_FAILED", 500, "Unable to fetch reservation list.");
    }

    const reservationRows = ((data ?? []) as JsonRecord[]).map((row) => ({
      id: toTrimmedString(row.id),
      reservation_number: toTrimmedString(row.reservation_number),
      source_type: toTrimmedString(row.source_type).toUpperCase(),
      source_id: toTrimmedString(row.source_id),
      source_line_id: toTrimmedString(row.source_line_id),
      company_id: toTrimmedString(row.company_id),
      material_id: toTrimmedString(row.material_id),
      storage_location_id: toTrimmedString(row.storage_location_id),
      batch_number: toTrimmedString(row.batch_number) || null,
      required_qty: Number(row.required_qty ?? 0),
      uom_code: toTrimmedString(row.uom_code),
      required_by_date: toTrimmedString(row.required_by_date) || null,
      issued_qty: Number(row.issued_qty ?? 0),
      balance_qty: Number(row.balance_qty ?? 0),
      status: toTrimmedString(row.status).toUpperCase(),
      created_by: toTrimmedString(row.created_by),
      created_at: toTrimmedString(row.created_at) || null,
    } satisfies ReservationRow));

    const materialIdsForLookup = [...new Set(reservationRows.map((row) => row.material_id).filter(Boolean))];
    const slocIdsForLookup = [...new Set(reservationRows.map((row) => row.storage_location_id).filter(Boolean))];
    const userIdsForLookup = [...new Set(reservationRows.map((row) => row.created_by).filter(Boolean))];

    // A transfer reserves only at the source; the destination lives on its request line.
    const transferLineIds = [...new Set(reservationRows
      .filter((row) => row.source_type === "LOCATION_TRANSFER")
      .map((row) => row.source_line_id)
      .filter(Boolean))];
    let transferLineRows: JsonRecord[];
    try {
      transferLineRows = await fetchInChunks<JsonRecord>(transferLineIds, (idChunk) =>
        serviceRoleClient.schema("erp_inventory").from("location_transfer_request_line")
          .select("id, target_storage_location_id").in("id", idChunk));
    } catch {
      return reportErrorResponse(req, ctx, "RESERVATION_LIST_FETCH_FAILED", 500, "Unable to fetch reservation list.");
    }
    const targetSlocByLine = new Map(transferLineRows.map((row) => [toTrimmedString(row.id), toTrimmedString(row.target_storage_location_id)]));
    const allSlocIds = [...new Set([...slocIdsForLookup, ...targetSlocByLine.values()].filter(Boolean))];

    const sourceIdsByType = new Map<string, Set<string>>();
    for (const row of reservationRows) {
      if (!row.source_type || !row.source_id) continue;
      if (!sourceIdsByType.has(row.source_type)) {
        sourceIdsByType.set(row.source_type, new Set<string>());
      }
      sourceIdsByType.get(row.source_type)?.add(row.source_id);
    }

    let materialRows: JsonRecord[];
    let slocRows: JsonRecord[];
    let companyRows: JsonRecord[];
    let userDisplayMap: Map<string, string>;
    try {
      [materialRows, slocRows, companyRows, userDisplayMap] = await Promise.all([
        fetchInChunks<JsonRecord>(materialIdsForLookup, (idChunk) =>
          serviceRoleClient
            .schema("erp_master")
            .from("material_master")
            .select("id, material_name, document_name, external_code")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(allSlocIds, (idChunk) =>
          serviceRoleClient
            .schema("erp_inventory")
            .from("storage_location_master")
            .select("id, code")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>([companyId], (idChunk) =>
          serviceRoleClient
            .schema("erp_master")
            .from("companies")
            .select("id, company_code, company_name")
            .in("id", idChunk)),
        resolveUserDisplayNames(userIdsForLookup),
      ]);
    } catch {
      return reportErrorResponse(req, ctx, "RESERVATION_LIST_FETCH_FAILED", 500, "Unable to fetch reservation list.");
    }

    const materialMap = new Map(materialRows.map((row) => [toTrimmedString(row.id), row]));
    const slocMap = new Map(slocRows.map((row) => [toTrimmedString(row.id), row]));
    const companyMap = new Map(companyRows.map((row) => [toTrimmedString(row.id), row]));

    // Each source_type points at a different table with its own business
    // number column — resolve each type's set of ids independently (they
    // don't depend on each other) and merge into one lookup map, keyed
    // "TYPE:id" since ids aren't guaranteed unique across different tables.
    const sourceDocMap = new Map<string, string>();
    const sourceFetches: Promise<void>[] = [];

    const processPoIds = [...(sourceIdsByType.get("PROCESS_PO") ?? [])];
    if (processPoIds.length > 0) {
      sourceFetches.push((async () => {
        const rows = await fetchInChunks<JsonRecord>(processPoIds, (idChunk) =>
          serviceRoleClient.schema("erp_production").from("process_order").select("id, po_number").in("id", idChunk));
        for (const row of rows) sourceDocMap.set(`PROCESS_PO:${toTrimmedString(row.id)}`, toTrimmedString(row.po_number));
      })());
    }
    const packingPoIds = [...(sourceIdsByType.get("PACKING_PO") ?? [])];
    if (packingPoIds.length > 0) {
      sourceFetches.push((async () => {
        const rows = await fetchInChunks<JsonRecord>(packingPoIds, (idChunk) =>
          serviceRoleClient.schema("erp_production").from("packing_order").select("id, po_number").in("id", idChunk));
        for (const row of rows) sourceDocMap.set(`PACKING_PO:${toTrimmedString(row.id)}`, toTrimmedString(row.po_number));
      })());
    }
    const salesOrderIds = [...(sourceIdsByType.get("SALES_ORDER") ?? [])];
    if (salesOrderIds.length > 0) {
      sourceFetches.push((async () => {
        const rows = await fetchInChunks<JsonRecord>(salesOrderIds, (idChunk) =>
          serviceRoleClient.schema("erp_procurement").from("sales_order").select("id, so_number").in("id", idChunk));
        for (const row of rows) sourceDocMap.set(`SALES_ORDER:${toTrimmedString(row.id)}`, toTrimmedString(row.so_number));
      })());
    }
    const stoIds = [...(sourceIdsByType.get("STO") ?? [])];
    if (stoIds.length > 0) {
      sourceFetches.push((async () => {
        const rows = await fetchInChunks<JsonRecord>(stoIds, (idChunk) =>
          serviceRoleClient.schema("erp_procurement").from("stock_transfer_order").select("id, sto_number").in("id", idChunk));
        for (const row of rows) sourceDocMap.set(`STO:${toTrimmedString(row.id)}`, toTrimmedString(row.sto_number));
      })());
    }
    const locationTransferIds = [...(sourceIdsByType.get("LOCATION_TRANSFER") ?? [])];
    if (locationTransferIds.length > 0) {
      sourceFetches.push((async () => {
        const rows = await fetchInChunks<JsonRecord>(locationTransferIds, (idChunk) =>
          serviceRoleClient.schema("erp_inventory").from("location_transfer_request").select("id, ltr_number").in("id", idChunk));
        for (const row of rows) sourceDocMap.set(`LOCATION_TRANSFER:${toTrimmedString(row.id)}`, toTrimmedString(row.ltr_number));
      })());
    }

    if (sourceFetches.length > 0) {
      try {
        await Promise.all(sourceFetches);
      } catch {
        return reportErrorResponse(req, ctx, "RESERVATION_LIST_FETCH_FAILED", 500, "Unable to fetch reservation list.");
      }
    }

    const company = companyMap.get(companyId);
    const companyLabel = toTrimmedString(company?.company_code) || "—";

    const rows = reservationRows.map((row) => {
      const material = materialMap.get(row.material_id);
      const sloc = slocMap.get(row.storage_location_id);
      const materialLabel = resolveMaterialLabel(material) || "—";
      const userLabel = userDisplayMap.get(row.created_by) || row.created_by || "—";
      return {
        id: row.id,
        reservation_number: row.reservation_number || "—",
        source_type: RESERVATION_SOURCE_TYPE_LABELS[row.source_type] || row.source_type || "—",
        source_document: sourceDocMap.get(`${row.source_type}:${row.source_id}`) || "—",
        company: companyLabel,
        material: materialLabel,
        external_code: toTrimmedString(material?.external_code) || "—",
        storage_location: toTrimmedString(sloc?.code) || "—",
        to_location: toTrimmedString(slocMap.get(targetSlocByLine.get(row.source_line_id) ?? "")?.code) || "—",
        batch_number: row.batch_number || "—",
        required_qty: normalizeNumber(row.required_qty),
        issued_qty: normalizeNumber(row.issued_qty),
        balance_qty: normalizeNumber(row.balance_qty),
        uom_code: row.uom_code || "—",
        status: row.status || "—",
        required_by_date: row.required_by_date || "—",
        created_by: userLabel,
        // userLabel is "P0004-Name"; split it for the two user columns.
        user_id: userLabel.split("-")[0],
        user_name: userLabel.split("-").slice(1).join("-") || "—",
        created_at: formatDateTimeDisplay(row.created_at) || "—",
      };
    });

    return okResponse({ data: rows, total: rows.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "RESERVATION_LIST_FETCH_FAILED";
    return reportErrorResponse(req, ctx, code, companyErrorStatus(code) ?? 500, "Unable to fetch reservation list.");
  }
}

// IN14 — Stock History (feasibility §130). Legacy Google-Sheet-equivalent:
// one row per (Material, Stock Status, Storage Location), Opening -> per-
// business-event bucket columns -> Closing, for a date range. Opening/
// Closing are computed BACKWARD from stock_snapshot's current running
// balance (§130.2) via the erp_inventory.get_stock_history() SQL function
// (migration 20260825100000) — cost is bounded by "today back to the
// report's end date", not by a material's total ledger history. The raw
// movement_type_master -> business-bucket mapping lives in the
// stock_history_bucket_map table (data, not a TS CASE ladder) so a new
// movement code only ever needs one INSERT there, never a code change here.
const STOCK_HISTORY_BUCKET_ORDER = [
  "INWARD", "INWARD_REV", "PARTIAL_REV", "CONS", "CONS_REV", "SALE_DISPATCH", "SALE_DISPATCH_REV",
  "PID", "QA", "REJECT", "RETURN", "RETURN_REV", "RTV", "RTV_REV", "SCRAP", "SCRAP_REV",
  "REPROCESS", "TRANSFER",
] as const;

const STOCK_HISTORY_STOCK_TYPE_LABELS: Record<string, string> = {
  UNRESTRICTED: "Unrestricted",
  QUALITY_INSPECTION: "Quality Inspection",
  BLOCKED: "Blocked",
  IN_TRANSIT: "In Transit",
  FOR_REPROCESS: "For Reprocess",
};

type StockHistoryRpcRow = {
  material_id: string;
  stock_type_code: string;
  storage_location_id: string;
  opening: number;
  closing: number;
  buckets: Record<string, number>;
};

export async function getStockHistoryHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);

    const url = new URL(req.url);
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));
    const dateRangeState = validateRequiredDateRange(dateFrom, dateTo);
    if (dateRangeState === "MISSING") {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_DATE_RANGE_REQUIRED", 400, "date_from and date_to are required.");
    }
    if (dateRangeState === "INVALID") {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_DATE_RANGE_INVALID", 400, "date_from/date_to are invalid.");
    }
    if (dateRangeState === "TOO_WIDE") {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_DATE_RANGE_TOO_WIDE", 400, "Date range cannot exceed 365 days.");
    }

    const companyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const materialTypes = parseMultiValueParams(url, "material_types", undefined, (value) => value.toUpperCase());
    const materialIds = parseMultiValueParams(url, "material_ids", "material_id");
    const storageLocationIds = parseMultiValueParams(url, "storage_location_ids", "storage_location_id");
    const companyId = await resolveMandatorySingleCompanyId(ctx, companyIds);

    const { data, error } = await serviceRoleClient
      .schema("erp_inventory")
      .rpc("get_stock_history", {
        p_company_id: companyId,
        p_from_date: dateFrom,
        p_to_date: dateTo,
        p_material_type_codes: materialTypes.length > 0 ? materialTypes : null,
        p_material_ids: materialIds.length > 0 ? materialIds : null,
        p_storage_location_ids: storageLocationIds.length > 0 ? storageLocationIds : null,
      });
    if (error) {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_FETCH_FAILED", 500, "Unable to fetch stock history.");
    }

    // §130.3 — any row where Opening, every bucket, and Closing are all zero
    // is dropped entirely (the SQL function's `groups` CTE can still emit one
    // whenever a snapshot/ledger row happens to net to exactly zero over this
    // range). Defensive, not load-bearing for the common case.
    const rpcRows = ((data ?? []) as StockHistoryRpcRow[]).filter((row) => {
      const buckets = row.buckets ?? {};
      const bucketsAllZero = STOCK_HISTORY_BUCKET_ORDER.every((key) => Math.abs(Number(buckets[key] ?? 0)) < 0.000001);
      return bucketsAllZero === false
        || Math.abs(Number(row.opening ?? 0)) >= 0.000001
        || Math.abs(Number(row.closing ?? 0)) >= 0.000001;
    });

    if (rpcRows.length === 0) {
      return okResponse({ data: [], total: 0, visible_buckets: [] }, ctx.request_id, req);
    }

    const materialIdsForLookup = [...new Set(rpcRows.map((row) => row.material_id).filter(Boolean))];
    const slocIdsForLookup = [...new Set(rpcRows.map((row) => row.storage_location_id).filter(Boolean))];

    let materialRows: JsonRecord[];
    let slocRows: JsonRecord[];
    let companyRows: JsonRecord[];
    try {
      [materialRows, slocRows, companyRows] = await Promise.all([
        fetchInChunks<JsonRecord>(materialIdsForLookup, (idChunk) =>
          serviceRoleClient
            .schema("erp_master")
            .from("material_master")
            .select("id, external_code, material_name, document_name, material_type, base_uom_code, purchase_uom_code, pack_code")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(slocIdsForLookup, (idChunk) =>
          serviceRoleClient
            .schema("erp_inventory")
            .from("storage_location_master")
            .select("id, code")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>([companyId], (idChunk) =>
          serviceRoleClient
            .schema("erp_master")
            .from("companies")
            .select("id, company_code")
            .in("id", idChunk)),
      ]);
    } catch {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_FETCH_FAILED", 500, "Unable to fetch stock history.");
    }

    const materialMap = new Map(materialRows.map((row) => [toTrimmedString(row.id), row]));
    const slocMap = new Map(slocRows.map((row) => [toTrimmedString(row.id), row]));
    const companyCode = toTrimmedString(companyRows[0]?.company_code) || "—";

    // MTS FG is held as blended base stock, but users transact and plan it in
    // the pack's outer UOM. Apply that display conversion only where the FG is
    // an MTS SKU for this company (a PMTS Packing PO output OR an MTS Opening
    // Stock SKU -- an opening-only SKU has no Packing PO yet and used to fall
    // back to KG); MTO/HPS/MTEST remain base-unit history as designed.
    const historyPackCodes = [...new Set(materialRows.map((m) => toTrimmedString(m.pack_code)).filter(Boolean))];
    let mtsMaterialIds: Set<string>;
    try {
      mtsMaterialIds = await loadMtsFgMaterialIds(companyId, materialIdsForLookup);
    } catch {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_FETCH_FAILED", 500, "Unable to fetch stock history.");
    }
    const [packResp, uomResp] = await Promise.all([
      historyPackCodes.length > 0
        ? serviceRoleClient.schema("erp_production").from("pack_code_master")
          .select("pack_code, outer_uom_code").in("pack_code", historyPackCodes)
        : Promise.resolve({ data: [] }),
      materialIdsForLookup.length > 0
        ? serviceRoleClient.schema("erp_master").from("material_uom_conversion")
          .select("material_id, from_uom_code, to_uom_code, conversion_factor, variable_conversion").in("material_id", materialIdsForLookup).eq("active", true)
        : Promise.resolve({ data: [] }),
    ]);
    // A pack_code can have several pack_code_master rows with different outer UOMs
    // (e.g. 320 = JAR and BAG) -- keep ALL of them per pack_code, then match the
    // material's own conversion row against that set. A single-value Map kept only
    // the last row and could miss the SKU's real outer UOM entirely.
    const outerUomsByPackCode = new Map<string, Set<string>>();
    for (const row of (packResp.data ?? []) as JsonRecord[]) {
      const packCode = toTrimmedString(row.pack_code);
      const outerUomCode = toTrimmedString(row.outer_uom_code);
      if (!packCode || !outerUomCode) continue;
      const set = outerUomsByPackCode.get(packCode) ?? new Set<string>();
      set.add(outerUomCode);
      outerUomsByPackCode.set(packCode, set);
    }
    // Every figure below is returned in BASE units; see buildMaterialUomOptions.
    const { optionsByMaterialId: uomOptionsByMaterialId, defaultUomByMaterialId } = buildMaterialUomOptions({
      materialMap,
      conversionRows: (uomResp.data ?? []) as JsonRecord[],
      outerUomsByPackCode,
      // MTS FG is transacted in the outer unit; MTO/HPS/MTEST stay base by default (as before).
      outerDefaultMaterialIds: mtsMaterialIds,
    });

    // §130.12 — a bucket column that is zero on EVERY returned row for this
    // executed report is hidden entirely (not just shown as an all-zero
    // column); computed once across the whole result set below.
    const visibleBuckets = new Set<string>();
    for (const row of rpcRows) {
      for (const bucketCode of STOCK_HISTORY_BUCKET_ORDER) {
        if (Math.abs(Number(row.buckets?.[bucketCode] ?? 0)) >= 0.000001) {
          visibleBuckets.add(bucketCode);
        }
      }
    }

    const detailRows = rpcRows.map((row) => {
      const material = materialMap.get(row.material_id);
      const sloc = slocMap.get(row.storage_location_id);
      const materialLabel = resolveMaterialLabel(material) || "—";
      const stockTypeCode = toTrimmedString(row.stock_type_code).toUpperCase();
      const buckets: Record<string, number> = {};
      for (const bucketCode of STOCK_HISTORY_BUCKET_ORDER) {
        buckets[bucketCode] = normalizeNumber(Number(row.buckets?.[bucketCode] ?? 0));
      }
      const baseUomCode = toTrimmedString(material?.base_uom_code) || "—";
      return {
        row_key: `${row.material_id}__${stockTypeCode}__${row.storage_location_id}`,
        is_total: false,
        company: companyCode,
        material_id: row.material_id,
        material_type: toTrimmedString(material?.material_type) || "—",
        material: materialLabel,
        external_code: toTrimmedString(material?.external_code) || "—",
        base_uom_code: baseUomCode,
        uom_code: baseUomCode,
        default_uom_code: defaultUomByMaterialId.get(row.material_id) || baseUomCode,
        uom_options: uomOptionsByMaterialId.get(row.material_id) ?? [],
        stock_status: STOCK_HISTORY_STOCK_TYPE_LABELS[stockTypeCode] || stockTypeCode || "—",
        storage_location: toTrimmedString(sloc?.code) || "—",
        opening: normalizeNumber(Number(row.opening ?? 0)),
        buckets,
        closing: normalizeNumber(Number(row.closing ?? 0)),
      };
    }).sort((left, right) =>
      left.material.localeCompare(right.material)
      || left.stock_status.localeCompare(right.stock_status)
      || left.storage_location.localeCompare(right.storage_location)
    );

    // §130.13 — one Total row per Material, summing every Stock Status x
    // Storage Location row that material produced in this report.
    const totalsByMaterial = new Map<string, typeof detailRows[number]>();
    for (const row of detailRows) {
      let total = totalsByMaterial.get(row.material_id);
      if (!total) {
        total = {
          row_key: `${row.material_id}__TOTAL`,
          is_total: true,
          company: row.company,
          material_id: row.material_id,
          material_type: row.material_type,
          material: row.material,
          external_code: row.external_code,
          base_uom_code: row.base_uom_code,
          uom_code: row.uom_code,
          default_uom_code: row.default_uom_code,
          uom_options: row.uom_options,
          stock_status: "Total",
          storage_location: "—",
          opening: 0,
          buckets: Object.fromEntries(STOCK_HISTORY_BUCKET_ORDER.map((key) => [key, 0])),
          closing: 0,
        };
        totalsByMaterial.set(row.material_id, total);
      }
      total.opening = normalizeNumber(total.opening + row.opening);
      total.closing = normalizeNumber(total.closing + row.closing);
      for (const bucketCode of STOCK_HISTORY_BUCKET_ORDER) {
        total.buckets[bucketCode] = normalizeNumber((total.buckets[bucketCode] ?? 0) + (row.buckets[bucketCode] ?? 0));
      }
    }

    // Group by material_id preserving first-seen (sorted) order, emit each
    // group's own rows followed by its Total row. Corrected 2026-08-26 (business
    // owner): every material gets its Total row, even a single-status/location
    // material whose Total would just repeat that one row — the point is visual
    // consistency (every material's block ends in the same yellow Total row),
    // not avoiding a literal duplicate.
    const orderedMaterialIds: string[] = [];
    const rowsByMaterial = new Map<string, typeof detailRows>();
    for (const row of detailRows) {
      if (!rowsByMaterial.has(row.material_id)) {
        rowsByMaterial.set(row.material_id, []);
        orderedMaterialIds.push(row.material_id);
      }
      rowsByMaterial.get(row.material_id)?.push(row);
    }
    const responseRows: typeof detailRows = [];
    for (const materialId of orderedMaterialIds) {
      const group = rowsByMaterial.get(materialId) ?? [];
      responseRows.push(...group);
      const total = totalsByMaterial.get(materialId);
      if (total) {
        responseRows.push(total);
      }
    }

    return okResponse(
      {
        data: responseRows,
        total: responseRows.length,
        visible_buckets: STOCK_HISTORY_BUCKET_ORDER.filter((code) => visibleBuckets.has(code)),
      },
      ctx.request_id,
      req,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "STOCK_HISTORY_FETCH_FAILED";
    return reportErrorResponse(req, ctx, code, companyErrorStatus(code) ?? 500, "Unable to fetch stock history.");
  }
}

// §138.8 — IN14 "Machine wise stock" drawer (business owner, 2026-09-22,
// full depth requested: real per-machine Opening -> bucket columns ->
// Closing, not a simplified row-level view). Same filter criteria as the
// main Stock History search above (date range, company, materials, storage
// locations), but built from erp_production.machine_stock_log instead of
// the get_stock_history() SQL function -- that function walks BACKWARD from
// stock_snapshot's current balance (§130.2), which has no machine-wise
// equivalent to walk from. machine_stock_log is comparatively small (MTS-only,
// only exists since 2026-09-16) so a plain FORWARD sum -- Opening = every row
// before the period, Closing = Opening + every row within the period -- is
// safe and simple here without needing that same backward-walk optimization.
// Buckets are machine_stock_log's own source_type values (TRANSFER/
// CONSUMPTION/PID_ADJUSTMENT/MANUAL_ALLOT), not the fine movement-type
// buckets the main report uses -- there is no movement_type_code on this
// table, only source_type, so this is the report's own natural bucket set.
const MACHINE_HISTORY_BUCKET_ORDER = ["TRANSFER", "CONSUMPTION", "PID_ADJUSTMENT", "MANUAL_ALLOT"] as const;

export async function getStockHistoryMachineWiseHandler(
  req: Request,
  ctx: StockReportHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);

    const url = new URL(req.url);
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));
    const dateRangeState = validateRequiredDateRange(dateFrom, dateTo);
    if (dateRangeState === "MISSING") {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_DATE_RANGE_REQUIRED", 400, "date_from and date_to are required.");
    }
    if (dateRangeState === "INVALID") {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_DATE_RANGE_INVALID", 400, "date_from/date_to are invalid.");
    }
    if (dateRangeState === "TOO_WIDE") {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_DATE_RANGE_TOO_WIDE", 400, "Date range cannot exceed 365 days.");
    }

    const companyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const materialTypes = parseMultiValueParams(url, "material_types", undefined, (value) => value.toUpperCase());
    const requestedMaterialIds = parseMultiValueParams(url, "material_ids", "material_id");
    const storageLocationIds = parseMultiValueParams(url, "storage_location_ids", "storage_location_id");
    const companyId = await resolveMandatorySingleCompanyId(ctx, companyIds);
    const mtsStorageLocationIds = await getMtsMachineStorageLocationIds(companyId);
    if (mtsStorageLocationIds.size === 0) {
      return okResponse({ data: [], total: 0, visible_buckets: [] }, ctx.request_id, req);
    }
    const effectiveStorageLocationIds = storageLocationIds.length > 0
      ? storageLocationIds.filter((id) => mtsStorageLocationIds.has(id))
      : [...mtsStorageLocationIds];
    if (effectiveStorageLocationIds.length === 0) {
      return okResponse({ data: [], total: 0, visible_buckets: [] }, ctx.request_id, req);
    }

    // material_types has no column on machine_stock_log -- resolve it to a
    // material id set first, same shape as getCurrentStockHandler's Path A.
    let materialIds = requestedMaterialIds;
    if (materialTypes.length > 0) {
      const { data: typeMaterials, error: typeErr } = await serviceRoleClient
        .schema("erp_master").from("material_master")
        .select("id").in("material_type", materialTypes);
      if (typeErr) {
        return reportErrorResponse(req, ctx, "STOCK_HISTORY_MACHINE_WISE_FETCH_FAILED", 500, "Unable to fetch machine-wise stock history.");
      }
      const typeMaterialIds = new Set(((typeMaterials ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.id)));
      materialIds = requestedMaterialIds.length > 0
        ? requestedMaterialIds.filter((id) => typeMaterialIds.has(id))
        : [...typeMaterialIds];
      if (materialIds.length === 0) {
        return okResponse({ data: [], total: 0, visible_buckets: [] }, ctx.request_id, req);
      }
    }

    const periodStartMs = new Date(`${dateFrom}T00:00:00.000Z`).getTime();
    const periodEndExclusiveMs = new Date(`${dateTo}T00:00:00.000Z`).getTime() + 86400000;

    let logData: JsonRecord[];
    try {
      logData = await fetchAllRows<JsonRecord>((from, to) => {
        let query = serviceRoleClient
          .schema("erp_production")
          .from("machine_stock_log")
          .select("storage_location_id, material_id, machine_id, qty, direction, source_type, created_at")
          .eq("company_id", companyId)
          .in("storage_location_id", effectiveStorageLocationIds)
          .order("id", { ascending: true })
          .range(from, to);
        // Only need rows up to the end of the period -- anything after
        // date_to affects neither Opening nor Closing for this report.
        query = (query as unknown as { lt: (column: string, value: string) => typeof query }).lt("created_at", new Date(periodEndExclusiveMs).toISOString());
        if (materialIds.length > 0) query = query.in("material_id", materialIds);
        return query;
      });
    } catch {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_MACHINE_WISE_FETCH_FAILED", 500, "Unable to fetch machine-wise stock history.");
    }

    type HistoryAgg = {
      materialId: string;
      storageLocationId: string;
      machineId: string | null;
      opening: number;
      closing: number;
      buckets: Record<string, number>;
    };
    const groups = new Map<string, HistoryAgg>();
    const getOrCreateGroup = (materialId: string, storageLocationId: string, machineId: string | null) => {
      const key = `${materialId}__${storageLocationId}__${machineId ?? ""}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          materialId, storageLocationId, machineId, opening: 0, closing: 0,
          buckets: Object.fromEntries(MACHINE_HISTORY_BUCKET_ORDER.map((code) => [code, 0])),
        };
        groups.set(key, group);
      }
      return group;
    };

    for (const row of logData) {
      const materialId = toTrimmedString(row.material_id);
      const storageLocationId = toTrimmedString(row.storage_location_id);
      const machineId = toTrimmedString(row.machine_id) || null;
      const group = getOrCreateGroup(materialId, storageLocationId, machineId);
      const sign = toTrimmedString(row.direction).toUpperCase() === "OUT" ? -1 : 1;
      const qty = Number(row.qty ?? 0) * sign;
      const createdAtMs = new Date(toTrimmedString(row.created_at)).getTime();
      if (createdAtMs < periodStartMs) {
        group.opening = Number((group.opening + qty).toFixed(6));
      } else {
        const bucketCode = toTrimmedString(row.source_type).toUpperCase();
        if (bucketCode in group.buckets) {
          group.buckets[bucketCode] = Number((group.buckets[bucketCode] + qty).toFixed(6));
        }
      }
    }

    const groupRows = [...groups.values()]
      .map((group) => {
        const bucketSum = MACHINE_HISTORY_BUCKET_ORDER.reduce((sum, code) => sum + (group.buckets[code] ?? 0), 0);
        return { ...group, closing: Number((group.opening + bucketSum).toFixed(6)) };
      })
      .filter((group) => {
        const bucketsAllZero = MACHINE_HISTORY_BUCKET_ORDER.every((code) => Math.abs(group.buckets[code] ?? 0) < 0.000001);
        return bucketsAllZero === false || Math.abs(group.opening) >= 0.000001 || Math.abs(group.closing) >= 0.000001;
      });

    if (groupRows.length === 0) {
      return okResponse({ data: [], total: 0, visible_buckets: [] }, ctx.request_id, req);
    }

    const materialIdsForLookup = [...new Set(groupRows.map((row) => row.materialId).filter(Boolean))];
    const slocIdsForLookup = [...new Set(groupRows.map((row) => row.storageLocationId).filter(Boolean))];
    const machineIdsForLookup = [...new Set(groupRows.map((row) => row.machineId).filter((id): id is string => Boolean(id)))];

    let materialRows: JsonRecord[];
    let slocRows: JsonRecord[];
    let machineRows: JsonRecord[];
    try {
      [materialRows, slocRows, machineRows] = await Promise.all([
        fetchInChunks<JsonRecord>(materialIdsForLookup, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("material_master")
            .select("id, pace_code, external_code, material_name, document_name, material_type, base_uom_code, pack_code")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(slocIdsForLookup, (idChunk) =>
          serviceRoleClient.schema("erp_inventory").from("storage_location_master")
            .select("id, code").in("id", idChunk)),
        fetchInChunks<JsonRecord>(machineIdsForLookup, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("machine_master")
            .select("id, machine_code, machine_name").in("id", idChunk)),
      ]);
    } catch {
      return reportErrorResponse(req, ctx, "STOCK_HISTORY_MACHINE_WISE_ENRICH_FAILED", 500, "Unable to fetch machine-wise stock history.");
    }
    const materialMap = new Map(materialRows.map((row) => [toTrimmedString(row.id), row]));
    const slocMap = new Map(slocRows.map((row) => [toTrimmedString(row.id), row]));
    const machineMap = new Map(machineRows.map((row) => [toTrimmedString(row.id), row]));

    const historyMachinePackCodes = [...new Set(materialRows.map((m) => toTrimmedString(m.pack_code)).filter(Boolean))];
    const [historyMachineMtsResp, historyMachinePackResp, historyMachineUomResp] = await Promise.all([
      serviceRoleClient.schema("erp_production").from("packing_order").select("material_id")
        .eq("company_id", companyId).eq("po_type", "PMTS").in("material_id", materialIdsForLookup),
      historyMachinePackCodes.length > 0
        ? serviceRoleClient.schema("erp_production").from("pack_code_master").select("pack_code, outer_uom_code").in("pack_code", historyMachinePackCodes)
        : Promise.resolve({ data: [] }),
      serviceRoleClient.schema("erp_master").from("material_uom_conversion")
        .select("material_id, from_uom_code, to_uom_code, conversion_factor, variable_conversion").in("material_id", materialIdsForLookup),
    ]);
    const historyMachineMtsIds = new Set((historyMachineMtsResp.data ?? []).map((row: JsonRecord) => toTrimmedString(row.material_id)));
    const historyMachineOuterByPack = new Map((historyMachinePackResp.data ?? []).map((row: JsonRecord) => [toTrimmedString(row.pack_code), toTrimmedString(row.outer_uom_code)]));
    const historyMachineDisplayByMaterialId = new Map<string, { uomCode: string; factor: number }>();
    for (const conversion of (historyMachineUomResp.data ?? []) as JsonRecord[]) {
      const materialId = toTrimmedString(conversion.material_id);
      const material = materialMap.get(materialId);
      const outerUom = historyMachineOuterByPack.get(toTrimmedString(material?.pack_code));
      const factor = Number(conversion.conversion_factor ?? 0);
      if (!historyMachineMtsIds.has(materialId) || toTrimmedString(material?.material_type) !== "FG"
        || conversion.variable_conversion || !outerUom || toTrimmedString(conversion.from_uom_code) !== outerUom
        || toTrimmedString(conversion.to_uom_code) !== toTrimmedString(material?.base_uom_code)
        || !Number.isFinite(factor) || factor <= 0) continue;
      historyMachineDisplayByMaterialId.set(materialId, { uomCode: outerUom, factor });
    }

    const visibleBuckets = new Set<string>();
    for (const row of groupRows) {
      for (const code of MACHINE_HISTORY_BUCKET_ORDER) {
        if (Math.abs(row.buckets[code] ?? 0) >= 0.000001) visibleBuckets.add(code);
      }
    }

    const detailRows = groupRows.map((row) => {
      const material = materialMap.get(row.materialId);
      const display = historyMachineDisplayByMaterialId.get(row.materialId);
      const displayFactor = display?.factor ?? 1;
      const sloc = slocMap.get(row.storageLocationId);
      const machine = row.machineId ? machineMap.get(row.machineId) : null;
      return {
        row_key: `${row.materialId}__${row.storageLocationId}__${row.machineId ?? "UNASSIGNED"}`,
        is_total: false,
        material_id: row.materialId,
        material_type: toTrimmedString(material?.material_type) || "—",
        // business owner, 2026-09-26: pace_code must never appear in a
        // material label -- Item Name / Document Name only (external_code
        // is already its own separate field on this row, below).
        material: [toTrimmedString(material?.material_name), toTrimmedString(material?.document_name)].filter(Boolean).join(" — ") || "—",
        external_code: toTrimmedString(material?.external_code) || "—",
        base_uom_code: toTrimmedString(material?.base_uom_code) || "—",
        uom_code: display?.uomCode || toTrimmedString(material?.base_uom_code) || "—",
        storage_location: toTrimmedString(sloc?.code) || "—",
        machine_label: machine
          ? [toTrimmedString(machine.machine_code), toTrimmedString(machine.machine_name)].filter(Boolean).join(" - ")
          : "Unassigned",
        opening: Number((row.opening / displayFactor).toFixed(6)),
        buckets: Object.fromEntries(MACHINE_HISTORY_BUCKET_ORDER.map((code) => [code, Number(((row.buckets[code] ?? 0) / displayFactor).toFixed(6))])),
        closing: Number((row.closing / displayFactor).toFixed(6)),
      };
    }).sort((left, right) =>
      left.material.localeCompare(right.material)
      || left.storage_location.localeCompare(right.storage_location)
      || left.machine_label.localeCompare(right.machine_label));

    // Total row per material, same convention as the main IN14 report.
    const totalsByMaterial = new Map<string, typeof detailRows[number]>();
    for (const row of detailRows) {
      let total = totalsByMaterial.get(row.material_id);
      if (!total) {
        total = {
          row_key: `${row.material_id}__TOTAL`,
          is_total: true,
          material_id: row.material_id,
          material_type: row.material_type,
          material: row.material,
          external_code: row.external_code,
          base_uom_code: row.base_uom_code,
          uom_code: row.uom_code,
          storage_location: "—",
          machine_label: "Total",
          opening: 0,
          buckets: Object.fromEntries(MACHINE_HISTORY_BUCKET_ORDER.map((code) => [code, 0])),
          closing: 0,
        };
        totalsByMaterial.set(row.material_id, total);
      }
      total.opening = Number((total.opening + row.opening).toFixed(6));
      total.closing = Number((total.closing + row.closing).toFixed(6));
      for (const code of MACHINE_HISTORY_BUCKET_ORDER) {
        total.buckets[code] = Number(((total.buckets[code] ?? 0) + (row.buckets[code] ?? 0)).toFixed(6));
      }
    }

    const orderedMaterialIds: string[] = [];
    const rowsByMaterial = new Map<string, typeof detailRows>();
    for (const row of detailRows) {
      if (!rowsByMaterial.has(row.material_id)) {
        rowsByMaterial.set(row.material_id, []);
        orderedMaterialIds.push(row.material_id);
      }
      rowsByMaterial.get(row.material_id)?.push(row);
    }
    const responseRows: typeof detailRows = [];
    for (const materialId of orderedMaterialIds) {
      responseRows.push(...(rowsByMaterial.get(materialId) ?? []));
      const total = totalsByMaterial.get(materialId);
      if (total) responseRows.push(total);
    }

    return okResponse({
      data: responseRows,
      total: responseRows.length,
      visible_buckets: MACHINE_HISTORY_BUCKET_ORDER.filter((code) => visibleBuckets.has(code)),
    }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STOCK_HISTORY_MACHINE_WISE_FAILED";
    return reportErrorResponse(req, ctx, code, companyErrorStatus(code) ?? 500, "Unable to fetch machine-wise stock history.");
  }
}
