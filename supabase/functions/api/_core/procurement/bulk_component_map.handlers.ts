/*
 * File-Path: supabase/functions/api/_core/procurement/bulk_component_map.handlers.ts
 * Domain: PROCUREMENT / ACCOUNTS + PO12
 * Purpose: "Bulk Component Map" — one shared page reachable from both AC01's
 *          and PO12 Tab 1's own "Bulk Component Map" button. Lets the user
 *          build one or more cost/deduction lines (AC01's own Section 5/6
 *          vocabulary) and apply them across many selected GRNs at once,
 *          either "Same-to-Many" (same rate/amount on every GRN) or
 *          "Distributed" (one lump-sum total split Equally or As-per-GRN-
 *          qty). Design: docs/PROCUREMENT-DESIGN-DOC.md Point 3.5.8 (both
 *          the original mechanism lock and the 2026-10-06 Page/UI Design
 *          addendum).
 *
 * Write mechanism — never AC01's own save_ac01_grn_cost RPC (it replaces a
 * GRN's full line set). apply_bulk_landed_components adds / removes lines for
 * one GRN in one transaction; the changed GRNs are then re-valued and cascaded
 * in one pass (see revalueAppliedGrns).
 *
 * Access — per selected GRN, independently: whichever of AC01's own
 * canWriteAC01() (GRN's own company) or PO12's own canWriteCrcp() (GRN's
 * Bill-To company, CRCP-enabled PO/STO) actually applies. A GRN satisfying
 * neither is reported per-row as forbidden, never failing the whole batch.
 *
 * Authority: Backend
 */

import type { ContextResolution } from "../../_pipeline/context.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { errorResponse, okResponse } from "../response.ts";
import { assertCompanyScope } from "../../_shared/companyScope.ts";
import { componentLabel, costKey, deductionKey, findExactCopy } from "./landed_duplicates.ts";
import { consideredQtyBase, landedRatePerBaseUnit } from "./po12_math.ts";
import { cascadeRecalculate, type CascadeNode } from "./opening_stock.handlers.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { canWriteAC01 } from "./ac01.handlers.ts";
import { canWriteCrcp } from "./crcp_discrepancy.handlers.ts";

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

function bulkMapErrorResponse(
  req: Request,
  ctx: ProcurementHandlerContext,
  code: string,
  status: number,
  message: string,
): Response {
  return errorResponse(code, message, ctx.request_id, "NONE", status, {}, req);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// Same ADDITIONAL_DUTY_IGST exclusion save_ac01_grn_cost's own v_net_amount
// computation applies — that duty is fully excluded from Landed Cost.

// Apply-As (formerly a single page-wide "Value-Application Mode") is now
// per-line -- business owner, 2026-10-07: a real batch commonly mixes a
// qty-proportional charge (Freight) with a flat same-everywhere charge
// (a fixed admin fee) in one go, so one shared mode for every added line
// was a real limitation, not just a UI simplification.
type CostLineInput = {
  cost_type: string;
  amount: number;
  entry_mode: "AD_HOC" | "PER_UOM";
  has_gst: boolean;
  gst_treatment: "EXCLUSIVE" | "INCLUSIVE" | null;
  gst_rate: number | null;
  party_type: string;
  cha_id: string | null;
  bill_reference: string | null;
  bill_date: string | null;
  description: string | null;
  mode: "SAME_TO_MANY" | "DISTRIBUTED";
  split_method: "EQUALLY" | "AS_PER_QTY";
};

type DeductionLineInput = {
  deduction_type_id: string;
  amount: number | null;
  percentage: number | null;
  round_off: number | null;
  party_type: string;
  in_landed: boolean;
  mode: "SAME_TO_MANY" | "DISTRIBUTED";
  split_method: "EQUALLY" | "AS_PER_QTY";
};

type GrnPlanRow = {
  grn_id: string;
  grn_number: string;
  company_id: string;
  considered_qty_base: number;
  cost_lines: CostLineInput[];
  deduction_lines: DeductionLineInput[];
  bill_to_company_id: string | null;
  removed_count: number;
};

type ForbiddenRow = { grn_id: string; grn_number: string; reason: string };

function parseCostLines(raw: unknown): CostLineInput[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => {
      const line = entry as JsonRecord;
      const amount = Number(line.amount);
      const costType = toTrimmedString(line.cost_type);
      if (!costType || !Number.isFinite(amount) || amount === 0) return null;
      return {
        cost_type: costType,
        amount,
        entry_mode: line.entry_mode === "PER_UOM" ? "PER_UOM" : "AD_HOC",
        has_gst: line.has_gst === true,
        gst_treatment: line.gst_treatment === "INCLUSIVE" ? "INCLUSIVE" : "EXCLUSIVE",
        gst_rate: line.gst_rate != null && line.gst_rate !== "" ? Number(line.gst_rate) : null,
        party_type: toTrimmedString(line.party_type) || "VENDOR",
        cha_id: toTrimmedString(line.cha_id) || null,
        bill_reference: toTrimmedString(line.bill_reference) || null,
        bill_date: toTrimmedString(line.bill_date) || null,
        description: toTrimmedString(line.description) || null,
        mode: line.mode === "DISTRIBUTED" ? "DISTRIBUTED" : "SAME_TO_MANY",
        split_method: line.split_method === "AS_PER_QTY" ? "AS_PER_QTY" : "EQUALLY",
      } as CostLineInput;
    })
    .filter((line): line is CostLineInput => line !== null);
}

