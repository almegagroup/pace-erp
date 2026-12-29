/*
 * File-ID: 16.4.2
 * File-Path: supabase/functions/api/_core/procurement/grn.handlers.ts
 * Gate: 16.4 / GRN-REDESIGN
 * Domain: PROCUREMENT
 * Purpose: GRN handlers — new design: 1 GE line → 1 GRN.
 *          All FK names resolved in backend. No UUIDs in API responses.
 * Authority: Backend
 */

import type { ContextResolution } from "../../_pipeline/context.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { todayIsoInKolkata } from "../../_shared/dateUtils.ts";
import { generateMaterialDocNumber } from "../../_shared/materialDocument.ts";
import { assertCompanyScope } from "../../_shared/companyScope.ts";
import { hasPhysicalInventoryBlock } from "../../_shared/physicalInventoryBlock.ts";
import { errorResponse, okResponse } from "../response.ts";
import { cascadeRecalculate } from "./opening_stock.handlers.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { canMaintainCompanyResource } from "../../_shared/companyResourceAccess.ts";
import { filterGrnReportRows, type GrnReportRow } from "./grn_report.logic.ts";

type JsonRecord = Record<string, unknown>;
type ProcurementHandlerContext = {
  context: Extract<ContextResolution, { status: "RESOLVED" }>;
  request_id: string;
  auth_user_id: string;
  roleCode: string;
};
type GrnRow = Record<string, unknown>;
type GrnLineRow = Record<string, unknown>;
type GateEntryRow = Record<string, unknown>;
type GateEntryLineRow = Record<string, unknown>;
type PurchaseOrderRow = Record<string, unknown>;
type PurchaseOrderLineRow = Record<string, unknown>;
type MaterialRow = Record<string, unknown>;

// SPLIT = a Bulk GRN whose invoices were split into child GRNs; its physical receipt still stands.
const GRN_STATUSES = new Set(["DRAFT", "POSTED", "REVERSED", "SPLIT"]);
const EXPIRY_TYPES = new Set(["DATE", "SPAN", "N_A"]);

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

function parseNonNegativeInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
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

function todayIsoDate(): string {
  return todayIsoInKolkata();
}

function getPathSegments(req: Request): string[] {
  return new URL(req.url).pathname.split("/").filter(Boolean);
}

function getIdFromPath(req: Request): string {
  return getPathSegments(req)[3] ?? "";
}

function procurementErrorResponse(
  req: Request,
  ctx: ProcurementHandlerContext,
  code: string,
  status: number,
  message: string,
): Response {
  console.warn(`[GRN_ERROR] ${req.method} ${new URL(req.url).pathname} → ${status} ${code}: ${message}`);
  return errorResponse(code, message, ctx.request_id, "NONE", status, {}, req);
}

function assertProcurementReadRole(_ctx: ProcurementHandlerContext): void {
  // Protected by upstream pipeline.
}

// §112 — must validate, not just resolve a fallback: an explicitly-requested
// companyId that is NOT one of the caller's own erp_map.user_companies rows
// throws COMPANY_SCOPE_VIOLATION rather than being silently honoured.
async function getCompanyScope(ctx: ProcurementHandlerContext, requestedCompanyId?: string): Promise<string> {
  const scopedCompanyId = toTrimmedString(ctx.context.companyId);
  const companyId = toTrimmedString(requestedCompanyId) || scopedCompanyId;
  if (companyId) await assertCompanyScope(ctx, companyId);
  return companyId;
}

async function generateProcurementDocNumber(docType: string): Promise<string> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .rpc("generate_doc_number", { p_doc_type: docType });
  if (error || !data) throw new Error("PROCUREMENT_DOC_NUMBER_FAILED");
  return String(data);
}

async function fetchPoLineBundle(poLineId: string): Promise<{
  poLine: PurchaseOrderLineRow;
  po: PurchaseOrderRow;
}> {
  const { data: poLine, error: poLineError } = await serviceRoleClient
    .schema("erp_procurement")
    .from("purchase_order_line")
    .select("*")
    .eq("id", poLineId)
    .single();
  if (poLineError || !poLine) throw new Error("PO_LINE_NOT_FOUND");

  const { data: po, error: poError } = await serviceRoleClient
    .schema("erp_procurement")
    .from("purchase_order")
    .select("*")
    .eq("id", String(poLine.po_id))
    .single();
  if (poError || !po) throw new Error("PO_NOT_FOUND");

  return { poLine, po };
}

async function fetchMaterial(materialId: string): Promise<MaterialRow> {
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("material_master")
    .select("id, pace_code, material_name, material_type, external_sku, base_uom_code, qa_required_on_inward, batch_tracking_required, expiry_tracking_enabled")
    .eq("id", materialId)
    .single();
  if (error || !data) throw new Error("MATERIAL_NOT_FOUND");
  return data as MaterialRow;
}

async function verifyLocationMapped(companyId: string, storageLocationId: string): Promise<void> {
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .from("storage_location_plant_map")
    .select("storage_location_id")
    .eq("company_id", companyId)
    .eq("storage_location_id", storageLocationId)
    .eq("active", true)
    .limit(1)
    .maybeSingle();
  if (error || !data) throw new Error("GRN_LOCATION_MAP_NOT_FOUND");
}

