/*
 * File-ID: 16.6.1
 * File-Path: supabase/functions/api/_core/procurement/sto.handlers.ts
 * Gate: 16.6
 * Phase: 16
 * Domain: PROCUREMENT
 * Purpose: STO lifecycle handlers including dispatch, receipt confirmation, and sub-CSN transform.
 * Authority: Backend
 */

import type { ContextResolution } from "../../_pipeline/context.ts";
import { resolveUserDisplayNames } from "../../_shared/resolveUserDisplayNames.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { todayIsoInKolkata } from "../../_shared/dateUtils.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { clearStaleCsnReschedules, reinstateErrorStatus } from "./reinstate.shared.ts";
import { errorResponse, okResponse } from "../response.ts";
import { assertCompanyScope, isCompanyScopeAdminBypass } from "../../_shared/companyScope.ts";
import { readAclSnapshotDecisionAny } from "../../_shared/acl_snapshot.ts";
import { loadApproverWorkContextIds, matchesApprover, pickScopedApproverRules } from "../../_shared/workflow_scope.ts";
import { hasBlanketApprovalOverride } from "../../_shared/approval_override.ts";

type JsonRecord = Record<string, unknown>;
type ProcurementHandlerContext = {
  context: Extract<ContextResolution, { status: "RESOLVED" }>;
  request_id: string;
  auth_user_id: string;
  roleCode: string;
};
type StoRow = Record<string, unknown>;
type StoLineRow = Record<string, unknown>;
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
type PreparedStoLine = {
  material_id: string;
  quantity: number;
  uom_code: string;
  transfer_price: number;
  currency_code: string;
  payment_term_id: string;
  freight_term: string;
  remarks: string | null;
  has_rebate: boolean;
  rebate_rate: number | null;
  rebate_rate_uom_basis: string | null;
  rebate_remarks: string | null;
  expected_delivery_date: string | null;
  // Server-resolved (FG STO only): AC04 conversion cost per base unit added to transfer_price.
  conversion_cost_per_unit?: number | null;
  sending_storage_location_id?: string | null;
  receiving_storage_location_id?: string | null;
  source_csn_id?: string | null;
};

const STO_TYPES = new Set(["CONSIGNMENT_DISTRIBUTION", "INTER_PLANT"]);
const STO_STATUSES = new Set(["DRAFT", "PENDING_APPROVAL", "CREATED", "DISPATCHED", "RECEIVED", "CLOSED", "CANCELLED"]);
const STO_LINE_STATUSES = new Set(["OPEN", "RECEIVED", "KNOCKED_OFF"]);
const DELIVERY_TYPES = new Set(["STANDARD", "BULK", "TANKER"]);
const CURRENCY_CODES = new Set(["INR", "USD"]);
const STO_FREIGHT_TERMS = new Set(["FOR", "FREIGHT_SEPARATE", "FREIGHT_AT_ACTUALS", "EX_TRANSPORTER_GODOWN"]);
const MUTABLE_STO_AMENDMENT_FIELDS = new Set([
  "quantity",
  "transfer_price",
  "expected_delivery_date",
  "payment_term_id",
  "freight_term",
  "remarks",
  "sending_cost_center_id",
  "receiving_cost_center_id",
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

function collectAuthUserIds(value: unknown, ids: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectAuthUserIds(entry, ids);
    }
    return;
  }

  if (!value || typeof value !== "object") {
    return;
  }

  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (key.endsWith("_by")) {
      const authUserId = toTrimmedString(entryValue);
      if (authUserId) {
        ids.add(authUserId);
      }
      continue;
    }

    collectAuthUserIds(entryValue, ids);
  }
}

function attachUserDisplayFields<T>(
  value: T,
  displayNameMap: Map<string, string>,
): T {
  if (Array.isArray(value)) {
    return value.map((entry) => attachUserDisplayFields(entry, displayNameMap)) as T;
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  const record = value as Record<string, unknown>;
  const enriched: Record<string, unknown> = {};

  for (const [key, entryValue] of Object.entries(record)) {
    if (Array.isArray(entryValue) || (entryValue && typeof entryValue === "object")) {
      enriched[key] = attachUserDisplayFields(entryValue, displayNameMap);
    } else {
      enriched[key] = entryValue;
    }

    if (key.endsWith("_by")) {
      const authUserId = toTrimmedString(entryValue);
      if (authUserId) {
        enriched[`${key}_display`] = displayNameMap.get(authUserId) ?? authUserId;
      }
    }
  }

  return enriched as T;
}

async function enrichProcurementUserDisplays<T>(payload: T): Promise<T> {
  const authUserIds = new Set<string>();
  collectAuthUserIds(payload, authUserIds);
  const displayNameMap = await resolveUserDisplayNames([...authUserIds]);
  return attachUserDisplayFields(payload, displayNameMap);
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

function stoErrorResponse(
  req: Request,
  ctx: ProcurementHandlerContext,
  code: string,
  status: number,
  message: string,
): Response {
  return errorResponse(code, message, ctx.request_id, "NONE", status, {}, req);
}

function assertProcurementReadRole(_ctx: ProcurementHandlerContext): void {
  // Protected by upstream pipeline.
}

// Bookkeeping key note: acl.approver_map rows must reference a resource_code
// already registered in acl.module_resource_map (DB trigger-enforced), and
// PROC_STO_CREATE is a route-only companion resource with no
// erp_menu.menu_master row (same pattern as OM_VENDOR_CREATE) — so it can
// never satisfy that requirement. PROC_STO_LIST is already registered and is
// this resource's own sibling. This key is purely internal to this lookup;
// it does NOT change the route-level ACL gate, which stays
// PROC_STO_CREATE:APPROVE per route-acl-registry.ts, unchanged.
async function loadStoApproverRules(companyId: string): Promise<ApproverMapRow[]> {
  const { data, error } = await serviceRoleClient
    .schema("acl")
    .from("approver_map")
    .select("approver_user_id, approver_role_code, approver_work_context_id, resource_code, action_code, scope_type, subject_user_id, subject_work_context_id, subject_role_code, approval_stage")
    .eq("resource_code", "PROC_STO_LIST")
    .eq("action_code", "APPROVE")
    .eq("company_id", companyId);

  if (error) {
    throw new Error("PROCUREMENT_APPROVER_LOOKUP_FAILED");
  }

  return (data as ApproverMapRow[] | null) ?? [];
}

// Rank-based escalation chains (SUBJECT_ROLE scope_type) key off the
// creator's own role, not their identity — need a lookup since callers only
// pass the creator's user id.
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

// Same creator-scoped approval-chain mechanism as po.handlers.ts's
// assertProcurementHeadRole — see that function's comment for the full
// rationale. Configured-but-unscoped and fully-unconfigured both fall back
// to DIRECTOR, so a plain company-wide setup keeps working untouched.
async function assertStoApproverRole(
  ctx: ProcurementHandlerContext,
  companyId: string,
  createdBy?: string | null,
): Promise<void> {
  if (hasBlanketApprovalOverride(ctx)) {
    return;
  }

  const rules = await loadStoApproverRules(companyId);
  let isConfiguredApprover: boolean;

  if (rules.length === 0) {
    isConfiguredApprover = hasBlanketApprovalOverride(ctx);
  } else {
    const creatorRoleCode = createdBy ? await getUserRoleCode(createdBy) : null;
    const scopedRules = pickScopedApproverRules(
      {
        resource_code: "PROC_STO_LIST",
        action_code: "APPROVE",
        requester_auth_user_id: createdBy ?? null,
        requester_role_code: creatorRoleCode,
      },
      rules,
    );
    isConfiguredApprover = scopedRules.length > 0
      ? matchesApprover(scopedRules, {
        auth_user_id: ctx.auth_user_id,
        roleCode: ctx.roleCode,
        approverWorkContextIds: await loadApproverWorkContextIds(serviceRoleClient, ctx.auth_user_id, companyId),
      })
      : hasBlanketApprovalOverride(ctx);
  }

  if (!isConfiguredApprover) {
    throw new Error("PROCUREMENT_HEAD_REQUIRED");
  }

  if (createdBy && createdBy === ctx.auth_user_id && !hasBlanketApprovalOverride(ctx)) {
    throw new Error("PROCUREMENT_SELF_APPROVAL_FORBIDDEN");
  }
}

// §112 — must validate, not just resolve a fallback: an explicitly-requested
// companyId that is NOT one of the caller's own erp_map.user_companies rows
// throws COMPANY_SCOPE_VIOLATION rather than being silently honoured. Only
// used for the caller's OWN acting/sending company — never for a STO's
// receiving_company_id, which is legitimately a different counterparty.
async function getCompanyScope(ctx: ProcurementHandlerContext, requestedCompanyId?: string): Promise<string> {
  const scopedCompanyId = toTrimmedString(ctx.context.companyId);
  const companyId = toTrimmedString(requestedCompanyId) || scopedCompanyId;
  if (companyId) await assertCompanyScope(ctx, companyId);
  return companyId;
}

// listSTOsHandler fallback when neither a requested company_id nor
// ctx.context.companyId resolves to anything (e.g. a GLOBAL_ACL/MULTI-mode
// caller with no x-company-id header on this specific request) — without
// this, the list query's `if (companyId)` filter would be skipped entirely
// and return every company's STOs. Returns null for SA/GA (no restriction).
async function listStoScopedCompanyIds(ctx: ProcurementHandlerContext): Promise<string[] | null> {
  if (isCompanyScopeAdminBypass(ctx)) return null;
  const { data, error } = await serviceRoleClient
    .schema("erp_map")
    .from("user_companies")
    .select("company_id")
    .eq("auth_user_id", ctx.auth_user_id);
  if (error) throw new Error("COMPANY_SCOPE_VIOLATION");
  const rows = (data ?? []) as Array<{ company_id: string }>;
  return [...new Set(rows.map((row) => toTrimmedString(row.company_id)).filter(Boolean))];
}

async function generateProcurementDocNumber(docType: string): Promise<string> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .rpc("generate_doc_number", { p_doc_type: docType });

  if (error || !data) {
    console.error("STO_DOC_NUMBER_FAILED", JSON.stringify({ docType, error }));
    throw new Error(`PROCUREMENT_DOC_NUMBER_FAILED: ${error?.message ?? "no data returned"}`);
  }

  return String(data);
}

// Shared global series (§118.6) — one continuous counter for both PO groups
// and STOs, deliberately company-independent, so a Group Number resolves
// unambiguously to exactly one of the two tables.
async function generatePrintGroupNumber(): Promise<string> {
  return await generateProcurementDocNumber("PRINT_GROUP");
}

async function generateCompanyDocNumber(companyId: string, docType: string): Promise<string> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .rpc("generate_company_doc_number", {
      p_company_id: companyId,
      p_doc_type: docType,
    });

  if (error || !data) {
    console.error("STO_COMPANY_DOC_NUMBER_FAILED", JSON.stringify({ companyId, docType, error }));
    throw new Error(`PROCUREMENT_DOC_NUMBER_FAILED: ${error?.message ?? "no data returned"}`);
  }

  return String(data);
}

async function fetchSto(stoId: string): Promise<StoRow> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("stock_transfer_order")
    .select("*")
    .eq("id", stoId)
    .single();

  if (error || !data) {
    throw new Error("STO_NOT_FOUND");
  }

  return data as StoRow;
}

// Was comparing against the session's active company instead of validating
// real company membership via the shared assertCompanyScope helper -- same
// bug class fixed in inward_qa/sfg_qa/rtv/invoice_verification/landed_cost/
// sales_order/pto handlers: a multi-company user whose active session
// company wasn't sending/receiving (but who is genuinely a member of one of
// them) would 403. Passes if the caller has real membership on EITHER
// company (mirrors the original sending-OR-receiving intent), and still
// carries assertCompanyScope's own SA/GA/admin bypass.
async function assertStoVisibleToContext(ctx: ProcurementHandlerContext, sto: StoRow): Promise<void> {
  try {
    await assertCompanyScope(ctx, toTrimmedString(sto.sending_company_id));
    return;
  } catch {
    // fall through to receiving company check
  }
  try {
    await assertCompanyScope(ctx, toTrimmedString(sto.receiving_company_id));
  } catch {
    throw new Error("STO_SCOPE_VIOLATION");
  }
}

async function fetchStoLines(stoId: string): Promise<StoLineRow[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("stock_transfer_order_line")
    .select("*")
    .eq("sto_id", stoId)
    .order("line_number", { ascending: true });

  if (error) {
    throw new Error("STO_LINE_FETCH_FAILED");
  }

  return (data ?? []) as StoLineRow[];
}

async function getStoApprovalLog(stoId: string): Promise<JsonRecord[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("sto_approval_log")
    .select("*")
    .eq("sto_id", stoId)
    .order("actioned_at", { ascending: false });

  if (error) {
    console.error("STO_APPROVAL_LOG_FETCH_FAILED", JSON.stringify({ stoId, error }));
    throw new Error(`STO_APPROVAL_LOG_FETCH_FAILED: ${error.message}`);
  }

  return (data as JsonRecord[] | null) ?? [];
}

async function getStoAmendmentLog(stoId: string): Promise<JsonRecord[]> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("sto_amendment_log")
    .select("*")
    .eq("sto_id", stoId)
    .order("amended_at", { ascending: false });

  if (error) {
    console.error("STO_AMENDMENT_LOG_FETCH_FAILED", JSON.stringify({ stoId, error }));
    throw new Error(`STO_AMENDMENT_LOG_FETCH_FAILED: ${error.message}`);
  }

  return (data as JsonRecord[] | null) ?? [];
}

async function fetchStoDeliveryChallans(stoId: string) {
  const { data: sources, error } = await serviceRoleClient.schema("erp_procurement")
    .from("delivery_challan_source").select("dc_id").eq("source_type", "STO").eq("source_id", stoId);
  if (error) throw new Error("STO_DC_SOURCE_FETCH_FAILED");
  const ids = [...new Set((sources ?? []).map((row) => String(row.dc_id)))];
  let query = serviceRoleClient.schema("erp_procurement").from("delivery_challan").select("*");
  query = ids.length ? query.or(`sto_id.eq.${stoId},id.in.(${ids.join(",")})`) : query.eq("sto_id", stoId);
  return await query.order("created_at", { ascending: false });
}

