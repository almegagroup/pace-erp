/*
 * File-Path: supabase/functions/api/_core/procurement/material_requirement_by_group.handlers.ts
 * Domain: PROCUREMENT / MTS PLANNING
 * Purpose: PO25 Material Requirement by Group (read-only report).
 *   GET  .../material-requirement-by-group/options  -> page 1 data (groups, prodshades, plan MT, strokes)
 *   POST .../material-requirement-by-group/report   -> page 2 data (RM / INT / PM per child group)
 *
 * Sources: PO21 plan (customer_plan_line via loadPlanLines + effectivePlanAt + skuDailyDemand),
 * stroke / Pack BOM masters (loadFormulationMasters), prodshade mother/child groups.
 * Math lives in material_requirement_by_group.logic.ts (pure, tested).
 *
 * ACL (no role checks in code): resource PROC_MTS_MATERIAL_REQ_BY_GROUP, action VIEW, granted to
 * everyone through the everyone-reports capability; the TARGET company is re-checked in each handler.
 * Never writes anything.
 */

import { assertCompanyScope } from "../../_shared/companyScope.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { canMaintainCompanyResource } from "../../_shared/companyResourceAccess.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { okResponse } from "../response.ts";
import { loadGroupLayout } from "./mts_customer_plan.handlers.ts";
import {
  fail,
  handleError,
  loadConversions,
  loadFormulationMasters,
  loadMaterialRows,
  loadPlanLines,
  materialInfoMap,
  resolveCompany,
  type FormulationMasters,
  type ReqHandlerContext,
} from "./mts_requirement.handlers.ts";
import {
  buildToBaseFactors,
  effectivePlanAt,
  isIsoDate,
  monthStart,
  nextMonth,
  roundQty,
  skuDailyDemand,
  toMaterialBase,
  type MaterialInfo,
  type Warning,
} from "./mts_requirement.logic.ts";
import {
  planQtyInRange,
  rollUpRequirement,
  weightedAverageDosage,
  type DosageLine,
  type GroupRow,
  type StrokeShare,
} from "./material_requirement_by_group.logic.ts";

type JsonRecord = Record<string, unknown>;

const RESOURCE = "PROC_MTS_MATERIAL_REQ_BY_GROUP";
const MAX_RANGE_DAYS = 400;
const text = (value: unknown) => String(value ?? "").trim();
const unique = (values: Array<string | null | undefined>) => [...new Set(values.filter((v): v is string => Boolean(v)))];

// Named require*Access so the company-scope guards recognise the target-company check.
async function requireMaterialReqViewAccess(req: Request, ctx: ReqHandlerContext, companyId: string): Promise<Response | null> {
  const allowed = await canMaintainCompanyResource(ctx, companyId, RESOURCE, "VIEW");
  return allowed ? null : fail(req, ctx, "MTS_MATREQ_FORBIDDEN", 403, "You do not have access to this report for this company.");
}

function parseRange(fromRaw: unknown, toRaw: unknown): { from: string; to: string } | null {
  const from = text(fromRaw);
  const to = text(toRaw);
  if (!isIsoDate(from) || !isIsoDate(to) || from > to) return null;
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  return days > MAX_RANGE_DAYS ? null : { from, to };
}

function monthsOfRange(from: string, to: string): string[] {
  const months: string[] = [];
  for (let m = monthStart(from); m <= to; m = nextMonth(m)) months.push(m);
  return months;
}

type Loaded = {
  masters: FormulationMasters;
  materialInfo: Map<string, MaterialInfo>;
  materialRows: Map<string, JsonRecord>;
  /** sku -> KG planned inside the range */
  skuKg: Map<string, number>;
  warnings: Warning[];
};