async function createQaDocumentForGrn(
  ctx: ProcurementHandlerContext,
  grn: GrnRow,
  materialId: string,
  receivedQty: number,
  uomCode: string,
  stockTypeCode: string,
  batchLotNumber: string | null,
  poLineId: string | null,
  grnLineId: string | null,
): Promise<void> {
  const qaNumber = await generateProcurementDocNumber("QA");
  const { error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("inward_qa_document")
    .insert({
      qa_number: qaNumber,
      company_id: grn.company_id,
      grn_id: grn.id,
      grn_line_id: grnLineId,
      po_id: poLineId ? grn.po_id : null,
      material_id: materialId,
      vendor_id: grn.vendor_id,
      batch_lot_number: batchLotNumber,
      qa_stock_qty: receivedQty,
      uom_code: uomCode,
      status: "PENDING",
      remarks: "Auto-created from GRN posting",
      last_updated_at: new Date().toISOString(),
      last_updated_by: ctx.auth_user_id,
    });
  if (error) throw new Error("QA_CREATE_FAILED");
}

async function updatePoLineReceipt(poLineId: string, deltaQty: number): Promise<void> {
  const { poLine } = await fetchPoLineBundle(poLineId);
  const orderedQty = parsePositiveNumber(poLine.ordered_qty) ?? 0;
  const currentOpenQty = parseNullableNumber(poLine.open_qty) ?? orderedQty;
  const nextOpenQty = Number(Math.max(0, currentOpenQty - deltaQty).toFixed(6));
  const lineStatus = nextOpenQty <= 0
    ? "FULLY_RECEIVED"
    : nextOpenQty < orderedQty
    ? "PARTIALLY_RECEIVED"
    : "OPEN";

  const { error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("purchase_order_line")
    .update({ open_qty: nextOpenQty, line_status: lineStatus, last_updated_at: new Date().toISOString() })
    .eq("id", poLineId);
  if (error) throw new Error("PO_LINE_RECEIPT_UPDATE_FAILED");
}

// §133 gap found 2026-09-11 (Codex root-cause audit): an STO-sourced GRN
// never updated the STO line's own receipt balance at all -- mirrors
// updatePoLineReceipt above (reversal: complete_grn_reverse, SQL), one difference being the
// STO line CHECK constraint has no PARTIALLY_RECEIVED status (only
// OPEN/RECEIVED/KNOCKED_OFF), so a partial receipt simply stays OPEN --
// that already matches listOpenSTOsForGEHandler's own OPEN-only picker
// filter, so a partially-received STO line keeps showing up for the next GE/GRN.
async function fetchStoLineBundle(stoLineId: string): Promise<{ stoLine: JsonRecord; sto: JsonRecord }> {
  const { data: stoLine, error: stoLineError } = await serviceRoleClient
    .schema("erp_procurement").from("stock_transfer_order_line").select("*").eq("id", stoLineId).single();
  if (stoLineError || !stoLine) throw new Error("STO_LINE_NOT_FOUND");
  const { data: sto, error: stoError } = await serviceRoleClient
    .schema("erp_procurement").from("stock_transfer_order").select("*").eq("id", String(stoLine.sto_id)).single();
  if (stoError || !sto) throw new Error("STO_NOT_FOUND");
  return { stoLine: stoLine as JsonRecord, sto: sto as JsonRecord };
}

// §3.2.7 "GRN-level Ship To Leg capture" (LOCKED 2026-10-02) — CRCP-general,
// any delivery_type. Validates the GRN-creating user's picked Ship-To company
// against the source PO/STO's own issuing company + its CRCP allow-list, and
// resolves that allow-list for the frontend dropdown. Returns null (no Ship-To
// needed/allowed) when crcp_enabled is false on the source document.
async function resolveShipToValidation(
  poData: PurchaseOrderRow | null,
  stoData: JsonRecord | null,
  shipToCompanyIdInput: string,
  allowBlank = false,
): Promise<{ shipToCompanyId: string | null; error?: string }> {
  const crcpEnabled = Boolean(poData?.crcp_enabled ?? stoData?.crcp_enabled);
  if (!crcpEnabled) {
    return { shipToCompanyId: null };
  }
  const shipToCompanyId = toTrimmedString(shipToCompanyIdInput);
  if (!shipToCompanyId) {
    // A bulk receipt can legitimately arrive before its commercial invoice.
    // The invoice (and therefore its Ship-To leg) is captured later in AC/GRN
    // Invoice Mapping; do not invent a Ship-To at physical receipt time.
    if (allowBlank) return { shipToCompanyId: null };
    return { shipToCompanyId: null, error: "GRN_SHIP_TO_REQUIRED" };
  }
  const issuingCompanyId = poData
    ? toTrimmedString(poData.company_id)
    : toTrimmedString(stoData?.sending_company_id);
  let allowedIds = new Set<string>([issuingCompanyId]);
  if (poData) {
    const { data: rows } = await serviceRoleClient
      .schema("erp_procurement").from("purchase_order_crcp_company")
      .select("company_id").eq("po_id", String(poData.id));
    for (const row of (rows ?? []) as JsonRecord[]) allowedIds.add(toTrimmedString(row.company_id));
  } else if (stoData) {
    const { data: rows } = await serviceRoleClient
      .schema("erp_procurement").from("stock_transfer_order_crcp_company")
      .select("company_id").eq("sto_id", String(stoData.id));
    for (const row of (rows ?? []) as JsonRecord[]) allowedIds.add(toTrimmedString(row.company_id));
  }
  if (!allowedIds.has(shipToCompanyId)) {
    return { shipToCompanyId: null, error: "GRN_SHIP_TO_INVALID" };
  }
  return { shipToCompanyId };
}

async function updateStoLineReceipt(stoLineId: string, deltaQty: number): Promise<void> {
  const { stoLine } = await fetchStoLineBundle(stoLineId);
  const quantity = parsePositiveNumber(stoLine.quantity) ?? 0;
  const currentReceivedQty = parseNullableNumber(stoLine.received_qty) ?? 0;
  const nextReceivedQty = Number((currentReceivedQty + deltaQty).toFixed(6));
  const nextBalanceQty = Number(Math.max(0, quantity - nextReceivedQty).toFixed(6));
  const lineStatus = nextBalanceQty <= 0 ? "RECEIVED" : "OPEN";

  const { error } = await serviceRoleClient
    .schema("erp_procurement").from("stock_transfer_order_line")
    .update({ received_qty: nextReceivedQty, balance_qty: nextBalanceQty, line_status: lineStatus, last_updated_at: new Date().toISOString() })
    .eq("id", stoLineId);
  if (error) throw new Error("STO_LINE_RECEIPT_UPDATE_FAILED");
}

// §133 -- vendor_id has no FK, and for an STO-sourced (inter-company) GRN
// it holds the sending company's id, not a vendor_master row (same
// convention consignment_note.vendor_id already uses -- csn.handlers.ts's
// enrichTrackerRows() falls back to erp_master.companies exactly this way).
// Try vendor_master first, then companies, so both PO- and STO-sourced
// GRNs display a real counterparty name instead of blank.
async function resolveVendorName(vendorId: string | null): Promise<{ vendor_code: string | null; vendor_name: string | null }> {
  if (!vendorId) return { vendor_code: null, vendor_name: null };
  const { data: vendor } = await serviceRoleClient
    .schema("erp_master").from("vendor_master")
    .select("vendor_code, vendor_name")
    .eq("id", vendorId).maybeSingle();
  if (vendor) return { vendor_code: vendor.vendor_code ?? null, vendor_name: vendor.vendor_name ?? null };
  const { data: company } = await serviceRoleClient
    .schema("erp_master").from("companies")
    .select("company_code, company_name")
    .eq("id", vendorId).maybeSingle();
  return { vendor_code: company?.company_code ?? null, vendor_name: company?.company_name ?? null };
}

async function resolveStorageLocationName(slocId: string | null): Promise<{ location_code: string | null; location_name: string | null }> {
  if (!slocId) return { location_code: null, location_name: null };
  const { data } = await serviceRoleClient
    .schema("erp_inventory").from("storage_location_master")
    .select("code, name")
    .eq("id", slocId).maybeSingle();
  return { location_code: data?.code ?? null, location_name: data?.name ?? null };
}

async function resolveTransporterName(transporterId: string | null): Promise<string | null> {
  if (!transporterId) return null;
  const { data } = await serviceRoleClient
    .schema("erp_master").from("transporter_master")
    .select("transporter_name")
    .eq("id", transporterId).maybeSingle();
  return data?.transporter_name ?? null;
}

async function hydrateGrn(grnId: string): Promise<JsonRecord> {
  const { data: grn, error: grnError } = await serviceRoleClient
    .schema("erp_procurement")
    .from("goods_receipt")
    .select("*")
    .eq("id", grnId)
    .single();
  if (grnError || !grn) throw new Error("GRN_NOT_FOUND");

  const isNewStyle = Boolean(grn.gate_entry_line_id);

  const [geResp, vendorResult, slocResult, transporterName] = await Promise.all([
    serviceRoleClient.schema("erp_procurement").from("gate_entry")
      .select("id, ge_number, ge_date, vehicle_number")
      .eq("id", String(grn.gate_entry_id)).maybeSingle(),
    resolveVendorName(toTrimmedString(grn.vendor_id) || null),
    resolveStorageLocationName(toTrimmedString(grn.storage_location_id) || null),
    resolveTransporterName(toTrimmedString(grn.transporter_id) || null),
  ]);

  if (geResp.error) throw new Error("GRN_GATE_ENTRY_FETCH_FAILED");

  // STO-sourced GRN: vendor_code/vendor_name already resolve the sending
  // company via resolveVendorName()'s vendor_master->companies fallback;
  // this just adds the STO number itself for traceability.
  let stoNumber: string | null = null;
  if (grn.sto_line_id) {
    const { data: stoLine } = await serviceRoleClient.schema("erp_procurement")
      .from("stock_transfer_order_line").select("sto_id").eq("id", String(grn.sto_line_id)).maybeSingle();
    if (stoLine?.sto_id) {
      const { data: sto } = await serviceRoleClient.schema("erp_procurement")
        .from("stock_transfer_order").select("sto_number").eq("id", String(stoLine.sto_id)).maybeSingle();
      stoNumber = sto?.sto_number ?? null;
    }
  }

  let materialData: JsonRecord | null = null;
  if (isNewStyle && grn.material_id) {
    const { data } = await serviceRoleClient.schema("erp_master").from("material_master")
      .select("id, pace_code, material_name, material_type, external_sku, batch_tracking_required, expiry_tracking_enabled, qa_required_on_inward")
      .eq("id", String(grn.material_id)).maybeSingle();
    materialData = data;
  }

  // Old-style: resolve lines with names
  const { data: lines, error: linesError } = await serviceRoleClient
    .schema("erp_procurement").from("goods_receipt_line")
    .select("*").eq("grn_id", grnId).order("line_number", { ascending: true });
  if (linesError) throw new Error("GRN_LINE_FETCH_FAILED");

  const linesList = (lines ?? []) as GrnLineRow[];
  let resolvedLines: JsonRecord[] = linesList;

  if (linesList.length > 0) {
    const matIds = [...new Set(linesList.map((l) => String(l.material_id ?? "")).filter(Boolean))];
    const slocIds = [...new Set(linesList.map((l) => String(l.storage_location_id ?? "")).filter(Boolean))];
    const [matResp, slocResp] = await Promise.all([
      matIds.length > 0
        ? serviceRoleClient.schema("erp_master").from("material_master")
            .select("id, pace_code, material_name, material_type").in("id", matIds)
        : { data: [], error: null },
      slocIds.length > 0
        ? serviceRoleClient.schema("erp_inventory").from("storage_location_master")
            .select("id, code, name").in("id", slocIds)
        : { data: [], error: null },
    ]);
    const matMap = new Map((matResp.data ?? []).map((m: JsonRecord) => [m.id, m]));
    const slocMap = new Map((slocResp.data ?? []).map((s: JsonRecord) => [s.id, s]));
    resolvedLines = linesList.map((l) => {
      const mat = matMap.get(l.material_id as string);
      const sloc = slocMap.get(l.storage_location_id as string);
      return {
        ...l,
        pace_code: mat?.pace_code ?? null,
        material_name: mat?.material_name ?? null,
        material_type: (mat as JsonRecord | undefined)?.material_type ?? null,
        location_code: sloc?.code ?? null,
        location_name: sloc?.name ?? null,
      };
    });
  }

  return {
    ...grn,
    vendor_code: vendorResult.vendor_code,
    vendor_name: vendorResult.vendor_name,
    sto_number: stoNumber,
    pace_code: materialData?.pace_code ?? null,
    material_name: materialData?.material_name ?? null,
    material_type: materialData?.material_type ?? null,
    external_sku: materialData?.external_sku ?? null,
    batch_tracking_required: materialData?.batch_tracking_required ?? false,
    expiry_tracking_enabled: materialData?.expiry_tracking_enabled ?? false,
    location_code: slocResult.location_code,
    location_name: slocResult.location_name,
    transporter_name: transporterName,
    ge_number: geResp.data?.ge_number ?? null,
    ge_date: geResp.data?.ge_date ?? null,
    lines: resolvedLines,
    gate_entry: geResp.data ?? null,
  };
}

// ── GET /api/procurement/grns/ge-lines?ge_number=GE-100051 ──────────────────
export async function getGELinesForGRNHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const geNumber = toTrimmedString(url.searchParams.get("ge_number"));
    if (!geNumber) {
      return procurementErrorResponse(req, ctx, "GRN_GATE_ENTRY_REQUIRED", 400, "ge_number is required.");
    }

    const { data: gateEntry, error: geError } = await serviceRoleClient
      .schema("erp_procurement").from("gate_entry")
      .select("*").eq("ge_number", geNumber).maybeSingle();
    if (geError || !gateEntry) {
      return procurementErrorResponse(req, ctx, "GE_NOT_FOUND", 404, "Gate entry not found.");
    }
    try {
      await assertCompanyScope(ctx, String(gateEntry.company_id));
    } catch {
      return procurementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }

    const { data: lines, error: linesError } = await serviceRoleClient
      .schema("erp_procurement").from("gate_entry_line")
      .select("*").eq("gate_entry_id", String(gateEntry.id))
      .order("line_number", { ascending: true });
    if (linesError) {
      return procurementErrorResponse(req, ctx, "GE_LINE_FETCH_FAILED", 500, "Unable to fetch GE lines.");
    }

    const linesList = (lines ?? []) as JsonRecord[];
    const matIds = [...new Set(linesList.map((l) => String(l.material_id ?? "")).filter(Boolean))];
    const poLineIds = [...new Set(linesList.map((l) => String(l.po_line_id ?? "")).filter(Boolean))];

    const [matResp, poLineResp, existingGrnResp] = await Promise.all([
      matIds.length > 0
        ? serviceRoleClient.schema("erp_master").from("material_master")
            .select("id, pace_code, material_name, document_name, material_type, external_sku, base_uom_code, qa_required_on_inward, batch_tracking_required, expiry_tracking_enabled, hsn_code")
            .in("id", matIds)
        : { data: [], error: null },
      poLineIds.length > 0
        ? serviceRoleClient.schema("erp_procurement").from("purchase_order_line")
            .select("id, po_id, ordered_qty, unit_rate, receiving_location_id")
            .in("id", poLineIds)
        : { data: [], error: null },
      serviceRoleClient.schema("erp_procurement").from("goods_receipt")
        .select("gate_entry_line_id, grn_number, status, id")
        .eq("gate_entry_id", String(gateEntry.id))
        .not("gate_entry_line_id", "is", null),
    ]);

    // §3.9.5 "GRN Split" -- a split-created GRN carries the GE line reference
    // via source_gate_entry_line_id, not gate_entry_line_id (see migration
    // 20261002110000's deviation note). Fetched separately and merged below
    // so a split line's new GRN status still shows correctly here instead of
    // falling back to its now-REVERSED original.
    const { data: splitGrnRows } = await serviceRoleClient.schema("erp_procurement").from("goods_receipt")
      .select("source_gate_entry_line_id, grn_number, status, id")
      .eq("gate_entry_id", String(gateEntry.id))
      .not("source_gate_entry_line_id", "is", null);

    const poIds = [...new Set((poLineResp.data ?? []).map((pl: JsonRecord) => String(pl.po_id ?? "")).filter(Boolean))];
    const poResp = poIds.length > 0
      ? await serviceRoleClient.schema("erp_procurement").from("purchase_order")
          .select("id, po_number, vendor_id, vendor_type, delivery_type, gst_terms, crcp_enabled, company_id").in("id", poIds)
      : { data: [] };

    // §3.7 "Bulk GE-Creation Drawer" / §3.2.7 "Ship To Leg" -- an STO-sourced
    // GE line needs its own delivery_type/crcp_enabled too (tab-hiding and
    // Ship-To both apply to STO-origin GRNs just as much as PO-origin).
    const stoLineIds = [...new Set(linesList.map((l) => String(l.sto_line_id ?? "")).filter(Boolean))];
    const stoLineResp = stoLineIds.length > 0
      ? await serviceRoleClient.schema("erp_procurement").from("stock_transfer_order_line")
          .select("id, sto_id, transfer_price, conversion_cost_per_unit")
          .in("id", stoLineIds)
      : { data: [] };
    const stoIds = [...new Set((stoLineResp.data ?? []).map((sl: JsonRecord) => String(sl.sto_id ?? "")).filter(Boolean))];
    const stoResp = stoIds.length > 0
      ? await serviceRoleClient.schema("erp_procurement").from("stock_transfer_order")
          .select("id, sto_number, delivery_type, crcp_enabled, sending_company_id, receiving_company_id").in("id", stoIds)
      : { data: [] };
    const stoLineMap = new Map<string, JsonRecord>((stoLineResp.data ?? []).map((sl: JsonRecord) => [String(sl.id), sl]));
    // An STO receipt has no vendor: the sending company is the supplier, so the GRN form shows it in the Vendor slot.
    const stoSenderIds = [...new Set((stoResp.data ?? []).map((st: JsonRecord) => String(st.sending_company_id ?? "")).filter(Boolean))];
    const stoSenderResp = stoSenderIds.length > 0
      ? await serviceRoleClient.schema("erp_master").from("companies")
          .select("id, company_code, company_name, gst_number, state_name, full_address, pin_code").in("id", stoSenderIds)
      : { data: [] };
    const stoSenderMap = new Map<string, JsonRecord>((stoSenderResp.data ?? []).map((c: JsonRecord) => [String(c.id), c]));
    const stoMap = new Map<string, JsonRecord>((stoResp.data ?? []).map((s: JsonRecord) => [String(s.id), s]));

    // Fetch CSN data for pre-filling (1 CSN per GE line)
    const csnIds = [...new Set(linesList.map((l) => String(l.csn_id ?? "")).filter(Boolean))];
    const csnResp = csnIds.length > 0
      ? await serviceRoleClient.schema("erp_procurement").from("consignment_note")
          .select("id, invoice_number, invoice_date, bl_number, domestic_transporter_id, transporter_id, lr_number, lr_date")
          .in("id", csnIds)
      : { data: [] };

    // Bulk-resolve the transporter name for whichever transporter the CSN carries,
    // so the GRN create form can show it pre-filled instead of an apparently-empty field.
    const csnTransporterIds = [...new Set(
      (csnResp.data ?? []).map((c: JsonRecord) => String(c.domestic_transporter_id ?? c.transporter_id ?? "")).filter(Boolean)
    )];
    const csnTransporterResp = csnTransporterIds.length > 0
      ? await serviceRoleClient.schema("erp_master").from("transporter_master")
          .select("id, transporter_code, transporter_name").in("id", csnTransporterIds)
      : { data: [] };
    const csnTransporterMap = new Map((csnTransporterResp.data ?? []).map((t: JsonRecord) => [t.id, t]));

    // Bulk fetch vendors via PO chain (gate_entry has no vendor_id column)
    const vendorIds = [...new Set((poResp.data ?? []).map((p: JsonRecord) => String(p.vendor_id ?? "")).filter(Boolean))];
    const vendorResp = vendorIds.length > 0
      ? await serviceRoleClient.schema("erp_master").from("vendor_master")
          .select("id, vendor_code, vendor_name, vendor_type, gst_number, reg_address_line1, reg_address_city, reg_address_state, reg_address_pin")
          .in("id", vendorIds)
      : { data: [] };

    const matMap = new Map((matResp.data ?? []).map((m: JsonRecord) => [m.id, m]));
    const poLineMap = new Map((poLineResp.data ?? []).map((pl: JsonRecord) => [pl.id, pl]));
    const poMap = new Map<string, JsonRecord>((poResp.data ?? []).map((p: JsonRecord) => [String(p.id), p]));
    const vendorMap = new Map<string, JsonRecord>((vendorResp.data ?? []).map((v: JsonRecord) => [String(v.id), v]));
    const csnMap = new Map((csnResp.data ?? []).map((c: JsonRecord) => [c.id, c]));
    const grnByLineId = new Map((existingGrnResp.data ?? []).map((g: JsonRecord) => [g.gate_entry_line_id, g]));
    // Merged AFTER the plain rows so a split's new (POSTED) GRN wins over its
    // now-REVERSED original for the same GE line.
    for (const g of (splitGrnRows ?? []) as JsonRecord[]) {
      grnByLineId.set(String(g.source_gate_entry_line_id), g);
    }

    // Bulk fetch UOM conversions for lines where PO UOM ≠ base UOM
    const uomMismatchMatIds = [...new Set(linesList
      .filter((l) => {
        const mat = matMap.get(String(l.material_id));
        return mat && mat.base_uom_code && l.uom_code && mat.base_uom_code !== l.uom_code;
      })
      .map((l) => String(l.material_id))
    )];
    const uomConvResp = uomMismatchMatIds.length > 0
      ? await serviceRoleClient.schema("erp_master").from("material_uom_conversion")
          .select("material_id, from_uom_code, to_uom_code, conversion_factor, variable_conversion")
          .in("material_id", uomMismatchMatIds)
          .eq("active", true)
      : { data: [] };
    // Key: `materialId|fromUom|toUom`
    const uomConvMap = new Map(
      (uomConvResp.data ?? []).map((c: JsonRecord) =>
        [`${c.material_id}|${c.from_uom_code}|${c.to_uom_code}`, c]
      )
    );

    // Every fixed alternate unit of each material (Outer / Inner pack -> Base), so the GRN form can show the
    // quantity and rate in all units, not only the one the document was raised in.
    const altUomResp = matIds.length > 0
      ? await fetchInChunks<JsonRecord>(matIds, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("material_uom_conversion")
            .select("material_id, from_uom_code, to_uom_code, conversion_factor, variable_conversion")
            .in("material_id", idChunk).eq("active", true))
      : [];
    const altUomByMaterial = new Map<string, { uom_code: string; factor: number }[]>();
    for (const c of altUomResp) {
      const mat = matMap.get(String(c.material_id));
      const factor = Number(c.conversion_factor);
      if (!mat || c.variable_conversion || !(factor > 0) || String(c.to_uom_code) !== String(mat.base_uom_code)) continue;
      const list = altUomByMaterial.get(String(c.material_id)) ?? [];
      list.push({ uom_code: String(c.from_uom_code), factor });
      altUomByMaterial.set(String(c.material_id), list);
    }

    // §3.2.7 "GRN-level Ship To Leg capture" -- resolve each line's own
    // CRCP allow-list (issuing company + whichever companies the PO/STO
    // shares with), bulk-fetched once for the union of po_ids/sto_ids on
    // this GE (INDEPENDENT per §8B, parallelized).
    const crcpPoIds = (poResp.data ?? []).filter((p: JsonRecord) => p.crcp_enabled).map((p: JsonRecord) => String(p.id));
    const crcpStoIds = (stoResp.data ?? []).filter((s: JsonRecord) => s.crcp_enabled).map((s: JsonRecord) => String(s.id));
    const [poCrcpRowsResp, stoCrcpRowsResp] = await Promise.all([
      crcpPoIds.length > 0
        ? serviceRoleClient.schema("erp_procurement").from("purchase_order_crcp_company")
            .select("po_id, company_id").in("po_id", crcpPoIds)
        : Promise.resolve({ data: [] }),
      crcpStoIds.length > 0
        ? serviceRoleClient.schema("erp_procurement").from("stock_transfer_order_crcp_company")
            .select("sto_id, company_id").in("sto_id", crcpStoIds)
        : Promise.resolve({ data: [] }),
    ]);
    const poCrcpCompaniesMap = new Map<string, Set<string>>();
    for (const row of (poCrcpRowsResp.data ?? []) as JsonRecord[]) {
      const key = String(row.po_id);
      if (!poCrcpCompaniesMap.has(key)) poCrcpCompaniesMap.set(key, new Set());
      poCrcpCompaniesMap.get(key)!.add(String(row.company_id));
    }
    const stoCrcpCompaniesMap = new Map<string, Set<string>>();
    for (const row of (stoCrcpRowsResp.data ?? []) as JsonRecord[]) {
      const key = String(row.sto_id);
      if (!stoCrcpCompaniesMap.has(key)) stoCrcpCompaniesMap.set(key, new Set());
      stoCrcpCompaniesMap.get(key)!.add(String(row.company_id));
    }
    const allShipToCompanyIds = new Set<string>();
    for (const po of (poResp.data ?? []) as JsonRecord[]) {
      if (!po.crcp_enabled) continue;
      allShipToCompanyIds.add(String(po.company_id));
      for (const id of poCrcpCompaniesMap.get(String(po.id)) ?? []) allShipToCompanyIds.add(id);
    }
    for (const sto of (stoResp.data ?? []) as JsonRecord[]) {
      if (!sto.crcp_enabled) continue;
      allShipToCompanyIds.add(String(sto.sending_company_id));
      for (const id of stoCrcpCompaniesMap.get(String(sto.id)) ?? []) allShipToCompanyIds.add(id);
    }
    const shipToCompanyResp = allShipToCompanyIds.size > 0
      ? await serviceRoleClient.schema("erp_master").from("companies")
          .select("id, company_code, company_name, state_name").in("id", [...allShipToCompanyIds])
      : { data: [] };
    const shipToCompanyMap = new Map<string, JsonRecord>((shipToCompanyResp.data ?? []).map((c: JsonRecord) => [String(c.id), c]));

    // Section 145 -- Order in LOT: for a Gate Entry line received against a lot, the lot's balance
    // and the PO's balance, both with THIS Gate Entry line left out of what is already "reserved"
    // (the GRN being posted is what consumes it). INDEPENDENT per line (§8B), fetched in parallel.
    const lotInfoByGeLineId = new Map<string, JsonRecord>();
    await Promise.all(linesList
      .filter((l) => toTrimmedString(l.lot_number) && toTrimmedString(l.po_line_id))
      .map(async (l) => {
        const poLineId = String(l.po_line_id);
        const geLineId = String(l.id);
        const lotNumber = toTrimmedString(l.lot_number);
        const [lotResp, poBalanceResp] = await Promise.all([
          serviceRoleClient.schema("erp_procurement")
            .rpc("po_lot_balances", { p_po_line_ids: [poLineId], p_exclude_ge_line_id: geLineId }),
          serviceRoleClient.schema("erp_procurement")
            .rpc("po_line_available_qty", { p_po_line_id: poLineId, p_exclude_ge_line_id: geLineId }),
        ]);
        if (lotResp.error || poBalanceResp.error) {
          throw new Error("GRN_LOT_BALANCE_LOOKUP_FAILED");
        }
        const lot = ((lotResp.data as JsonRecord[] | null) ?? []).find((row) => toTrimmedString(row.lot_number) === lotNumber);
        lotInfoByGeLineId.set(geLineId, {
          lot_number: lotNumber,
          lot_qty: Number(lot?.lot_qty ?? 0),
          lot_balance_qty: Number(lot?.balance_qty ?? 0),
          po_balance_qty: Number(poBalanceResp.data ?? 0),
        });
      }));

    const resolvedLines = linesList.map((l) => {
      const mat = matMap.get(String(l.material_id));
      const poLine = l.po_line_id ? poLineMap.get(String(l.po_line_id)) : null;
      const po = poLine ? poMap.get(String(poLine.po_id)) : null;
      const vendor = po ? vendorMap.get(String(po.vendor_id)) : null;
      const stoLine = l.sto_line_id ? stoLineMap.get(String(l.sto_line_id)) : null;
      const sto = stoLine ? stoMap.get(String(stoLine.sto_id)) : null;
      const stoSender = !po && sto ? stoSenderMap.get(String(sto.sending_company_id)) ?? null : null;
      // Same figure the post handler uses: transfer price + the conversion cost fixed at FG STO create.
      const stoRate = stoLine && parseNullableNumber(stoLine.transfer_price) !== null
        ? Number(((parseNullableNumber(stoLine.transfer_price) ?? 0) + (parseNullableNumber(stoLine.conversion_cost_per_unit) ?? 0)).toFixed(6))
        : null;
      const deliveryType = toTrimmedString(po?.delivery_type ?? sto?.delivery_type) || "STANDARD";
      const crcpEnabled = Boolean(po?.crcp_enabled ?? sto?.crcp_enabled);
      const shipToOptionIds: string[] = crcpEnabled
        ? [
            String(po ? po.company_id : sto?.sending_company_id),
            ...(po ? poCrcpCompaniesMap.get(String(po.id)) ?? [] : stoCrcpCompaniesMap.get(String(sto?.id)) ?? []),
          ]
        : [];
      const shipToOptions = [...new Set(shipToOptionIds)]
        .map((id) => shipToCompanyMap.get(id))
        .filter((c): c is JsonRecord => Boolean(c))
        .map((c) => ({ id: c.id, company_code: c.company_code, company_name: c.company_name, state_name: c.state_name }));
      const csn = l.csn_id ? csnMap.get(String(l.csn_id)) : null;
      const csnTransporterId = csn?.domestic_transporter_id ?? csn?.transporter_id ?? null;
      const csnTransporter = csnTransporterId ? csnTransporterMap.get(String(csnTransporterId)) : null;
      const existingGrn = grnByLineId.get(String(l.id));
      const lineGrnStatus = existingGrn && existingGrn.status === "POSTED"
        ? "DONE"
        : existingGrn && existingGrn.status === "DRAFT"
        ? "DRAFT"
        : "PENDING";
      const baseUomCode = mat?.base_uom_code ?? null;
      const poUomCode = toTrimmedString(l.uom_code) || null;
      const convKey = `${l.material_id}|${poUomCode}|${baseUomCode}`;
      const conv = (baseUomCode && poUomCode && baseUomCode !== poUomCode)
        ? uomConvMap.get(convKey) ?? null
        : null;
      return {
        ...l,
        material_name: mat?.material_name ?? null,
        pace_code: (mat as JsonRecord | undefined)?.pace_code ?? null,
        document_name: (mat as JsonRecord | undefined)?.document_name ?? null,
        material_type: (mat as JsonRecord | undefined)?.material_type ?? null,
        external_sku: mat?.external_sku ?? null,
        base_uom_code: baseUomCode,
        // Largest pack first (Outer, then Inner); the form adds the Base unit itself.
        uom_alternates: (altUomByMaterial.get(String(l.material_id)) ?? []).sort((a, b) => b.factor - a.factor),
        // FG STO receipts skip Inward QA (see the GRN post handler), so show no QA requirement for them.
        qa_required_on_inward: stoLine && toUpperTrimmedString((mat as JsonRecord | undefined)?.material_type) === "FG"
          ? false
          : mat?.qa_required_on_inward ?? false,
        batch_tracking_required: mat?.batch_tracking_required ?? false,
        expiry_tracking_enabled: mat?.expiry_tracking_enabled ?? false,
        hsn_code: mat?.hsn_code ?? null,
        po_number: po?.po_number ?? null,
        sto_number: sto?.sto_number ?? null,
        po_rate: poLine?.unit_rate ?? stoRate,
        po_gst_terms: po?.gst_terms ?? null,
        vendor_id: po?.vendor_id ?? null,
        // A Gate Entry may legitimately contain lines from several vendors.
        // Carry the selected PO line's vendor details with that line so the
        // GRN form never falls back to the GE's first line vendor.
        vendor_code: vendor?.vendor_code ?? stoSender?.company_code ?? null,
        vendor_name: vendor?.vendor_name ?? stoSender?.company_name ?? null,
        vendor_gst: vendor?.gst_number ?? stoSender?.gst_number ?? null,
        vendor_address: [vendor?.reg_address_line1, vendor?.reg_address_city, vendor?.reg_address_state, vendor?.reg_address_pin]
          .filter(Boolean).join(", ") || [stoSender?.full_address, stoSender?.pin_code].filter(Boolean).join(" - ") || null,
        vendor_type: po?.vendor_type ?? (stoSender ? "STO (Inter-company)" : "DOMESTIC"),
        // §3.7/§3.2.7 -- drives GRNPostFlow's tab-hiding (Bulk, invoice not
        // yet known) and the mandatory Ship-To dropdown (any CRCP GRN).
        delivery_type: deliveryType,
        crcp_enabled: crcpEnabled,
        ship_to_options: shipToOptions,
        csn_invoice_number: csn?.invoice_number ?? null,
        csn_invoice_date: csn?.invoice_date ?? null,
        csn_bl_number: csn?.bl_number ?? null,
        csn_transporter_id: csnTransporterId,
        csn_transporter_name: csnTransporter
          ? `${csnTransporter.transporter_code} — ${csnTransporter.transporter_name}`
          : null,
        csn_lr_number: csn?.lr_number ?? null,
        csn_lr_date: csn?.lr_date ?? null,
        line_grn_status: lineGrnStatus,
        existing_grn_number: existingGrn?.grn_number ?? null,
        existing_grn_id: existingGrn?.id ?? null,
        uom_conversion_factor: conv ? Number(conv.conversion_factor) : null,
        uom_variable_conversion: conv ? Boolean(conv.variable_conversion) : null,
        // Section 145 -- null/absent for every PO that is not ordered in lots.
        lot_number: lotInfoByGeLineId.get(String(l.id))?.lot_number ?? null,
        lot_qty: lotInfoByGeLineId.get(String(l.id))?.lot_qty ?? null,
        lot_balance_qty: lotInfoByGeLineId.get(String(l.id))?.lot_balance_qty ?? null,
        po_balance_qty: lotInfoByGeLineId.get(String(l.id))?.po_balance_qty ?? null,
      };
    });

    // Derive vendor for GE header from first line's PO chain
    const firstPoLine = linesList[0] ? poLineMap.get(String(linesList[0].po_line_id)) : null;
    const firstPo = firstPoLine ? poMap.get(String(firstPoLine.po_id)) : null;
    const firstVendor = firstPo ? vendorMap.get(String(firstPo.vendor_id)) : null;

    return okResponse({
      gate_entry: {
        ...gateEntry,
        vendor_id: firstVendor?.id ?? null,
        vendor_code: firstVendor?.vendor_code ?? resolvedLines[0]?.vendor_code ?? null,
        vendor_name: firstVendor?.vendor_name ?? resolvedLines[0]?.vendor_name ?? null,
        vendor_type: firstPo?.vendor_type ?? resolvedLines[0]?.vendor_type ?? null,
        vendor_gst: firstVendor?.gst_number ?? resolvedLines[0]?.vendor_gst ?? null,
        vendor_address: [firstVendor?.reg_address_line1, firstVendor?.reg_address_city, firstVendor?.reg_address_state, firstVendor?.reg_address_pin].filter(Boolean).join(", ") || resolvedLines[0]?.vendor_address || null,
      },
      lines: resolvedLines,
    }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GE_LINE_GRN_LIST_FAILED";
    const status = message.includes("NOT_FOUND") ? 404 : 500;
    return procurementErrorResponse(req, ctx, message, status, message);
  }
}

// ── GET /api/procurement/grns/material-vendor-doc-names ─────────────────────
export async function getMaterialVendorDocNamesHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const materialId = toTrimmedString(url.searchParams.get("material_id"));
    const vendorId = toTrimmedString(url.searchParams.get("vendor_id"));
    if (!materialId || !vendorId) {
      return procurementErrorResponse(req, ctx, "GRN_ID_REQUIRED", 400, "material_id and vendor_id are required.");
    }
    const { data } = await serviceRoleClient
      .schema("erp_master").from("material_vendor_doc_name")
      .select("doc_name").eq("material_id", materialId).eq("vendor_id", vendorId)
      .order("created_at", { ascending: false });
    return okResponse({ items: (data ?? []).map((r: JsonRecord) => r.doc_name) }, ctx.request_id, req);
  } catch {
    return procurementErrorResponse(req, ctx, "GRN_LIST_FAILED", 500, "Unable to fetch doc names.");
  }
}