function parseDeductionLines(raw: unknown): DeductionLineInput[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => {
      const line = entry as JsonRecord;
      const deductionTypeId = toTrimmedString(line.deduction_type_id);
      const amount = line.amount != null && line.amount !== "" ? Number(line.amount) : null;
      if (!deductionTypeId || amount === null || !Number.isFinite(amount) || amount === 0) return null;
      return {
        deduction_type_id: deductionTypeId,
        amount,
        percentage: line.percentage != null && line.percentage !== "" ? Number(line.percentage) : null,
        round_off: line.round_off != null && line.round_off !== "" ? Number(line.round_off) : null,
        party_type: toTrimmedString(line.party_type) || "VENDOR",
        in_landed: line.in_landed === true,
        mode: line.mode === "DISTRIBUTED" ? "DISTRIBUTED" : "SAME_TO_MANY",
        split_method: line.split_method === "AS_PER_QTY" ? "AS_PER_QTY" : "EQUALLY",
      } as DeductionLineInput;
    })
    .filter((line): line is DeductionLineInput => line !== null);
}

function parseStringList(raw: unknown): string[] {
  return Array.isArray(raw) ? [...new Set(raw.map(toTrimmedString).filter(Boolean))] : [];
}

// Distributes `total` across `grns` (in the given order), either Equally or
// As-per-GRN-qty (proportional to each GRN's own Base-UoM Considered Qty).
// The last GRN absorbs the rounding remainder so the sum always equals
// `total` exactly -- never silently drops a paisa anywhere.
function distributeAmount(
  total: number,
  grns: Array<{ grn_id: string; considered_qty_base: number }>,
  splitMethod: "EQUALLY" | "AS_PER_QTY",
): Map<string, number> {
  const result = new Map<string, number>();
  if (grns.length === 0) return result;
  if (splitMethod === "AS_PER_QTY") {
    const sumQty = grns.reduce((sum, g) => sum + g.considered_qty_base, 0);
    if (sumQty <= 0) {
      throw new Error("BULK_MAP_ZERO_QTY_FOR_DISTRIBUTION");
    }
    let allocated = 0;
    grns.forEach((g, index) => {
      if (index === grns.length - 1) {
        result.set(g.grn_id, round2(total - allocated));
        return;
      }
      const share = round2(total * (g.considered_qty_base / sumQty));
      allocated += share;
      result.set(g.grn_id, share);
    });
    return result;
  }
  // EQUALLY
  const share = round2(total / grns.length);
  let allocated = 0;
  grns.forEach((g, index) => {
    if (index === grns.length - 1) {
      result.set(g.grn_id, round2(total - allocated));
      return;
    }
    allocated += share;
    result.set(g.grn_id, share);
  });
  return result;
}