async function hydrateSto(stoId: string, ctx?: ProcurementHandlerContext): Promise<JsonRecord> {
  const sto = await fetchSto(stoId);
  if (ctx) {
    await assertStoVisibleToContext(ctx, sto);
  }
  const [lines, dcResp, gateExitResp, approvalLog, amendmentLog] = await Promise.all([
    fetchStoLines(stoId),
    fetchStoDeliveryChallans(stoId),
    serviceRoleClient
      .schema("erp_procurement")
      .from("gate_exit_outbound")
      .select("*")
      .eq("sto_id", stoId)
      .order("created_at", { ascending: false }),
    getStoApprovalLog(stoId),
    getStoAmendmentLog(stoId),
  ]);

  if (dcResp.error) throw new Error("STO_DC_FETCH_FAILED");
  if (gateExitResp.error) throw new Error("STO_GXO_FETCH_FAILED");

  // CRCP (Cross Company) — §3.7 Point 3.2.2. Raw company_ids for the Detail
  // page's header-level edit multi-select.
  const { data: crcpRows } = await serviceRoleClient
    .schema("erp_procurement")
    .from("stock_transfer_order_crcp_company")
    .select("company_id")
    .eq("sto_id", stoId);
  const crcpCompanyIds = [...new Set((crcpRows ?? []).map((row: JsonRecord) => toTrimmedString(row.company_id)).filter(Boolean))];

  return await enrichProcurementUserDisplays({
    ...sto,
    lines,
    delivery_challans: dcResp.data ?? [],
    gate_exit_outbound: gateExitResp.data ?? [],
    approval_log: approvalLog,
    amendment_log: amendmentLog,
    crcp_company_ids: crcpCompanyIds,
  });
}

async function getSubCsnById(csnId: string, companyId: string): Promise<JsonRecord> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("consignment_note")
    .select("*")
    .eq("id", csnId)
    .eq("company_id", companyId)
    .single();

  if (error || !data) {
    throw new Error("CSN_NOT_FOUND");
  }

  return data as JsonRecord;
}

async function getPurchaseOrderById(poId: string): Promise<JsonRecord | null> {
  if (!poId) return null;
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("purchase_order")
    .select("id, po_number, status")
    .eq("id", poId)
    .maybeSingle();

  if (error) {
    throw new Error("PROCUREMENT_PO_LOOKUP_FAILED");
  }

  return (data as JsonRecord | null) ?? null;
}

async function getPurchaseOrderLineById(lineId: string): Promise<JsonRecord | null> {
  if (!lineId) return null;
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("purchase_order_line")
    .select("id, line_status")
    .eq("id", lineId)
    .maybeSingle();

  if (error) {
    throw new Error("PROCUREMENT_PO_LINE_LOOKUP_FAILED");
  }

  return (data as JsonRecord | null) ?? null;
}

async function getPaymentTermRow(paymentTermId: string): Promise<JsonRecord | null> {
  if (!paymentTermId) return null;
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("payment_terms_master")
    .select("*")
    .eq("id", paymentTermId)
    .maybeSingle();

  if (error) {
    throw new Error("PROCUREMENT_PAYMENT_TERM_LOOKUP_FAILED");
  }

  return (data as JsonRecord | null) ?? null;
}

async function getPaymentTermRowsByIds(paymentTermIds: string[]): Promise<Map<string, JsonRecord>> {
  const uniqueIds = [...new Set(paymentTermIds.filter(Boolean))];
  const map = new Map<string, JsonRecord>();
  if (uniqueIds.length === 0) return map;

  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("payment_terms_master")
    .select("*")
    .in("id", uniqueIds);

  if (error) {
    throw new Error("PROCUREMENT_PAYMENT_TERM_LOOKUP_FAILED");
  }

  for (const row of ((data as JsonRecord[] | null) ?? [])) {
    map.set(toTrimmedString(row.id), row);
  }
  return map;
}

async function getCostCenterRow(costCenterId: string): Promise<JsonRecord | null> {
  if (!costCenterId) return null;
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("cost_center_master")
    .select("id")
    .eq("id", costCenterId)
    .maybeSingle();

  if (error) {
    throw new Error("PROCUREMENT_COST_CENTER_LOOKUP_FAILED");
  }

  return (data as JsonRecord | null) ?? null;
}

async function getCompanyRow(companyId: string): Promise<JsonRecord | null> {
  if (!companyId) return null;
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("companies")
    .select("id, gst_number")
    .eq("id", companyId)
    .maybeSingle();

  if (error) {
    throw new Error("PROCUREMENT_COMPANY_LOOKUP_FAILED");
  }

  return (data as JsonRecord | null) ?? null;
}

function parseStoLineInput(
  line: JsonRecord,
  index: number,
  options?: { fallbackQuantity?: number | null; fallbackUomCode?: string | null },
): PreparedStoLine {
  const materialId = toTrimmedString(line.material_id);
  const quantity = parsePositiveNumber(line.quantity) ?? options?.fallbackQuantity ?? null;
  const uomCode = toTrimmedString(line.uom_code) || toTrimmedString(options?.fallbackUomCode);
  const transferPrice = parsePositiveNumber(line.transfer_price);
  const paymentTermId = toTrimmedString(line.payment_term_id);
  const freightTerm = toUpperTrimmedString(line.freight_term);
  const hasRebate = line.has_rebate === true;
  const rebateRate = parseNullableNumber(line.rebate_rate);
  const rebateBasis = toTrimmedString(line.rebate_rate_uom_basis) || null;

  if (!materialId || !quantity || !transferPrice || !paymentTermId || !freightTerm) {
    throw new Error(`Each STO line requires material, quantity, rate, payment term, and freight term. (line ${index + 1})`);
  }
  if (!uomCode) {
    throw new Error(`Each STO line requires a UOM code. (line ${index + 1})`);
  }
  if (!STO_FREIGHT_TERMS.has(freightTerm)) {
    throw new Error(`Each STO line requires a valid freight term. (line ${index + 1})`);
  }
  if (hasRebate && (!rebateRate || !rebateBasis)) {
    throw new Error(`Each rebate-enabled STO line requires a rebate rate and basis. (line ${index + 1})`);
  }

  return {
    material_id: materialId,
    quantity,
    uom_code: uomCode,
    transfer_price: transferPrice,
    currency_code: (() => {
      const value = toUpperTrimmedString(line.currency_code || line.transfer_price_currency || "INR");
      return CURRENCY_CODES.has(value) ? value : "INR";
    })(),
    payment_term_id: paymentTermId,
    freight_term: freightTerm,
    remarks: toTrimmedString(line.remarks) || null,
    has_rebate: hasRebate,
    rebate_rate: hasRebate ? rebateRate : null,
    rebate_rate_uom_basis: hasRebate ? rebateBasis : null,
    rebate_remarks: hasRebate ? (toTrimmedString(line.rebate_remarks) || null) : null,
    expected_delivery_date: toTrimmedString(line.expected_delivery_date) || null,
    sending_storage_location_id: line.sending_storage_location_id !== undefined ? (toTrimmedString(line.sending_storage_location_id) || null) : undefined,
    receiving_storage_location_id: line.receiving_storage_location_id !== undefined ? (toTrimmedString(line.receiving_storage_location_id) || null) : undefined,
    source_csn_id: line.source_csn_id !== undefined ? (toTrimmedString(line.source_csn_id) || null) : undefined,
  };
}

async function getLastUsedPaymentTermForStoPair(
  sendingCompanyId: string,
  receivingCompanyId: string,
): Promise<string | null> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("stock_transfer_order")
    .select("id, created_at, lines:stock_transfer_order_line(payment_term_id)")
    .eq("sending_company_id", sendingCompanyId)
    .eq("receiving_company_id", receivingCompanyId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error("STO_LAST_PAYMENT_TERM_LOOKUP_FAILED");
  }

  const rows = Array.isArray(data?.lines) ? data.lines : [];
  const paymentTermId = toTrimmedString(rows[0]?.payment_term_id);
  return paymentTermId || null;
}

async function getNextStoAmendmentNumber(stoId: string): Promise<number> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("sto_amendment_log")
    .select("amendment_number")
    .eq("sto_id", stoId)
    .order("amendment_number", { ascending: false })
    .limit(1);

  if (error) {
    throw new Error("STO_AMENDMENT_SEQUENCE_FAILED");
  }

  const latest = Array.isArray(data) && data.length > 0
    ? Number(data[0]?.amendment_number ?? 0)
    : 0;
  return latest + 1;
}