// ── POST /api/procurement/grns/from-line ────────────────────────────────────
// New-style: create + post GRN for a single GE line in one call.
export async function createAndPostGRNFromLineHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  let debugBody: JsonRecord | null = null;
  let debugGateEntryLineId = "";
  let debugStorageLocationId = "";
  let debugGrnNumber = "";
  let debugGrnId = "";
  let debugStep = "START";
  let debugContext: Record<string, unknown> = {};
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    debugBody = body;
    console.log("[GRN_FROM_LINE] START user:", ctx.auth_user_id, "body:", JSON.stringify(body));
    const gateEntryLineId = toTrimmedString(body.gate_entry_line_id);
    debugGateEntryLineId = gateEntryLineId;
    if (!gateEntryLineId) {
      return procurementErrorResponse(req, ctx, "GRN_GATE_ENTRY_LINE_REQUIRED", 400, "gate_entry_line_id is required.");
    }

    // Fetch GE line
    const { data: geLine, error: geLineError } = await serviceRoleClient
      .schema("erp_procurement").from("gate_entry_line")
      .select("*").eq("id", gateEntryLineId).single();
    if (geLineError || !geLine) {
      console.error("[GRN_FROM_LINE] GE line not found:", gateEntryLineId, geLineError?.message);
      return procurementErrorResponse(req, ctx, "GRN_GATE_ENTRY_LINE_NOT_FOUND", 404, "Gate entry line not found.");
    }

    // Check no active GRN for this line. §3.9.5 "GRN Split" -- also checks
    // source_gate_entry_line_id, since a split-created GRN carries the GE
    // line reference there instead of gate_entry_line_id (migration
    // 20261002110000's deviation note).
    const { data: existing } = await serviceRoleClient
      .schema("erp_procurement").from("goods_receipt")
      .select("id, status").eq("gate_entry_line_id", gateEntryLineId)
      .in("status", ["DRAFT", "POSTED", "SPLIT"]).maybeSingle();
    if (existing) {
      return procurementErrorResponse(req, ctx, "GRN_ALREADY_EXISTS", 400, "A GRN already exists for this gate entry line.");
    }
    const { data: existingSplit } = await serviceRoleClient
      .schema("erp_procurement").from("goods_receipt")
      .select("id, status").eq("source_gate_entry_line_id", gateEntryLineId)
      .in("status", ["DRAFT", "POSTED"]).maybeSingle();
    if (existingSplit) {
      return procurementErrorResponse(req, ctx, "GRN_ALREADY_EXISTS", 400, "A GRN already exists for this gate entry line.");
    }

    // Fetch GE header
    const { data: gateEntry, error: geError } = await serviceRoleClient
      .schema("erp_procurement").from("gate_entry")
      .select("*").eq("id", String(geLine.gate_entry_id)).single();
    if (geError || !gateEntry) {
      return procurementErrorResponse(req, ctx, "GE_NOT_FOUND", 404, "Gate entry not found.");
    }
    try {
      await assertCompanyScope(ctx, String(gateEntry.company_id));
    } catch {
      return procurementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }

    // Fetch material
    const material = await fetchMaterial(String(geLine.material_id));

    // Resolve PO data
    let poId: string | null = null;
    let poLineData: PurchaseOrderLineRow | null = null;
    let poData: PurchaseOrderRow | null = null;
    let vendorId: string | null = null;
    if (geLine.po_line_id) {
      const bundle = await fetchPoLineBundle(String(geLine.po_line_id));
      poLineData = bundle.poLine;
      poData = bundle.po;
      poId = String(poData.id);
      vendorId = toTrimmedString(poData.vendor_id) || null;
    }

    // §133 gap found 2026-09-11 -- an STO-sourced GE line had no rate
    // fallback at all (poRate below stayed null unless the user typed one
    // in), the STO line was never linked on the GRN row (so the STO's own
    // receipt balance never advanced), and vendor_id stayed null (business
    // owner, 2026-09-11: follow the same convention consignment_note.
    // vendor_id already uses for STO-sourced CSNs -- store the sending
    // company's id there too; resolveVendorName() now falls back from
    // vendor_master to companies exactly like csn.handlers.ts's
    // enrichTrackerRows() does, so PO->vendor / STO->sending company both
    // resolve through the same vendor_name/vendor_code fields).
    let stoLineData: JsonRecord | null = null;
    let stoData: JsonRecord | null = null;
    if (geLine.sto_line_id) {
      const bundle = await fetchStoLineBundle(String(geLine.sto_line_id));
      stoLineData = bundle.stoLine;
      stoData = bundle.sto;
      vendorId = toTrimmedString(stoData.sending_company_id) || null;
    }

    // For a Bulk receipt whose invoice is not with the vehicle, the commercial
    // fields (including invoice Ship-To) are deliberately deferred to Invoice
    // Mapping. Every invoice-known GRN still requires the CRCP Ship-To now.
    const isBulkReceipt = toUpperTrimmedString(poData?.delivery_type ?? stoData?.delivery_type) === "BULK";
    const isBulkNoInvoice = isBulkReceipt
      && !toTrimmedString(geLine.bulk_invoice_number);
    const shipToResult = await resolveShipToValidation(
      poData, stoData, toTrimmedString(body.ship_to_company_id), isBulkNoInvoice,
    );
    if (shipToResult.error) {
      const message = shipToResult.error === "GRN_SHIP_TO_REQUIRED"
        ? "Ship To Location (as mentioned in the vendor's invoice) is required for a CRCP-enabled document."
        : "Selected Ship To company is not in this document's CRCP allow-list.";
      return procurementErrorResponse(req, ctx, shipToResult.error, 400, message);
    }

    // A Bulk GE is the source of its own transport documents because it has
    // no CSN. The GRN form receives those values pre-filled, but Stores may
    // correct them before post. Test property presence (rather than truthiness)
    // so an intentional clear remains blank instead of reviving the old GE
    // value.
    const bodyHas = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
    const bulkText = (key: string, gateEntryValue: unknown): string | null => (
      isBulkReceipt && bodyHas(key)
        ? toTrimmedString(body[key]) || null
        : toTrimmedString(gateEntryValue) || null
    );
    const bulkChallanNumber = bulkText("bulk_challan_number", geLine.bulk_challan_number);
    const bulkChallanDate = bulkText("bulk_challan_date", geLine.bulk_challan_date);
    const bulkContainerNumber = bulkText("bulk_container_number", geLine.bulk_container_number);
    const bulkEwaybillNumber = bulkText("bulk_ewaybill_number", geLine.bulk_ewaybill_number);
    // A Bulk GRN must record the number observed on the physical container.
    // The checkbox is a convenience only: server-side resolution prevents a
    // crafted request from claiming a GE match while storing a different value.
    const physicalContainerMatchesGe = isBulkReceipt && body.physical_container_matches_ge === true;
    const physicalContainerNumber = isBulkReceipt
      ? (physicalContainerMatchesGe
        ? bulkContainerNumber
        : toTrimmedString(body.physical_container_number) || null)
      : null;
    if (isBulkReceipt && !physicalContainerNumber) {
      return procurementErrorResponse(
        req,
        ctx,
        "GRN_PHYSICAL_CONTAINER_REQUIRED",
        400,
        "Physical container number is required for a Bulk GRN.",
      );
    }
    const grnLrNumber = isBulkReceipt && bodyHas("lr_number")
      ? toTrimmedString(body.lr_number) || null
      : toTrimmedString(body.lr_number) || toTrimmedString(geLine.bulk_lr_number) || null;

    // Receipt calculations
    const geQty = parsePositiveNumber(geLine.ge_qty) ?? 0;
    const receivedQty = parseNullableNumber(body.received_qty) ?? geQty;
    if (receivedQty < 0) {
      return procurementErrorResponse(req, ctx, "GRN_RECEIVED_QTY_INVALID", 400, "Received qty cannot be negative.");
    }
    const discrepancyQty = Number((geQty - receivedQty).toFixed(6));
    const discrepancyRemarks = toTrimmedString(body.discrepancy_remarks) || null;
    if (discrepancyQty !== 0 && !discrepancyRemarks) {
      return procurementErrorResponse(req, ctx, "GRN_DISCREPANCY_REMARKS_REQUIRED", 400, "Remarks are required when received qty differs from invoice qty.");
    }
    if (!toTrimmedString(body.transporter_id)) {
      return procurementErrorResponse(req, ctx, "GRN_TRANSPORTER_REQUIRED", 400, "Transporter is required.");
    }

    // UOM conversion: if PO UOM ≠ base UOM, stock qty = received_qty × per_pack_qty
    const baseUomCode = toTrimmedString(material.base_uom_code) || toTrimmedString(geLine.uom_code) || "PCS";
    const poUomCode = toTrimmedString(geLine.uom_code) || baseUomCode;
    const uomMismatch = baseUomCode !== poUomCode;
    const perPackQty = parseNullableNumber(body.per_pack_qty);
    if (uomMismatch && !(perPackQty && perPackQty > 0)) {
      return procurementErrorResponse(req, ctx, "GRN_UOM_CONVERSION_REQUIRED", 400,
        `A positive conversion factor is required: 1 ${poUomCode} = how many ${baseUomCode}.`);
    }
    const stockQty = uomMismatch && perPackQty && perPackQty > 0
      ? Number((receivedQty * perPackQty).toFixed(6))
      : receivedQty;
    if (!baseUomCode) {
      return procurementErrorResponse(req, ctx, "GRN_UOM_REQUIRED", 400, "Material base UOM is not configured.");
    }

    // FG STO receipt: the finished goods were already QA-released by the producing company, so the
    // receiving company books them straight to Unrestricted and raises no Inward QA document,
    // whatever qa_required_on_inward says on the SKU.
    const isFgStoReceipt = Boolean(stoLineData) && toUpperTrimmedString(material.material_type) === "FG";
    const targetStockType: string = isFgStoReceipt
      ? "UNRESTRICTED"
      : material.qa_required_on_inward ? "QUALITY_INSPECTION" : "UNRESTRICTED";

    // Storage location
    const storageLocationId = toTrimmedString(body.storage_location_id) || null;
    debugStorageLocationId = storageLocationId || "";
    if (!storageLocationId) {
      return procurementErrorResponse(req, ctx, "GRN_STORAGE_REQUIRED", 400, "Storage location is required.");
    }
    await verifyLocationMapped(String(gateEntry.company_id), storageLocationId);
    const pidBlocked = await hasPhysicalInventoryBlock(String(gateEntry.company_id), String(geLine.material_id), storageLocationId, targetStockType);
    if (pidBlocked) {
      return procurementErrorResponse(req, ctx, "MATERIAL_POSTING_BLOCKED", 409, "Material has an active physical inventory count in progress.");
    }

    // Accounts
    const rateConfirmed = body.rate_confirmed === true;
    const poRate = parseNullableNumber(body.po_rate) ?? parseNullableNumber(poLineData?.unit_rate) ?? (stoLineData && parseNullableNumber(stoLineData.transfer_price) !== null
      ? Number(((parseNullableNumber(stoLineData.transfer_price) ?? 0) + (parseNullableNumber(stoLineData.conversion_cost_per_unit) ?? 0)).toFixed(6))
      : null);
    const invoiceRate = parseNullableNumber(body.invoice_rate);
    const gstPct = parseNullableNumber(body.gst_pct);
    if (!isBulkNoInvoice && gstPct === null) {
      return procurementErrorResponse(req, ctx, "GRN_GST_REQUIRED", 400,
        "GST % from the invoice is required. Enter 0 when the invoice is zero-rated.");
    }
    // GST basis (business owner 2026-11-06): when the PO rate is GST-INCLUSIVE it already carries the invoice GST %,
    // so the rate that values stock / feeds AC01 (taxable value, landed cost, payable = net x (1 + GST)) is the NET of
    // GST -- GST is creditable (ITC), not a cost, and adding it on top again overstated taxable value, GST and
    // payable by the GST % (e.g. 25 MT x 6000 incl. 18% showed 1,77,000 instead of 1,50,000). `po_rate` keeps the
    // PO's own (gross) figure. Without a GST % at post time (invoice-later Bulk receipt) the rate cannot be netted
    // here and stays as quoted.
    const poGstTerms = toUpperTrimmedString(poData?.gst_terms);
    const grossGrnRate = rateConfirmed ? (poRate ?? 0) : 0;
    const effectiveGrnRate = poGstTerms === "INCLUSIVE" && gstPct !== null && gstPct > 0
      ? Number((grossGrnRate / (1 + gstPct / 100)).toFixed(6))
      : grossGrnRate;
    // grn_rate is quoted per the PO/transaction UOM (e.g. per PKT) — stock is
    // valued per base UOM (e.g. per NOS), so divide by the same pack factor
    // used to convert stockQty above, or the value posted to stock is wrong
    // by a factor of perPackQty.
    const baseUomRate = uomMismatch && perPackQty && perPackQty > 0
      ? Number((effectiveGrnRate / perPackQty).toFixed(6))
      : effectiveGrnRate;

    // Expiry
    const expiryTypeRaw = toUpperTrimmedString(body.expiry_type);
    const expiryType = EXPIRY_TYPES.has(expiryTypeRaw) ? expiryTypeRaw : "N_A";
    let expiryDate: string | null = null;
    if (expiryType === "DATE") {
      expiryDate = toTrimmedString(body.expiry_date) || null;
    } else if (expiryType === "SPAN" && body.shelf_life_months) {
      const geDate = new Date(String(gateEntry.ge_date ?? todayIsoDate()));
      geDate.setMonth(geDate.getMonth() + Number(body.shelf_life_months));
      expiryDate = geDate.toISOString().slice(0, 10);
    }

    const grnDate = toTrimmedString(body.grn_date) || todayIsoDate();

    // Create GRN
    debugStep = "GENERATE_GRN_NUMBER";
    const grnNumber = await generateProcurementDocNumber("GRN");
    debugGrnNumber = grnNumber;
    debugContext = {
      company_id: String(gateEntry.company_id),
      gate_entry_id: String(geLine.gate_entry_id),
      gate_entry_line_id: gateEntryLineId,
      po_id: poId,
      po_line_id: geLine.po_line_id ?? null,
      material_id: geLine.material_id,
      storage_location_id: storageLocationId,
      ge_qty: geQty,
      received_qty: receivedQty,
      stock_qty: stockQty,
      po_uom_code: poUomCode,
      base_uom_code: baseUomCode,
      target_stock_type: targetStockType,
      po_rate: poRate,
      invoice_rate: invoiceRate,
      effective_grn_rate: effectiveGrnRate,
      base_uom_rate: baseUomRate,
      discrepancy_qty: discrepancyQty,
      rate_confirmed: rateConfirmed,
      uom_mismatch: uomMismatch,
      per_pack_qty: perPackQty,
      batch_lot_number: toTrimmedString(body.batch_lot_number) || null,
      expiry_type: expiryType,
      expiry_date: expiryDate,
      grn_date: grnDate,
    };
    console.log("[GRN_FROM_LINE] CONTEXT", JSON.stringify({
      request_id: ctx.request_id,
      auth_user_id: ctx.auth_user_id,
      grn_number: grnNumber,
      ...debugContext,
    }));
    debugStep = "INSERT_GRN_DRAFT";
    const { data: grn, error: grnError } = await serviceRoleClient
      .schema("erp_procurement").from("goods_receipt")
      .insert({
        grn_number: grnNumber,
        grn_date: grnDate,
        posting_date: grnDate,
        company_id: gateEntry.company_id,
        vendor_id: vendorId,
        gate_entry_id: String(geLine.gate_entry_id),
        gate_entry_line_id: gateEntryLineId,
        po_id: poId,
        po_line_id: geLine.po_line_id ?? null,
        sto_id: stoData?.id ?? null,
        sto_line_id: geLine.sto_line_id ?? null,
        material_id: geLine.material_id,
        storage_location_id: storageLocationId,
        movement_type_code: "P101",
        status: "DRAFT",
        // Receipt
        ge_qty: geQty,
        received_qty: receivedQty,
        // AC01 Considered Qty (business owner, 2026-08-26) -- always prefilled
        // from Invoice Qty (ge_qty) at creation, user-editable in AC01's drawer
        // thereafter. Drives Payable + Landed Cost/unit, never received_qty.
        considered_qty: geQty,
        // Rates on this GRN are in the PO/STO line's currency; AC01 converts to INR with the BOE exchange rate.
        po_currency_code: toUpperTrimmedString(poLineData?.currency_code ?? stoLineData?.currency_code) || "INR",
        uom_code: geLine.uom_code ?? material.base_uom_code,
        discrepancy_qty: discrepancyQty,
        discrepancy_remarks: discrepancyRemarks,
        target_stock_type: targetStockType,
        batch_lot_number: toTrimmedString(body.batch_lot_number) || null,
        expiry_type: expiryType,
        expiry_date: expiryDate,
        shelf_life_months: body.shelf_life_months ? Number(body.shelf_life_months) : null,
        per_pack_qty: parseNullableNumber(body.per_pack_qty),
        // Documents -- §3.9.2 "GRN Invoice Mapping": for a Bulk GE line whose
        // invoice wasn't yet known, body.invoice_number/date are always empty
        // (GRNPostFlow hides those tabs for this case), so these fall back to
        // whatever the GE line itself carried (blank unless the vendor's
        // invoice genuinely travelled with the truck) -- never re-typed.
        invoice_number: toTrimmedString(body.invoice_number) || toTrimmedString(geLine.bulk_invoice_number) || null,
        invoice_date: toTrimmedString(body.invoice_date) || toTrimmedString(geLine.bulk_invoice_date) || null,
        bl_number: toTrimmedString(body.bl_number) || null,
        bl_date: toTrimmedString(body.bl_date) || null,
        boe_number: toTrimmedString(body.boe_number) || null,
        boe_date: toTrimmedString(body.boe_date) || null,
        // §3.7 Bulk Gate Entry logistics -- persisted GE values pre-fill the
        // Transporter tab; any Stores correction is persisted on this GRN.
        bulk_challan_number: bulkChallanNumber,
        bulk_challan_date: bulkChallanDate,
        bulk_container_number: bulkContainerNumber,
        bulk_ewaybill_number: bulkEwaybillNumber,
        physical_container_number: physicalContainerNumber,
        physical_container_matches_ge: physicalContainerMatchesGe,
        rst_number: toTrimmedString(geLine.rst_number) || null,
        // Transporter
        transporter_id: toTrimmedString(body.transporter_id) || null,
        last_mile_transporter_id: toTrimmedString(body.last_mile_transporter_id) || null,
        lr_number: grnLrNumber,
        lr_date: toTrimmedString(body.lr_date) || null,
        // Material
        invoice_name: toTrimmedString(body.invoice_name) || null,
        hsn_code: toTrimmedString(body.hsn_code) || null,
        // Accounts
        po_rate: poRate,
        invoice_rate: invoiceRate,
        rate_confirmed: rateConfirmed,
        gst_pct: parseNullableNumber(body.gst_pct),
        grn_rate: effectiveGrnRate,
        // §3.2.7 "GRN-level Ship To Leg capture"
        ship_to_company_id: shipToResult.shipToCompanyId,
        created_by: ctx.auth_user_id,
      })
      .select("*").single();

    if (grnError || !grn) {
      console.error("[GRN_FROM_LINE] GRN INSERT failed:", JSON.stringify({
        request_id: ctx.request_id,
        grn_number: grnNumber,
        step: debugStep,
        context: debugContext,
        error: grnError,
      }));
      return procurementErrorResponse(req, ctx, "GRN_CREATE_FAILED", 500, "Unable to create GRN.");
    }
    console.log("[GRN_FROM_LINE] GRN created DRAFT:", grn.id, "grn_number:", grnNumber);
    debugGrnId = String(grn.id);

    // All steps after this point must succeed. If anything fails, delete the DRAFT GRN so
    // there is no half-created record — the caller can safely retry from scratch.
    async function rollbackGrn() {
      await serviceRoleClient.schema("erp_procurement").from("goods_receipt")
        .delete().eq("id", String(grn.id));
    }

    // §106: Material Document for this GRN receipt; grn_number becomes the reference.
    debugStep = "GENERATE_MATERIAL_DOC_NUMBER";
    const grnMatDoc = await generateMaterialDocNumber(String(gateEntry.company_id));

    // Post stock movement
    debugStep = "POST_STOCK_MOVEMENT";
    const postingResp = await serviceRoleClient.schema("erp_inventory")
      .rpc("post_stock_movement", {
        p_document_number: grnNumber,
        p_document_date: grnDate,
        p_posting_date: grnDate,
        p_movement_type_code: "P101",
        p_company_id: gateEntry.company_id,
        p_storage_location_id: storageLocationId,
        p_material_id: geLine.material_id,
        p_quantity: stockQty,
        p_base_uom_code: baseUomCode,
        p_unit_value: baseUomRate,
        p_stock_type_code: targetStockType,
        p_direction: "IN",
        p_posted_by: ctx.auth_user_id,
        p_reversal_of_id: null,
        p_material_doc_number: grnMatDoc.docNumber,
        p_material_doc_year: grnMatDoc.docYear,
        p_reference_document_number: grnNumber,
        p_reference_document_type: "GRN",
        p_reference_document_id: grn.id ?? null,
      });

    if (postingResp.error || !Array.isArray(postingResp.data) || postingResp.data.length === 0) {
      console.error("[GRN_FROM_LINE] stock posting RPC failed. grn_number:", grnNumber,
        "material_id:", geLine.material_id, "storage_location_id:", storageLocationId,
        "company_id:", gateEntry.company_id, "stockQty:", stockQty, "baseUomCode:", baseUomCode,
        "targetStockType:", targetStockType, "rpc_error:", JSON.stringify(postingResp.error),
        "rpc_data:", JSON.stringify(postingResp.data));
      await rollbackGrn();
      return procurementErrorResponse(req, ctx, "GRN_POST_RPC_FAILED", 500, "Stock posting failed.");
    }
    console.log("[GRN_FROM_LINE] stock posted OK. grn_number:", grnNumber, "stock_doc:", postingResp.data[0]);

    const postingRow = postingResp.data[0] as JsonRecord;

    // Mark GRN as POSTED
    debugStep = "MARK_GRN_POSTED";
    const grnPostedUpdate = await serviceRoleClient.schema("erp_procurement").from("goods_receipt")
      .update({
        status: "POSTED",
        stock_document_id: postingRow.stock_document_id ?? null,
        stock_ledger_id: postingRow.stock_ledger_id ?? null,
        posted_by: ctx.auth_user_id,
        posted_at: new Date().toISOString(),
        last_updated_at: new Date().toISOString(),
      })
      .eq("id", String(grn.id));
    if (grnPostedUpdate.error) {
      console.error("[GRN_FROM_LINE] MARK_GRN_POSTED_FAILED", JSON.stringify({
        request_id: ctx.request_id,
        grn_number: grnNumber,
        grn_id: grn.id,
        posting_row: postingRow,
        error: grnPostedUpdate.error,
      }));
      await rollbackGrn();
      throw new Error("GRN_MARK_POSTED_FAILED");
    }

    // Mark GE line as done
    debugStep = "MARK_GATE_ENTRY_LINE_POSTED";
    const geLineUpdate = await serviceRoleClient.schema("erp_procurement").from("gate_entry_line")
      .update({ grn_posted: true }).eq("id", gateEntryLineId);
    if (geLineUpdate.error) {
      console.error("[GRN_FROM_LINE] GATE_ENTRY_LINE_UPDATE_FAILED", JSON.stringify({
        request_id: ctx.request_id,
        grn_number: grnNumber,
        gate_entry_line_id: gateEntryLineId,
        error: geLineUpdate.error,
      }));
      throw new Error("GRN_GATE_ENTRY_LINE_UPDATE_FAILED");
    }

    // STO line update -- §133 gap fix, same shape as the PO branch below.
    if (geLine.sto_line_id) {
      debugStep = "UPDATE_STO_LINE_RECEIPT";
      await updateStoLineReceipt(String(geLine.sto_line_id), receivedQty);
    }

    // PO line update
    if (geLine.po_line_id) {
      debugStep = "UPDATE_PO_LINE_RECEIPT";
      await updatePoLineReceipt(String(geLine.po_line_id), receivedQty);
      if (poLineData?.vendor_material_info_id) {
        debugStep = "UPDATE_VENDOR_MATERIAL_INFO";
        const vmiUpdate = await serviceRoleClient.schema("erp_master").from("vendor_material_info")
          .update({ last_purchase_price: effectiveGrnRate, last_grn_date: grnDate })
          .eq("id", String(poLineData.vendor_material_info_id));
        if (vmiUpdate.error) {
          console.error("[GRN_FROM_LINE] VMI_UPDATE_FAILED", JSON.stringify({
            request_id: ctx.request_id,
            grn_number: grnNumber,
            vendor_material_info_id: poLineData.vendor_material_info_id,
            effective_grn_rate: effectiveGrnRate,
            grn_date: grnDate,
            error: vmiUpdate.error,
          }));
          throw new Error("GRN_VENDOR_MATERIAL_INFO_UPDATE_FAILED");
        }
      }
    }

    // QA document
    if (!isFgStoReceipt && (targetStockType === "QUALITY_INSPECTION" || Boolean(material.qa_required_on_inward))) {
      debugStep = "CREATE_QA_DOCUMENT";
      await createQaDocumentForGrn(
        ctx, grn as GrnRow,
        String(geLine.material_id),
        stockQty,
        baseUomCode,
        targetStockType,
        toTrimmedString(grn.batch_lot_number) || null,
        geLine.po_line_id ? String(geLine.po_line_id) : null,
        null,
      );
    }

    // CSN sync-back
    const csnId = toTrimmedString(geLine.csn_id);
    if (csnId) {
      debugStep = "SYNC_CSN";
      const vendorType = toUpperTrimmedString(poData?.vendor_type) || "DOMESTIC";
      // GRN only ever ADDS document data to the CSN: a field the GRN form left blank must not
      // wipe a value already on the CSN (BL Date / BOE entered earlier on the tracker were being
      // overwritten with null on every import GRN, which also blanked ATD).
      const csnPatch: JsonRecord = {
        status: "GRD",
        grn_id: grn.id,
        grn_date: grnDate,
        received_qty: receivedQty,
        total_received_qty: receivedQty,
        last_updated_at: new Date().toISOString(),
      };
      const setIfPresent = (key: string, value: unknown) => {
        const text = toTrimmedString(value);
        if (text) csnPatch[key] = value;
      };
      setIfPresent("invoice_number", grn.invoice_number);
      setIfPresent("invoice_date", grn.invoice_date);
      if (vendorType === "DOMESTIC") {
        setIfPresent("domestic_transporter_id", grn.transporter_id);
        setIfPresent("lr_number", grn.lr_number);
        setIfPresent("lr_date", grn.lr_date);
      } else {
        setIfPresent("transporter_id", grn.transporter_id);
        setIfPresent("bl_number", grn.bl_number);
        setIfPresent("bl_date", grn.bl_date);
        setIfPresent("boe_number", grn.boe_number);
        setIfPresent("boe_date", grn.boe_date);
        setIfPresent("lr_number_port_to_plant", grn.lr_number);
        setIfPresent("post_clearance_lr_date", grn.lr_date);
      }
      const csnUpdate = await serviceRoleClient.schema("erp_procurement").from("consignment_note")
        .update(csnPatch).eq("id", csnId);
      if (csnUpdate.error) {
        console.error("[GRN_FROM_LINE] CSN_SYNC_FAILED", JSON.stringify({
          request_id: ctx.request_id,
          grn_number: grnNumber,
          csn_id: csnId,
          csn_patch: csnPatch,
          error: csnUpdate.error,
        }));
        throw new Error("GRN_CSN_SYNC_FAILED");
      }
    }

    // Save material_vendor_doc_name if new invoice_name given
    const invoiceName = toTrimmedString(grn.invoice_name);
    if (invoiceName && vendorId && grn.material_id) {
      debugStep = "UPSERT_MATERIAL_VENDOR_DOC_NAME";
      const docNameUpsert = await serviceRoleClient.schema("erp_master").from("material_vendor_doc_name")
        .upsert(
          { material_id: String(grn.material_id), vendor_id: vendorId, doc_name: invoiceName },
          { onConflict: "material_id,vendor_id,doc_name", ignoreDuplicates: true },
        );
      if (docNameUpsert.error) {
        console.error("[GRN_FROM_LINE] DOC_NAME_UPSERT_FAILED", JSON.stringify({
          request_id: ctx.request_id,
          grn_number: grnNumber,
          material_id: String(grn.material_id),
          vendor_id: vendorId,
          invoice_name: invoiceName,
          error: docNameUpsert.error,
        }));
        throw new Error("GRN_DOC_NAME_UPSERT_FAILED");
      }
    }

    // Write HSN Code through to Material Master -- GRN's "Material" tab is often the first
    // point HSN gets captured, so entering/correcting it here should populate the master
    // record too, and the next GRN for the same material auto-pre-fills it.
    const hsnCode = toTrimmedString(grn.hsn_code);
    if (hsnCode && grn.material_id) {
      debugStep = "UPDATE_MATERIAL_HSN_CODE";
      const hsnUpdate = await serviceRoleClient.schema("erp_master").from("material_master")
        .update({ hsn_code: hsnCode })
        .eq("id", String(grn.material_id));
      if (hsnUpdate.error) {
        console.error("[GRN_FROM_LINE] MATERIAL_HSN_UPDATE_FAILED", JSON.stringify({
          request_id: ctx.request_id,
          grn_number: grnNumber,
          material_id: String(grn.material_id),
          hsn_code: hsnCode,
          error: hsnUpdate.error,
        }));
        throw new Error("GRN_MATERIAL_HSN_UPDATE_FAILED");
      }
    }

    // Check if all GE lines posted → update GE status
    const { data: geLines } = await serviceRoleClient.schema("erp_procurement").from("gate_entry_line")
      .select("grn_posted").eq("gate_entry_id", String(geLine.gate_entry_id));
    const allPosted = (geLines ?? []).every((l: JsonRecord) => l.grn_posted === true);
    if (allPosted) {
      debugStep = "MARK_GATE_ENTRY_POSTED";
      const geHeaderUpdate = await serviceRoleClient.schema("erp_procurement").from("gate_entry")
        .update({ status: "GRN_POSTED", last_updated_at: new Date().toISOString() })
        .eq("id", String(geLine.gate_entry_id));
      if (geHeaderUpdate.error) {
        console.error("[GRN_FROM_LINE] GATE_ENTRY_UPDATE_FAILED", JSON.stringify({
          request_id: ctx.request_id,
          grn_number: grnNumber,
          gate_entry_id: String(geLine.gate_entry_id),
          error: geHeaderUpdate.error,
        }));
        throw new Error("GRN_GATE_ENTRY_UPDATE_FAILED");
      }
    }

    console.log("[GRN_FROM_LINE] SUCCESS grn_number:", grnNumber, "status: POSTED");
    return okResponse(await hydrateGrn(String(grn.id)), ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GRN_CREATE_FAILED";
    if (debugGrnId) {
      const rollbackResult = await serviceRoleClient
        .schema("erp_procurement")
        .from("goods_receipt")
        .delete()
        .eq("id", debugGrnId)
        .eq("status", "DRAFT");
      if (rollbackResult.error) {
        console.error("[GRN_FROM_LINE] ROLLBACK_DELETE_FAILED", JSON.stringify({
          request_id: ctx.request_id,
          grn_id: debugGrnId,
          grn_number: debugGrnNumber || null,
          step: debugStep,
          error: rollbackResult.error,
        }));
      } else {
        console.log("[GRN_FROM_LINE] ROLLBACK_DELETE_OK", JSON.stringify({
          request_id: ctx.request_id,
          grn_id: debugGrnId,
          grn_number: debugGrnNumber || null,
          step: debugStep,
        }));
      }
    }
    console.error("[GRN_FROM_LINE] UNHANDLED ERROR:", JSON.stringify({
      request_id: ctx.request_id,
      auth_user_id: ctx.auth_user_id,
      step: debugStep,
      gate_entry_line_id: debugGateEntryLineId || null,
      storage_location_id: debugStorageLocationId || null,
      grn_number: debugGrnNumber || null,
      grn_id: debugGrnId || null,
      context: debugContext,
      body: debugBody,
      error_message: message,
      error_stack: error instanceof Error ? error.stack : String(error),
    }));
    const status = message.includes("REQUIRED") ? 400 : message.includes("NOT_FOUND") ? 404 : 500;
    return procurementErrorResponse(req, ctx, message, status, message);
  }
}

