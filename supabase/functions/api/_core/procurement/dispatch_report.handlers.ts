/*
 * File-Path: supabase/functions/api/_core/procurement/dispatch_report.handlers.ts
 * Purpose: SO04 item-wise dispatch report. One row per posted or cancelled
 *          invoice + item; invoice references repeat when an invoice contains
 *          multiple items.
 * Authority: Backend
 */

import type { ContextResolution } from "../../_pipeline/context.ts";
import { assertCompanyScope } from "../../_shared/companyScope.ts";
import { fetchAllRows } from "../../_shared/fetchAllRows.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { errorResponse, okResponse } from "../response.ts";

type JsonRecord = Record<string, unknown>;
type DispatchReportHandlerContext = {
  context: Extract<ContextResolution, { status: "RESOLVED" }>;
  request_id: string;
  auth_user_id: string;
  roleCode: string;
};

type StrokeEntry = { value: string; invalid: boolean; mismatch: boolean };

function textValue(value: unknown): string {
  return String(value ?? "").trim();
}

function upperValue(value: unknown): string {
  return textValue(value).toUpperCase();
}

function numberValue(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function rounded(value: number, decimals = 4): number {
  return Number(value.toFixed(decimals));
}

function uniqueValues(values: unknown[]): string[] {
  return [...new Set(values.map(textValue).filter(Boolean))];
}

function joined(values: unknown[]): string {
  return uniqueValues(values).join("\n");
}

// The rate as it was entered on the SO/STO (per BAG/BBL/CTN/KG, or a fixed
// amount) -- what the Tally invoice shows. `rate` is the derived per-base-UoM
// figure and is only the fallback for lines that carry no entered rate.
function enteredRate(line: JsonRecord): number {
  return rounded(numberValue(line.display_rate ?? line.rate), 6);
}

function enteredRateUom(line: JsonRecord): string {
  if (upperValue(line.display_rate_basis) === "FIXED") return "FIXED";
  return textValue(line.display_rate == null ? line.uom_code : (line.display_uom_code || line.uom_code));
}

function parseList(url: URL, name: string): string[] {
  return uniqueValues(url.searchParams.getAll(name).flatMap((value) => value.split(",")));
}

function parseIsoDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function monthYear(value: unknown): string {
  const normalized = textValue(value);
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(normalized);
  if (!match) return "";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  return new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric", timeZone: "UTC" }).format(date);
}

function reportError(
  req: Request,
  ctx: DispatchReportHandlerContext,
  code: string,
  status: number,
  message: string,
): Response {
  return errorResponse(code, message, ctx.request_id, "NONE", status, {}, req);
}

export async function getDispatchReportHandler(
  req: Request,
  ctx: DispatchReportHandlerContext,
): Promise<Response> {
  try {
    const url = new URL(req.url);
    const companyId = textValue(url.searchParams.get("company_id"));
    const dateFrom = textValue(url.searchParams.get("date_from"));
    const dateTo = textValue(url.searchParams.get("date_to"));
    const fromDate = parseIsoDate(dateFrom);
    const toDate = parseIsoDate(dateTo);
    if (!companyId) return reportError(req, ctx, "DISPATCH_REPORT_COMPANY_REQUIRED", 400, "company_id is required.");
    if (!fromDate || !toDate || toDate < fromDate) {
      return reportError(req, ctx, "DISPATCH_REPORT_DATE_INVALID", 400, "A valid Tally Invoice Date range is required.");
    }
    if ((toDate.getTime() - fromDate.getTime()) / 86400000 > 366) {
      return reportError(req, ctx, "DISPATCH_REPORT_DATE_TOO_WIDE", 400, "Date range cannot exceed 366 days.");
    }
    await assertCompanyScope(ctx, companyId);

    // Business owner ask (2026-09-07) -- an explicit Company Code column,
    // extreme left. The whole report is already scoped to one company_id
    // (query param), so this is a single lookup, same value on every row.
    const { data: companyRow, error: companyErr } = await serviceRoleClient
      .schema("erp_master").from("companies").select("company_code").eq("id", companyId).maybeSingle();
    if (companyErr) throw new Error("DISPATCH_REPORT_COMPANY_LOOKUP_FAILED");
    const companyCode = textValue((companyRow as JsonRecord | null)?.company_code);

    const candidateInvoices = await fetchAllRows<JsonRecord>((from, to) => serviceRoleClient
      .schema("erp_procurement").from("sales_invoice")
      .select("id, invoice_number, invoice_date, company_id, dc_id, so_id, sto_id, status, tally_invoice_number, tally_invoice_date, inbound_number, fo_id, fo_number, bill_to_name, ship_to_name")
      // SO04 is the commercial invoice/dispatch report: a DD Invoice-only
      // row is visible before its physical PGI, while normal drafts remain
      // excluded below. CANCELLED remains for APL reconciliation.
      .eq("company_id", companyId).in("status", ["DRAFT", "POSTED", "CANCELLED"])
      .gte("tally_invoice_date", dateFrom).lte("tally_invoice_date", dateTo)
      .order("tally_invoice_date", { ascending: true }).order("id", { ascending: true }).range(from, to));
    if (candidateInvoices.length === 0) return okResponse({ data: [] }, ctx.request_id, req);

    // Only DD/deferred invoices use DRAFT as the intentional Invoice-only
    // state. Do not allow an unrelated incomplete draft into SO04.
    const draftDcIds = uniqueValues(candidateInvoices
      .filter((row) => upperValue(row.status) === "DRAFT")
      .map((row) => row.dc_id));
    const draftHeaders = await fetchInChunks<JsonRecord>(draftDcIds, (chunk) => serviceRoleClient
      .schema("erp_procurement").from("delivery_challan")
      .select("id, pgi_deferred").in("id", chunk));
    const deferredDraftDcIds = new Set(draftHeaders
      .filter((row) => row.pgi_deferred === true)
      .map((row) => textValue(row.id)));
    const invoices = candidateInvoices.filter((row) =>
      upperValue(row.status) !== "DRAFT" || deferredDraftDcIds.has(textValue(row.dc_id)));
    if (invoices.length === 0) return okResponse({ data: [] }, ctx.request_id, req);

    const invoiceIds = invoices.map((row) => textValue(row.id));
    const invoiceLines = await fetchInChunks<JsonRecord>(invoiceIds, (chunk) => serviceRoleClient
      .schema("erp_procurement").from("sales_invoice_line")
      .select("id, invoice_id, line_number, so_line_id, dc_line_id, material_id, quantity, uom_code, taxable_value, cgst_amount, sgst_amount, igst_amount, line_total, pack_qty, pack_uom_code, rate, display_rate, display_rate_basis, display_uom_code")
      .in("invoice_id", chunk), 50);

    const dcLineIds = uniqueValues(invoiceLines.map((row) => row.dc_line_id));
    const dcLines = await fetchInChunks<JsonRecord>(dcLineIds, (chunk) => serviceRoleClient
      .schema("erp_procurement").from("delivery_challan_line")
      .select("id, dc_id, so_line_id, sto_line_id, material_id, so_map_allocation_id, batch_number, packing_order_id, pack_qty, pack_uom_code, storage_location_id")
      .in("id", chunk));
    const dcLineById = new Map(dcLines.map((row) => [textValue(row.id), row]));

    // Storage location the DO line actually issued from (code — name).
    const storageLocationIds = uniqueValues(dcLines.map((row) => row.storage_location_id));
    const storageLocations = await fetchInChunks<JsonRecord>(storageLocationIds, (chunk) => serviceRoleClient
      .schema("erp_inventory").from("storage_location_master")
      .select("id, code, name").in("id", chunk));
    const storageLocationById = new Map(storageLocations.map((row) => [
      textValue(row.id),
      [textValue(row.code), textValue(row.name)].filter(Boolean).join(" — "),
    ]));

    // Business owner ask (2026-09-05) -- every DO's own transporter/vehicle/
    // LR/driver header data, per item line.
    const dcIds = uniqueValues([...invoices.map((row) => row.dc_id), ...dcLines.map((row) => row.dc_id)]);
    const dcHeaders = await fetchInChunks<JsonRecord>(dcIds, (chunk) => serviceRoleClient
      .schema("erp_procurement").from("delivery_challan")
      .select("id, dispatch_date, transporter_id, transporter_name_freetext, vehicle_number, lr_number, lr_date, gross_weight, net_weight, driver_name, driver_number, driver_contact_number")
      .in("id", chunk));
    const dcHeaderById = new Map(dcHeaders.map((row) => [textValue(row.id), row]));

    // The APL case is owned by the DO, while SO04 is invoice-line based. Load
    // it once for all DOs so every invoice row can state the current APL
    // condition without a per-row query. CANCELLED is deliberately distinct
    // from a normal cancelled invoice: only this workflow earns the APL text.
    const aplCases = await fetchInChunks<JsonRecord>(dcIds, (chunk) => serviceRoleClient
      .schema("erp_procurement").from("delivery_order_apl_invoice_case")
      .select("dc_id, status, received_date")
      .eq("company_id", companyId).in("dc_id", chunk));
    const aplCaseByDcId = new Map(aplCases.map((row) => [textValue(row.dc_id), row]));
    const transporterIds = uniqueValues(dcHeaders.map((row) => row.transporter_id));
    const transporters = await fetchInChunks<JsonRecord>(transporterIds, (chunk) => serviceRoleClient
      .schema("erp_master").from("transporter_master")
      .select("id, transporter_code, transporter_name").in("id", chunk));
    const transporterById = new Map(transporters.map((row) => [textValue(row.id), row]));

    const soLineIds = uniqueValues(invoiceLines.flatMap((line) => [line.so_line_id, dcLineById.get(textValue(line.dc_line_id))?.so_line_id]));
    const soLines = await fetchInChunks<JsonRecord>(soLineIds, (chunk) => serviceRoleClient
      .schema("erp_procurement").from("sales_order_line")
      .select("id, so_id, line_material_type, fg_type, declared_stroke_number")
      .in("id", chunk));
    const soLineById = new Map(soLines.map((row) => [textValue(row.id), row]));
    const soIds = uniqueValues([...invoices.map((row) => row.so_id), ...soLines.map((row) => row.so_id)]);
    const salesOrders = await fetchInChunks<JsonRecord>(soIds, (chunk) => serviceRoleClient
      .schema("erp_procurement").from("sales_order")
      .select("id, customer_po_number, dispatch_type, dispatch_category, bill_to_parent_company_id, vendor_code_id")
      .in("id", chunk));
    const soById = new Map(salesOrders.map((row) => [textValue(row.id), row]));

    const vendorCodeIds = uniqueValues(salesOrders.map((row) => row.vendor_code_id));
    const vendorCodes = await fetchInChunks<JsonRecord>(vendorCodeIds, (chunk) => serviceRoleClient
      .schema("erp_production").from("vendor_code_master")
      .select("id, vendor_code").in("id", chunk));
    const vendorCodeById = new Map(vendorCodes.map((row) => [textValue(row.id), textValue(row.vendor_code)]));

    const materialIds = uniqueValues(invoiceLines.map((row) => row.material_id));
    const materials = await fetchInChunks<JsonRecord>(materialIds, (chunk) => serviceRoleClient
      .schema("erp_master").from("material_master")
      .select("id, pace_code, external_code, material_name, document_name, material_type, material_category, base_uom_code")
      .in("id", chunk));
    const materialById = new Map(materials.map((row) => [textValue(row.id), row]));

    const packingOrderIds = uniqueValues(dcLines.map((row) => row.packing_order_id));
    const packingOrders = await fetchInChunks<JsonRecord>(packingOrderIds, (chunk) => serviceRoleClient
      .schema("erp_production").from("packing_order")
      .select("id, po_number, process_order_id")
      .in("id", chunk));
    const packingById = new Map(packingOrders.map((row) => [textValue(row.id), row]));
    const processOrderIds = uniqueValues(packingOrders.map((row) => row.process_order_id));
    const processOrders = await fetchInChunks<JsonRecord>(processOrderIds, (chunk) => serviceRoleClient
      .schema("erp_production").from("process_order")
      .select("id, stroke_master_id, material_id")
      .in("id", chunk));
    const processById = new Map(processOrders.map((row) => [textValue(row.id), row]));
    const strokeMasterIds = uniqueValues(processOrders.map((row) => row.stroke_master_id));
    const actualStrokes = await fetchInChunks<JsonRecord>(strokeMasterIds, (chunk) => serviceRoleClient
      .schema("erp_production").from("stroke_master")
      .select("id, stroke_number").in("id", chunk));
    const strokeById = new Map(actualStrokes.map((row) => [textValue(row.id), textValue(row.stroke_number)]));

    // §135.6-J fix (2026-09-10, business owner): the SO Stroke mismatch
    // flag must mean "this declared stroke doesn't exist as a real,
    // APPROVED stroke_master recipe for this prodshade" -- NOT "declared
    // differs from actual/dispatched" (that was a 2026-09-07 change,
    // since reverted; a real declared stroke that simply isn't the one
    // this batch happened to be made from is not a data-integrity
    // problem, only a genuinely nonexistent/typo'd stroke number is).
    // Pre-pass to collect every distinct (prodshade, declared stroke,
    // fg_type) triple needing an existence check, one batched query,
    // before the real per-line pass below uses the result.
    const strokeExistsKeys = new Set<string>();
    for (const line of invoiceLines) {
      const dcLine = dcLineById.get(textValue(line.dc_line_id)) ?? {};
      const soLine = soLineById.get(textValue(line.so_line_id || dcLine.so_line_id)) ?? {};
      const packing = packingById.get(textValue(dcLine.packing_order_id)) ?? {};
      const process = processById.get(textValue(packing.process_order_id)) ?? {};
      const declaredStroke = textValue(soLine.declared_stroke_number);
      const fgType = upperValue(soLine.fg_type);
      const prodshadeMaterialId = textValue(process.material_id);
      if (declaredStroke && prodshadeMaterialId && ["MTO", "HPS"].includes(fgType)) {
        strokeExistsKeys.add(`${prodshadeMaterialId}|${declaredStroke.toUpperCase()}|${fgType}`);
      }
    }
    const strokeExists = new Set<string>();
    await Promise.all([...strokeExistsKeys].map(async (key) => {
      const [prodshadeMaterialId, strokeNumber, poType] = key.split("|");
      const { data, error } = await serviceRoleClient.schema("erp_production").from("stroke_master")
        .select("id").eq("company_id", companyId).eq("prodshade_material_id", prodshadeMaterialId).eq("stroke_number", strokeNumber)
        .eq("po_type", poType).eq("status", "APPROVED").maybeSingle();
      if (error) throw new Error("DISPATCH_REPORT_STROKE_EXISTS_LOOKUP_FAILED");
      if (data) strokeExists.add(key);
    }));

    const allocationIds = uniqueValues(dcLines.map((row) => row.so_map_allocation_id));
    const allocations = await fetchInChunks<JsonRecord>(allocationIds, (chunk) => serviceRoleClient
      .schema("erp_procurement").from("sales_order_map_allocation")
      .select("id, fo_id, customer_address_id, map_group_id").in("id", chunk));
    const allocationById = new Map(allocations.map((row) => [textValue(row.id), row]));
    // MTS allocations deliberately have no plan-feed id of their own. Their
    // customer FO is owned by the SO Map Group's external/revised external FO.
    // Resolve that group in the same bulk pass instead of showing a false blank
    // FO # in SO04 (or adding a per-row report lookup).
    const mapGroupIds = uniqueValues(allocations.map((row) => row.map_group_id));
    const mapGroups = await fetchInChunks<JsonRecord>(mapGroupIds, (chunk) => serviceRoleClient
      .schema("erp_procurement").from("sales_order_map_group")
      .select("id, fo_id, external_fo_number, revised_external_fo_number").in("id", chunk));
    const mapGroupById = new Map(mapGroups.map((row) => [textValue(row.id), row]));
    const foIds = uniqueValues([
      ...invoices.map((row) => row.fo_id),
      ...allocations.map((row) => row.fo_id),
      ...mapGroups.map((row) => row.fo_id),
    ]);
    const feeds = await fetchInChunks<JsonRecord>(foIds, (chunk) => serviceRoleClient
      .schema("erp_production").from("plan_feed")
      .select("id, fo_number, customer_address_id").in("id", chunk));
    const feedById = new Map(feeds.map((row) => [textValue(row.id), row]));
    const addressIds = uniqueValues([
      ...allocations.map((row) => row.customer_address_id),
      ...feeds.map((row) => row.customer_address_id),
    ]);
    const addresses = await fetchInChunks<JsonRecord>(addressIds, (chunk) => serviceRoleClient
      .schema("erp_master").from("customer_address")
      .select("id, site_name, town").in("id", chunk));
    const addressById = new Map(addresses.map((row) => [textValue(row.id), row]));

    const parentIds = uniqueValues(salesOrders.map((row) => row.bill_to_parent_company_id));
    const parents = await fetchInChunks<JsonRecord>(parentIds, (chunk) => serviceRoleClient
      .schema("erp_master").from("fg_parent_company")
      .select("id, company_name").in("id", chunk));
    const parentById = new Map(parents.map((row) => [textValue(row.id), textValue(row.company_name)]));

    // STO invoices have no Sales Order line, so FG Type would be blank and any
    // FG Type chip on Page 1 would silently drop every STO row. An FG STO is
    // always an MTS FG SKU of the sending company (same list sto.handlers.ts
    // uses to allow FG STO lines), so label those lines MTS.
    let mtsSkuIds = new Set<string>();
    if (invoices.some((row) => textValue(row.sto_id))) {
      const { data: mtsSkuRows, error: mtsSkuError } = await serviceRoleClient
        .schema("erp_planning").rpc("mts_company_skus", { p_company_id: companyId });
      if (mtsSkuError) throw new Error("DISPATCH_REPORT_MTS_SKU_LOOKUP_FAILED");
      mtsSkuIds = new Set(((mtsSkuRows ?? []) as JsonRecord[]).map((row) => textValue(row.sku_material_id)).filter(Boolean));
    }

    const invoiceById = new Map(invoices.map((row) => [textValue(row.id), row]));
    const groups = new Map<string, JsonRecord[]>();
    for (const line of invoiceLines) {
      const key = `${textValue(line.invoice_id)}|${textValue(line.material_id)}`;
      groups.set(key, [...(groups.get(key) ?? []), line]);
    }

    const rows = [...groups.entries()].map(([rowKey, lines]) => {
      const invoice = invoiceById.get(textValue(lines[0]?.invoice_id)) ?? {};
      const materialId = textValue(lines[0]?.material_id);
      const material = materialById.get(materialId) ?? {};
      const lineDetails = lines.map((line) => {
        const dcLine = dcLineById.get(textValue(line.dc_line_id)) ?? {};
        const soLine = soLineById.get(textValue(line.so_line_id || dcLine.so_line_id)) ?? {};
        const so = soById.get(textValue(soLine.so_id || invoice.so_id)) ?? {};
        const packing = packingById.get(textValue(dcLine.packing_order_id)) ?? {};
        const process = processById.get(textValue(packing.process_order_id)) ?? {};
        const allocation = allocationById.get(textValue(dcLine.so_map_allocation_id)) ?? {};
        const mapGroup = mapGroupById.get(textValue(allocation.map_group_id)) ?? {};
        const feed = feedById.get(textValue(allocation.fo_id || mapGroup.fo_id || invoice.fo_id)) ?? {};
        const address = addressById.get(textValue(allocation.customer_address_id || feed.customer_address_id)) ?? {};
        const dc = dcHeaderById.get(textValue(dcLine.dc_id || invoice.dc_id)) ?? {};
        const transporter = transporterById.get(textValue(dc.transporter_id));
        const declaredStroke = textValue(soLine.declared_stroke_number);
        const fgType = upperValue(soLine.fg_type);
        const actualStroke = strokeById.get(textValue(process.stroke_master_id)) ?? "";
        const prodshadeMaterialId = textValue(process.material_id);
        // §135.6-J fix (2026-09-10, business owner correction, reverts the
        // 2026-09-07 change above this comment): flag means "this declared
        // stroke isn't a real, APPROVED stroke_master recipe for this
        // prodshade" -- an existence check, not a declared-vs-actual
        // equality check. A real, approved stroke that simply isn't the one
        // this batch happened to be made from is NOT a data-integrity
        // problem on its own and must not flag. MTEST has no SO Stroke
        // concept at all (declaredStroke stays blank for it), so it never
        // flags -- gated to MTO/HPS same as before.
        const invalidStroke = Boolean(
          declaredStroke && prodshadeMaterialId && ["MTO", "HPS"].includes(fgType)
          && !strokeExists.has(`${prodshadeMaterialId}|${declaredStroke.toUpperCase()}|${fgType}`),
        );
        // §135.6-K (2026-09-10, business owner): "mismatch" (declared !=
        // actual) is a broader, separate state from "invalid" (declared
        // stroke doesn't exist at all) -- the mismatch-only filter should
        // surface every declared/actual divergence, while the red ⚠ marker
        // stays reserved for the narrower invalid case (StrokeCell renders
        // it off `invalid`, unchanged). A row can be a mismatch without
        // being invalid (declared stroke is real, just not this batch's).
        const mismatchStroke = Boolean(
          declaredStroke && actualStroke && upperValue(declaredStroke) !== upperValue(actualStroke),
        );
        return { line, dcLine, soLine, so, packing, process, allocation, mapGroup, feed, address, dc, transporter, declaredStroke, actualStroke, invalidStroke, mismatchStroke };
      });

      const strokeEntryMap = new Map<string, StrokeEntry>();
      for (const detail of lineDetails) {
        if (!detail.declaredStroke) continue;
        const key = upperValue(detail.declaredStroke);
        const existing = strokeEntryMap.get(key);
        strokeEntryMap.set(key, {
          value: detail.declaredStroke,
          invalid: Boolean(existing?.invalid || detail.invalidStroke),
          mismatch: Boolean(existing?.mismatch || detail.mismatchStroke),
        });
      }
      const soStrokeEntries = [...strokeEntryMap.values()];
      const tallyDate = textValue(invoice.tally_invoice_date);
      const aplCase = aplCaseByDcId.get(textValue(invoice.dc_id));
      const aplCaseStatus = upperValue(aplCase?.status);
      const aplInvoiceStatus = aplCaseStatus === "NO"
        ? "APL Invoice Not Received"
        : aplCaseStatus === "CANCELLED"
        ? "APL Invoice Not Received — Cancelled"
        : aplCaseStatus === "YES"
        ? `APL Invoice Received — ${textValue(aplCase?.received_date) || "Received date not recorded"}`
        : "";
      const stockMovement = upperValue(invoice.status) === "POSTED"
        ? "Yes"
        : upperValue(invoice.status) === "CANCELLED"
        ? "Reversed"
        : "No";
      return {
        row_key: rowKey,
        company_code: companyCode,
        vendor_code: joined(lineDetails.map((entry) => vendorCodeById.get(textValue(entry.so.vendor_code_id)))),
        month_year: monthYear(tallyDate),
        type: joined(lineDetails.map((entry) => entry.soLine.line_material_type || material.material_type)),
        fg_type: joined(lineDetails.map((entry) => entry.soLine.fg_type
          || (textValue(invoice.sto_id) && mtsSkuIds.has(materialId) ? "MTS" : ""))),
        dispatch_type: joined(lineDetails.map((entry) => entry.so.dispatch_type || (invoice.sto_id ? "STO" : ""))),
        dispatch_category: joined(lineDetails.map((entry) => entry.so.dispatch_category)),
        external_so_number: joined(lineDetails.map((entry) => entry.so.customer_po_number)),
        invoice_number: textValue(invoice.invoice_number),
        tally_invoice_number: textValue(invoice.tally_invoice_number),
        tally_invoice_date: tallyDate,
        inbound_number: textValue(invoice.inbound_number),
        apl_invoice_status: aplInvoiceStatus,
        stock_movement: stockMovement,
        // `dispatch_date` is the DO's operational dispatch/stock-movement
        // date. It is deliberately not the Tally Invoice Date or the
        // timestamp at which the invoice row happened to be saved.
        stock_movement_date: stockMovement === "No"
          ? ""
          : joined(lineDetails.map((entry) => entry.dc.dispatch_date)),
        pack_qty: rounded(lines.reduce((sum, line) => sum + numberValue(line.pack_qty ?? dcLineById.get(textValue(line.dc_line_id))?.pack_qty), 0), 6),
        pack_uom: joined(lines.map((line) => line.pack_uom_code || dcLineById.get(textValue(line.dc_line_id))?.pack_uom_code)),
        base_qty: rounded(lines.reduce((sum, line) => sum + numberValue(line.quantity), 0), 6),
        base_uom: joined(lines.map((line) => line.uom_code || material.base_uom_code)),
        fo_number: joined([
          invoice.fo_number,
          ...lineDetails.map((entry) => entry.mapGroup.revised_external_fo_number || entry.mapGroup.external_fo_number || entry.feed.fo_number),
        ]),
        batch_number: joined(lineDetails.map((entry) => entry.dcLine.batch_number)),
        storage_location: joined(lineDetails.map((entry) => storageLocationById.get(textValue(entry.dcLine.storage_location_id)))),
        packing_po_number: joined(lineDetails.map((entry) => entry.packing.po_number)),
        item: [textValue(material.pace_code), textValue(material.material_name)].filter(Boolean).join(" — "),
        document_name: textValue(material.document_name),
        external_code: textValue(material.external_code),
        so_stroke: soStrokeEntries.map((entry) => entry.value).join("\n"),
        so_stroke_entries: soStrokeEntries,
        actual_stroke: joined(lineDetails.map((entry) => entry.actualStroke)),
        item_category: textValue(material.material_category),
        // One row can merge several invoice lines of the same item; show the
      // number when they agree, otherwise every distinct rate.
      rate: new Set(lines.map(enteredRate)).size === 1 ? enteredRate(lines[0]) : joined(lines.map(enteredRate)),
      rate_uom: joined(lines.map(enteredRateUom)),
      taxable: rounded(lines.reduce((sum, line) => sum + numberValue(line.taxable_value), 0)),
        cgst: rounded(lines.reduce((sum, line) => sum + numberValue(line.cgst_amount), 0)),
        sgst: rounded(lines.reduce((sum, line) => sum + numberValue(line.sgst_amount), 0)),
        igst: rounded(lines.reduce((sum, line) => sum + numberValue(line.igst_amount), 0)),
        dispatch_value: rounded(lines.reduce((sum, line) => sum + numberValue(line.line_total), 0)),
        parent_company_name: joined(lineDetails.map((entry) => parentById.get(textValue(entry.so.bill_to_parent_company_id)))),
        bill_to_party_name: textValue(invoice.bill_to_name),
        ship_to_party_name: textValue(invoice.ship_to_name),
        ship_to_site_town: joined(lineDetails.map((entry) => [textValue(entry.address.site_name), textValue(entry.address.town)].filter(Boolean).join(" — "))),
        // Business owner ask (2026-09-05) -- the dispatching DO's own
        // transporter/vehicle/LR/driver header data, per item line.
        // Transporter Code and Transporter Name are separate columns
        // (business owner ask, same day) -- a freetext transporter (no
        // transporter_master row) has no code at all, name-only.
        transporter_code: joined(lineDetails.map((entry) => entry.transporter?.transporter_code)),
        transporter_name: joined(lineDetails.map((entry) => (entry.transporter
          ? textValue(entry.transporter.transporter_name)
          : textValue(entry.dc.transporter_name_freetext)))),
        vehicle_number: joined(lineDetails.map((entry) => entry.dc.vehicle_number)),
        lr_number: joined(lineDetails.map((entry) => entry.dc.lr_number)),
        lr_date: joined(lineDetails.map((entry) => entry.dc.lr_date)),
        gross_weight: joined(lineDetails.map((entry) => entry.dc.gross_weight)),
        net_weight: joined(lineDetails.map((entry) => entry.dc.net_weight)),
        // Driver Name + Contact Number combined into one column (business
        // owner ask) -- e.g. "Miraj (8767645020)".
        // Verified against real prod data (2026-09-05): delivery_challan.
        // driver_name is NULL on every real row -- despite the column name,
        // driver_number is where this app's own DO forms actually store the
        // driver's NAME ("MIRAJ", "KULMENDRASINGH", ...), and
        // driver_contact_number holds the phone number. driver_name is kept
        // as the first choice only in case a future row ever populates it.
        driver_display: joined(lineDetails.map((entry) => {
          const name = textValue(entry.dc.driver_name || entry.dc.driver_number);
          const contact = textValue(entry.dc.driver_contact_number);
          if (!name && !contact) return "";
          return contact ? `${name} (${contact})`.trim() : name;
        })),
      };
    });

    const typeFilter = new Set(parseList(url, "types").map(upperValue));
    const fgTypeFilter = new Set(parseList(url, "fg_types").map(upperValue));
    const dispatchTypeFilter = new Set(parseList(url, "dispatch_types").map(upperValue));
    const categoryFilter = new Set(parseList(url, "dispatch_categories").map(upperValue));
    const materialFilter = new Set(parseList(url, "material_ids"));
    const filtered = rows.filter((row) => {
      const materialId = row.row_key.split("|")[1] ?? "";
      return (typeFilter.size === 0 || uniqueValues([row.type]).flatMap((v) => v.split("\n")).some((v) => typeFilter.has(upperValue(v))))
        && (fgTypeFilter.size === 0 || uniqueValues([row.fg_type]).flatMap((v) => v.split("\n")).some((v) => fgTypeFilter.has(upperValue(v))))
        && (dispatchTypeFilter.size === 0 || uniqueValues([row.dispatch_type]).flatMap((v) => v.split("\n")).some((v) => dispatchTypeFilter.has(upperValue(v))))
        && (categoryFilter.size === 0 || uniqueValues([row.dispatch_category]).flatMap((v) => v.split("\n")).some((v) => categoryFilter.has(upperValue(v))))
        && (materialFilter.size === 0 || materialFilter.has(materialId));
    });
    filtered.sort((left, right) => textValue(left.tally_invoice_date).localeCompare(textValue(right.tally_invoice_date))
      || textValue(left.tally_invoice_number).localeCompare(textValue(right.tally_invoice_number), undefined, { numeric: true })
      || textValue(left.item).localeCompare(textValue(right.item)));
    return okResponse({ data: filtered }, ctx.request_id, req);
  } catch (err) {
    console.error("DISPATCH_REPORT_FAILED", err);
    const code = err instanceof Error ? err.message : "DISPATCH_REPORT_FAILED";
    return reportError(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, "Unable to load dispatch report.");
  }
}