// Core plan builder shared by preview (dry-run) and apply (writes). Resolves
// per-GRN access (AC01-or-CRCP, independently), computes each GRN's own
// resulting cost/deduction lines per the chosen mode, and flags duplicate-
// value matches against each GRN's existing lines -- all without writing.
async function buildBulkComponentMapPlan(
  ctx: ProcurementHandlerContext,
  body: JsonRecord,
): Promise<{
  allowed: GrnPlanRow[];
  forbidden: ForbiddenRow[];
  blocked: ForbiddenRow[];
  duplicateWarnings: Array<{ grn_id: string; grn_number: string; kind: "cost" | "deduction"; label: string; amount: number }>;
}> {
  const grnIds = Array.isArray(body.grn_ids) ? [...new Set(body.grn_ids.map(toTrimmedString).filter(Boolean))] : [];
  if (grnIds.length === 0) throw new Error("BULK_MAP_NO_GRNS_SELECTED");

  const costLineInputs = parseCostLines(body.cost_lines);
  const deductionLineInputs = parseDeductionLines(body.deduction_lines);
  const removeCostTypes = parseStringList(body.remove_cost_types);
  const removeDeductionTypeIds = parseStringList(body.remove_deduction_type_ids);
  const removing = removeCostTypes.length > 0 || removeDeductionTypeIds.length > 0;
  if (costLineInputs.length === 0 && deductionLineInputs.length === 0 && !removing) {
    throw new Error("BULK_MAP_NO_LINES_ENTERED");
  }

  const grnRows = await fetchInChunks<JsonRecord>(grnIds, (idChunk) =>
    serviceRoleClient.schema("erp_procurement").from("goods_receipt")
      .select("id, grn_number, company_id, po_id, sto_id, considered_qty, received_qty, per_pack_qty")
      .in("id", idChunk));
  const grnMap = new Map(grnRows.map((row) => [String(row.id), row]));

  const poIds = [...new Set(grnRows.map((row) => toTrimmedString(row.po_id)).filter(Boolean))];
  const stoIds = [...new Set(grnRows.map((row) => toTrimmedString(row.sto_id)).filter(Boolean))];
  const [poRows, stoRows] = await Promise.all([
    poIds.length
      ? fetchInChunks<JsonRecord>(poIds, (idChunk) =>
        serviceRoleClient.schema("erp_procurement").from("purchase_order")
          .select("id, company_id, crcp_enabled").in("id", idChunk))
      : Promise.resolve([] as JsonRecord[]),
    stoIds.length
      ? fetchInChunks<JsonRecord>(stoIds, (idChunk) =>
        serviceRoleClient.schema("erp_procurement").from("stock_transfer_order")
          .select("id, receiving_company_id, crcp_enabled").in("id", idChunk))
      : Promise.resolve([] as JsonRecord[]),
  ]);
  const poMap = new Map(poRows.map((row) => [String(row.id), row]));
  const stoMap = new Map(stoRows.map((row) => [String(row.id), row]));

  const allowed: GrnPlanRow[] = [];
  const forbidden: ForbiddenRow[] = [];

  for (const grnId of grnIds) {
    const grn = grnMap.get(grnId);
    if (!grn) {
      forbidden.push({ grn_id: grnId, grn_number: "", reason: "GRN not found." });
      continue;
    }
    const grnNumber = toTrimmedString(grn.grn_number);
    const companyId = toTrimmedString(grn.company_id);
    const ownCompanyAllowed = companyId ? await canWriteAC01(ctx, companyId) : false;

    let billToCompanyId: string | null = null;
    let crcpAllowed = false;
    if (!ownCompanyAllowed) {
      const po = grn.po_id ? poMap.get(toTrimmedString(grn.po_id)) : null;
      const sto = grn.sto_id ? stoMap.get(toTrimmedString(grn.sto_id)) : null;
      const resolvedBillTo = toTrimmedString(po?.company_id ?? sto?.receiving_company_id);
      const crcpEnabled = Boolean(po?.crcp_enabled ?? sto?.crcp_enabled ?? false);
      if (resolvedBillTo && crcpEnabled) {
        billToCompanyId = resolvedBillTo;
        crcpAllowed = await canWriteCrcp(ctx, resolvedBillTo, "WRITE", "PROC_PLANT_TRANSFER_LIST");
      }
    }

    // Removing lines is an AC01 action; the PO12 CRCP path can only add.
    if (removing && !ownCompanyAllowed) {
      forbidden.push({ grn_id: grnId, grn_number: grnNumber, reason: "Removing components needs AC01 edit access." });
      continue;
    }

    if (!ownCompanyAllowed && !crcpAllowed) {
      forbidden.push({ grn_id: grnId, grn_number: grnNumber, reason: "No write access (neither AC01 nor PO12 CRCP path) for this GRN." });
      continue;
    }

    allowed.push({
      grn_id: grnId,
      grn_number: grnNumber,
      company_id: companyId,
      considered_qty_base: consideredQtyBase(grn),
      cost_lines: [],
      deduction_lines: [],
      bill_to_company_id: ownCompanyAllowed ? null : billToCompanyId,
      removed_count: 0,
    });
  }

  if (allowed.length === 0) {
    return { allowed, forbidden, blocked: [], duplicateWarnings: [] };
  }

  // Per-line distribution: SAME_TO_MANY copies the line unchanged onto every
  // allowed GRN (PER_UOM's own rate-x-qty math happens later, at apply time,
  // the same way save_ac01_grn_cost already does it). DISTRIBUTED splits
  // that line's own `amount` as one lump-sum total across only the ALLOWED
  // GRNs (a forbidden GRN never silently absorbs part of the typed total).
  // Each line carries its own mode/split_method now (2026-10-07) -- a batch
  // can freely mix, e.g., a qty-proportional Freight line with a flat
  // same-everywhere admin-fee line, in one Component Map action.
  const distributeLines = (grns: GrnPlanRow[]) => {
    for (const grn of grns) {
      grn.cost_lines = [];
      grn.deduction_lines = [];
    }
    for (const lineInput of costLineInputs) {
      if (lineInput.mode === "DISTRIBUTED") {
        const perGrnAmount = distributeAmount(
          lineInput.amount,
          grns.map((g) => ({ grn_id: g.grn_id, considered_qty_base: g.considered_qty_base })),
          lineInput.split_method,
        );
        for (const grn of grns) {
          grn.cost_lines.push({ ...lineInput, amount: perGrnAmount.get(grn.grn_id) ?? 0, entry_mode: "AD_HOC" });
        }
      } else {
        for (const grn of grns) {
          grn.cost_lines.push({ ...lineInput });
        }
      }
    }
    for (const lineInput of deductionLineInputs) {
      if (lineInput.mode === "DISTRIBUTED" && lineInput.amount != null) {
        const perGrnAmount = distributeAmount(
          lineInput.amount,
          grns.map((g) => ({ grn_id: g.grn_id, considered_qty_base: g.considered_qty_base })),
          lineInput.split_method,
        );
        for (const grn of grns) {
          grn.deduction_lines.push({ ...lineInput, amount: perGrnAmount.get(grn.grn_id) ?? 0 });
        }
      } else {
        for (const grn of grns) {
          grn.deduction_lines.push({ ...lineInput });
        }
      }
    }
  };

  // Existing lines first: an exact copy blocks that GRN, the same component
  // with anything different is only a warning the user confirms.
  const lcRows = await fetchInChunks<JsonRecord>(allowed.map((g) => g.grn_id), (idChunk) =>
    serviceRoleClient.schema("erp_procurement").from("landed_cost")
      .select("id, grn_id").in("grn_id", idChunk).order("created_at", { ascending: true }));
  // Later rows overwrite earlier ones: the latest header is the one written to.
  const lcIdByGrnId = new Map(lcRows.map((row) => [String(row.grn_id), String(row.id)]));
  const lcIds = [...new Set(lcIdByGrnId.values())];
  const [existingCostLines, existingDeductionLines] = await Promise.all([
    lcIds.length
      ? fetchInChunks<JsonRecord>(lcIds, (idChunk) =>
        serviceRoleClient.schema("erp_procurement").from("landed_cost_line")
          .select("lc_id, cost_type, amount, entry_mode, party_type, cha_id, bill_reference").in("lc_id", idChunk))
      : Promise.resolve([] as JsonRecord[]),
    lcIds.length
      ? fetchInChunks<JsonRecord>(lcIds, (idChunk) =>
        serviceRoleClient.schema("erp_procurement").from("landed_cost_deduction_line")
          .select("lc_id, deduction_type_id, amount, party_type").in("lc_id", idChunk))
      : Promise.resolve([] as JsonRecord[]),
  ]);
  const keptLines = new Map(allowed.map((grn) => {
    const lcId = lcIdByGrnId.get(grn.grn_id);
    const allCost = lcId ? existingCostLines.filter((row) => String(row.lc_id) === lcId) : [];
    const allDeduction = lcId ? existingDeductionLines.filter((row) => String(row.lc_id) === lcId) : [];
    const cost = allCost.filter((row) => !removeCostTypes.includes(toTrimmedString(row.cost_type)));
    const deduction = allDeduction.filter((row) => !removeDeductionTypeIds.includes(toTrimmedString(row.deduction_type_id)));
    grn.removed_count = (allCost.length - cost.length) + (allDeduction.length - deduction.length);
    return [grn.grn_id, { cost, deduction }];
  }));

  // A blocked GRN leaves the batch, so a Distributed total is split again over the rest.
  const blocked: ForbiddenRow[] = [];
  let pending = allowed;
  for (;;) {
    distributeLines(pending);
    const copies = pending.flatMap((grn) => {
      const kept = keptLines.get(grn.grn_id)!;
      const cost = findExactCopy(grn.cost_lines as unknown as JsonRecord[], kept.cost, costKey);
      const deduction = findExactCopy(grn.deduction_lines as unknown as JsonRecord[], kept.deduction, deductionKey);
      if (!cost && !deduction) return [];
      const what = cost ? `${componentLabel(cost.cost_type)} ${Number(cost.amount)}` : "this deduction";
      return [{ grn_id: grn.grn_id, grn_number: grn.grn_number, reason: `Already has ${what}` }];
    });
    if (copies.length === 0) break;
    blocked.push(...copies);
    const blockedIds = new Set(copies.map((row) => row.grn_id));
    pending = pending.filter((grn) => !blockedIds.has(grn.grn_id));
  }

  const duplicateWarnings: Array<{ grn_id: string; grn_number: string; kind: "cost" | "deduction"; label: string; amount: number }> = [];
  for (const grn of pending) {
    const kept = keptLines.get(grn.grn_id)!;
    for (const line of grn.cost_lines) {
      if (kept.cost.some((row) => toTrimmedString(row.cost_type) === line.cost_type)) {
        duplicateWarnings.push({ grn_id: grn.grn_id, grn_number: grn.grn_number, kind: "cost", label: componentLabel(line.cost_type), amount: line.amount });
      }
    }
    for (const line of grn.deduction_lines) {
      if (kept.deduction.some((row) => toTrimmedString(row.deduction_type_id) === line.deduction_type_id)) {
        duplicateWarnings.push({ grn_id: grn.grn_id, grn_number: grn.grn_number, kind: "deduction", label: "Deduction", amount: Number(line.amount) });
      }
    }
  }

  return { allowed: pending, forbidden, blocked, duplicateWarnings };
}