// ── GET /api/procurement/grns ────────────────────────────────────────────────
export async function listGRNsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = await getCompanyScope(ctx, url.searchParams.get("company_id") ?? undefined);
    const status = toUpperTrimmedString(url.searchParams.get("status"));
    const vendorId = toTrimmedString(url.searchParams.get("vendor_id"));
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));
    const limit = parsePositiveInt(url.searchParams.get("limit"), 50);
    const offset = parseNonNegativeInt(url.searchParams.get("offset"), 0);

    let query = serviceRoleClient
      .schema("erp_procurement").from("goods_receipt")
      .select("id, grn_number, grn_date, status, company_id, vendor_id, gate_entry_id, gate_entry_line_id, source_gate_entry_line_id, material_id, received_qty, uom_code, po_id, invoice_number, invoice_date, transporter_id, lr_number, lr_date, rst_number", { count: "exact" })
      .order("grn_date", { ascending: false })
      // Tie-break: callers page through this list (limit/offset); without a unique second key, rows that share a
      // grn_date can repeat or vanish between pages.
      .order("id", { ascending: true })
      .range(offset, offset + limit - 1);

    if (companyId) query = query.eq("company_id", companyId);
    if (status && GRN_STATUSES.has(status)) query = query.eq("status", status);
    if (vendorId) query = query.eq("vendor_id", vendorId);
    if (dateFrom) query = query.gte("grn_date", dateFrom);
    if (dateTo) query = query.lte("grn_date", dateTo);

    const { data, error, count } = await query;
    if (error) {
      return procurementErrorResponse(req, ctx, "GRN_LIST_FAILED", 500, "Unable to list GRNs.");
    }

    const rows = (data ?? []) as JsonRecord[];
    const totalCount = typeof count === "number" ? count : rows.length;
    if (rows.length === 0) return okResponse({ items: [], total: totalCount }, ctx.request_id, req);

    // Bulk resolve FKs
    const vendorIds = [...new Set(rows.map((r) => String(r.vendor_id ?? "")).filter(Boolean))];
    const materialIds = [...new Set(rows.map((r) => String(r.material_id ?? "")).filter(Boolean))];
    const geIds = [...new Set(rows.map((r) => String(r.gate_entry_id ?? "")).filter(Boolean))];
    const transporterIds = [...new Set(rows.map((r) => String(r.transporter_id ?? "")).filter(Boolean))];

    // Every id-list read is chunked (§8E) and a failed read is an error, not a silently blank name.
    let vendorRows: JsonRecord[]; let matRows: JsonRecord[]; let geRows: JsonRecord[]; let transporterRows: JsonRecord[];
    try {
      [vendorRows, matRows, geRows, transporterRows] = await Promise.all([
        fetchInChunks<JsonRecord>(vendorIds, (idChunk) => serviceRoleClient.schema("erp_master").from("vendor_master")
          .select("id, vendor_code, vendor_name").in("id", idChunk)),
        fetchInChunks<JsonRecord>(materialIds, (idChunk) => serviceRoleClient.schema("erp_master").from("material_master")
          .select("id, pace_code, material_name").in("id", idChunk)),
        fetchInChunks<JsonRecord>(geIds, (idChunk) => serviceRoleClient.schema("erp_procurement").from("gate_entry")
          .select("id, ge_number").in("id", idChunk)),
        fetchInChunks<JsonRecord>(transporterIds, (idChunk) => serviceRoleClient.schema("erp_master").from("transporter_master")
          .select("id, transporter_code, transporter_name").in("id", idChunk)),
      ]);
    } catch {
      return procurementErrorResponse(req, ctx, "GRN_LIST_FAILED", 500, "Unable to list GRNs.");
    }

    // For old-style GRNs, fetch total_qty from lines. A GRN created by the
    // Bulk Invoice Split intentionally has no gate_entry_line_id (the legacy
    // unique index still protects that column), but has source_gate_entry_line_id
    // and its own header received_qty. It is therefore new-style for quantity
    // display, not an old-style header with missing goods_receipt_line rows.
    const oldStyleIds = rows
      .filter((r) => !r.gate_entry_line_id && !r.source_gate_entry_line_id)
      .map((r) => String(r.id));
    let lineQtyMap = new Map<string, number>();
    if (oldStyleIds.length > 0) {
      let lineQtyRows: JsonRecord[];
      try {
        lineQtyRows = await fetchInChunks<JsonRecord>(oldStyleIds, (idChunk) => serviceRoleClient
          .schema("erp_procurement").from("goods_receipt_line")
          .select("grn_id, received_qty").in("grn_id", idChunk));
      } catch {
        return procurementErrorResponse(req, ctx, "GRN_LIST_FAILED", 500, "Unable to list GRNs.");
      }
      for (const lr of lineQtyRows) {
        const prev = lineQtyMap.get(String(lr.grn_id)) ?? 0;
        lineQtyMap.set(String(lr.grn_id), prev + (parseNullableNumber(lr.received_qty) ?? 0));
      }
    }

    const vendorMap = new Map(vendorRows.map((v) => [v.id, v]));
    const matMap = new Map(matRows.map((m) => [m.id, m]));
    const geMap = new Map(geRows.map((g) => [g.id, g]));
    const transporterMap = new Map(transporterRows.map((t) => [t.id, t]));

    const enriched = rows.map((r) => {
      const vendor = vendorMap.get(String(r.vendor_id));
      const mat = matMap.get(String(r.material_id));
      const ge = geMap.get(String(r.gate_entry_id));
      const transporter = transporterMap.get(String(r.transporter_id));
      const isNewStyle = Boolean(r.gate_entry_line_id || r.source_gate_entry_line_id);
      const totalQty = isNewStyle
        ? (parseNullableNumber(r.received_qty) ?? 0)
        : (lineQtyMap.get(String(r.id)) ?? 0);
      return {
        id: r.id,
        grn_number: r.grn_number,
        grn_date: r.grn_date,
        status: r.status,
        // vendor_id was never sent, so RTV Create's vendor-name search (vendorMap.get(row.vendor_id)) could not match.
        vendor_id: r.vendor_id ?? null,
        vendor_code: vendor?.vendor_code ?? null,
        vendor_name: vendor?.vendor_name ?? null,
        material_code: mat?.pace_code ?? null,
        material_name: mat?.material_name ?? null,
        ge_number: ge?.ge_number ?? null,
        received_qty: Number(totalQty.toFixed(6)),
        uom_code: r.uom_code ?? null,
        invoice_number: r.invoice_number ?? null,
        invoice_date: r.invoice_date ?? null,
        transporter_code: transporter?.transporter_code ?? null,
        transporter_name: transporter?.transporter_name ?? null,
        lr_number: r.lr_number ?? null,
        lr_date: r.lr_date ?? null,
        rst_number: r.rst_number ?? null,
      };
    });

    return okResponse({ items: enriched, total: totalCount }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GRN_LIST_FAILED";
    const status = message === "COMPANY_SCOPE_VIOLATION" ? 403 : 500;
    return procurementErrorResponse(req, ctx, message, status, message);
  }
}