/** Loads PO21 plan + masters once and converts each SKU's in-range plan to KG. */
async function loadSelectionData(companyId: string, from: string, to: string, extraMaterialIds: string[] = []): Promise<Loaded> {
  const months = monthsOfRange(from, to);
  const [masters, planLines] = await Promise.all([loadFormulationMasters(companyId, []), loadPlanLines(companyId, months)]);
  const skuIds = [...masters.skus.keys()];
  const bomMaterialIds = [...masters.packBoms.values()].flatMap((b) => b.inputs.map((i) => i.material_id));
  const strokeMaterialIds = [...masters.strokes.values()].flatMap((s) => s.lines.map((l) => l.material_id));
  const allIds = unique([...skuIds, ...masters.prodshadeIds, ...bomMaterialIds, ...strokeMaterialIds, ...extraMaterialIds]);
  const [materialRows, conversions] = await Promise.all([loadMaterialRows(allIds), loadConversions(allIds)]);
  const materialInfo = materialInfoMap(materialRows, conversions);
  const warnings: Warning[] = [];
  const dailyBySku = new Map<string, Map<string, number>>();
  for (const entry of effectivePlanAt(planLines, null)) {
    const daily = dailyBySku.get(entry.sku_material_id) ?? new Map<string, number>();
    for (const [day, qty] of skuDailyDemand(entry, warnings)) daily.set(day, (daily.get(day) ?? 0) + qty);
    dailyBySku.set(entry.sku_material_id, daily);
  }
  const skuKg = new Map<string, number>();
  for (const [skuId, daily] of dailyBySku) {
    if (!masters.skus.has(skuId)) continue;
    const info = materialInfo.get(skuId);
    const baseUnit = text(info?.base_uom_code).toUpperCase();
    const kgPerUnit = !info ? null : baseUnit === "KG" ? 1 : buildToBaseFactors("KG", conversions.get(skuId) ?? [])[baseUnit] ?? null;
    if (kgPerUnit === null) continue;
    skuKg.set(skuId, planQtyInRange(daily, from, to) * kgPerUnit);
  }
  return { masters, materialInfo, materialRows, skuKg, warnings };
}

