/*
 * File-ID: 16.9.1
 * File-Path: supabase/functions/api/_core/procurement/sales_order.handlers.ts
 * Gate: 16.9
 * Phase: 16
 * Domain: PROCUREMENT
 * Purpose: Sales order issue lifecycle plus sales invoice creation and posting.
 * Authority: Backend
 */

import type { ContextResolution } from "../../_pipeline/context.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { todayIsoInKolkata } from "../../_shared/dateUtils.ts";
import { isManualDocumentDateWithinWindow, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE } from "../../_shared/manualDocumentDateWindow.ts";
import { generateMaterialDocNumber } from "../../_shared/materialDocument.ts";
import { errorResponse, okResponse } from "../response.ts";
import { assertCompanyScope } from "../../_shared/companyScope.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { hasPhysicalInventoryBlock as sharedHasPhysicalInventoryBlock } from "../../_shared/physicalInventoryBlock.ts";
import { INDIAN_STATE_NAMES } from "../../_shared/indianStates.ts";
import { readAclSnapshotDecisionAny } from "../../_shared/acl_snapshot.ts";
import { getEligibleProdshadeIdsForVendorCode, isPrimaryVendorCodeForCompany } from "../production/vendor_code.handlers.ts";

type JsonRecord = Record<string, unknown>;
type ProcurementHandlerContext = {
  context: Extract<ContextResolution, { status: "RESOLVED" }>;
  request_id: string;
  auth_user_id: string;
  roleCode: string;
};
type SoRow = Record<string, unknown>;
type SoLineRow = Record<string, unknown>;
type SalesInvoiceRow = Record<string, unknown>;
type SalesInvoiceLineRow = Record<string, unknown>;

const SO_STATUSES = new Set(["CREATED", "ISSUED", "INVOICED", "CLOSED", "CANCELLED"]);
const SO_LINE_STATUSES = new Set(["OPEN", "PARTIALLY_ISSUED", "FULLY_ISSUED", "KNOCKED_OFF", "CANCELLED"]);
const SALES_INVOICE_STATUSES = new Set(["DRAFT", "POSTED", "CANCELLED"]);
const GST_TYPES = new Set(["CGST_SGST", "IGST"]);
const REBATE_BASIS_VALUES = new Set(["BASE_UOM", "PO_UOM"]);
const PACKAGING_BASIS_VALUES = new Set(["FLAT", "PER_KG"]);
const PACKAGING_GST_TREATMENTS = new Set(["NO_GST", "SAME_AS_MATERIAL", "CUSTOM"]);
const SHIP_TO_TYPES = new Set(["REGISTERED", "UNREGISTERED"]);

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

function parsePositiveNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseNullableNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function todayIsoDate(): string {
  return todayIsoInKolkata();
}

type ResolvedShipTo = {
  ship_to_same_as_customer: boolean;
  ship_to_type: string | null;
  ship_to_gst_number: string | null;
  ship_to_name: string | null;
  ship_to_address: string | null;
  ship_to_state: string | null;
  delivery_address: string | null;
};

// §113.16 — GST place-of-supply is the Ship-To location, not the customer's
// registered/billing address -- those can legitimately differ. Resolves to
// an EFFECTIVE value either way (copies the customer's own data when
// same_as_customer, or takes the caller's manual entry otherwise) so no
// downstream code (DO create, PGI GST-type derivation) ever needs to branch
// on same_as_customer or re-query customer_master.
function resolveShipTo(body: JsonRecord, customer: JsonRecord): ResolvedShipTo {
  const sameAsCustomer = body.ship_to_same_as_customer === undefined ? true : Boolean(body.ship_to_same_as_customer);
  if (sameAsCustomer) {
    const address = toTrimmedString(customer.delivery_address) || toTrimmedString(customer.billing_address) || null;
    return {
      ship_to_same_as_customer: true,
      ship_to_type: null,
      ship_to_gst_number: null,
      ship_to_name: toTrimmedString(customer.customer_name) || null,
      ship_to_address: address,
      ship_to_state: toTrimmedString(customer.billing_state) || null,
      delivery_address: address,
    };
  }
  const shipToType = toUpperTrimmedString(body.ship_to_type) || null;
  const shipToState = toTrimmedString(body.ship_to_state) || null;
  const shipToName = toTrimmedString(body.ship_to_name) || null;
  const shipToAddress = toTrimmedString(body.ship_to_address) || null;
  const shipToGstNumber = shipToType === "REGISTERED" ? (toTrimmedString(body.ship_to_gst_number) || null) : null;
  return {
    ship_to_same_as_customer: false,
    ship_to_type: shipToType,
    ship_to_gst_number: shipToGstNumber,
    ship_to_name: shipToName,
    ship_to_address: shipToAddress,
    ship_to_state: shipToState,
    delivery_address: shipToAddress,
  };
}

function validateResolvedShipTo(resolved: ResolvedShipTo): string | null {
  if (!resolved.ship_to_state) return "SO_SHIP_TO_STATE_REQUIRED";
  if (!resolved.ship_to_same_as_customer) {
    if (!resolved.ship_to_name) return "SO_SHIP_TO_NAME_REQUIRED";
    if (!resolved.ship_to_address) return "SO_SHIP_TO_ADDRESS_REQUIRED";
    if (!resolved.ship_to_type || !SHIP_TO_TYPES.has(resolved.ship_to_type)) return "SO_SHIP_TO_TYPE_INVALID";
    if (resolved.ship_to_type === "REGISTERED" && !resolved.ship_to_gst_number) return "SO_SHIP_TO_GST_NUMBER_REQUIRED";
    // Manual Ship-To entry -- frontend dropdown only offers Indian states.
    // same_as_customer's state isn't re-checked here since it's just a copy
    // of the customer's own (already-validated-elsewhere, possibly foreign
    // for an EXPORT customer) billing_state.
    if (!INDIAN_STATE_NAMES.has(resolved.ship_to_state)) return "SO_SHIP_TO_STATE_INVALID";
  }
  return null;
}

function getPathSegments(req: Request): string[] {
  return new URL(req.url).pathname.split("/").filter(Boolean);
}

function getIdFromPath(req: Request): string {
  return getPathSegments(req)[3] ?? "";
}

function getLineIdFromPath(req: Request): string {
  return getPathSegments(req)[5] ?? "";
}

function salesErrorResponse(
  req: Request,
  ctx: ProcurementHandlerContext,
  code: string,
  status: number,
  message: string,
): Response {
  return errorResponse(code, message, ctx.request_id, "NONE", status, {}, req);
}

// One External SO Number = one non-cancelled SO per company. The DB trigger
// (20261223120000) is the real guard; these give the user the other SO's number.
function duplicateExternalSoResponse(req: Request, ctx: ProcurementHandlerContext, soNumber: string): Response {
  return salesErrorResponse(req, ctx, "SO_EXTERNAL_NUMBER_DUPLICATE", 409,
    `External SO Number is already used in SO ${soNumber}. Use that SO, or cancel it first.`);
}

function duplicateExternalSoFromDbError(error: { message?: string } | null | undefined): string | null {
  return /SO_EXTERNAL_NUMBER_DUPLICATE:(\S+)/.exec(error?.message ?? "")?.[1] ?? null;
}

// Pre-check for paths that would otherwise burn an SO number or write lines first.
async function findDuplicateExternalSo(companyId: string, externalNumber: string, excludeSoId: string | null = null): Promise<string | null> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .rpc("find_duplicate_external_so", { p_company_id: companyId, p_external_number: externalNumber, p_exclude_so_id: excludeSoId });
  if (error) throw new Error("SO_EXTERNAL_NUMBER_CHECK_FAILED");
  return toTrimmedString(data) || null;
}

function assertProcurementReadRole(_ctx: ProcurementHandlerContext): void {
  // Protected by upstream pipeline/ACL layer.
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

  if (error || !data) {
    throw new Error("PROCUREMENT_DOC_NUMBER_FAILED");
  }

  return String(data);
}

async function fetchMaterial(materialId: string): Promise<JsonRecord> {
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("material_master")
    .select("*")
    .eq("id", materialId)
    .single();

  if (error || !data) {
    throw new Error("MATERIAL_NOT_FOUND");
  }

  return data as JsonRecord;
}

async function assertSalesMaterial(materialId: string): Promise<JsonRecord> {
  const material = await fetchMaterial(materialId);
  const materialType = toUpperTrimmedString(material.material_type);
  // §113.1 — SO01 phase-1 scope is RM/PM/INT; FG dispatch is a separate future module.
  if (!["RM", "PM", "INT"].includes(materialType)) {
    throw new Error("ONLY_RM_PM_ALLOWED");
  }
  return material;
}

// §113.6 — a customer must be mapped to the SO's own company, not just
// exist anywhere in the system. customer_company_map is the source of truth
// (see om/customer.handlers.ts's mapCustomerToCompanyHandler).
async function assertCustomerMappedToCompany(customerId: string, companyId: string): Promise<void> {
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("customer_company_map")
    .select("customer_id")
    .eq("customer_id", customerId)
    .eq("company_id", companyId)
    .eq("active", true)
    .maybeSingle();

  if (error) {
    throw new Error("SO_CUSTOMER_COMPANY_MAP_LOOKUP_FAILED");
  }
  if (!data) {
    throw new Error("CUSTOMER_NOT_MAPPED_TO_COMPANY");
  }
}

export type PackagingCostInput = {
  basis: string | null;
  rate: number | null;
  gstTreatment: string | null;
  customGstRate: number | null;
};

function computePackagingCost(input: PackagingCostInput, quantity: number): number {
  if (!input.basis || input.rate === null) {
    return 0;
  }
  return input.basis === "PER_KG" ? input.rate * quantity : input.rate;
}

// §113.9 — packaging cost formula, three GST-treatment branches.
// Exported so delivery_order.handlers.ts's DO create can recompute the same
// values at the DO's own (possibly partial-dispatch) quantity, not just
// copy the source line's full-quantity totals verbatim (§113.13).
export function computeLineValues(params: {
  rate: number;
  discountPct: number;
  quantity: number;
  materialGstRate: number | null;
  packaging: PackagingCostInput;
}): {
  netRate: number;
  packagingCostAmount: number;
  taxableValue: number;
  gstAmount: number;
  totalValue: number;
} {
  const { rate, discountPct, quantity, materialGstRate, packaging } = params;
  const netRate = Number((rate * (1 - discountPct / 100)).toFixed(4));
  const baseValue = Number((netRate * quantity).toFixed(4));
  const packagingCostAmount = Number(computePackagingCost(packaging, quantity).toFixed(4));
  const gstRate = materialGstRate ?? 0;

  if (packagingCostAmount <= 0 || packaging.gstTreatment === "NO_GST" || !packaging.gstTreatment) {
    const taxableValue = baseValue;
    const gstAmount = Number((taxableValue * gstRate / 100).toFixed(4));
    return {
      netRate,
      packagingCostAmount,
      taxableValue,
      gstAmount,
      totalValue: Number((taxableValue + gstAmount + packagingCostAmount).toFixed(4)),
    };
  }

  if (packaging.gstTreatment === "SAME_AS_MATERIAL") {
    const taxableValue = Number((baseValue + packagingCostAmount).toFixed(4));
    const gstAmount = Number((taxableValue * gstRate / 100).toFixed(4));
    return { netRate, packagingCostAmount, taxableValue, gstAmount, totalValue: Number((taxableValue + gstAmount).toFixed(4)) };
  }

  // CUSTOM
  const packagingGstRate = packaging.customGstRate ?? 0;
  const baseGstAmount = Number((baseValue * gstRate / 100).toFixed(4));
  const packagingGstAmount = Number((packagingCostAmount * packagingGstRate / 100).toFixed(4));
  const taxableValue = Number((baseValue + packagingCostAmount).toFixed(4));
  const gstAmount = Number((baseGstAmount + packagingGstAmount).toFixed(4));
  return {
    netRate,
    packagingCostAmount,
    taxableValue,
    gstAmount,
    totalValue: Number((baseValue + packagingCostAmount + baseGstAmount + packagingGstAmount).toFixed(4)),
  };
}

// §113.5 — line-level lock: a line is frozen once any DO (delivery_challan_line)
// references it. Derived, not stored — no sync-drift risk.
// §113.15 -- a cancelled DO (delivery_challan.status = CANCELLED, the new
// pre-PGI DO reversal) must release the SO line it was locking, otherwise
// "reverse the DO to edit header fields" (the error message below) would be
// false -- the line would stay locked forever even after the DO is gone.
async function fetchLockedSoLineIds(soId: string): Promise<Set<string>> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("delivery_challan_line")
    .select("so_line_id, delivery_challan!inner(sales_order_id, status)")
    .eq("delivery_challan.sales_order_id", soId)
    .neq("delivery_challan.status", "CANCELLED");

  if (error) {
    throw new Error("SO_DO_LOCK_LOOKUP_FAILED");
  }

  return new Set(
    ((data ?? []) as JsonRecord[])
      .map((row) => toTrimmedString(row.so_line_id))
      .filter(Boolean),
  );
}

async function fetchSo(soId: string): Promise<SoRow> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("sales_order")
    .select("*")
    .eq("id", soId)
    .single();

  if (error || !data) {
    throw new Error("SO_NOT_FOUND");
  }

  return data as SoRow;
}

async function assertSoVisibleToContext(ctx: ProcurementHandlerContext, so: SoRow): Promise<void> {
  // An ACL-MASTER can hold active access to several companies. The old
  // comparison only accepted the currently selected company, even though the
  // shared scope guard correctly accepts every assigned company.
  await assertCompanyScope(ctx, toTrimmedString(so.company_id));
}

async function fetchSoLines(soId: string): Promise<SoLineRow[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("sales_order_line")
    .select("*")
    .eq("so_id", soId)
    .order("line_number", { ascending: true });

  if (error) {
    throw new Error("SO_LINE_FETCH_FAILED");
  }

  return (data ?? []) as SoLineRow[];
}

async function hydrateSo(soId: string, ctx?: ProcurementHandlerContext): Promise<JsonRecord> {
  const so = await fetchSo(soId);
  if (ctx) {
    await assertSoVisibleToContext(ctx, so);
  }

  const [linesResp, dcResp, gxoResp, allocations] = await Promise.all([
    serviceRoleClient
      .schema("erp_procurement")
      .from("sales_order_line")
      .select("*")
      .eq("so_id", soId)
      .order("line_number", { ascending: true }),
    serviceRoleClient
      .schema("erp_procurement")
      .from("delivery_challan")
      .select("*")
      .eq("sales_order_id", soId)
      .order("created_at", { ascending: false }),
    serviceRoleClient
      .schema("erp_procurement")
      .from("gate_exit_outbound")
      .select("*")
      // gate_exit_outbound's real FK column is sales_order_id — "so_id" was
      // never a real column, so this query 500'd on every SO create/fetch.
      .eq("sales_order_id", soId)
      .order("created_at", { ascending: false }),
    fetchActiveMapAllocationsForSo(soId),
  ]);

  if (linesResp.error) throw new Error("SO_LINE_FETCH_FAILED");
  if (dcResp.error) throw new Error("SO_DC_FETCH_FAILED");
  if (gxoResp.error) throw new Error("SO_GXO_FETCH_FAILED");

  // §136 — the Edit UI needs to know, per line, whether it is Mapped (locks
  // that line's own fields) and, for the header, whether ANY line is Mapped
  // (locks Customer/Bill-To/Ship-To document-wide) — see
  // updateSalesOrderUnifiedHandler's own lock rules, which this mirrors.
  const mappedQtyByLine = new Map<string, number>();
  for (const alloc of allocations) {
    const lineId = toTrimmedString(alloc.so_line_id);
    mappedQtyByLine.set(lineId, (mappedQtyByLine.get(lineId) ?? 0) + Number(alloc.allocated_qty ?? 0));
  }
  const lines = ((linesResp.data ?? []) as JsonRecord[]).map((line) => {
    const mappedQty = mappedQtyByLine.get(toTrimmedString((line as JsonRecord).id)) ?? 0;
    return { ...(line as JsonRecord), mapped_qty: mappedQty, is_mapped: mappedQty > 0.0001 };
  });

  return {
    ...so,
    lines,
    has_active_mapping: allocations.length > 0,
    delivery_challans: dcResp.data ?? [],
    gate_exit_outbound: gxoResp.data ?? [],
  };
}

// Re-exported (not redefined) so delivery_order.handlers.ts / rtv.handlers.ts / do_unified.handlers.ts
// keep working unchanged — the real implementation now lives in _shared/physicalInventoryBlock.ts
// (§Q1-2026-09-29) so every caller (including Process PO/Packing PO/Inward QA/Opening Stock/PTO/
// Location Transfer, newly wired up) shares one definition instead of hand-copied duplicates.
export const hasPhysicalInventoryBlock = sharedHasPhysicalInventoryBlock;

export async function getSnapshotForIssue(
  companyId: string,
  storageLocationId: string,
  materialId: string,
): Promise<JsonRecord> {
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .from("stock_snapshot")
    .select("*")
    .eq("company_id", companyId)
    .eq("storage_location_id", storageLocationId)
    .eq("material_id", materialId)
    .eq("stock_type_code", "UNRESTRICTED")
    .is("batch_id", null)
    .maybeSingle();

  if (error || !data) {
    throw new Error("INSUFFICIENT_STOCK");
  }

  return data;
}

async function fetchSalesInvoice(invoiceId: string): Promise<SalesInvoiceRow> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("sales_invoice")
    .select("*")
    .eq("id", invoiceId)
    .single();

  if (error || !data) {
    throw new Error("SALES_INVOICE_NOT_FOUND");
  }

  return data as SalesInvoiceRow;
}

// Was comparing against the session's active company instead of validating
// real company membership via the shared assertCompanyScope(ctx,
// record.company_id) helper -- same bug class fixed in inward_qa/sfg_qa/rtv/
// invoice_verification/landed_cost handlers: a multi-company user browsing
// another of their own companies' Sales Invoice would 403 on the detail/action.
async function assertInvoiceVisibleToContext(ctx: ProcurementHandlerContext, invoice: SalesInvoiceRow): Promise<void> {
  try {
    await assertCompanyScope(ctx, toTrimmedString(invoice.company_id));
  } catch {
    throw new Error("SALES_INVOICE_SCOPE_VIOLATION");
  }
}

async function fetchSalesInvoiceLines(invoiceId: string): Promise<SalesInvoiceLineRow[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("sales_invoice_line")
    .select("*")
    .eq("invoice_id", invoiceId)
    .order("line_number", { ascending: true });

  if (error) {
    throw new Error("SALES_INVOICE_LINE_FETCH_FAILED");
  }

  return (data ?? []) as SalesInvoiceLineRow[];
}

async function hydrateSalesInvoice(
  invoiceId: string,
  ctx?: ProcurementHandlerContext,
): Promise<JsonRecord> {
  const invoice = await fetchSalesInvoice(invoiceId);
  if (ctx) {
    await assertInvoiceVisibleToContext(ctx, invoice);
  }
  const lines = await fetchSalesInvoiceLines(invoiceId);
  // §133.13 -- additional cost lines live in their own table (a variable-
  // length list, unlike the header's single freight_* set of columns).
  // Dispatch Reco is generated in the same P601 posting transaction. It is
  // read-only here: a user must reverse the invoice rather than alter audit rows.
  const soLineIds = [...new Set(lines.map((line) => toTrimmedString(line.so_line_id)).filter(Boolean))];
  const materialIds = [...new Set(lines.map((line) => toTrimmedString(line.material_id)).filter(Boolean))];
  const [additionalCostResult, dispatchRecoResult, soLineResult, materialResult, sellerResult, dcResult] = await Promise.all([
    serviceRoleClient
      .schema("erp_procurement")
      .from("sales_invoice_additional_cost_line")
      .select("id, category_id, amount, gst_included, gst_treatment, gst_rate, gst_amount, line_total, additional_cost_category:category_id(category_name)")
      .eq("invoice_id", invoiceId),
    serviceRoleClient
      .schema("erp_production")
      .from("dispatch_reco")
      .select("id, invoice_number, tally_invoice_number, tally_invoice_date, inbound_number, dc_number, so_number, fo_number, dispatch_category, process_order_number, batch_number, packing_order_number, po_type, dispatch_qty_kg, material_id, line_material_type, standard_qty, actual_qty, ap_approved_qty, is_voided, voided_at")
      .eq("invoice_id", invoiceId)
      .order("created_at", { ascending: true }),
    soLineIds.length
      ? serviceRoleClient.schema("erp_procurement").from("sales_order_line").select("id, hsn_code").in("id", soLineIds)
      : Promise.resolve({ data: [] as JsonRecord[], error: null }),
    materialIds.length
      ? serviceRoleClient.schema("erp_master").from("material_master").select("id, material_name, document_name, hsn_code").in("id", materialIds)
      : Promise.resolve({ data: [] as JsonRecord[], error: null }),
    invoice.company_id
      ? serviceRoleClient.schema("erp_master").from("companies").select("company_name, full_address, state_name, gst_number").eq("id", invoice.company_id).maybeSingle()
      : Promise.resolve({ data: null as JsonRecord | null, error: null }),
    invoice.dc_id
      ? serviceRoleClient.schema("erp_procurement").from("delivery_challan").select("dc_number, dc_date, lr_number, lr_date, vehicle_number, transporter_id").eq("id", invoice.dc_id).maybeSingle()
      : Promise.resolve({ data: null as JsonRecord | null, error: null }),
  ]);
  const { data: additionalCostLines, error: additionalCostLinesError } = additionalCostResult;
  if (additionalCostLinesError) throw new Error("SALES_INVOICE_ADDITIONAL_COST_FETCH_FAILED");
  if (dispatchRecoResult.error) throw new Error("SALES_INVOICE_DISPATCH_RECO_FETCH_FAILED");
  if (soLineResult.error) throw new Error("SALES_INVOICE_SO_LINE_FETCH_FAILED");
  if (materialResult.error) throw new Error("SALES_INVOICE_MATERIAL_FETCH_FAILED");
  if (sellerResult.error) throw new Error("SALES_INVOICE_SELLER_FETCH_FAILED");
  if (dcResult.error) throw new Error("SALES_INVOICE_DC_FETCH_FAILED");
  const soLineMap = new Map(((soLineResult.data ?? []) as JsonRecord[]).map((line) => [String(line.id), line]));
  const materialMap = new Map(((materialResult.data ?? []) as JsonRecord[]).map((material) => [String(material.id), material]));
  const hydratedLines = lines.map((line) => {
    const soLine = soLineMap.get(toTrimmedString(line.so_line_id));
    const material = materialMap.get(toTrimmedString(line.material_id));
    return {
      ...line,
      hsn_code: toTrimmedString(soLine?.hsn_code) || toTrimmedString(material?.hsn_code) || null,
      material_name: toTrimmedString(material?.material_name) || null,
      document_name: toTrimmedString(material?.document_name) || null,
    };
  });
  const additionalCostLineRows = ((additionalCostLines ?? []) as JsonRecord[]).map((row) => ({
    ...row,
    category_name: (row.additional_cost_category as JsonRecord | null)?.category_name ?? null,
    additional_cost_category: undefined,
  }));
  return {
    ...invoice,
    lines: hydratedLines,
    additional_cost_lines: additionalCostLineRows,
    dispatch_reco_lines: (dispatchRecoResult.data ?? []) as JsonRecord[],
    seller: sellerResult.data ?? null,
    delivery_challan: dcResult.data ?? null,
  };
}

async function fetchDeliveryChallan(dcId: string): Promise<JsonRecord> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("delivery_challan")
    .select("*")
    .eq("id", dcId)
    .single();

  if (error || !data) {
    throw new Error("DC_NOT_FOUND");
  }

  return data as JsonRecord;
}

async function fetchDeliveryChallanLines(dcId: string): Promise<JsonRecord[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("delivery_challan_line")
    .select("*")
    .eq("dc_id", dcId)
    .order("line_number", { ascending: true });

  if (error) {
    throw new Error("DC_LINE_FETCH_FAILED");
  }

  return (data ?? []) as JsonRecord[];
}

async function getCompanyAndCustomerTaxContext(companyId: string, customerId: string): Promise<{
  companyGstNumber: string | null;
  companyStateName: string | null;
  customerGstNumber: string | null;
  customerBillingState: string | null;
}> {
  const [companyResp, customerResp] = await Promise.all([
    serviceRoleClient
      .schema("erp_master")
      .from("companies")
      .select("gst_number, state_name")
      .eq("id", companyId)
      .maybeSingle(),
    serviceRoleClient
      .schema("erp_master")
      .from("customer_master")
      .select("gst_number, billing_state")
      .eq("id", customerId)
      .maybeSingle(),
  ]);

  if (companyResp.error || customerResp.error) {
    throw new Error("SALES_TAX_CONTEXT_FETCH_FAILED");
  }

  return {
    companyGstNumber: toTrimmedString(companyResp.data?.gst_number) || null,
    companyStateName: toTrimmedString(companyResp.data?.state_name) || null,
    customerGstNumber: toTrimmedString(customerResp.data?.gst_number) || null,
    customerBillingState: toTrimmedString(customerResp.data?.billing_state) || null,
  };
}