// ── GET /api/procurement/grn-report ──────────────────────────────────────────
// GRN register report (two-page screen): every GRN in the date range in ONE response -- no limit/offset, so the
// grid and its Excel export hold all of them. Same ACL as the list (PROC_GRN_LIST:VIEW), same company scope.
// Filters: company_id, date_from/date_to, statuses, material_ids, material_types (comma lists). Every read fails
// loudly: a failed read is an error, never a silently thinner register.
export async function getGrnReportHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = await getCompanyScope(ctx, url.searchParams.get("company_id") ?? undefined);
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));
    const parseList = (raw: string | null): string[] =>
      [...new Set(String(raw ?? "").split(",").map((value) => value.trim()).filter(Boolean))];
    const statuses = parseList(url.searchParams.get("statuses")).map((value) => value.toUpperCase()).filter((value) => GRN_STATUSES.has(value));
    const materialIds = parseList(url.searchParams.get("material_ids"));
    const materialTypes = parseList(url.searchParams.get("material_types")).map((value) => value.toUpperCase());

    // 1. GRN headers, read in pages of 1000 (PostgREST returns at most 1000 rows per request).
    const grnRows: JsonRecord[] = [];
    for (let from = 0; ; from += 1000) {
      let query = serviceRoleClient
        .schema("erp_procurement").from("goods_receipt")
        .select("id, grn_number, grn_date, status, company_id, vendor_id, gate_entry_id, gate_entry_line_id, source_gate_entry_line_id, material_id, received_qty, uom_code, invoice_number, invoice_date, transporter_id, lr_number, lr_date, rst_number")
        .order("grn_date", { ascending: false })
        .order("id", { ascending: true });
      if (companyId) query = query.eq("company_id", companyId);
      if (statuses.length > 0) query = query.in("status", statuses);
      if (dateFrom) query = query.gte("grn_date", dateFrom);
      if (dateTo) query = query.lte("grn_date", dateTo);
      const { data, error } = await query.range(from, from + 999);
      if (error) return procurementErrorResponse(req, ctx, "GRN_REPORT_FAILED", 500, "Unable to load the GRN report.");
      grnRows.push(...((data ?? []) as JsonRecord[]));
      if ((data ?? []).length < 1000) break;
    }
    if (grnRows.length === 0) return okResponse({ items: [], total: 0 }, ctx.request_id, req);

    // 2. Materials first: the Item Type filter needs each row's material type.
    const ids = (key: string) => [...new Set(grnRows.map((row) => String(row[key] ?? "")).filter(Boolean))];
    let matRows: JsonRecord[];
    try {
      matRows = await fetchInChunks<JsonRecord>(ids("material_id"), (idChunk) => serviceRoleClient.schema("erp_master").from("material_master")
        .select("id, pace_code, material_name, material_type").in("id", idChunk));
    } catch {
      return procurementErrorResponse(req, ctx, "GRN_REPORT_FAILED", 500, "Unable to load the GRN report.");
    }
    const matMap = new Map(matRows.map((material) => [String(material.id), material]));
    const candidates = grnRows.map((row): GrnReportRow & JsonRecord => ({
      ...row,
      id: String(row.id),
      status: String(row.status ?? ""),
      material_id: toTrimmedString(row.material_id) || null,
      material_type: toTrimmedString(matMap.get(String(row.material_id))?.material_type) || null,
    }));
    const kept = filterGrnReportRows(candidates, { statuses, materialIds, materialTypes });
    if (kept.length === 0) return okResponse({ items: [], total: 0 }, ctx.request_id, req);

    // 3. Vendors / gate entries / transporters / old-style received qty for the rows that survived.
    const keptIds = (key: string) => [...new Set(kept.map((row) => String(row[key] ?? "")).filter(Boolean))];
    const oldStyleIds = kept.filter((row) => !row.gate_entry_line_id && !row.source_gate_entry_line_id).map((row) => String(row.id));
    let vendorRows: JsonRecord[]; let geRows: JsonRecord[]; let transporterRows: JsonRecord[]; let lineQtyRows: JsonRecord[];
    try {
      [vendorRows, geRows, transporterRows, lineQtyRows] = await Promise.all([
        fetchInChunks<JsonRecord>(keptIds("vendor_id"), (idChunk) => serviceRoleClient.schema("erp_master").from("vendor_master")
          .select("id, vendor_code, vendor_name").in("id", idChunk)),
        fetchInChunks<JsonRecord>(keptIds("gate_entry_id"), (idChunk) => serviceRoleClient.schema("erp_procurement").from("gate_entry")
          .select("id, ge_number").in("id", idChunk)),
        fetchInChunks<JsonRecord>(keptIds("transporter_id"), (idChunk) => serviceRoleClient.schema("erp_master").from("transporter_master")
          .select("id, transporter_code, transporter_name").in("id", idChunk)),
        fetchInChunks<JsonRecord>(oldStyleIds, (idChunk) => serviceRoleClient.schema("erp_procurement").from("goods_receipt_line")
          .select("grn_id, received_qty").in("grn_id", idChunk)),
      ]);
    } catch {
      return procurementErrorResponse(req, ctx, "GRN_REPORT_FAILED", 500, "Unable to load the GRN report.");
    }
    const vendorMap = new Map(vendorRows.map((vendor) => [String(vendor.id), vendor]));
    const geMap = new Map(geRows.map((entry) => [String(entry.id), entry]));
    const transporterMap = new Map(transporterRows.map((transporter) => [String(transporter.id), transporter]));
    // An old-style GRN keeps its quantity on goods_receipt_line; a new-style / invoice-split GRN has its own header qty.
    const lineQtyMap = new Map<string, number>();
    for (const lineRow of lineQtyRows) {
      const key = String(lineRow.grn_id);
      lineQtyMap.set(key, (lineQtyMap.get(key) ?? 0) + (parseNullableNumber(lineRow.received_qty) ?? 0));
    }

    const items = kept.map((row) => {
      const vendor = vendorMap.get(String(row.vendor_id));
      const material = matMap.get(String(row.material_id));
      const transporter = transporterMap.get(String(row.transporter_id));
      const isNewStyle = Boolean(row.gate_entry_line_id || row.source_gate_entry_line_id);
      const totalQty = isNewStyle ? (parseNullableNumber(row.received_qty) ?? 0) : (lineQtyMap.get(String(row.id)) ?? 0);
      return {
        id: row.id,
        grn_number: row.grn_number,
        grn_date: row.grn_date,
        status: row.status,
        vendor_id: row.vendor_id ?? null,
        vendor_code: vendor?.vendor_code ?? null,
        vendor_name: vendor?.vendor_name ?? null,
        material_code: material?.pace_code ?? null,
        material_name: material?.material_name ?? null,
        material_type: row.material_type,
        ge_number: geMap.get(String(row.gate_entry_id))?.ge_number ?? null,
        received_qty: Number(totalQty.toFixed(6)),
        uom_code: row.uom_code ?? null,
        invoice_number: row.invoice_number ?? null,
        invoice_date: row.invoice_date ?? null,
        transporter_code: transporter?.transporter_code ?? null,
        transporter_name: transporter?.transporter_name ?? null,
        lr_number: row.lr_number ?? null,
        lr_date: row.lr_date ?? null,
        rst_number: row.rst_number ?? null,
      };
    });

    return okResponse({ items, total: items.length }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GRN_REPORT_FAILED";
    return procurementErrorResponse(req, ctx, message, message === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, message);
  }
}

