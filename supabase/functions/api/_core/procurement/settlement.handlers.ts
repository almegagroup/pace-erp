/*
 * File-Path: supabase/functions/api/_core/procurement/settlement.handlers.ts
 * Domain: PROCUREMENT / PO12 (Plant Transfer Order, PTO)
 * Purpose: Settlement (CRCP Leg 2 Invoice) — Pending/Settled tabs. Design:
 *          docs/PROCUREMENT-DESIGN-DOC.md "Settlement (Leg 2 Invoice)"
 *          section, locked 2026-10-04.
 *
 * Zero stock_ledger movement -- create/reverse are each a single atomic
 * RPC call into erp_procurement.create_settlement_invoice() /
 * reverse_settlement_invoice() (CLAUDE.md §8D: not post_document(), a pure
 * business-table write). No approval workflow anywhere, on either action.
 *
 * Authority: Backend
 */

import { earliestSettlementTallyDate, todayIst } from "./po12_math.ts";
import type { ContextResolution } from "../../_pipeline/context.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { errorResponse, okResponse } from "../response.ts";
import { assertCompanyScope } from "../../_shared/companyScope.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { fetchCrcpDiscrepancyRows, requireCrcpWriteAccess } from "./crcp_discrepancy.handlers.ts";
import { deriveSalesInvoiceGstType } from "./sales_order.handlers.ts";

type JsonRecord = Record<string, unknown>;
type ProcurementHandlerContext = {
  context: Extract<ContextResolution, { status: "RESOLVED" }>;
  request_id: string;
  auth_user_id: string;
  roleCode: string;
};

function parseBody(req: Request): Promise<JsonRecord> {
  return req.json().catch(() => ({} as JsonRecord));
}

function toTrimmedString(value: unknown): string {
  return String(value ?? "").trim();
}

// Nullable UUIDs must be removed before a PostgREST `.in()` lookup. Casting
// null with String() produces the literal value "null", which fails UUID
// parsing in Postgres (22P02) when a selected GRN uses the other document leg.
function collectIds(rows: JsonRecord[], field: string): string[] {
  return [...new Set(rows.map((row) => toTrimmedString(row[field])).filter(Boolean))];
}

function settlementErrorResponse(
  req: Request,
  ctx: ProcurementHandlerContext,
  code: string,
  status: number,
  message: string,
): Response {
  return errorResponse(code, message, ctx.request_id, "NONE", status, {}, req);
}

const RPC_ERROR_STATUS: Record<string, number> = {
  SETTLEMENT_NO_GRN_SELECTED: 400,
  SETTLEMENT_GRN_ALREADY_SETTLED: 409,
  SETTLEMENT_MIXED_BILL_TO_COMPANY: 400,
  SETTLEMENT_MIXED_ACTUAL_RECEIVER_COMPANY: 400,
  SETTLEMENT_COMPANY_RESOLUTION_FAILED: 400,
  SETTLEMENT_NOT_A_DISCREPANCY: 400,
  SETTLEMENT_QUANTITY_MISMATCH: 409,
  SETTLEMENT_GRN_NOT_POSTED: 409,
  SETTLEMENT_LINES_MISMATCH: 409,
  SETTLEMENT_MIXED_UOM: 400,
  SETTLEMENT_INVALID_AMOUNTS: 400,
  SETTLEMENT_NOT_FOUND: 404,
  SETTLEMENT_NOT_REVERSIBLE: 409,
};