async function insertStoApprovalLog(input: {
  stoId: string;
  action: "APPROVED" | "REJECTED" | "ESCALATED";
  fromStatus: string;
  toStatus: string;
  remarks?: string | null;
  actionedBy: string;
}): Promise<void> {
  const { error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("sto_approval_log")
    .insert({
      sto_id: input.stoId,
      action: input.action,
      from_status: input.fromStatus,
      to_status: input.toStatus,
      remarks: input.remarks ?? null,
      actioned_by: input.actionedBy,
    });

  if (error) {
    throw new Error("STO_APPROVAL_LOG_INSERT_FAILED");
  }
}

function buildCsnForInterPlantStoLine(input: {
  sto: StoRow;
  line: StoLineRow;
  csnNumber: string;
  actionedBy: string;
  deliveryType: string;
  sendingCompanyHasGst: boolean;
  lcRequired: boolean;
}): JsonRecord {
  const paymentTermId = toTrimmedString(input.line.payment_term_id);
  return {
    csn_number: input.csnNumber,
    csn_type: input.sendingCompanyHasGst ? "DOMESTIC" : "IMPORT",
    delivery_type: DELIVERY_TYPES.has(input.deliveryType) ? input.deliveryType : "STANDARD",
    status: "ORD",
    company_id: input.sto.receiving_company_id,
    consignee_company_id: null,
    vendor_id: input.sto.sending_company_id,
    material_id: input.line.material_id,
    po_id: null,
    po_line_id: null,
    sto_id: input.sto.id,
    sto_line_id: input.line.id,
    po_qty: Number(input.line.quantity ?? 0),
    dispatch_qty: 0,
    po_uom_code: input.line.uom_code,
    payment_term_id: paymentTermId || null,
    lc_required: input.lcRequired,
    has_rebate: input.line.has_rebate === true,
    rebate_remarks: input.line.rebate_remarks ?? null,
    created_by: input.actionedBy,
    is_mother_csn: false,
    mother_csn_id: null,
  };
}

// An FG STO (every line is an FG material) takes its CSN numbers from the separate FG_STO_CSN series
// (31xxxxxxxx); PO and RM/PM/INT STO CSNs keep the global CSN series (30xxxxxxxx).
async function isFgStoLines(lines: StoLineRow[]): Promise<boolean> {
  const materialIds = [...new Set(lines.map((line) => toTrimmedString(line.material_id)).filter(Boolean))];
  if (materialIds.length === 0) return false;
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("material_master")
    .select("id, material_type")
    .in("id", materialIds);
  if (error) throw new Error("STO_MATERIAL_TYPE_LOOKUP_FAILED");
  const rows = (data ?? []) as JsonRecord[];
  return rows.length === materialIds.length && rows.every((row) => toUpperTrimmedString(row.material_type) === "FG");
}

async function prepareCsnsForSto(sto: StoRow, lines: StoLineRow[], actor: string): Promise<JsonRecord[]> {
  if (sto.sto_type !== "INTER_PLANT") return [];
  const company = await getCompanyRow(toTrimmedString(sto.sending_company_id));
  const terms = await getPaymentTermRowsByIds(lines.map((line) => toTrimmedString(line.payment_term_id)));
  const csnDocType = (await isFgStoLines(lines)) ? "FG_STO_CSN" : "CSN";
  return await Promise.all(lines.map(async (line) => buildCsnForInterPlantStoLine({
    sto, line, actionedBy: actor, csnNumber: await generateProcurementDocNumber(csnDocType),
    deliveryType: toUpperTrimmedString(sto.delivery_type) || "STANDARD",
    sendingCompanyHasGst: Boolean(toTrimmedString(company?.gst_number)),
    lcRequired: toUpperTrimmedString(terms.get(toTrimmedString(line.payment_term_id))?.payment_method) === "LC",
  })));
}

async function transitionSto(
  sto: StoRow,
  nextStatus: string,
  actor: string,
  remarks: string | null,
  // A reinstated STO whose cancelled CSNs were just restored must not get new ones.
  options: { skipCsnCreation?: boolean } = {},
): Promise<void> {
  const csns = nextStatus === "CREATED" && !options.skipCsnCreation
    ? await prepareCsnsForSto(sto, await fetchStoLines(String(sto.id)), actor)
    : [];
  const { error } = await serviceRoleClient.schema("erp_procurement").rpc("transition_sto_atomic", {
    p_sto_id: sto.id, p_from_status: sto.status, p_to_status: nextStatus,
    p_actor: actor, p_remarks: remarks, p_csns: csns,
  });
  if (error) { console.error("STO_TRANSITION_FAILED", error); throw new Error(error.message); }
}

async function persistSto(header: JsonRecord, lines: JsonRecord[]): Promise<StoRow> {
  const { data, error } = await serviceRoleClient.schema("erp_procurement").rpc("create_sto_atomic", {
    p_header: header, p_lines: lines,
  });
  if (error) {
    console.error("STO_CREATE_DATABASE_ERROR", error);
    throw new Error(error.code === "23505" ? "STO_NUMBER_ALREADY_EXISTS" : error.message);
  }
  return data as StoRow;
}

async function inactivateLinkedCsnsForSto(input: {
  stoId: string;
  reasonCode: "CAN" | "KOF";
  reason: string;
  actionedBy: string;
  clearStoLink?: boolean;
  eligibleStatuses?: string[];
  // consignment_note has no sto_line_id column (unlike po_line_id for PO) --
  // one CSN per STO line, but linked only via sto_id + material_id. A
  // line-scoped knock-off must narrow by material to avoid touching a
  // sibling line's CSN for a different material on the same STO.
  materialId?: string;
  stoLineId?: string;
}): Promise<void> {
  let query = serviceRoleClient
    .schema("erp_procurement")
    .from("consignment_note")
    .select("id, status")
    .eq("sto_id", input.stoId)
    .in("status", input.eligibleStatuses ?? ["ORD", "TRN", "GED"]);
  if (input.materialId) {
    query = input.stoLineId ? query.eq("sto_line_id", input.stoLineId) : query.eq("material_id", input.materialId);
  }
  const { data: rows, error: fetchError } = await query;

  if (fetchError) {
    throw new Error("PROCUREMENT_CSN_UPDATE_FAILED");
  }

  const nowIso = new Date().toISOString();
  for (const row of (rows as JsonRecord[] | null) ?? []) {
    const csnId = toTrimmedString(row.id);
    if (!csnId) {
      continue;
    }

    const { error: updateError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("consignment_note")
      .update({
        status: input.reasonCode,
        remarks: input.reason,
        inactive_reason_code: input.reasonCode,
        inactive_from_status: toUpperTrimmedString(row.status) || null,
        inactive_at: nowIso,
        inactive_by: input.actionedBy,
        sto_id: input.clearStoLink === true ? null : undefined,
        last_updated_at: nowIso,
        last_updated_by: input.actionedBy,
      })
      .eq("id", csnId);

    if (updateError) {
      throw new Error("PROCUREMENT_CSN_UPDATE_FAILED");
    }
  }
}

async function buildConsignmentStoFromSubCsns(input: {
  csnIds: string[];
  sendingCompanyId: string;
  receivingCompanyId: string;
  sendingCostCenterId: string;
  receivingCostCenterId: string;
  stoDate: string;
  remarks: string | null;
  lineConfigs: Map<string, JsonRecord>;
  actionedBy: string;
  openingNumber?: string;
  deliveryType?: string;
}): Promise<StoRow> {
  let sto: StoRow | null = null;
  let nextLineNumber = 1;
  const payloads: JsonRecord[] = [];
  if (new Set(input.csnIds).size !== input.csnIds.length) throw new Error("CSN_SELECTION_DUPLICATE");
  // Same lane rule as createSTOHandler (this builder is also reached from the Sub-CSN transform).
  if (!input.openingNumber && await resolveStoLaneTransitDays(input.sendingCompanyId, input.receivingCompanyId, input.stoDate) == null) {
    throw new Error("STO_LANE_LEAD_TIME_MISSING");
  }

  // DEPENDENT: this transform incrementally creates one STO header and line ordering from prior CSN-linked state, so iteration order is significant.
  for (const csnId of input.csnIds) {
    const subCsn = await getSubCsnById(csnId, input.sendingCompanyId);
    const motherCsnId = toTrimmedString(subCsn.mother_csn_id);
    if (!motherCsnId) {
      throw new Error("SUB_CSN_REQUIRED");
    }
    if (toTrimmedString(subCsn.sto_id)) {
      throw new Error("CSN_ALREADY_LINKED_TO_STO");
    }
    const subStatus = toUpperTrimmedString(subCsn.status);
    if (subStatus !== "ORD" && subStatus !== "TRN") {
      throw new Error("CSN_STO_LINK_BLOCKED");
    }
    const consigneeCompanyId = toTrimmedString(subCsn.consignee_company_id);
    if (consigneeCompanyId && consigneeCompanyId !== input.receivingCompanyId) {
      throw new Error("CSN_CONSIGNEE_COMPANY_MISMATCH");
    }

    const mother = await getSubCsnById(motherCsnId, input.sendingCompanyId);
    if (toTrimmedString(mother.company_id) !== input.sendingCompanyId) {
      throw new Error("CSN_SOURCE_COMPANY_MISMATCH");
    }

    const po = await getPurchaseOrderById(toTrimmedString(subCsn.po_id));
    if (!po || toUpperTrimmedString(po.status) === "CANCELLED") {
      throw new Error("PROCUREMENT_PO_CANCELLED");
    }

    const poLine = await getPurchaseOrderLineById(toTrimmedString(subCsn.po_line_id));
    if (!poLine || toUpperTrimmedString(poLine.line_status) === "KNOCKED_OFF") {
      throw new Error("PROCUREMENT_PO_LINE_KNOCKED_OFF");
    }

    if (!sto) {
      sto = {
        sto_number: input.openingNumber || await generateCompanyDocNumber(input.receivingCompanyId, "STO"),
        sto_date: input.stoDate, sto_type: "CONSIGNMENT_DISTRIBUTION",
        sending_company_id: input.sendingCompanyId, receiving_company_id: input.receivingCompanyId,
        sending_cost_center_id: input.sendingCostCenterId, receiving_cost_center_id: input.receivingCostCenterId,
        related_csn_id: csnId, status: "CREATED", is_opening_sto: Boolean(input.openingNumber),
        delivery_type: input.deliveryType || "STANDARD", remarks: input.remarks,
        group_number: await generatePrintGroupNumber(), created_by: input.actionedBy, last_updated_by: input.actionedBy,
      };
    }

    const lineConfig = input.lineConfigs.get(csnId) ?? {};
    const dispatchQty = parsePositiveNumber(subCsn.dispatch_qty) ?? parsePositiveNumber(subCsn.po_qty) ?? 0;
    if (!dispatchQty) {
      throw new Error("STO_LINE_INVALID");
    }

    payloads.push({
        source_csn_id: csnId,
        line_number: nextLineNumber,
        material_id: subCsn.material_id,
        sending_storage_location_id: lineConfig.sending_storage_location_id ?? null,
        receiving_storage_location_id: lineConfig.receiving_storage_location_id ?? null,
        quantity: dispatchQty,
        uom_code: lineConfig.uom_code || toTrimmedString(subCsn.po_uom_code),
        transfer_price: lineConfig.transfer_price,
        transfer_price_currency: lineConfig.currency_code,
        currency_code: lineConfig.currency_code,
        payment_term_id: lineConfig.payment_term_id,
        freight_term: lineConfig.freight_term,
        gst_terms: null,
        gst_rate: null,
        gst_amount: null,
        remarks: lineConfig.remarks,
        has_rebate: lineConfig.has_rebate,
        rebate_rate: lineConfig.rebate_rate,
        rebate_rate_uom_basis: lineConfig.rebate_rate_uom_basis,
        rebate_remarks: lineConfig.rebate_remarks,
        expected_delivery_date: lineConfig.expected_delivery_date,
        balance_qty: dispatchQty,
    });

    nextLineNumber += 1;
  }

  if (!sto) {
    throw new Error("STO_TRANSFORM_FAILED");
  }

  return await persistSto(sto, payloads);
}

export async function createSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  return await createStoFromBody(req, ctx, null);
}

async function createStoFromBody(
  req: Request,
  ctx: ProcurementHandlerContext,
  presetBody: JsonRecord | null,
  conversionCostByLine?: Array<number | null>,
  isFgSto = false,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = presetBody ?? await parseBody(req);
    const isOpeningSto = body.is_opening_sto === true;
    const stoType = toUpperTrimmedString(body.sto_type);
    const sendingCompanyId = await getCompanyScope(ctx, toTrimmedString(body.sending_company_id));
    const receivingCompanyId = toTrimmedString(body.receiving_company_id);
    const sendingCostCenterId = toTrimmedString(body.sending_cost_center_id);
    const receivingCostCenterId = toTrimmedString(body.receiving_cost_center_id);
    const stoDate = toTrimmedString(body.sto_date) || todayIsoDate();
    const deliveryType = toUpperTrimmedString(body.delivery_type || "STANDARD");
    const relatedCsnId = toTrimmedString(body.related_csn_id) || null;
    const lines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];

    if (!STO_TYPES.has(stoType) || !sendingCompanyId || !receivingCompanyId || lines.length === 0) {
      return stoErrorResponse(req, ctx, "STO_CREATE_INVALID", 400, "sto_type, sending_company_id, receiving_company_id, and lines are required.");
    }
    if (!DELIVERY_TYPES.has(deliveryType)) {
      return stoErrorResponse(req, ctx, "STO_DELIVERY_TYPE_INVALID", 400, "delivery_type must be STANDARD, BULK, or TANKER.");
    }
    // §3.7 "Bulk PO/STO — Effective Date + Cutoff mechanism" — mandatory only for BULK.
    const effectiveStartDate = toTrimmedString(body.effective_start_date) || null;
    if (deliveryType === "BULK" && !effectiveStartDate) {
      return stoErrorResponse(req, ctx, "STO_EFFECTIVE_DATE_REQUIRED", 400, "Effective Start Date is required for Bulk delivery type.");
    }
    if (!sendingCostCenterId || !receivingCostCenterId) {
      return stoErrorResponse(req, ctx, "STO_COST_CENTER_REQUIRED", 400, "Sending and receiving cost centers are required.");
    }
    if (!(await getCostCenterRow(sendingCostCenterId)) || !(await getCostCenterRow(receivingCostCenterId))) {
      return stoErrorResponse(req, ctx, "STO_COST_CENTER_INVALID", 400, "A selected STO cost center was not found.");
    }

    if (sendingCompanyId === receivingCompanyId) throw new Error("STO_COMPANIES_MUST_DIFFER");
    // Every non-opening STO (both types) needs a company-to-company lead time lane; without it
    // the CSN's ETA to plant would silently be the LR date. Opening (historical) STOs are exempt.
    if (!isOpeningSto) {
      const laneDays = await resolveStoLaneTransitDays(sendingCompanyId, receivingCompanyId, stoDate);
      if (laneDays == null) {
        return stoErrorResponse(
          req, ctx, "STO_LANE_LEAD_TIME_MISSING", 422,
          "No company-to-company lead time exists for this sending/receiving pair. Add it in Lead Time Masters > Company to Company, then create the STO.",
        );
      }
    }
    const openingStoNumber = toTrimmedString(body.sto_number);
    if (isOpeningSto && !openingStoNumber) throw new Error("PROCUREMENT_OPENING_STO_NUMBER_REQUIRED");

    const preparedLines: PreparedStoLine[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      try {
        preparedLines.push(parseStoLineInput(line, index));
      } catch (lineError) {
        const code = lineError instanceof Error ? lineError.message : "STO_LINE_INVALID";
        return stoErrorResponse(req, ctx, "STO_LINE_INVALID", 400, code);
      }
    }
    if (conversionCostByLine) {
      preparedLines.forEach((preparedLine, index) => {
        preparedLine.conversion_cost_per_unit = conversionCostByLine[index] ?? null;
      });
    }
    // Freight is resolved at invoice-group level.  One STO must therefore
    // carry one unambiguous freight term; never silently take the first line.
    if (new Set(preparedLines.map((line) => line.freight_term)).size !== 1) {
      return stoErrorResponse(req, ctx, "STO_FREIGHT_TERM_CONFLICT", 400, "Every line in one STO must have the same freight term.");
    }

    if (stoType === "CONSIGNMENT_DISTRIBUTION") {
      const csnIds = preparedLines.map((line) => line.source_csn_id).filter(Boolean) as string[];
      if (csnIds.length === 0 || csnIds.length !== preparedLines.length) {
        return stoErrorResponse(req, ctx, "CSN_SELECTION_REQUIRED", 400, "Each consignment STO line requires a source sub-CSN.");
      }

      const lineConfigs = new Map<string, PreparedStoLine>();
      for (const line of preparedLines) {
        lineConfigs.set(toTrimmedString(line.source_csn_id), line);
      }

      const sto = await buildConsignmentStoFromSubCsns({
        csnIds,
        openingNumber: isOpeningSto ? openingStoNumber : undefined,
        deliveryType,
        sendingCompanyId,
        receivingCompanyId,
        sendingCostCenterId,
        receivingCostCenterId,
        stoDate,
        remarks: toTrimmedString(body.remarks) || null,
        lineConfigs,
        actionedBy: ctx.auth_user_id,
      });

      return okResponse(await hydrateSto(String(sto.id), ctx), ctx.request_id, req);
    }

    const header = {
      // FG STO is created and owned by the SENDING company (Stores/Accounts/Logistics),
      // so its number comes from the sender's STO series (e.g. ASCS...), not the receiver's.
      // RM/PM/INT STO keeps the receiving company's series as before.
      sto_number: isOpeningSto ? openingStoNumber : await generateCompanyDocNumber(isFgSto ? sendingCompanyId : receivingCompanyId, "STO"),
      sto_date: stoDate, sto_type: stoType, sending_company_id: sendingCompanyId,
      receiving_company_id: receivingCompanyId, sending_cost_center_id: sendingCostCenterId,
      receiving_cost_center_id: receivingCostCenterId, related_csn_id: relatedCsnId,
      status: "DRAFT", is_opening_sto: isOpeningSto, delivery_type: deliveryType,
      effective_start_date: effectiveStartDate,
      remarks: toTrimmedString(body.remarks) || null, group_number: await generatePrintGroupNumber(),
      created_by: ctx.auth_user_id, last_updated_by: ctx.auth_user_id,
    };
    const linePayload = [];
    for (let index = 0; index < preparedLines.length; index += 1) {
      const line = preparedLines[index];
      linePayload.push({
        line_number: index + 1,
        material_id: line.material_id,
        sending_storage_location_id: line.sending_storage_location_id ?? null,
        receiving_storage_location_id: line.receiving_storage_location_id ?? null,
        quantity: line.quantity,
        uom_code: line.uom_code,
        transfer_price: line.transfer_price,
        conversion_cost_per_unit: line.conversion_cost_per_unit ?? null,
        transfer_price_currency: line.currency_code,
        currency_code: line.currency_code,
        payment_term_id: line.payment_term_id,
        freight_term: line.freight_term,
        // Item GST is decided in SO02 at invoice preparation, never by the
        // STO creator.  Keep compatibility columns empty for new documents.
        gst_terms: null,
        gst_rate: null,
        gst_amount: null,
        remarks: line.remarks,
        has_rebate: line.has_rebate,
        rebate_rate: line.rebate_rate,
        rebate_rate_uom_basis: line.rebate_rate_uom_basis,
        rebate_remarks: line.rebate_remarks,
        expected_delivery_date: line.expected_delivery_date,
        balance_qty: line.quantity,
      });
    }

    const sto = await persistSto(header, linePayload);

    // FG STO needs no approval (business owner, 2026-11-03): confirm straight to CREATED so
    // its CSNs are built and it is immediately pickable in the Delivery Order (SO03).
    if (isFgSto) {
      await transitionSto(await fetchSto(String(sto.id)), "CREATED", ctx.auth_user_id, "FG STO auto-confirmed (no approval required)");
    }

    return okResponse(await hydrateSto(String(sto.id), ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_CREATE_FAILED";
    console.error("STO_CREATE_HANDLER_ERROR", code, error);
    const status = code === "STO_NUMBER_ALREADY_EXISTS" ? 409 : /INVALID|REQUIRED|DUPLICATE|MISMATCH|MUST_DIFFER|ALREADY_LINKED/.test(code) ? 400 : 500;
    return stoErrorResponse(req, ctx, code, status, code === "STO_NUMBER_ALREADY_EXISTS" ? "An STO with this number already exists. Open that STO to review or confirm it instead of creating another." : code);
  }
}

// STO carries no material-type restriction of its own (unlike Sales Order's RM/PM-only
// gate) -- it moves any material between companies. The "RM/PM Sale" combined page (SO +
// STO tabs) needs an RM/PM-only view of STOs for that presentation, so this filters the
// already-fetched header rows down to ones whose every line is one of the allowed types.
async function filterStosByMaterialTypes(stos: StoRow[], allowedTypes: string[]): Promise<StoRow[]> {
  const stoIds = stos.map((sto) => String(sto.id));
  if (stoIds.length === 0) return [];

  const { data: lineRows, error: lineError } = await serviceRoleClient
    .schema("erp_procurement")
    .from("stock_transfer_order_line")
    .select("sto_id, material_id")
    .in("sto_id", stoIds);
  if (lineError) {
    throw new Error("STO_LINE_FETCH_FAILED");
  }
  const lines = (lineRows ?? []) as { sto_id: string; material_id: string }[];
  const materialIds = [...new Set(lines.map((l) => String(l.material_id)))];

  const materialTypeMap = new Map<string, string>();
  if (materialIds.length > 0) {
    const { data: materialRows, error: materialError } = await serviceRoleClient
      .schema("erp_master")
      .from("material_master")
      .select("id, material_type")
      .in("id", materialIds);
    if (materialError) {
      throw new Error("STO_MATERIAL_FETCH_FAILED");
    }
    for (const m of (materialRows ?? []) as { id: string; material_type: string | null }[]) {
      materialTypeMap.set(String(m.id), toUpperTrimmedString(m.material_type));
    }
  }

  const linesBySto = new Map<string, string[]>();
  for (const line of lines) {
    const key = String(line.sto_id);
    const arr = linesBySto.get(key) ?? [];
    arr.push(String(line.material_id));
    linesBySto.set(key, arr);
  }

  return stos.filter((sto) => {
    const lineMaterialIds = linesBySto.get(String(sto.id)) ?? [];
    if (lineMaterialIds.length === 0) return false;
    return lineMaterialIds.every((id) => allowedTypes.includes(materialTypeMap.get(id) ?? ""));
  });
}

export async function listSTOsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = await getCompanyScope(ctx, url.searchParams.get("company_id") ?? undefined);
    const status = toUpperTrimmedString(url.searchParams.get("status"));
    const stoType = toUpperTrimmedString(url.searchParams.get("sto_type"));
    const materialScope = toUpperTrimmedString(url.searchParams.get("material_scope"));
    // §113.10 fix: was fetch-200-then-filter-client-side, so any company with
    // more than 200 STOs silently truncated. OUTBOUND/INBOUND is now a real
    // server-side filter instead of the old .or() + client-side split.
    const direction = toUpperTrimmedString(url.searchParams.get("direction"));
    const search = toTrimmedString(url.searchParams.get("search")).replace(/[%_]/g, "");
    const limit = parsePositiveInt(url.searchParams.get("limit"), 50);
    const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);

    let query = serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (companyId) {
      if (direction === "INBOUND") {
        query = query.eq("receiving_company_id", companyId);
      } else if (direction === "OUTBOUND") {
        query = query.eq("sending_company_id", companyId);
      } else {
        query = query.or(`sending_company_id.eq.${companyId},receiving_company_id.eq.${companyId}`);
      }
    } else {
      // No single company resolved (see listStoScopedCompanyIds) — scope to
      // every company the caller belongs to instead of skipping the filter,
      // which would otherwise return every company's STOs unfiltered.
      const scopedCompanyIds = await listStoScopedCompanyIds(ctx);
      if (scopedCompanyIds) {
        if (scopedCompanyIds.length === 0) {
          return okResponse({ items: [], total: 0 }, ctx.request_id, req);
        }
        const orFilter = scopedCompanyIds
          .flatMap((id) => [`sending_company_id.eq.${id}`, `receiving_company_id.eq.${id}`])
          .join(",");
        query = query.or(orFilter);
      }
    }
    if (status && STO_STATUSES.has(status)) {
      query = query.eq("status", status);
    }
    if (stoType && STO_TYPES.has(stoType)) {
      query = query.eq("sto_type", stoType);
    }
    if (search) {
      query = query.ilike("sto_number", `%${search}%`);
    }

    const { data, error, count } = await query;
    if (error) {
      return stoErrorResponse(req, ctx, "STO_LIST_FAILED", 500, "Unable to list STOs.");
    }

    let items = (data ?? []) as StoRow[];
    if (materialScope === "RM_PM" && items.length > 0) {
      items = await filterStosByMaterialTypes(items, ["RM", "PM"]);
    }

    // R-01/R-03 fix: server-side bulk-resolve company display names instead
    // of the frontend falling back to a raw UUID when a client-side map missed.
    const companyIds = [...new Set(items.flatMap((row) => [toTrimmedString(row.sending_company_id), toTrimmedString(row.receiving_company_id)]).filter(Boolean))];
    const { data: companies } = companyIds.length
      ? await serviceRoleClient.schema("erp_master").from("companies").select("id, company_name, company_code").in("id", companyIds)
      : { data: [] as JsonRecord[] };
    const companyMap = new Map(((companies ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));

    // CRCP (Cross Company) — §3.7 Point 3.2.2. Bulk-resolve shared-company
    // codes for the two new List page columns; header-level on STO.
    const crcpStoIds = [...new Set(items.filter((row) => (row as JsonRecord).crcp_enabled === true).map((row) => toTrimmedString(row.id)))];
    const { data: crcpRows } = crcpStoIds.length > 0
      ? await serviceRoleClient.schema("erp_procurement").from("stock_transfer_order_crcp_company").select("sto_id, company_id").in("sto_id", crcpStoIds)
      : { data: [] as JsonRecord[] };
    const crcpCompanyIds = [...new Set((crcpRows ?? []).map((row: JsonRecord) => toTrimmedString(row.company_id)))];
    const { data: crcpCompanies } = crcpCompanyIds.length > 0
      ? await serviceRoleClient.schema("erp_master").from("companies").select("id, company_code").in("id", crcpCompanyIds)
      : { data: [] as JsonRecord[] };
    const crcpCodeByCompanyId = new Map(((crcpCompanies ?? []) as JsonRecord[]).map((row) => [String(row.id), String(row.company_code ?? "")]));
    const crcpCodesByStoId = new Map<string, string[]>();
    for (const row of crcpRows ?? []) {
      const stoId = toTrimmedString((row as JsonRecord).sto_id);
      const code = crcpCodeByCompanyId.get(toTrimmedString((row as JsonRecord).company_id)) || "";
      if (!code) continue;
      crcpCodesByStoId.set(stoId, [...(crcpCodesByStoId.get(stoId) ?? []), code]);
    }

    const enrichedItems = items.map((row) => {
      const sending = companyMap.get(toTrimmedString(row.sending_company_id));
      const receiving = companyMap.get(toTrimmedString(row.receiving_company_id));
      return {
        ...row,
        sending_company_display: sending ? String(sending.company_name ?? sending.company_code ?? "") : null,
        receiving_company_display: receiving ? String(receiving.company_name ?? receiving.company_code ?? "") : null,
        crcp_company_codes: crcpCodesByStoId.get(toTrimmedString(row.id)) ?? [],
      };
    });

    return okResponse({ items: enrichedItems, total: count ?? enrichedItems.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_LIST_FAILED";
    return stoErrorResponse(req, ctx, code, 500, code);
  }
}

export async function getSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    if (!stoId) {
      return stoErrorResponse(req, ctx, "STO_ID_REQUIRED", 400, "STO id is required.");
    }
    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_FETCH_FAILED";
    const status = code === "STO_NOT_FOUND" ? 404 : code === "STO_SCOPE_VIOLATION" ? 403 : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

// Company-to-company lead time lane (erp_master.lead_time_master_company): one row per
// unordered company pair, valid both ways. Every non-opening STO needs one -- its CSN
// ETA to plant is LR date + these transit days.
async function resolveStoLaneTransitDays(companyId1: string, companyId2: string, onDate: string): Promise<number | null> {
  if (!companyId1 || !companyId2) return null;
  const [companyAId, companyBId] = companyId1 < companyId2 ? [companyId1, companyId2] : [companyId2, companyId1];
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("lead_time_master_company")
    .select("transit_days")
    .eq("company_a_id", companyAId)
    .eq("company_b_id", companyBId)
    .eq("active", true)
    .lte("effective_from", onDate)
    .or(`effective_to.is.null,effective_to.gte.${onDate}`)
    .order("effective_from", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error("STO_LANE_LEAD_TIME_LOOKUP_FAILED");
  const days = (data as JsonRecord | null)?.transit_days;
  return days == null ? null : Number(days);
}

export async function getStoLaneTransitHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const sendingCompanyId = await getCompanyScope(ctx, url.searchParams.get("sending_company_id") ?? undefined);
    const receivingCompanyId = toTrimmedString(url.searchParams.get("receiving_company_id"));
    if (!sendingCompanyId || !receivingCompanyId) {
      return stoErrorResponse(req, ctx, "STO_LANE_FILTERS_REQUIRED", 400, "sending_company_id and receiving_company_id are required.");
    }
    const onDate = toTrimmedString(url.searchParams.get("date")) || todayIsoDate();
    const transitDays = await resolveStoLaneTransitDays(sendingCompanyId, receivingCompanyId, onDate);
    return okResponse({ transit_days: transitDays }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_LANE_LEAD_TIME_LOOKUP_FAILED";
    return stoErrorResponse(req, ctx, code, 500, code);
  }
}

// Receiving-company choices for the SO01 "Create FG STO" form: only companies that have an active
// company-to-company lane with the sending company (an STO needs that lane anyway). The receiving
// company is a counterparty, so it is NOT limited to the caller's own companies -- the sending
// company is (getCompanyScope). Names are resolved here, never raw ids.
export async function listFgStoReceivingCompaniesHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const sendingCompanyId = await getCompanyScope(ctx, url.searchParams.get("sending_company_id") ?? undefined);
    if (!sendingCompanyId) {
      return stoErrorResponse(req, ctx, "FG_STO_SENDING_COMPANY_REQUIRED", 400, "sending_company_id is required.");
    }
    const onDate = toTrimmedString(url.searchParams.get("date")) || todayIsoDate();
    const { data: lanes, error } = await serviceRoleClient
      .schema("erp_master")
      .from("lead_time_master_company")
      .select("company_a_id, company_b_id, transit_days")
      .or(`company_a_id.eq.${sendingCompanyId},company_b_id.eq.${sendingCompanyId}`)
      .eq("active", true)
      .lte("effective_from", onDate)
      .or(`effective_to.is.null,effective_to.gte.${onDate}`);
    if (error) throw new Error("FG_STO_RECEIVING_COMPANY_LOOKUP_FAILED");
    const transitByPartner = new Map<string, number>();
    for (const lane of (lanes ?? []) as JsonRecord[]) {
      const partner = toTrimmedString(lane.company_a_id) === sendingCompanyId ? toTrimmedString(lane.company_b_id) : toTrimmedString(lane.company_a_id);
      if (partner && partner !== sendingCompanyId) transitByPartner.set(partner, Number(lane.transit_days));
    }
    const partnerIds = [...transitByPartner.keys()];
    const companies = partnerIds.length === 0 ? [] : await fetchInChunks<JsonRecord>(partnerIds, (chunk) =>
      serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name").in("id", chunk));
    const rows = companies
      .map((row) => ({ id: toTrimmedString(row.id), company_code: toTrimmedString(row.company_code), company_name: toTrimmedString(row.company_name), transit_days: transitByPartner.get(toTrimmedString(row.id)) ?? null }))
      .sort((a, b) => a.company_code.localeCompare(b.company_code));
    return okResponse({ data: rows }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "FG_STO_RECEIVING_COMPANY_LOOKUP_FAILED";
    return stoErrorResponse(req, ctx, code, 500, code);
  }
}

// ---------------------------------------------------------------------------
// FG STO (SO01 "Create FG STO" tab). Same STO document, same create flow, but: INTER_PLANT only,
// every line an MTS FG SKU of the sending company (erp_planning.mts_company_skus -- the SKU list the
// MTS planning/production pages use), never an opening STO. Permission is SO01's (PROC_SO_CREATE).
// MTO / HPS / MTEST FG (batch-wise) are a later phase.
// ---------------------------------------------------------------------------
async function loadMtsFgSkuIds(companyId: string): Promise<Set<string>> {
  const { data, error } = await serviceRoleClient.schema("erp_planning").rpc("mts_company_skus", { p_company_id: companyId });
  if (error) throw new Error("FG_STO_SKU_LOOKUP_FAILED");
  return new Set(((data ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.sku_material_id)).filter(Boolean));
}

export async function listFgStoMaterialsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const sendingCompanyId = await getCompanyScope(ctx, url.searchParams.get("sending_company_id") ?? undefined);
    if (!sendingCompanyId) {
      return stoErrorResponse(req, ctx, "FG_STO_SENDING_COMPANY_REQUIRED", 400, "sending_company_id is required.");
    }
    const skuIds = [...await loadMtsFgSkuIds(sendingCompanyId)];
    const rows = skuIds.length === 0 ? [] : await fetchInChunks<JsonRecord>(skuIds, (chunk) =>
      serviceRoleClient.schema("erp_master").from("material_master")
        .select("id, pace_code, material_name, document_name, base_uom_code, material_type")
        .in("id", chunk).eq("material_type", "FG"));
    rows.sort((a, b) => toTrimmedString(a.material_name).localeCompare(toTrimmedString(b.material_name)));
    return okResponse({ data: rows }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "FG_STO_MATERIAL_LIST_FAILED";
    return stoErrorResponse(req, ctx, code, 500, code);
  }
}

