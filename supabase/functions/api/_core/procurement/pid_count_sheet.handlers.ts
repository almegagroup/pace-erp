/*
 * File-Path: supabase/functions/api/_core/procurement/pid_count_sheet.handlers.ts
 * Domain: PROCUREMENT
 * Purpose: IN08 "Download Count Sheet" (feasibility §149) — storage-location list and
 *          per-location item data for the offline Excel count template. Read only:
 *          no PID, count or stock write.
 * Authority: Backend (same access as IN08: PROC_PI_COUNT_ENTRY / VIEW)
 */

import type { ContextResolution } from "../../_pipeline/context.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { canMaintainCompanyResource } from "../../_shared/companyResourceAccess.ts";
import { assertCompanyScope, isCompanyScopeAdminBypass } from "../../_shared/companyScope.ts";
import { fetchAllRows } from "../../_shared/fetchAllRows.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { errorResponse, okResponse } from "../response.ts";
import {
  assertPIDCompanyResourceAccess,
  getBookSnapshotsForMaterial,
  getPackingOrdersByIds,
  listPIScopedCompanyIds,
} from "./physical_inventory.handlers.ts";
import { loadMtsFgMaterialIds } from "./stock_reports.handlers.ts";

type JsonRecord = Record<string, unknown>;
type HandlerContext = {
  context: Extract<ContextResolution, { status: "RESOLVED" }>;
  request_id: string;
  auth_user_id: string;
  roleCode: string;
};

const COUNT_RESOURCE = "PROC_PI_COUNT_ENTRY";
// §149.2 (business owner): only PIDs created from this date change the file name.
const PID_NAME_CUTOFF = "2026-12-30T00:00:00+05:30";
const MATERIAL_CONCURRENCY = 6;

const text = (value: unknown): string => String(value ?? "").trim();

function fail(req: Request, ctx: HandlerContext, code: string): Response {
  const status = code === "PI_SCOPE_VIOLATION" || code === "COMPANY_SCOPE_VIOLATION" ? 403 : code === "PI_COUNT_SHEET_PARAMS_REQUIRED" ? 400 : code === "PI_COUNT_SHEET_LOCATION_INVALID" ? 404 : 500;
  return errorResponse(code, code, ctx.request_id, "NONE", status, {}, req);
}

export async function listPICountSheetLocationsHandler(req: Request, ctx: HandlerContext): Promise<Response> {
  try {
    let companyIds = await listPIScopedCompanyIds(ctx);
    if (!isCompanyScopeAdminBypass(ctx)) {
      const allowed = await Promise.all((companyIds ?? []).map(async (companyId) =>
        (await canMaintainCompanyResource(ctx, companyId, COUNT_RESOURCE, "VIEW")) ? companyId : ""));
      companyIds = allowed.filter(Boolean);
      if (companyIds.length === 0) return okResponse({ locations: [] }, ctx.request_id, req);
    }

    const maps = await fetchAllRows<JsonRecord>((from, to) => {
      let query = serviceRoleClient.schema("erp_inventory").from("storage_location_plant_map")
        .select("storage_location_id, company_id").eq("active", true);
      if (companyIds) query = query.in("company_id", companyIds);
      return query.order("storage_location_id").order("company_id").range(from, to);
    });
    const locationIds = [...new Set(maps.map((row) => text(row.storage_location_id)))];
    const mapCompanyIds = [...new Set(maps.map((row) => text(row.company_id)))];
    const [locations, companies] = await Promise.all([
      fetchInChunks<JsonRecord>(locationIds, (chunk) =>
        serviceRoleClient.schema("erp_inventory").from("storage_location_master")
          .select("id, code, name").eq("active", true).in("id", chunk)),
      fetchInChunks<JsonRecord>(mapCompanyIds, (chunk) =>
        serviceRoleClient.schema("erp_master").from("companies").select("id, company_code, company_name").in("id", chunk)),
    ]);
    const locationById = new Map(locations.map((row) => [text(row.id), row]));
    const companyById = new Map(companies.map((row) => [text(row.id), row]));

    const rows = new Map<string, JsonRecord>();
    for (const map of maps) {
      const location = locationById.get(text(map.storage_location_id));
      const company = companyById.get(text(map.company_id));
      if (!location || !company) continue;
      rows.set(`${company.id}|${location.id}`, {
        company_id: company.id,
        company_code: company.company_code,
        company_name: company.company_name,
        storage_location_id: location.id,
        code: location.code,
        name: location.name,
      });
    }
    const sorted = [...rows.values()].sort((a, b) =>
      text(a.company_code).localeCompare(text(b.company_code)) || text(a.code).localeCompare(text(b.code)));
    return okResponse({ locations: sorted }, ctx.request_id, req);
  } catch (error) {
    return fail(req, ctx, error instanceof Error ? error.message : "PI_COUNT_SHEET_FAILED");
  }
}