// §113 GST design session, 2026-07-30 — was GSTIN state-code-prefix
// comparison, which always fell through to IGST for an unregistered
// customer (no GSTIN, so the code side was always empty). Place of supply
// is the customer's own registered state, independent of registration
// status -- compare state names directly, same as vendor_master's own
// reg_address_state pattern on the purchase side.
// Exported -- already source-agnostic (just compares two state-name
// strings), so delivery_order.handlers.ts's PGI+Invoice handler reuses it
// as-is for STO (sending vs receiving company state), not just SO
// (company vs customer billing state).
export function deriveSalesInvoiceGstType(companyStateName: string | null, customerBillingState: string | null): "CGST_SGST" | "IGST" {
  const company = companyStateName?.trim().toLowerCase() ?? "";
  const customer = customerBillingState?.trim().toLowerCase() ?? "";
  if (company && customer && company === customer) {
    return "CGST_SGST";
  }
  return "IGST";
}

async function updateSoStatusFromInvoices(soId: string): Promise<void> {
  const lines = await fetchSoLines(soId);
  if (lines.length === 0) {
    return;
  }

  const lineIds = lines.map((line) => String(line.id));
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("sales_invoice_line")
    .select("quantity, so_line_id, sales_invoice!inner(status)")
    .in("so_line_id", lineIds)
    .eq("sales_invoice.status", "POSTED");

  if (error) {
    throw new Error("SO_INVOICE_ROLLUP_FAILED");
  }

  const postedQtyByLine = new Map<string, number>();
  for (const row of (data ?? []) as JsonRecord[]) {
    const lineId = toTrimmedString(row.so_line_id);
    const nextQty = (postedQtyByLine.get(lineId) ?? 0) + (parsePositiveNumber(row.quantity) ?? 0);
    postedQtyByLine.set(lineId, Number(nextQty.toFixed(6)));
  }

  const allIssuedQtyInvoiced = lines.every((line) => {
    const issuedQty = parseNullableNumber(line.issued_qty) ?? 0;
    const postedQty = postedQtyByLine.get(String(line.id)) ?? 0;
    return issuedQty <= 0 || postedQty >= issuedQty;
  });

  if (!allIssuedQtyInvoiced) {
    return;
  }

  await serviceRoleClient
    .schema("erp_procurement")
    .from("sales_order")
    .update({
      status: "INVOICED",
      last_updated_at: new Date().toISOString(),
    })
    .eq("id", soId)
    .in("status", ["CREATED", "ISSUED"]);
}