// ── GET /api/procurement/grns/:id ────────────────────────────────────────────
export async function getGRNHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const grnId = getIdFromPath(req);
    if (!grnId) {
      return procurementErrorResponse(req, ctx, "GRN_ID_REQUIRED", 400, "GRN id is required.");
    }
    const { data: grnScope, error: grnScopeError } = await serviceRoleClient
      .schema("erp_procurement").from("goods_receipt")
      .select("company_id").eq("id", grnId).maybeSingle();
    if (grnScopeError || !grnScope) {
      return procurementErrorResponse(req, ctx, "GRN_NOT_FOUND", 404, "GRN not found.");
    }
    try {
      await assertCompanyScope(ctx, String(grnScope.company_id));
    } catch {
      return procurementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    return okResponse(await hydrateGrn(grnId), ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GRN_FETCH_FAILED";
    const status = message.includes("NOT_FOUND") ? 404 : 500;
    return procurementErrorResponse(req, ctx, message, status, message);
  }
}

// ── POST /api/procurement/grns/:id/reverse ───────────────────────────────────
// GRN reverse is one post_document() call (CLAUDE.md §8D, migration
// 20261028140000): the P102 and every business write -- PO/STO balance, QA
// delete, landed cost removal (records + WAR uplift), GE/CSN reopen, GRN
// header -- commit together or not at all. The blocking rules live in
// complete_grn_reverse() so they hold inside the same row lock.
const GRN_REVERSE_ERRORS: Record<string, { status: number; message: string }> = {
  GRN_NOT_FOUND: { status: 404, message: "GRN not found." },
  GRN_NOT_POSTED: { status: 400, message: "Only POSTED GRNs can be reversed." },
  GRN_SPLIT_CANNOT_REVERSE: { status: 422, message: "This GRN's invoices were split into separate invoice GRNs. A split GRN cannot be reversed." },
  GRN_SPLIT_CHILD_CANNOT_REVERSE: { status: 422, message: "This is an invoice GRN created by an invoice split. It cannot be reversed on its own." },
  GRN_LEGACY_REVERSE_UNSUPPORTED: { status: 422, message: "This is a legacy multi-line GRN and cannot be reversed here." },
  GRN_REVERSE_SETTLEMENT_EXISTS: { status: 409, message: "A settlement invoice covers this GRN. Reverse the settlement invoice first." },
  GRN_REVERSE_QA_DECIDED: { status: 409, message: "QA has already taken a usage decision on this GRN, so its stock has left Quality Inspection. Use Return to Vendor instead." },
  GRN_REVERSE_RTV_EXISTS: { status: 409, message: "A Return to Vendor exists against this GRN. Cancel it first." },
  GRN_REVERSE_INVOICE_VERIFICATION_EXISTS: { status: 409, message: "An invoice verification line exists against this GRN. Remove it first." },
  GRN_REVERSE_EXCHANGE_EXISTS: { status: 409, message: "This GRN is the replacement receipt of an exchange and cannot be reversed." },
  GRN_REVERSAL_REASON_REQUIRED: { status: 400, message: "reversal_reason is required." },
};

export async function reverseGRNHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const grnId = getIdFromPath(req);
    const body = await parseBody(req);
    const reversalReason = toTrimmedString(body.reversal_reason);
    if (!reversalReason) {
      return procurementErrorResponse(req, ctx, "GRN_REVERSAL_REASON_REQUIRED", 400, "reversal_reason is required.");
    }

    const { data: grn, error: grnError } = await serviceRoleClient
      .schema("erp_procurement").from("goods_receipt")
      .select("id, grn_number, company_id, status, stock_document_id, stock_ledger_id")
      .eq("id", grnId).single();
    if (grnError || !grn) {
      return procurementErrorResponse(req, ctx, "GRN_NOT_FOUND", 404, "GRN not found.");
    }
    try {
      await assertCompanyScope(ctx, String(grn.company_id));
    } catch {
      return procurementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    const grnStatus = toUpperTrimmedString(grn.status);
    const preCheckCode = grnStatus === "SPLIT" ? "GRN_SPLIT_CANNOT_REVERSE"
      : grnStatus !== "POSTED" ? "GRN_NOT_POSTED"
      : !grn.stock_ledger_id ? "GRN_LEGACY_REVERSE_UNSUPPORTED"
      : "";
    if (preCheckCode) {
      const blocked = GRN_REVERSE_ERRORS[preCheckCode];
      return procurementErrorResponse(req, ctx, preCheckCode, blocked.status, blocked.message);
    }

    // QA usage decision already moved the stock out of Quality Inspection: say so
    // up front. Otherwise the P102 below fails first with a misleading "stock short"
    // (complete_grn_reverse's own QA_DECIDED check only runs after the movement).
    const { data: qaDocs } = await serviceRoleClient
      .schema("erp_procurement").from("inward_qa_document")
      .select("id").eq("grn_id", grnId);
    const qaDocIds = (qaDocs ?? []).map((d: { id: string }) => d.id);
    const qaReleaseReversals: JsonRecord[] = [];
    if (qaDocIds.length > 0) {
      const { data: decisionLines } = await serviceRoleClient
        .schema("erp_procurement").from("inward_qa_decision_line")
        .select("usage_decision, stock_ledger_id").in("qa_document_id", qaDocIds);
      const decisions = (decisionLines ?? []) as JsonRecord[];
      // Owner rule (2026-11-19): a wrong GRN is wrong even after QA passed it -- undo a RELEASE in the same
      // transaction (P322 Unrestricted -> QA, then the P102 below). Other decisions (Block/Reject) still need RTV.
      if (decisions.some((d) => String(d.usage_decision) !== "RELEASE" || !d.stock_ledger_id)) {
        const blocked = GRN_REVERSE_ERRORS["GRN_REVERSE_QA_DECIDED"];
        return procurementErrorResponse(req, ctx, "GRN_REVERSE_QA_DECIDED", blocked.status, blocked.message);
      }
      if (decisions.length > 0) {
        const legIds = decisions.map((d) => String(d.stock_ledger_id));
        const { data: legs, error: legsError } = await serviceRoleClient
          .schema("erp_inventory").from("stock_ledger")
          .select("id, company_id, storage_location_id, material_id, quantity, base_uom_code, valuation_rate, stock_document_id")
          .in("id", legIds);
        if (legsError || (legs ?? []).length !== legIds.length) {
          return procurementErrorResponse(req, ctx, "GRN_RECEIPT_LEG_NOT_FOUND", 500, "The QA release posting could not be found.");
        }
        for (const [i, leg] of (legs as JsonRecord[]).entries()) {
          const revDoc = await generateMaterialDocNumber(String(grn.company_id));
          const day = todayIsoDate();
          const base = {
            document_number: grn.grn_number, document_date: day, posting_date: day, movement_type_code: "P322",
            company_id: leg.company_id, storage_location_id: leg.storage_location_id, material_id: leg.material_id,
            quantity: leg.quantity, base_uom_code: leg.base_uom_code, unit_value: leg.valuation_rate ?? 0,
            material_doc_number: revDoc.docNumber, material_doc_year: revDoc.docYear,
            reference_document_number: grn.grn_number,
          };
          qaReleaseReversals.push(
            { ...base, line_ref: `QA_RELEASE_REVERSAL:${i}:OUT`, stock_type_code: "UNRESTRICTED", direction: "OUT" },
            { ...base, line_ref: `QA_RELEASE_REVERSAL:${i}`, stock_type_code: "QUALITY_INSPECTION", direction: "IN" },
          );
        }
      }
    }

    // Reverse exactly what the receipt posted (base qty/UoM, location, stock
    // type, posted rate) rather than re-deriving it from the GRN's PO-UoM fields.
    const { data: receiptLeg, error: legError } = await serviceRoleClient
      .schema("erp_inventory").from("stock_ledger")
      .select("company_id, storage_location_id, material_id, stock_type_code, quantity, base_uom_code, valuation_rate")
      .eq("id", String(grn.stock_ledger_id)).single();
    if (legError || !receiptLeg) {
      return procurementErrorResponse(req, ctx, "GRN_RECEIPT_LEG_NOT_FOUND", 500, "The GRN's stock posting could not be found.");
    }

    const revMatDoc = await generateMaterialDocNumber(String(grn.company_id));
    const today = todayIsoDate();
    const { error: postError } = await serviceRoleClient
      .schema("erp_inventory").rpc("post_document", {
        p_reference_document_type: "GRN",
        p_reference_document_id: grnId,
        p_posted_by: ctx.auth_user_id,
        p_movements: [...qaReleaseReversals, {
          line_ref: "GRN_REVERSAL",
          document_number: grn.grn_number,
          document_date: today,
          posting_date: today,
          movement_type_code: "P102",
          company_id: receiptLeg.company_id,
          storage_location_id: receiptLeg.storage_location_id,
          material_id: receiptLeg.material_id,
          quantity: receiptLeg.quantity,
          base_uom_code: receiptLeg.base_uom_code,
          unit_value: receiptLeg.valuation_rate ?? 0,
          stock_type_code: receiptLeg.stock_type_code,
          direction: "OUT",
          reversal_of_id: grn.stock_document_id,
          material_doc_number: revMatDoc.docNumber,
          material_doc_year: revMatDoc.docYear,
          reference_document_number: grn.grn_number,
        }],
        p_context: { action: "REVERSE", actor: ctx.auth_user_id, reversal_reason: reversalReason },
      });
    if (postError) {
      const code = (String(postError.message ?? "").match(/^[A-Z][A-Z0-9_]+/) ?? [""])[0];
      const known = GRN_REVERSE_ERRORS[code];
      if (known) return procurementErrorResponse(req, ctx, code, known.status, known.message);
      if (code === "INSUFFICIENT_STOCK") {
        return procurementErrorResponse(req, ctx, "GRN_REVERSE_STOCK_SHORT", 409, "The received stock is no longer available at this location to reverse.");
      }
      console.error("[reverseGRNHandler] post_document failed:", JSON.stringify(postError));
      return procurementErrorResponse(req, ctx, "GRN_REVERSE_RPC_FAILED", 500, "GRN reversal failed. Nothing was changed.");
    }

    return okResponse(await hydrateGrn(grnId), ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GRN_REVERSE_FAILED";
    const status = message.includes("REQUIRED") ? 400 : message.includes("NOT_FOUND") ? 404 : 500;
    return procurementErrorResponse(req, ctx, message, status, message);
  }
}

// ── Legacy handlers (kept for backward compat with existing DRAFT GRNs) ──────

export async function createGRNDraftHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  return procurementErrorResponse(req, ctx, "GRN_USE_FROM_LINE_ENDPOINT", 400, "Use POST /api/procurement/grns/from-line to create a GRN.");
}

export async function updateGRNDraftHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  return procurementErrorResponse(req, ctx, "GRN_UPDATE_NOT_SUPPORTED", 400, "New-style GRNs are created and posted in one step.");
}

export async function postGRNHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  return procurementErrorResponse(req, ctx, "GRN_USE_FROM_LINE_ENDPOINT", 400, "Use POST /api/procurement/grns/from-line to create and post a GRN.");
}

// ── §3.9.2 "GRN Invoice Mapping" (LOCKED 2026-10-02) ─────────────────────────
// Bulk-only for now. Scenario 2 (1 GRN : 1 Invoice) and Scenario 3 (1 Invoice :
// many GRNs) both map through the same "Map" action below -- the only
// difference is how many grn_ids the caller selects.

// §3.9.3 write-authority/visibility rule (locked 2026-10-06, business owner):
// (2026-11-02: ITC owner = PO company also sees/maps these, see below.)
// scoped PURELY to the company where unloading happens -- goods_receipt.
// company_id, the Actual Receiver -- whoever has GRN access there sees and
// maps these candidates. No other company (including a CRCP Bill-To that
// differs from the Actual Receiver) is involved in this list at all.
//
// Real bug fixed 2026-10-06 (found while locking the above rule): the PO
// branch used to ALSO require purchase_order.company_id = companyId before
// treating a GRN as a Bulk candidate. That's correct for the ordinary
// (non-CRCP) case where PO company = GRN company, but for a genuine CRCP
// Bulk GRN the PO's own company_id (Bill-To) deliberately differs from the
// GRN's own company_id (Actual Receiver) -- so a real cross-company Bulk GRN
// could never surface in EITHER company's own mapping list under the old
// query (the Actual Receiver's companyId never matched the PO's Bill-To
// company, and the Bill-To company was never even in scope per the rule
// above). Fixed by scoping candidates to goods_receipt.company_id alone,
// then checking BULK delivery_type on whichever PO/STO each GRN already
// points to -- never re-filtering that PO/STO lookup by company.
async function resolveBulkGrnCandidates(companyId: string, tab: "pending" | "mapped"): Promise<JsonRecord[]> {
  const isPending = tab === "pending";
  const baseQuery = serviceRoleClient.schema("erp_procurement").from("goods_receipt")
    .select("*").eq("company_id", companyId).eq("status", "POSTED");
  const { data: grnRows } = await (isPending
    ? baseQuery.is("invoice_number", null)
    : baseQuery.not("invoice_number", "is", null));
  const grns = (grnRows ?? []) as JsonRecord[];
  // ITC owner (2026-11-02): also list GRNs received elsewhere against POs issued by this company.
  const ownPoIds: string[] = [];
  for (let from = 0;; from += 1000) {
    const { data: poPage } = await serviceRoleClient.schema("erp_procurement").from("purchase_order")
      .select("id").eq("company_id", companyId).eq("delivery_type", "BULK").order("id").range(from, from + 999);
    const page = (poPage ?? []) as JsonRecord[];
    ownPoIds.push(...page.map((r) => String(r.id)));
    if (page.length < 1000) break;
  }
  if (ownPoIds.length > 0) {
    const seen = new Set(grns.map((g) => String(g.id)));
    const itcRows = await fetchInChunks<JsonRecord>(ownPoIds, (idChunk) => {
      const q = serviceRoleClient.schema("erp_procurement").from("goods_receipt")
        .select("*").eq("status", "POSTED").neq("company_id", companyId).in("po_id", idChunk);
      return isPending ? q.is("invoice_number", null) : q.not("invoice_number", "is", null);
    });
    for (const r of itcRows) if (!seen.has(String(r.id))) grns.push(r);
  }
  if (grns.length === 0) return [];

  const poIds = [...new Set(grns.map((g) => toTrimmedString(g.po_id)).filter(Boolean))];
  const stoIds = [...new Set(grns.map((g) => toTrimmedString(g.sto_id)).filter(Boolean))];
  const [poRows, stoRows] = await Promise.all([
    poIds.length > 0
      ? fetchInChunks<JsonRecord>(poIds, (idChunk) =>
        serviceRoleClient.schema("erp_procurement").from("purchase_order").select("id, delivery_type").in("id", idChunk))
      : Promise.resolve([] as JsonRecord[]),
    stoIds.length > 0
      ? fetchInChunks<JsonRecord>(stoIds, (idChunk) =>
        serviceRoleClient.schema("erp_procurement").from("stock_transfer_order").select("id, delivery_type").in("id", idChunk))
      : Promise.resolve([] as JsonRecord[]),
  ]);
  const bulkPoIds = new Set(poRows.filter((p) => p.delivery_type === "BULK").map((p) => String(p.id)));
  const bulkStoIds = new Set(stoRows.filter((s) => s.delivery_type === "BULK").map((s) => String(s.id)));
  return grns.filter((g) =>
    (g.po_id && bulkPoIds.has(toTrimmedString(g.po_id))) || (g.sto_id && bulkStoIds.has(toTrimmedString(g.sto_id))));
}

export async function listGrnInvoiceMappingCandidatesHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id"));
    if (!companyId) {
      return procurementErrorResponse(req, ctx, "GRN_MAPPING_COMPANY_REQUIRED", 400, "company_id is required.");
    }
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return procurementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    const tab = toTrimmedString(url.searchParams.get("tab")) === "mapped" ? "mapped" : "pending";

    const grns = await resolveBulkGrnCandidates(companyId, tab);

    const vendorIds = [...new Set(grns.map((g) => String(g.vendor_id ?? "")).filter(Boolean))];
    const materialIds = [...new Set(grns.map((g) => String(g.material_id ?? "")).filter(Boolean))];
    const poIds = [...new Set(grns.map((g) => String(g.po_id ?? "")).filter(Boolean))];
    const stoIds = [...new Set(grns.map((g) => String(g.sto_id ?? "")).filter(Boolean))];
    const gateEntryIds = [...new Set(grns.map((g) => String(g.gate_entry_id ?? "")).filter(Boolean))];

    const [vendorResp, materialResp, poResp, stoResp, gateEntryResp] = await Promise.all([
      vendorIds.length > 0
        ? serviceRoleClient.schema("erp_master").from("vendor_master").select("id, vendor_code, vendor_name").in("id", vendorIds)
        : Promise.resolve({ data: [] }),
      materialIds.length > 0
        ? serviceRoleClient.schema("erp_master").from("material_master").select("id, material_name, pace_code").in("id", materialIds)
        : Promise.resolve({ data: [] }),
      poIds.length > 0
        ? serviceRoleClient.schema("erp_procurement").from("purchase_order").select("id, po_number, company_id, crcp_enabled").in("id", poIds)
        : Promise.resolve({ data: [] }),
      stoIds.length > 0
        ? serviceRoleClient.schema("erp_procurement").from("stock_transfer_order").select("id, sto_number, sending_company_id, crcp_enabled").in("id", stoIds)
        : Promise.resolve({ data: [] }),
      gateEntryIds.length > 0
        ? serviceRoleClient.schema("erp_procurement").from("gate_entry").select("id, vehicle_number").in("id", gateEntryIds)
        : Promise.resolve({ data: [] }),
    ]);
    const vendorMap = new Map<string, JsonRecord>((vendorResp.data ?? []).map((v: JsonRecord) => [String(v.id), v]));
    const materialMap = new Map<string, JsonRecord>((materialResp.data ?? []).map((m: JsonRecord) => [String(m.id), m]));
    const poMap = new Map<string, JsonRecord>((poResp.data ?? []).map((p: JsonRecord) => [String(p.id), p]));
    const stoMap = new Map<string, JsonRecord>((stoResp.data ?? []).map((s: JsonRecord) => [String(s.id), s]));
    const gateEntryMap = new Map<string, JsonRecord>((gateEntryResp.data ?? []).map((g: JsonRecord) => [String(g.id), g]));

    const [poCrcpResp, stoCrcpResp] = await Promise.all([
      poIds.length > 0 ? serviceRoleClient.schema("erp_procurement").from("purchase_order_crcp_company").select("po_id, company_id").in("po_id", poIds) : Promise.resolve({ data: [] }),
      stoIds.length > 0 ? serviceRoleClient.schema("erp_procurement").from("stock_transfer_order_crcp_company").select("sto_id, company_id").in("sto_id", stoIds) : Promise.resolve({ data: [] }),
    ]);
    const shipToIds = [...new Set([
      ...(poResp.data ?? []).map((row: JsonRecord) => toTrimmedString(row.company_id)),
      ...(stoResp.data ?? []).map((row: JsonRecord) => toTrimmedString(row.sending_company_id)),
      ...(poCrcpResp.data ?? []).map((row: JsonRecord) => toTrimmedString(row.company_id)),
      ...(stoCrcpResp.data ?? []).map((row: JsonRecord) => toTrimmedString(row.company_id)),
    ].filter(Boolean))];
    const { data: shipToCompanies } = shipToIds.length > 0
      ? await serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name, state_name").in("id", shipToIds)
      : { data: [] };
    const shipToCompanyMap = new Map((shipToCompanies ?? []).map((row: JsonRecord) => [String(row.id), row]));
    const poShipToIds = new Map<string, Set<string>>();
    const stoShipToIds = new Map<string, Set<string>>();
    for (const row of (poCrcpResp.data ?? []) as JsonRecord[]) {
      const ids = poShipToIds.get(String(row.po_id)) ?? new Set<string>(); ids.add(String(row.company_id)); poShipToIds.set(String(row.po_id), ids);
    }
    for (const row of (stoCrcpResp.data ?? []) as JsonRecord[]) {
      const ids = stoShipToIds.get(String(row.sto_id)) ?? new Set<string>(); ids.add(String(row.company_id)); stoShipToIds.set(String(row.sto_id), ids);
    }

    // An STO-sourced GRN stores the sending company's id in `vendor_id`
    // (same convention hydrateGrn()'s resolveVendorName() already follows)
    // -- not a real vendor_master row, so bulk-resolve the remainder via
    // companies too, or every STO row on this page would show no vendor name.
    const unresolvedVendorIds = vendorIds.filter((id) => !vendorMap.has(id));
    const vendorCompanyResp = unresolvedVendorIds.length > 0
      ? await serviceRoleClient.schema("erp_master").from("companies")
          .select("id, company_code, company_name").in("id", unresolvedVendorIds)
      : { data: [] };
    for (const c of (vendorCompanyResp.data ?? []) as JsonRecord[]) {
      vendorMap.set(String(c.id), { vendor_code: c.company_code, vendor_name: c.company_name });
    }

    const rows = grns.map((g) => {
      const vendor = vendorMap.get(String(g.vendor_id));
      const material = materialMap.get(String(g.material_id));
      const po = g.po_id ? poMap.get(String(g.po_id)) : null;
      const sto = g.sto_id ? stoMap.get(String(g.sto_id)) : null;
      const gateEntry = gateEntryMap.get(String(g.gate_entry_id));
      const requiresShipTo = Boolean(po?.crcp_enabled ?? sto?.crcp_enabled);
      const allowedShipToIds = new Set<string>([
        toTrimmedString(po?.company_id ?? sto?.sending_company_id),
        ...(po ? [...(poShipToIds.get(String(po.id)) ?? [])] : [...(stoShipToIds.get(String(sto?.id)) ?? [])]),
      ].filter(Boolean));
      return {
        id: g.id,
        grn_number: g.grn_number,
        vendor_name: vendor ? `${vendor.vendor_code} — ${vendor.vendor_name}` : null,
        material_name: material ? `${material.pace_code} — ${material.material_name}` : null,
        received_qty: g.received_qty,
        uom_code: g.uom_code ?? null,
        po_number: po?.po_number ?? null,
        sto_number: sto?.sto_number ?? null,
        vehicle_number: gateEntry?.vehicle_number ?? null,
        bulk_challan_number: g.bulk_challan_number ?? null,
        rst_number: g.rst_number ?? null,
        lr_number: g.lr_number ?? null,
        bulk_container_number: g.bulk_container_number ?? null,
        bulk_ewaybill_number: g.bulk_ewaybill_number ?? null,
        physical_container_number: g.physical_container_number ?? null,
        physical_container_matches_ge: g.physical_container_matches_ge === true,
        invoice_number: g.invoice_number ?? null,
        invoice_date: g.invoice_date ?? null,
        invoice_rate: g.invoice_rate ?? null,
        gst_pct: g.gst_pct ?? null,
        requires_ship_to: requiresShipTo,
        ship_to_company_id: g.ship_to_company_id ?? null,
        ship_to_options: [...allowedShipToIds].map((id) => shipToCompanyMap.get(id)).filter(Boolean),
      };
    });

    return okResponse({ items: rows }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GRN_MAPPING_LIST_FAILED";
    return procurementErrorResponse(req, ctx, message, message === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, message);
  }
}

export async function checkExistingGrnInvoiceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id"));
    const invoiceNumber = toTrimmedString(url.searchParams.get("invoice_number"));
    if (!companyId || !invoiceNumber) {
      return procurementErrorResponse(req, ctx, "GRN_MAPPING_CHECK_INVALID", 400, "company_id and invoice_number are required.");
    }
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return procurementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    const { data: existing } = await serviceRoleClient
      .schema("erp_procurement").from("goods_receipt")
      .select("invoice_number, invoice_date, invoice_rate, gst_pct, ship_to_company_id")
      .eq("company_id", companyId).eq("invoice_number", invoiceNumber)
      .limit(1).maybeSingle();

    if (!existing) {
      return procurementErrorResponse(req, ctx, "GRN_MAPPING_INVOICE_NOT_FOUND", 404, "No existing GRN carries this invoice number yet.");
    }
    return okResponse({
      invoice_number: existing.invoice_number,
      invoice_date: existing.invoice_date,
      invoice_rate: existing.invoice_rate,
      gst_pct: existing.gst_pct,
      ship_to_company_id: existing.ship_to_company_id,
    }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GRN_MAPPING_CHECK_FAILED";
    return procurementErrorResponse(req, ctx, message, message === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, message);
  }
}

// ITC owner rule (2026-11-02): the company that issued the PO (or the CRCP STO receiving company) owns the
// GRN's commercial side, so it may map/unmap/split exactly like the unloading (GRN) company.
async function grnMaintainCompanyCandidates(grn: JsonRecord): Promise<string[]> {
  const out = [String(grn.company_id)];
  if (grn.po_id) {
    const { data } = await serviceRoleClient.schema("erp_procurement").from("purchase_order")
      .select("company_id").eq("id", String(grn.po_id)).maybeSingle();
    const c = toTrimmedString((data as JsonRecord | null)?.company_id);
    if (c) out.push(c);
  } else if (grn.sto_id) {
    const { data } = await serviceRoleClient.schema("erp_procurement").from("stock_transfer_order")
      .select("receiving_company_id, crcp_enabled").eq("id", String(grn.sto_id)).maybeSingle();
    const row = data as JsonRecord | null;
    const c = toTrimmedString(row?.receiving_company_id);
    if (row?.crcp_enabled === true && c) out.push(c);
  }
  return [...new Set(out)];
}

// Returns true when the caller has scope + EDIT on PROC_GRN_LIST at the GRN company or the ITC owner.
async function canMaintainGrnCommercially(ctx: ProcurementHandlerContext, grn: JsonRecord): Promise<boolean> {
  for (const companyId of await grnMaintainCompanyCandidates(grn)) {
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      continue;
    }
    if (await canMaintainCompanyResource(ctx, companyId, "PROC_GRN_LIST", "EDIT")) return true;
  }
  return false;
}

export async function mapGrnInvoiceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    const grnIds = Array.isArray(body.grn_ids) ? body.grn_ids.map((id) => toTrimmedString(id)).filter(Boolean) : [];
    const invoiceNumber = toTrimmedString(body.invoice_number);
    const invoiceDate = toTrimmedString(body.invoice_date);
    const invoiceQty = parseNullableNumber(body.invoice_qty);
    const invoiceRate = parseNullableNumber(body.invoice_rate);
    const gstPct = parseNullableNumber(body.gst_pct);
    const shipToCompanyId = toTrimmedString(body.ship_to_company_id);
    if (grnIds.length === 0 || !invoiceNumber || !invoiceDate || invoiceQty === null || invoiceQty <= 0 || invoiceRate === null || gstPct === null) {
      return procurementErrorResponse(req, ctx, "GRN_MAPPING_MAP_INVALID", 400, "grn_ids, invoice number/date/quantity/rate, and GST % are all required.");
    }

    const grns = await fetchInChunks<JsonRecord>(grnIds, (idChunk) =>
      serviceRoleClient.schema("erp_procurement").from("goods_receipt").select("*").in("id", idChunk));
    if (grns.length !== grnIds.length) {
      return procurementErrorResponse(req, ctx, "GRN_MAPPING_GRN_NOT_FOUND", 404, "One or more selected GRNs were not found.");
    }
    for (const grn of grns) {
      const rateUnitError = invoiceRateUnitError(grn, invoiceRate);
      if (rateUnitError) return procurementErrorResponse(req, ctx, "GRN_INVOICE_RATE_UOM_MISMATCH", 400, rateUnitError);
    }
    const selectedGrnQty = grns.reduce((total, grn) => total + Number(grn.received_qty ?? 0), 0);
    // This is a hard business gate, not merely the UI cross-check: callers
    // cannot map more received GRN quantity than the vendor invoice covers.
    // Keep the same small precision tolerance used by other quantity checks.
    if (selectedGrnQty - invoiceQty > 0.0001) {
      return procurementErrorResponse(
        req,
        ctx,
        "GRN_MAPPING_QUANTITY_EXCEEDS_INVOICE",
        400,
        `Selected GRN quantity (${selectedGrnQty.toFixed(4)}) cannot exceed Invoice Quantity (${invoiceQty.toFixed(4)}).`,
      );
    }
    // One GRN against one invoice: record the Invoice Qty and the difference exactly like a normal GRN does
    // (ge_qty = Invoice qty, discrepancy_qty = Invoice - Received, remarks required when they differ). With several
    // GRNs on one invoice there is no per-GRN invoice quantity, so nothing is stored (only the check above applies).
    const singleGrn = grns.length === 1 ? grns[0] : null;
    let singleGrnDifference: { diff: number; remarks: string | null } | null = null;
    if (singleGrn) {
      const diff = Number((invoiceQty - Number(singleGrn.received_qty ?? 0)).toFixed(6));
      const remarks = toTrimmedString(body.discrepancy_remarks) || toTrimmedString(singleGrn.discrepancy_remarks) || null;
      if (Math.abs(diff) > 0.0001 && !remarks) {
        return procurementErrorResponse(req, ctx, "GRN_MAPPING_DISCREPANCY_REMARKS_REQUIRED", 400, "Remarks are required when the Invoice Quantity differs from the GRN quantity.");
      }
      singleGrnDifference = { diff, remarks: Math.abs(diff) > 0.0001 ? remarks : null };
    }
    const shipToByGrnId = new Map<string, string | null>();
    for (const grn of grns) {
      // §8A pattern #2 -- scope + EDIT-level PROC_GRN_LIST at the GRN company OR the ITC owner (PO company).
      if (!await canMaintainGrnCommercially(ctx, grn)) {
        return procurementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have EDIT access to GRNs at this company.");
      }
      const [poResp, stoResp] = await Promise.all([
        grn.po_id ? serviceRoleClient.schema("erp_procurement").from("purchase_order").select("*").eq("id", String(grn.po_id)).maybeSingle() : Promise.resolve({ data: null }),
        grn.sto_id ? serviceRoleClient.schema("erp_procurement").from("stock_transfer_order").select("*").eq("id", String(grn.sto_id)).maybeSingle() : Promise.resolve({ data: null }),
      ]);
      const shipTo = await resolveShipToValidation(
        (poResp.data ?? null) as PurchaseOrderRow | null, (stoResp.data ?? null) as JsonRecord | null, shipToCompanyId,
      );
      if (shipTo.error) {
        return procurementErrorResponse(req, ctx, shipTo.error, 400,
          shipTo.error === "GRN_SHIP_TO_REQUIRED" ? "Ship To company is required for a CRCP invoice." : "Selected Ship To company is not valid for this CRCP document.");
      }
      shipToByGrnId.set(String(grn.id), shipTo.shipToCompanyId);
    }

    const results: JsonRecord[] = [];
    // DEPENDENT: each GRN's own stock_ledger correction can cascade into a
    // shared SFG/FG downstream consumption (§109) -- processed one at a time,
    // not in parallel, so a later GRN's cascade sees the already-corrected
    // state of an earlier one rather than racing it.
    for (const grn of grns) {
      const { error: updateError } = await serviceRoleClient
        .schema("erp_procurement").from("goods_receipt")
        .update({
          invoice_number: invoiceNumber,
          invoice_date: invoiceDate,
          invoice_rate: invoiceRate,
          // Invoice Mapping is the commercial confirmation point for an
          // invoice-later Bulk GRN. AC01 payable/landed-cost math reads the
          // confirmed rate, not merely the recorded invoice rate.
          confirmed_rate: invoiceRate,
          confirmed_rate_by: ctx.auth_user_id,
          confirmed_rate_at: new Date().toISOString(),
          gst_pct: gstPct,
          ship_to_company_id: shipToByGrnId.get(String(grn.id)) ?? null,
          rate_confirmed: true,
          ...(singleGrn && singleGrnDifference && String(grn.id) === String(singleGrn.id)
            ? { ge_qty: invoiceQty, discrepancy_qty: singleGrnDifference.diff, discrepancy_remarks: singleGrnDifference.remarks }
            : {}),
          last_updated_at: new Date().toISOString(),
        })
        .eq("id", String(grn.id));
      if (updateError) {
        results.push({ grn_id: grn.id, ok: false, error: "GRN_MAPPING_UPDATE_FAILED" });
        continue;
      }
      const ledgerId = toTrimmedString(grn.stock_ledger_id);
      if (!ledgerId) {
        results.push({ grn_id: grn.id, ok: true, recalculated: false });
        continue;
      }
      // The invoice rate is per the GRN's transaction UoM (e.g. per MT) while the receipt leg lives in the base
      // UoM (KG): passing 15825 per MT as "per KG" valued the stock 1000x too high (found live 2026-11-02, GRN
      // Invoice Mapping on a White Cement JK MT receipt). Divide by the base quantity per transaction unit,
      // taken from the leg itself so it matches exactly what the receipt posted (1 when GRN UoM = base UoM).
      const { data: receiptLeg } = await serviceRoleClient.schema("erp_inventory").from("stock_ledger")
        .select("quantity").eq("id", ledgerId).maybeSingle();
      const receivedQty = Number(grn.received_qty ?? 0);
      const legQty = Number(receiptLeg?.quantity ?? 0);
      const baseUnitFactor = receivedQty > 0 && legQty > 0 ? legQty / receivedQty : 1;
      const cascadeResults = await cascadeRecalculate(
        [{ ledgerId, newRate: invoiceRate / baseUnitFactor }],
        ctx.auth_user_id,
        `GRN Invoice Mapping — ${invoiceNumber}`,
      );
      results.push({ grn_id: grn.id, ok: true, recalculated: true, cascade: cascadeResults });
    }

    return okResponse({ results }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GRN_MAPPING_MAP_FAILED";
    return procurementErrorResponse(req, ctx, message, message === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, message);
  }
}