async function openUncountedPidNumbers(companyId: string, locationId: string): Promise<string[]> {
  const { data: documents, error } = await serviceRoleClient.schema("erp_procurement").from("physical_inventory_document")
    .select("id, document_number").eq("company_id", companyId).eq("status", "OPEN").gte("created_at", PID_NAME_CUTOFF);
  if (error) throw new Error("PI_COUNT_SHEET_PID_LOOKUP_FAILED");
  const rows = (documents ?? []) as JsonRecord[];
  if (rows.length === 0) return [];
  const items = await fetchInChunks<JsonRecord>(rows.map((row) => text(row.id)), (chunk) =>
    serviceRoleClient.schema("erp_procurement").from("physical_inventory_item")
      .select("document_id, physical_qty").eq("storage_location_id", locationId).in("document_id", chunk));
  return rows
    .filter((document) => {
      const own = items.filter((item) => text(item.document_id) === text(document.id));
      return own.length > 0 && own.every((item) => item.physical_qty === null || item.physical_qty === undefined);
    })
    .map((document) => text(document.document_number))
    .sort();
}

export async function getPICountSheetHandler(req: Request, ctx: HandlerContext): Promise<Response> {
  try {
    const url = new URL(req.url);
    const companyId = text(url.searchParams.get("company_id"));
    const locationId = text(url.searchParams.get("storage_location_id"));
    if (!companyId || !locationId) return fail(req, ctx, "PI_COUNT_SHEET_PARAMS_REQUIRED");
    await assertCompanyScope(ctx, companyId);
    await assertPIDCompanyResourceAccess(ctx, companyId, COUNT_RESOURCE, "VIEW");

    const [mapResult, locationResult, companyResult] = await Promise.all([
      serviceRoleClient.schema("erp_inventory").from("storage_location_plant_map").select("storage_location_id")
        .eq("company_id", companyId).eq("storage_location_id", locationId).eq("active", true).limit(1),
      serviceRoleClient.schema("erp_inventory").from("storage_location_master").select("code").eq("id", locationId).maybeSingle(),
      serviceRoleClient.schema("erp_master").from("companies").select("company_code").eq("id", companyId).maybeSingle(),
    ]);
    if (mapResult.error || locationResult.error || companyResult.error) throw new Error("PI_COUNT_SHEET_FAILED");
    if (!(mapResult.data ?? []).length) return fail(req, ctx, "PI_COUNT_SHEET_LOCATION_INVALID");

    const ledgerRows = await fetchAllRows<JsonRecord>((from, to) =>
      serviceRoleClient.schema("erp_inventory").from("stock_ledger")
        .select("material_id, batch_number, stock_type_code, direction, quantity")
        .eq("company_id", companyId).eq("storage_location_id", locationId)
        .order("ledger_seq", { ascending: true }).range(from, to));
    const materialIds = [...new Set(ledgerRows.map((row) => text(row.material_id)).filter(Boolean))];

    const [materials, conversions, mtsFgIds, mtsSfgOrders, pidNumbers] = await Promise.all([
      fetchInChunks<JsonRecord>(materialIds, (chunk) =>
        serviceRoleClient.schema("erp_master").from("material_master")
          .select("id, pace_code, material_type, material_name, document_name, external_code, base_uom_code, pack_code").in("id", chunk)),
      fetchInChunks<JsonRecord>(materialIds, (chunk) =>
        serviceRoleClient.schema("erp_master").from("material_uom_conversion")
          .select("material_id, from_uom_code, to_uom_code, conversion_factor, variable_conversion").eq("active", true).in("material_id", chunk)),
      loadMtsFgMaterialIds(companyId, materialIds),
      fetchInChunks<JsonRecord>(materialIds, (chunk) =>
        serviceRoleClient.schema("erp_production").from("process_order")
          .select("material_id").eq("company_id", companyId).eq("po_type", "MTS").in("material_id", chunk)),
      openUncountedPidNumbers(companyId, locationId),
    ]);
    const mtsSfgIds = new Set(mtsSfgOrders.map((row) => text(row.material_id)));

    const snapshots: Array<{ material: JsonRecord; rows: Awaited<ReturnType<typeof getBookSnapshotsForMaterial>> }> = [];
    // INDEPENDENT — each material is read on its own; small batches keep the connection pool free.
    for (let start = 0; start < materials.length; start += MATERIAL_CONCURRENCY) {
      snapshots.push(...await Promise.all(materials.slice(start, start + MATERIAL_CONCURRENCY).map(async (material) => ({
        material,
        rows: await getBookSnapshotsForMaterial(companyId, locationId, text(material.id), material),
      }))));
    }
    const inStock = snapshots.filter((entry) => entry.rows.length > 0);
    const packingOrders = await getPackingOrdersByIds(
      [...new Set(inStock.flatMap((entry) => entry.rows.map((row) => text(row.packing_order_id))).filter(Boolean))],
    );

    const { data: packCodes, error: packCodeError } = await serviceRoleClient.schema("erp_production").from("pack_code_master")
      .select("pack_code, outer_uom_code");
    if (packCodeError) throw new Error("PI_COUNT_SHEET_FAILED");

    const items = inStock.map(({ material, rows }) => {
      const materialId = text(material.id);
      const type = text(material.material_type).toUpperCase();
      const isMts = (type === "FG" && mtsFgIds.has(materialId)) || (type === "SFG" && mtsSfgIds.has(materialId));
      const name = text(material.document_name) || text(material.material_name);
      const externalCode = text(material.external_code);
      const byCode = (type === "FG" || type === "SFG") && !isMts;

      let batches = rows.map((row) => text(row.batch_number)).filter(Boolean);
      if (type === "SFG") {
        // SFG keeps its batch even for MTS (§149.3), unlike the blended PID grain.
        const net = new Map<string, number>();
        for (const row of ledgerRows) {
          if (text(row.material_id) !== materialId) continue;
          const batch = text(row.batch_number);
          if (!batch) continue;
          const key = `${text(row.stock_type_code)}|${batch}`;
          net.set(key, (net.get(key) ?? 0) + Number(row.quantity ?? 0) * (text(row.direction).toUpperCase() === "OUT" ? -1 : 1));
        }
        batches = [...net.entries()].filter(([, qty]) => qty > 0.0001).map(([key]) => key.split("|")[1]);
      }

      const lots = new Map<string, { batch: string; ppo: string; fill: number | null }>();
      for (const row of rows) {
        const packingOrder = packingOrders.get(text(row.packing_order_id));
        const ppo = text(packingOrder?.po_number);
        const batch = text(row.batch_number);
        if (ppo && batch) lots.set(`${batch}|${ppo}`, { batch, ppo, fill: Number(packingOrder?.fill_qty_per_pack) || null });
      }

      const baseUom = text(material.base_uom_code);
      const uoms = new Set<string>([baseUom]);
      // Base units in one of each UoM, from the material's own fixed conversions (§149.5).
      const factors: Record<string, number> = { [baseUom]: 1 };
      for (const row of conversions) {
        if (text(row.material_id) !== materialId) continue;
        const from = text(row.from_uom_code);
        const to = text(row.to_uom_code);
        uoms.add(from);
        uoms.add(to);
        const factor = Number(row.conversion_factor);
        if (row.variable_conversion || !(factor > 0)) continue;
        if (to === baseUom && from !== baseUom) factors[from] = factor;
        else if (from === baseUom && to !== baseUom) factors[to] = 1 / factor;
      }
      // The pack's outer unit, whose base qty comes from the chosen Packing PO's own fill.
      const outerUoms = lots.size === 0 ? [] : (packCodes ?? [])
        .filter((row: JsonRecord) => text(row.pack_code) === text(material.pack_code))
        .map((row: JsonRecord) => text(row.outer_uom_code))
        .filter((uom: string) => uom && uom !== baseUom);
      // A variable-fill pack has no conversion row to list its outer unit from.
      if (outerUoms.length === 1) uoms.add(outerUoms[0]);

      return {
        key: (byCode ? externalCode || text(material.material_name) : name) || text(material.pace_code),
        pace_code: text(material.pace_code),
        description: byCode ? name : externalCode,
        item_type: type,
        uoms: [...uoms].filter(Boolean).sort(),
        base_uom: baseUom,
        factors,
        outer_uoms: outerUoms,
        batches: [...new Set(batches)].sort(),
        lots: [...lots.values()].sort((a, b) => a.batch.localeCompare(b.batch) || a.ppo.localeCompare(b.ppo)),
      };
    });

    return okResponse({
      company_code: text(companyResult.data?.company_code),
      location_code: text(locationResult.data?.code),
      pid_numbers: pidNumbers,
      items,
    }, ctx.request_id, req);
  } catch (error) {
    console.error("[PI_COUNT_SHEET]", error instanceof Error ? error.message : error);
    return fail(req, ctx, error instanceof Error ? error.message : "PI_COUNT_SHEET_FAILED");
  }
}