export async function createSOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    const soDate = toTrimmedString(body.so_date) || todayIsoDate();
    const customerPoDate = toTrimmedString(body.customer_po_date);
    if (!isManualDocumentDateWithinWindow(soDate) || (customerPoDate && !isManualDocumentDateWithinWindow(customerPoDate))) {
      return salesErrorResponse(req, ctx, "SO_MANUAL_DATE_OUTSIDE_ALLOWED_WINDOW", 400, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE);
    }
    const companyId = await getCompanyScope(ctx, toTrimmedString(body.company_id));
    const customerId = toTrimmedString(body.customer_id);
    const customerPoNumber = toTrimmedString(body.customer_po_number);
    const lines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];

    if (!companyId || !customerId || !customerPoNumber || lines.length === 0) {
      return salesErrorResponse(req, ctx, "SO_CREATE_INVALID", 400, "company_id, customer_id, customer_po_number, and at least one line are required.");
    }
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return salesErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    await assertCustomerMappedToCompany(customerId, companyId);

    // §113.16 -- Ship-To resolves to an effective value at save time (either
    // copied from the customer, or the caller's manual entry), never a live
    // lookup downstream.
    const { data: customer, error: customerError } = await serviceRoleClient
      .schema("erp_master")
      .from("customer_master")
      .select("customer_name, delivery_address, billing_address, billing_state")
      .eq("id", customerId)
      .maybeSingle();
    if (customerError || !customer) {
      return salesErrorResponse(req, ctx, "SO_CUSTOMER_LOOKUP_FAILED", 500, "Unable to load customer for Ship-To resolution.");
    }
    const shipTo = resolveShipTo(body, customer as JsonRecord);
    const shipToValidationError = validateResolvedShipTo(shipTo);
    if (shipToValidationError) {
      return salesErrorResponse(req, ctx, shipToValidationError, 400, "Ship-To details are incomplete (State is mandatory -- fix it on Customer Master, or uncheck 'Same as Customer' and enter it manually).");
    }

    const linePayload: JsonRecord[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const materialId = toTrimmedString(line.material_id);
      const quantity = parsePositiveNumber(line.quantity);
      const rate = parsePositiveNumber(line.rate);
      const discountPct = parseNullableNumber(line.discount_pct) ?? 0;
      const gstRate = parseNullableNumber(line.gst_rate);
      const freightTerm = toTrimmedString(line.freight_term) || null;
      const remarks = toTrimmedString(line.remarks) || null;
      const hasRebate = Boolean(line.has_rebate);
      const rebateRate = hasRebate ? parseNullableNumber(line.rebate_rate) : null;
      const rebateBasis = hasRebate ? toTrimmedString(line.rebate_rate_uom_basis).toUpperCase() || null : null;
      const rebateRemarks = hasRebate ? toTrimmedString(line.rebate_remarks) || null : null;
      const packagingBasis = toTrimmedString(line.packaging_cost_basis).toUpperCase() || null;
      const packagingRate = parseNullableNumber(line.packaging_cost_rate);
      const packagingGstTreatment = toTrimmedString(line.packaging_gst_treatment).toUpperCase() || null;
      const packagingCustomGstRate = parseNullableNumber(line.packaging_gst_rate);

      if (!materialId || !quantity || !rate) {
        return salesErrorResponse(req, ctx, "SO_LINE_INVALID", 400, `material_id, quantity, and rate are required for line ${index + 1}.`);
      }
      if (discountPct < 0 || discountPct > 100) {
        return salesErrorResponse(req, ctx, "SO_DISCOUNT_INVALID", 400, `discount_pct must be between 0 and 100 for line ${index + 1}.`);
      }
      if (hasRebate && rebateBasis && !REBATE_BASIS_VALUES.has(rebateBasis)) {
        return salesErrorResponse(req, ctx, "SO_REBATE_BASIS_INVALID", 400, `Invalid rebate basis for line ${index + 1}.`);
      }
      if (packagingBasis && !PACKAGING_BASIS_VALUES.has(packagingBasis)) {
        return salesErrorResponse(req, ctx, "SO_PACKAGING_BASIS_INVALID", 400, `Invalid packaging cost basis for line ${index + 1}.`);
      }
      if (packagingGstTreatment && !PACKAGING_GST_TREATMENTS.has(packagingGstTreatment)) {
        return salesErrorResponse(req, ctx, "SO_PACKAGING_GST_TREATMENT_INVALID", 400, `Invalid packaging GST treatment for line ${index + 1}.`);
      }
      if (packagingGstTreatment === "CUSTOM" && packagingCustomGstRate === null) {
        return salesErrorResponse(req, ctx, "SO_PACKAGING_GST_RATE_REQUIRED", 400, `Custom packaging GST rate is required for line ${index + 1}.`);
      }

      const material = await assertSalesMaterial(materialId);
      const computed = computeLineValues({
        rate,
        discountPct,
        quantity,
        materialGstRate: gstRate,
        packaging: { basis: packagingBasis, rate: packagingRate, gstTreatment: packagingGstTreatment, customGstRate: packagingCustomGstRate },
      });

      linePayload.push({
        line_number: index + 1,
        material_id: materialId,
        quantity,
        uom_code: toTrimmedString(line.uom_code) || toTrimmedString(material.base_uom_code),
        rate,
        discount_pct: discountPct,
        net_rate: computed.netRate,
        gst_rate: gstRate,
        gst_amount: computed.gstAmount,
        total_value: computed.totalValue,
        balance_qty: quantity,
        freight_term: freightTerm,
        remarks,
        has_rebate: hasRebate,
        rebate_rate: rebateRate,
        rebate_rate_uom_basis: rebateBasis,
        rebate_remarks: rebateRemarks,
        packaging_cost_basis: packagingBasis,
        packaging_cost_rate: packagingRate,
        packaging_cost_amount: computed.packagingCostAmount || null,
        packaging_gst_treatment: packagingGstTreatment,
        packaging_gst_rate: packagingGstTreatment === "CUSTOM" ? packagingCustomGstRate : null,
      });
    }

    const duplicateSo = await findDuplicateExternalSo(companyId, customerPoNumber);
    if (duplicateSo) return duplicateExternalSoResponse(req, ctx, duplicateSo);

    const soNumber = await generateProcurementDocNumber("SO");
    const { data: so, error: soError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sales_order")
      .insert({
        so_number: soNumber,
        so_date: soDate,
        company_id: companyId,
        customer_id: customerId,
        customer_po_number: customerPoNumber,
        customer_po_date: customerPoDate || null,
        delivery_address: shipTo.delivery_address,
        payment_term_id: toTrimmedString(body.payment_term_id) || null,
        remarks: toTrimmedString(body.remarks) || null,
        ship_to_same_as_customer: shipTo.ship_to_same_as_customer,
        ship_to_type: shipTo.ship_to_type,
        ship_to_gst_number: shipTo.ship_to_gst_number,
        ship_to_name: shipTo.ship_to_name,
        ship_to_address: shipTo.ship_to_address,
        ship_to_state: shipTo.ship_to_state,
        created_by: ctx.auth_user_id,
      })
      .select("*")
      .single();

    if (soError || !so) {
      console.error("[createSalesOrderHandler] sales order insert failed", {
        request_id: ctx.request_id,
        error: soError,
      });
      const racedSo = duplicateExternalSoFromDbError(soError);
      if (racedSo) return duplicateExternalSoResponse(req, ctx, racedSo);
      return salesErrorResponse(req, ctx, "SO_CREATE_FAILED", 500, "Unable to create sales order.");
    }

    const lineInsertPayload = linePayload.map((line) => ({ ...line, so_id: so.id }));
    const { error: lineError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sales_order_line")
      .insert(lineInsertPayload);

    if (lineError) {
      return salesErrorResponse(req, ctx, "SO_LINE_CREATE_FAILED", 500, "Unable to create sales order lines.");
    }

    return okResponse(await hydrateSo(String(so.id), ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_CREATE_FAILED";
    const message = code === "ONLY_RM_PM_ALLOWED" ? "Only RM/PM/INT materials allowed in Sales Order" : code;
    const status = code === "MATERIAL_NOT_FOUND" ? 404
      : code === "ONLY_RM_PM_ALLOWED" ? 400
      : code === "COMPANY_SCOPE_VIOLATION" ? 403
      : code === "CUSTOMER_NOT_MAPPED_TO_COMPANY" ? 422
      : 500;
    return salesErrorResponse(req, ctx, code, status, message);
  }
}

export async function listSOsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = await getCompanyScope(ctx, url.searchParams.get("company_id") ?? undefined);
    const customerId = toTrimmedString(url.searchParams.get("customer_id"));
    const status = toUpperTrimmedString(url.searchParams.get("status"));
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));
    const search = toTrimmedString(url.searchParams.get("search")).replace(/[%_]/g, "");
    const limit = parsePositiveInt(url.searchParams.get("limit"), 50);
    const offset = parseNullableNumber(url.searchParams.get("offset")) ?? 0;

    let query = serviceRoleClient
      .schema("erp_procurement")
      .from("sales_order")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (companyId) query = query.eq("company_id", companyId);
    if (customerId) query = query.eq("customer_id", customerId);
    if (status && SO_STATUSES.has(status)) query = query.eq("status", status);
    if (dateFrom) query = query.gte("so_date", dateFrom);
    if (dateTo) query = query.lte("so_date", dateTo);
    // R-01/R-03: server-side search over the full dataset, not just the current page.
    if (search) query = query.or(`so_number.ilike.%${search}%,customer_po_number.ilike.%${search}%`);

    const { data, error, count } = await query;
    if (error) {
      return salesErrorResponse(req, ctx, "SO_LIST_FAILED", 500, "Unable to list sales orders.");
    }

    const rows = (data ?? []) as JsonRecord[];
    const soIds = rows.map((row) => toTrimmedString(row.id)).filter(Boolean);
    const headerCustomerIds = rows.map((row) => toTrimmedString(row.customer_id)).filter(Boolean);
    const companyIds = [...new Set(rows.map((row) => toTrimmedString(row.company_id)).filter(Boolean))];
    const parentCompanyIds = [...new Set(rows.map((row) => toTrimmedString(row.bill_to_parent_company_id)).filter(Boolean))];
    const depotCodeIds = [...new Set(rows.flatMap((row) => [
      toTrimmedString(row.bill_to_vdc_id),
      toTrimmedString(row.bill_to_depot_code_id),
    ]).filter(Boolean))];

    // Direct SOs acquire their consignee only when SO Map is completed. Read
    // both manual map addresses and FO-selected MM04 addresses so the register
    // always shows the latest resolved customer and Ship-To address.
    // §8E — one DD SO can carry hundreds of FO allocations, so this read can
    // exceed PostgREST's 1000-row cap; fetchInChunks also pages each chunk.
    let allocationData: JsonRecord[] = [];
    let allocationError: unknown = null;
    try {
      allocationData = await fetchInChunks<JsonRecord>(soIds, (chunk) =>
        serviceRoleClient.schema("erp_procurement").from("sales_order_map_allocation")
          .select("so_id, customer_address_id, fo_id").in("so_id", chunk).eq("status", "ACTIVE"));
    } catch (error) {
      allocationError = error;
    }
    // Mapping is display enrichment only. A temporarily unavailable map read
    // must never hide an otherwise valid SO register or block its detail page.
    if (allocationError) {
      console.error("[listSOsHandler] SO Map display enrichment unavailable", {
        request_id: ctx.request_id,
        error: allocationError,
      });
    }
    const allocationRows = allocationError ? [] as JsonRecord[] : (allocationData ?? []) as JsonRecord[];

    // SO financials are stored on lines, not the header. Aggregate them for
    // the register so its commercial columns never depend on invoice data.
    const { data: commercialLineData, error: commercialLineError } = soIds.length
      ? await serviceRoleClient.schema("erp_procurement").from("sales_order_line")
        .select("so_id, total_value, gst_amount, cgst_amount, sgst_amount, igst_amount, pack_qty, base_qty, quantity")
        .in("so_id", soIds)
      : { data: [], error: null };
    if (commercialLineError) {
      return salesErrorResponse(req, ctx, "SO_LIST_COMMERCIAL_LOOKUP_FAILED", 500, "Unable to load sales order values.");
    }
    const commercialBySoId = new Map<string, {
      netAmount: number;
      gstAmount: number;
      cgstAmount: number;
      sgstAmount: number;
      igstAmount: number;
      totalValue: number;
      totalQty: number;
      totalItemCount: number;
      totalPackQty: number;
    }>();
    for (const line of (commercialLineData ?? []) as JsonRecord[]) {
      const soId = toTrimmedString(line.so_id);
      if (!soId) continue;
      const current = commercialBySoId.get(soId) ?? {
        netAmount: 0, gstAmount: 0, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, totalValue: 0, totalQty: 0,
        totalItemCount: 0, totalPackQty: 0,
      };
      const totalValue = parseNullableNumber(line.total_value) ?? 0;
      const gstAmount = parseNullableNumber(line.gst_amount) ?? 0;
      current.netAmount += totalValue - gstAmount;
      current.gstAmount += gstAmount;
      current.cgstAmount += parseNullableNumber(line.cgst_amount) ?? 0;
      current.sgstAmount += parseNullableNumber(line.sgst_amount) ?? 0;
      current.igstAmount += parseNullableNumber(line.igst_amount) ?? 0;
      current.totalValue += totalValue;
      current.totalQty += parseNullableNumber(line.base_qty) ?? parseNullableNumber(line.quantity) ?? 0;
      current.totalItemCount += 1;
      current.totalPackQty += parseNullableNumber(line.pack_qty) ?? 0;
      commercialBySoId.set(soId, current);
    }

    const foIds = [...new Set(allocationRows.map((row) => toTrimmedString(row.fo_id)).filter(Boolean))];
    // §8E — the FO, address and customer id lists grow with the number of
    // mapped FOs (a single DD SO here had 671), which overflowed the GET URL
    // and failed the whole register with SO_LIST_DISPLAY_LOOKUP_FAILED.
    let foRows: JsonRecord[] = [];
    let foError: unknown = null;
    try {
      foRows = await fetchInChunks<JsonRecord>(foIds, (chunk) =>
        serviceRoleClient.schema("erp_production").from("plan_feed").select("id, customer_address_id").in("id", chunk));
    } catch (error) {
      foError = error;
    }
    if (foError) return salesErrorResponse(req, ctx, "SO_LIST_FO_LOOKUP_FAILED", 500, "Unable to load SO mapping details.");
    const foAddressById = new Map(((foRows ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), toTrimmedString(row.customer_address_id)]));

    const mappedAddressIds = allocationRows.map((row) =>
      toTrimmedString(row.customer_address_id) || foAddressById.get(toTrimmedString(row.fo_id)) || "",
    ).filter(Boolean);
    const addressIds = [...new Set(mappedAddressIds)];

    const [addressResp, companyResp, parentResp, depotResp] = await Promise.all([
      fetchInChunks<JsonRecord>(addressIds, (chunk) => serviceRoleClient.schema("erp_master").from("customer_address")
        .select("id, customer_id, site_name, address_line, town, state, pin_code").in("id", chunk))
        .then((data) => ({ data, error: null }), (error) => ({ data: [] as JsonRecord[], error })),
      companyIds.length
        ? serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name").in("id", companyIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
      parentCompanyIds.length
        ? serviceRoleClient.schema("erp_master").from("fg_parent_company").select("id, company_name").in("id", parentCompanyIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
      depotCodeIds.length
        ? serviceRoleClient.schema("erp_master").from("fg_depot_code").select("id, code, description, dispatch_type").in("id", depotCodeIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
    ]);
    if (addressResp.error || companyResp.error || parentResp.error || depotResp.error) {
      return salesErrorResponse(req, ctx, "SO_LIST_DISPLAY_LOOKUP_FAILED", 500, "Unable to load SO register details.");
    }

    const addressRows = (addressResp.data ?? []) as JsonRecord[];
    const customerIds = [...new Set([...headerCustomerIds, ...addressRows.map((row) => toTrimmedString(row.customer_id)).filter(Boolean)])];
    let customerRows: JsonRecord[] = [];
    let customerError: unknown = null;
    try {
      customerRows = await fetchInChunks<JsonRecord>(customerIds, (chunk) =>
        serviceRoleClient.schema("erp_master").from("customer_master").select("id, customer_code, customer_name").in("id", chunk));
    } catch (error) {
      customerError = error;
    }
    if (customerError) return salesErrorResponse(req, ctx, "SO_LIST_CUSTOMER_LOOKUP_FAILED", 500, "Unable to load SO customer details.");

    const customerMap = new Map(((customerRows ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
    const companyMap = new Map(((companyResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
    const parentMap = new Map(((parentResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
    const depotMap = new Map(((depotResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
    const addressMap = new Map(addressRows.map((row) => [toTrimmedString(row.id), row]));
    const mappedAddressesBySoId = new Map<string, JsonRecord[]>();
    for (const allocation of allocationRows) {
      const addressId = toTrimmedString(allocation.customer_address_id) || foAddressById.get(toTrimmedString(allocation.fo_id)) || "";
      const address = addressMap.get(addressId);
      const soId = toTrimmedString(allocation.so_id);
      if (address && soId) mappedAddressesBySoId.set(soId, [...(mappedAddressesBySoId.get(soId) ?? []), address]);
    }

    const formatAddress = (address: JsonRecord): string => [
      toTrimmedString(address.site_name), toTrimmedString(address.address_line), toTrimmedString(address.town),
      toTrimmedString(address.state), toTrimmedString(address.pin_code),
    ].filter(Boolean).join(", ");
    const formatCustomer = (customer: JsonRecord | undefined): string => customer
      ? `${toTrimmedString(customer.customer_code)}${customer.customer_code ? " - " : ""}${toTrimmedString(customer.customer_name)}`.trim()
      : "";

    const items = rows.map((row) => {
      const customer = customerMap.get(toTrimmedString(row.customer_id));
      const company = companyMap.get(toTrimmedString(row.company_id));
      const mappedAddresses = mappedAddressesBySoId.get(toTrimmedString(row.id)) ?? [];
      const mappedConsignees = [...new Set(mappedAddresses.map((address) => {
        const mappedCustomer = customerMap.get(toTrimmedString(address.customer_id));
        return [formatCustomer(mappedCustomer), formatAddress(address)].filter(Boolean).join(" | ");
      }).filter(Boolean))];
      const headerShipTo = [toTrimmedString(row.ship_to_name), toTrimmedString(row.ship_to_address)].filter(Boolean).join(" | ");
      const parent = parentMap.get(toTrimmedString(row.bill_to_parent_company_id));
      const depot = depotMap.get(toTrimmedString(row.bill_to_vdc_id)) ?? depotMap.get(toTrimmedString(row.bill_to_depot_code_id));
      const commercial = commercialBySoId.get(toTrimmedString(row.id)) ?? {
        netAmount: 0, gstAmount: 0, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, totalValue: 0, totalQty: 0,
        totalItemCount: 0, totalPackQty: 0,
      };
      return {
        ...row,
        net_amount: Number(commercial.netAmount.toFixed(4)),
        gst_amount: Number(commercial.gstAmount.toFixed(4)),
        cgst_amount: Number(commercial.cgstAmount.toFixed(4)),
        sgst_amount: Number(commercial.sgstAmount.toFixed(4)),
        igst_amount: Number(commercial.igstAmount.toFixed(4)),
        total_value: Number(commercial.totalValue.toFixed(4)),
        total_value_before_gst: Number(commercial.netAmount.toFixed(4)),
        total_gst_amount: Number(commercial.gstAmount.toFixed(4)),
        so_total_order_value: Number(commercial.totalValue.toFixed(4)),
        total_qty: Number(commercial.totalQty.toFixed(4)),
        total_item_count: commercial.totalItemCount,
        total_pack_qty: Number(commercial.totalPackQty.toFixed(4)),
        external_so_date: toTrimmedString(row.customer_po_date) || null,
        dd_flag: row.is_dd_dispatch === true ? "Yes" : "No",
        customer_display: formatCustomer(customer) || (mappedConsignees.length === 1 ? mappedConsignees[0].split(" | ")[0] : null),
        ship_to_display: headerShipTo || mappedConsignees.join("; ") || null,
        // The SO01 register is an order summary: show parties, never their
        // full postal addresses. A DD Direct SO gets Ship-To only after the
        // SO Map selects its customer/site, while a conventional MTO direct
        // SO already carries ship_to_name on the header.
        bill_to_display: toTrimmedString(parent?.company_name) || toTrimmedString(row.bill_to_name) || formatCustomer(customer) || null,
        ship_to_name_display: toTrimmedString(row.ship_to_name) || [...new Set(mappedAddresses.map((address) => {
          const mappedCustomer = customerMap.get(toTrimmedString(address.customer_id));
          return formatCustomer(mappedCustomer);
        }).filter(Boolean))].join("; ") || null,
        company_display: company ? String(company.company_name ?? company.company_code ?? "") : null,
        parent_company_display: toTrimmedString(parent?.company_name) || toTrimmedString(row.bill_to_name) || null,
        depot_code_display: depot ? [toTrimmedString(depot.code), toTrimmedString(depot.description)].filter(Boolean).join(" - ") : null,
      };
    });

    return okResponse({ items, total: count ?? items.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_LIST_FAILED";
    return salesErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

export async function getSOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const soId = getIdFromPath(req);
    if (!soId) {
      return salesErrorResponse(req, ctx, "SO_ID_REQUIRED", 400, "Sales order id is required.");
    }
    return okResponse(await hydrateSo(soId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_FETCH_FAILED";
    const status = code === "SO_NOT_FOUND" ? 404 : code === "SO_SCOPE_VIOLATION" ? 403 : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}

export async function updateSOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const soId = getIdFromPath(req);
    const body = await parseBody(req);
    const so = await fetchSo(soId);
    assertSoVisibleToContext(ctx, so);

    if (!["CREATED", "ISSUED"].includes(toUpperTrimmedString(so.status))) {
      return salesErrorResponse(req, ctx, "SO_UPDATE_BLOCKED", 400, "Cancelled/closed sales orders cannot be updated.");
    }

    // §113.5 — header fields are a single all-or-nothing lock: the moment
    // ANY line has a DO against it, Customer/PO Number/Payment Term/Delivery
    // Address freeze together (unlike line fields, which lock individually).
    const lockedLineIds = await fetchLockedSoLineIds(soId);
    if (lockedLineIds.size > 0) {
      return salesErrorResponse(req, ctx, "SO_HEADER_LOCKED", 409, "Header is locked — a Delivery Order already exists against this SO. Reverse the DO to edit header fields.");
    }

    const patch: JsonRecord = {};
    const customerId = toTrimmedString(body.customer_id);
    const customerPoNumber = toTrimmedString(body.customer_po_number);
    const customerPoDate = toTrimmedString(body.customer_po_date);
    const deliveryAddress = body.delivery_address === null ? null : toTrimmedString(body.delivery_address);
    const paymentTermId = body.payment_term_id === null ? null : toTrimmedString(body.payment_term_id);
    const remarks = body.remarks === null ? null : toTrimmedString(body.remarks);

    const customerChanged = Boolean(customerId) && customerId !== toTrimmedString(so.customer_id);
    if (customerChanged) {
      await assertCustomerMappedToCompany(customerId, toTrimmedString(so.company_id));
      patch.customer_id = customerId;
    }
    if (customerPoNumber) patch.customer_po_number = customerPoNumber;
    if (customerPoDate) {
      if (!isManualDocumentDateWithinWindow(customerPoDate)) {
        return salesErrorResponse(req, ctx, "SO_MANUAL_DATE_OUTSIDE_ALLOWED_WINDOW", 400, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE);
      }
      patch.customer_po_date = customerPoDate;
    }
    if (body.payment_term_id !== undefined) patch.payment_term_id = paymentTermId || null;
    if (body.remarks !== undefined) patch.remarks = remarks || null;

    // §113.16 -- recompute Ship-To only when the caller actually touches it
    // (or the customer itself changed, which invalidates any prior
    // same-as-customer resolution) -- otherwise a plain header PATCH that
    // only sends delivery_address keeps the old raw-override behavior
    // (no dedicated Ship-To edit UI exists yet, this stays backward-compatible).
    const shipToKeysPresent = [
      "ship_to_same_as_customer", "ship_to_type", "ship_to_gst_number",
      "ship_to_name", "ship_to_address", "ship_to_state",
    ].some((key) => body[key] !== undefined);
    if (customerChanged || shipToKeysPresent) {
      const effectiveCustomerId = customerId || toTrimmedString(so.customer_id);
      const { data: customer, error: customerError } = await serviceRoleClient
        .schema("erp_master")
        .from("customer_master")
        .select("customer_name, delivery_address, billing_address, billing_state")
        .eq("id", effectiveCustomerId)
        .maybeSingle();
      if (customerError || !customer) {
        return salesErrorResponse(req, ctx, "SO_CUSTOMER_LOOKUP_FAILED", 500, "Unable to load customer for Ship-To resolution.");
      }
      const shipTo = resolveShipTo(body, customer as JsonRecord);
      const shipToValidationError = validateResolvedShipTo(shipTo);
      if (shipToValidationError) {
        return salesErrorResponse(req, ctx, shipToValidationError, 400, "Ship-To details are incomplete (State is mandatory -- fix it on Customer Master, or uncheck 'Same as Customer' and enter it manually).");
      }
      patch.delivery_address = shipTo.delivery_address;
      patch.ship_to_same_as_customer = shipTo.ship_to_same_as_customer;
      patch.ship_to_type = shipTo.ship_to_type;
      patch.ship_to_gst_number = shipTo.ship_to_gst_number;
      patch.ship_to_name = shipTo.ship_to_name;
      patch.ship_to_address = shipTo.ship_to_address;
      patch.ship_to_state = shipTo.ship_to_state;
    } else if (body.delivery_address !== undefined) {
      patch.delivery_address = deliveryAddress || null;
    }
    patch.last_updated_at = new Date().toISOString();
    patch.last_updated_by = ctx.auth_user_id;

    const { error } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sales_order")
      .update(patch)
      .eq("id", soId);

    if (error) {
      const duplicateSo = duplicateExternalSoFromDbError(error);
      if (duplicateSo) return duplicateExternalSoResponse(req, ctx, duplicateSo);
      return salesErrorResponse(req, ctx, "SO_UPDATE_FAILED", 500, "Unable to update sales order.");
    }

    return okResponse(await hydrateSo(soId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_UPDATE_FAILED";
    const status = code === "SO_NOT_FOUND" ? 404
      : code === "SO_SCOPE_VIOLATION" ? 403
      : code === "CUSTOMER_NOT_MAPPED_TO_COMPANY" ? 422
      : code === "SO_HEADER_LOCKED" ? 409
      : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}

// §113.5/§113.8 — Stage-1 line editing. Each request line is either an
// existing line (upsert/delete, blocked if locked by a DO) or a brand-new
// line (always allowed — a new line can never be locked). No line ever
// existed for SO before this redesign; header-only PATCH could not touch
// material/qty/rate at all.
export async function updateSOLinesHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const soId = getIdFromPath(req);
    const body = await parseBody(req);
    const so = await fetchSo(soId);
    assertSoVisibleToContext(ctx, so);

    if (!["CREATED", "ISSUED"].includes(toUpperTrimmedString(so.status))) {
      return salesErrorResponse(req, ctx, "SO_UPDATE_BLOCKED", 400, "Cancelled/closed sales orders cannot be updated.");
    }

    const requestLines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];
    if (requestLines.length === 0) {
      return salesErrorResponse(req, ctx, "SO_LINES_REQUIRED", 400, "At least one line operation is required.");
    }

    const existingLines = await fetchSoLines(soId);
    const existingLineMap = new Map(existingLines.map((line) => [String(line.id), line]));
    const lockedLineIds = await fetchLockedSoLineIds(soId);
    let nextLineNumber = existingLines.reduce((max, line) => Math.max(max, parsePositiveNumber(line.line_number) ?? 0), 0) + 1;

    // DEPENDENT: line_number allocation for new lines must be sequential within this request.
    for (const reqLine of requestLines) {
      const lineId = toTrimmedString(reqLine.id);
      const action = toTrimmedString(reqLine._action).toUpperCase() || "UPSERT";

      if (lineId) {
        if (!existingLineMap.has(lineId)) {
          return salesErrorResponse(req, ctx, "SO_LINE_NOT_FOUND", 404, `Line ${lineId} not found on this SO.`);
        }
        if (lockedLineIds.has(lineId)) {
          return salesErrorResponse(req, ctx, "SO_LINE_LOCKED", 409, `Line is locked by an existing Delivery Order — reverse the DO to edit or remove it.`);
        }
      } else if (action === "DELETE") {
        return salesErrorResponse(req, ctx, "SO_LINE_ID_REQUIRED", 400, "id is required to delete a line.");
      }

      if (action === "DELETE") {
        const { error: deleteError } = await serviceRoleClient
          .schema("erp_procurement")
          .from("sales_order_line")
          .delete()
          .eq("id", lineId)
          .eq("so_id", soId);
        if (deleteError) {
          return salesErrorResponse(req, ctx, "SO_LINE_DELETE_FAILED", 500, "Unable to delete sales order line.");
        }
        continue;
      }

      const materialId = toTrimmedString(reqLine.material_id);
      const quantity = parsePositiveNumber(reqLine.quantity);
      const rate = parsePositiveNumber(reqLine.rate);
      const discountPct = parseNullableNumber(reqLine.discount_pct) ?? 0;
      const gstRate = parseNullableNumber(reqLine.gst_rate);
      const freightTerm = toTrimmedString(reqLine.freight_term) || null;
      const remarks = toTrimmedString(reqLine.remarks) || null;
      const hasRebate = Boolean(reqLine.has_rebate);
      const rebateRate = hasRebate ? parseNullableNumber(reqLine.rebate_rate) : null;
      const rebateBasis = hasRebate ? toTrimmedString(reqLine.rebate_rate_uom_basis).toUpperCase() || null : null;
      const rebateRemarks = hasRebate ? toTrimmedString(reqLine.rebate_remarks) || null : null;
      const packagingBasis = toTrimmedString(reqLine.packaging_cost_basis).toUpperCase() || null;
      const packagingRate = parseNullableNumber(reqLine.packaging_cost_rate);
      const packagingGstTreatment = toTrimmedString(reqLine.packaging_gst_treatment).toUpperCase() || null;
      const packagingCustomGstRate = parseNullableNumber(reqLine.packaging_gst_rate);

      if (!materialId || !quantity || !rate) {
        return salesErrorResponse(req, ctx, "SO_LINE_INVALID", 400, "material_id, quantity, and rate are required.");
      }
      if (discountPct < 0 || discountPct > 100) {
        return salesErrorResponse(req, ctx, "SO_DISCOUNT_INVALID", 400, "discount_pct must be between 0 and 100.");
      }
      if (hasRebate && rebateBasis && !REBATE_BASIS_VALUES.has(rebateBasis)) {
        return salesErrorResponse(req, ctx, "SO_REBATE_BASIS_INVALID", 400, "Invalid rebate basis.");
      }
      if (packagingBasis && !PACKAGING_BASIS_VALUES.has(packagingBasis)) {
        return salesErrorResponse(req, ctx, "SO_PACKAGING_BASIS_INVALID", 400, "Invalid packaging cost basis.");
      }
      if (packagingGstTreatment && !PACKAGING_GST_TREATMENTS.has(packagingGstTreatment)) {
        return salesErrorResponse(req, ctx, "SO_PACKAGING_GST_TREATMENT_INVALID", 400, "Invalid packaging GST treatment.");
      }
      if (packagingGstTreatment === "CUSTOM" && packagingCustomGstRate === null) {
        return salesErrorResponse(req, ctx, "SO_PACKAGING_GST_RATE_REQUIRED", 400, "Custom packaging GST rate is required.");
      }

      const material = await assertSalesMaterial(materialId);
      const computed = computeLineValues({
        rate,
        discountPct,
        quantity,
        materialGstRate: gstRate,
        packaging: { basis: packagingBasis, rate: packagingRate, gstTreatment: packagingGstTreatment, customGstRate: packagingCustomGstRate },
      });

      const linePayload = {
        material_id: materialId,
        quantity,
        uom_code: toTrimmedString(reqLine.uom_code) || toTrimmedString(material.base_uom_code),
        rate,
        discount_pct: discountPct,
        net_rate: computed.netRate,
        gst_rate: gstRate,
        gst_amount: computed.gstAmount,
        total_value: computed.totalValue,
        balance_qty: quantity,
        freight_term: freightTerm,
        remarks,
        has_rebate: hasRebate,
        rebate_rate: rebateRate,
        rebate_rate_uom_basis: rebateBasis,
        rebate_remarks: rebateRemarks,
        packaging_cost_basis: packagingBasis,
        packaging_cost_rate: packagingRate,
        packaging_cost_amount: computed.packagingCostAmount || null,
        packaging_gst_treatment: packagingGstTreatment,
        packaging_gst_rate: packagingGstTreatment === "CUSTOM" ? packagingCustomGstRate : null,
        last_updated_at: new Date().toISOString(),
      };

      if (lineId) {
        const { error: updateError } = await serviceRoleClient
          .schema("erp_procurement")
          .from("sales_order_line")
          .update(linePayload)
          .eq("id", lineId)
          .eq("so_id", soId);
        if (updateError) {
          return salesErrorResponse(req, ctx, "SO_LINE_UPDATE_FAILED", 500, "Unable to update sales order line.");
        }
      } else {
        const { error: insertError } = await serviceRoleClient
          .schema("erp_procurement")
          .from("sales_order_line")
          .insert({ ...linePayload, so_id: soId, line_number: nextLineNumber, line_status: "OPEN", issued_qty: 0 });
        if (insertError) {
          return salesErrorResponse(req, ctx, "SO_LINE_CREATE_FAILED", 500, "Unable to create sales order line.");
        }
        nextLineNumber += 1;
      }
    }

    return okResponse(await hydrateSo(soId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_LINES_UPDATE_FAILED";
    const message = code === "ONLY_RM_PM_ALLOWED" ? "Only RM/PM/INT materials allowed in Sales Order" : code;
    const status = ["SO_NOT_FOUND", "MATERIAL_NOT_FOUND", "SO_LINE_NOT_FOUND"].includes(code) ? 404
      : code === "SO_SCOPE_VIOLATION" ? 403
      : code === "SO_LINE_LOCKED" ? 409
      : ["ONLY_RM_PM_ALLOWED"].includes(code) ? 400
      : 500;
    return salesErrorResponse(req, ctx, code, status, message);
  }
}

export async function cancelSOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const soId = getIdFromPath(req);
    const body = await parseBody(req);
    const so = await fetchSo(soId);
    assertSoVisibleToContext(ctx, so);

    if (!["CREATED", "ISSUED"].includes(toUpperTrimmedString(so.status))) {
      return salesErrorResponse(req, ctx, "SO_CANCEL_BLOCKED", 400, "Only CREATED or ISSUED sales orders can be cancelled.");
    }

    const cancellationReason = toTrimmedString(body.reason) || toTrimmedString(body.cancellation_reason);
    if (!cancellationReason) {
      return salesErrorResponse(req, ctx, "SO_CANCEL_REASON_REQUIRED", 400, "Cancellation reason is required.");
    }

    const lines = await fetchSoLines(soId);
    const hasIssuedQty = lines.some((line) => (parseNullableNumber(line.issued_qty) ?? 0) > 0);
    if (hasIssuedQty) {
      return salesErrorResponse(req, ctx, "SO_CANCEL_ISSUED_BLOCKED", 400, "Cannot cancel SO after stock has been issued.");
    }

    const { error } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sales_order")
      .update({
        status: "CANCELLED",
        cancellation_reason: cancellationReason,
        cancelled_at: new Date().toISOString(),
        cancelled_by: ctx.auth_user_id,
        last_updated_at: new Date().toISOString(),
        last_updated_by: ctx.auth_user_id,
      })
      .eq("id", soId);

    if (error) {
      return salesErrorResponse(req, ctx, "SO_CANCEL_FAILED", 500, "Unable to cancel sales order.");
    }

    return okResponse(await hydrateSo(soId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_CANCEL_FAILED";
    const status = code === "SO_NOT_FOUND" ? 404 : code === "SO_SCOPE_VIOLATION" ? 403 : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}

export async function issueSOStockHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const soId = getIdFromPath(req);
    const body = await parseBody(req);
    const so = await fetchSo(soId);
    assertSoVisibleToContext(ctx, so);

    if (!["CREATED", "ISSUED"].includes(toUpperTrimmedString(so.status))) {
      return salesErrorResponse(req, ctx, "SO_ISSUE_BLOCKED", 400, "Only CREATED or ISSUED sales orders can issue stock.");
    }

    const requestedLines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];
    if (requestedLines.length === 0) {
      return salesErrorResponse(req, ctx, "SO_ISSUE_LINES_REQUIRED", 400, "At least one issue line is required.");
    }

    const soLines = await fetchSoLines(soId);
    const soLineMap = new Map(soLines.map((line) => [String(line.id), line]));
    const dispatchResults: Array<{ soLine: SoLineRow; issueQty: number; stockDocumentId: string; netRate: number }> = [];
    let totalDispatchQty = 0;

    // §106: one Material Document (MBLNR+MJAHR) for this whole SO issue event; the SO
    // business number becomes the reference. Shared by every issued line.
    const soMatDoc = await generateMaterialDocNumber(String(so.company_id));

    // DEPENDENT: each issue line posts stock and updates remaining SO balances, so later lines must see the committed prior reductions.
    for (const requestLine of requestedLines) {
      const soLineId = toTrimmedString(requestLine.so_line_id);
      const issueQty = parsePositiveNumber(requestLine.qty ?? requestLine.quantity);
      const issueStorageLocationId = toTrimmedString(requestLine.issue_storage_location_id);
      const soLine = soLineMap.get(soLineId);

      if (!soLine || !issueQty) {
        return salesErrorResponse(req, ctx, "SO_ISSUE_LINE_INVALID", 400, "Each issue line requires valid so_line_id and qty.");
      }

      if (toUpperTrimmedString(soLine.line_status) === "KNOCKED_OFF") {
        return salesErrorResponse(req, ctx, "SO_LINE_KNOCKED_OFF", 400, `SO line ${soLine.line_number} is already knocked off.`);
      }

      await assertSalesMaterial(String(soLine.material_id));
      const remainingQty = parseNullableNumber(soLine.balance_qty) ?? 0;
      if (issueQty > remainingQty) {
        return salesErrorResponse(req, ctx, "SO_ISSUE_QTY_EXCEEDS_BALANCE", 400, `Issue qty exceeds balance for SO line ${soLine.line_number}.`);
      }

      const storageLocationId = issueStorageLocationId || toTrimmedString(soLine.issue_storage_location_id);
      if (!storageLocationId) {
        return salesErrorResponse(req, ctx, "SO_ISSUE_LOCATION_REQUIRED", 400, `issue_storage_location_id is required for SO line ${soLine.line_number}.`);
      }

      const snapshot = await getSnapshotForIssue(String(so.company_id), storageLocationId, String(soLine.material_id));
      const availableQty = parseNullableNumber(snapshot.quantity) ?? 0;
      if (availableQty < issueQty) {
        return salesErrorResponse(req, ctx, "INSUFFICIENT_STOCK", 400, `Insufficient stock for SO line ${soLine.line_number}.`);
      }

      const postingBlocked = await hasPhysicalInventoryBlock(
        String(so.company_id),
        String(soLine.material_id),
        storageLocationId,
        "UNRESTRICTED",
      );
      if (postingBlocked) {
        return salesErrorResponse(
          req,
          ctx,
          "MATERIAL_POSTING_BLOCKED",
          409,
          "Material has an active physical inventory count in progress.",
        );
      }

      const posting = await serviceRoleClient
        .schema("erp_inventory")
        .rpc("post_stock_movement", {
          p_document_number: String(so.so_number),
          p_document_date: String(so.so_date),
          p_posting_date: todayIsoDate(),
          p_movement_type_code: "SALES_ISSUE",
          p_company_id: so.company_id,
          p_storage_location_id: storageLocationId,
          p_material_id: soLine.material_id,
          p_quantity: issueQty,
          p_base_uom_code: soLine.uom_code,
          p_unit_value: parseNullableNumber(snapshot.valuation_rate) ?? 0,
          p_stock_type_code: "UNRESTRICTED",
          p_direction: "OUT",
          p_posted_by: ctx.auth_user_id,
          p_reversal_of_id: null,
          p_material_doc_number: soMatDoc.docNumber,
          p_material_doc_year: soMatDoc.docYear,
          p_reference_document_number: String(so.so_number),
          p_reference_document_type: "SO",
          p_reference_document_id: so.id ?? null,
        });

      if (posting.error || !Array.isArray(posting.data) || posting.data.length === 0) {
        return salesErrorResponse(req, ctx, "SO_ISSUE_POST_FAILED", 500, "Unable to post sales issue stock movement.");
      }

      const stockDocumentId = String(posting.data[0].stock_document_id);
      const stockLedgerId = String(posting.data[0].stock_ledger_id);
      const currentIssuedQty = parseNullableNumber(soLine.issued_qty) ?? 0;
      const newIssuedQty = Number((currentIssuedQty + issueQty).toFixed(6));
      const newBalanceQty = Number(((parsePositiveNumber(soLine.quantity) ?? 0) - newIssuedQty).toFixed(6));
      const lineStatus = newBalanceQty <= 0 ? "FULLY_ISSUED" : newIssuedQty > 0 ? "PARTIALLY_ISSUED" : "OPEN";

      const { error: lineUpdateError } = await serviceRoleClient
        .schema("erp_procurement")
        .from("sales_order_line")
        .update({
          issue_storage_location_id: storageLocationId,
          issued_qty: newIssuedQty,
          balance_qty: newBalanceQty,
          line_status: lineStatus,
          stock_document_id: stockDocumentId,
          stock_ledger_id: stockLedgerId,
          last_updated_at: new Date().toISOString(),
        })
        .eq("id", soLineId);

      if (lineUpdateError) {
        return salesErrorResponse(req, ctx, "SO_LINE_ISSUE_UPDATE_FAILED", 500, "Unable to update SO line issue state.");
      }

      dispatchResults.push({
        soLine: { ...soLine, issue_storage_location_id: storageLocationId },
        issueQty,
        stockDocumentId,
        netRate: parseNullableNumber(soLine.net_rate) ?? 0,
      });
      totalDispatchQty += issueQty;
    }

    const dcNumber = await generateProcurementDocNumber("DC");
    const { data: dc, error: dcError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("delivery_challan")
      .insert({
        dc_number: dcNumber,
        dc_date: todayIsoDate(),
        dc_type: "SALES",
        selling_company_id: so.company_id,
        receiving_company_id: null,
        customer_id: so.customer_id,
        sto_id: null,
        sales_order_id: soId,
        delivery_address: toTrimmedString(body.delivery_address) || toTrimmedString(so.delivery_address) || null,
        transporter_id: toTrimmedString(body.transporter_id) || null,
        transporter_name_freetext: toTrimmedString(body.transporter_name_freetext) || null,
        vehicle_number: toTrimmedString(body.vehicle_number) || null,
        lr_number: toTrimmedString(body.lr_number) || null,
        driver_name: toTrimmedString(body.driver_name) || null,
        status: "AUTO_GENERATED",
        total_value: Number(dispatchResults.reduce((sum, item) => sum + (item.netRate * item.issueQty), 0).toFixed(4)),
        remarks: toTrimmedString(body.remarks) || null,
      })
      .select("*")
      .single();

    if (dcError || !dc) {
      return salesErrorResponse(req, ctx, "SO_DC_CREATE_FAILED", 500, "Unable to create delivery challan.");
    }

    const dcLinePayload = dispatchResults.map((item, index) => ({
      dc_id: dc.id,
      line_number: index + 1,
      material_id: item.soLine.material_id,
      sto_line_id: null,
      so_line_id: item.soLine.id,
      quantity: item.issueQty,
      uom_code: item.soLine.uom_code,
      unit_value: item.netRate,
      line_total: Number((item.netRate * item.issueQty).toFixed(4)),
      stock_document_id: item.stockDocumentId,
    }));

    const { error: dcLineError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("delivery_challan_line")
      .insert(dcLinePayload);

    if (dcLineError) {
      return salesErrorResponse(req, ctx, "SO_DC_LINE_CREATE_FAILED", 500, "Unable to create delivery challan lines.");
    }

    const gxoNumber = await generateProcurementDocNumber("GXO");
    const { error: gateExitError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("gate_exit_outbound")
      .insert({
        exit_number: gxoNumber,
        exit_date: todayIsoDate(),
        exit_time: toTrimmedString(body.exit_time) || null,
        exit_type: "SALES",
        company_id: so.company_id,
        sto_id: null,
        sales_order_id: soId,
        dc_id: dc.id,
        rtv_id: null,
        vehicle_number: toTrimmedString(body.vehicle_number) || "SALES-VEHICLE",
        driver_name: toTrimmedString(body.driver_name) || null,
        gate_staff_id: ctx.auth_user_id,
        transporter_id: toTrimmedString(body.transporter_id) || null,
        transporter_freetext: toTrimmedString(body.transporter_name_freetext) || null,
        lr_number: toTrimmedString(body.lr_number) || null,
        rst_number: toTrimmedString(body.rst_number) || null,
        gross_weight: parseNullableNumber(body.gross_weight),
        tare_weight: parseNullableNumber(body.tare_weight),
        net_weight: parseNullableNumber(body.gross_weight) !== null && parseNullableNumber(body.tare_weight) !== null
          ? Number(((parseNullableNumber(body.gross_weight) ?? 0) - (parseNullableNumber(body.tare_weight) ?? 0)).toFixed(6))
          : null,
        dispatch_qty: totalDispatchQty,
        remarks: toTrimmedString(body.remarks) || null,
      });

    if (gateExitError) {
      return salesErrorResponse(req, ctx, "SO_GXO_CREATE_FAILED", 500, "Unable to create outbound gate exit.");
    }

    const { error: soUpdateError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sales_order")
      .update({
        status: "ISSUED",
        last_updated_at: new Date().toISOString(),
        last_updated_by: ctx.auth_user_id,
      })
      .eq("id", soId);

    if (soUpdateError) {
      return salesErrorResponse(req, ctx, "SO_HEADER_ISSUE_UPDATE_FAILED", 500, "Unable to update sales order status.");
    }

    return okResponse(await hydrateSo(soId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_ISSUE_FAILED";
    const message = code === "ONLY_RM_PM_ALLOWED" ? "Only RM/PM materials allowed in Sales Order" : code;
    const status = ["SO_NOT_FOUND", "MATERIAL_NOT_FOUND"].includes(code)
      ? 404
      : code === "SO_SCOPE_VIOLATION"
      ? 403
      : ["ONLY_RM_PM_ALLOWED", "INSUFFICIENT_STOCK"].includes(code)
      ? 400
      : 500;
    return salesErrorResponse(req, ctx, code, status, message);
  }
}

export async function knockOffSOLineHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const soId = getIdFromPath(req);
    const lineId = getLineIdFromPath(req);
    const body = await parseBody(req);
    const so = await fetchSo(soId);
    assertSoVisibleToContext(ctx, so);

    const reason = toTrimmedString(body.reason) || toTrimmedString(body.knock_off_reason);
    if (!reason) {
      return salesErrorResponse(req, ctx, "SO_KNOCK_OFF_REASON_REQUIRED", 400, "Knock-off reason is required.");
    }

    const lines = await fetchSoLines(soId);
    const targetLine = lines.find((line) => String(line.id) === lineId);
    if (!targetLine) {
      return salesErrorResponse(req, ctx, "SO_LINE_NOT_FOUND", 404, "Sales order line not found.");
    }

    const { error: lineUpdateError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sales_order_line")
      .update({
        balance_qty: 0,
        line_status: "KNOCKED_OFF",
        knock_off_reason: reason,
        knocked_off_by: ctx.auth_user_id,
        knocked_off_at: new Date().toISOString(),
        last_updated_at: new Date().toISOString(),
      })
      .eq("id", lineId)
      .eq("so_id", soId);

    if (lineUpdateError) {
      return salesErrorResponse(req, ctx, "SO_LINE_KNOCK_OFF_FAILED", 500, "Unable to knock off sales order line.");
    }

    const refreshedLines = await fetchSoLines(soId);
    const allClosed = refreshedLines.every((line) => ["KNOCKED_OFF", "FULLY_ISSUED"].includes(toUpperTrimmedString(line.line_status)));
    if (allClosed) {
      await serviceRoleClient
        .schema("erp_procurement")
        .from("sales_order")
        .update({
          status: "CLOSED",
          last_updated_at: new Date().toISOString(),
          last_updated_by: ctx.auth_user_id,
        })
        .eq("id", soId);
    }

    return okResponse(await hydrateSo(soId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_LINE_KNOCK_OFF_FAILED";
    const status = code === "SO_NOT_FOUND" || code === "SO_LINE_NOT_FOUND" ? 404 : code === "SO_SCOPE_VIOLATION" ? 403 : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}

export async function createSalesInvoiceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    const dcId = toTrimmedString(body.dc_id);
    if (!dcId) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_DC_REQUIRED", 400, "dc_id is required.");
    }

    const dc = await fetchDeliveryChallan(dcId);
    if (toUpperTrimmedString(dc.dc_type) !== "SALES") {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_DC_TYPE_INVALID", 400, "Only SALES delivery challans can create sales invoices.");
    }

    const companyId = await getCompanyScope(ctx, String(dc.selling_company_id));
    if (companyId && companyId !== toTrimmedString(dc.selling_company_id)) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_SCOPE_VIOLATION", 403, "Delivery challan is outside current company scope.");
    }

    const customerId = toTrimmedString(dc.customer_id);
    if (!customerId) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_CUSTOMER_REQUIRED", 400, "Delivery challan customer is required.");
    }

    const dcLines = await fetchDeliveryChallanLines(dcId);
    if (dcLines.length === 0) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_DC_EMPTY", 400, "Delivery challan has no lines.");
    }

    const taxContext = await getCompanyAndCustomerTaxContext(companyId, customerId);
    const gstType = deriveSalesInvoiceGstType(taxContext.companyStateName, taxContext.customerBillingState);
    if (!GST_TYPES.has(gstType)) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_GST_TYPE_INVALID", 400, "Invalid sales invoice GST type.");
    }

    const invoiceNumber = await generateProcurementDocNumber("SALES_INVOICE");
    const { data: invoice, error: invoiceError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sales_invoice")
      .insert({
        invoice_number: invoiceNumber,
        invoice_date: toTrimmedString(body.invoice_date) || todayIsoDate(),
        company_id: companyId,
        customer_id: customerId,
        dc_id: dcId,
        so_id: dc.sales_order_id ?? null,
        payment_term_id: toTrimmedString(body.payment_term_id) || null,
        gst_type: gstType,
        status: "DRAFT",
        remarks: toTrimmedString(body.remarks) || null,
        created_by: ctx.auth_user_id,
      })
      .select("*")
      .single();

    if (invoiceError || !invoice) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_CREATE_FAILED", 500, "Unable to create sales invoice.");
    }

    const soLineIds = Array.from(new Set(dcLines.map((dcLine) => toTrimmedString(dcLine.so_line_id)).filter(Boolean)));
    const { data: soLineRows, error: soLineError } = soLineIds.length > 0
      ? await serviceRoleClient
        .schema("erp_procurement")
        .from("sales_order_line")
        .select("*")
        .in("id", soLineIds)
      : { data: [], error: null };
    if (soLineError) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_CREATE_FAILED", 500, "Unable to load source sales order lines.");
    }
    const soLineMap = new Map(
      ((soLineRows ?? []) as JsonRecord[]).map((row) => [String(row.id), row]),
    );

    const linePayload: JsonRecord[] = [];
    for (const dcLine of dcLines) {
      const soLine = dcLine.so_line_id ? soLineMap.get(String(dcLine.so_line_id)) ?? null : null;
      const rate = parseNullableNumber(soLine?.net_rate) ?? parseNullableNumber(dcLine.unit_value) ?? 0;
      const quantity = parsePositiveNumber(dcLine.quantity) ?? 0;
      const taxableValue = Number((quantity * rate).toFixed(4));
      const gstRate = parseNullableNumber(soLine?.gst_rate);
      const gstAmount = gstRate !== null ? Number((taxableValue * gstRate / 100).toFixed(4)) : 0;
      const cgstAmount = gstType === "CGST_SGST" ? Number((gstAmount / 2).toFixed(4)) : null;
      const sgstAmount = gstType === "CGST_SGST" ? Number((gstAmount / 2).toFixed(4)) : null;
      const igstAmount = gstType === "IGST" ? gstAmount : null;

      linePayload.push({
        invoice_id: invoice.id,
        line_number: linePayload.length + 1,
        so_line_id: dcLine.so_line_id ?? null,
        dc_line_id: dcLine.id,
        material_id: dcLine.material_id,
        quantity,
        uom_code: dcLine.uom_code,
        rate,
        taxable_value: taxableValue,
        gst_rate: gstRate,
        cgst_amount: cgstAmount,
        sgst_amount: sgstAmount,
        igst_amount: igstAmount,
        line_total: Number((taxableValue + gstAmount).toFixed(4)),
      });
    }

    const { error: lineError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sales_invoice_line")
      .insert(linePayload);

    if (lineError) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_LINE_CREATE_FAILED", 500, "Unable to create sales invoice lines.");
    }

    return okResponse(await hydrateSalesInvoice(String(invoice.id), ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SALES_INVOICE_CREATE_FAILED";
    const status = ["DC_NOT_FOUND"].includes(code) ? 404 : ["SALES_INVOICE_SCOPE_VIOLATION", "COMPANY_SCOPE_VIOLATION"].includes(code) ? 403 : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}

export async function listSalesInvoicesHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = await getCompanyScope(ctx, url.searchParams.get("company_id") ?? undefined);
    const customerId = toTrimmedString(url.searchParams.get("customer_id"));
    const status = toUpperTrimmedString(url.searchParams.get("status"));
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));
    const limit = parsePositiveInt(url.searchParams.get("limit"), 50);
    const offset = parseNullableNumber(url.searchParams.get("offset")) ?? 0;

    let query = serviceRoleClient
      .schema("erp_procurement")
      .from("sales_invoice")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (companyId) query = query.eq("company_id", companyId);
    if (customerId) query = query.eq("customer_id", customerId);
    if (status && SALES_INVOICE_STATUSES.has(status)) query = query.eq("status", status);
    if (dateFrom) query = query.gte("invoice_date", dateFrom);
    if (dateTo) query = query.lte("invoice_date", dateTo);

    const { data, error, count } = await query;
    if (error) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_LIST_FAILED", 500, "Unable to list sales invoices.");
    }

    return okResponse({ items: data ?? [], total: count ?? (data ?? []).length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SALES_INVOICE_LIST_FAILED";
    return salesErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

export async function getSalesInvoiceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const invoiceId = getIdFromPath(req);
    if (!invoiceId) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_ID_REQUIRED", 400, "Sales invoice id is required.");
    }

    return okResponse(await hydrateSalesInvoice(invoiceId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SALES_INVOICE_FETCH_FAILED";
    const status = code === "SALES_INVOICE_NOT_FOUND" ? 404 : code === "SALES_INVOICE_SCOPE_VIOLATION" ? 403 : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}

export async function postSalesInvoiceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const invoiceId = getIdFromPath(req);
    const invoice = await fetchSalesInvoice(invoiceId);
    await assertInvoiceVisibleToContext(ctx, invoice);

    if (toUpperTrimmedString(invoice.status) !== "DRAFT") {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_POST_BLOCKED", 400, "Only DRAFT sales invoices can be posted.");
    }

    const lines = await fetchSalesInvoiceLines(invoiceId);
    if (lines.length === 0) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_EMPTY", 400, "Sales invoice has no lines.");
    }

    // Per-line recompute is independent (each line's totals only depend on its own
    // quantity/rate/gst_rate, already fetched) — compute all lines synchronously
    // first, then fire the per-line updates in parallel, then sum in-memory
    // (addition is order-independent, unlike a DB-read running balance).
    const lineComputations = lines.map((line) => {
      const quantity = parsePositiveNumber(line.quantity) ?? 0;
      const rate = parsePositiveNumber(line.rate) ?? 0;
      const taxableValue = Number((quantity * rate).toFixed(4));
      const gstRate = parseNullableNumber(line.gst_rate) ?? 0;
      const gstAmount = Number((taxableValue * gstRate / 100).toFixed(4));
      const cgstAmount = toUpperTrimmedString(invoice.gst_type) === "CGST_SGST" ? Number((gstAmount / 2).toFixed(4)) : null;
      const sgstAmount = toUpperTrimmedString(invoice.gst_type) === "CGST_SGST" ? Number((gstAmount / 2).toFixed(4)) : null;
      const igstAmount = toUpperTrimmedString(invoice.gst_type) === "IGST" ? gstAmount : null;
      const lineTotal = Number((taxableValue + gstAmount).toFixed(4));
      return { line, taxableValue, cgstAmount, sgstAmount, igstAmount, lineTotal };
    });

    const lineUpdateErrors = await Promise.all(
      lineComputations.map(async ({ line, taxableValue, cgstAmount, sgstAmount, igstAmount, lineTotal }) => {
        const { error } = await serviceRoleClient
          .schema("erp_procurement")
          .from("sales_invoice_line")
          .update({
            taxable_value: taxableValue,
            cgst_amount: cgstAmount,
            sgst_amount: sgstAmount,
            igst_amount: igstAmount,
            line_total: lineTotal,
          })
          .eq("id", String(line.id));
        return error;
      }),
    );

    if (lineUpdateErrors.some(Boolean)) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_LINE_UPDATE_FAILED", 500, "Unable to recompute sales invoice line totals.");
    }

    let totalTaxableValue = 0;
    let totalCgstAmount = 0;
    let totalSgstAmount = 0;
    let totalIgstAmount = 0;

    for (const { taxableValue, cgstAmount, sgstAmount, igstAmount } of lineComputations) {
      totalTaxableValue += taxableValue;
      totalCgstAmount += cgstAmount ?? 0;
      totalSgstAmount += sgstAmount ?? 0;
      totalIgstAmount += igstAmount ?? 0;
    }

    const totalGstAmount = Number((totalCgstAmount + totalSgstAmount + totalIgstAmount).toFixed(4));
    const totalInvoiceValue = Number((totalTaxableValue + totalGstAmount).toFixed(4));

    const { error: invoiceUpdateError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sales_invoice")
      .update({
        total_taxable_value: Number(totalTaxableValue.toFixed(4)),
        total_cgst_amount: Number(totalCgstAmount.toFixed(4)),
        total_sgst_amount: Number(totalSgstAmount.toFixed(4)),
        total_igst_amount: Number(totalIgstAmount.toFixed(4)),
        total_gst_amount: totalGstAmount,
        total_invoice_value: totalInvoiceValue,
        status: "POSTED",
        posted_by: ctx.auth_user_id,
        posted_at: new Date().toISOString(),
        last_updated_at: new Date().toISOString(),
      })
      .eq("id", invoiceId);

    if (invoiceUpdateError) {
      return salesErrorResponse(req, ctx, "SALES_INVOICE_POST_FAILED", 500, "Unable to post sales invoice.");
    }

    const soId = toTrimmedString(invoice.so_id);
    if (soId) {
      await updateSoStatusFromInvoices(soId);
    }

    return okResponse(await hydrateSalesInvoice(invoiceId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SALES_INVOICE_POST_FAILED";
    const status = code === "SALES_INVOICE_NOT_FOUND" ? 404 : code === "SALES_INVOICE_SCOPE_VIOLATION" ? 403 : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}

// ─── SO01 unified RM/PM/INT/SFG/FG redesign (feasibility §133.7-§133.11) ────
// Replaces createSOHandler for new Sales Orders — that legacy handler stays
// in place unmodified (still relied on for existing rows / other callers).

const DISPATCH_TYPES = new Set([
  "DEPENDENT_DIRECT", "DEPENDENT_DEPOT", "INDEPENDENT_PARTY",
  "INDEPENDENT_PARTY_ASIAN_BILLED", "DEPENDENT_NO_INBOUND",
]);
const NO_INBOUND_SUB_TYPES = new Set(["DIRECT", "DEPOT"]);
// §133.20 (2026-09-01) — a Dependent(Direct) SO's real Bill-To entity is a
// user choice, not always the Parent Company: VDC (its own External Code +
// address, now that VDC carries one) or the Parent Company itself.
const BILL_TO_PARTY_CHOICES = new Set(["PARENT_COMPANY", "VDC"]);
// §133.20 — Independent Party (Asian-billed) restructure: replaces the old
// "Billing address to Depot? Yes/No" with an explicit VDC/DC/NONE choice
// under the resolved Asian Parent Company. NONE = Parent Company itself is
// Bill-To. DC = that Depot's own name/address (same as Dependent(Depot)).
// VDC = the same BILL_TO_PARTY_CHOICES sub-choice as Dependent(Direct).
const ASIAN_BILLED_CHOICES = new Set(["VDC", "DC", "NONE"]);
const LINE_MATERIAL_TYPES = new Set(["RM", "PM", "INT", "SFG", "FG"]);
const FG_TYPES = new Set(["MTO", "HPS", "MTEST", "MTS"]);
const RATE_BASES = new Set(["PACK_UOM", "BASE_UOM", "FIXED"]);
const GST_TREATMENTS = new Set(["INCLUSIVE", "EXCLUSIVE"]);

// §133.7 — IBN Required is hardcoded per dispatch_type for 4 of 5 types;
// INDEPENDENT_PARTY_ASIAN_BILLED is the sole exception (caller supplies it).
function resolveIbnRequired(dispatchType: string, bodyIbnRequired: unknown): boolean {
  if (dispatchType === "INDEPENDENT_PARTY_ASIAN_BILLED") {
    return Boolean(bodyIbnRequired);
  }
  if (dispatchType === "DEPENDENT_NO_INBOUND") {
    return false;
  }
  return dispatchType === "DEPENDENT_DIRECT" || dispatchType === "DEPENDENT_DEPOT";
}

// §133.14 — compositional Dispatch Category: which of F(G)/S(FG) are present,
// RPS as the RM/PM/INT base. FG present always outranks SFG-only in naming
// (FRPS vs SRPS vs FSRPS when both present).
function deriveDispatchCategory(materialTypes: string[]): string {
  const hasFg = materialTypes.includes("FG");
  const hasSfg = materialTypes.includes("SFG");
  if (hasFg && hasSfg) return "FSRPS";
  if (hasFg) return "FRPS";
  if (hasSfg) return "SRPS";
  return "RPS";
}

type ResolvedBillToShipTo = {
  billToType: string | null;
  billToParentCompanyId: string | null;
  billToDepotCodeId: string | null;
  billToVdcId: string | null;
  billToName: string | null;
  billToAddress: string | null;
  billToState: string | null;
  billToGstNumber: string | null;
  billingToDepot: boolean | null;
  customerId: string | null;
  shipTo: ResolvedShipTo | null; // null = deferred to the SO Map / separate-page flow (§133.5)
};

async function fetchParentCompany(id: string): Promise<JsonRecord> {
  const { data, error } = await serviceRoleClient
    .schema("erp_master").from("fg_parent_company")
    .select("id, company_name, state, gst_number, full_address, pin_code, status")
    .eq("id", id).maybeSingle();
  if (error || !data) throw new Error("SO_PARENT_COMPANY_NOT_FOUND");
  return data as JsonRecord;
}

async function fetchDepotCode(id: string): Promise<JsonRecord> {
  const { data, error } = await serviceRoleClient
    .schema("erp_master").from("fg_depot_code")
    .select("id, parent_company_id, dispatch_type, code, description, address_line, state, pin_code, gst_number, status")
    .eq("id", id).maybeSingle();
  if (error || !data) throw new Error("SO_DEPOT_CODE_NOT_FOUND");
  return data as JsonRecord;
}

// §133.8-B — Bill-To/Ship-To resolution, one branch per Dispatch Type.
// DEPENDENT_NO_INBOUND delegates to the DIRECT/DEPOT branch matching its
// sub_type (§133.9's "Direct sub-case / Depot sub-case" lock).
async function resolveBillToShipTo(body: JsonRecord, dispatchType: string): Promise<ResolvedBillToShipTo> {
  const effectiveType = dispatchType === "DEPENDENT_NO_INBOUND"
    ? (() => {
        const subType = toUpperTrimmedString(body.no_inbound_sub_type);
        if (!NO_INBOUND_SUB_TYPES.has(subType)) throw new Error("SO_NO_INBOUND_SUB_TYPE_INVALID");
        return subType === "DIRECT" ? "DEPENDENT_DIRECT" : "DEPENDENT_DEPOT";
      })()
    : dispatchType;

  if (effectiveType === "DEPENDENT_DIRECT") {
    const parentCompanyId = toTrimmedString(body.parent_company_id);
    const vdcId = toTrimmedString(body.vdc_id);
    if (!parentCompanyId || !vdcId) throw new Error("SO_PARENT_COMPANY_AND_VDC_REQUIRED");
    const parent = await fetchParentCompany(parentCompanyId);
    const vdc = await fetchDepotCode(vdcId);
    if (toUpperTrimmedString(vdc.dispatch_type) !== "DIRECT") throw new Error("SO_VDC_TYPE_INVALID");
    if (toTrimmedString(vdc.parent_company_id) !== parentCompanyId) throw new Error("SO_VDC_PARENT_COMPANY_MISMATCH");
    // §133.20 — Bill-To Party is now an explicit user choice (Parent Company
    // itself, or this specific VDC using its own External Code + address).
    const billToParty = toUpperTrimmedString(body.bill_to_party);
    if (!BILL_TO_PARTY_CHOICES.has(billToParty)) throw new Error("SO_BILL_TO_PARTY_REQUIRED");
    const billToIsVdc = billToParty === "VDC";
    return {
      billToType: billToIsVdc ? "VDC" : "PARENT_COMPANY",
      billToParentCompanyId: parentCompanyId, billToDepotCodeId: null, billToVdcId: vdcId,
      billToName: billToIsVdc ? (toTrimmedString(vdc.code) || null) : (toTrimmedString(parent.company_name) || null),
      billToAddress: billToIsVdc ? (toTrimmedString(vdc.address_line) || null) : (toTrimmedString(parent.full_address) || null),
      billToState: billToIsVdc ? (toTrimmedString(vdc.state) || null) : (toTrimmedString(parent.state) || null),
      billToGstNumber: billToIsVdc ? (toTrimmedString(vdc.gst_number) || null) : (toTrimmedString(parent.gst_number) || null),
      billingToDepot: null, customerId: null,
      // Direct's final customer/address remains a SO Map decision.
      shipTo: null,
    };
  }

  if (effectiveType === "DEPENDENT_DEPOT") {
    const parentCompanyId = toTrimmedString(body.parent_company_id);
    const depotCodeId = toTrimmedString(body.depot_code_id);
    if (!parentCompanyId || !depotCodeId) throw new Error("SO_PARENT_COMPANY_AND_DEPOT_REQUIRED");
    const depot = await fetchDepotCode(depotCodeId);
    if (toUpperTrimmedString(depot.dispatch_type) !== "DEPOT") throw new Error("SO_DEPOT_TYPE_INVALID");
    if (toTrimmedString(depot.parent_company_id) !== parentCompanyId) throw new Error("SO_DEPOT_PARENT_COMPANY_MISMATCH");
    // Found live 2026-09-02 (CMP006, "APL MUMBAI LONAD - 1551"): Description
    // is an optional field on the Depot Code master (fg_parent_company.
    // handlers.ts never requires it), but was the ONLY source for Ship-To
    // Name here -- a depot row saved without one silently 400'd every SO
    // create against it (SO_SHIP_TO_NAME_REQUIRED). Falls back to the
    // depot's own Code, matching how the VDC branch above already treats
    // Code as a legitimate display name.
    const depotGstNumber = toTrimmedString(depot.gst_number) || null;
    // Second landmine found in the same investigation: this object is
    // validated by validateResolvedShipTo() (line 2760's caller), which --
    // whenever ship_to_same_as_customer is false -- hard-requires
    // ship_to_type to be REGISTERED/UNREGISTERED. This branch never asked
    // the user for that (there's no such field on the Depot Code master
    // either), and hardcoded null -- so EVERY Depot-type SO create would
    // have failed SO_SHIP_TO_TYPE_INVALID right after the Name fix above.
    // Derived the same way GST-lookup flows elsewhere in this codebase
    // classify a party: registered if it has a GSTIN, unregistered if not.
    const depotAddress: ResolvedShipTo = {
      ship_to_same_as_customer: false, ship_to_type: depotGstNumber ? "REGISTERED" : "UNREGISTERED", ship_to_gst_number: depotGstNumber,
      ship_to_name: toTrimmedString(depot.description) || toTrimmedString(depot.code) || null, ship_to_address: toTrimmedString(depot.address_line) || null,
      ship_to_state: toTrimmedString(depot.state) || null, delivery_address: toTrimmedString(depot.address_line) || null,
    };
    return {
      billToType: "DEPOT", billToParentCompanyId: parentCompanyId, billToDepotCodeId: depotCodeId, billToVdcId: null,
      billToName: depotAddress.ship_to_name, billToAddress: depotAddress.ship_to_address, billToState: depotAddress.ship_to_state,
      billToGstNumber: depotAddress.ship_to_gst_number, billingToDepot: null, customerId: null,
      shipTo: depotAddress, // Bill-To = Ship-To, both the Depot's own address
    };
  }

  if (effectiveType === "INDEPENDENT_PARTY") {
    const customerId = toTrimmedString(body.customer_id);
    if (!customerId) throw new Error("SO_CUSTOMER_REQUIRED");
    const shipTo = await fetchResolvedCustomerAddress(toTrimmedString(body.ship_to_customer_address_id));
    if (shipTo.customerId !== customerId) throw new Error("SO_ADDRESS_CUSTOMER_MISMATCH");
    return {
      billToType: "CUSTOMER", billToParentCompanyId: null, billToDepotCodeId: null, billToVdcId: null,
      billToName: shipTo.ship_to_name, billToAddress: shipTo.ship_to_address, billToState: shipTo.ship_to_state,
      billToGstNumber: shipTo.ship_to_gst_number,
      billingToDepot: null, customerId, shipTo,
    };
  }

  if (effectiveType === "INDEPENDENT_PARTY_ASIAN_BILLED") {
    const customerId = toTrimmedString(body.customer_id);
    const parentCompanyId = toTrimmedString(body.parent_company_id);
    if (!customerId || !parentCompanyId) throw new Error("SO_CUSTOMER_AND_PARENT_COMPANY_REQUIRED");
    const shipTo = await fetchResolvedCustomerAddress(toTrimmedString(body.ship_to_customer_address_id));
    if (shipTo.customerId !== customerId) throw new Error("SO_ADDRESS_CUSTOMER_MISMATCH");

    // §133.20 — restructured (2026-09-01): replaces the old "Billing address
    // to Depot? Yes/No" (routed through a customer_address's depot_code_id)
    // with an explicit VDC/DC/NONE choice under the resolved Parent Company.
    // Ship-To above is unaffected either way — it's always the selected
    // Independent Customer, per the existing locked rule.
    const asianBilledChoice = toUpperTrimmedString(body.asian_billed_choice);
    if (!ASIAN_BILLED_CHOICES.has(asianBilledChoice)) throw new Error("SO_ASIAN_BILLED_CHOICE_REQUIRED");

    if (asianBilledChoice === "NONE") {
      const parent = await fetchParentCompany(parentCompanyId);
      return {
        billToType: "PARENT_COMPANY", billToParentCompanyId: parentCompanyId, billToDepotCodeId: null, billToVdcId: null,
        billToName: toTrimmedString(parent.company_name) || null, billToAddress: toTrimmedString(parent.full_address) || null,
        billToState: toTrimmedString(parent.state) || null, billToGstNumber: toTrimmedString(parent.gst_number) || null,
        billingToDepot: null, customerId, shipTo,
      };
    }

    const vdcDcId = toTrimmedString(body.asian_billed_vdc_dc_id);
    if (!vdcDcId) throw new Error("SO_ASIAN_BILLED_VDC_DC_REQUIRED");
    const vdcDc = await fetchDepotCode(vdcDcId);
    if (toTrimmedString(vdcDc.parent_company_id) !== parentCompanyId) throw new Error("SO_ASIAN_BILLED_VDC_DC_PARENT_COMPANY_MISMATCH");

    if (asianBilledChoice === "DC") {
      if (toUpperTrimmedString(vdcDc.dispatch_type) !== "DEPOT") throw new Error("SO_ASIAN_BILLED_DC_TYPE_INVALID");
      return {
        billToType: "DEPOT", billToParentCompanyId: parentCompanyId, billToDepotCodeId: vdcDcId, billToVdcId: null,
        billToName: toTrimmedString(vdcDc.description) || null, billToAddress: toTrimmedString(vdcDc.address_line) || null,
        billToState: toTrimmedString(vdcDc.state) || null, billToGstNumber: toTrimmedString(vdcDc.gst_number) || null,
        billingToDepot: null, customerId, shipTo,
      };
    }

    // asianBilledChoice === "VDC" — same Bill-To Party sub-choice as
    // Dependent(Direct) (§133.20's BILL_TO_PARTY_CHOICES).
    if (toUpperTrimmedString(vdcDc.dispatch_type) !== "DIRECT") throw new Error("SO_ASIAN_BILLED_VDC_TYPE_INVALID");
    const billToParty = toUpperTrimmedString(body.bill_to_party);
    if (!BILL_TO_PARTY_CHOICES.has(billToParty)) throw new Error("SO_BILL_TO_PARTY_REQUIRED");
    const billToIsVdc = billToParty === "VDC";
    const parent = await fetchParentCompany(parentCompanyId);
    return {
      billToType: billToIsVdc ? "VDC" : "PARENT_COMPANY",
      billToParentCompanyId: parentCompanyId, billToDepotCodeId: null, billToVdcId: vdcDcId,
      billToName: billToIsVdc ? (toTrimmedString(vdcDc.code) || null) : (toTrimmedString(parent.company_name) || null),
      billToAddress: billToIsVdc ? (toTrimmedString(vdcDc.address_line) || null) : (toTrimmedString(parent.full_address) || null),
      billToState: billToIsVdc ? (toTrimmedString(vdcDc.state) || null) : (toTrimmedString(parent.state) || null),
      billToGstNumber: billToIsVdc ? (toTrimmedString(vdcDc.gst_number) || null) : (toTrimmedString(parent.gst_number) || null),
      billingToDepot: null, customerId, shipTo,
    };
  }

  throw new Error("SO_DISPATCH_TYPE_INVALID");
}

async function assertUnifiedSalesMaterial(materialId: string): Promise<JsonRecord> {
  return fetchMaterial(materialId);
}

// company-scope-write-acl-guard.mjs pattern (see planning.handlers.ts's
// canMaintainPlanning for the original template) — getCompanyScope/
// assertCompanyScope only prove company MEMBERSHIP, not that the caller's
// ACL grant at this SPECIFIC target company is WRITE for PROC_SO_CREATE
// (SO01's real resource_code — confirmed 2026-08-28, not a new SO01_CREATE
// code). A multi-company Accounts user with WRITE at their session's
// company but only membership (or a lesser grant) at the body's target
// company must not be able to write there.
async function canMaintainSo01Create(
  ctx: ProcurementHandlerContext,
  companyId: string,
  actionCode: "WRITE" | "EDIT" = "WRITE",
): Promise<boolean> {
  if (ctx.context.isAdmin) return true;
  if (!companyId) return false;

  let workContextIds: string[];
  if (companyId === ctx.context.companyId) {
    workContextIds =
      ctx.context.workContextIds && ctx.context.workContextIds.length > 0
        ? ctx.context.workContextIds
        : ctx.context.workContextId
          ? [ctx.context.workContextId]
          : [];
  } else {
    const { data: workContextRows, error: workContextError } = await serviceRoleClient
      .schema("erp_acl")
      .from("user_work_contexts")
      .select("work_context:work_context_id!inner(work_context_id, is_active)")
      .eq("auth_user_id", ctx.auth_user_id)
      .eq("company_id", companyId);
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
    .schema("acl")
    .from("acl_versions")
    .select("acl_version_id")
    .eq("company_id", companyId)
    .eq("is_active", true)
    .single();
  if (versionError || !versionRow?.acl_version_id) return false;

  const { data, error } = await readAclSnapshotDecisionAny({
    db: serviceRoleClient,
    aclVersionId: versionRow.acl_version_id as string,
    authUserId: ctx.auth_user_id,
    companyId,
    workContextIds,
    resourceCode: "PROC_SO_CREATE",
    actionCode,
  });
  if (error || !data) return false;
  return data.decision === "ALLOW";
}

// Shared by Create and Edit (Edit's "add a new line" path, §133.10) — throws
// Error(code) on any validation failure, matching this file's other shared-
// prep functions (e.g. do_unified.handlers.ts's prepareAndValidateDoLines).
// Returns the line payload (minus so_id, added by the caller) plus an
// optional HSN write-back entry.
async function prepareUnifiedSoLine(
  line: JsonRecord,
  index: number,
  materialTypes: string[],
  companyStateName: string | null,
  resolvedShipToOrBillState: string | null,
): Promise<{ payload: JsonRecord; hsnWriteBack: { materialId: string; hsnCode: string } | null }> {
  const lineMaterialType = toUpperTrimmedString(line.line_material_type);
  const materialId = toTrimmedString(line.material_id);
  const manualSkuName = lineMaterialType === "FG" && !materialId ? toTrimmedString(line.manual_sku_name) : "";
  if (!LINE_MATERIAL_TYPES.has(lineMaterialType) || !materialTypes.includes(lineMaterialType)) {
    throw new Error("SO_LINE_MATERIAL_TYPE_INVALID");
  }
  if (!materialId && !manualSkuName) throw new Error("SO_LINE_MATERIAL_REQUIRED");

  const rate = parsePositiveNumber(line.rate);
  if (!rate) throw new Error("SO_LINE_RATE_REQUIRED");
  const gstTreatment = toUpperTrimmedString(line.gst_treatment) || "EXCLUSIVE";
  if (!GST_TREATMENTS.has(gstTreatment)) throw new Error("SO_LINE_GST_TREATMENT_INVALID");
  const gstRate = parseNullableNumber(line.gst_rate) ?? 0;
  const currencyCode = toTrimmedString(line.currency_code) || "INR";
  const hsnCode = toTrimmedString(line.hsn_code) || null;
  const remarks = toTrimmedString(line.remarks) || null;
  // §133.21 (2026-09-01) — MTO/HPS FG lines only, purely informational (no
  // required-check, no dispatch block): what Asian Paints itself declared as
  // the Stroke for this Item, independent of whatever real Stroke the actual
  // production batch later carries. Captured for later Reco reconciliation
  // when Asian's reference turns out to be wrong/nonexistent in PACE.
  const declaredStrokeNumber = lineMaterialType === "FG" && ["MTO", "HPS"].includes(toUpperTrimmedString(line.fg_type))
    ? (toTrimmedString(line.declared_stroke_number) || null)
    : null;
  // Round Off is entered per item line (business owner, 2026-09-01) — a pure
  // post-tax adjustment to match what Tally ultimately shows, never part of
  // the taxable/GST computation itself.
  const parsedRoundOffAmount = parseNullableNumber(line.round_off_amount);
  if (line.round_off_amount !== undefined && line.round_off_amount !== "" && line.round_off_amount !== null && parsedRoundOffAmount === null) {
    throw new Error("SO_LINE_ROUND_OFF_INVALID");
  }
  const roundOffAmount = parsedRoundOffAmount ?? 0;

  let baseQty: number | null = null;
  let packUomCode: string | null = null;
  let packQty: number | null = null;
  let perPackQty: number | null = null;
  let rateBasis: string | null = null;
  let fgType: string | null = null;
  let batchNumber: string | null = null;
  let expiryDate: string | null = null;
  let costingRateMonth: string | null = null;
  let packingOrderId: string | null = null;

  if (lineMaterialType === "RM" || lineMaterialType === "PM" || lineMaterialType === "INT") {
    baseQty = parsePositiveNumber(line.quantity);
    if (!baseQty) throw new Error("SO_LINE_QTY_REQUIRED");
    batchNumber = toTrimmedString(line.batch_number) || null;
    expiryDate = toTrimmedString(line.expiry_date) || null;
  } else if (lineMaterialType === "SFG") {
    baseQty = parsePositiveNumber(line.quantity);
    if (!baseQty) throw new Error("SO_LINE_QTY_REQUIRED");
    batchNumber = toTrimmedString(line.batch_number) || null;
    fgType = toUpperTrimmedString(line.fg_type) || null;
    if (fgType && !FG_TYPES.has(fgType)) throw new Error("SO_LINE_FG_TYPE_INVALID");
    costingRateMonth = toTrimmedString(line.costing_rate_month) || null;
    packingOrderId = toTrimmedString(line.packing_order_id) || null;
  } else if (lineMaterialType === "FG") {
    fgType = toUpperTrimmedString(line.fg_type);
    if (!FG_TYPES.has(fgType)) throw new Error("SO_LINE_FG_TYPE_REQUIRED");
    rateBasis = toUpperTrimmedString(line.rate_basis) || (fgType === "MTEST" ? "FIXED" : "BASE_UOM");
    if (!RATE_BASES.has(rateBasis)) throw new Error("SO_LINE_RATE_BASIS_INVALID");
    if (fgType === "MTEST") {
      baseQty = parsePositiveNumber(line.base_qty);
      if (!baseQty) throw new Error("SO_LINE_BASE_QTY_REQUIRED");
      perPackQty = parsePositiveNumber(line.per_pack_qty);
      if (!perPackQty) throw new Error("SO_LINE_PACK_QTY_REQUIRED");
      const exactPackQty = baseQty / perPackQty;
      // MTEST's chosen SKU is the finished sample pack itself (for example,
      // one 5 KG BBL).  Fractional packs would post a base-KG quantity that
      // contradicts the actual physical sample and later corrupt both P601
      // stock and PR25's dispatch reconciliation.
      if (Math.abs(exactPackQty - Math.round(exactPackQty)) > 0.000001) {
        throw new Error("SO_LINE_MTEST_FULL_PACK_QTY_REQUIRED");
      }
      packQty = Math.round(exactPackQty);
      packUomCode = toTrimmedString(line.pack_uom_code) || "BBL";
      // Corrected 2026-08-28 (business owner): MTEST used to hardcode this
      // to NULL (auto-derived from SO Date client-side instead) -- now a
      // user-chosen value, same dropdown+required-check as MTO/HPS.
      costingRateMonth = toTrimmedString(line.costing_rate_month) || null;
      if (!costingRateMonth) throw new Error("SO_LINE_COSTING_RATE_MONTH_REQUIRED");
    } else {
      packQty = parsePositiveNumber(line.pack_qty);
      perPackQty = parsePositiveNumber(line.per_pack_qty);
      if (!packQty || !perPackQty) throw new Error("SO_LINE_PACK_QTY_REQUIRED");
      baseQty = Number((packQty * perPackQty).toFixed(6));
      packUomCode = toTrimmedString(line.pack_uom_code) || null;
      costingRateMonth = toTrimmedString(line.costing_rate_month) || null;
      if ((fgType === "MTO" || fgType === "HPS") && !costingRateMonth) throw new Error("SO_LINE_COSTING_RATE_MONTH_REQUIRED");
    }
    batchNumber = toTrimmedString(line.batch_number) || null;
    packingOrderId = toTrimmedString(line.packing_order_id) || null;
  }

  let hsnWriteBack: { materialId: string; hsnCode: string } | null = null;
  if (materialId) {
    const materialForHsn = await assertUnifiedSalesMaterial(materialId);
    if (!hsnCode && !toTrimmedString(materialForHsn.hsn_code)) {
      throw new Error("SO_LINE_HSN_REQUIRED");
    }
    if (hsnCode && !toTrimmedString(materialForHsn.hsn_code)) {
      hsnWriteBack = { materialId, hsnCode };
    }
  }

  const qtyForAmount = rateBasis === "PACK_UOM" ? (packQty ?? 0) : (baseQty ?? 0);
  const grossOrNetValue = rateBasis === "FIXED" ? rate : Number((rate * qtyForAmount).toFixed(4));
  const taxableValue = gstTreatment === "INCLUSIVE"
    ? Number((grossOrNetValue / (1 + gstRate / 100)).toFixed(4))
    : grossOrNetValue;
  const gstAmount = Number((taxableValue * gstRate / 100).toFixed(4));
  const gstType = deriveSalesInvoiceGstType(companyStateName, resolvedShipToOrBillState);
  const cgstAmount = gstType === "CGST_SGST" ? Number((gstAmount / 2).toFixed(4)) : 0;
  const sgstAmount = gstType === "CGST_SGST" ? Number((gstAmount / 2).toFixed(4)) : 0;
  const igstAmount = gstType === "IGST" ? gstAmount : 0;
  const totalValue = Number((taxableValue + gstAmount + roundOffAmount).toFixed(4));

  return {
    payload: {
      line_number: index + 1,
      line_material_type: lineMaterialType,
      material_id: materialId || null,
      manual_sku_name: manualSkuName || null,
      fg_type: fgType,
      quantity: baseQty,
      base_qty: baseQty,
      pack_uom_code: packUomCode,
      pack_qty: packQty,
      per_pack_qty: perPackQty,
      rate_basis: rateBasis,
      uom_code: toTrimmedString(line.uom_code) || null,
      rate,
      // DO/invoice calculations consume net_rate. For an inclusive item rate,
      // retain the entered gross rate above while persisting its GST-exclusive
      // unit rate here.
      net_rate: gstTreatment === "INCLUSIVE" ? Number((rate / (1 + gstRate / 100)).toFixed(4)) : rate,
      currency_code: currencyCode,
      gst_treatment: gstTreatment,
      gst_rate: gstRate,
      gst_amount: gstAmount,
      cgst_amount: cgstAmount,
      sgst_amount: sgstAmount,
      igst_amount: igstAmount,
      round_off_amount: roundOffAmount,
      total_value: totalValue,
      balance_qty: baseQty,
      hsn_code: hsnCode,
      batch_number: batchNumber,
      expiry_date: expiryDate,
      costing_rate_month: costingRateMonth,
      declared_stroke_number: declaredStrokeNumber,
      packing_order_id: packingOrderId,
      remarks,
    },
    hsnWriteBack,
  };
}

async function persistMissingMaterialHsns(writeBacks: Array<{ materialId: string; hsnCode: string }>): Promise<void> {
  const hsnByMaterial = new Map<string, string>();
  for (const writeBack of writeBacks) {
    const existing = hsnByMaterial.get(writeBack.materialId);
    if (existing && existing !== writeBack.hsnCode) throw new Error("SO_LINE_HSN_CONFLICT");
    hsnByMaterial.set(writeBack.materialId, writeBack.hsnCode);
  }
  for (const [materialId, hsnCode] of hsnByMaterial) {
    const { data, error } = await serviceRoleClient
      .schema("erp_master").from("material_master")
      .update({ hsn_code: hsnCode })
      .eq("id", materialId)
      .is("hsn_code", null)
      .select("id");
    if (error || !data?.length) throw new Error("SO_HSN_MASTER_UPDATE_FAILED");
  }
}

type ResolvedCustomerAddress = ResolvedShipTo & { customerId: string; depotCodeId: string | null };

// MM04 is the source of truth for every customer-facing address used by SO01.
// The address is reloaded here rather than trusting a browser-sent snapshot.
async function fetchResolvedCustomerAddress(addressId: string): Promise<ResolvedCustomerAddress> {
  const { data: address, error: addressError } = await serviceRoleClient
    .schema("erp_master").from("customer_address")
    .select("id, customer_id, depot_code_id, site_name, address_line, town, state, pin_code, status")
    .eq("id", addressId).eq("status", "ACTIVE").maybeSingle();
  if (addressError || !address) throw new Error("SO_CUSTOMER_ADDRESS_NOT_FOUND");

  const customerId = toTrimmedString(address.customer_id);
  const { data: customer, error: customerError } = await serviceRoleClient
    .schema("erp_master").from("customer_master")
    .select("customer_name, gst_number").eq("id", customerId).maybeSingle();
  if (customerError || !customer) throw new Error("SO_CUSTOMER_LOOKUP_FAILED");

  const addressText = [toTrimmedString(address.address_line), toTrimmedString(address.town), toTrimmedString(address.pin_code)]
    .filter(Boolean).join(", ") || null;
  return {
    customerId,
    depotCodeId: toTrimmedString(address.depot_code_id) || null,
    ship_to_same_as_customer: true,
    ship_to_type: null,
    ship_to_gst_number: toTrimmedString(customer.gst_number) || null,
    ship_to_name: toTrimmedString(customer.customer_name) || toTrimmedString(address.site_name) || null,
    ship_to_address: addressText,
    ship_to_state: toTrimmedString(address.state) || null,
    delivery_address: addressText,
  };
}

// SO01 cannot use the generic Material Master picker for FG rows: SKU eligibility
// is defined by the approved stroke's PO type, while the pack UOM/conversion live
// in production masters. Keep this read model server-side so the UI never guesses.
export async function listSalesOrderAddressOptionsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = await getCompanyScope(ctx, url.searchParams.get("company_id") ?? "");
    const customerId = toTrimmedString(url.searchParams.get("customer_id"));
    const vdcId = toTrimmedString(url.searchParams.get("vdc_id"));
    const parentCompanyId = toTrimmedString(url.searchParams.get("parent_company_id"));
    if (!companyId) return salesErrorResponse(req, ctx, "SO_CREATE_INVALID", 400, "company_id is required.");
    if (!customerId && !vdcId && !parentCompanyId) {
      return salesErrorResponse(req, ctx, "SO_ADDRESS_SCOPE_REQUIRED", 400, "An address scope is required.");
    }

    let vdcIds: string[] = vdcId ? [vdcId] : [];
    if (parentCompanyId) {
      const { data: vdcs, error: vdcError } = await serviceRoleClient
        .schema("erp_master").from("fg_depot_code")
        .select("id").eq("parent_company_id", parentCompanyId).eq("dispatch_type", "DIRECT").eq("status", "ACTIVE");
      if (vdcError) throw new Error("SO_ADDRESS_VDC_LOOKUP_FAILED");
      vdcIds = ((vdcs ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.id)).filter(Boolean);
      if (vdcIds.length === 0) return okResponse({ data: [] }, ctx.request_id, req);
    }

    let query = serviceRoleClient.schema("erp_master").from("customer_address")
      .select("id, customer_id, depot_code_id, site_name, address_line, town, state, pin_code")
      .eq("status", "ACTIVE");
    if (customerId) query = query.eq("customer_id", customerId);
    if (vdcIds.length > 0) query = query.in("depot_code_id", vdcIds);
    const { data: addresses, error: addressError } = await query.order("created_at", { ascending: true });
    if (addressError) throw new Error("SO_ADDRESS_LIST_FAILED");

    const customerIds = [...new Set(((addresses ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.customer_id)).filter(Boolean))];
    const { data: customers, error: customerError } = customerIds.length > 0
      ? await serviceRoleClient.schema("erp_master").from("customer_master").select("id, customer_code, customer_name").in("id", customerIds)
      : { data: [], error: null };
    if (customerError) throw new Error("SO_ADDRESS_CUSTOMER_LOOKUP_FAILED");
    const customerById = new Map(((customers ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
    return okResponse({ data: ((addresses ?? []) as JsonRecord[]).map((address) => ({
      ...address,
      customer: customerById.get(toTrimmedString(address.customer_id)) ?? null,
    })) }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "SO_ADDRESS_LIST_FAILED";
    return salesErrorResponse(req, ctx, code, 500, "SO address options could not be resolved.");
  }
}

// Every related lookup is paged too: a bounded SKU page can still have more
// than max_rows mappings, shared strokes or conversions over its lifetime.
async function readFgSkuRows(
  build: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>,
  code: string,
): Promise<JsonRecord[]> {
  const rows: JsonRecord[] = [];
  for (let from = 0; ; from += 200) {
    const { data, error } = await build(from, from + 199);
    if (error) throw new Error(code);
    const page = (data ?? []) as JsonRecord[];
    rows.push(...page);
    if (page.length < 200) return rows;
  }
}

// Quote PostgREST filter values, escaping LIKE wildcards as literal input.
function fgSkuSearchPattern(value: string): string {
  return JSON.stringify(value.replace(/[\\%_*]/g, "\\$&"));
}

const SO_FG_SKU_MIN_SEARCH_LENGTH = 3;

export async function listSalesOrderFgSkuOptionsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const companyId = await getCompanyScope(ctx, new URL(req.url).searchParams.get("company_id") ?? "");
    if (!companyId) return salesErrorResponse(req, ctx, "SO_CREATE_INVALID", 400, "company_id is required.");

    const params = new URL(req.url).searchParams;
    const fgTypeFilter = toUpperTrimmedString(params.get("fg_type"));
    const search = toTrimmedString(params.get("q"));
    const cursor = params.get("cursor") || "own:0";
    // §141 — non-primary Vendor Code narrows this dropdown to only the SKUs
    // whose Prodshade is overridden to it. The company's own Primary is the
    // default/no-filter case (same as no vendor_code_id at all).
    const vendorCodeId = toTrimmedString(params.get("vendor_code_id"));
    if (!FG_TYPES.has(fgTypeFilter) || search.length > 100 || !/^(own|other):\d{1,9}$/.test(cursor)) {
      return salesErrorResponse(req, ctx, "SO_CREATE_INVALID", 400, "Invalid FG type, search or cursor.");
    }
    // This endpoint applies several production-eligibility checks after the
    // material lookup. It must never use an empty/very-short term to walk the
    // full FG master just because a user opened the SO01 dropdown.
    if (search.length < SO_FG_SKU_MIN_SEARCH_LENGTH) {
      return okResponse({ data: [], next_cursor: null }, ctx.request_id, req);
    }
    const [phase, offsetText] = cursor.split(":");
    const offset = Number(offsetText);
    const pageSize = 50;
    // Join before pagination, so mapping #1001 is just as searchable as #1.
    // Two cursor phases preserve own-company priority without loading a master list.
    let query = serviceRoleClient.schema("erp_master").from("material_master")
      .select("id, pace_code, external_code, material_name, document_name, hsn_code, base_uom_code, pack_code, mappings:material_company_ext!inner(company_id), own:material_company_ext(company_id)")
      .eq("material_type", "FG").eq("status", "ACTIVE")
      .eq("mappings.status", "ACTIVE")
      .eq("own.status", "ACTIVE").eq("own.company_id", companyId);
    query = phase === "own" ? query.eq("mappings.company_id", companyId) : query.is("own", null);
    if (search) {
      const pattern = fgSkuSearchPattern(search);
      // Wildcards outside the quoted literal retain substring matching.
      const like = JSON.stringify(`%${JSON.parse(pattern)}%`);
      query = query.or(["pace_code", "external_code", "material_name", "document_name"]
        .map((field) => `${field}.ilike.${like}`).join(","));
    }
    const { data: materials, error: materialsError } = await query
      .order("pace_code").order("id").range(offset, offset + pageSize - 1);
    if (materialsError) throw new Error("SO_FG_SKU_LOOKUP_FAILED");
    const skuRows = (materials ?? []) as JsonRecord[];
    const nextCursor = skuRows.length === pageSize ? `${phase}:${offset + pageSize}`
      : phase === "own" ? "other:0" : null;
    const respond = (data: JsonRecord[]) => okResponse({ data, next_cursor: nextCursor }, ctx.request_id, req);
    const packCodes = [...new Set(skuRows.map((row) => toTrimmedString(row.pack_code)).filter(Boolean))];
    if (packCodes.length === 0) return respond([]);

    // These branches depend only on the bounded material page (or, for the
    // vendor-code eligibility set, on nothing SKU-related at all). Run them
    // together so a keystroke does not wait for independent network round trips.
    const [packsResult, prodshadePages, conversions, eligibleProdshadeIds] = await Promise.all([
      serviceRoleClient
        .schema("erp_production").from("pack_code_master")
        .select("id, pack_code, pack_type, outer_uom_code").in("pack_code", packCodes).eq("active", true),
      (async () => {
        const prefixes = new Set<string>();
        for (const sku of skuRows) {
          const key = toUpperTrimmedString(sku.external_code ?? sku.material_name);
          const pack = toUpperTrimmedString(sku.pack_code);
          for (let at = key.indexOf(pack, 1); pack && at > 0; at = key.indexOf(pack, at + 1)) {
            prefixes.add(key.slice(0, at));
          }
        }
        const prefixList = [...prefixes];
        return (await Promise.all(Array.from({ length: Math.ceil(prefixList.length / 20) }, (_, index) => {
          const filter = prefixList.slice(index * 20, index * 20 + 20)
            .map((prefix) => `external_code.ilike.${fgSkuSearchPattern(prefix)}`).join(",");
          return readFgSkuRows((from, to) => serviceRoleClient.schema("erp_master")
            .from("material_master").select("id, external_code").or(filter).order("id").range(from, to),
          "SO_FG_PRODSHADE_LOOKUP_FAILED");
        }))).flat();
      })(),
      readFgSkuRows((from, to) => serviceRoleClient
        .schema("erp_master").from("material_uom_conversion")
        .select("material_id, from_uom_code, conversion_factor, variable_conversion")
        .in("material_id", skuRows.map((row) => toTrimmedString(row.id)))
        .eq("to_uom_code", "KG").eq("active", true).order("id").range(from, to),
      "SO_FG_CONVERSION_LOOKUP_FAILED"),
      // §141 — null means "no filter": either no vendor_code_id was passed,
      // or it resolved to the company's own Primary (which applies to every
      // SKU that has no override, i.e. today's unfiltered behaviour).
      vendorCodeId
        ? isPrimaryVendorCodeForCompany(companyId, vendorCodeId).then((isPrimary) =>
            isPrimary ? null : getEligibleProdshadeIdsForVendorCode(companyId, vendorCodeId))
        : Promise.resolve(null),
    ]);
    const { data: packs, error: packsError } = packsResult;
    if (packsError) throw new Error("SO_FG_PACK_CODE_LOOKUP_FAILED");
    const packByCode = new Map(((packs ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.pack_code), row]));

    // A SKU is always Prodshade Code + Pack Code. Variant describes the
    // packing configuration only and must never be appended to a material's
    // external SKU (e.g. 1B58TH50 + 599 = 1B58TH50599, not ...599BBL).
    const prodshades = prodshadePages as JsonRecord[];
    const prodshadeIds = [...new Set(prodshades.map((row) => toTrimmedString(row.id)))];
    const packIds = [...packByCode.values()].map((pack) => toTrimmedString(pack.id));
    const prodshadeById = new Map(((prodshades ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));

    // Found live 2026-09-02 (CMP006, Prodshade "6763HG43"/MAXIMOPLAST PC300):
    // this used to check stroke_master.po_type directly, which only ever
    // reflects a stroke's OWN original PO Type. The 2026-08-31 Stroke Share
    // redesign (stroke_po_type_applicability) lets one APPROVED SFG stroke
    // become usable for OTHER PO Types too (e.g. MTEST shared to MTO) WITHOUT
    // creating a second stroke_master row for the simple share path -- so a
    // stroke genuinely shared to MTO was invisible here, and its FG SKUs
    // silently never appeared in SO01's dropdown even though Production had
    // already done everything right. is_active on that table is this
    // mechanism's own source of truth for "usable for this PO Type now."
    const configRequests = Array.from({ length: Math.ceil(prodshadeIds.length / 50) }, (_, index) =>
      readFgSkuRows((from, to) => serviceRoleClient.schema("erp_production")
        .from("prodshade_pack_config")
        .select("material_id, pack_code_id, variant, pack_code:pack_code_master!pack_code_id(pack_code)")
        .eq("active", true).in("material_id", prodshadeIds.slice(index * 50, index * 50 + 50))
        .in("pack_code_id", packIds).order("id").range(from, to), "SO_FG_PRODSHADE_LOOKUP_FAILED"));
    const strokeRequests = Array.from({ length: Math.ceil(prodshadeIds.length / 50) }, (_, index) =>
      readFgSkuRows((from, to) => serviceRoleClient.schema("erp_production")
        .from("stroke_master").select("id, prodshade_material_id")
        .eq("company_id", companyId).eq("status", "APPROVED")
        .in("prodshade_material_id", prodshadeIds.slice(index * 50, index * 50 + 50)).order("id").range(from, to),
      "SO_FG_STROKE_LOOKUP_FAILED"));
    const [configPages, strokePages] = await Promise.all([
      Promise.all(configRequests),
      Promise.all(strokeRequests),
    ]);
    const configRows = configPages.flat() as JsonRecord[];
    const strokes = strokePages.flat() as JsonRecord[];
    const prodshadeBySkuKey = new Map<string, string>();
    for (const config of configRows) {
      const pack = (config.pack_code ?? {}) as JsonRecord;
      const prodshade = prodshadeById.get(toTrimmedString(config.material_id));
      const baseKey = toUpperTrimmedString(`${toTrimmedString(prodshade?.external_code)}${toTrimmedString(pack.pack_code)}`);
      const materialId = toTrimmedString(config.material_id);
      if (baseKey) prodshadeBySkuKey.set(baseKey, materialId);
    }
    const prodshadeByStrokeId = new Map(strokes.map((row) => [toTrimmedString(row.id), toTrimmedString(row.prodshade_material_id)]));
    const strokeIds = [...prodshadeByStrokeId.keys()];
    const applicabilityRequests = Array.from({ length: Math.ceil(strokeIds.length / 50) }, (_, index) =>
      readFgSkuRows((from, to) => serviceRoleClient.schema("erp_production")
        .from("stroke_po_type_applicability").select("stroke_master_id, target_po_type")
        .eq("is_active", true).in("stroke_master_id", strokeIds.slice(index * 50, index * 50 + 50))
        .eq("target_po_type", fgTypeFilter).order("stroke_master_id").order("target_po_type").range(from, to),
      "SO_FG_STROKE_LOOKUP_FAILED"));
    const applicabilities = (await Promise.all(applicabilityRequests)).flat() as JsonRecord[];
    const validStrokeKeys = new Set(((applicabilities ?? []) as JsonRecord[]).map((row) =>
      `${prodshadeByStrokeId.get(toTrimmedString(row.stroke_master_id)) ?? ""}|${toUpperTrimmedString(row.target_po_type)}`,
    ));

    const conversionsBySku = new Map<string, JsonRecord[]>();
    for (const conversion of (conversions ?? []) as JsonRecord[]) {
      const id = toTrimmedString(conversion.material_id);
      conversionsBySku.set(id, [...(conversionsBySku.get(id) ?? []), conversion]);
    }

    const output: JsonRecord[] = [];
    for (const sku of skuRows) {
      const pack = packByCode.get(toTrimmedString(sku.pack_code));
      if (!pack) continue;
      const isMtest = toUpperTrimmedString(pack.pack_type) === "MTEST";
      const skuKey = toUpperTrimmedString(sku.external_code ?? sku.material_name);
      const prodshadeId = prodshadeBySkuKey.get(skuKey) ?? "";
      const requestedTypes = isMtest ? ["MTEST"] : [...FG_TYPES].filter((type) => type !== "MTEST");
      for (const fgType of requestedTypes.filter((type) => type === fgTypeFilter)) {
        if (!isMtest && !validStrokeKeys.has(`${prodshadeId}|${fgType}`)) continue;
        // §141 — a non-primary Vendor Code only ever covers what's explicitly
        // overridden to it; MTEST has no Stroke/Prodshade concept at all, so
        // it is out of scope for vendor-code eligibility either way.
        if (eligibleProdshadeIds && (isMtest || !eligibleProdshadeIds.has(prodshadeId))) continue;
        const packUomCode = fgType === "MTEST" ? "BBL" : toTrimmedString(pack.outer_uom_code);
        const candidates = conversionsBySku.get(toTrimmedString(sku.id)) ?? [];
        const conversion = candidates.find((row) => toUpperTrimmedString(row.from_uom_code) === toUpperTrimmedString(packUomCode))
          ?? (fgType === "MTEST" ? candidates.find((row) => toUpperTrimmedString(row.from_uom_code) === "PKT") : undefined)
          ?? candidates[0];
        output.push({
          ...Object.fromEntries(Object.entries(sku).filter(([key]) => !["mappings", "own"].includes(key))),
          fg_type: fgType,
          pack_uom_code: packUomCode,
          base_uom_code: "KG",
          per_pack_qty: conversion?.conversion_factor ?? null,
          variable_conversion: Boolean(conversion?.variable_conversion),
          own_company_mapping: phase === "own",
          // §133.21 — SO01's Stroke Number red-dot check needs this SKU's own
          // derived Prodshade, already computed above for stroke eligibility.
          prodshade_material_id: prodshadeId || null,
        });
      }
    }
    output.sort((left, right) => Number(right.own_company_mapping) - Number(left.own_company_mapping)
      || toTrimmedString(left.pace_code).localeCompare(toTrimmedString(right.pace_code)));
    return respond(output);
  } catch (err) {
    const code = err instanceof Error ? err.message : "SO_FG_SKU_OPTIONS_FAILED";
    return salesErrorResponse(req, ctx, code, 500, "FG SKU options could not be resolved.");
  }
}

// §4.4 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) — Excel Upload's SKU column is
// plain text (no dropdown), so a batch-upload row's SKU text must resolve to
// a real material_id the same way the normal manual-entry dropdown does
// (prodshade/stroke eligibility, pack-code/UOM derivation, vendor-code
// eligibility) — not a separate, lighter lookup that could silently disagree
// with what the dropdown would have shown. Reused by calling
// listSalesOrderFgSkuOptionsHandler in-process as a black box (same request
// shape it already validates/serves over HTTP) rather than duplicating its
// ~160-line eligibility pipeline — zero risk to that already-shipped path.
// Substring search narrows candidates; exact (case-insensitive) equality on
// pace_code/external_code/material_name/document_name picks the real match.
// 0 or 2+ candidates = unresolved (caller falls back to manual_sku_name).
async function resolveFgSkuExactMatch(
  ctx: ProcurementHandlerContext,
  companyId: string,
  fgType: string,
  skuText: string,
  vendorCodeId: string,
): Promise<JsonRecord | null> {
  const trimmedSku = toTrimmedString(skuText);
  if (!trimmedSku || !FG_TYPES.has(fgType) || trimmedSku.length < SO_FG_SKU_MIN_SEARCH_LENGTH || trimmedSku.length > 100) {
    return null;
  }
  const target = trimmedSku.toUpperCase();
  const fetchPhase = async (cursor: string): Promise<JsonRecord[]> => {
    const qs = new URLSearchParams({ company_id: companyId, fg_type: fgType, q: trimmedSku, cursor });
    if (vendorCodeId) qs.set("vendor_code_id", vendorCodeId);
    const fakeReq = new Request(`http://internal/api/procurement/sales-orders/fg-sku-options?${qs.toString()}`);
    const resp = await listSalesOrderFgSkuOptionsHandler(fakeReq, ctx);
    if (!resp.ok) return [];
    const body = await resp.json().catch(() => null) as { data?: { data?: JsonRecord[] } } | null;
    return body?.data?.data ?? [];
  };
  const exactMatchesIn = (rows: JsonRecord[]): JsonRecord[] => rows.filter((row) =>
    [row.pace_code, row.external_code, row.material_name, row.document_name]
      .some((field) => toUpperTrimmedString(field) === target));

  const ownMatches = exactMatchesIn(await fetchPhase("own:0"));
  if (ownMatches.length > 0) return ownMatches.length === 1 ? ownMatches[0] : null;
  const otherMatches = exactMatchesIn(await fetchPhase("other:0"));
  return otherMatches.length === 1 ? otherMatches[0] : null;
}

// §141 (2026-09-24) — SFG's own dedicated, company-scoped, vendor-code-aware
// material list. Deliberately NOT a reuse of the shared `useMaterialOptionsQuery`
// generic materials list that SO01's RM/PM/INT/SFG sections currently share
// client-side (that list has no company scoping or vendor-code eligibility
// awareness at all, and widening it would risk every other page it feeds).
// Unlike FG, an SFG material_id IS its own Prodshade reference directly
// (stroke_master.prodshade_material_id points at this same material_master
// row) -- no pack_code/prodshade_pack_config derivation step is needed here.
const SO_SFG_MIN_SEARCH_LENGTH = 3;

export async function listSalesOrderSfgMaterialOptionsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const companyId = await getCompanyScope(ctx, new URL(req.url).searchParams.get("company_id") ?? "");
    if (!companyId) return salesErrorResponse(req, ctx, "SO_CREATE_INVALID", 400, "company_id is required.");

    const params = new URL(req.url).searchParams;
    const search = toTrimmedString(params.get("q"));
    const cursor = params.get("cursor") || "own:0";
    const vendorCodeId = toTrimmedString(params.get("vendor_code_id"));
    if (search.length > 100 || !/^(own|other):\d{1,9}$/.test(cursor)) {
      return salesErrorResponse(req, ctx, "SO_CREATE_INVALID", 400, "Invalid search or cursor.");
    }
    if (search.length < SO_SFG_MIN_SEARCH_LENGTH) {
      return okResponse({ data: [], next_cursor: null }, ctx.request_id, req);
    }
    const [phase, offsetText] = cursor.split(":");
    const offset = Number(offsetText);
    const pageSize = 50;

    const eligibleProdshadeIds = vendorCodeId
      ? await isPrimaryVendorCodeForCompany(companyId, vendorCodeId).then((isPrimary) =>
          isPrimary ? null : getEligibleProdshadeIdsForVendorCode(companyId, vendorCodeId))
      : null;
    if (eligibleProdshadeIds && eligibleProdshadeIds.size === 0) {
      return okResponse({ data: [], next_cursor: null }, ctx.request_id, req);
    }

    let query = serviceRoleClient.schema("erp_master").from("material_master")
      .select("id, pace_code, external_code, material_name, document_name, hsn_code, base_uom_code, mappings:material_company_ext!inner(company_id), own:material_company_ext(company_id)")
      .eq("material_type", "SFG").eq("status", "ACTIVE")
      .eq("mappings.status", "ACTIVE")
      .eq("own.status", "ACTIVE").eq("own.company_id", companyId);
    query = phase === "own" ? query.eq("mappings.company_id", companyId) : query.is("own", null);
    if (eligibleProdshadeIds) query = query.in("id", [...eligibleProdshadeIds]);
    if (search) {
      const pattern = fgSkuSearchPattern(search);
      const like = JSON.stringify(`%${JSON.parse(pattern)}%`);
      query = query.or(["pace_code", "external_code", "material_name", "document_name"]
        .map((field) => `${field}.ilike.${like}`).join(","));
    }
    const { data: materials, error: materialsError } = await query
      .order("pace_code").order("id").range(offset, offset + pageSize - 1);
    if (materialsError) throw new Error("SO_SFG_LOOKUP_FAILED");
    const rows = (materials ?? []) as JsonRecord[];
    const nextCursor = rows.length === pageSize ? `${phase}:${offset + pageSize}`
      : phase === "own" ? "other:0" : null;
    const output: JsonRecord[] = rows.map((row) => ({
      ...Object.fromEntries(Object.entries(row).filter(([key]) => !["mappings", "own"].includes(key))),
      own_company_mapping: phase === "own",
    }));
    output.sort((left, right) => Number(right.own_company_mapping) - Number(left.own_company_mapping)
      || toTrimmedString(left.pace_code).localeCompare(toTrimmedString(right.pace_code)));
    return okResponse({ data: output, next_cursor: nextCursor }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "SO_SFG_OPTIONS_FAILED";
    return salesErrorResponse(req, ctx, code, 500, "SFG options could not be resolved.");
  }
}

// §133.21 (2026-09-01) — SO01's MTO/HPS FG-line "Stroke Number" red-dot
// check. Deliberately a NEW, Sales-owned endpoint rather than reusing
// production/plan-feed's listStrokeOptionsHandler or stroke_master.handlers.ts's
// listStrokeMastersHandler — both are gated by Production ACL resources
// (PROD_PLAN_FEED / PROD_STROKE_MASTER) that SO01's own Accounts role has no
// reason to hold. Returns every APPROVED MTO/HPS stroke's (prodshade, po_type,
// stroke_number) once per company — frontend builds a Set client-side and
// checks it live per line, same "fetch small reference set once" pattern
// this file already uses for AC06 approved months.
export async function listSalesOrderStrokeCheckOptionsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const companyId = await getCompanyScope(ctx, new URL(req.url).searchParams.get("company_id") ?? "");
    if (!companyId) return salesErrorResponse(req, ctx, "SO_CREATE_INVALID", 400, "company_id is required.");

    // Found live 2026-09-02, same root cause as listSalesOrderFgSkuOptionsHandler
    // just above -- po_type on stroke_master is only the stroke's OWN original
    // type; a stroke shared to MTO/HPS via stroke_po_type_applicability never
    // shows up if this only looks at the source row's po_type directly.
    const { data: strokes, error: strokesError } = await serviceRoleClient
      .schema("erp_production").from("stroke_master")
      .select("id, prodshade_material_id, stroke_number")
      .eq("company_id", companyId).eq("status", "APPROVED");
    if (strokesError) throw new Error("SO_FG_STROKE_CHECK_OPTIONS_FAILED");
    const strokeById = new Map(((strokes ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
    const strokeIds = [...strokeById.keys()];
    const { data: applicabilities, error: applicabilityError } = strokeIds.length > 0
      ? await serviceRoleClient
        .schema("erp_production").from("stroke_po_type_applicability")
        .select("stroke_master_id, target_po_type").eq("is_active", true)
        .in("stroke_master_id", strokeIds).in("target_po_type", ["MTO", "HPS"])
      : { data: [] as JsonRecord[], error: null };
    if (applicabilityError) throw new Error("SO_FG_STROKE_CHECK_OPTIONS_FAILED");
    const output = ((applicabilities ?? []) as JsonRecord[]).map((row) => {
      const stroke = strokeById.get(toTrimmedString(row.stroke_master_id));
      return {
        prodshade_material_id: stroke?.prodshade_material_id ?? null,
        po_type: row.target_po_type,
        stroke_number: stroke?.stroke_number ?? null,
      };
    });
    return okResponse({ data: output }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "SO_FG_STROKE_CHECK_OPTIONS_FAILED";
    return salesErrorResponse(req, ctx, code, 500, "Stroke check options could not be resolved.");
  }
}

export async function createSalesOrderUnifiedHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    const companyId = await getCompanyScope(ctx, toTrimmedString(body.company_id));
    const dispatchType = toUpperTrimmedString(body.dispatch_type);
    const customerPoNumber = toTrimmedString(body.customer_po_number);
    const customerPoDate = toTrimmedString(body.customer_po_date) || null;
    const soDate = toTrimmedString(body.so_date) || todayIsoDate();
    const materialTypes = Array.isArray(body.material_types)
      ? Array.from(new Set((body.material_types as unknown[]).map((v) => toUpperTrimmedString(v))))
      : [];
    const lines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];
    // §4.1 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) — Excel Upload checkbox: this
    // SO is created with zero lines, straight to DRAFT, to be bulk-filled
    // later via the Draft SO List's Excel upload flow. DD Dispatch is an
    // independent pure flag (deferred Invoice-then-PGI, consumed by the
    // future DO/PGI design) — stored unconditionally, no applicability check
    // here (that belongs to the DO/PGI mechanism, not SO01's scope).
    const isExcelUpload = Boolean(body.is_excel_upload);
    const isDdDispatch = Boolean(body.is_dd_dispatch);

    if (!companyId) return salesErrorResponse(req, ctx, "SO_CREATE_INVALID", 400, "company_id is required.");
    if (!customerPoNumber) return salesErrorResponse(req, ctx, "SO_CUSTOMER_PO_REQUIRED", 400, "External SO Number is required.");
    if (!isManualDocumentDateWithinWindow(soDate) || (customerPoDate && !isManualDocumentDateWithinWindow(customerPoDate))) {
      return salesErrorResponse(req, ctx, "SO_MANUAL_DATE_OUTSIDE_ALLOWED_WINDOW", 400, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE);
    }
    if (!DISPATCH_TYPES.has(dispatchType)) return salesErrorResponse(req, ctx, "SO_DISPATCH_TYPE_INVALID", 400, "A valid dispatch_type is required.");
    if (materialTypes.length === 0 || materialTypes.some((t) => !LINE_MATERIAL_TYPES.has(t))) {
      return salesErrorResponse(req, ctx, "SO_MATERIAL_TYPES_INVALID", 400, "At least one valid Material Type must be selected.");
    }
    if (!isExcelUpload && lines.length === 0) {
      return salesErrorResponse(req, ctx, "SO_LINES_REQUIRED", 400, "At least one item line is required.");
    }

    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return salesErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    if (!(await canMaintainSo01Create(ctx, companyId))) {
      return salesErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Create-SO access at this company.");
    }

    const { data: company, error: companyError } = await serviceRoleClient
      .schema("erp_master").from("companies").select("state_name").eq("id", companyId).maybeSingle();
    if (companyError || !company) return salesErrorResponse(req, ctx, "SO_COMPANY_LOOKUP_FAILED", 500, "Unable to load company for GST derivation.");
    const companyStateName = toTrimmedString((company as JsonRecord).state_name) || null;

    if (dispatchType === "INDEPENDENT_PARTY" || dispatchType === "INDEPENDENT_PARTY_ASIAN_BILLED") {
      const customerId = toTrimmedString(body.customer_id);
      if (customerId) await assertCustomerMappedToCompany(customerId, companyId);
    }

    let resolved: ResolvedBillToShipTo;
    try {
      resolved = await resolveBillToShipTo(body, dispatchType);
    } catch (resolveError) {
      const code = resolveError instanceof Error ? resolveError.message : "SO_BILL_TO_RESOLUTION_FAILED";
      return salesErrorResponse(req, ctx, code, 400, code);
    }

    if (resolved.shipTo) {
      const shipToValidationError = validateResolvedShipTo(resolved.shipTo);
      if (shipToValidationError) {
        return salesErrorResponse(req, ctx, shipToValidationError, 400, "Ship-To details are incomplete.");
      }
    }

    // §141 — Vendor Code is mandatory exactly when this SO carries FG/SFG
    // AND its resolved Bill-To is Asian Paints (bill_to_type != CUSTOMER --
    // the only branch that is NOT Asian Paints is plain INDEPENDENT_PARTY).
    // One SO never mixes two vendor codes, so this is a header field,
    // validated once here rather than per line.
    const vendorCodeRequired = (materialTypes.includes("FG") || materialTypes.includes("SFG"))
      && resolved.billToType !== "CUSTOMER";
    const vendorCodeIdInput = toTrimmedString(body.vendor_code_id);
    let vendorCodeId: string | null = null;
    if (vendorCodeRequired) {
      if (!vendorCodeIdInput) {
        return salesErrorResponse(req, ctx, "SO_VENDOR_CODE_REQUIRED", 400,
          "Vendor Code is required for FG/SFG dispatch billed to Asian Paints.");
      }
      const { data: vendorCodeMap, error: vendorCodeMapError } = await serviceRoleClient
        .schema("erp_production").from("company_vendor_code_map")
        .select("id").eq("company_id", companyId).eq("vendor_code_id", vendorCodeIdInput).eq("active", true).maybeSingle();
      if (vendorCodeMapError) throw new Error("SO_VENDOR_CODE_LOOKUP_FAILED");
      if (!vendorCodeMap) {
        return salesErrorResponse(req, ctx, "SO_VENDOR_CODE_INVALID", 400,
          "Selected Vendor Code is not mapped to this company.");
      }
      vendorCodeId = vendorCodeIdInput;
    }

    const ibnRequired = resolveIbnRequired(dispatchType, body.ibn_required);
    const dispatchCategory = deriveDispatchCategory(materialTypes);
    const freightTerm = toUpperTrimmedString(body.freight_term) || null;
    const parsedRoundOffAmount = parseNullableNumber(body.round_off_amount);
    if (body.round_off_amount !== undefined && body.round_off_amount !== "" && parsedRoundOffAmount === null) {
      return salesErrorResponse(req, ctx, "SO_ROUND_OFF_INVALID", 400, "Round Off must be a valid number.");
    }
    const roundOffAmount = parsedRoundOffAmount ?? 0;

    const resolvedShipToOrBillState = resolved.shipTo?.ship_to_state ?? resolved.billToState ?? null;
    const linePayload: JsonRecord[] = [];
    const hsnWriteBacks: Array<{ materialId: string; hsnCode: string }> = [];
    for (let index = 0; index < lines.length; index += 1) {
      let prepared: Awaited<ReturnType<typeof prepareUnifiedSoLine>>;
      try {
        prepared = await prepareUnifiedSoLine(lines[index], index, materialTypes, companyStateName, resolvedShipToOrBillState);
      } catch (lineError) {
        const code = lineError instanceof Error ? lineError.message : "SO_LINE_INVALID";
        return salesErrorResponse(req, ctx, code, 400, `${code} (line ${index + 1}).`);
      }
      linePayload.push(prepared.payload);
      if (prepared.hsnWriteBack) hsnWriteBacks.push(prepared.hsnWriteBack);
    }
    const duplicateSo = await findDuplicateExternalSo(companyId, customerPoNumber);
    if (duplicateSo) return duplicateExternalSoResponse(req, ctx, duplicateSo);
    await persistMissingMaterialHsns(hsnWriteBacks);

    const soNumber = await generateProcurementDocNumber("SO");
    const { data: so, error: soError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sales_order")
      .insert({
        so_number: soNumber,
        so_date: soDate,
        company_id: companyId,
        customer_id: resolved.customerId,
        customer_po_number: customerPoNumber,
        customer_po_date: customerPoDate,
        dispatch_type: dispatchType,
        ibn_required: ibnRequired,
        dispatch_category: dispatchCategory,
        material_types: materialTypes,
        vendor_code_id: vendorCodeId,
        freight_term: freightTerm,
        round_off_amount: roundOffAmount,
        status: isExcelUpload ? "DRAFT" : "CREATED",
        is_excel_upload: isExcelUpload,
        is_dd_dispatch: isDdDispatch,
        excel_uploaded: false,
        payment_term_id: toTrimmedString(body.payment_term_id) || null,
        bill_to_type: resolved.billToType,
        bill_to_parent_company_id: resolved.billToParentCompanyId,
        bill_to_depot_code_id: resolved.billToDepotCodeId,
        bill_to_vdc_id: resolved.billToVdcId,
        bill_to_name: resolved.billToName,
        bill_to_address: resolved.billToAddress,
        bill_to_state: resolved.billToState,
        bill_to_gst_number: resolved.billToGstNumber,
        billing_to_depot: resolved.billingToDepot,
        // Direct SOs resolve their final customer/Ship-To on SO Map. Until
        // then they are explicitly not the same as a header customer.
        ship_to_same_as_customer: resolved.shipTo?.ship_to_same_as_customer ?? false,
        ship_to_type: resolved.shipTo?.ship_to_type ?? null,
        ship_to_gst_number: resolved.shipTo?.ship_to_gst_number ?? null,
        ship_to_name: resolved.shipTo?.ship_to_name ?? null,
        ship_to_address: resolved.shipTo?.ship_to_address ?? null,
        ship_to_state: resolved.shipTo?.ship_to_state ?? null,
        delivery_address: resolved.shipTo?.delivery_address ?? null,
        remarks: toTrimmedString(body.remarks) || null,
        created_by: ctx.auth_user_id,
      })
      .select("*")
      .single();

    if (soError || !so) {
      console.error("[createSalesOrderUnifiedHandler] sales order insert failed", {
        request_id: ctx.request_id,
        error: soError,
      });
      const racedSo = duplicateExternalSoFromDbError(soError);
      if (racedSo) return duplicateExternalSoResponse(req, ctx, racedSo);
      return salesErrorResponse(req, ctx, "SO_CREATE_FAILED", 500, "Unable to create sales order.");
    }

    const lineInsertPayload = linePayload.map((line) => ({ ...line, so_id: so.id }));
    // Excel Upload creates the SO with zero lines by design — nothing to insert yet.
    const { error: lineError } = lineInsertPayload.length === 0
      ? { error: null }
      : await serviceRoleClient
        .schema("erp_procurement")
        .from("sales_order_line")
        .insert(lineInsertPayload);

    if (lineError) {
      console.error("[createSalesOrderUnifiedHandler] sales order line insert failed", {
        request_id: ctx.request_id,
        error: lineError,
      });
      return salesErrorResponse(req, ctx, "SO_LINE_CREATE_FAILED", 500, "Unable to create sales order lines.");
    }

    return okResponse(await hydrateSo(String(so.id), ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_CREATE_FAILED";
    const status = code === "MATERIAL_NOT_FOUND" ? 404
      : code === "COMPANY_SCOPE_VIOLATION" ? 403
      : code === "CUSTOMER_NOT_MAPPED_TO_COMPANY" ? 422
      : code.startsWith("SO_") ? 400
      : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}

// §4.2 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) — "Draft SO and Excel Upload" list:
// every is_excel_upload=true SO still in DRAFT. Reuses PROC_SO_LIST/VIEW (no
// new ACL resource) — same company-scope + display-enrichment conventions as
// listSOsHandler above, trimmed to just this list's own columns.
export async function listDraftExcelUploadSalesOrdersHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = await getCompanyScope(ctx, url.searchParams.get("company_id") ?? undefined);

    let query = serviceRoleClient
      .schema("erp_procurement")
      .from("sales_order")
      .select("*")
      .eq("is_excel_upload", true)
      .eq("status", "DRAFT")
      .order("created_at", { ascending: false });
    if (companyId) query = query.eq("company_id", companyId);

    const { data, error } = await query;
    if (error) return salesErrorResponse(req, ctx, "SO_DRAFT_LIST_FAILED", 500, "Unable to list draft sales orders.");

    const rows = (data ?? []) as JsonRecord[];
    const soIds = rows.map((row) => toTrimmedString(row.id)).filter(Boolean);
    const vendorCodeIds = [...new Set(rows.map((row) => toTrimmedString(row.vendor_code_id)).filter(Boolean))];
    const parentCompanyIds = [...new Set(rows.map((row) => toTrimmedString(row.bill_to_parent_company_id)).filter(Boolean))];
    const depotCodeIds = [...new Set(rows.flatMap((row) => [
      toTrimmedString(row.bill_to_vdc_id),
      toTrimmedString(row.bill_to_depot_code_id),
    ]).filter(Boolean))];

    const [lineAggResp, vendorResp, parentResp, depotResp] = await Promise.all([
      soIds.length
        ? serviceRoleClient.schema("erp_procurement").from("sales_order_line")
          .select("so_id, pack_qty").in("so_id", soIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
      vendorCodeIds.length
        ? serviceRoleClient.schema("erp_production").from("vendor_code_master")
          .select("id, vendor_code, description").in("id", vendorCodeIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
      parentCompanyIds.length
        ? serviceRoleClient.schema("erp_master").from("fg_parent_company").select("id, company_name").in("id", parentCompanyIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
      depotCodeIds.length
        ? serviceRoleClient.schema("erp_master").from("fg_depot_code").select("id, code, description, dispatch_type").in("id", depotCodeIds)
        : Promise.resolve({ data: [] as JsonRecord[], error: null }),
    ]);
    if (lineAggResp.error) return salesErrorResponse(req, ctx, "SO_DRAFT_LIST_LINE_LOOKUP_FAILED", 500, "Unable to load draft SO item counts.");
    if (vendorResp.error || parentResp.error || depotResp.error) {
      return salesErrorResponse(req, ctx, "SO_DRAFT_LIST_DISPLAY_LOOKUP_FAILED", 500, "Unable to load draft SO register details.");
    }

    const itemCountBySoId = new Map<string, number>();
    const packQtyBySoId = new Map<string, number>();
    for (const line of (lineAggResp.data ?? []) as JsonRecord[]) {
      const soId = toTrimmedString(line.so_id);
      if (!soId) continue;
      itemCountBySoId.set(soId, (itemCountBySoId.get(soId) ?? 0) + 1);
      packQtyBySoId.set(soId, (packQtyBySoId.get(soId) ?? 0) + (parseNullableNumber(line.pack_qty) ?? 0));
    }
    const vendorMap = new Map(((vendorResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
    const parentMap = new Map(((parentResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));
    const depotMap = new Map(((depotResp.data ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.id), row]));

    const items = rows.map((row) => {
      const vendor = vendorMap.get(toTrimmedString(row.vendor_code_id));
      const parent = parentMap.get(toTrimmedString(row.bill_to_parent_company_id));
      const depot = depotMap.get(toTrimmedString(row.bill_to_vdc_id)) ?? depotMap.get(toTrimmedString(row.bill_to_depot_code_id));
      const soId = toTrimmedString(row.id);
      return {
        ...row,
        vendor_code_display: vendor ? `${toTrimmedString(vendor.vendor_code)}${vendor.description ? ` — ${toTrimmedString(vendor.description)}` : ""}` : null,
        parent_company_display: toTrimmedString(parent?.company_name) || toTrimmedString(row.bill_to_name) || null,
        depot_code_display: depot ? [toTrimmedString(depot.code), toTrimmedString(depot.description)].filter(Boolean).join(" - ") : null,
        total_items: itemCountBySoId.get(soId) ?? 0,
        total_packs: Number((packQtyBySoId.get(soId) ?? 0).toFixed(4)),
      };
    });

    return okResponse({ items, total: items.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_DRAFT_LIST_FAILED";
    return salesErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

type ExcelUploadRowInput = {
  row_key: string;
  so_number: string;
  external_so_number: string;
  fg_type: string;
  sku: string;
  hsn_code: string;
  pack_qty: unknown;
  rate: unknown;
  rate_basis: string;
  gst_treatment: string;
  gst_rate: unknown;
};

// §4.4 — resolves a raw uploaded row against its target SO (stale-SO-number
// check) and, when the SO is still valid, against the FG SKU master (via
// resolveFgSkuExactMatch), then computes the exact same taxable/GST preview
// prepareUnifiedSoLine() uses so this drawer's numbers never disagree with
// what Submit will actually save. Pure computation — no DB reads of its own
// beyond what the caller already loaded; never writes anything.
function buildExcelUploadRowPreview(
  row: ExcelUploadRowInput,
  so: JsonRecord | undefined,
  skipReason: string | null,
  resolvedMaterial: JsonRecord | null,
  ac05Rate: number | null,
  companyStateName: string | null,
): JsonRecord {
  const fgType = toUpperTrimmedString(row.fg_type);
  const rate = parseNullableNumber(row.rate) ?? 0;
  const packQty = parseNullableNumber(row.pack_qty) ?? 0;
  const gstTreatment = toUpperTrimmedString(row.gst_treatment) || "EXCLUSIVE";
  const gstRate = parseNullableNumber(row.gst_rate) ?? 0;
  const rateBasis = toUpperTrimmedString(row.rate_basis) || "BASE_UOM";

  const perPackQty = resolvedMaterial ? parseNullableNumber(resolvedMaterial.per_pack_qty) : null;
  const baseQty = perPackQty ? Number((packQty * perPackQty).toFixed(6)) : 0;
  const hsnCode = resolvedMaterial ? (toTrimmedString(resolvedMaterial.hsn_code) || toTrimmedString(row.hsn_code) || null)
    : (toTrimmedString(row.hsn_code) || null);
  const documentName = resolvedMaterial
    ? (toTrimmedString(resolvedMaterial.document_name) || toTrimmedString(resolvedMaterial.material_name) || null)
    : (toTrimmedString(row.sku) || null);

  const soShipOrBillState = so ? (toTrimmedString(so.ship_to_state) || toTrimmedString(so.bill_to_state) || null) : null;
  const gstType = skipReason ? null : deriveSalesInvoiceGstType(companyStateName, soShipOrBillState);
  const qtyForAmount = rateBasis === "PACK_UOM" ? packQty : baseQty;
  const grossOrNetValue = resolvedMaterial ? Number((rate * qtyForAmount).toFixed(4)) : 0;
  const taxableValue = gstTreatment === "INCLUSIVE" ? Number((grossOrNetValue / (1 + gstRate / 100)).toFixed(4)) : grossOrNetValue;
  const gstAmount = Number((taxableValue * gstRate / 100).toFixed(4));
  const cgstAmount = gstType === "CGST_SGST" ? Number((gstAmount / 2).toFixed(4)) : 0;
  const sgstAmount = gstType === "CGST_SGST" ? Number((gstAmount / 2).toFixed(4)) : 0;
  const igstAmount = gstType === "IGST" ? gstAmount : 0;

  return {
    row_key: row.row_key,
    so_id: so ? toTrimmedString(so.id) : null,
    so_number: toTrimmedString(row.so_number),
    external_so_number: toTrimmedString(row.external_so_number),
    fg_type: fgType,
    sku: toTrimmedString(row.sku),
    material_id: resolvedMaterial ? toTrimmedString(resolvedMaterial.id) : null,
    manual_sku_name: resolvedMaterial ? null : (toTrimmedString(row.sku) || null),
    document_name: documentName,
    pack_uom_code: resolvedMaterial ? (toTrimmedString(resolvedMaterial.pack_uom_code) || null) : null,
    base_uom_code: resolvedMaterial ? (toTrimmedString(resolvedMaterial.base_uom_code) || null) : null,
    pack_qty: packQty,
    per_pack_qty: perPackQty,
    base_qty: baseQty,
    hsn_code: hsnCode,
    rate,
    rate_basis: rateBasis,
    gst_treatment: gstTreatment,
    gst_rate: gstRate,
    ac05_rate: ac05Rate,
    ac05_rate_match: ac05Rate == null ? null : Math.abs(ac05Rate - rate) < 0.0001,
    taxable_value: taxableValue,
    gst_amount: gstAmount,
    cgst_amount: cgstAmount,
    sgst_amount: sgstAmount,
    igst_amount: igstAmount,
    total_value: Number((taxableValue + gstAmount).toFixed(4)),
    skip_reason: skipReason,
    is_duplicate: false,
  };
}

async function resolveAc05RateForMaterial(
  companyId: string,
  vendorCodeId: string | null,
  materialId: string,
  soDate: string,
): Promise<number | null> {
  if (!vendorCodeId) return null;
  const { data: map, error: mapError } = await serviceRoleClient
    .schema("erp_production").from("company_vendor_code_map")
    .select("id").eq("company_id", companyId).eq("vendor_code_id", vendorCodeId).eq("active", true).maybeSingle();
  if (mapError || !map?.id) return null;
  const { data, error } = await serviceRoleClient
    .schema("erp_production").from("ac05_mts_sku_rate")
    .select("rate_per_outer_uom, effective_date")
    .eq("company_id", companyId).eq("company_vendor_code_map_id", toTrimmedString(map.id)).eq("sku_material_id", materialId)
    .lte("effective_date", soDate).order("effective_date", { ascending: false }).limit(1).maybeSingle();
  if (error || !data) return null;
  return parseNullableNumber(data.rate_per_outer_uom);
}

// §4.4 — stateless preview/validate, no writes. Resolves each row's SO
// (stale-SO-number check per the locked rule), SKU (exact-match resolver),
// AC05 rate cross-check, and the same GST/amount math Submit will use, then
// flags duplicates (Vendor Code + SKU + Qty + Rate) across the whole batch.
export async function reviewExcelUploadBatchHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    const companyId = await getCompanyScope(ctx, toTrimmedString(body.company_id));
    if (!companyId) return salesErrorResponse(req, ctx, "SO_CREATE_INVALID", 400, "company_id is required.");
    const rows = Array.isArray(body.rows) ? (body.rows as ExcelUploadRowInput[]) : [];
    if (rows.length === 0) return salesErrorResponse(req, ctx, "SO_EXCEL_ROWS_REQUIRED", 400, "At least one row is required.");

    const { data: company, error: companyError } = await serviceRoleClient
      .schema("erp_master").from("companies").select("state_name").eq("id", companyId).maybeSingle();
    if (companyError || !company) return salesErrorResponse(req, ctx, "SO_COMPANY_LOOKUP_FAILED", 500, "Unable to load company for GST derivation.");
    const companyStateName = toTrimmedString((company as JsonRecord).state_name) || null;

    const soNumbers = [...new Set(rows.map((row) => toTrimmedString(row.so_number)).filter(Boolean))];
    const { data: soRows, error: soError } = soNumbers.length
      ? await serviceRoleClient.schema("erp_procurement").from("sales_order")
        .select("id, so_number, so_date, status, is_excel_upload, company_id, vendor_code_id, ship_to_state, bill_to_state")
        .eq("company_id", companyId).in("so_number", soNumbers)
      : { data: [], error: null };
    if (soError) return salesErrorResponse(req, ctx, "SO_EXCEL_SO_LOOKUP_FAILED", 500, "Unable to look up SO numbers.");
    const soByNumber = new Map(((soRows ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.so_number), row]));

    const previews: JsonRecord[] = [];
    for (const row of rows) {
      const so = soByNumber.get(toTrimmedString(row.so_number));
      let skipReason: string | null = null;
      if (!so) {
        skipReason = "SO not found — skipped";
      } else if (toUpperTrimmedString(so.status) !== "DRAFT" || !so.is_excel_upload) {
        skipReason = "SO already confirmed — skipped";
      }

      let resolvedMaterial: JsonRecord | null = null;
      let ac05Rate: number | null = null;
      if (!skipReason && so) {
        resolvedMaterial = await resolveFgSkuExactMatch(
          ctx, companyId, toUpperTrimmedString(row.fg_type), toTrimmedString(row.sku), toTrimmedString(so.vendor_code_id),
        );
        if (resolvedMaterial) {
          ac05Rate = await resolveAc05RateForMaterial(
            companyId, toTrimmedString(so.vendor_code_id) || null, toTrimmedString(resolvedMaterial.id), toTrimmedString(so.so_date),
          );
        }
      }

      previews.push(buildExcelUploadRowPreview(row, so, skipReason, resolvedMaterial, ac05Rate, companyStateName));
    }

    // Duplicate detection: SO + Vendor Code (from the row's own resolved SO) + SKU + Qty + Rate. The SO number is part
    // of the key: the same SKU / qty / rate on two different SOs (e.g. two customer orders) is two real lines, not a repeat.
    const dupCounts = new Map<string, number>();
    for (const preview of previews) {
      if (preview.skip_reason) continue;
      const so = soByNumber.get(toTrimmedString(preview.so_number));
      const key = [toTrimmedString(preview.so_number), toTrimmedString(so?.vendor_code_id), toTrimmedString(preview.sku).toUpperCase(),
        preview.pack_qty, preview.rate].join("|");
      dupCounts.set(key, (dupCounts.get(key) ?? 0) + 1);
    }
    for (const preview of previews) {
      if (preview.skip_reason) continue;
      const so = soByNumber.get(toTrimmedString(preview.so_number));
      const key = [toTrimmedString(preview.so_number), toTrimmedString(so?.vendor_code_id), toTrimmedString(preview.sku).toUpperCase(),
        preview.pack_qty, preview.rate].join("|");
      preview.is_duplicate = (dupCounts.get(key) ?? 0) > 1;
    }

    return okResponse({ rows: previews }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_EXCEL_REVIEW_FAILED";
    return salesErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

// §4.4 — Submit. Re-resolves everything server-side (never trusts the
// client's review snapshot as-is — SO status, SKU match, and AC05 rate can
// all have changed between Review and Submit), groups surviving rows by
// their SO, and inserts them the same way updateSalesOrderUnifiedHandler's
// own "new lines" branch does (prepareUnifiedSoLine + continuing
// line_number) — so a submitted Excel line is indistinguishable from one
// added by hand. A row that fails prepareUnifiedSoLine's own validation
// (e.g. MTO/HPS needing a Costing Rate Month the template never collects)
// is skipped with its reason rather than failing the whole SO — §4.4's
// "skip, don't block the rest" principle extended to this edge case.
export async function submitExcelUploadBatchHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    const companyId = await getCompanyScope(ctx, toTrimmedString(body.company_id));
    if (!companyId) return salesErrorResponse(req, ctx, "SO_CREATE_INVALID", 400, "company_id is required.");
    const rows = Array.isArray(body.rows) ? (body.rows as ExcelUploadRowInput[]) : [];
    if (rows.length === 0) return salesErrorResponse(req, ctx, "SO_EXCEL_ROWS_REQUIRED", 400, "At least one row is required.");

    if (!(await canMaintainSo01Create(ctx, companyId, "WRITE"))) {
      return salesErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Create-SO access at this company.");
    }

    const soNumbers = [...new Set(rows.map((row) => toTrimmedString(row.so_number)).filter(Boolean))];
    const { data: soRows, error: soError } = soNumbers.length
      ? await serviceRoleClient.schema("erp_procurement").from("sales_order")
        .select("id, so_number, so_date, status, is_excel_upload, company_id, material_types, vendor_code_id, ship_to_state, bill_to_state")
        .eq("company_id", companyId).in("so_number", soNumbers)
      : { data: [], error: null };
    if (soError) return salesErrorResponse(req, ctx, "SO_EXCEL_SO_LOOKUP_FAILED", 500, "Unable to look up SO numbers.");
    const soByNumber = new Map(((soRows ?? []) as JsonRecord[]).map((row) => [toTrimmedString(row.so_number), row]));
    const soIds = [...new Set(((soRows ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.id)).filter(Boolean))];

    const { data: existingLines, error: existingLinesError } = soIds.length
      ? await serviceRoleClient.schema("erp_procurement").from("sales_order_line")
        .select("so_id, line_number").in("so_id", soIds)
      : { data: [], error: null };
    if (existingLinesError) return salesErrorResponse(req, ctx, "SO_EXCEL_LINE_LOOKUP_FAILED", 500, "Unable to load existing SO lines.");
    const maxLineNumberBySoId = new Map<string, number>();
    for (const line of (existingLines ?? []) as JsonRecord[]) {
      const soId = toTrimmedString(line.so_id);
      maxLineNumberBySoId.set(soId, Math.max(maxLineNumberBySoId.get(soId) ?? 0, Number(line.line_number ?? 0)));
    }

    const { data: company, error: companyError } = await serviceRoleClient
      .schema("erp_master").from("companies").select("state_name").eq("id", companyId).maybeSingle();
    if (companyError || !company) return salesErrorResponse(req, ctx, "SO_COMPANY_LOOKUP_FAILED", 500, "Unable to load company for GST derivation.");
    const companyStateName = toTrimmedString((company as JsonRecord).state_name) || null;

    const rowResults: JsonRecord[] = [];
    const hsnWriteBacks: Array<{ materialId: string; hsnCode: string }> = [];
    const preparedSubmissionLines: JsonRecord[] = [];
    const hsnWriteBackByRowKey = new Map<string, { materialId: string; hsnCode: string }>();
    const touchedSoIds = new Set<string>();

    for (const row of rows) {
      const so = soByNumber.get(toTrimmedString(row.so_number));
      if (!so) {
        rowResults.push({ row_key: row.row_key, skipped: true, reason: "SO not found — skipped" });
        continue;
      }
      if (toUpperTrimmedString(so.status) !== "DRAFT" || !so.is_excel_upload) {
        rowResults.push({ row_key: row.row_key, skipped: true, reason: "SO already confirmed — skipped" });
        continue;
      }
      const soId = toTrimmedString(so.id);
      const fgType = toUpperTrimmedString(row.fg_type);
      const resolvedMaterial = await resolveFgSkuExactMatch(
        ctx, companyId, fgType, toTrimmedString(row.sku), toTrimmedString(so.vendor_code_id),
      );
      if (!resolvedMaterial) {
        rowResults.push({ row_key: row.row_key, so_id: soId, skipped: true, reason: "SKU not resolved — add manually in Enter SO" });
        continue;
      }

      const materialTypes = Array.isArray(so.material_types) ? (so.material_types as string[]) : ["FG"];
      const resolvedShipToOrBillState = toTrimmedString(so.ship_to_state) || toTrimmedString(so.bill_to_state) || null;
      const lineInput: JsonRecord = {
        line_material_type: "FG",
        material_id: toTrimmedString(resolvedMaterial.id),
        fg_type: fgType,
        pack_qty: row.pack_qty,
        per_pack_qty: resolvedMaterial.per_pack_qty,
        // sales_order_line.uom_code is NOT NULL; prepareUnifiedSoLine() has no
        // fallback of its own (unlike the older direct-create path, which
        // falls back to material.base_uom_code) -- it was always the
        // caller's job to supply this. The Excel-upload path never did,
        // so every bulk insert hit the NOT NULL constraint and the whole
        // batch 500'd with no visible cause (lineInsertError is never
        // logged). resolvedMaterial.base_uom_code is the same field the
        // review preview (buildExcelUploadRowPreview) already resolves and
        // displays -- just never carried through to the actual insert.
        // Found live 2026-10-08.
        uom_code: toTrimmedString(resolvedMaterial.base_uom_code) || null,
        // Same gap as uom_code just above (and same fix): resolvedMaterial
        // already carries this (used by the review preview), it just never
        // made it into the actual insert payload. Found live 2026-10-08.
        pack_uom_code: toTrimmedString(resolvedMaterial.pack_uom_code) || null,
        rate: row.rate,
        rate_basis: row.rate_basis,
        gst_treatment: row.gst_treatment,
        gst_rate: row.gst_rate,
        hsn_code: toTrimmedString(row.hsn_code) || toTrimmedString(resolvedMaterial.hsn_code) || null,
      };
      const nextLineNumber = (maxLineNumberBySoId.get(soId) ?? 0) + 1;
      try {
        const prepared = await prepareUnifiedSoLine(lineInput, nextLineNumber - 1, materialTypes, companyStateName, resolvedShipToOrBillState);
        const preparedPayload = { ...prepared.payload, so_id: soId };
        // The database wrapper owns the final line number under an SO row
        // lock. Do not include its provisional preview number in the business
        // identity: another valid manual line can be added between preview and
        // submit without turning this same workbook row into a new business
        // transaction.
        const canonicalPayload = {
          ...preparedPayload,
          line_number: undefined,
          row_key: toTrimmedString(row.row_key),
        };
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(JSON.stringify(canonicalPayload)),
        );
        const submissionFingerprint = Array.from(new Uint8Array(digest))
          .map((part) => part.toString(16).padStart(2, "0")).join("");
        preparedSubmissionLines.push({
          ...preparedPayload,
          row_key: toTrimmedString(row.row_key),
          submission_fingerprint: submissionFingerprint,
        });
        if (prepared.hsnWriteBack && row.row_key) hsnWriteBackByRowKey.set(row.row_key, prepared.hsnWriteBack);
        maxLineNumberBySoId.set(soId, nextLineNumber);
        rowResults.push({ row_key: row.row_key, so_id: soId, skipped: false });
      } catch (lineError) {
        const code = lineError instanceof Error ? lineError.message : "SO_LINE_INVALID";
        rowResults.push({ row_key: row.row_key, so_id: soId, skipped: true, reason: `${code} — add manually in Enter SO` });
      }
    }

    if (preparedSubmissionLines.length > 0) {
      const { data: savedRows, error: lineSaveError } = await serviceRoleClient
        .schema("erp_procurement").rpc("save_sales_order_excel_lines_atomic", {
          p_company_id: companyId,
          p_actor: ctx.auth_user_id,
          p_lines: preparedSubmissionLines,
        });
      if (lineSaveError || !Array.isArray(savedRows)) {
        console.error("SO_EXCEL_LINE_INSERT_FAILED", { request_id: ctx.request_id, error: lineSaveError });
        return salesErrorResponse(req, ctx, "SO_EXCEL_LINE_INSERT_FAILED", 500, "Unable to save sales order lines.");
      }
      const savedByRowKey = new Map<string, JsonRecord>();
      for (const savedRow of savedRows as JsonRecord[]) savedByRowKey.set(toTrimmedString(savedRow.row_key), savedRow);
      for (const result of rowResults) {
        if (result.skipped) continue;
        const saved = savedByRowKey.get(toTrimmedString(result.row_key));
        if (!saved || toUpperTrimmedString(saved.status) === "FAILED") {
          result.skipped = true;
          result.reason = toTrimmedString(saved?.error_code) || "Unable to save this Excel row";
          continue;
        }
        touchedSoIds.add(toTrimmedString(result.so_id));
        const hsnWriteBack = hsnWriteBackByRowKey.get(toTrimmedString(result.row_key));
        if (hsnWriteBack) hsnWriteBacks.push(hsnWriteBack);
      }
      if (hsnWriteBacks.length > 0) await persistMissingMaterialHsns(hsnWriteBacks);
    }

    return okResponse({ rows: rowResults, updated_so_ids: [...touchedSoIds] }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_EXCEL_SUBMIT_FAILED";
    return salesErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

// ─── §133.10 — Edit / Cancel / Close SO (unified redesign) ─────────────────

async function fetchUnifiedSoWithLines(soId: string): Promise<{ so: JsonRecord; lines: JsonRecord[] }> {
  const { data: so, error: soError } = await serviceRoleClient
    .schema("erp_procurement").from("sales_order").select("*").eq("id", soId).maybeSingle();
  if (soError || !so) throw new Error("SO_NOT_FOUND");
  const { data: lines, error: lineError } = await serviceRoleClient
    .schema("erp_procurement").from("sales_order_line").select("*").eq("so_id", soId);
  if (lineError) throw new Error("SO_LINE_FETCH_FAILED");
  return { so: so as JsonRecord, lines: (lines ?? []) as JsonRecord[] };
}

async function fetchActiveMapAllocationsForSo(soId: string): Promise<JsonRecord[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement").from("sales_order_map_allocation")
    .select("*").eq("so_id", soId).eq("status", "ACTIVE");
  if (error) throw new Error("SO_MAP_ALLOCATION_FETCH_FAILED");
  return (data ?? []) as JsonRecord[];
}

// Real gap found live 2026-09-08 (business owner audit): cancelSalesOrderUnifiedHandler
// force-released every ACTIVE sales_order_map_allocation for this SO unconditionally --
// nothing checked whether a live (non-cancelled) DO already draws from one of this SO's
// own lines. Cancelling an SO that already has a real Delivery Order (possibly already
// dispatched/invoiced) would silently flip that live DO's own so_map_allocation_id
// reference to a RELEASED allocation. Same CANCELLED-exclusion convention as
// so_map.handlers.ts's hasDoForAllocation() and plan_feed.handlers.ts's
// getBlockingDeliveryOrdersForSoLines() -- a CANCELLED DO never blocks, any other DO does.
async function hasActiveDoForSoLines(soLineIds: string[]): Promise<boolean> {
  if (soLineIds.length === 0) return false;
  const { data, error } = await serviceRoleClient.schema("erp_procurement")
    .from("delivery_challan_line").select("id, delivery_challan!inner(status)")
    .in("so_line_id", soLineIds).neq("delivery_challan.status", "CANCELLED").limit(1);
  if (error) throw new Error("SO_CANCEL_DO_LOCK_LOOKUP_FAILED");
  return (data ?? []).length > 0;
}

// §136 (2026-09-03, business owner "professional standard" relock,
// supersedes §133.10's older per-field lock list) — Company/Dispatch Type/
// Material Types are NEVER read from body here (these decide the whole
// document's identity -- ACL scope, numbering, which line-type forms even
// apply -- Cancel + a new SO is the only path). Everything else is free
// UNTIL a line is Mapped in SO Map:
//   - Customer/Bill-To/Ship-To (incl. VDC/Parent Company/Depot) are
//     header-level, so they lock document-wide the moment ANY line carries
//     an ACTIVE SO Map allocation -- unmap every line to reopen them.
//   - Every other per-line field (material_id included, qty/rate/GST/HSN/
//     batch/declared stroke/costing month/round off/remarks/...) locks only
//     for THAT specific line once it is Mapped -- unmap just that line to
//     edit it again; the rest of the SO is unaffected. A Mapped line can
//     also never be removed outright.
//   - SO Date, Payment Term, Freight Term, Round Off, Customer PO
//     Number/Date, and adding brand-new lines are always free -- no
//     downstream commitment depends on them.
export async function updateSalesOrderUnifiedHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const soId = getIdFromPath(req);
    if (!soId) return salesErrorResponse(req, ctx, "SO_ID_MISSING", 400, "SO id required.");
    const body = await parseBody(req);
    const { so, lines } = await fetchUnifiedSoWithLines(soId);
    const soCompanyId = toTrimmedString(so.company_id);
    try {
      await assertCompanyScope(ctx, soCompanyId);
    } catch {
      return salesErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    if (!(await canMaintainSo01Create(ctx, soCompanyId, "EDIT"))) {
      return salesErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Edit-SO access at this company.");
    }
    if (["CANCELLED", "CLOSED"].includes(toUpperTrimmedString(so.status))) {
      return salesErrorResponse(req, ctx, "SO_EDIT_BLOCKED_TERMINAL_STATUS", 400, "This SO is Cancelled/Closed and cannot be edited.");
    }

    const allocations = await fetchActiveMapAllocationsForSo(soId);
    const mappedByLine = new Map<string, number>();
    for (const alloc of allocations) {
      const lineId = toTrimmedString(alloc.so_line_id);
      mappedByLine.set(lineId, (mappedByLine.get(lineId) ?? 0) + Number(alloc.allocated_qty ?? 0));
    }
    const hasAnyActiveMapping = allocations.length > 0;

    // Only a CHANGED number is checked (SOs already sharing one stay editable).
    // Checked here because lines are written before the header below.
    const externalKey = (value: unknown) => toTrimmedString(value).toUpperCase().replace(/^0+/, "");
    if (body.customer_po_number !== undefined && externalKey(body.customer_po_number) !== externalKey(so.customer_po_number)) {
      const duplicateSo = await findDuplicateExternalSo(soCompanyId, toTrimmedString(body.customer_po_number), soId);
      if (duplicateSo) return duplicateExternalSoResponse(req, ctx, duplicateSo);
    }

    const headerUpdate: JsonRecord = { last_updated_at: new Date().toISOString(), last_updated_by: ctx.auth_user_id };

    // Customer/Bill-To/Ship-To identity — header-level, so it locks
    // document-wide the moment any line is Mapped (not per-line).
    const identityKeysPresent = [
      "customer_id", "parent_company_id", "vdc_id", "depot_code_id", "bill_to_party",
      "no_inbound_sub_type", "asian_billed_choice", "asian_billed_vdc_dc_id",
      "ship_to_customer_address_id",
    ].some((key) => body[key] !== undefined);
    if (identityKeysPresent) {
      if (hasAnyActiveMapping) {
        return salesErrorResponse(req, ctx, "SO_HEADER_IDENTITY_LOCKED", 409,
          "Customer/Bill-To/Ship-To is locked — at least one line is Mapped in SO Map. Unmap every line first.");
      }
      const dispatchType = toUpperTrimmedString(so.dispatch_type);
      if (dispatchType === "INDEPENDENT_PARTY" || dispatchType === "INDEPENDENT_PARTY_ASIAN_BILLED") {
        const customerId = toTrimmedString(body.customer_id);
        if (customerId) await assertCustomerMappedToCompany(customerId, soCompanyId);
      }
      let resolved: ResolvedBillToShipTo;
      try {
        resolved = await resolveBillToShipTo(body, dispatchType);
      } catch (resolveError) {
        const code = resolveError instanceof Error ? resolveError.message : "SO_BILL_TO_RESOLUTION_FAILED";
        return salesErrorResponse(req, ctx, code, 400, code);
      }
      if (resolved.shipTo) {
        const shipToValidationError = validateResolvedShipTo(resolved.shipTo);
        if (shipToValidationError) {
          return salesErrorResponse(req, ctx, shipToValidationError, 400, "Ship-To details are incomplete.");
        }
      }
      headerUpdate.customer_id = resolved.customerId;
      headerUpdate.bill_to_type = resolved.billToType;
      headerUpdate.bill_to_parent_company_id = resolved.billToParentCompanyId;
      headerUpdate.bill_to_depot_code_id = resolved.billToDepotCodeId;
      headerUpdate.bill_to_vdc_id = resolved.billToVdcId;
      headerUpdate.bill_to_name = resolved.billToName;
      headerUpdate.bill_to_address = resolved.billToAddress;
      headerUpdate.bill_to_state = resolved.billToState;
      headerUpdate.bill_to_gst_number = resolved.billToGstNumber;
      headerUpdate.billing_to_depot = resolved.billingToDepot;
      headerUpdate.ship_to_same_as_customer = resolved.shipTo?.ship_to_same_as_customer ?? false;
      headerUpdate.ship_to_type = resolved.shipTo?.ship_to_type ?? null;
      headerUpdate.ship_to_gst_number = resolved.shipTo?.ship_to_gst_number ?? null;
      headerUpdate.ship_to_name = resolved.shipTo?.ship_to_name ?? null;
      headerUpdate.ship_to_address = resolved.shipTo?.ship_to_address ?? null;
      headerUpdate.ship_to_state = resolved.shipTo?.ship_to_state ?? null;
      headerUpdate.delivery_address = resolved.shipTo?.delivery_address ?? null;
    }

    // §141 — Vendor Code correction window. Same lock as the rest of the
    // commercial-identity group above (locks the moment any line is
    // Mapped), but handled independently of identityKeysPresent/
    // resolveBillToShipTo() -- correcting just the Vendor Code should not
    // require resending the whole Bill-To/Ship-To payload. dispatch_type
    // and material_types are never editable on this SO (see the header-
    // fields comment below), so whether a Vendor Code is required at all is
    // fixed for this SO's entire lifetime; only WHICH code can be corrected.
    if (body.vendor_code_id !== undefined) {
      if (hasAnyActiveMapping) {
        return salesErrorResponse(req, ctx, "SO_HEADER_IDENTITY_LOCKED", 409,
          "Vendor Code is locked — at least one line is Mapped in SO Map. Unmap every line first.");
      }
      const materialTypesForVendorCode = Array.isArray(so.material_types) ? (so.material_types as string[]) : [];
      const dispatchTypeForVendorCode = toUpperTrimmedString(so.dispatch_type);
      const vendorCodeRequired = (materialTypesForVendorCode.includes("FG") || materialTypesForVendorCode.includes("SFG"))
        && dispatchTypeForVendorCode !== "INDEPENDENT_PARTY";
      const vendorCodeIdInput = toTrimmedString(body.vendor_code_id);
      if (vendorCodeRequired) {
        if (!vendorCodeIdInput) {
          return salesErrorResponse(req, ctx, "SO_VENDOR_CODE_REQUIRED", 400,
            "Vendor Code is required for FG/SFG dispatch billed to Asian Paints.");
        }
        const { data: vendorCodeMap, error: vendorCodeMapError } = await serviceRoleClient
          .schema("erp_production").from("company_vendor_code_map")
          .select("id").eq("company_id", soCompanyId).eq("vendor_code_id", vendorCodeIdInput).eq("active", true).maybeSingle();
        if (vendorCodeMapError) throw new Error("SO_VENDOR_CODE_LOOKUP_FAILED");
        if (!vendorCodeMap) {
          return salesErrorResponse(req, ctx, "SO_VENDOR_CODE_INVALID", 400,
            "Selected Vendor Code is not mapped to this company.");
        }
        headerUpdate.vendor_code_id = vendorCodeIdInput;
      } else {
        headerUpdate.vendor_code_id = null;
      }
    }

    // Line GST needs the EFFECTIVE Ship-To/Bill-To state -- the freshly
    // resolved one if identity was touched this same request, else the SO's
    // own already-stored value.
    const effectiveShipToOrBillState = identityKeysPresent
      ? (toTrimmedString(headerUpdate.ship_to_state as string | null) || toTrimmedString(headerUpdate.bill_to_state as string | null) || null)
      : (toTrimmedString(so.ship_to_state) || toTrimmedString(so.bill_to_state) || null);

    // §Q-so-edit-2026-09-30 (business owner, found live in prod CMP006) — a
    // caller that edits ONLY header/identity fields (e.g. SODetailPage.jsx's
    // handleSaveIdentity(), which posts buildIdentityPayload() with no
    // "lines" key at all) never intends to touch lines. §133.10's own fix
    // below ("unmapped lines missing from the submitted set are deleted")
    // could not tell "lines omitted -- leave them alone" apart from "lines
    // explicitly sent as []" -- both produced an empty submittedLines/
    // submittedIds, so every unmapped line on the SO was silently deleted.
    // Confirmed live: SO 9000000427/9000000428 (CMP006) each lost all of
    // their (unmapped) lines the moment their Bill-To was corrected via this
    // exact identity-only path. linesKeyPresent gates every line mutation
    // (removal-block check, delete, and the new-line insert further below)
    // so an identity-only PUT can never touch a line it was never shown.
    const linesKeyPresent = Object.prototype.hasOwnProperty.call(body, "lines");
    const submittedLines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];
    const submittedIds = new Set(submittedLines.map((line) => toTrimmedString(line.id)).filter(Boolean));

    // A Mapped line missing from the submitted set = an attempted removal.
    if (linesKeyPresent) {
      for (const line of lines) {
        const lineId = toTrimmedString(line.id);
        const mappedQty = mappedByLine.get(lineId) ?? 0;
        if (mappedQty > QTY_TOL_SO_EDIT && !submittedIds.has(lineId)) {
          return salesErrorResponse(req, ctx, "SO_EDIT_MAPPED_LINE_REMOVAL_BLOCKED", 422,
            `Line is already Mapped (qty ${mappedQty}) — unmap it in SO Map first before removing it.`);
        }
      }
    }

    const existingLineMap = new Map(lines.map((line) => [toTrimmedString(line.id), line]));
    const materialTypes = Array.isArray(so.material_types) ? (so.material_types as string[]) : [];
    let companyStateName: string | null = null;
    if (submittedLines.length > 0) {
      const { data: company, error: companyError } = await serviceRoleClient
        .schema("erp_master").from("companies").select("state_name").eq("id", soCompanyId).maybeSingle();
      if (companyError || !company) return salesErrorResponse(req, ctx, "SO_COMPANY_LOOKUP_FAILED", 500, "Unable to load company for GST derivation.");
      companyStateName = toTrimmedString((company as JsonRecord).state_name) || null;
    }
    const hsnWriteBacks: Array<{ materialId: string; hsnCode: string }> = [];

    // Existing, unmapped lines — fully editable (material_id included, same
    // prepareUnifiedSoLine() Create uses, so GST/total_value always
    // recompute correctly). A Mapped line is skipped here regardless of what
    // was submitted for it — the UI never offers inputs for one, so nothing
    // meaningful should ever differ; this is a safety net, not the primary
    // gate. line_material_type is always forced back to its existing value —
    // that composition is set once at Create and never changes per line.
    for (const submitted of submittedLines) {
      const lineId = toTrimmedString(submitted.id);
      if (!lineId) continue;
      const existingLine = existingLineMap.get(lineId);
      if (!existingLine) continue;
      const mappedQty = mappedByLine.get(lineId) ?? 0;
      if (mappedQty > QTY_TOL_SO_EDIT) continue;

      const merged: JsonRecord = { ...existingLine, ...submitted, line_material_type: existingLine.line_material_type };
      let prepared: Awaited<ReturnType<typeof prepareUnifiedSoLine>>;
      try {
        prepared = await prepareUnifiedSoLine(
          merged,
          Number(existingLine.line_number ?? 1) - 1,
          materialTypes,
          companyStateName,
          effectiveShipToOrBillState,
        );
      } catch (lineError) {
        const code = lineError instanceof Error ? lineError.message : "SO_LINE_INVALID";
        return salesErrorResponse(req, ctx, code, 400, `${code} (line ${existingLine.line_number}).`);
      }
      if (prepared.hsnWriteBack) hsnWriteBacks.push(prepared.hsnWriteBack);
      const { error: updateError } = await serviceRoleClient
        .schema("erp_procurement").from("sales_order_line")
        .update({ ...prepared.payload, last_updated_at: new Date().toISOString() })
        .eq("id", lineId).eq("so_id", soId);
      if (updateError) return salesErrorResponse(req, ctx, "SO_EDIT_LINE_UPDATE_FAILED", 500, "Unable to update SO line.");
    }

    // §133.10 real gap closed (2026-08-28) — Edit previously only ever
    // touched lines that already had an id; a kept-but-unmapped line
    // omitted from submittedLines was never actually deleted (only
    // MAPPED-line removal was blocked, nothing enforced the delete for the
    // legitimate case), and a line with no id (newly added in the wizard)
    // was silently ignored entirely. Both fixed here: unmapped lines
    // missing from the submitted set are deleted; id-less submitted lines
    // are validated via the same prepareUnifiedSoLine() Create uses and
    // inserted, numbered to continue after the highest existing line_number
    // (existing kept lines' own line_number is never touched).
    const removableLineIds = linesKeyPresent
      ? lines
        .map((line) => toTrimmedString(line.id))
        .filter((lineId) => lineId && !submittedIds.has(lineId) && (mappedByLine.get(lineId) ?? 0) <= QTY_TOL_SO_EDIT)
      : [];
    if (removableLineIds.length > 0) {
      const { error: deleteError } = await serviceRoleClient
        .schema("erp_procurement").from("sales_order_line")
        .delete().eq("so_id", soId).in("id", removableLineIds);
      if (deleteError) return salesErrorResponse(req, ctx, "SO_EDIT_LINE_DELETE_FAILED", 500, "Unable to remove SO line.");
    }

    const newLines = submittedLines.filter((submitted) => !toTrimmedString(submitted.id));
    if (newLines.length > 0) {
      const maxLineNumber = lines.reduce((max, line) => Math.max(max, Number(line.line_number ?? 0)), 0);
      const newLinePayload: JsonRecord[] = [];
      for (let i = 0; i < newLines.length; i += 1) {
        let prepared: Awaited<ReturnType<typeof prepareUnifiedSoLine>>;
        try {
          prepared = await prepareUnifiedSoLine(newLines[i], maxLineNumber + i, materialTypes, companyStateName, effectiveShipToOrBillState);
        } catch (lineError) {
          const code = lineError instanceof Error ? lineError.message : "SO_LINE_INVALID";
          return salesErrorResponse(req, ctx, code, 400, `${code} (new line ${i + 1}).`);
        }
        newLinePayload.push({ ...prepared.payload, so_id: soId });
        if (prepared.hsnWriteBack) hsnWriteBacks.push(prepared.hsnWriteBack);
      }
      const { error: insertError } = await serviceRoleClient
        .schema("erp_procurement").from("sales_order_line").insert(newLinePayload);
      if (insertError) return salesErrorResponse(req, ctx, "SO_EDIT_LINE_CREATE_FAILED", 500, "Unable to add new SO line.");
    }
    await persistMissingMaterialHsns(hsnWriteBacks);

    // Header fields — always free (no downstream commitment). Company/
    // Dispatch Type/Material Types are never read from body here.
    if (body.so_date !== undefined) {
      const soDate = toTrimmedString(body.so_date);
      if (!isManualDocumentDateWithinWindow(soDate)) {
        return salesErrorResponse(req, ctx, "SO_MANUAL_DATE_OUTSIDE_ALLOWED_WINDOW", 400, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE);
      }
      headerUpdate.so_date = soDate;
    }
    if (body.customer_po_number !== undefined) {
      const customerPoNumber = toTrimmedString(body.customer_po_number);
      if (!customerPoNumber) return salesErrorResponse(req, ctx, "SO_CUSTOMER_PO_REQUIRED", 400, "External SO Number is required.");
      headerUpdate.customer_po_number = customerPoNumber;
    }
    if (body.customer_po_date !== undefined) {
      const customerPoDate = toTrimmedString(body.customer_po_date);
      headerUpdate.customer_po_date = customerPoDate || null;
    }
    if (body.payment_term_id !== undefined) headerUpdate.payment_term_id = toTrimmedString(body.payment_term_id) || null;
    if (body.freight_term !== undefined) headerUpdate.freight_term = toUpperTrimmedString(body.freight_term) || null;
    if (body.round_off_amount !== undefined) {
      const roundOffAmount = parseNullableNumber(body.round_off_amount);
      if (roundOffAmount === null) return salesErrorResponse(req, ctx, "SO_ROUND_OFF_INVALID", 400, "Round Off must be a valid number.");
      headerUpdate.round_off_amount = roundOffAmount;
    }
    if (body.remarks !== undefined) headerUpdate.remarks = toTrimmedString(body.remarks) || null;

    // §4.5 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) — "Enter SO" confirm step.
    // Reuses this same PUT (no new route/ACL) — the normal header/line edits
    // above (e.g. Round Off, an AC05-mismatch rate resolve) apply first in
    // this same request, then this flips a still-DRAFT SO to CREATED. Blocked
    // if the SO would end up with zero lines.
    if (body.confirm_draft === true) {
      if (toUpperTrimmedString(so.status) !== "DRAFT") {
        return salesErrorResponse(req, ctx, "SO_CONFIRM_DRAFT_NOT_DRAFT", 409, "This SO is not a Draft — nothing to confirm.");
      }
      const finalLineCount = lines.length - removableLineIds.length + newLines.length;
      if (finalLineCount <= 0) {
        return salesErrorResponse(req, ctx, "SO_CONFIRM_DRAFT_NO_LINES", 400, "At least one item line is required to confirm this SO.");
      }
      headerUpdate.status = "CREATED";
    }

    const { error: headerError } = await serviceRoleClient
      .schema("erp_procurement").from("sales_order").update(headerUpdate).eq("id", soId);
    if (headerError) {
      const duplicateSo = duplicateExternalSoFromDbError(headerError);
      if (duplicateSo) return duplicateExternalSoResponse(req, ctx, duplicateSo);
      return salesErrorResponse(req, ctx, "SO_EDIT_HEADER_UPDATE_FAILED", 500, "Unable to update SO header.");
    }

    return okResponse(await hydrateSo(soId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_EDIT_FAILED";
    const status = code === "SO_NOT_FOUND" ? 404 : code === "COMPANY_SCOPE_VIOLATION" ? 403 : code.startsWith("SO_") ? 422 : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}

const QTY_TOL_SO_EDIT = 0.0001;

// §133.10 — Cancel cascades: release every ACTIVE SO-Map allocation, then
// set status=CANCELLED. Blocked while any of this SO's own lines still has a
// live (non-cancelled) DO against it -- cancel that DO first (found live
// 2026-09-08, this was a real gap: the check below was only ever a comment).
export async function cancelSalesOrderUnifiedHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const soId = getIdFromPath(req);
    if (!soId) return salesErrorResponse(req, ctx, "SO_ID_MISSING", 400, "SO id required.");
    const body = await parseBody(req);
    const { so, lines } = await fetchUnifiedSoWithLines(soId);
    const soCompanyId = toTrimmedString(so.company_id);
    try {
      await assertCompanyScope(ctx, soCompanyId);
    } catch {
      return salesErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    if (!(await canMaintainSo01Create(ctx, soCompanyId, "EDIT"))) {
      return salesErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Edit-SO access at this company.");
    }
    if (["CANCELLED", "CLOSED"].includes(toUpperTrimmedString(so.status))) {
      return salesErrorResponse(req, ctx, "SO_ALREADY_TERMINAL", 400, "This SO is already Cancelled/Closed.");
    }
    if (await hasActiveDoForSoLines(lines.map((line) => toTrimmedString(line.id)))) {
      return salesErrorResponse(req, ctx, "SO_CANCEL_DO_LOCKED", 409, "This SO has a Delivery Order against it — cancel that DO first.");
    }

    const { error: releaseError } = await serviceRoleClient
      .schema("erp_procurement").from("sales_order_map_allocation")
      .update({ status: "RELEASED", last_updated_by: ctx.auth_user_id, last_updated_at: new Date().toISOString() })
      .eq("so_id", soId).eq("status", "ACTIVE");
    if (releaseError) return salesErrorResponse(req, ctx, "SO_CANCEL_RELEASE_FAILED", 500, "Unable to release SO Map allocations.");

    const { error: cancelError } = await serviceRoleClient
      .schema("erp_procurement").from("sales_order")
      .update({
        status: "CANCELLED",
        cancellation_reason: toTrimmedString(body.reason) || null,
        cancelled_by: ctx.auth_user_id,
        cancelled_at: new Date().toISOString(),
      })
      .eq("id", soId);
    if (cancelError) return salesErrorResponse(req, ctx, "SO_CANCEL_FAILED", 500, "Unable to cancel SO.");

    return okResponse(await hydrateSo(soId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_CANCEL_FAILED";
    const status = code === "SO_NOT_FOUND" ? 404 : code === "COMPANY_SCOPE_VIOLATION" ? 403 : code.startsWith("SO_") ? 422 : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}

// §133.10 — Close: whatever balance is unmapped/undispatched is written off;
// existing ACTIVE allocations (real commitments) are left untouched. Reason
// is mandatory — this is a deliberate terminal action on the remainder.
export async function closeSalesOrderUnifiedHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  try {
    const soId = getIdFromPath(req);
    if (!soId) return salesErrorResponse(req, ctx, "SO_ID_MISSING", 400, "SO id required.");
    const body = await parseBody(req);
    const reason = toTrimmedString(body.reason);
    if (!reason) return salesErrorResponse(req, ctx, "SO_CLOSE_REASON_REQUIRED", 400, "A reason is required to Close an SO.");
    const { so } = await fetchUnifiedSoWithLines(soId);
    const soCompanyId = toTrimmedString(so.company_id);
    try {
      await assertCompanyScope(ctx, soCompanyId);
    } catch {
      return salesErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    if (!(await canMaintainSo01Create(ctx, soCompanyId, "EDIT"))) {
      return salesErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have Edit-SO access at this company.");
    }
    if (["CANCELLED", "CLOSED"].includes(toUpperTrimmedString(so.status))) {
      return salesErrorResponse(req, ctx, "SO_ALREADY_TERMINAL", 400, "This SO is already Cancelled/Closed.");
    }

    const { error: closeError } = await serviceRoleClient
      .schema("erp_procurement").from("sales_order")
      .update({ status: "CLOSED", closed_reason: reason, closed_by: ctx.auth_user_id, closed_at: new Date().toISOString() })
      .eq("id", soId);
    if (closeError) return salesErrorResponse(req, ctx, "SO_CLOSE_FAILED", 500, "Unable to close SO.");

    return okResponse(await hydrateSo(soId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SO_CLOSE_FAILED";
    const status = code === "SO_NOT_FOUND" ? 404 : code === "COMPANY_SCOPE_VIOLATION" ? 403 : code.startsWith("SO_") ? 422 : 500;
    return salesErrorResponse(req, ctx, code, status, code);
  }
}