// Resolves and validates the Bill-To company shared by every GRN id in the
// request -- same join shape as crcp_discrepancy.handlers.ts's own
// resolveBillTo, duplicated narrowly here rather than imported since this
// only ever needs one pass over the caller-supplied id list.
async function resolveSharedBillTo(grnIds: string[]): Promise<{ billTo: string | null; actualReceiver: string | null }> {
  // One settlement invoice can cover hundreds of GRNs: chunk the id list (§8E) so a long selection is
  // neither cut by the URL length limit nor silently read as "no GRNs".
  const rows = await fetchInChunks<JsonRecord>(grnIds, (chunk) =>
    serviceRoleClient.schema("erp_procurement").from("goods_receipt")
      .select("id, company_id, po_id, sto_id").in("id", chunk));
  const poIds = collectIds(rows, "po_id");
  const stoIds = collectIds(rows, "sto_id");
  const [poRows, stoRows] = await Promise.all([
    fetchInChunks<JsonRecord>(poIds, (chunk) =>
      serviceRoleClient.schema("erp_procurement").from("purchase_order").select("id, company_id").in("id", chunk)),
    fetchInChunks<JsonRecord>(stoIds, (chunk) =>
      serviceRoleClient.schema("erp_procurement").from("stock_transfer_order")
        .select("id, receiving_company_id").in("id", chunk)),
  ]);
  const poMap = new Map(poRows.map((row) => [String(row.id), row]));
  const stoMap = new Map(stoRows.map((row) => [String(row.id), row]));
  const billToSet = new Set<string>();
  const actualReceiverSet = new Set<string>();
  for (const row of rows) {
    const billTo = row.po_id
      ? toTrimmedString(poMap.get(String(row.po_id))?.company_id)
      : toTrimmedString(stoMap.get(String(row.sto_id))?.receiving_company_id);
    if (billTo) billToSet.add(billTo);
    const actualReceiver = toTrimmedString(row.company_id);
    if (actualReceiver) actualReceiverSet.add(actualReceiver);
  }
  return {
    billTo: billToSet.size === 1 ? [...billToSet][0] : null,
    actualReceiver: actualReceiverSet.size === 1 ? [...actualReceiverSet][0] : null,
  };
}

// GST type is never typed by the user: Bill-To (issues the invoice) and the
// Actual Receiver are compared by state, the same rule SO/STO invoices use.
async function fetchStateNames(companyIds: string[]): Promise<Map<string, string>> {
  const rows = await fetchInChunks<JsonRecord>(companyIds, (chunk) =>
    serviceRoleClient.schema("erp_master").from("companies").select("id, state_name").in("id", chunk));
  return new Map(rows.map((row) => [String(row.id), toTrimmedString(row.state_name)]));
}

// The invoice's material-wise lines with material names resolved.
async function fetchSettlementLines(settlementInvoiceId: string): Promise<JsonRecord[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement").from("settlement_invoice_line")
    .select("*").eq("settlement_invoice_id", settlementInvoiceId).order("line_number", { ascending: true });
  if (error) throw new Error("SETTLEMENT_LINES_READ_FAILED");
  const lines = (data ?? []) as JsonRecord[];
  const materials = await fetchInChunks<JsonRecord>(collectIds(lines, "material_id"), (chunk) =>
    serviceRoleClient.schema("erp_master").from("material_master").select("id, material_name").in("id", chunk));
  const names = new Map(materials.map((row) => [String(row.id), row.material_name]));
  return lines.map((line) => ({ ...line, material_name: names.get(String(line.material_id)) ?? null }));
}

export async function listSettlementPendingHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id")) || toTrimmedString(ctx.context.companyId);
    if (!companyId) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_COMPANY_REQUIRED", 400, "company_id is required.");
    }
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return settlementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    // The page filters by Bill-To: rows this company only received are not its to invoice.
    const rows = (await fetchCrcpDiscrepancyRows(companyId, { settlementStatus: "PENDING" }))
      .filter((row) => row.bill_to_company_id === companyId);
    const states = await fetchStateNames([...new Set([companyId, ...collectIds(rows, "actual_receiver_company_id")])]);
    const items = rows.map((row) => ({
      ...row,
      gst_type: deriveSalesInvoiceGstType(
        states.get(companyId) ?? null,
        states.get(String(row.actual_receiver_company_id)) ?? null,
      ),
    }));
    // Already-used Tally Invoice Number + Date, so the page can warn while typing.
    // The unique index settlement_invoice_tally_unique is the real block.
    const { data: used, error: usedError } = await serviceRoleClient
      .schema("erp_procurement").from("settlement_invoice")
      .select("tally_invoice_number, tally_invoice_date")
      .eq("bill_to_company_id", companyId)
      .eq("status", "POSTED")
      .order("created_at", { ascending: false })
      .limit(1000);
    if (usedError) throw new Error("SETTLEMENT_PENDING_LIST_FAILED");
    const today = todayIst();
    return okResponse({
      items,
      total: items.length,
      used_tally_invoices: used ?? [],
      today,
      earliest_tally_date: earliestSettlementTallyDate(today),
    }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SETTLEMENT_PENDING_LIST_FAILED";
    return settlementErrorResponse(req, ctx, code, 500, code);
  }
}