export async function unmapGrnInvoiceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    const grnIds = Array.isArray(body.grn_ids) ? body.grn_ids.map((id) => toTrimmedString(id)).filter(Boolean) : [];
    if (grnIds.length === 0) {
      return procurementErrorResponse(req, ctx, "GRN_MAPPING_UNMAP_INVALID", 400, "grn_ids is required.");
    }

    const grns = await fetchInChunks<JsonRecord>(grnIds, (idChunk) =>
      serviceRoleClient.schema("erp_procurement").from("goods_receipt").select("*").in("id", idChunk));
    if (grns.length !== grnIds.length) {
      return procurementErrorResponse(req, ctx, "GRN_MAPPING_GRN_NOT_FOUND", 404, "One or more selected GRNs were not found.");
    }
    for (const grn of grns) {
      // §8A pattern #2 -- same check as mapGrnInvoiceHandler (GRN company or ITC owner).
      if (!await canMaintainGrnCommercially(ctx, grn)) {
        return procurementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have EDIT access to GRNs at this company.");
      }
    }

    // Map stored the invoice quantity in ge_qty; unmapping takes the invoice away, so give back the quantity the gate
    // entry recorded. A split child keeps its own ge_qty (it is only part of the truck), so it is left alone.
    const geLineIdByGrn = new Map<string, string>();
    for (const grn of grns) {
      const geLineId = toTrimmedString(grn.gate_entry_line_id) || toTrimmedString(grn.source_gate_entry_line_id);
      if (geLineId && !grn.split_source_grn_id) geLineIdByGrn.set(String(grn.id), geLineId);
    }
    const geQtyByLine = new Map<string, number>();
    const geLineRows = await fetchInChunks<JsonRecord>([...new Set(geLineIdByGrn.values())], (idChunk) =>
      serviceRoleClient.schema("erp_procurement").from("gate_entry_line").select("id, ge_qty").in("id", idChunk));
    for (const row of geLineRows) {
      const qty = parseNullableNumber(row.ge_qty);
      if (qty !== null) geQtyByLine.set(String(row.id), qty);
    }

    const results: JsonRecord[] = [];
    // DEPENDENT: see mapGrnInvoiceHandler's own note -- same cascade engine,
    // same reasoning for processing one GRN at a time.
    for (const grn of grns) {
      const gateQty = geQtyByLine.get(geLineIdByGrn.get(String(grn.id)) ?? "");
      const restoredDiff = gateQty === undefined ? null : Number((gateQty - Number(grn.received_qty ?? 0)).toFixed(6));
      const { error: updateError } = await serviceRoleClient
        .schema("erp_procurement").from("goods_receipt")
        .update({
          ...(gateQty !== undefined && restoredDiff !== null
            ? {
              ge_qty: gateQty,
              discrepancy_qty: restoredDiff,
              discrepancy_remarks: Math.abs(restoredDiff) > 0.0001 ? (toTrimmedString(grn.discrepancy_remarks) || null) : null,
            }
            : {}),
          invoice_number: null,
          invoice_date: null,
          invoice_rate: null,
          confirmed_rate: null,
          confirmed_rate_by: null,
          confirmed_rate_at: null,
          gst_pct: null,
          ship_to_company_id: null,
          rate_confirmed: false,
          last_updated_at: new Date().toISOString(),
        })
        .eq("id", String(grn.id));
      if (updateError) {
        results.push({ grn_id: grn.id, ok: false, error: "GRN_MAPPING_UPDATE_FAILED" });
        continue;
      }
      const ledgerId = toTrimmedString(grn.stock_ledger_id);
      if (!ledgerId) {
        results.push({ grn_id: grn.id, ok: true, recalculated: false });
        continue;
      }
      const cascadeResults = await cascadeRecalculate(
        [{ ledgerId, newRate: 0 }],
        ctx.auth_user_id,
        "GRN Invoice Unmap",
      );
      results.push({ grn_id: grn.id, ok: true, recalculated: true, cascade: cascadeResults });
    }

    return okResponse({ results }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GRN_MAPPING_UNMAP_FAILED";
    return procurementErrorResponse(req, ctx, message, message === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, message);
  }
}

// §3.9.5 "GRN Split" (1 GRN : many Invoices) -- Bulk-only. Splits a slice's
// received_qty (and the proportional fields below) by the same ratio-with-
// last-slice-absorbs-remainder rule GateEntryCreatePage.jsx already uses for
// splitting one vehicle's Gross Weight across multiple GE lines.
function splitProportionally(totalValue: number, slices: { quantity: number }[], totalQty: number): number[] {
  if (totalValue == null || !Number.isFinite(totalValue) || totalQty <= 0) {
    return slices.map(() => 0);
  }
  const shares: number[] = [];
  let allocated = 0;
  for (let i = 0; i < slices.length; i += 1) {
    if (i === slices.length - 1) {
      shares.push(Number((totalValue - allocated).toFixed(6)));
    } else {
      const share = Number(((totalValue * slices[i].quantity) / totalQty).toFixed(6));
      shares.push(share);
      allocated += share;
    }
  }
  return shares;
}

// Found live 2026-11-19 (CMP003 Fine Sand, GRN UoM MT / base KG): the vendor invoice quotes the rate per KG (3.2),
// but invoice_rate/confirmed_rate are per the GRN's own UoM (per MT, e.g. 3200). Typing 3.2 was then divided by
// per_pack_qty again (AC01 landed cost, stock revaluation) -> 1000x too low. A rate that is within 5x of the
// per-BASE-unit PO rate while the GRN UoM is a pack of > 1 base units is that mistake; reject it with the fix.
function invoiceRateUnitError(grn: JsonRecord, rate: number): string | null {
  const perPackQty = grn.per_pack_qty != null ? Number(grn.per_pack_qty) : 0;
  const poRate = grn.po_rate != null ? Number(grn.po_rate) : 0;
  if (!(perPackQty > 1) || !(poRate > 0) || !(rate > 0)) return null;
  if (rate > (poRate / perPackQty) * 5) return null;
  const uom = toTrimmedString(grn.uom_code) || "pack UoM";
  return `Rate ${rate} looks like a per-base-unit rate. Enter the rate per ${uom} (the PO rate is ${poRate} per ${uom}).`;
}

export async function splitGrnHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    const grnId = toTrimmedString(body.grn_id);
    const rawSlices = Array.isArray(body.slices) ? body.slices : [];
    const rawSlicesParsed = rawSlices.map((s) => ({
      invoiceNumber: toTrimmedString((s as JsonRecord).invoice_number),
      invoiceDate: toTrimmedString((s as JsonRecord).invoice_date),
      invoiceRate: parseNullableNumber((s as JsonRecord).invoice_rate),
      gstPct: parseNullableNumber((s as JsonRecord).gst_pct),
      // `quantity` is the RECEIVED quantity the new GRN carries (what payable / landed cost follow).
      quantity: parseNullableNumber((s as JsonRecord).quantity),
      // Optional: what the vendor's invoice says. Never stored (same as plain Map); only checked against `quantity`.
      invoiceQuantity: parseNullableNumber((s as JsonRecord).invoice_quantity),
      // Why this invoice's Received is below its Invoice Qty (required then, same as a normal GRN's discrepancy remarks).
      remarks: toTrimmedString((s as JsonRecord).remarks) || null,
    }));
    if (!grnId || rawSlicesParsed.length < 2) {
      return procurementErrorResponse(req, ctx, "GRN_SPLIT_INVALID", 400, "grn_id and at least 2 invoice slices are required.");
    }
    for (let i = 0; i < rawSlicesParsed.length; i += 1) {
      const s = rawSlicesParsed[i];
      if (!s.invoiceNumber || !s.invoiceDate || s.invoiceRate === null || s.gstPct === null || s.quantity === null || s.quantity <= 0) {
        return procurementErrorResponse(req, ctx, "GRN_SPLIT_SLICE_INVALID", 400, `Slice ${i + 1} is missing invoice number, date, rate, GST %, or a positive quantity.`);
      }
    }
    // Re-typed with non-null quantity/invoiceRate -- every element already
    // passed the validation loop above, so this narrowing is safe.
    const slices = rawSlicesParsed as { invoiceNumber: string; invoiceDate: string; invoiceRate: number; gstPct: number; quantity: number; invoiceQuantity: number | null; remarks: string | null }[];
    // Same rule as plain Map ("GRN quantity cannot exceed Invoice Quantity"), applied per invoice: a truck that arrived
    // short is fine (Received below Invoice Qty), but an invoice can never carry more received stock than it invoices.
    for (let i = 0; i < slices.length; i += 1) {
      const invoiceQuantity = slices[i].invoiceQuantity;
      if (invoiceQuantity !== null && (invoiceQuantity <= 0 || slices[i].quantity - invoiceQuantity > 0.0001)) {
        return procurementErrorResponse(req, ctx, "GRN_SPLIT_RECEIVED_EXCEEDS_INVOICE", 400, `Invoice ${slices[i].invoiceNumber}: Received Qty (${slices[i].quantity}) cannot exceed its Invoice Qty (${invoiceQuantity}).`);
      }
      // Same rule as a normal GRN: any Invoice-vs-Received difference needs remarks.
      if (invoiceQuantity !== null && Math.abs(invoiceQuantity - slices[i].quantity) > 0.0001 && !slices[i].remarks) {
        return procurementErrorResponse(req, ctx, "GRN_SPLIT_DISCREPANCY_REMARKS_REQUIRED", 400, `Invoice ${slices[i].invoiceNumber}: remarks are required when Received Qty differs from Invoice Qty.`);
      }
    }

    const { data: grn, error: grnError } = await serviceRoleClient
      .schema("erp_procurement").from("goods_receipt")
      .select("*").eq("id", grnId).single();
    if (grnError || !grn) {
      return procurementErrorResponse(req, ctx, "GRN_NOT_FOUND", 404, "GRN not found.");
    }
    for (const slice of slices) {
      const rateUnitError = invoiceRateUnitError(grn as JsonRecord, slice.invoiceRate);
      if (rateUnitError) return procurementErrorResponse(req, ctx, "GRN_INVOICE_RATE_UOM_MISMATCH", 400, rateUnitError);
    }
    if (toUpperTrimmedString(grn.status) !== "POSTED") {
      return procurementErrorResponse(req, ctx, "GRN_NOT_POSTED", 400, "Only POSTED GRNs can be split.");
    }
    if (!await canMaintainGrnCommercially(ctx, grn as JsonRecord)) {
      return procurementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have EDIT access to GRNs at this company.");
    }

    // §3.9.5 -- Bulk-only.
    let deliveryType = "";
    if (grn.po_id) {
      const { data: po } = await serviceRoleClient.schema("erp_procurement").from("purchase_order").select("delivery_type").eq("id", String(grn.po_id)).maybeSingle();
      deliveryType = toUpperTrimmedString(po?.delivery_type);
    } else if (grn.sto_id) {
      const { data: sto } = await serviceRoleClient.schema("erp_procurement").from("stock_transfer_order").select("delivery_type").eq("id", String(grn.sto_id)).maybeSingle();
      deliveryType = toUpperTrimmedString(sto?.delivery_type);
    }
    if (deliveryType !== "BULK") {
      return procurementErrorResponse(req, ctx, "GRN_SPLIT_NOT_BULK", 400, "GRN Split is only available for Bulk-delivery GRNs.");
    }

    const originalReceivedQty = parsePositiveNumber(grn.received_qty) ?? 0;
    const sliceQtySum = Number(slices.reduce((sum, s) => sum + (s.quantity ?? 0), 0).toFixed(6));
    if (Math.abs(sliceQtySum - originalReceivedQty) > 0.0001) {
      return procurementErrorResponse(req, ctx, "GRN_SPLIT_QTY_MISMATCH", 400, `Received quantities of all invoices (${sliceQtySum}) must add up exactly to the GRN's received quantity (${originalReceivedQty}).`);
    }

    const geQtyShares = splitProportionally(parseNullableNumber(grn.ge_qty) ?? 0, slices, originalReceivedQty);
    // Old receipts predating the Considered Qty backfill may not have a
    // stored value; their invoice children must still be payable/costable.
    const consideredQtyShares = splitProportionally(
      parseNullableNumber(grn.considered_qty) ?? originalReceivedQty,
      slices,
      originalReceivedQty,
    );
    const netWeightShares = splitProportionally(parseNullableNumber(grn.net_weight_from_weighbridge) ?? 0, slices, originalReceivedQty);

    const nowIso = new Date().toISOString();

    const splitPayloads: JsonRecord[] = [];
    for (let i = 0; i < slices.length; i += 1) {
      const slice = slices[i];
      const lineRef = `SPLIT_${i}`;
      const newGrnNumber = await generateProcurementDocNumber("GRN");
      const newId = crypto.randomUUID();

      splitPayloads.push({
        ...grn,
        id: newId,
        grn_number: newGrnNumber,
        received_qty: slice.quantity,
        // "Invoice qty" is the ge_qty column everywhere else (GRN post, AC01). With an Invoice Qty given it is that
        // invoice's own quantity; for an old caller it stays this slice's share of the original.
        ge_qty: slice.invoiceQuantity ?? geQtyShares[i],
        // Recomputed per child. It used to be copied whole from the original, so every child of a short GRN showed the
        // original's full shortage again (prod GRN 2000000701: 1 on each of two children, 2 in total instead of 1).
        discrepancy_qty: Number(((slice.invoiceQuantity ?? geQtyShares[i]) - slice.quantity).toFixed(6)),
        discrepancy_remarks: Math.abs((slice.invoiceQuantity ?? geQtyShares[i]) - slice.quantity) > 0.0001
          ? (slice.remarks ?? toTrimmedString(grn.discrepancy_remarks) ?? null) || null
          : null,
        considered_qty: consideredQtyShares[i],
        net_weight_from_weighbridge: netWeightShares[i],
        invoice_number: slice.invoiceNumber,
        invoice_date: slice.invoiceDate,
        invoice_rate: slice.invoiceRate,
        gst_pct: slice.gstPct,
        rate_confirmed: true,
        status: "POSTED",
        // §DEVIATION note in the migration -- gate_entry_line_id must stay
        // NULL on every split row (the old unique index is still active and
        // undroppable right now); source_gate_entry_line_id carries the same
        // reference instead.
        gate_entry_line_id: null,
        source_gate_entry_line_id: grn.gate_entry_line_id,
        split_source_grn_id: grn.id,
        stock_document_id: null,
        stock_ledger_id: null,
        reversal_grn_id: null,
        reversal_approved_by: null,
        reversal_approved_at: null,
        reversal_reason: null,
        confirmed_rate: slice.invoiceRate,
        confirmed_rate_by: ctx.auth_user_id,
        confirmed_rate_at: nowIso,
        vendor_payable_override: null,
        transporter_payable_override: null,
        last_mile_payable_override: null,
        cha_payable_override: null,
        revised_payment_date: null,
        created_at: nowIso,
        last_updated_at: nowIso,
        system_created_at: nowIso,
        created_by: ctx.auth_user_id,
        posted_by: ctx.auth_user_id,
        posted_at: nowIso,
        line_ref: lineRef,
      });
    }

    // A split changes commercial documents only. The original P101 may have
    // moved from QI through QA (or even been consumed) long before invoices
    // arrive, so it must never be reversed/re-posted here. The database RPC
    // atomically creates the invoice GRNs and recalculates the one original
    // physical receipt's valuation from all child invoices.
    const { data: splitResult, error: splitError } = await serviceRoleClient
      .schema("erp_procurement")
      .rpc("complete_grn_commercial_split", {
        p_original_grn_id: grnId,
        p_splits: splitPayloads,
        p_actor: ctx.auth_user_id,
        p_reason: `Commercial invoice split into ${slices.length} invoices`,
      });
    if (splitError) {
      if (String(splitError.message).includes("GRN_SPLIT_SETTLEMENT_EXISTS")) {
        return procurementErrorResponse(req, ctx, "GRN_SPLIT_SETTLEMENT_EXISTS", 409, "This GRN has a Settlement Invoice. Reverse it first (PO12), then split.");
      }
      return procurementErrorResponse(req, ctx, "GRN_SPLIT_FAILED", 500, splitError.message || "Unable to split GRN.");
    }

    // The RPC atomically changes the source valuation. Carry that value
    // through downstream QA/production postings using the standard cascade
    // engine; this is the same correction propagation used by normal mapping.
    const splitValuation = (splitResult as JsonRecord | null)?.split_source_valuation as JsonRecord | undefined;
    const sourceLedgerId = toTrimmedString(splitValuation?.source_stock_ledger_id);
    const sourceRate = Number(splitValuation?.valuation_rate);
    if (sourceLedgerId && Number.isFinite(sourceRate) && sourceRate >= 0) {
      await cascadeRecalculate(
        [{ ledgerId: sourceLedgerId, newRate: sourceRate }],
        ctx.auth_user_id,
        "GRN commercial invoice split valuation cascade",
      );
    }

    return okResponse({
      original_grn_id: grnId,
      new_grns: splitPayloads.map((p) => ({ id: p.id, grn_number: p.grn_number, received_qty: p.received_qty, invoice_number: p.invoice_number })),
    }, ctx.request_id, req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "GRN_SPLIT_FAILED";
    return procurementErrorResponse(req, ctx, message, message === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, message);
  }
}