const materialLabel = (rows: Map<string, JsonRecord>, id: string) => {
  const row = rows.get(id);
  const code = text(row?.pace_code);
  const name = text(row?.material_name);
  return code && name ? `${code} — ${name}` : name || code || "—";
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/procurement/material-requirement-by-group/options?company_id&from&to
// ─────────────────────────────────────────────────────────────────────────────
export async function getMaterialReqOptionsHandler(req: Request, ctx: ReqHandlerContext): Promise<Response> {
  try {
    const url = new URL(req.url);
    const companyId = await resolveCompany(ctx, url.searchParams.get("company_id"));
    if (!companyId) return fail(req, ctx, "MTS_MATREQ_COMPANY_REQUIRED", 400, "company_id is required.");
    await assertCompanyScope(ctx, companyId);
    const denied = await requireMaterialReqViewAccess(req, ctx, companyId);
    if (denied) return denied;
    const range = parseRange(url.searchParams.get("from"), url.searchParams.get("to"));
    if (!range) return fail(req, ctx, "MTS_MATREQ_INVALID_RANGE", 400, "from / to must be valid dates (from <= to, within 400 days).");

    const [loaded, layout] = await Promise.all([loadSelectionData(companyId, range.from, range.to), loadGroupLayout(companyId)]);
    const { masters, materialRows, skuKg } = loaded;

    const kgByProdshade = new Map<string, number>();
    for (const sku of masters.skus.values()) {
      kgByProdshade.set(sku.prodshade_material_id, (kgByProdshade.get(sku.prodshade_material_id) ?? 0) + (skuKg.get(sku.sku_material_id) ?? 0));
    }
    const strokesByProdshade = new Map<string, { id: string; number: string }[]>();
    for (const stroke of masters.strokes.values()) {
      strokesByProdshade.set(stroke.prodshade_material_id, [...(strokesByProdshade.get(stroke.prodshade_material_id) ?? []),
        { id: stroke.stroke_master_id, number: stroke.stroke_number }]);
    }
    const prodshades = [...layout.byProdshade.entries()]
      .filter(([prodshadeId]) => masters.prodshadeIds.includes(prodshadeId))
      .map(([prodshadeId, group]) => {
        const strokes = (strokesByProdshade.get(prodshadeId) ?? []).sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));
        const currentId = masters.currentStrokeByProdshade.get(prodshadeId) ?? null;
        return {
          prodshade_id: prodshadeId,
          prodshade_label: materialLabel(materialRows, prodshadeId),
          child_group_id: group.child_group_id,
          mother_group_id: group.mother_group_id,
          plan_mt: roundQty((kgByProdshade.get(prodshadeId) ?? 0) / 1000),
          current_stroke: strokes.find((s) => s.id === currentId) ?? null,
          strokes,
        };
      })
      .sort((a, b) => a.prodshade_label.localeCompare(b.prodshade_label));

    return okResponse({
      company_id: companyId,
      mother_groups: layout.mothers.map((m) => ({ id: text(m.id), name: text(m.group_name) })),
      child_groups: layout.children.map((c) => ({ id: text(c.id), name: text(c.group_name), mother_group_id: text(c.mother_group_id) })),
      prodshades,
    }, ctx.request_id, req);
  } catch (error) {
    return handleError(req, ctx, error, "MTS_MATREQ_OPTIONS_FAILED", "Could not load the report options.");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/procurement/material-requirement-by-group/report
// body: { company_id, from, to, rows: [{ prodshade_id, strokes: [{ stroke_id, mt }] }] }
// ─────────────────────────────────────────────────────────────────────────────
export async function postMaterialReqReportHandler(req: Request, ctx: ReqHandlerContext): Promise<Response> {
  try {
    const body = (await req.json().catch(() => ({}))) as JsonRecord;
    const companyId = await resolveCompany(ctx, body.company_id);
    if (!companyId) return fail(req, ctx, "MTS_MATREQ_COMPANY_REQUIRED", 400, "company_id is required.");
    await assertCompanyScope(ctx, companyId);
    const denied = await requireMaterialReqViewAccess(req, ctx, companyId);
    if (denied) return denied;
    const range = parseRange(body.from, body.to);
    if (!range) return fail(req, ctx, "MTS_MATREQ_INVALID_RANGE", 400, "from / to must be valid dates (from <= to, within 400 days).");
    const requested = (Array.isArray(body.rows) ? body.rows : []) as JsonRecord[];
    if (requested.length === 0) return fail(req, ctx, "MTS_MATREQ_NO_ROWS", 400, "Select at least one prodshade.");
    if (requested.length > 2000) return fail(req, ctx, "MTS_MATREQ_TOO_MANY_ROWS", 400, "Too many rows.");

    const [loaded, layout] = await Promise.all([loadSelectionData(companyId, range.from, range.to), loadGroupLayout(companyId)]);
    const { masters, materialInfo, materialRows, skuKg } = loaded;
    const flags: { prodshade_id: string; prodshade_label: string; reason: "NO_STROKE" | "NO_PLAN" | "PM_NOT_FIXED" }[] = [];

    const skusByProdshade = new Map<string, string[]>();
    for (const sku of masters.skus.values()) {
      skusByProdshade.set(sku.prodshade_material_id, [...(skusByProdshade.get(sku.prodshade_material_id) ?? []), sku.sku_material_id]);
    }

    const rows: GroupRow[] = [];
    const childGroupsUsed = new Set<string>();
    for (const item of requested) {
      const prodshadeId = text(item.prodshade_id);
      const group = layout.byProdshade.get(prodshadeId);
      if (!group?.child_group_id || !masters.prodshadeIds.includes(prodshadeId)) {
        return fail(req, ctx, "MTS_MATREQ_SCOPE", 403, "A selected prodshade is outside this company.");
      }
      const label = materialLabel(materialRows, prodshadeId);
      const shares: StrokeShare[] = [];
      for (const s of (Array.isArray(item.strokes) ? item.strokes : []) as JsonRecord[]) {
        const stroke = masters.strokes.get(text(s.stroke_id));
        if (!stroke || stroke.prodshade_material_id !== prodshadeId) {
          return fail(req, ctx, "MTS_MATREQ_BAD_STROKE", 400, "A selected stroke does not belong to its prodshade.");
        }
        const mt = Number(s.mt);
        if (!Number.isFinite(mt) || mt < 0) return fail(req, ctx, "MTS_MATREQ_BAD_MT", 400, "MT must be a number >= 0.");
        shares.push({ strokeId: stroke.stroke_master_id, mt });
      }
      const linesByStroke = new Map<string, DosageLine[]>();
      for (const share of shares) {
        const stroke = masters.strokes.get(share.strokeId)!;
        linesByStroke.set(share.strokeId, stroke.lines
          .filter((l) => l.material_id && l.dosage_pct !== null)
          .map((l) => ({ materialId: l.material_id, dosagePct: Number(l.dosage_pct) })));
      }
      const mt = shares.reduce((sum, s) => sum + s.mt, 0);
      if (shares.length === 0) flags.push({ prodshade_id: prodshadeId, prodshade_label: label, reason: "NO_STROKE" });

      // PM: every SKU of the prodshade -> outer units through the company Pack BOM -> PM lines.
      const pm = new Map<string, number>();
      let planKg = 0;
      let pmFlagged = false;
      for (const skuId of skusByProdshade.get(prodshadeId) ?? []) {
        const kg = skuKg.get(skuId) ?? 0;
        if (kg <= 0) continue;
        planKg += kg;
        const bom = masters.packBoms.get(skuId);
        if (!bom || !bom.sfg_qty || !(bom.sfg_qty > 0)) { pmFlagged = true; continue; }
        const outputQty = bom.output_qty && bom.output_qty > 0 ? bom.output_qty : 1;
        const kgPerOuter = bom.sfg_qty / outputQty;
        for (const line of bom.inputs) {
          const perOuter = toMaterialBase(materialInfo.get(line.material_id), Number(line.qty) / outputQty, line.uom_code);
          if (perOuter === null) { pmFlagged = true; continue; }
          pm.set(line.material_id, (pm.get(line.material_id) ?? 0) + (kg / kgPerOuter) * perOuter);
        }
      }
      if (planKg <= 0) flags.push({ prodshade_id: prodshadeId, prodshade_label: label, reason: "NO_PLAN" });
      if (pmFlagged) flags.push({ prodshade_id: prodshadeId, prodshade_label: label, reason: "PM_NOT_FIXED" });

      childGroupsUsed.add(group.child_group_id);
      rows.push({
        childGroupId: group.child_group_id,
        prodshadeId,
        mt,
        avgDosage: weightedAverageDosage(shares, linesByStroke),
        pm,
      });
    }

    const table = rollUpRequirement({ rows });
    const needMaterialIds = [...table.keys()].filter((id) => !materialRows.has(id));
    if (needMaterialIds.length > 0) {
      const extra = await fetchInChunks<JsonRecord>(needMaterialIds, (chunk) => serviceRoleClient
        .schema("erp_master").from("material_master")
        .select("id, pace_code, material_name, base_uom_code, material_type").in("id", chunk));
      for (const row of extra) materialRows.set(text(row.id), row);
    }
    const mtByGroup = new Map<string, number>();
    for (const row of rows) mtByGroup.set(row.childGroupId, (mtByGroup.get(row.childGroupId) ?? 0) + row.mt);
    const pmIds = new Set(rows.flatMap((r) => [...r.pm.keys()]));

    const childById = new Map(layout.children.map((c) => [text(c.id), c]));
    const motherById = new Map(layout.mothers.map((m) => [text(m.id), text(m.group_name)]));
    const childGroups = [...childGroupsUsed].map((id) => {
      const child = childById.get(id);
      return {
        id,
        name: text(child?.group_name),
        mother_group_id: text(child?.mother_group_id),
        mother_group_name: motherById.get(text(child?.mother_group_id)) ?? "",
        plan_mt: roundQty(mtByGroup.get(id) ?? 0),
      };
    }).sort((a, b) => a.mother_group_name.localeCompare(b.mother_group_name) || a.name.localeCompare(b.name));

    const materials = [...table.entries()].map(([materialId, byGroup]) => {
      const row = materialRows.get(materialId);
      const isPm = pmIds.has(materialId) && text(row?.material_type) === "PM";
      const by_child_group: Record<string, number> = {};
      const avg_dosage_by_child_group: Record<string, number> = {};
      let total = 0;
      for (const [groupId, qty] of byGroup) {
        by_child_group[groupId] = qty;
        total += qty;
        const groupMt = mtByGroup.get(groupId) ?? 0;
        if (!isPm && groupMt > 0) avg_dosage_by_child_group[groupId] = roundQty((qty / groupMt) * 100);
      }
      return {
        material_id: materialId,
        material_label: materialLabel(materialRows, materialId),
        type: text(row?.material_type) || "RM",
        unit: isPm ? text(row?.base_uom_code) : "MT",
        by_child_group,
        total: roundQty(total),
        avg_dosage_by_child_group,
      };
    }).sort((a, b) => a.type.localeCompare(b.type) || a.material_label.localeCompare(b.material_label));

    return okResponse({ company_id: companyId, from: range.from, to: range.to, child_groups: childGroups, materials, flags }, ctx.request_id, req);
  } catch (error) {
    return handleError(req, ctx, error, "MTS_MATREQ_REPORT_FAILED", "Could not build the report.");
  }
}