const FG_STO_LITRE_UOM_CODES = new Set(["L", "LT", "LTR", "LITRE", "LITRES"]);

// AC04 conversion cost per KG for each FG SKU line: SKU -> prodshade (mts_company_skus) -> segment
// (IWC when the prodshade's base UoM is a litre unit, else POWDER -- same rule the MTS Process PO page
// uses) -> erp_production.resolve_conversion_rate(company, segment, prodshade, date).
async function resolveFgConversionCosts(companyId: string, skuIds: string[], onDate: string): Promise<Array<number | null>> {
  const { data: skuRows, error: skuError } = await serviceRoleClient.schema("erp_planning").rpc("mts_company_skus", { p_company_id: companyId });
  if (skuError) throw new Error("FG_STO_SKU_LOOKUP_FAILED");
  const prodshadeBySku = new Map<string, string>();
  for (const row of (skuRows ?? []) as JsonRecord[]) {
    prodshadeBySku.set(toTrimmedString(row.sku_material_id), toTrimmedString(row.prodshade_material_id));
  }
  const prodshadeIds = [...new Set(skuIds.map((id) => prodshadeBySku.get(id) ?? "").filter(Boolean))];
  const uomByProdshade = new Map<string, string>();
  if (prodshadeIds.length > 0) {
    const { data, error } = await serviceRoleClient.schema("erp_master").from("material_master").select("id, base_uom_code").in("id", prodshadeIds);
    if (error) throw new Error("FG_STO_PRODSHADE_LOOKUP_FAILED");
    for (const row of (data ?? []) as JsonRecord[]) uomByProdshade.set(toTrimmedString(row.id), toUpperTrimmedString(row.base_uom_code));
  }
  const rateByKey = new Map<string, number | null>();
  await Promise.all(prodshadeIds.map(async (prodshadeId) => {
    const segment = FG_STO_LITRE_UOM_CODES.has(uomByProdshade.get(prodshadeId) ?? "") ? "IWC" : "POWDER";
    const { data, error } = await serviceRoleClient.schema("erp_production").rpc("resolve_conversion_rate", {
      p_company_id: companyId, p_segment_code: segment, p_prodshade_material_id: prodshadeId, p_posting_date: onDate,
    });
    if (error) throw new Error("FG_STO_CONVERSION_RATE_LOOKUP_FAILED");
    rateByKey.set(prodshadeId, data == null ? null : Number(data));
  }));
  return skuIds.map((skuId) => {
    const prodshadeId = prodshadeBySku.get(skuId) ?? "";
    return prodshadeId && rateByKey.has(prodshadeId) ? rateByKey.get(prodshadeId) ?? null : null;
  });
}