// CHA dropdown for the page's own cost-line editor -- same
// cha_company_map -> cha_master join getAC01GRNHandler already uses
// per-GRN, exposed here at plain company level since this page deals with
// many GRNs (usually all under the one company the user is working in).
export async function listBulkComponentMapChaOptionsHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const companyId = toTrimmedString(new URL(req.url).searchParams.get("company_id"));
    if (!companyId) return okResponse({ items: [] }, ctx.request_id, req);
    try {
      await assertCompanyScope(ctx, companyId);
    } catch {
      return bulkMapErrorResponse(req, ctx, "COMPANY_SCOPE_VIOLATION", 403, "You do not have access to this company.");
    }

    const { data: companyChaMaps } = await serviceRoleClient
      .schema("erp_master").from("cha_company_map")
      .select("cha_id").eq("company_id", companyId).eq("active", true);
    const companyChaIds = [...new Set(((companyChaMaps ?? []) as JsonRecord[]).map((row) => String(row.cha_id)))];
    if (companyChaIds.length === 0) return okResponse({ items: [] }, ctx.request_id, req);

    const chas = await fetchInChunks<JsonRecord>(companyChaIds, (chunk) =>
      serviceRoleClient.schema("erp_master").from("cha_master")
        .select("id, cha_code, cha_name").eq("active", true).in("id", chunk));
    return okResponse({ items: chas }, ctx.request_id, req);
  } catch (error) {
    const code = error instanceof Error ? error.message : "BULK_MAP_CHA_OPTIONS_FAILED";
    return bulkMapErrorResponse(req, ctx, code, 500, code);
  }
}