export async function createSettlementInvoiceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const body = await parseBody(req);
    const grnIds = Array.isArray(body.grn_ids) ? body.grn_ids.map((id) => toTrimmedString(id)).filter(Boolean) : [];
    if (grnIds.length === 0) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_NO_GRN_SELECTED", 400, "At least one GRN must be selected.");
    }

    const { billTo, actualReceiver } = await resolveSharedBillTo(grnIds);
    if (!billTo || !actualReceiver) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_MIXED_BILL_TO_COMPANY", 400, "Selected rows must share one Bill-To and one Actual Receiver company.");
    }

    // Only the Bill-To company may create the Leg 2 invoice against itself
    // (it is the one claiming ITC / issuing the invoice) -- real
    // PROC_PLANT_TRANSFER_LIST:WRITE at that specific company, not just
    // membership (company-scope-write-acl-guard.mjs's own pattern; see
    // crcp_discrepancy.handlers.ts's canWriteCrcp() for why assertCompanyScope
    // alone is insufficient here).
    try {
      await assertCompanyScope(ctx, billTo);
    } catch {
      return settlementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    const forbidden = await requireCrcpWriteAccess(req, ctx, billTo, "WRITE");
    if (forbidden) return forbidden;

    const lines = Array.isArray(body.lines) ? body.lines as JsonRecord[] : [];
    if (lines.length === 0) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_INVALID_AMOUNTS", 400, "Invoice Quantity and Rate are required for every material.");
    }
    const tallyDate = toTrimmedString(body.tally_invoice_date);
    const today = todayIst();
    const earliest = earliestSettlementTallyDate(today);
    if (tallyDate > today) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_TALLY_DATE_FUTURE", 422, "Tally Invoice Date cannot be after today.");
    }
    if (earliest && tallyDate && tallyDate < earliest) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_PERIOD_CLOSED", 422,
        `That month is closed for settlement. Tally Invoice Date must be ${earliest.split("-").reverse().join("-")} or later.`);
    }
    const states = await fetchStateNames([billTo, actualReceiver]);

    // Quantities are matched and every amount is computed inside the function;
    // the browser's own totals are a preview only.
    const { data, error } = await serviceRoleClient
      .schema("erp_procurement")
      .rpc("create_settlement_invoice", {
        p_header: {
          tally_invoice_number: toTrimmedString(body.tally_invoice_number),
          tally_invoice_date: toTrimmedString(body.tally_invoice_date),
          posting_date: toTrimmedString(body.posting_date),
          currency_code: toTrimmedString(body.currency_code),
          freight_term: toTrimmedString(body.freight_term),
          payment_term_id: toTrimmedString(body.payment_term_id),
          gst_treatment: toTrimmedString(body.gst_treatment),
          gst_type: deriveSalesInvoiceGstType(states.get(billTo) ?? null, states.get(actualReceiver) ?? null),
          sending_cost_center_id: toTrimmedString(body.sending_cost_center_id),
          receiving_cost_center_id: toTrimmedString(body.receiving_cost_center_id),
          has_rebate: body.has_rebate === true,
          rebate_rate: toTrimmedString(body.rebate_rate),
          rebate_rate_uom_basis: toTrimmedString(body.rebate_rate_uom_basis),
          rebate_remarks: toTrimmedString(body.rebate_remarks),
          remarks: toTrimmedString(body.remarks),
          freight_amount: toTrimmedString(body.freight_amount),
          freight_gst_rate: toTrimmedString(body.freight_gst_rate),
          freight_gst_treatment: toTrimmedString(body.freight_gst_treatment),
          round_off: toTrimmedString(body.round_off),
        },
        p_grn_ids: grnIds,
        p_lines: lines.map((line) => ({
          material_id: toTrimmedString(line.material_id),
          invoice_quantity: toTrimmedString(line.invoice_quantity),
          rate_per_uom: toTrimmedString(line.rate_per_uom),
          gst_rate: toTrimmedString(line.gst_rate),
        })),
        p_actor: ctx.auth_user_id,
      });

    if (error) {
      if ((error as { code?: string }).code === "23505" && String(error.message).includes("settlement_invoice_tally_unique")) {
        return settlementErrorResponse(req, ctx, "SETTLEMENT_DUPLICATE_TALLY_INVOICE", 409, "This Tally Invoice Number and Date is already used.");
      }
      const code = toTrimmedString(error.message).split(":")[0] || "SETTLEMENT_CREATE_FAILED";
      return settlementErrorResponse(req, ctx, code, RPC_ERROR_STATUS[code] ?? 500, error.message ?? "Unable to create Settlement Invoice.");
    }

    return okResponse(data, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SETTLEMENT_CREATE_FAILED";
    return settlementErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

// "Settled" tab list: every settlement invoice this Bill-To company raised, reversed ones included.
export async function listSettlementInvoicesHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id")) || toTrimmedString(ctx.context.companyId);
    if (!companyId) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_COMPANY_REQUIRED", 400, "company_id is required.");
    }
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return settlementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    const { data, error } = await serviceRoleClient
      .schema("erp_procurement").from("settlement_invoice")
      .select("id, settlement_number, tally_invoice_number, tally_invoice_date, actual_receiver_company_id, total_invoice_value, status")
      .eq("bill_to_company_id", companyId)
      .order("tally_invoice_date", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(1000);
    if (error) throw new Error("SETTLEMENT_LIST_FAILED");
    const invoices = (data ?? []) as JsonRecord[];
    const companies = await fetchInChunks<JsonRecord>(collectIds(invoices, "actual_receiver_company_id"), (chunk) =>
      serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name").in("id", chunk));
    const labels = new Map(companies.map((row) => [String(row.id), `${row.company_code} — ${row.company_name}`]));
    const items = invoices.map((row) => ({
      ...row,
      actual_receiver_label: labels.get(String(row.actual_receiver_company_id)) ?? null,
    }));
    return okResponse({ items, total: items.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SETTLEMENT_LIST_FAILED";
    return settlementErrorResponse(req, ctx, code, 500, code);
  }
}

// "Settled" tab lookup -- types the Settlement Invoice's own Tally Invoice
// Number + Date (the primary user-facing identifier, same field the
// header itself is keyed on), returns the header + every GRN it covers,
// read-only.
export async function getSettlementByTallyInvoiceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const url = new URL(req.url);
    const tallyInvoiceNumber = toTrimmedString(url.searchParams.get("tally_invoice_number"));
    const tallyInvoiceDate = toTrimmedString(url.searchParams.get("tally_invoice_date"));
    // The list opens by id: a reversed invoice and its replacement can share one number and date.
    const invoiceId = toTrimmedString(url.searchParams.get("settlement_invoice_id"));
    if (!invoiceId && (!tallyInvoiceNumber || !tallyInvoiceDate)) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_LOOKUP_INVALID", 400, "tally_invoice_number and tally_invoice_date are required.");
    }

    let lookup = serviceRoleClient.schema("erp_procurement").from("settlement_invoice").select("*");
    lookup = invoiceId
      ? lookup.eq("id", invoiceId)
      : lookup.eq("tally_invoice_number", tallyInvoiceNumber).eq("tally_invoice_date", tallyInvoiceDate);
    const { data: invoice, error: invoiceError } = await lookup
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (invoiceError || !invoice) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_NOT_FOUND", 404, "No Settlement Invoice found for that Tally Invoice Number + Date.");
    }

    try {
      await assertCompanyScope(ctx, String(invoice.bill_to_company_id));
    } catch {
      return settlementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }

    const { data: coveredGrns } = await serviceRoleClient
      .schema("erp_procurement").from("goods_receipt")
      .select("id, grn_number, grn_date, received_qty, material_id, invoice_number, invoice_date")
      .eq("settlement_invoice_id", invoice.id);

    // The Settled tab shows the same full column set as PO12 Tab 1, so each covered GRN is returned in
    // the Tab 1 row shape (fetchCrcpDiscrepancyRows reads every candidate GRN, no window). A covered GRN it
    // does not return keeps a basic row built from the GRN itself, so a row is never silently dropped.
    const settledRows = await fetchCrcpDiscrepancyRows(String(invoice.bill_to_company_id), { settlementStatus: "SETTLED" });
    const settledRowByGrnId = new Map(settledRows.map((row) => [String(row.grn_id), row]));
    const coveredRows = ((coveredGrns ?? []) as JsonRecord[]).map((grn) => settledRowByGrnId.get(String(grn.id)) ?? {
      grn_id: grn.id,
      grn_number: grn.grn_number,
      grn_date: grn.grn_date,
      grn_qty: grn.received_qty,
      invoice_number: grn.invoice_number,
      invoice_date: grn.invoice_date,
      settlement_status: "SETTLED",
      settlement_invoice_id: invoice.id,
    });

    return okResponse({ invoice, lines: await fetchSettlementLines(String(invoice.id)), covered_grns: coveredRows }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SETTLEMENT_LOOKUP_FAILED";
    return settlementErrorResponse(req, ctx, code, 500, code);
  }
}

export async function reverseSettlementInvoiceHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const body = await parseBody(req);
    const settlementInvoiceId = toTrimmedString(body.settlement_invoice_id);
    if (!settlementInvoiceId) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_REVERSE_ID_REQUIRED", 400, "settlement_invoice_id is required.");
    }

    const { data: invoice, error: invoiceError } = await serviceRoleClient
      .schema("erp_procurement").from("settlement_invoice")
      .select("id, bill_to_company_id, status").eq("id", settlementInvoiceId).single();
    if (invoiceError || !invoice) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_NOT_FOUND", 404, "Settlement Invoice not found.");
    }
    try {
      await assertCompanyScope(ctx, String(invoice.bill_to_company_id));
    } catch {
      return settlementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    const forbidden = await requireCrcpWriteAccess(req, ctx, String(invoice.bill_to_company_id), "EDIT");
    if (forbidden) return forbidden;

    const { data, error } = await serviceRoleClient
      .schema("erp_procurement")
      .rpc("reverse_settlement_invoice", {
        p_settlement_invoice_id: settlementInvoiceId,
        p_actor: ctx.auth_user_id,
        p_reason: toTrimmedString(body.reason) || null,
      });

    if (error) {
      const code = toTrimmedString(error.message).split(":")[0] || "SETTLEMENT_REVERSE_FAILED";
      return settlementErrorResponse(req, ctx, code, RPC_ERROR_STATUS[code] ?? 500, error.message ?? "Unable to reverse Settlement Invoice.");
    }

    return okResponse(data, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SETTLEMENT_REVERSE_FAILED";
    return settlementErrorResponse(req, ctx, code, code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500, code);
  }
}