export async function createFgStoHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const body = await parseBody(req);
    const sendingCompanyId = await getCompanyScope(ctx, toTrimmedString(body.sending_company_id));
    const lines = Array.isArray(body.lines) ? (body.lines as JsonRecord[]) : [];
    if (!sendingCompanyId || lines.length === 0) {
      return stoErrorResponse(req, ctx, "STO_CREATE_INVALID", 400, "sending_company_id and lines are required.");
    }
    const allowed = await loadMtsFgSkuIds(sendingCompanyId);
    const bad = lines.findIndex((line) => !allowed.has(toTrimmedString(line.material_id)));
    if (bad >= 0) {
      return stoErrorResponse(
        req, ctx, "FG_STO_MATERIAL_NOT_MTS_FG", 422,
        `Line ${bad + 1}: only MTS finished-goods SKUs of the sending company can go on an FG STO.`,
      );
    }
    // AC04 conversion cost per KG for each SKU (sending company, SKU's prodshade + segment, STO date).
    const conversionCostByLine = await resolveFgConversionCosts(
      sendingCompanyId,
      lines.map((line) => toTrimmedString(line.material_id)),
      toTrimmedString(body.sto_date) || todayIsoDate(),
    );
    const missing = conversionCostByLine.findIndex((rate) => rate == null);
    if (missing >= 0) {
      return stoErrorResponse(
        req, ctx, "FG_STO_CONVERSION_RATE_MISSING", 422,
        `Line ${missing + 1}: no AC04 Conversion Cost is configured for this SKU's prodshade/segment at the sending company. Add it in Conversion Cost (AC04) first.`,
      );
    }
    return await createStoFromBody(
      req, ctx,
      { ...body, sto_type: "INTER_PLANT", is_opening_sto: false, sending_company_id: sendingCompanyId },
      conversionCostByLine,
      true,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "FG_STO_CREATE_FAILED";
    return stoErrorResponse(req, ctx, code, 500, code);
  }
}

// ── FG STO register (SO01/SO02 ACL) ─────────────────────────────────────────
// An FG STO is created, tracked and dispatched by Stores/Accounts/Logistics through the
// SO01/SO02 ACL group -- they have no PROC_STO_LIST/DETAIL, so the procurement STO pages are
// not available to them. These two read-only endpoints (gated PROC_SO_LIST) expose only
// INTER_PLANT STOs whose every line is an FG material. FG STOs are few, so the FG filter
// is applied in memory after one company-scoped fetch (pagination happens after the filter,
// keeping `total` exact).
async function loadFgStoIds(stoRows: JsonRecord[]): Promise<Set<string>> {
  const ids = stoRows.map((row) => toTrimmedString(row.id)).filter(Boolean);
  if (ids.length === 0) return new Set();
  const lines = await fetchInChunks<JsonRecord>(ids, (chunk) =>
    serviceRoleClient.schema("erp_procurement").from("stock_transfer_order_line")
      .select("sto_id, material_id").in("sto_id", chunk));
  const materialIds = [...new Set(lines.map((line) => toTrimmedString(line.material_id)).filter(Boolean))];
  const materials = await fetchInChunks<JsonRecord>(materialIds, (chunk) =>
    serviceRoleClient.schema("erp_master").from("material_master").select("id, material_type").in("id", chunk));
  const typeById = new Map(materials.map((row) => [toTrimmedString(row.id), toUpperTrimmedString(row.material_type)]));
  const state = new Map<string, boolean>();
  for (const line of lines) {
    const stoId = toTrimmedString(line.sto_id);
    const isFg = typeById.get(toTrimmedString(line.material_id)) === "FG";
    state.set(stoId, (state.get(stoId) ?? true) && isFg);
  }
  return new Set([...state.entries()].filter(([, allFg]) => allFg).map(([id]) => id));
}

export async function listFgStosHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const companyId = await getCompanyScope(ctx, url.searchParams.get("company_id") ?? undefined);
    if (!companyId) return okResponse({ items: [], total: 0 }, ctx.request_id, req);
    const direction = toUpperTrimmedString(url.searchParams.get("direction")) === "INBOUND" ? "INBOUND" : "OUTBOUND";
    const status = toUpperTrimmedString(url.searchParams.get("status"));
    const search = toTrimmedString(url.searchParams.get("search")).replace(/[%_,()]/g, "");
    const limit = Math.min(parsePositiveInt(url.searchParams.get("limit"), 50), 200);
    const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);

    const rows: JsonRecord[] = [];
    for (let from = 0; ; from += 1000) {
      let query = serviceRoleClient.schema("erp_procurement").from("stock_transfer_order")
        .select("*").eq("sto_type", "INTER_PLANT").eq("is_opening_sto", false)
        .eq(direction === "INBOUND" ? "receiving_company_id" : "sending_company_id", companyId)
        .order("created_at", { ascending: false }).order("id", { ascending: true });
      if (status && STO_STATUSES.has(status)) query = query.eq("status", status);
      if (search) query = query.ilike("sto_number", `%${search}%`);
      const { data, error } = await query.range(from, from + 999);
      if (error) return stoErrorResponse(req, ctx, "FG_STO_LIST_FAILED", 500, "Unable to list FG STOs.");
      const page = (data ?? []) as JsonRecord[];
      rows.push(...page);
      if (page.length < 1000) break;
    }

    const fgIds = await loadFgStoIds(rows);
    const fgRows = rows.filter((row) => fgIds.has(toTrimmedString(row.id)));
    const pageRows = fgRows.slice(offset, offset + limit);
    const pageIds = pageRows.map((row) => toTrimmedString(row.id));

    const [lines, companies] = await Promise.all([
      fetchInChunks<JsonRecord>(pageIds, (chunk) =>
        serviceRoleClient.schema("erp_procurement").from("stock_transfer_order_line")
          .select("sto_id, line_number, material_id, quantity, uom_code, transfer_price, conversion_cost_per_unit, balance_qty, line_status").in("sto_id", chunk)),
      fetchInChunks<JsonRecord>(
        [...new Set(pageRows.flatMap((row) => [toTrimmedString(row.sending_company_id), toTrimmedString(row.receiving_company_id)]).filter(Boolean))],
        (chunk) => serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name").in("id", chunk)),
    ]);
    const materials = await fetchInChunks<JsonRecord>(
      [...new Set(lines.map((line) => toTrimmedString(line.material_id)).filter(Boolean))],
      (chunk) => serviceRoleClient.schema("erp_master").from("material_master").select("id, pace_code, material_name").in("id", chunk));
    const materialById = new Map(materials.map((row) => [toTrimmedString(row.id), row]));
    const companyById = new Map(companies.map((row) => [toTrimmedString(row.id), row]));
    const linesByStoId = new Map<string, JsonRecord[]>();
    for (const line of lines) {
      const key = toTrimmedString(line.sto_id);
      linesByStoId.set(key, [...(linesByStoId.get(key) ?? []), line]);
    }
    const companyLabel = (id: unknown) => {
      const row = companyById.get(toTrimmedString(id));
      return row ? `${toTrimmedString(row.company_code)} — ${toTrimmedString(row.company_name)}` : "—";
    };

    const items = pageRows.map((row) => {
      const stoLines = (linesByStoId.get(toTrimmedString(row.id)) ?? []).slice().sort((a, b) => Number(a.line_number ?? 0) - Number(b.line_number ?? 0));
      return {
        ...row,
        // Line-level detail so the register (and its Excel export) shows the SKU, qty, price and
        // balance of every line without opening each STO.
        lines: stoLines.map((line) => {
          const material = materialById.get(toTrimmedString(line.material_id));
          return {
            line_number: line.line_number,
            material_display: material ? `${toTrimmedString(material.pace_code)} — ${toTrimmedString(material.material_name)}` : "—",
            quantity: line.quantity,
            uom_code: line.uom_code,
            transfer_price: line.transfer_price,
            conversion_cost_per_unit: line.conversion_cost_per_unit,
            balance_qty: line.balance_qty,
            line_status: line.line_status,
          };
        }),
        sending_company_display: companyLabel(row.sending_company_id),
        receiving_company_display: companyLabel(row.receiving_company_id),
        line_count: stoLines.length,
        total_quantity: Number(stoLines.reduce((sum, line) => sum + Number(line.quantity ?? 0), 0).toFixed(4)),
        uom_code: stoLines[0] ? toTrimmedString(stoLines[0].uom_code) : null,
        materials_display: [...new Set(stoLines.map((line) => {
          const material = materialById.get(toTrimmedString(line.material_id));
          return material ? `${toTrimmedString(material.pace_code)} — ${toTrimmedString(material.material_name)}` : "";
        }).filter(Boolean))].join(", "),
      };
    });
    return okResponse({ items, total: fgRows.length }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "FG_STO_LIST_FAILED";
    return stoErrorResponse(req, ctx, code, 500, code);
  }
}

export async function getFgStoHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    if (!stoId) return stoErrorResponse(req, ctx, "STO_ID_REQUIRED", 400, "STO id is required.");
    const sto = await hydrateSto(stoId, ctx); // company scope (sending or receiving) enforced here
    if (toUpperTrimmedString(sto.sto_type) !== "INTER_PLANT" || !(await loadFgStoIds([sto as JsonRecord])).has(stoId)) {
      return stoErrorResponse(req, ctx, "STO_NOT_FOUND", 404, "FG STO not found.");
    }
    const lines = (sto.lines ?? []) as JsonRecord[];
    const [csns, materials, locations, terms, companies] = await Promise.all([
      serviceRoleClient.schema("erp_procurement").from("consignment_note")
        .select("id, csn_number, status, material_id, dispatch_qty, received_qty, lr_number, lr_date, vehicle_number, eta_to_plant_calculated, gate_entry_date, grn_date, invoice_number, invoice_date")
        .eq("sto_id", stoId).order("csn_number", { ascending: true }),
      fetchInChunks<JsonRecord>([...new Set(lines.map((line) => toTrimmedString(line.material_id)).filter(Boolean))], (chunk) =>
        serviceRoleClient.schema("erp_master").from("material_master").select("id, pace_code, external_code, material_name, document_name").in("id", chunk)),
      fetchInChunks<JsonRecord>([...new Set(lines.flatMap((line) => [toTrimmedString(line.sending_storage_location_id), toTrimmedString(line.receiving_storage_location_id)]).filter(Boolean))], (chunk) =>
        serviceRoleClient.schema("erp_inventory").from("storage_location_master").select("id, code, name").in("id", chunk)),
      getPaymentTermRowsByIds(lines.map((line) => toTrimmedString(line.payment_term_id))),
      fetchInChunks<JsonRecord>([toTrimmedString(sto.sending_company_id), toTrimmedString(sto.receiving_company_id)].filter(Boolean), (chunk) =>
        serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name").in("id", chunk)),
    ]);
    if (csns.error) return stoErrorResponse(req, ctx, "FG_STO_CSN_FETCH_FAILED", 500, "Unable to load FG STO CSNs.");
    const materialById = new Map(materials.map((row) => [toTrimmedString(row.id), row]));
    const locationById = new Map(locations.map((row) => [toTrimmedString(row.id), row]));
    const companyById = new Map(companies.map((row) => [toTrimmedString(row.id), row]));
    const matLabel = (id: unknown) => {
      const row = materialById.get(toTrimmedString(id));
      return row ? `${toTrimmedString(row.pace_code)} — ${toTrimmedString(row.document_name) || toTrimmedString(row.material_name)}` : "—";
    };
    const locLabel = (id: unknown) => {
      const row = locationById.get(toTrimmedString(id));
      return row ? `${toTrimmedString(row.code)} — ${toTrimmedString(row.name)}` : "—";
    };
    const companyLabel = (id: unknown) => {
      const row = companyById.get(toTrimmedString(id));
      return row ? `${toTrimmedString(row.company_code)} — ${toTrimmedString(row.company_name)}` : "—";
    };
    return okResponse({
      ...sto,
      sending_company_display: companyLabel(sto.sending_company_id),
      receiving_company_display: companyLabel(sto.receiving_company_id),
      lines: lines.map((line) => ({
        ...line,
        material_display: matLabel(line.material_id),
        sending_location_display: locLabel(line.sending_storage_location_id),
        receiving_location_display: locLabel(line.receiving_storage_location_id),
        payment_term_display: terms.get(toTrimmedString(line.payment_term_id))?.name ?? "—",
      })),
      csns: ((csns.data ?? []) as JsonRecord[]).map((row) => ({ ...row, material_display: matLabel(row.material_id) })),
    }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "FG_STO_FETCH_FAILED";
    const status = code === "STO_NOT_FOUND" ? 404 : code === "STO_SCOPE_VIOLATION" ? 403 : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

// Cancel an FG STO through the SO01/SO02 ACL (PROC_SO_CREATE:EDIT) -- Stores/Accounts/Logistics
// have no PROC_STO_CREATE. Only the SENDING company may cancel; the RPC itself blocks an STO that
// still has an active Delivery Order (cancel the DO first) or a CSN already at gate entry/GRN.
export async function cancelFgStoHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const sto = await fetchSto(stoId);
    try {
      await assertCompanyScope(ctx, toTrimmedString(sto.sending_company_id));
    } catch {
      return stoErrorResponse(req, ctx, "STO_SCOPE_VIOLATION", 403, "Only the sending company can cancel an FG STO.");
    }
    if (toUpperTrimmedString(sto.sto_type) !== "INTER_PLANT" || !(await loadFgStoIds([sto as JsonRecord])).has(stoId)) {
      return stoErrorResponse(req, ctx, "STO_NOT_FOUND", 404, "FG STO not found.");
    }
    return await cancelSTOHandler(req, ctx);
  } catch (error) {
    const code = error instanceof Error ? error.message : "FG_STO_CANCEL_FAILED";
    return stoErrorResponse(req, ctx, code, code === "STO_NOT_FOUND" ? 404 : 500, code);
  }
}

export async function getLastStoPaymentTermHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const url = new URL(req.url);
    const sendingCompanyId = await getCompanyScope(ctx, url.searchParams.get("sending_company_id") ?? undefined);
    const receivingCompanyId = toTrimmedString(url.searchParams.get("receiving_company_id"));

    if (!sendingCompanyId || !receivingCompanyId) {
      return stoErrorResponse(req, ctx, "STO_LAST_PAYMENT_TERM_FILTERS_REQUIRED", 400, "sending_company_id and receiving_company_id are required.");
    }

    const paymentTermId = await getLastUsedPaymentTermForStoPair(sendingCompanyId, receivingCompanyId);
    return okResponse({ payment_term_id: paymentTermId }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_LAST_PAYMENT_TERM_LOOKUP_FAILED";
    return stoErrorResponse(req, ctx, code, 500, code);
  }
}