export async function previewBulkComponentMapHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const body = await parseBody(req);
    const plan = await buildBulkComponentMapPlan(ctx, body);
    return okResponse(
      {
        allowed: plan.allowed.map((g) => ({
          grn_id: g.grn_id,
          grn_number: g.grn_number,
          cost_lines: g.cost_lines,
          deduction_lines: g.deduction_lines,
          removed_count: g.removed_count,
        })),
        forbidden: plan.forbidden,
        blocked: plan.blocked,
        duplicate_warnings: plan.duplicateWarnings,
      },
      ctx.request_id,
      req,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "BULK_MAP_PREVIEW_FAILED";
    return bulkMapErrorResponse(req, ctx, code, 400, code);
  }
}

type ApplyResult = {
  grn_id: string;
  grn_number: string;
  status: "APPLIED" | "FAILED" | "FORBIDDEN";
  lc_id?: string;
  total_cost?: number;
  removed_count?: number;
  valuation?: "UPDATED" | "SKIPPED" | "FAILED";
  valuation_note?: string;
};

// Re-values stock for every GRN just changed: one replay per stock bucket, then
// the normal downstream cascade. Sets each result's valuation outcome and marks
// the landed cost POSTED only when its stock really carries the new rate.
async function revalueAppliedGrns(results: ApplyResult[], actor: string): Promise<number> {
  const applied = results.filter((row) => row.status === "APPLIED" && row.lc_id);
  if (applied.length === 0) return 0;
  const grns = await fetchInChunks<JsonRecord>(applied.map((row) => row.grn_id), (idChunk) =>
    serviceRoleClient.schema("erp_procurement").from("goods_receipt")
      .select("id, status, stock_ledger_id, split_source_grn_id, considered_qty, received_qty, per_pack_qty, grn_rate, confirmed_rate, exchange_rate, po_currency_code")
      .in("id", idChunk));
  const grnMap = new Map(grns.map((row) => [String(row.id), row]));
  const reason = "Bulk Component Map";

  const roots: CascadeNode[] = [];
  const resultsByLedger = new Map<string, ApplyResult[]>();
  const splitChildren = new Map<string, ApplyResult[]>();
  const skip = (result: ApplyResult, note: string) => {
    result.valuation = "SKIPPED";
    result.valuation_note = note;
  };

  for (const result of applied) {
    const grn = grnMap.get(result.grn_id);
    if (!grn) { skip(result, "GRN not found"); continue; }
    if (toTrimmedString(grn.status).toUpperCase() !== "POSTED") { skip(result, "GRN not posted"); continue; }
    const sourceId = toTrimmedString(grn.split_source_grn_id);
    if (sourceId) {
      splitChildren.set(sourceId, [...(splitChildren.get(sourceId) ?? []), result]);
      continue;
    }
    const ledgerId = toTrimmedString(grn.stock_ledger_id);
    if (!ledgerId) { skip(result, "No stock posting"); continue; }
    const rate = landedRatePerBaseUnit(grn, Number(result.total_cost ?? 0));
    if ("skip" in rate) { skip(result, rate.skip); continue; }
    roots.push({ ledgerId, newRate: rate.rate });
    resultsByLedger.set(ledgerId, [result]);
  }

  // DEPENDENT: sequential -- two split sources can share one stock bucket.
  for (const [sourceId, children] of splitChildren) {
    const { data, error } = await serviceRoleClient.schema("erp_procurement")
      .rpc("recalculate_commercial_split_valuation", { p_source_grn_id: sourceId, p_actor: actor, p_reason: reason });
    const ledgerId = toTrimmedString((data as JsonRecord | null)?.source_stock_ledger_id);
    if (error || !ledgerId) {
      for (const child of children) { child.valuation = "FAILED"; child.valuation_note = error?.message ?? "Split valuation failed"; }
      continue;
    }
    roots.push({ ledgerId, newRate: Number((data as JsonRecord).valuation_rate) });
    resultsByLedger.set(ledgerId, children);
  }

  let downstreamFailures = 0;
  if (roots.length > 0) {
    let steps: Array<{ ledgerId: string; ok: boolean; error?: string }>;
    try {
      steps = await cascadeRecalculate(roots, actor, reason);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Valuation failed";
      steps = roots.map((root) => ({ ledgerId: root.ledgerId, ok: false, error: message }));
    }
    // The first step for a root ledger is its own replay; later ones are downstream.
    const seenRoots = new Set<string>();
    for (const step of steps) {
      const owners = resultsByLedger.get(step.ledgerId);
      if (!owners || seenRoots.has(step.ledgerId)) {
        if (!step.ok) downstreamFailures += 1;
        continue;
      }
      seenRoots.add(step.ledgerId);
      for (const owner of owners) {
        owner.valuation = step.ok ? "UPDATED" : "FAILED";
        if (!step.ok) owner.valuation_note = step.error;
      }
    }
  }

  const postedIds = applied.filter((row) => row.valuation === "UPDATED").map((row) => String(row.lc_id));
  const pendingIds = applied.filter((row) => row.valuation !== "UPDATED").map((row) => String(row.lc_id));
  for (const [ids, patch] of [
    [postedIds, { status: "POSTED", posted_by: actor, posted_at: new Date().toISOString() }],
    [pendingIds, { status: "DRAFT" }],
  ] as const) {
    for (let index = 0; index < ids.length; index += 100) {
      const { error } = await serviceRoleClient.schema("erp_procurement").from("landed_cost")
        .update(patch).in("id", ids.slice(index, index + 100));
      if (error) throw new Error("BULK_MAP_LANDED_COST_STATUS_UPDATE_FAILED");
    }
  }
  return downstreamFailures;
}