// AC01 "Settlement Invoice" column -> View/Print (locked 2026-10-04) --
// reuses SalesInvoicePrintPage.jsx's own InvoiceCopy component as-is;
// this handler only shapes Settlement data into the exact same prop shape
// that component already expects, with the "Delivery Note" slot carrying
// the internal Settlement Document Number + Date (origin-reference audit
// trail) rather than a real Delivery Challan. "Invoice No." stays the
// Tally Invoice Number (invoice.tally_invoice_number, already preferred by
// InvoiceCopy with no change needed there).
export async function getSettlementPrintDataHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const settlementInvoiceId = new URL(req.url).pathname.split("/").filter(Boolean)[4] ?? "";
    if (!settlementInvoiceId) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_PRINT_ID_REQUIRED", 400, "settlement_invoice_id is required.");
    }

    const { data: invoice, error: invoiceError } = await serviceRoleClient
      .schema("erp_procurement").from("settlement_invoice")
      .select("*").eq("id", settlementInvoiceId).single();
    if (invoiceError || !invoice) {
      return settlementErrorResponse(req, ctx, "SETTLEMENT_NOT_FOUND", 404, "Settlement Invoice not found.");
    }

    try {
      await assertCompanyScope(ctx, String(invoice.bill_to_company_id));
    } catch {
      try {
        await assertCompanyScope(ctx, String(invoice.actual_receiver_company_id));
      } catch {
        return settlementErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
      }
    }

    const [{ data: sellerCompany }, { data: buyerCompany }, invoiceLines, { data: paymentTerm }] = await Promise.all([
      serviceRoleClient.schema("erp_master").from("companies")
        .select("company_code, company_name, full_address, gst_number, state_name")
        .eq("id", String(invoice.bill_to_company_id)).maybeSingle(),
      serviceRoleClient.schema("erp_master").from("companies")
        .select("company_code, company_name, full_address, gst_number, state_name")
        .eq("id", String(invoice.actual_receiver_company_id)).maybeSingle(),
      fetchSettlementLines(settlementInvoiceId),
      invoice.payment_term_id
        ? serviceRoleClient.schema("erp_master").from("payment_terms_master")
          .select("name").eq("id", String(invoice.payment_term_id)).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    const gstType = invoice.gst_type === "IGST" ? "IGST" : "CGST_SGST";
    const taxSplit = (gstAmount: number) => ({
      cgst_amount: gstType === "CGST_SGST" ? gstAmount / 2 : 0,
      sgst_amount: gstType === "CGST_SGST" ? gstAmount / 2 : 0,
      igst_amount: gstType === "IGST" ? gstAmount : 0,
    });
    const lines: JsonRecord[] = invoiceLines.map((line) => {
      const quantity = Number(line.quantity ?? 0);
      const taxableValue = Number(line.taxable_value ?? 0);
      return {
        id: line.id,
        document_name: line.material_name,
        material_name: line.material_name,
        hsn_code: line.hsn_code ?? null,
        quantity,
        rate: quantity ? taxableValue / quantity : 0,
        uom_code: line.uom_code ?? null,
        taxable_value: taxableValue,
        gst_rate: Number(line.gst_rate ?? 0),
        ...taxSplit(Number(line.gst_amount ?? 0)),
      };
    });
    if (invoice.freight_amount != null) {
      lines.push({
        id: "freight",
        document_name: "Freight",
        material_name: "Freight",
        hsn_code: null,
        quantity: null,
        rate: null,
        uom_code: null,
        taxable_value: Number(invoice.freight_taxable_value ?? 0),
        gst_rate: Number(invoice.freight_gst_rate ?? 0),
        ...taxSplit(Number(invoice.freight_gst_amount ?? 0)),
      });
    }

    return okResponse({
      tally_invoice_number: invoice.tally_invoice_number,
      tally_invoice_date: invoice.tally_invoice_date,
      gst_type: gstType,
      payment_term_name: (paymentTerm as JsonRecord | null)?.name ?? null,
      seller: sellerCompany ? {
        company_name: sellerCompany.company_name,
        full_address: sellerCompany.full_address,
        gst_number: sellerCompany.gst_number,
        state_name: sellerCompany.state_name,
      } : null,
      bill_to_name: buyerCompany?.company_name ?? null,
      bill_to_address: buyerCompany?.full_address ?? null,
      bill_to_state: buyerCompany?.state_name ?? null,
      bill_to_gst_number: buyerCompany?.gst_number ?? null,
      ship_to_name: buyerCompany?.company_name ?? null,
      ship_to_address: buyerCompany?.full_address ?? null,
      ship_to_state: buyerCompany?.state_name ?? null,
      ship_to_gst_number: buyerCompany?.gst_number ?? null,
      // "Delivery Note" slot -- Settlement Document Number + Date (internal
      // SETTLEMENT series), the origin-reference audit trail for a
      // Settlement-origin invoice, never shown as the invoice's own primary
      // identity (that stays tally_invoice_number above, throughout).
      delivery_challan: {
        dc_number: invoice.settlement_number,
        dc_date: invoice.posting_date,
      },
      lines,
      round_off: Number(invoice.round_off ?? 0),
      total_gst_amount: Number(invoice.gst_amount ?? 0),
      total_invoice_value: Number(invoice.total_invoice_value ?? 0),
    }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "SETTLEMENT_PRINT_DATA_FAILED";
    return settlementErrorResponse(req, ctx, code, 500, code);
  }
}