export async function updateSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const body = await parseBody(req);
    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);

    if (!["DRAFT", "CREATED"].includes(toUpperTrimmedString(sto.status))) {
      return stoErrorResponse(req, ctx, "STO_NOT_EDITABLE", 400, "Only DRAFT or CREATED STO can be updated.");
    }

    const patch: JsonRecord = {
      sto_date: toTrimmedString(body.sto_date) || sto.sto_date,
      sending_cost_center_id: body.sending_cost_center_id !== undefined
        ? (toTrimmedString(body.sending_cost_center_id) || null)
        : sto.sending_cost_center_id,
      receiving_cost_center_id: body.receiving_cost_center_id !== undefined
        ? (toTrimmedString(body.receiving_cost_center_id) || null)
        : sto.receiving_cost_center_id,
      remarks: body.remarks !== undefined ? (toTrimmedString(body.remarks) || null) : sto.remarks,
      last_updated_at: new Date().toISOString(),
      last_updated_by: ctx.auth_user_id,
    };

    if (Array.isArray(body.lines)) {
      const { data: existingLines, error: existingLinesError } = await serviceRoleClient
        .schema("erp_procurement").from("stock_transfer_order_line")
        .select("id, freight_term").eq("sto_id", stoId);
      if (existingLinesError) return stoErrorResponse(req, ctx, "STO_LINE_FETCH_FAILED", 500, "Unable to validate STO freight terms.");
      const proposedTerms = new Map(((existingLines ?? []) as JsonRecord[])
        .map((line) => [toTrimmedString(line.id), toUpperTrimmedString(line.freight_term)]));
      for (const line of body.lines as JsonRecord[]) {
        const lineId = toTrimmedString(line.id);
        if (!lineId || !proposedTerms.has(lineId)) return stoErrorResponse(req, ctx, "STO_LINE_NOT_FOUND", 400, "An STO line no longer exists.");
        if (line.freight_term !== undefined) {
          const freightTerm = toUpperTrimmedString(line.freight_term);
          if (!STO_FREIGHT_TERMS.has(freightTerm)) return stoErrorResponse(req, ctx, "STO_FREIGHT_TERM_INVALID", 400, "Each STO line needs a valid freight term.");
          proposedTerms.set(lineId, freightTerm);
        }
      }
      const freightTerms = [...new Set([...proposedTerms.values()].filter(Boolean))];
      if (freightTerms.length !== 1) return stoErrorResponse(req, ctx, "STO_FREIGHT_TERM_CONFLICT", 400, "Every line in one STO must have the same freight term.");
    }

    const { error: headerError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order")
      .update(patch)
      .eq("id", stoId);

    if (headerError) {
      return stoErrorResponse(req, ctx, "STO_UPDATE_FAILED", 500, "Unable to update STO.");
    }

    if (Array.isArray(body.lines)) {
      const lines = body.lines as JsonRecord[];
      const nowIso = new Date().toISOString();
      const lineUpdateErrors = await Promise.all(lines.map(async (line) => {
        const lineId = toTrimmedString(line.id);
        if (!lineId) return null;
        const quantity = parsePositiveNumber(line.quantity);
        const receivedQty = parseNullableNumber(line.received_qty) ?? 0;
        const balanceQty = quantity !== null ? Number((quantity - receivedQty).toFixed(6)) : undefined;
        const linePatch: JsonRecord = {
          sending_storage_location_id: line.sending_storage_location_id !== undefined ? (toTrimmedString(line.sending_storage_location_id) || null) : undefined,
          receiving_storage_location_id: line.receiving_storage_location_id !== undefined ? (toTrimmedString(line.receiving_storage_location_id) || null) : undefined,
          quantity: quantity ?? undefined,
          uom_code: line.uom_code !== undefined ? toTrimmedString(line.uom_code) : undefined,
          transfer_price: line.transfer_price !== undefined ? parseNullableNumber(line.transfer_price) : undefined,
          transfer_price_currency: line.currency_code !== undefined || line.transfer_price_currency !== undefined
            ? (() => {
              const value = toUpperTrimmedString(line.currency_code || line.transfer_price_currency || "INR");
              return CURRENCY_CODES.has(value) ? value : "INR";
            })()
            : undefined,
          currency_code: line.currency_code !== undefined || line.transfer_price_currency !== undefined
            ? (() => {
              const value = toUpperTrimmedString(line.currency_code || line.transfer_price_currency || "INR");
              return CURRENCY_CODES.has(value) ? value : "INR";
            })()
            : undefined,
          payment_term_id: line.payment_term_id !== undefined ? (toTrimmedString(line.payment_term_id) || null) : undefined,
          freight_term: line.freight_term !== undefined ? toUpperTrimmedString(line.freight_term) : undefined,
          remarks: line.remarks !== undefined ? (toTrimmedString(line.remarks) || null) : undefined,
          has_rebate: line.has_rebate !== undefined ? line.has_rebate === true : undefined,
          rebate_rate: line.rebate_rate !== undefined ? parseNullableNumber(line.rebate_rate) : undefined,
          rebate_rate_uom_basis: line.rebate_rate_uom_basis !== undefined ? (toTrimmedString(line.rebate_rate_uom_basis) || null) : undefined,
          rebate_remarks: line.rebate_remarks !== undefined ? (toTrimmedString(line.rebate_remarks) || null) : undefined,
          expected_delivery_date: line.expected_delivery_date !== undefined ? (toTrimmedString(line.expected_delivery_date) || null) : undefined,
          balance_qty: balanceQty,
          last_updated_at: nowIso,
        };
        const { error: lineError } = await serviceRoleClient
          .schema("erp_procurement")
          .from("stock_transfer_order_line")
          .update(linePatch)
          .eq("id", lineId)
          .eq("sto_id", stoId);
        return lineError;
      }));
      if (lineUpdateErrors.some(Boolean)) {
        return stoErrorResponse(req, ctx, "STO_LINE_UPDATE_FAILED", 500, "Unable to update STO line.");
      }
    }

    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_UPDATE_FAILED";
    const status = code === "STO_NOT_FOUND" ? 404 : code === "STO_SCOPE_VIOLATION" ? 403 : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

export async function cancelSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const body = await parseBody(req);
    const reason = toTrimmedString(body.cancellation_reason);
    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);

    if (!reason) {
      return stoErrorResponse(req, ctx, "STO_CANCEL_REASON_REQUIRED", 400, "cancellation_reason is required.");
    }
    // Cancelling an STO whose reinstate request is still pending is a withdrawal: back to CANCELLED exactly as
    // the original cancel left it (re-running cancel_sto_atomic would re-stamp cancelled_at and lose the CSN match).
    if (sto.reinstate_pending === true) {
      const { error: withdrawError } = await serviceRoleClient.schema("erp_procurement").rpc("reinstate_sto_reject", {
        p_sto_id: stoId, p_actor: ctx.auth_user_id, p_remarks: `Withdrawn: ${reason}`,
      });
      if (withdrawError) throw new Error(withdrawError.message);
      return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
    }
    if (["RECEIVED", "CLOSED", "CANCELLED"].includes(toUpperTrimmedString(sto.status))) {
      return stoErrorResponse(req, ctx, "STO_CANCEL_BLOCKED", 400, "STO cannot be cancelled after receipt or final closure.");
    }

    // §3.7 "Bulk PO/STO — Effective Date + Cutoff mechanism" — cancelling a Bulk STO
    // with no successor must not leave its document-date window unbounded.
    if (toUpperTrimmedString(sto.delivery_type) === "BULK") {
      const stoLines = await fetchStoLines(stoId);
      if (stoLines.length > 0) {
        const cutoffError = await resolveBulkCutoffRequirementSto(
          stoId, toTrimmedString(sto.sending_company_id), toTrimmedString(sto.receiving_company_id),
          toTrimmedString(stoLines[0].material_id), "BULK", toTrimmedString(body.cutoff_date),
        );
        if (cutoffError) {
          return stoErrorResponse(req, ctx, cutoffError, 400, "A cutoff date is required to cancel this Bulk STO -- no successor STO exists yet.");
        }
      }
    }

    const { error } = await serviceRoleClient.schema("erp_procurement").rpc("cancel_sto_atomic", {
      p_sto_id: stoId, p_reason: reason, p_actor: ctx.auth_user_id,
    });
    if (error) throw new Error(error.message);

    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_CANCEL_FAILED";
    const status = code === "STO_NOT_FOUND" ? 404 : code === "STO_SCOPE_VIOLATION" ? 403 : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

// ── Reinstate a cancelled STO (design: docs/superpowers/specs/2026-12-09-po-sto-reinstate-design.md) ──

export async function reinstateSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const body = await parseBody(req);
    const reason = toTrimmedString(body.reason);
    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);
    if (!reason) {
      return stoErrorResponse(req, ctx, "STO_REINSTATE_REASON_REQUIRED", 400, "A reinstate reason is required.");
    }

    const { error } = await serviceRoleClient.schema("erp_procurement").rpc("reinstate_sto_request", {
      p_sto_id: stoId, p_reason: reason, p_actor: ctx.auth_user_id,
    });
    if (error) throw new Error(String(error.message ?? "STO_REINSTATE_FAILED").split("\n")[0]);

    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_REINSTATE_FAILED";
    const status = code === "STO_SCOPE_VIOLATION" ? 403 : reinstateErrorStatus(code);
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

// Approve side of a reinstate: bring this STO's own cancelled CSNs back (same numbers) and drop their stale
// planning reschedules. Returns how many came back; 0 means "none existed, create them the normal way".
async function restoreReinstatedStoCsns(stoId: string, actor: string): Promise<number> {
  const { data, error } = await serviceRoleClient.schema("erp_procurement").rpc("reinstate_sto_restore_csns", {
    p_sto_id: stoId, p_actor: actor,
  });
  if (error) throw new Error(error.message);
  const restored = Number(data ?? 0);
  if (restored > 0) {
    const { data: csnRows } = await serviceRoleClient.schema("erp_procurement").from("consignment_note").select("id").eq("sto_id", stoId);
    await clearStaleCsnReschedules(((csnRows ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.id)), actor);
  }
  return restored;
}

// ───────────────────────────────────────────────────────────────────────
// CRCP (Cross Company) — Phase A, PROCUREMENT-DESIGN-DOC.md §3.7 Points
// 3.2.1/3.2.2/3.2.9. Header-level (unlike PO's per-row flag) since one STO
// can carry multiple lines. Lightweight, non-amendment action; editable at
// any status except CANCELLED/CLOSED, by anyone holding ordinary
// PROC_STO_CREATE access. The allow-list holds only ADDITIONAL companies —
// the STO's own receiving_company_id is always implicitly allowed.
// ───────────────────────────────────────────────────────────────────────

// CRCP write ACL — same root-cause shape as po.handlers.ts's
// canMaintainPoCrcp (see its comment), found the same day while running
// company-scope-write-acl-guard.mjs for Phase B: assertStoVisibleToContext
// only proves company MEMBERSHIP on either the sending or receiving company,
// not that the caller's ACL grant at that company is actually EDIT on
// PROC_STO_CREATE. The guard's static regex didn't flag this one (it scans
// for getCompanyScope-shaped resolution, not assertStoVisibleToContext), but
// the underlying gap is identical, so it's fixed alongside the PO one rather
// than left for the guard to eventually learn to recognize.
async function canMaintainStoCrcp(ctx: ProcurementHandlerContext, companyId: string): Promise<boolean> {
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
    resourceCode: "PROC_STO_CREATE",
    actionCode: "EDIT",
  });
  if (error || !data) return false;
  return data.decision === "ALLOW";
}