export async function applyBulkComponentMapHandler(
  req: Request,
  ctx: ProcurementHandlerContext,
): Promise<Response> {
  try {
    const body = await parseBody(req);
    if (body.invoice_verified !== true) {
      return bulkMapErrorResponse(req, ctx, "BULK_MAP_INVOICE_VERIFICATION_REQUIRED", 400, 'Check "I Verify" before applying.');
    }
    const plan = await buildBulkComponentMapPlan(ctx, body);
    const removeCostTypes = parseStringList(body.remove_cost_types);
    const removeDeductionTypeIds = parseStringList(body.remove_deduction_type_ids);

    const results: ApplyResult[] = plan.forbidden.map((row) => ({ grn_id: row.grn_id, grn_number: row.grn_number, status: "FORBIDDEN" }));

    // DEPENDENT: sequential -- each call locks its own GRN and draws from the shared LC number series.
    for (const grn of plan.allowed) {
      const { data, error } = await serviceRoleClient.schema("erp_procurement").rpc("apply_bulk_landed_components", {
        p_grn_id: grn.grn_id,
        p_itc_owner_company_id: grn.bill_to_company_id,
        p_cost_lines: grn.cost_lines.map((line) => ({
          ...line,
          cha_id: line.party_type === "CHA" ? line.cha_id : null,
          gst_treatment: line.has_gst ? line.gst_treatment : null,
          gst_rate: line.has_gst ? line.gst_rate : null,
        })),
        p_deduction_lines: grn.deduction_lines,
        p_remove_cost_types: removeCostTypes,
        p_remove_deduction_type_ids: removeDeductionTypeIds,
        p_actor: ctx.auth_user_id,
      });
      const saved = data as JsonRecord | null;
      if (error || !saved) {
        results.push({ grn_id: grn.grn_id, grn_number: grn.grn_number, status: "FAILED" });
        continue;
      }
      results.push({
        grn_id: grn.grn_id,
        grn_number: grn.grn_number,
        status: "APPLIED",
        lc_id: toTrimmedString(saved.lc_id) || undefined,
        total_cost: Number(saved.total_cost ?? 0),
        removed_count: Number(saved.removed ?? 0),
      });
    }

    const downstreamFailures = await revalueAppliedGrns(results, ctx.auth_user_id);

    return okResponse(
      {
        results,
        applied_count: results.filter((row) => row.status === "APPLIED").length,
        failed_count: results.filter((row) => row.status === "FAILED").length,
        forbidden_count: plan.forbidden.length,
        blocked: plan.blocked,
        removed_count: results.reduce((sum, row) => sum + (row.removed_count ?? 0), 0),
        revalued_count: results.filter((row) => row.valuation === "UPDATED").length,
        valuation_pending: results.filter((row) => row.valuation === "SKIPPED" || row.valuation === "FAILED"),
        downstream_failures: downstreamFailures,
      },
      ctx.request_id,
      req,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "BULK_MAP_APPLY_FAILED";
    return bulkMapErrorResponse(req, ctx, code, 500, code);
  }
}