// §3.7 "Bulk PO/STO — Effective Date + Cutoff mechanism" — STO twin of
// po.handlers.ts's resolveBulkCutoffRequirement. STO has no external vendor, so the
// grouping key is (sending_company_id, receiving_company_id, material_id) instead of
// (vendor_id, company_id, material_id) -- confirmed with business owner 2026-09-30.
// Wired into cancelSTOHandler, not knockOffSTOLineHandler -- that line-level handler
// already hard-blocks knock-off once dispatched_qty > 0, so it can never hit the
// in-transit-orphaned risk this mechanism exists to close; cancelSTOHandler is the one
// that can still act on an already-DISPATCHED STO.
async function resolveBulkCutoffRequirementSto(
  stoId: string,
  sendingCompanyId: string,
  receivingCompanyId: string,
  materialId: string,
  deliveryType: string,
  cutoffDateInput: string,
): Promise<string | null> {
  if (deliveryType !== "BULK") return null;

  const { data: currentSto } = await serviceRoleClient
    .schema("erp_procurement")
    .from("stock_transfer_order")
    .select("effective_start_date")
    .eq("id", stoId)
    .maybeSingle();
  const currentEffectiveDate = toTrimmedString((currentSto as JsonRecord | null)?.effective_start_date);

  const { data: successors } = await serviceRoleClient
    .schema("erp_procurement")
    .from("stock_transfer_order")
    .select("id, effective_start_date, stock_transfer_order_line!inner(material_id)")
    .eq("sending_company_id", sendingCompanyId)
    .eq("receiving_company_id", receivingCompanyId)
    .eq("stock_transfer_order_line.material_id", materialId)
    .neq("id", stoId)
    .not("effective_start_date", "is", null)
    .limit(50);

  const hasSuccessor = (successors ?? []).some(
    (row: JsonRecord) => currentEffectiveDate && String(row.effective_start_date) > currentEffectiveDate,
  );
  if (hasSuccessor) return null;

  if (!cutoffDateInput) {
    return "STO_BULK_CUTOFF_DATE_REQUIRED";
  }

  const { error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("stock_transfer_order")
    .update({ cutoff_date: cutoffDateInput })
    .eq("id", stoId);
  if (error) {
    return "STO_BULK_CUTOFF_DATE_UPDATE_FAILED";
  }
  return null;
}

export async function setStoEffectiveDateHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const body = await parseBody(req);
    const effectiveStartDate = toTrimmedString(body.effective_start_date);
    if (!effectiveStartDate) {
      return stoErrorResponse(req, ctx, "STO_EFFECTIVE_DATE_REQUIRED", 400, "Effective Start Date is required.");
    }

    const sto = await fetchSto(stoId);
    if (toUpperTrimmedString(sto.delivery_type) !== "BULK") {
      return stoErrorResponse(req, ctx, "STO_EFFECTIVE_DATE_BULK_ONLY", 400, "Effective Start Date only applies to Bulk delivery type.");
    }
    await assertStoVisibleToContext(ctx, sto);
    const canEdit =
      (await canMaintainStoCrcp(ctx, toTrimmedString(sto.sending_company_id)))
      || (await canMaintainStoCrcp(ctx, toTrimmedString(sto.receiving_company_id)));
    if (!canEdit) {
      return stoErrorResponse(req, ctx, "STO_EFFECTIVE_DATE_FORBIDDEN", 403, "You do not have edit access to this stock transfer order's company.");
    }
    if (["CANCELLED", "CLOSED"].includes(toUpperTrimmedString(sto.status))) {
      return stoErrorResponse(req, ctx, "STO_EFFECTIVE_DATE_STATUS_LOCKED", 400, "Effective Start Date cannot be changed on a Cancelled or Closed STO.");
    }

    const { error } = await serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order")
      .update({ effective_start_date: effectiveStartDate, last_updated_at: new Date().toISOString() })
      .eq("id", stoId);
    if (error) {
      throw new Error("STO_EFFECTIVE_DATE_UPDATE_FAILED");
    }

    return okResponse({ data: { id: stoId, effective_start_date: effectiveStartDate } }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_EFFECTIVE_DATE_UPDATE_FAILED";
    const status = code === "STO_NOT_FOUND" ? 404
      : (code === "STO_SCOPE_VIOLATION" || code === "STO_EFFECTIVE_DATE_FORBIDDEN") ? 403
      : (code.includes("REQUIRED") || code.includes("BULK_ONLY") || code.includes("STATUS_LOCKED")) ? 400
      : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

export async function setStoCrcpHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const body = await parseBody(req);
    const crcpEnabled = body.crcp_enabled === true;
    const rawCompanyIds = Array.isArray(body.company_ids) ? body.company_ids : [];
    const companyIds = [...new Set(rawCompanyIds.map((entry) => toTrimmedString(entry)).filter(Boolean))];

    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);
    const canEditCrcp =
      (await canMaintainStoCrcp(ctx, toTrimmedString(sto.sending_company_id)))
      || (await canMaintainStoCrcp(ctx, toTrimmedString(sto.receiving_company_id)));
    if (!canEditCrcp) {
      return stoErrorResponse(req, ctx, "STO_CRCP_FORBIDDEN", 403, "You do not have edit access to this stock transfer order's company.");
    }

    if (["CANCELLED", "CLOSED"].includes(toUpperTrimmedString(sto.status))) {
      return stoErrorResponse(req, ctx, "STO_CRCP_STATUS_LOCKED", 400, "CRCP cannot be changed on a Cancelled or Closed STO.");
    }

    const ownCompanyId = toTrimmedString(sto.receiving_company_id);
    const shareCompanyIds = companyIds.filter((id) => id !== ownCompanyId);

    const { error: headerError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order")
      .update({ crcp_enabled: crcpEnabled, last_updated_at: new Date().toISOString() })
      .eq("id", stoId);
    if (headerError) throw new Error("STO_CRCP_UPDATE_FAILED");

    const { error: deleteError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order_crcp_company")
      .delete()
      .eq("sto_id", stoId);
    if (deleteError) throw new Error("STO_CRCP_UPDATE_FAILED");

    if (crcpEnabled && shareCompanyIds.length > 0) {
      const { error: insertError } = await serviceRoleClient
        .schema("erp_procurement")
        .from("stock_transfer_order_crcp_company")
        .insert(shareCompanyIds.map((companyId) => ({
          sto_id: stoId,
          company_id: companyId,
          created_by: ctx.auth_user_id,
        })));
      if (insertError) throw new Error("STO_CRCP_UPDATE_FAILED");
    }

    return okResponse({
      data: { id: stoId, crcp_enabled: crcpEnabled, crcp_company_ids: crcpEnabled ? shareCompanyIds : [] },
    }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_CRCP_UPDATE_FAILED";
    const status = code === "STO_NOT_FOUND" ? 404 : code === "STO_SCOPE_VIOLATION" ? 403 : code === "STO_CRCP_STATUS_LOCKED" ? 400 : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

// Per-line equivalent of PO's knockOffPOLineHandler -- STO is one multi-line
// document (not PO's one-doc-per-material split), so "remove one bad item"
// means knocking off a single stock_transfer_order_line, not the whole
// document. The line_status/knock_off_* columns already existed on this
// table (matching PO's shape) but nothing ever wrote KNOCKED_OFF to them --
// dispatchSTOHandler/closeSTOHandler were already written to treat
// KNOCKED_OFF lines as resolved, just never had anything setting it.
// CSN timing now matches PO exactly (createSTOHandler no longer creates one
// early -- see its own comment): at DRAFT/PENDING_APPROVAL no CSN exists
// yet, so knocking off a line there is a plain line removal, nothing to
// inactivate. Only once CREATED (post-approval) can a CSN exist for that
// material -- same restraint as PO's line knock-off: only inactivates it if
// still ORD; TRN/GED (already dispatched) is left untouched, never silently
// cancelled.
export async function knockOffSTOLineHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const lineId = getLineIdFromPath(req);
    const body = await parseBody(req);
    const reason = toTrimmedString(body.reason || body.knock_off_reason);
    if (!reason) {
      return stoErrorResponse(req, ctx, "STO_LINE_KNOCK_OFF_REASON_REQUIRED", 400, "Knock-off reason is required.");
    }

    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);
    if (!["DRAFT", "PENDING_APPROVAL", "CREATED"].includes(toUpperTrimmedString(sto.status))) {
      return stoErrorResponse(req, ctx, "STO_LINE_KNOCK_OFF_BLOCKED", 400, "STO line can only be knocked off before dispatch.");
    }

    const lines = await fetchStoLines(stoId);
    const targetLine = lines.find((line) => toTrimmedString(line.id) === lineId);
    if (!targetLine) {
      return stoErrorResponse(req, ctx, "STO_LINE_NOT_FOUND", 404, "STO line not found.");
    }
    if (toUpperTrimmedString(targetLine.line_status) === "KNOCKED_OFF") {
      return stoErrorResponse(req, ctx, "STO_LINE_ALREADY_KNOCKED_OFF", 400, "This line is already knocked off.");
    }
    if (Number(targetLine.dispatched_qty ?? 0) > 0) {
      return stoErrorResponse(req, ctx, "STO_LINE_ALREADY_DISPATCHED", 400, "This line already has dispatched quantity and cannot be knocked off.");
    }

    const nowIso = new Date().toISOString();
    const { error: lineError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order_line")
      .update({
        line_status: "KNOCKED_OFF",
        knock_off_reason: reason,
        knocked_off_by: ctx.auth_user_id,
        knocked_off_at: nowIso,
        last_updated_at: nowIso,
      })
      .eq("id", lineId);

    if (lineError) {
      return stoErrorResponse(req, ctx, "STO_LINE_KNOCK_OFF_FAILED", 500, "Unable to knock off STO line.");
    }

    try {
      await inactivateLinkedCsnsForSto({
        stoId,
        materialId: toTrimmedString(targetLine.material_id),
        stoLineId: lineId,
        reasonCode: "KOF",
        reason,
        actionedBy: ctx.auth_user_id,
        eligibleStatuses: ["ORD"],
      });
    } catch (_csnError) {
      return stoErrorResponse(req, ctx, "STO_LINE_KNOCK_OFF_FAILED", 500, "Unable to inactivate linked CSN for knocked-off line.");
    }

    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_LINE_KNOCK_OFF_FAILED";
    const status = code === "STO_NOT_FOUND" ? 404 : code === "STO_LINE_NOT_FOUND" ? 404 : code === "STO_SCOPE_VIOLATION" ? 403 : code.includes("REQUIRED") || code.includes("BLOCKED") || code.includes("ALREADY") ? 400 : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

export async function transformSubCSNToSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const csnId = getIdFromPath(req);
    const body = await parseBody(req);
    const companyId = await getCompanyScope(ctx, toTrimmedString(body.company_id));
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return stoErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }
    const subCsn = await getSubCsnById(csnId, companyId);

    if (!toTrimmedString(subCsn.mother_csn_id)) {
      return stoErrorResponse(req, ctx, "SUB_CSN_REQUIRED", 400, "Only sub CSN can be transformed to STO.");
    }
    if (toTrimmedString(subCsn.sto_id)) {
      return stoErrorResponse(req, ctx, "CSN_ALREADY_LINKED_TO_STO", 400, "CSN is already linked to an STO.");
    }

    const sendingCompanyId = toTrimmedString(body.sending_company_id) || companyId;
    const receivingCompanyId = toTrimmedString(body.receiving_company_id) || toTrimmedString(subCsn.consignee_company_id) || companyId;
    const sendingCostCenterId = toTrimmedString(body.sending_cost_center_id);
    const receivingCostCenterId = toTrimmedString(body.receiving_cost_center_id);
    if (!sendingCostCenterId || !receivingCostCenterId) {
      return stoErrorResponse(req, ctx, "STO_COST_CENTERS_REQUIRED", 400, "sending_cost_center_id and receiving_cost_center_id are required.");
    }
    const sto = await buildConsignmentStoFromSubCsns({
      csnIds: [csnId],
      sendingCompanyId,
      receivingCompanyId,
      sendingCostCenterId,
      receivingCostCenterId,
      stoDate: todayIsoDate(),
      remarks: `Auto-created from sub CSN ${subCsn.csn_number ?? csnId}`,
      lineConfigs: new Map([[csnId, body]]),
      actionedBy: ctx.auth_user_id,
    });

    return okResponse(await hydrateSto(String(sto.id), ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_TRANSFORM_FAILED";
    const status = code === "CSN_NOT_FOUND" ? 404 : code === "STO_LANE_LEAD_TIME_MISSING" ? 422 : 500;
    return stoErrorResponse(req, ctx, code, status, code === "STO_LANE_LEAD_TIME_MISSING"
      ? "No company-to-company lead time exists for this sending/receiving pair. Add it in Lead Time Masters > Company to Company first."
      : code);
  }
}

export async function confirmSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const body = await parseBody(req);
    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);

    if (toUpperTrimmedString(sto.status) !== "DRAFT") {
      return stoErrorResponse(req, ctx, "STO_CONFIRM_BLOCKED", 422, "Only DRAFT STO can be confirmed.");
    }

    const requiresApproval = body.approval_required === true;
    const nextStatus = requiresApproval ? "PENDING_APPROVAL" : "CREATED";
    await transitionSto(sto, nextStatus, ctx.auth_user_id, toTrimmedString(body.remarks) || null);

    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_CONFIRM_FAILED";
    const status = code === "STO_NOT_FOUND" ? 404 : code.includes("BLOCKED") ? 422 : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

export async function approveSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const stoId = getIdFromPath(req);
    const body = await parseBody(req);
    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);
    await assertStoApproverRole(ctx, toTrimmedString(sto.sending_company_id), toTrimmedString(sto.created_by));

    if (toUpperTrimmedString(sto.status) !== "PENDING_APPROVAL") {
      return stoErrorResponse(req, ctx, "STO_APPROVAL_STATE_INVALID", 422, "STO is not pending approval.");
    }

    // A reinstated (previously cancelled) STO gets its own CSNs back instead of new ones. The requester may not
    // approve their own request (SA/GA/Director/ACL-MASTER keep the blanket override they have on ordinary approval).
    let restoredCsnCount = 0;
    if (sto.reinstate_pending === true) {
      if (toTrimmedString(sto.reinstate_requested_by) === ctx.auth_user_id && !hasBlanketApprovalOverride(ctx)) {
        throw new Error("PROCUREMENT_SELF_APPROVAL_FORBIDDEN");
      }
      restoredCsnCount = await restoreReinstatedStoCsns(stoId, ctx.auth_user_id);
    }

    await transitionSto(sto, "CREATED", ctx.auth_user_id, toTrimmedString(body.remarks) || null, {
      skipCsnCreation: restoredCsnCount > 0,
    });
    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_APPROVE_FAILED";
    const status = code === "STO_NOT_FOUND"
      ? 404
      : code === "PROCUREMENT_HEAD_REQUIRED" || code === "PROCUREMENT_SELF_APPROVAL_FORBIDDEN"
      ? 403
      : code.includes("INVALID")
      ? 422
      : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

export async function rejectSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const stoId = getIdFromPath(req);
    const body = await parseBody(req);
    const remarks = toTrimmedString(body.remarks);
    if (!remarks) {
      return stoErrorResponse(req, ctx, "PROCUREMENT_REMARKS_REQUIRED", 400, "Remarks are required.");
    }

    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);
    await assertStoApproverRole(ctx, toTrimmedString(sto.sending_company_id), toTrimmedString(sto.created_by));

    if (toUpperTrimmedString(sto.status) !== "PENDING_APPROVAL") {
      return stoErrorResponse(req, ctx, "STO_APPROVAL_STATE_INVALID", 422, "STO is not pending approval.");
    }

    // A rejected reinstate returns the STO to CANCELLED, never DRAFT.
    if (sto.reinstate_pending === true) {
      const { error: reinstateRejectError } = await serviceRoleClient.schema("erp_procurement").rpc("reinstate_sto_reject", {
        p_sto_id: stoId, p_actor: ctx.auth_user_id, p_remarks: remarks,
      });
      if (reinstateRejectError) throw new Error("STO_REJECT_FAILED");
      return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
    }

    const { data: updatedSto, error } = await serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order")
      .update({
        status: "DRAFT",
        remarks,
        last_updated_at: new Date().toISOString(),
        last_updated_by: ctx.auth_user_id,
      })
      .eq("id", stoId)
      .select("*")
      .single();

    if (error || !updatedSto) {
      throw new Error("STO_REJECT_FAILED");
    }

    await insertStoApprovalLog({
      stoId,
      action: "REJECTED",
      fromStatus: "PENDING_APPROVAL",
      toStatus: "DRAFT",
      remarks,
      actionedBy: ctx.auth_user_id,
    });

    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_REJECT_FAILED";
    const status = code === "STO_NOT_FOUND"
      ? 404
      : code === "PROCUREMENT_HEAD_REQUIRED" || code === "PROCUREMENT_SELF_APPROVAL_FORBIDDEN"
      ? 403
      : code.includes("REQUIRED")
      ? 400
      : code.includes("INVALID")
      ? 422
      : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

export async function amendSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const body = await parseBody(req);
    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);

    const currentStatus = toUpperTrimmedString(sto.status);
    if (currentStatus !== "CREATED" && currentStatus !== "PENDING_APPROVAL") {
      return stoErrorResponse(req, ctx, "STO_AMEND_BLOCKED", 422, "STO cannot be amended in current state.");
    }

    const stoLineId = toTrimmedString(body.sto_line_id);
    const existingLines = await fetchStoLines(stoId);
    const targetLine = stoLineId
      ? existingLines.find((line) => toTrimmedString(line.id) === stoLineId) ?? null
      : null;

    if (stoLineId && !targetLine) {
      return stoErrorResponse(req, ctx, "STO_LINE_NOT_FOUND", 404, "STO line not found.");
    }

    const amendmentNumber = await getNextStoAmendmentNumber(stoId);
    const amendmentEntries: JsonRecord[] = [];
    let requiresApproval = false;
    const headerUpdates: JsonRecord = {
      last_updated_at: new Date().toISOString(),
      last_updated_by: ctx.auth_user_id,
    };
    const lineUpdates: JsonRecord = {
      last_updated_at: new Date().toISOString(),
    };

    const pushAmendment = (
      fieldName: string,
      oldValue: unknown,
      newValue: unknown,
      targetLineId?: string | null,
    ) => {
      const approvalRequired = fieldName === "quantity" || fieldName === "transfer_price";
      amendmentEntries.push({
        sto_id: stoId,
        sto_line_id: targetLineId || null,
        amendment_number: amendmentNumber,
        field_changed: fieldName,
        old_value: oldValue == null ? null : String(oldValue),
        new_value: newValue == null ? null : String(newValue),
        requires_approval: approvalRequired,
        approval_status: approvalRequired ? "PENDING" : "APPROVED",
        approved_by: approvalRequired ? null : ctx.auth_user_id,
        approved_at: approvalRequired ? null : new Date().toISOString(),
        amended_by: ctx.auth_user_id,
      });
    };

    const candidateFields: Record<string, unknown> = {
      quantity: body.quantity,
      transfer_price: body.transfer_price,
      expected_delivery_date: body.expected_delivery_date,
      payment_term_id: body.payment_term_id,
      freight_term: body.freight_term,
      remarks: body.remarks,
      sending_cost_center_id: body.sending_cost_center_id,
      receiving_cost_center_id: body.receiving_cost_center_id,
    };

    for (const [fieldName, rawValue] of Object.entries(candidateFields)) {
      if (rawValue === undefined || !MUTABLE_STO_AMENDMENT_FIELDS.has(fieldName)) {
        continue;
      }
      const lineScoped = ["quantity", "transfer_price", "expected_delivery_date", "payment_term_id", "freight_term"].includes(fieldName);
      if (lineScoped && !targetLine) {
        return stoErrorResponse(req, ctx, "STO_LINE_REQUIRED", 400, "STO line id is required for line amendment.");
      }

      const normalizedValue = typeof rawValue === "string" ? rawValue.trim() : rawValue;
      const oldValue = lineScoped ? targetLine?.[fieldName] : sto[fieldName];
      if (String(oldValue ?? "") === String(normalizedValue ?? "")) {
        continue;
      }

      if (fieldName === "quantity" || fieldName === "transfer_price") {
        requiresApproval = true;
      }

      pushAmendment(fieldName, oldValue, normalizedValue, targetLine ? toTrimmedString(targetLine.id) : null);

      if (fieldName === "quantity") {
        const quantity = parsePositiveNumber(normalizedValue);
        if (!quantity) {
          return stoErrorResponse(req, ctx, "STO_INVALID_LINE_VALUES", 400, "Invalid quantity.");
        }
        const receivedQty = Number(targetLine?.received_qty ?? 0);
        lineUpdates.quantity = quantity;
        lineUpdates.balance_qty = Number(Math.max(quantity - receivedQty, 0).toFixed(6));
      } else if (fieldName === "transfer_price") {
        const transferPrice = parsePositiveNumber(normalizedValue);
        if (!transferPrice) {
          return stoErrorResponse(req, ctx, "STO_INVALID_LINE_VALUES", 400, "Invalid transfer price.");
        }
        lineUpdates.transfer_price = Number(transferPrice.toFixed(4));
      } else if (fieldName === "payment_term_id") {
        const paymentTermId = toTrimmedString(normalizedValue);
        if (!(await getPaymentTermRow(paymentTermId))) {
          return stoErrorResponse(req, ctx, "PROCUREMENT_PAYMENT_TERM_NOT_FOUND", 404, "Payment term not found.");
        }
        lineUpdates.payment_term_id = paymentTermId;
      } else if (fieldName === "freight_term") {
        const freightTerm = toUpperTrimmedString(normalizedValue);
        if (!STO_FREIGHT_TERMS.has(freightTerm)) {
          return stoErrorResponse(req, ctx, "STO_FREIGHT_TERM_INVALID", 400, "A valid freight term is required.");
        }
        // An invoice group is one STO, so it must never inherit a different
        // freight rule from another still-active STO line.  The normal edit
        // handler validates a complete line patch; amendments need the same
        // guard before changing just this one line.
        if (existingLines.some((line) => (
          toTrimmedString(line.id) !== toTrimmedString(targetLine?.id)
          && toUpperTrimmedString(line.freight_term) !== freightTerm
        ))) {
          return stoErrorResponse(req, ctx, "STO_FREIGHT_TERM_CONFLICT", 400, "Every line in one STO must have the same freight term.");
        }
        lineUpdates.freight_term = freightTerm;
      } else if (fieldName === "expected_delivery_date") {
        lineUpdates.expected_delivery_date = toTrimmedString(normalizedValue) || null;
      } else if (fieldName === "sending_cost_center_id" || fieldName === "receiving_cost_center_id") {
        const costCenterId = toTrimmedString(normalizedValue);
        if (!(await getCostCenterRow(costCenterId))) {
          return stoErrorResponse(req, ctx, "PROCUREMENT_COST_CENTER_NOT_FOUND", 404, "Cost center not found.");
        }
        headerUpdates[fieldName] = costCenterId;
      } else {
        headerUpdates[fieldName] = normalizedValue || null;
      }
    }

    if (amendmentEntries.length === 0) {
      return stoErrorResponse(req, ctx, "STO_NO_AMENDMENT_CHANGES", 400, "No amendment changes provided.");
    }

    const effectivePendingStatus = requiresApproval ? "PENDING_APPROVAL" : currentStatus;
    const { data: updatedSto, error: stoUpdateError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order")
      .update({
        ...headerUpdates,
        status: effectivePendingStatus,
      })
      .eq("id", stoId)
      .select("*")
      .single();

    if (stoUpdateError || !updatedSto) {
      throw new Error("STO_AMEND_FAILED");
    }

    if (targetLine && Object.keys(lineUpdates).length > 1) {
      const lineUpdateResult = await serviceRoleClient
        .schema("erp_procurement")
        .from("stock_transfer_order_line")
        .update(lineUpdates)
        .eq("id", targetLine.id)
        .select("*")
        .single();

      if (lineUpdateResult.error) {
        throw new Error("STO_LINE_AMEND_FAILED");
      }
    }

    const amendmentInsert = await serviceRoleClient
      .schema("erp_procurement")
      .from("sto_amendment_log")
      .insert(amendmentEntries);

    if (amendmentInsert.error) {
      throw new Error("STO_AMEND_LOG_FAILED");
    }

    return okResponse(
      await enrichProcurementUserDisplays({
        ...updatedSto,
        requires_approval: requiresApproval,
        workflow_status: requiresApproval ? "PENDING_AMENDMENT" : updatedSto.status,
      }),
      ctx.request_id,
      req,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_AMEND_FAILED";
    const status =
      code === "STO_NOT_FOUND" || code === "STO_LINE_NOT_FOUND" || code === "PROCUREMENT_COST_CENTER_NOT_FOUND" || code === "PROCUREMENT_PAYMENT_TERM_NOT_FOUND"
        ? 404
        : code.includes("BLOCKED") || code.includes("INVALID")
          ? 422
          : code.includes("REQUIRED") || code.includes("NO_AMENDMENT")
            ? 400
            : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

export async function approveSTOAmendmentHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const stoId = getIdFromPath(req);
    const body = await parseBody(req);
    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);
    await assertStoApproverRole(ctx, toTrimmedString(sto.sending_company_id), toTrimmedString(sto.created_by));

    const { data: pendingLogs, error: logError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("sto_amendment_log")
      .select("*")
      .eq("sto_id", stoId)
      .eq("requires_approval", true)
      .eq("approval_status", "PENDING");

    if (logError) {
      throw new Error("STO_AMEND_LOOKUP_FAILED");
    }
    if (!pendingLogs || pendingLogs.length === 0) {
      return stoErrorResponse(req, ctx, "STO_NO_PENDING_AMENDMENT", 422, "No pending amendment found.");
    }

    const nowIso = new Date().toISOString();
    const logUpdate = await serviceRoleClient
      .schema("erp_procurement")
      .from("sto_amendment_log")
      .update({
        approval_status: "APPROVED",
        approved_by: ctx.auth_user_id,
        approved_at: nowIso,
        rejection_reason: null,
      })
      .eq("sto_id", stoId)
      .eq("requires_approval", true)
      .eq("approval_status", "PENDING");

    if (logUpdate.error) {
      throw new Error("STO_AMEND_APPROVE_FAILED");
    }

    const { data: updatedSto, error: stoUpdateError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order")
      .update({
        status: "CREATED",
        last_updated_at: nowIso,
        last_updated_by: ctx.auth_user_id,
      })
      .eq("id", stoId)
      .select("*")
      .single();

    if (stoUpdateError || !updatedSto) {
      throw new Error("STO_AMEND_APPROVE_FAILED");
    }

    await insertStoApprovalLog({
      stoId,
      action: "APPROVED",
      fromStatus: "PENDING_AMENDMENT",
      toStatus: "CREATED",
      remarks: toTrimmedString(body.remarks) || null,
      actionedBy: ctx.auth_user_id,
    });

    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_AMEND_APPROVE_FAILED";
    const status =
      code === "STO_NOT_FOUND" ? 404
        : code === "PROCUREMENT_HEAD_REQUIRED" || code === "PROCUREMENT_SELF_APPROVAL_FORBIDDEN" ? 403
        : code.includes("NO_PENDING") ? 422
        : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

// Dispatch belongs to SO03 DO -> SO02 invoice/PGI. The retired direct
// posting route must not create a second stock issue for the same STO.
export async function dispatchSTOHandler(req: Request, ctx: ProcurementHandlerContext): Promise<Response> {
  const sto = await fetchSto(getIdFromPath(req));
  await assertCompanyScope(ctx, toTrimmedString(sto.sending_company_id));
  return stoErrorResponse(req, ctx, "STO_DISPATCH_USE_SO03", 409,
    "Create a Delivery Order in SO03 for the sending company, then post its invoice in SO02.");
}

export async function updateGateExitOutboundWeightHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const gateExitId = getPathSegments(req)[4] ?? "";
    const body = await parseBody(req);
    const tareWeight = parsePositiveNumber(body.tare_weight);
    if (!gateExitId || !tareWeight) {
      return stoErrorResponse(req, ctx, "GXO_WEIGHT_INVALID", 400, "gate exit id and tare_weight are required.");
    }

    const { data: gateExit, error: fetchError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("gate_exit_outbound")
      .select("*")
      .eq("id", gateExitId)
      .single();

    if (fetchError || !gateExit) {
      return stoErrorResponse(req, ctx, "GXO_NOT_FOUND", 404, "Outbound gate exit not found.");
    }

    await assertCompanyScope(ctx, toTrimmedString(gateExit.company_id));

    const grossWeight = parseNullableNumber(gateExit.gross_weight);
    const netWeight = grossWeight !== null ? Number((grossWeight - tareWeight).toFixed(6)) : null;
    const { data, error } = await serviceRoleClient
      .schema("erp_procurement")
      .from("gate_exit_outbound")
      .update({
        tare_weight: tareWeight,
        net_weight: netWeight,
      })
      .eq("id", gateExitId)
      .select("*")
      .single();

    if (error || !data) {
      return stoErrorResponse(req, ctx, "GXO_WEIGHT_UPDATE_FAILED", 500, "Unable to update gate exit outbound weight.");
    }

    return okResponse(data, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "GXO_WEIGHT_UPDATE_FAILED";
    const status = code === "GXO_NOT_FOUND" ? 404 : code === "COMPANY_SCOPE_VIOLATION" ? 403 : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

export async function confirmSTOReceiptHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);

    // §133 gap found 2026-09-11: this used to roll up received qty from
    // goods_receipt_line rows tagged with sto_line_id -- but grn.handlers.ts's
    // "new design: 1 GE line -> 1 GRN" (current, active create path) never
    // inserts into goods_receipt_line at all; that roll-up always iterated
    // zero rows for real data, then still unconditionally stamped RECEIVED
    // regardless of actual balance. grn.handlers.ts's updateStoLineReceipt()
    // already keeps stock_transfer_order_line's received_qty/balance_qty/
    // line_status correct at GRN post/reverse time (§133 fix, same day) --
    // this handler now only needs to gate the header status transition on
    // that already-correct state, same pattern as closeSTOHandler's
    // hasOpenBalance check below.
    const { data: grn, error: grnError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("goods_receipt")
      .select("id")
      .eq("sto_id", stoId)
      .eq("status", "POSTED")
      .limit(1)
      .maybeSingle();

    if (grnError) {
      return stoErrorResponse(req, ctx, "STO_RECEIPT_GRN_CHECK_FAILED", 500, "Unable to validate STO receipt GRN.");
    }
    if (!grn) {
      return stoErrorResponse(req, ctx, "STO_RECEIPT_GRN_MISSING", 400, "No POSTED GRN found for this STO.");
    }

    const lines = await fetchStoLines(stoId);
    const hasOpenBalance = lines.some((line) => {
      const balanceQty = parseNullableNumber(line.balance_qty) ?? 0;
      const lineStatus = toUpperTrimmedString(line.line_status);
      return balanceQty > 0 && lineStatus !== "KNOCKED_OFF";
    });
    if (hasOpenBalance) {
      return stoErrorResponse(req, ctx, "STO_RECEIPT_BALANCE_REMAINING", 400, "All STO lines must be fully received or knocked off before confirming receipt.");
    }

    const { error: updateError } = await serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order")
      .update({
        status: "RECEIVED",
        last_updated_at: new Date().toISOString(),
        last_updated_by: ctx.auth_user_id,
      })
      .eq("id", stoId);

    if (updateError) {
      return stoErrorResponse(req, ctx, "STO_RECEIPT_CONFIRM_FAILED", 500, "Unable to confirm STO receipt.");
    }

    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_RECEIPT_CONFIRM_FAILED";
    const status = code === "STO_NOT_FOUND" ? 404 : code === "STO_RECEIPT_GRN_MISSING" || code === "STO_RECEIPT_BALANCE_REMAINING" ? 400 : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}

export async function closeSTOHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    assertProcurementReadRole(ctx);
    const stoId = getIdFromPath(req);
    const sto = await fetchSto(stoId);
    await assertStoVisibleToContext(ctx, sto);

    if (toUpperTrimmedString(sto.status) !== "RECEIVED") {
      return stoErrorResponse(req, ctx, "STO_CLOSE_BLOCKED", 400, "Only RECEIVED STO can be closed.");
    }

    const lines = await fetchStoLines(stoId);
    const hasOpenBalance = lines.some((line) => {
      const balanceQty = parseNullableNumber(line.balance_qty) ?? 0;
      const lineStatus = toUpperTrimmedString(line.line_status);
      return balanceQty > 0 && lineStatus !== "KNOCKED_OFF";
    });

    if (hasOpenBalance) {
      return stoErrorResponse(req, ctx, "STO_CLOSE_BALANCE_REMAINING", 400, "All STO lines must have zero balance or be knocked off before closing.");
    }

    const { error } = await serviceRoleClient
      .schema("erp_procurement")
      .from("stock_transfer_order")
      .update({
        status: "CLOSED",
        last_updated_at: new Date().toISOString(),
        last_updated_by: ctx.auth_user_id,
      })
      .eq("id", stoId);

    if (error) {
      return stoErrorResponse(req, ctx, "STO_CLOSE_FAILED", 500, "Unable to close STO.");
    }

    return okResponse(await hydrateSto(stoId, ctx), ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STO_CLOSE_FAILED";
    const status = code === "STO_NOT_FOUND" ? 404 : 500;
    return stoErrorResponse(req, ctx, code, status, code);
  }
}
