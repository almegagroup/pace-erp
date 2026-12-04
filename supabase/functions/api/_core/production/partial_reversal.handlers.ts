/*
 * File-Path: supabase/functions/api/_core/production/partial_reversal.handlers.ts
 * Gate: 27.19
 * Domain: PRODUCTION
 * Purpose: PR19 Partial Batch Reversal + PR20 Partial Reversal Report (§83.7,
 * LOCKED 2026-07-12, MTO/HPS scope only). Posts its own movement types
 * (P271 OUT / P272 IN, PARTIAL_REV bucket in Stock History — see migration 20261204120000). Operates only on
 * already-VERIFIED batches sitting in UNRESTRICTED stock; has nothing to do
 * with Customer Return/QA-Blocked-release (a separate, still-undesigned,
 * Dispatch-blocked feature).
 * Authority: Backend
 */

import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { todayIsoInKolkata } from "../../_shared/dateUtils.ts";
import { okResponse, errorResponse } from "../response.ts";
import type { ProdHandlerContext } from "./production.shared.ts";
import {
  assertProdReadRole,
  parseBody,
  toTrimmedString,
  toUpperTrimmedString,
  parsePositiveNumber,
  getIdFromPath,
} from "./production.shared.ts";
import { generateGlobalDocNumber } from "./production.utils.ts";
import { resolveUserDisplayNames } from "../../_shared/resolveUserDisplayNames.ts";
import { generateMaterialDocNumber, generateRecoDocNumber } from "../../_shared/materialDocument.ts";
import type { MaterialDocumentRef } from "../../_shared/materialDocument.ts";
import { fetchAllRows } from "../../_shared/fetchAllRows.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { findFirstPhysicalInventoryBlock } from "../../_shared/physicalInventoryBlock.ts";
import { fetchPackingOrderFoCapacities } from "./packing_order_fo_capacity.reader.ts";

type JsonRecord = Record<string, unknown>;

const VALID_PO_TYPES = new Set(["MTO", "HPS"]);

function todayIso(): string {
  return todayIsoInKolkata();
}

function prErr(req: Request, ctx: ProdHandlerContext, code: string, status: number, msg: string): Response {
  return errorResponse(code, msg, ctx.request_id, "NONE", status, {}, req);
}

async function getMaterialMapByIds(ids: string[], selectColumns: string): Promise<Map<string, JsonRecord>> {
  const matIds = [...new Set(ids.filter(Boolean))];
  const map = new Map<string, JsonRecord>();
  if (matIds.length === 0) return map;
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("material_master")
    .select(selectColumns)
    .in("id", matIds);
  if (error) {
    console.error("[partial_reversal.getMaterialMapByIds] query failed:", JSON.stringify(error));
    throw new Error("PR19_MATERIAL_LOOKUP_FAILED");
  }
  for (const row of (data ?? []) as JsonRecord[]) map.set(String(row.id), row);
  return map;
}

async function getStorageLocationMapByIds(ids: string[]): Promise<Map<string, JsonRecord>> {
  const slocIds = [...new Set(ids.filter(Boolean))];
  const map = new Map<string, JsonRecord>();
  if (slocIds.length === 0) return map;
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .from("storage_location_master")
    .select("id, code, name")
    .in("id", slocIds);
  if (error) {
    console.error("[partial_reversal.getStorageLocationMapByIds] query failed:", JSON.stringify(error));
    throw new Error("PR19_SLOC_LOOKUP_FAILED");
  }
  for (const row of (data ?? []) as JsonRecord[]) map.set(String(row.id), row);
  return map;
}

async function getCompanyMapByIds(ids: string[]): Promise<Map<string, JsonRecord>> {
  const companyIds = [...new Set(ids.filter(Boolean))];
  const map = new Map<string, JsonRecord>();
  if (companyIds.length === 0) return map;
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("companies")
    .select("id, company_code, company_name")
    .in("id", companyIds);
  if (error) throw new Error("PR19_COMPANY_LOOKUP_FAILED");
  for (const row of (data ?? []) as JsonRecord[]) map.set(String(row.id), row);
  return map;
}

async function getMachineMapByIds(ids: string[]): Promise<Map<string, JsonRecord>> {
  const machineIds = [...new Set(ids.filter(Boolean))];
  const map = new Map<string, JsonRecord>();
  if (machineIds.length === 0) return map;
  const { data, error } = await serviceRoleClient
    .schema("erp_master")
    .from("machine_master")
    .select("id, machine_code, machine_name")
    .in("id", machineIds);
  if (error) throw new Error("PR19_MACHINE_LOOKUP_FAILED");
  for (const row of (data ?? []) as JsonRecord[]) map.set(String(row.id), row);
  return map;
}

function isAdminBypass(ctx: ProdHandlerContext): boolean {
  return ctx.context.isAdmin === true || ctx.roleCode === "SA" || ctx.roleCode === "GA";
}

async function assertPartialReversalCompanyScope(ctx: ProdHandlerContext, companyId: string): Promise<void> {
  if (isAdminBypass(ctx)) return;
  const normalizedCompanyId = toTrimmedString(companyId);
  if (!normalizedCompanyId) throw new Error("PR19_SCOPE_VIOLATION");
  const { data, error } = await serviceRoleClient
    .schema("erp_map")
    .from("user_companies")
    .select("company_id")
    .eq("auth_user_id", ctx.auth_user_id)
    .eq("company_id", normalizedCompanyId)
    .maybeSingle();
  if (error || !data) throw new Error("PR19_SCOPE_VIOLATION");
}

type MovementSpec = Record<string, unknown>;

/*
 * §8D / feasibility §107.8 — builds an entry for erp_inventory.post_document instead
 * of posting straight away (this used to be a direct post_stock_movement() RPC call
 * per line, each its own transaction). Same param shape as before, so every call
 * site only needed its `await postStockMovement({...})` swapped for
 * `movements.push(toMovement({...}, lineRef))`.
 *
 * `lineRef` is how each posting's resulting stock_ledger_id finds its way back to
 * the right partial_batch_reversal_line row inside complete_partial_batch_reversal —
 * a process_order_line id / packing_order_line id for RM/PM lines, or a fixed label
 * (SFG_OUT / SFG_IN / SFG_OUT2 / SKU_OUT) for the header-level SFG/FG legs.
 */
function toMovement(params: {
  documentNumber: string; documentDate: string; postingDate: string;
  movementTypeCode: string; companyId: unknown; storageLocationId: unknown;
  materialId: unknown; quantity: number; baseUomCode: string; unitValue: number;
  stockTypeCode: string; direction: "IN" | "OUT"; reversalOfId?: string | null;
  batchNumber?: string | null;
  // §106: Material Document identity (MBLNR+MJAHR) for this reversal event; the
  // PARTIAL_REV business number (documentNumber) is carried as the reference.
  matDoc?: MaterialDocumentRef;
}, lineRef: string): MovementSpec {
  return {
    line_ref: lineRef,
    document_number: params.documentNumber,
    document_date: params.documentDate,
    posting_date: params.postingDate,
    movement_type_code: params.movementTypeCode,
    company_id: params.companyId,
    storage_location_id: params.storageLocationId,
    material_id: params.materialId,
    quantity: params.quantity,
    base_uom_code: params.baseUomCode,
    unit_value: params.unitValue,
    stock_type_code: params.stockTypeCode,
    direction: params.direction,
    reversal_of_id: params.reversalOfId ?? null,
    batch_number: params.batchNumber ?? null,
    material_doc_number: params.matDoc?.docNumber ?? null,
    material_doc_year: params.matDoc?.docYear ?? null,
    reference_document_number: params.matDoc ? params.documentNumber : null,
  };
}

/*
 * One round trip, one transaction (CLAUDE.md §8D, feasibility §107.8). Every
 * movement plus the registered completion function (complete_partial_batch_reversal)
 * run together inside erp_inventory.post_document — any failure rolls back all of
 * it, so a half-posted reversal (stock moved but the Reco/Costing credit rows never
 * written — the exact incident found live 2026-09-01, batch EV02625) is no longer
 * possible.
 */
async function postDocument(args: {
  referenceDocumentId: string;
  movements: MovementSpec[];
  postedBy: string;
  context: Record<string, unknown>;
}): Promise<void> {
  const { error } = await serviceRoleClient
    .schema("erp_inventory")
    .rpc("post_document", {
      p_reference_document_type: "PARTIAL_REV",
      p_reference_document_id: args.referenceDocumentId,
      p_movements: args.movements,
      p_posted_by: args.postedBy,
      p_context: args.context,
    });
  if (error) {
    console.error("[partial_reversal.postDocument] rpc failed:", JSON.stringify(error));
    const dbReason = toTrimmedString((error as { message?: string } | null)?.message);
    throw new Error(dbReason ? `PR19_POST_FAILED: ${dbReason}` : "PR19_POST_FAILED");
  }
}

// post_stock_movement()'s p_reversal_of_id references stock_document.id, not
// stock_ledger.id — see the same fix applied in process_order.handlers.ts /
// packing_order.handlers.ts.
//
// §104.8: also returns each original leg's own posted valuation_rate. Every P262 IN reversal
// leg must restore its material at the original issue rate — post_stock_movement() recomputes
// the weighted average from p_unit_value on IN, so restoring at 0 would dilute the material's
// rate toward zero. The P102/P261 OUT legs are snapshot-harmless (OUT consumes at the current
// rate) but carry the original rate too for ledger value symmetry.
type StockLedgerRef = { docId: string; rate: number };
async function resolveStockLedgerRefsByLedgerIds(ledgerIds: string[]): Promise<Map<string, StockLedgerRef>> {
  const ids = [...new Set(ledgerIds.filter(Boolean))];
  const map = new Map<string, StockLedgerRef>();
  if (ids.length === 0) return map;
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory")
    .from("stock_ledger")
    .select("id, stock_document_id, valuation_rate")
    .in("id", ids);
  if (error) {
    console.error("[partial_reversal.resolveStockLedgerRefsByLedgerIds] query failed:", JSON.stringify(error));
    throw new Error("PR19_LEDGER_LOOKUP_FAILED");
  }
  for (const row of (data ?? []) as JsonRecord[]) {
    const ledgerId = String(row.id ?? "");
    const docId = toTrimmedString(row.stock_document_id);
    if (ledgerId && docId) map.set(ledgerId, { docId, rate: Number(row.valuation_rate ?? 0) });
  }
  return map;
}

// §104.9: opening-origin batches (PR22/PR23 synthetic orders) have NO original posting to reverse
// against — their lines carry stock_ledger_id = NULL by design (the RM was consumed outside this
// system). For those legs the reversal pointer is NULL (post_stock_movement accepts it) and the
// value must come from the material's CURRENT rate instead of an original leg's rate — posting
// such an IN at 0 would dilute the material's weighted average toward zero (§104.8).
async function fetchCurrentUnrestrictedRate(
  companyId: string,
  materialId: string,
  storageLocationId: string,
): Promise<number> {
  if (!materialId || !storageLocationId) return 0;
  const { data, error } = await serviceRoleClient
    .schema("erp_inventory").from("stock_snapshot")
    .select("valuation_rate")
    .eq("company_id", companyId)
    .eq("material_id", materialId)
    .eq("storage_location_id", storageLocationId)
    .eq("stock_type_code", "UNRESTRICTED")
    .is("batch_id", null)
    .maybeSingle();
  if (error) {
    console.error("[partial_reversal.fetchCurrentUnrestrictedRate] query failed:", JSON.stringify(error));
    throw new Error("PR19_RATE_LOOKUP_FAILED");
  }
  return Number((data as JsonRecord | null)?.valuation_rate ?? 0);
}

// Resolves the reversal pointer + unit value for one leg. Produced batches reverse against their
// original posting at that posting's own rate; opening-origin legs (no stored ledger id) get a NULL
// pointer and the material's current rate. A stored-but-unresolvable ledger id is a real error.
async function resolveLegRef(
  storedLedgerId: string,
  refMap: Map<string, StockLedgerRef>,
  companyId: string,
  materialId: string,
  storageLocationId: string,
): Promise<{ docId: string | null; rate: number }> {
  if (storedLedgerId) {
    const ref = refMap.get(storedLedgerId) ?? null;
    if (!ref) throw new Error("PR19_REVERSAL_SOURCE_NOT_FOUND");
    return { docId: ref.docId, rate: ref.rate };
  }
  return { docId: null, rate: await fetchCurrentUnrestrictedRate(companyId, materialId, storageLocationId) };
}

// Physical UNRESTRICTED ledger sum for one (material, storage_location) pair,
// optionally filtered to one batch_number. Deliberately NOT reservation-netted
// (matches the already-locked "Current Stock shows actual physical, not
// reservation-adjusted" philosophy) and NOT filtered by document_number here —
// callers that need a per-Packing-PO figure subtract prior reversals separately.
async function sumUnrestrictedLedgerQty(
  companyId: string,
  materialId: string,
  storageLocationId: string,
  batchNumber?: string | null,
): Promise<number> {
  // Paged via fetchAllRows -- batchNumber is optional here, so this can be a
  // material-wide (non-batch) sum too, and either shape can exceed
  // PostgREST's 1000-row default cap for a busy material+location.
  let rows: JsonRecord[];
  try {
    rows = await fetchAllRows<JsonRecord>((from, to) => {
      let query = serviceRoleClient
        .schema("erp_inventory")
        .from("stock_ledger")
        .select("direction, quantity")
        .eq("company_id", companyId)
        .eq("material_id", materialId)
        .eq("storage_location_id", storageLocationId)
        .eq("stock_type_code", "UNRESTRICTED")
        .order("ledger_seq", { ascending: true })
        .range(from, to);
      if (batchNumber) query = query.eq("batch_number", batchNumber);
      return query;
    });
  } catch {
    throw new Error("PR19_STOCK_LOOKUP_FAILED");
  }
  return rows.reduce((sum, row) => {
    const qty = Number(row.quantity ?? 0);
    return sum + (String(row.direction) === "IN" ? qty : -qty);
  }, 0);
}

// Sum of reverse_qty already posted against a given selected row via prior
// PR19 transactions — subtracted from the raw ledger balance so Page 2 never
// offers to reverse the same qty twice.
async function sumPriorReversedQty(
  selectedRowType: string,
  selectedMaterialId: string,
  selectedStorageLocationId: string,
  sourceProcessOrderId: string,
  selectedPackingOrderId: string | null,
): Promise<number> {
  let query = serviceRoleClient
    .schema("erp_production")
    .from("partial_batch_reversal")
    .select("reverse_qty")
    .eq("selected_row_type", selectedRowType)
    .eq("selected_material_id", selectedMaterialId)
    .eq("selected_storage_location_id", selectedStorageLocationId)
    .eq("source_process_order_id", sourceProcessOrderId)
    .eq("status", "POSTED");
  query = selectedPackingOrderId
    ? query.eq("selected_packing_order_id", selectedPackingOrderId)
    : query.is("selected_packing_order_id", null);
  const { data, error } = await query;
  if (error) {
    console.error("[partial_reversal.sumPriorReversedQty] query failed:", JSON.stringify(error));
    throw new Error("PR19_STOCK_LOOKUP_FAILED");
  }
  return ((data ?? []) as JsonRecord[]).reduce((sum, row) => sum + Number(row.reverse_qty ?? 0), 0);
}

// §Q-reversal-2026-09-30 (business owner) — found live: a SKU (Packing PO) row's
// "available qty" was computed from sumUnrestrictedLedgerQty(), which sums
// stock_ledger by BATCH_NUMBER only, not by this specific packing_order_id. Since
// §83.14 lets several Packing POs share one batch (balance-barrel), that let PR19
// treat a fully-dispatched Packing PO's output as "available" by silently borrowing
// a sibling Packing PO's still-in-stock balance for the SAME batch — confirmed live
// in prod CMP003 (Packing PO 9400000399 CORS-reversed 3 days after its entire output
// was PGI'd/dispatched, driving that one batch to -10kg in the ledger even though the
// blended stock_snapshot stayed non-negative thanks to an unrelated same-day batch).
//
// Fix: for a SKU row, "available" is derived from this Packing PO's OWN authoritative
// actual_qty_kg (a static fact, immune to the shared-batch ledger blending problem),
// minus whatever of THIS SPECIFIC packing_order_id's output has already left the
// building OR is committed to an active Delivery Order not yet dispatched (any
// non-cancelled Delivery Challan line -- CREATED or DISPATCHED, both are a live
// commitment against this Packing PO's stock) -- or is earmarked for one (a live
// Plan Feed FO allocation). Both dispatch/DO-commitment and FO-mapping must clear
// before any of that quantity is "available" for PR19, matching Process/Packing PO
// CORS reversal's own new dispatch/FO-map blocks (see reversePackingOrderHandler).
async function sumDispatchedQtyForPackingOrder(packingOrderId: string): Promise<number> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("delivery_challan_line")
    .select("quantity, delivery_challan!inner(status)")
    .eq("packing_order_id", packingOrderId)
    .neq("delivery_challan.status", "CANCELLED");
  if (error) {
    console.error("[partial_reversal.sumDispatchedQtyForPackingOrder] query failed:", JSON.stringify(error));
    throw new Error("PR19_DISPATCH_LOOKUP_FAILED");
  }
  return ((data ?? []) as JsonRecord[]).reduce((sum, row) => sum + Number(row.quantity ?? 0), 0);
}

async function sumFoMappedQtyForPackingOrder(packingOrderId: string): Promise<number> {
  const { data, error } = await serviceRoleClient
    .schema("erp_production")
    .from("plan_feed_packing_order_allocation")
    .select("allocated_qty_kg")
    .eq("packing_order_id", packingOrderId);
  if (error) {
    console.error("[partial_reversal.sumFoMappedQtyForPackingOrder] query failed:", JSON.stringify(error));
    throw new Error("PR19_FO_ALLOCATION_LOOKUP_FAILED");
  }
  return ((data ?? []) as JsonRecord[]).reduce((sum, row) => sum + Number(row.allocated_qty_kg ?? 0), 0);
}

// Single source of truth for a SKU (Packing PO) row's PR19 availability, used by
// both Page 2's list (display) and the Create handler (server-side enforcement —
// never trust Page 2's number alone, same discipline as every other PR19 check).
// originalQty is the Packing PO's own actual_qty_kg, passed in by the caller (already
// fetched there) rather than re-queried here.
async function computeSkuAvailability(
  processOrderId: string,
  packingOrderId: string,
  materialId: string,
  storageLocationId: string,
  originalQty: number,
  companyId: string,
  batchNumber: string,
): Promise<{ availableQty: number; dispatchedQty: number; foMappedQty: number; priorReversedQty: number; returnedQty: number; physicalQty: number }> {
  // Dispatch / FO-reservation arithmetic is the SAME rule Plan Feed uses (packing_order_fo_capacity.ts):
  // a dispatch linked to an FO releases that FO's own reservation, so the same stock is never
  // subtracted twice (the old code subtracted the raw allocation AND the dispatch).
  const [capacities, priorReversedQty, returnedRaw, physicalQty] = await Promise.all([
    fetchPackingOrderFoCapacities([{ id: packingOrderId, actual_qty_kg: originalQty }]),
    sumPriorReversedQty("SKU", materialId, storageLocationId, processOrderId, packingOrderId),
    sumReturnedQtyForPackingOrder(packingOrderId),
    sumUnrestrictedLedgerQty(companyId, materialId, storageLocationId, batchNumber),
  ]);
  const capacity = capacities.get(packingOrderId);
  const dispatchedQty = capacity?.dispatched_qty_kg ?? 0;
  const foMappedQty = [...(capacity?.reserved_by_plan_feed.values() ?? [])].reduce((sum, value) => sum + value, 0);
  // Customer returns (Sales Return, not repacked into another SKU) bring dispatched stock back, so
  // they cancel out against the dispatch -- never more than what was dispatched.
  const returnedQty = Math.min(returnedRaw, dispatchedQty);
  const paperAvailable = Math.max(0, Math.min(originalQty, (capacity?.free_qty_kg ?? 0) + returnedQty) - priorReversedQty);
  // ...but PR19 posts a real Unrestricted ledger OUT, so it can never exceed what is physically in
  // Unrestricted for this batch at this location (a return lands in BLOCKED until QA releases it).
  // min() only ever tightens: it cannot re-open the shared-batch borrow described above, because
  // paperAvailable is still this Packing PO's own accounting.
  const availableQty = Math.max(0, Math.min(paperAvailable, physicalQty));
  return { availableQty, dispatchedQty, foMappedQty, priorReversedQty, returnedQty, physicalQty };
}

// Customer returns of this Packing PO's output that were posted as such (not repacked into another SKU).
async function sumReturnedQtyForPackingOrder(packingOrderId: string): Promise<number> {
  const { data, error } = await serviceRoleClient
    .schema("erp_procurement")
    .from("sales_return_item")
    .select("quantity, is_repacked, posting_status")
    .eq("packing_order_id", packingOrderId)
    .eq("posting_status", "POSTED");
  if (error) {
    console.error("[partial_reversal.sumReturnedQtyForPackingOrder] query failed:", JSON.stringify(error));
    throw new Error("PR19_RETURN_LOOKUP_FAILED");
  }
  return ((data ?? []) as JsonRecord[])
    .filter((row) => row.is_repacked !== true)
    .reduce((sum, row) => sum + Number(row.quantity ?? 0), 0);
}

// §Q-reversal-2026-09-30 — a variable-fill pack code (599/510/000: barrel/IBC/tanker
// with no fixed per-instance size) is always created with num_packs=1 representing the
// WHOLE bulk container, unlike a fixed multi-pack PO (e.g. 44 barrels @230kg) where
// num_packs genuinely counts discrete containers. A partial reversal must never shrink
// a bulk container's num_packs proportionally (there is still only ONE tanker sitting
// there, just partially emptied) -- it stays pinned at 1 until availableQty reaches
// zero (the whole container's traceable output is gone), only then dropping to 0. A
// fixed multi-pack PO instead derives available_num_packs = floor(availableQty / fill
// qty per pack), so the UI can show "8 of 44 barrels available" directly.
function computeAvailableNumPacks(originalNumPacks: unknown, fillQtyPerPack: unknown, availableQty: number): number | null {
  const numPacks = Number(originalNumPacks ?? 0);
  if (!numPacks) return null;
  if (numPacks <= 1) return availableQty > 1e-6 ? 1 : 0;
  const fillQty = Number(fillQtyPerPack ?? 0);
  if (!fillQty) return null;
  return Math.floor(availableQty / fillQty + 1e-6);
}

// GET /api/production/partial-reversals/prodshades?company_id=&po_type=
// Page 1 dropdown — prodshades that have at least one VERIFIED batch of this
// PO type for this company (nothing to reverse otherwise).
export async function listPartialReversalProdshadesHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    assertProdReadRole(ctx);
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id") ?? "");
    const poType = toUpperTrimmedString(url.searchParams.get("po_type") ?? "");
    if (!companyId || !VALID_PO_TYPES.has(poType)) {
      return prErr(req, ctx, "PR19_INVALID", 400, "company_id and valid po_type (MTO/HPS) required");
    }
    await assertPartialReversalCompanyScope(ctx, companyId);

    const { data, error } = await serviceRoleClient
      .schema("erp_production")
      .from("process_order")
      .select("material_id")
      .eq("company_id", companyId)
      .eq("po_type", poType)
      .eq("status", "VERIFIED");
    if (error) throw new Error("PR19_PRODSHADE_LIST_FAILED");

    const materialIds = [...new Set(((data ?? []) as JsonRecord[]).map((row) => String(row.material_id ?? "")).filter(Boolean))];
    const materialMap = await getMaterialMapByIds(materialIds, "id, pace_code, material_name, external_code, shade_code");
    return okResponse({
      data: materialIds.map((id) => materialMap.get(id)).filter(Boolean),
    }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PR19_PRODSHADE_LIST_FAILED";
    return prErr(req, ctx, code, code === "PR19_INVALID" ? 400 : (code === "PR19_SCOPE_VIOLATION" ? 403 : 500), "Prodshade list failed");
  }
}

// GET /api/production/partial-reversals/resolve-batch?company_id=&po_type=&prodshade_material_id=&batch_number=
// Page 1 "Enter" — resolves the exact VERIFIED Process PO owning this batch.
export async function resolvePartialReversalBatchHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    assertProdReadRole(ctx);
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id") ?? "");
    const poType = toUpperTrimmedString(url.searchParams.get("po_type") ?? "");
    const prodshadeMaterialId = toTrimmedString(url.searchParams.get("prodshade_material_id") ?? "");
    const batchNumber = toTrimmedString(url.searchParams.get("batch_number") ?? "");
    if (!companyId || !VALID_PO_TYPES.has(poType) || !prodshadeMaterialId || !batchNumber) {
      return prErr(req, ctx, "PR19_INVALID", 400, "company_id, po_type, prodshade_material_id and batch_number required");
    }
    await assertPartialReversalCompanyScope(ctx, companyId);

    const { data: po, error } = await serviceRoleClient
      .schema("erp_production")
      .from("process_order")
      .select("id, po_number, company_id, po_type, material_id, machine_id, stroke_master_id, batch_number, actual_qty, status")
      .eq("company_id", companyId)
      .eq("po_type", poType)
      .eq("material_id", prodshadeMaterialId)
      .eq("batch_number", batchNumber)
      .eq("status", "VERIFIED")
      .maybeSingle();
    if (error) throw new Error("PR19_BATCH_LOOKUP_FAILED");
    if (!po) return prErr(req, ctx, "PR19_BATCH_NOT_FOUND", 404, "No VERIFIED batch found matching company/type/prodshade/batch number");

    const poData = po as JsonRecord;
    const [materialMap, machineMap] = await Promise.all([
      getMaterialMapByIds([String(poData.material_id ?? "")], "id, pace_code, material_name, external_code, shade_code"),
      getMachineMapByIds([String(poData.machine_id ?? "")]),
    ]);

    return okResponse({
      data: {
        ...poData,
        material: materialMap.get(String(poData.material_id ?? "")) ?? null,
        machine: machineMap.get(String(poData.machine_id ?? "")) ?? null,
      },
    }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PR19_BATCH_LOOKUP_FAILED";
    return prErr(req, ctx, code, code === "PR19_INVALID" ? 400 : (code === "PR19_BATCH_NOT_FOUND" ? 404 : (code === "PR19_SCOPE_VIOLATION" ? 403 : 500)), "Batch lookup failed");
  }
}

// GET /api/production/partial-reversals/stock-lines?process_order_id=
// Page 2 — one SFG row (batch-level, Process PO layer) + one row per Packing
// PO that drew SKU/FG stock from this batch (a batch can feed several Packing
// POs — §83.7 movement step 2 needs to reverse one specific Packing-PO-Final
// posting, so SKU rows are broken out per PO, not aggregated).
export async function listPartialReversalStockLinesHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    assertProdReadRole(ctx);
    const url = new URL(req.url);
    const processOrderId = toTrimmedString(url.searchParams.get("process_order_id") ?? "");
    if (!processOrderId) return prErr(req, ctx, "PR19_INVALID", 400, "process_order_id required");

    const { data: po, error: poErr } = await serviceRoleClient
      .schema("erp_production")
      .from("process_order")
      .select("id, company_id, material_id, stroke_master_id, batch_number, status")
      .eq("id", processOrderId)
      .maybeSingle();
    if (poErr) throw new Error("PR19_STOCK_LINES_FAILED");
    if (!po || (po as JsonRecord).status !== "VERIFIED") {
      return prErr(req, ctx, "PR19_BATCH_NOT_FOUND", 404, "Process PO not found or not VERIFIED");
    }
    const poData = po as JsonRecord;
    const companyId = String(poData.company_id ?? "");
    const batchNumber = String(poData.batch_number ?? "");

    const { data: stroke, error: strokeErr } = await serviceRoleClient
      .schema("erp_production")
      .from("stroke_master")
      .select("id, default_storage_location_id")
      .eq("id", String(poData.stroke_master_id ?? ""))
      .maybeSingle();
    if (strokeErr) throw new Error("PR19_STOCK_LINES_FAILED");
    const sfgSlocId = toTrimmedString((stroke as JsonRecord | null)?.default_storage_location_id);

    const rows: JsonRecord[] = [];

    // SFG row (Process PO layer, batch-level)
    if (sfgSlocId) {
      const [ledgerQty, priorReversed] = await Promise.all([
        sumUnrestrictedLedgerQty(companyId, String(poData.material_id ?? ""), sfgSlocId, batchNumber),
        sumPriorReversedQty("SFG", String(poData.material_id ?? ""), sfgSlocId, processOrderId, null),
      ]);
      const availableQty = Math.max(0, ledgerQty - priorReversed);
      if (availableQty > 0) {
        rows.push({
          row_type: "SFG",
          material_id: poData.material_id,
          storage_location_id: sfgSlocId,
          packing_order_id: null,
          po_number: null,
          batch_number: batchNumber,
          available_qty: availableQty,
        });
      }
    }

    // SKU rows (Packing PO layer) — every FINAL Packing PO whose own
    // batch_number matches this Process PO's batch.
    const { data: packingOrders, error: poeErr } = await serviceRoleClient
      .schema("erp_production")
      .from("packing_order")
      .select("id, po_number, material_id, status, batch_number, num_packs, fill_qty_per_pack, actual_qty_kg")
      .eq("batch_number", batchNumber)
      .eq("status", "FINAL");
    if (poeErr) throw new Error("PR19_STOCK_LINES_FAILED");

    for (const pkRow of (packingOrders ?? []) as JsonRecord[]) {
      const { data: fgLine, error: fgLineErr } = await serviceRoleClient
        .schema("erp_production")
        .from("packing_order_line")
        .select("issue_sloc_id")
        .eq("packing_order_id", String(pkRow.id))
        .eq("line_type", "FG")
        .maybeSingle();
      if (fgLineErr) throw new Error("PR19_STOCK_LINES_FAILED");
      const fgSlocId = toTrimmedString((fgLine as JsonRecord | null)?.issue_sloc_id);
      if (!fgSlocId) continue;

      // §Q-reversal-2026-09-30 — packing_order_id-scoped (this PO's own actual_qty_kg
      // minus ITS OWN dispatched/FO-mapped/prior-reversed qty), never batch-wide. See
      // computeSkuAvailability's own header comment for the live incident this fixes.
      const { availableQty, dispatchedQty, foMappedQty, returnedQty, physicalQty } = await computeSkuAvailability(
        processOrderId, String(pkRow.id), String(pkRow.material_id ?? ""), fgSlocId, Number(pkRow.actual_qty_kg ?? 0),
        companyId, batchNumber,
      );
      if (availableQty > 0) {
        rows.push({
          row_type: "SKU",
          material_id: pkRow.material_id,
          storage_location_id: fgSlocId,
          packing_order_id: pkRow.id,
          po_number: pkRow.po_number,
          batch_number: batchNumber,
          available_qty: availableQty,
          // Breakdown so the UI can explain, in plain English, exactly why the
          // available qty is less than this Packing PO's total output (e.g. "44
          // produced, 15 dispatched, 19 FO-mapped -> 10 available").
          total_qty: Number(pkRow.actual_qty_kg ?? 0),
          dispatched_qty: dispatchedQty,
          fo_mapped_qty: foMappedQty,
          returned_qty: returnedQty,
          physical_unrestricted_qty: physicalQty,
          // §83.14 "balance barrel": one batch can split across several Packing POs at
          // different fill sizes — surfaced here so Page 2 shows which fill shape each
          // row is (not just an opaque PO number), and Page 3 can offer a "Num Packs to
          // reverse" helper that derives Reverse Qty = num_packs × fill_qty_per_pack.
          num_packs: pkRow.num_packs ?? null,
          fill_qty_per_pack: pkRow.fill_qty_per_pack ?? null,
          // Available num_packs: pinned at 1 for a bulk/variable-fill container (599/
          // 510/000 — see computeAvailableNumPacks) until it's fully reversed, or
          // floor(availableQty / fill_qty_per_pack) for a fixed multi-pack PO.
          available_num_packs: computeAvailableNumPacks(pkRow.num_packs, pkRow.fill_qty_per_pack, availableQty),
        });
      }
    }

    const [materialMap, slocMap] = await Promise.all([
      getMaterialMapByIds(rows.map((r) => String(r.material_id ?? "")), "id, pace_code, material_name, external_code, shade_code, base_uom_code"),
      getStorageLocationMapByIds(rows.map((r) => String(r.storage_location_id ?? ""))),
    ]);

    return okResponse({
      data: rows.map((row) => ({
        ...row,
        material: materialMap.get(String(row.material_id ?? "")) ?? null,
        storage_location: slocMap.get(String(row.storage_location_id ?? "")) ?? null,
      })),
    }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PR19_STOCK_LINES_FAILED";
    return prErr(req, ctx, code, code === "PR19_INVALID" ? 400 : (code === "PR19_BATCH_NOT_FOUND" ? 404 : 500), "Stock line list failed");
  }
}

// GET /api/production/partial-reversals/salvage-batches?company_id=&po_type=&prodshade_material_id=&exclude_process_order_id=
// Page 3 — other batches of the same PO Type/Prodshade currently BATCH_STARTED
// (QA_APPROVED + Start Batch clicked) but not yet FINAL. Traceability tag only.
export async function listSalvageBatchOptionsHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    assertProdReadRole(ctx);
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id") ?? "");
    const poType = toUpperTrimmedString(url.searchParams.get("po_type") ?? "");
    const prodshadeMaterialId = toTrimmedString(url.searchParams.get("prodshade_material_id") ?? "");
    const excludeProcessOrderId = toTrimmedString(url.searchParams.get("exclude_process_order_id") ?? "");
    if (!companyId || !VALID_PO_TYPES.has(poType) || !prodshadeMaterialId) {
      return prErr(req, ctx, "PR19_INVALID", 400, "company_id, po_type and prodshade_material_id required");
    }

    // Found live 2026-09-01 (business owner, batch EV02664): this is a
    // reference tag only ("traceability only", never the actual stock
    // routing target -- the reversal always returns material to each line's
    // own original issue location, see createPartialBatchReversalHandler) so
    // there's no reason to hide a batch just because it already finished.
    // BATCH_STARTED-only meant that once every batch for a prodshade had
    // been Verified (the normal end state), the list always went empty and
    // there was no way to reference which batch the salvage was actually
    // meant for. VERIFIED batches are now included alongside BATCH_STARTED.
    // Found live 2026-11-06 (CMP006, batch BM05911): this used to be limited to OTHER batches of the SAME
    // prodshade, so a prodshade with a single batch (1 of 389 MTO batches) got an empty dropdown and the
    // tag could never be set. The tag is a free traceability reference, so any batch of the same company
    // and PO type is offered; same-prodshade batches are listed first and flagged.
    let query = serviceRoleClient
      .schema("erp_production")
      .from("process_order")
      .select("id, po_number, batch_number, status, created_at, material_id")
      .eq("company_id", companyId)
      .eq("po_type", poType)
      .not("batch_number", "is", null)
      .in("status", ["BATCH_STARTED", "VERIFIED"])
      .order("created_at", { ascending: false })
      .limit(300);
    if (excludeProcessOrderId) query = query.neq("id", excludeProcessOrderId);
    const { data, error } = await query;
    if (error) throw new Error("PR19_SALVAGE_LOOKUP_FAILED");

    const batchRows = (data ?? []) as JsonRecord[];
    const materialMap = await getMaterialMapByIds(
      [...new Set(batchRows.map((row) => String(row.material_id ?? "")).filter(Boolean))],
      "id, pace_code, material_name",
    );
    const items = batchRows.map((row) => {
      const material = materialMap.get(String(row.material_id ?? ""));
      return {
        id: row.id,
        po_number: row.po_number,
        batch_number: row.batch_number,
        status: row.status,
        created_at: row.created_at,
        same_prodshade: String(row.material_id ?? "") === prodshadeMaterialId,
        prodshade_label: [material?.pace_code, material?.material_name].filter(Boolean).join(" — ") || null,
      };
    }).sort((left, right) => Number(right.same_prodshade) - Number(left.same_prodshade));

    return okResponse({ data: items }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PR19_SALVAGE_LOOKUP_FAILED";
    return prErr(req, ctx, code, code === "PR19_INVALID" ? 400 : 500, "Salvage batch lookup failed");
  }
}

type RmIntPreviewLine = {
  process_order_line_id: string;
  material_id: string;
  line_material_type: string;
  standard_qty: number;
  actual_qty: number;
  ap_approved_qty: number;
  variance_qty: number;
  proportional_standard_qty: number;
  proportional_actual_qty: number;
  proportional_ap_approved_qty: number;
  proportional_variance_qty: number;
  storage_location_id: string | null;
  approved_status: string;
};

// Shared by the Page 3 preview and the Create handler — always recomputed
// server-side from process_order_line_reco (the immutable Verify-time record),
// never trusted from the client. RM/INT belong to the whole batch (Process PO
// layer), so the ratio denominator is always the Process PO's own actual_qty.
//
// §106 Phase 3: MUST restrict to the ORIGINAL-consumption row types. The reco table now also
// holds negative PARTIAL_REVERSAL/RETURN credit rows for the same process_order_id; without this
// filter a second reversal would read the first reversal's own credit rows back as if they
// were original consumption and compute a wrong (netted) proportional base.
// §104.9: 'OPENING' rows (PR22 synthetic genealogy for a pre-go-live batch) are original
// consumption too — they play exactly the same role as PRODUCTION here, so they must be included
// or PR19 would find no RM/INT at all for an opening batch.
// §119.14: 'PID_ADJUSTMENT' rows (PID gain/loss on batch-tracked SFG proportionally correcting
// this batch's RM/INT reco) are the same class of "real correction since Opening" already
// called out for PARTIAL_REVERSAL/COR6_CORRECTION elsewhere — a PID correction done BEFORE this
// PR19 run must be part of the base this ratio is computed from, or PR19 would silently use a
// stale (pre-PID) total.
async function buildRmIntPreview(processOrderId: string, ratio: number): Promise<RmIntPreviewLine[]> {
  const { data: recoRows, error: recoErr } = await serviceRoleClient
    .schema("erp_production")
    .from("process_order_line_reco")
    .select("process_order_line_id, material_id, line_material_type, standard_qty, actual_qty, ap_approved_qty, variance_qty, approved_status")
    .eq("process_order_id", processOrderId)
    .eq("is_voided", false)
    .in("source_txn_type", ["PRODUCTION", "OPENING", "PID_ADJUSTMENT"])
    .in("line_material_type", ["RM", "INT"]);
  if (recoErr) {
    console.error("[partial_reversal.buildRmIntPreview] query failed:", JSON.stringify(recoErr));
    throw new Error("PR19_RECO_LOOKUP_FAILED");
  }
  const rows = (recoRows ?? []) as JsonRecord[];

  // Found live 2026-09-01 (business owner, batch EV02664): Page 3's preview
  // never showed which storage location each RM/INT/PM line's return posting
  // actually targets -- it's auto-derived (see createPartialBatchReversalHandler
  // below, "return proportionally to each material's own original 261 issue
  // location"), never a free choice, but the reviewer had no way to SEE that
  // destination before posting. process_order_line_reco doesn't carry a
  // location itself (it's the costing record, not a stock-op one), so resolve
  // it from process_order_line.issue_sloc_id -- the same source the actual
  // posting step reads from.
  const lineIds = [...new Set(rows.map((row) => String(row.process_order_line_id ?? "")).filter(Boolean))];
  const slocByLineId = new Map<string, string | null>();
  if (lineIds.length > 0) {
    const { data: polRows, error: polErr } = await serviceRoleClient
      .schema("erp_production")
      .from("process_order_line")
      .select("id, issue_sloc_id")
      .in("id", lineIds);
    if (polErr) {
      console.error("[partial_reversal.buildRmIntPreview] line sloc lookup failed:", JSON.stringify(polErr));
      throw new Error("PR19_RECO_LOOKUP_FAILED");
    }
    for (const pol of (polRows ?? []) as JsonRecord[]) {
      slocByLineId.set(String(pol.id), toTrimmedString(pol.issue_sloc_id) || null);
    }
  }

  return rows.map((row) => {
    const standardQty = Number(row.standard_qty ?? 0);
    const actualQty = Number(row.actual_qty ?? 0);
    const apApprovedQty = Number(row.ap_approved_qty ?? 0);
    const varianceQty = Number(row.variance_qty ?? 0);
    return {
      process_order_line_id: String(row.process_order_line_id ?? ""),
      material_id: String(row.material_id ?? ""),
      line_material_type: String(row.line_material_type ?? ""),
      standard_qty: standardQty,
      actual_qty: actualQty,
      ap_approved_qty: apApprovedQty,
      variance_qty: varianceQty,
      proportional_standard_qty: standardQty * ratio,
      proportional_actual_qty: actualQty * ratio,
      proportional_ap_approved_qty: apApprovedQty * ratio,
      proportional_variance_qty: varianceQty * ratio,
      storage_location_id: slocByLineId.get(String(row.process_order_line_id ?? "")) ?? null,
      approved_status: String(row.approved_status ?? "YES"),
    };
  });
}

// §Q9-2026-09-29 (business owner) — found a real gap: PR19's PM breakdown always read the raw
// packing_order_line.actual_qty (the original Final-time value), unlike the RM/INT side which
// already reads process_order_line_reco (including any PID_ADJUSTMENT rows §119.14 wrote in
// since). A PID gain/loss correction on a batch-tracked FG bumps packing_order.actual_qty_kg (the
// ratio's denominator here) and writes a proportional PID_ADJUSTMENT row into
// packing_order_line_reco per PM line — but PR19 never looked at that table for PM, so the PM
// qty it returns understates (on a PID gain) or overstates (on a PID loss) the true proportional
// PM. Mirrors buildRmIntPreview's own source_txn_type filter and fallback reasoning.
// ── PM (packaging) return rule — business owner, 2026-11-05 ─────────────────────────────────
// Barrels, labels, tanker fittings are counted things. A partial reversal in KG used to return them
// "proportionally" (5.6522 barrels for 1300 of 7130 KG), which is physically meaningless. Now:
//   * a DISCRETE PM line (NOS/EA/PCS/...) returns WHOLE packs only -- the packs that were fully emptied;
//   * fixed-fill pack (e.g. 31 x 230 KG): default = floor((already reversed + this KG) / fill) - floor(already reversed / fill),
//     cumulative, so the last partial pack's PM comes back once its remaining KG is reversed;
//   * container / variable-fill (num_packs = 1, e.g. a tanker): default 0 until the whole container is emptied, then 1;
//   * the user can edit each line (whole number, never more than is still returnable) -- only they know how many
//     barrels were really emptied;
//   * a CONTINUOUS PM line (KG/L/M ...) stays proportional to the KG ratio, as before.
const CONTINUOUS_PM_UOMS = new Set(["KG", "G", "GM", "MT", "L", "LT", "LTR", "ML", "M", "MTR", "CM", "SQM", "SQMTR"]);
function isDiscretePmUom(uomCode: unknown): boolean {
  return !CONTINUOUS_PM_UOMS.has(toUpperTrimmedString(uomCode));
}

async function sumPriorReversedQtyForPackingOrder(packingOrderId: string): Promise<number> {
  const { data, error } = await serviceRoleClient
    .schema("erp_production")
    .from("partial_batch_reversal")
    .select("reverse_qty")
    .eq("selected_row_type", "SKU")
    .eq("selected_packing_order_id", packingOrderId)
    .eq("status", "POSTED");
  if (error) {
    console.error("[partial_reversal.sumPriorReversedQtyForPackingOrder] query failed:", JSON.stringify(error));
    throw new Error("PR19_STOCK_LOOKUP_FAILED");
  }
  return ((data ?? []) as JsonRecord[]).reduce((sum, row) => sum + Number(row.reverse_qty ?? 0), 0);
}

// PM already returned by earlier PR19 reversals of this Packing PO, per formulation material.
async function sumPriorReturnedPmByFormulation(packingOrderId: string): Promise<Map<string, number>> {
  const { data: headers, error } = await serviceRoleClient
    .schema("erp_production")
    .from("partial_batch_reversal")
    .select("id")
    .eq("selected_packing_order_id", packingOrderId)
    .eq("status", "POSTED");
  if (error) {
    console.error("[partial_reversal.sumPriorReturnedPmByFormulation] header query failed:", JSON.stringify(error));
    throw new Error("PR19_STOCK_LOOKUP_FAILED");
  }
  const ids = ((headers ?? []) as JsonRecord[]).map((row) => String(row.id));
  const rows = await fetchInChunks<JsonRecord>(ids, (chunk) => serviceRoleClient
    .schema("erp_production").from("partial_batch_reversal_line")
    .select("formulation_material_id, qty").eq("line_type", "PM").eq("included", true).in("reversal_id", chunk));
  const returned = new Map<string, number>();
  for (const row of rows) {
    const key = toTrimmedString(row.formulation_material_id);
    if (key) returned.set(key, (returned.get(key) ?? 0) + Number(row.qty ?? 0));
  }
  return returned;
}

type PmPlanLine = { line_id: string; formulation_material_id: string; base_qty: number; is_discrete: boolean; default_qty: number; max_qty: number };
type PmPlan = { mode: "FIXED_FILL" | "CONTAINER"; packs_default: number; total_packs: number; lines: PmPlanLine[] };

async function buildPmReversalPlan(input: {
  packingOrderId: string;
  numPacks: unknown;
  fillQtyPerPack: unknown;
  outputQty: number;
  reverseQty: number;
  pmLines: JsonRecord[];
  pmBaseQtyMap: Map<string, number>;
  uomByLineId: Map<string, string>;
}): Promise<PmPlan> {
  const [priorReversed, priorReturnedByFormulation] = await Promise.all([
    sumPriorReversedQtyForPackingOrder(input.packingOrderId),
    sumPriorReturnedPmByFormulation(input.packingOrderId),
  ]);
  const numPacks = Number(input.numPacks ?? 0);
  const fill = Number(input.fillQtyPerPack ?? 0);
  const after = priorReversed + input.reverseQty;
  const emptied = after >= input.outputQty - 1e-6;
  const fixedFill = numPacks > 1 && fill > 0;
  let packsDefault = 0;
  if (fixedFill) {
    const unitsAfter = emptied ? numPacks : Math.min(numPacks, Math.floor(after / fill + 1e-6));
    const unitsBefore = Math.min(numPacks, Math.floor(priorReversed / fill + 1e-6));
    packsDefault = Math.max(0, unitsAfter - unitsBefore);
  } else {
    packsDefault = emptied ? 1 : 0;
  }
  const totalPacks = fixedFill ? numPacks : 1;
  const ratioKg = input.outputQty > 0 ? input.reverseQty / input.outputQty : 0;

  // returnable budget per formulation material, consumed line by line (a PO rarely repeats a PM material)
  const remainingByFormulation = new Map<string, number>();
  const lines: PmPlanLine[] = [];
  for (const line of input.pmLines) {
    const lineId = String(line.id);
    const formulationId = String(line.material_id ?? "");
    const baseQty = input.pmBaseQtyMap.get(lineId) ?? 0;
    if (!remainingByFormulation.has(formulationId)) {
      const lineTotal = input.pmLines
        .filter((other) => String(other.material_id ?? "") === formulationId)
        .reduce((sum, other) => sum + (input.pmBaseQtyMap.get(String(other.id)) ?? 0), 0);
      remainingByFormulation.set(formulationId, Math.max(0, lineTotal - (priorReturnedByFormulation.get(formulationId) ?? 0)));
    }
    const budget = remainingByFormulation.get(formulationId) ?? 0;
    const maxQty = Math.min(baseQty, budget);
    remainingByFormulation.set(formulationId, Math.max(0, budget - maxQty));
    const discrete = isDiscretePmUom(input.uomByLineId.get(lineId));
    let defaultQty: number;
    if (discrete) {
      defaultQty = Math.floor((totalPacks > 0 ? (baseQty / totalPacks) * packsDefault : 0) + 1e-6);
    } else {
      defaultQty = baseQty * ratioKg;
    }
    defaultQty = Math.max(0, Math.min(defaultQty, maxQty));
    lines.push({
      line_id: lineId, formulation_material_id: formulationId, base_qty: baseQty, is_discrete: discrete,
      default_qty: Number(defaultQty.toFixed(6)), max_qty: Number(maxQty.toFixed(6)),
    });
  }
  return { mode: fixedFill ? "FIXED_FILL" : "CONTAINER", packs_default: packsDefault, total_packs: totalPacks, lines };
}

async function resolvePmLineBaseQtyMap(
  packingOrderId: string,
  pmLines: JsonRecord[],
): Promise<Map<string, number>> {
  const { data: recoRows, error } = await serviceRoleClient
    .schema("erp_production")
    .from("packing_order_line_reco")
    .select("packing_order_line_id, actual_qty")
    .eq("packing_order_id", packingOrderId)
    .eq("is_voided", false)
    .in("source_txn_type", ["PRODUCTION", "OPENING", "PID_ADJUSTMENT"]);
  if (error) {
    console.error("[partial_reversal.resolvePmLineBaseQtyMap] reco query failed:", JSON.stringify(error));
    throw new Error("PR19_PM_RECO_LOOKUP_FAILED");
  }
  const sums = new Map<string, number>();
  for (const row of (recoRows ?? []) as JsonRecord[]) {
    const lineId = String(row.packing_order_line_id ?? "");
    if (!lineId) continue;
    sums.set(lineId, (sums.get(lineId) ?? 0) + Number(row.actual_qty ?? 0));
  }
  // PMTS skips the PM reco write entirely (§108.2 item 6 — its costing is dispatch-triggered,
  // not production-time) — for that po_type (and defensively, any line with no reco rows yet)
  // fall back to the line's own actual_qty, same as before this fix.
  for (const line of pmLines) {
    const lineId = String(line.id);
    if (!sums.has(lineId)) {
      sums.set(lineId, Number(line.actual_qty ?? line.total_qty ?? 0));
    }
  }
  return sums;
}

// GET /api/production/partial-reversals/detail?process_order_id=&row_type=&packing_order_id=&reverse_qty=
// Page 3 read-only preview — RM/INT breakdown for an SFG row, or RM+INT+PM
// for a SKU row (PM lines get a per-line checkbox client-side, default on).
export async function getPartialReversalDetailHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    assertProdReadRole(ctx);
    const url = new URL(req.url);
    const processOrderId = toTrimmedString(url.searchParams.get("process_order_id") ?? "");
    const rowType = toUpperTrimmedString(url.searchParams.get("row_type") ?? "");
    const packingOrderId = toTrimmedString(url.searchParams.get("packing_order_id") ?? "");
    const reverseQty = parsePositiveNumber(url.searchParams.get("reverse_qty"));
    if (!processOrderId || !["SFG", "SKU"].includes(rowType) || !reverseQty) {
      return prErr(req, ctx, "PR19_INVALID", 400, "process_order_id, row_type (SFG/SKU) and reverse_qty required");
    }
    if (rowType === "SKU" && !packingOrderId) {
      return prErr(req, ctx, "PR19_INVALID", 400, "packing_order_id required for SKU row");
    }

    const { data: po, error: poErr } = await serviceRoleClient
      .schema("erp_production")
      .from("process_order")
      .select("id, material_id, actual_qty, batch_number, status")
      .eq("id", processOrderId)
      .maybeSingle();
    if (poErr) throw new Error("PR19_DETAIL_FAILED");
    if (!po || (po as JsonRecord).status !== "VERIFIED") {
      return prErr(req, ctx, "PR19_BATCH_NOT_FOUND", 404, "Process PO not found or not VERIFIED");
    }
    const poData = po as JsonRecord;
    const processOrderActualQty = Number(poData.actual_qty ?? 0);
    if (!processOrderActualQty) return prErr(req, ctx, "PR19_DETAIL_FAILED", 422, "Process PO has no actual output to derive a ratio from");

    if (rowType === "SFG") {
      const ratio = reverseQty / processOrderActualQty;
      const rmIntLines = await buildRmIntPreview(processOrderId, ratio);
      const materialMap = await getMaterialMapByIds(
        rmIntLines.map((l) => l.material_id),
        "id, pace_code, material_name, external_code, base_uom_code",
      );
      const slocMap = await getStorageLocationMapByIds(rmIntLines.map((l) => l.storage_location_id ?? ""));
      return okResponse({
        data: {
          row_type: "SFG",
          reverse_qty: reverseQty,
          actual_total_output: processOrderActualQty,
          reversal_ratio: ratio,
          rm_int_lines: rmIntLines.map((l) => ({
            ...l,
            material: materialMap.get(l.material_id) ?? null,
            storage_location: l.storage_location_id ? slocMap.get(l.storage_location_id) ?? null : null,
          })),
          pm_lines: [],
        },
      }, ctx.request_id, req);
    }

    // SKU row
    const { data: pkOrder, error: pkErr } = await serviceRoleClient
      .schema("erp_production")
      .from("packing_order")
      .select("id, material_id, actual_qty_kg, status, process_order_id, num_packs, fill_qty_per_pack")
      .eq("id", packingOrderId)
      .maybeSingle();
    if (pkErr) throw new Error("PR19_DETAIL_FAILED");
    if (!pkOrder || (pkOrder as JsonRecord).status !== "FINAL" || String((pkOrder as JsonRecord).process_order_id ?? "") !== processOrderId) {
      return prErr(req, ctx, "PR19_PACKING_ORDER_NOT_FOUND", 404, "Packing PO not found, not FINAL, or does not belong to this batch");
    }
    const pkData = pkOrder as JsonRecord;
    const packingActualQty = Number(pkData.actual_qty_kg ?? 0);
    if (!packingActualQty) return prErr(req, ctx, "PR19_DETAIL_FAILED", 422, "Packing PO has no actual output to derive a ratio from");

    // SFG-equivalent qty dissolved by this reversal is 1:1 with reverse_qty
    // (both in KG, no wastage assumed between SFG issue and FG receipt —
    // matches the already-locked "direct 1:1 KG-for-KG fill" design).
    const sfgEquivalentQty = reverseQty;
    const ratioRm = sfgEquivalentQty / processOrderActualQty;
    const ratioPm = reverseQty / packingActualQty;

    const rmIntLines = await buildRmIntPreview(processOrderId, ratioRm);

    const { data: pmLines, error: pmErr } = await serviceRoleClient
      .schema("erp_production")
      .from("packing_order_line")
      .select("id, material_id, actual_material_id, total_qty, actual_qty, issue_sloc_id, uom_code, stock_ledger_id")
      .eq("packing_order_id", packingOrderId)
      .eq("line_type", "PM");
    if (pmErr) throw new Error("PR19_DETAIL_FAILED");
    const pmBaseQtyMap = await resolvePmLineBaseQtyMap(packingOrderId, (pmLines ?? []) as JsonRecord[]);

    const pmEffectiveMaterialId = (line: JsonRecord) => toTrimmedString(line.actual_material_id) || String(line.material_id ?? "");
    const pmUomMap = await getMaterialMapByIds(((pmLines ?? []) as JsonRecord[]).map(pmEffectiveMaterialId), "id, base_uom_code");
    const uomByLineId = new Map(((pmLines ?? []) as JsonRecord[]).map((line) => [String(line.id), String(pmUomMap.get(pmEffectiveMaterialId(line))?.base_uom_code ?? "")]));
    const pmPlan = await buildPmReversalPlan({
      packingOrderId, numPacks: pkData.num_packs, fillQtyPerPack: pkData.fill_qty_per_pack, outputQty: packingActualQty,
      reverseQty, pmLines: (pmLines ?? []) as JsonRecord[], pmBaseQtyMap, uomByLineId,
    });
    const pmPlanByLineId = new Map(pmPlan.lines.map((l) => [l.line_id, l]));

    const pmPreview = ((pmLines ?? []) as JsonRecord[]).map((line) => {
      const baseQty = pmBaseQtyMap.get(String(line.id)) ?? 0;
      const plan = pmPlanByLineId.get(String(line.id));
      return {
        packing_order_line_id: String(line.id),
        material_id: pmEffectiveMaterialId(line),
        formulation_material_id: String(line.material_id ?? ""),
        qty: baseQty,
        // Whole-pack default (discrete PM) / KG-proportional (continuous PM); the user may edit it.
        proportional_qty: plan?.default_qty ?? 0,
        default_qty: plan?.default_qty ?? 0,
        max_qty: plan?.max_qty ?? 0,
        is_discrete: plan?.is_discrete ?? false,
        included: true,
        storage_location_id: toTrimmedString(line.issue_sloc_id) || null,
      };
    });

    const materialIds = [...rmIntLines.map((l) => l.material_id), ...pmPreview.map((l) => l.material_id), String(pkData.material_id ?? "")];
    const materialMap = await getMaterialMapByIds(materialIds, "id, pace_code, material_name, external_code, base_uom_code");
    const slocMap = await getStorageLocationMapByIds([
      ...rmIntLines.map((l) => l.storage_location_id ?? ""),
      ...pmPreview.map((l) => l.storage_location_id ?? ""),
    ]);

    return okResponse({
      data: {
        row_type: "SKU",
        reverse_qty: reverseQty,
        sfg_equivalent_qty: sfgEquivalentQty,
        actual_total_output: packingActualQty,
        reversal_ratio: ratioPm,
        reversal_ratio_rm: ratioRm,
        pm_mode: pmPlan.mode,
        pm_packs_default: pmPlan.packs_default,
        pm_total_packs: pmPlan.total_packs,
        rm_int_lines: rmIntLines.map((l) => ({
          ...l,
          material: materialMap.get(l.material_id) ?? null,
          storage_location: l.storage_location_id ? slocMap.get(l.storage_location_id) ?? null : null,
        })),
        pm_lines: pmPreview.map((l) => ({
          ...l,
          material: materialMap.get(l.material_id) ?? null,
          storage_location: l.storage_location_id ? slocMap.get(l.storage_location_id) ?? null : null,
        })),
      },
    }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PR19_DETAIL_FAILED";
    return prErr(req, ctx, code, code === "PR19_INVALID" ? 400 : (code.endsWith("_NOT_FOUND") ? 404 : 500), "Reversal detail failed");
  }
}

// POST /api/production/partial-reversals
// Executes the full §83.7 movement sequence in one transaction (sequential —
// DEPENDENT, brand-new document_number, same item_number race reasoning as
// finalizePackingOrderHandler). RM/INT amounts are always recomputed
// server-side from process_order_line_reco; only the PM per-line
// include/exclude choice is caller-supplied.
export async function createPartialBatchReversalHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    // ACL-gated via route-acl-registry (PROD_PARTIAL_BATCH_REVERSAL:WRITE) — no longer a
    // blanket Manager/SA rank check; department grants are actually enforced.
    const body = await parseBody(req);

    const processOrderId = toTrimmedString(body.process_order_id);
    const rowType = toUpperTrimmedString(body.row_type);
    const packingOrderId = toTrimmedString(body.packing_order_id) || null;
    const reverseQty = parsePositiveNumber(body.reverse_qty);
    const salvageBatchNumber = toTrimmedString(body.salvage_batch_number) || null;
    const pmLineExclusions = new Set(
      Array.isArray(body.pm_line_exclusions) ? (body.pm_line_exclusions as unknown[]).map((v) => toTrimmedString(v)).filter(Boolean) : [],
    );
    // Per-PM-line quantity the user confirmed on Page 3 (whole numbers for counted packaging).
    // Missing line = the server-computed default (same rule the Page 3 preview used).
    const pmLineQuantities = new Map<string, number>();
    if (body.pm_line_quantities && typeof body.pm_line_quantities === "object" && !Array.isArray(body.pm_line_quantities)) {
      for (const [lineId, raw] of Object.entries(body.pm_line_quantities as Record<string, unknown>)) {
        const qty = Number(raw);
        if (!lineId || raw === "" || raw === null || !Number.isFinite(qty) || qty < 0) {
          return prErr(req, ctx, "PR19_PM_QTY_INVALID", 422, "PM return quantities must be zero or a positive number.");
        }
        pmLineQuantities.set(lineId, qty);
      }
    }

    if (!processOrderId || !["SFG", "SKU"].includes(rowType) || !reverseQty) {
      return prErr(req, ctx, "PR19_INVALID", 400, "process_order_id, row_type (SFG/SKU) and reverse_qty required");
    }
    if (rowType === "SKU" && !packingOrderId) {
      return prErr(req, ctx, "PR19_INVALID", 400, "packing_order_id required for SKU row");
    }

    const { data: po, error: poErr } = await serviceRoleClient
      .schema("erp_production")
      .from("process_order")
      .select("id, company_id, po_type, material_id, machine_id, stroke_master_id, batch_number, actual_qty, status, fg_stock_ledger_id")
      .eq("id", processOrderId)
      .maybeSingle();
    if (poErr) throw new Error("PR19_CREATE_FAILED");
    if (!po || (po as JsonRecord).status !== "VERIFIED") {
      return prErr(req, ctx, "PR19_BATCH_NOT_FOUND", 404, "Process PO not found or not VERIFIED");
    }
    const poData = po as JsonRecord;
    const companyId = String(poData.company_id ?? "");
    await assertPartialReversalCompanyScope(ctx, companyId);
    if (!VALID_PO_TYPES.has(String(poData.po_type ?? ""))) {
      return prErr(req, ctx, "PR19_INVALID", 422, "PO type not eligible for Partial Batch Reversal (MTO/HPS only)");
    }
    const processOrderActualQty = Number(poData.actual_qty ?? 0);
    if (!processOrderActualQty) return prErr(req, ctx, "PR19_CREATE_FAILED", 422, "Process PO has no actual output to derive a ratio from");

    const { data: stroke, error: strokeErr } = await serviceRoleClient
      .schema("erp_production")
      .from("stroke_master")
      .select("id, default_storage_location_id")
      .eq("id", String(poData.stroke_master_id ?? ""))
      .maybeSingle();
    if (strokeErr) throw new Error("PR19_CREATE_FAILED");
    const sfgSlocId = toTrimmedString((stroke as JsonRecord | null)?.default_storage_location_id);
    if (!sfgSlocId) return prErr(req, ctx, "PR19_CREATE_FAILED", 422, "Stroke has no default storage location");

    // Salvage batch (optional) — traceability tag only, must be BATCH_STARTED or VERIFIED, same company
    // and PO type (any prodshade -- see listSalvageBatchOptionsHandler), and never the batch being reversed.
    let salvageProcessOrderId: string | null = null;
    if (salvageBatchNumber) {
      const { data: salvagePo, error: salvageErr } = await serviceRoleClient
        .schema("erp_production")
        .from("process_order")
        .select("id, status")
        .eq("company_id", companyId)
        .eq("po_type", String(poData.po_type ?? ""))
        .eq("batch_number", salvageBatchNumber)
        .neq("id", String(poData.id ?? ""))
        .limit(1)
        .maybeSingle();
      if (salvageErr) throw new Error("PR19_CREATE_FAILED");
      const salvageStatus = (salvagePo as JsonRecord | null)?.status;
      if (!salvagePo || (salvageStatus !== "BATCH_STARTED" && salvageStatus !== "VERIFIED")) {
        return prErr(req, ctx, "PR19_SALVAGE_BATCH_INVALID", 422, "Salvage batch must be BATCH_STARTED or VERIFIED");
      }
      salvageProcessOrderId = String((salvagePo as JsonRecord).id);
    }

    const today = todayIso();
    const postedBy = ctx.auth_user_id;
    const lineInserts: JsonRecord[] = [];
    const movements: MovementSpec[] = [];
    // Populated inside whichever branch runs below, always with the correct
    // batch-wide RM/INT ratio for that row type (SFG: reversalRatio itself;
    // SKU: ratioRm) — reused as-is for the Reco credit rows after the branch,
    // so buildRmIntPreview only runs once per request, not twice.
    let rmIntLines: RmIntPreviewLine[] = [];
    let selectedMaterialId = "";
    let selectedStorageLocationId = "";
    let actualTotalOutput = 0;
    let reversalRatio = 0;
    const docNumber = await generateGlobalDocNumber("PARTIAL_REV");
    // §106: one Material Document (MBLNR+MJAHR) for this whole partial-reversal event —
    // every movement below (P102/P262/P261) is an item under it; the PARTIAL_REV business
    // number is the reference.
    const matDoc = await generateMaterialDocNumber(companyId);
    // §106 Phase 3: one Reco/Costing document for this reversal's credit rows.
    const recoDoc = await generateRecoDocNumber(companyId);

    if (rowType === "SFG") {
      // Re-verify availability server-side — never trust Page 2's number alone.
      const [ledgerQty, priorReversed] = await Promise.all([
        sumUnrestrictedLedgerQty(companyId, String(poData.material_id ?? ""), sfgSlocId, String(poData.batch_number ?? "")),
        sumPriorReversedQty("SFG", String(poData.material_id ?? ""), sfgSlocId, processOrderId, null),
      ]);
      const availableQty = Math.max(0, ledgerQty - priorReversed);
      if (reverseQty > availableQty + 1e-6) {
        return prErr(req, ctx, "PR19_REVERSE_QTY_EXCEEDS_AVAILABLE", 422, `Reverse qty exceeds available (${availableQty})`);
      }

      selectedMaterialId = String(poData.material_id ?? "");
      selectedStorageLocationId = sfgSlocId;
      actualTotalOutput = processOrderActualQty;
      reversalRatio = reverseQty / processOrderActualQty;

      const materialMap = await getMaterialMapByIds([selectedMaterialId], "id, base_uom_code");
      const sfgBaseUom = String(materialMap.get(selectedMaterialId)?.base_uom_code ?? "KG");
      // §104.9: an opening-origin batch (PR22) has no P101 receipt — fg_stock_ledger_id is NULL,
      // so the pointer is NULL and the value comes from the SFG's current rate.
      const fgLedgerId = toTrimmedString(poData.fg_stock_ledger_id);
      const fgRef = await resolveLegRef(
        fgLedgerId,
        await resolveStockLedgerRefsByLedgerIds([fgLedgerId]),
        companyId, selectedMaterialId, sfgSlocId,
      );

      // Step 1: SFG P102 — dissolve reverse_qty out of S003. OUT: snapshot consumes at the
      // current rate; carry the SFG's own booked rate (§104.8) for ledger value symmetry.
      movements.push(toMovement({
        documentNumber: docNumber, documentDate: today, postingDate: today,
        movementTypeCode: "P271", companyId, storageLocationId: sfgSlocId,
        materialId: selectedMaterialId, quantity: reverseQty, baseUomCode: sfgBaseUom, unitValue: fgRef.rate,
        stockTypeCode: "UNRESTRICTED", direction: "OUT", reversalOfId: fgRef.docId,
        batchNumber: String(poData.batch_number ?? ""),
        matDoc,
      }, "SFG_OUT"));
      lineInserts.push({
        line_type: "SFG", material_id: selectedMaterialId, formulation_material_id: null, included: true,
        qty: reverseQty, uom_code: sfgBaseUom, movement_type_code: "P271", direction: "OUT",
        storage_location_id: sfgSlocId, line_ref: "SFG_OUT", display_order: 1,
      });

      // Step 2: RM/INT P262 — return proportionally to each material's own
      // original 261 issue location.
      rmIntLines = await buildRmIntPreview(processOrderId, reversalRatio);
      const { data: polRows, error: polErr } = await serviceRoleClient
        .schema("erp_production")
        .from("process_order_line")
        .select("id, material_id, actual_material_id, issue_sloc_id, stock_ledger_id")
        .in("id", rmIntLines.map((l) => l.process_order_line_id));
      if (polErr) throw new Error("PR19_CREATE_FAILED");
      const polMap = new Map(((polRows ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
      const rmMaterialMap = await getMaterialMapByIds(rmIntLines.map((l) => l.material_id), "id, base_uom_code");
      const rmRefMap = await resolveStockLedgerRefsByLedgerIds(
        [...polMap.values()].map((row) => toTrimmedString(row.stock_ledger_id)),
      );

      let displayOrder = 2;
      for (const rmLine of rmIntLines) {
        if (rmLine.proportional_actual_qty <= 0) continue;
        const pol = polMap.get(rmLine.process_order_line_id);
        const slocId = toTrimmedString(pol?.issue_sloc_id);
        if (!slocId) throw new Error("PR19_LINE_SLOC_REQUIRED");
        const effectiveMaterialId = toTrimmedString(pol?.actual_material_id) || rmLine.material_id;
        const baseUom = String(rmMaterialMap.get(effectiveMaterialId)?.base_uom_code ?? "KG");
        // §104.8 / §104.9: restore RM/INT at the original issue rate (an IN reversal at 0 would
        // dilute the material's weighted average). Opening-origin lines have no original posting —
        // NULL pointer + the material's current rate.
        const rmRef = await resolveLegRef(
          toTrimmedString(pol?.stock_ledger_id), rmRefMap, companyId, effectiveMaterialId, slocId,
        );

        movements.push(toMovement({
          documentNumber: docNumber, documentDate: today, postingDate: today,
          movementTypeCode: "P272", companyId, storageLocationId: slocId,
          materialId: effectiveMaterialId, quantity: rmLine.proportional_actual_qty, baseUomCode: baseUom, unitValue: rmRef.rate,
          stockTypeCode: "UNRESTRICTED", direction: "IN", reversalOfId: rmRef.docId,
          // Same batch tag the original Verify-time P261 issue carried (process_order.handlers.ts
          // stamps the SFG's own batch_number onto every RM/INT/PM ledger row it posts) -- purely
          // a traceability stamp (stock_snapshot always hardcodes batch_id IS NULL per CLAUDE.md,
          // so this never splits the balance), left null here by mistake since PR19 was first
          // built, which is why these ledger rows were invisible to "which batch" filtering.
          batchNumber: String(poData.batch_number ?? ""),
          matDoc,
        }, rmLine.process_order_line_id));
        lineInserts.push({
          line_type: rmLine.line_material_type, material_id: effectiveMaterialId, formulation_material_id: rmLine.material_id,
          included: true, qty: rmLine.proportional_actual_qty, uom_code: baseUom, movement_type_code: "P272", direction: "IN",
          storage_location_id: slocId, line_ref: rmLine.process_order_line_id, display_order: displayOrder,
        });
        displayOrder += 1;
      }
    } else {
      // SKU row
      const { data: pkOrder, error: pkErr } = await serviceRoleClient
        .schema("erp_production")
        .from("packing_order")
        .select("id, material_id, actual_qty_kg, status, process_order_id, num_packs, fill_qty_per_pack")
        .eq("id", packingOrderId as string)
        .maybeSingle();
      if (pkErr) throw new Error("PR19_CREATE_FAILED");
      if (!pkOrder || (pkOrder as JsonRecord).status !== "FINAL" || String((pkOrder as JsonRecord).process_order_id ?? "") !== processOrderId) {
        return prErr(req, ctx, "PR19_PACKING_ORDER_NOT_FOUND", 404, "Packing PO not found, not FINAL, or does not belong to this batch");
      }
      const pkData = pkOrder as JsonRecord;
      const packingActualQty = Number(pkData.actual_qty_kg ?? 0);
      if (!packingActualQty) return prErr(req, ctx, "PR19_CREATE_FAILED", 422, "Packing PO has no actual output to derive a ratio from");

      const { data: fgLine, error: fgLineErr } = await serviceRoleClient
        .schema("erp_production")
        .from("packing_order_line")
        .select("id, material_id, issue_sloc_id, stock_ledger_id, uom_code")
        .eq("packing_order_id", packingOrderId as string)
        .eq("line_type", "FG")
        .maybeSingle();
      if (fgLineErr) throw new Error("PR19_CREATE_FAILED");
      const fgLineData = fgLine as JsonRecord | null;
      const fgSlocId = toTrimmedString(fgLineData?.issue_sloc_id);
      if (!fgLineData || !fgSlocId) return prErr(req, ctx, "PR19_CREATE_FAILED", 422, "Packing PO FG line missing storage location");

      // §Q-reversal-2026-09-30 — re-verify server-side, packing_order_id-scoped (never
      // trust Page 2's number alone). See computeSkuAvailability's own header comment:
      // the old batch-wide ledger sum let this silently borrow a sibling Packing PO's
      // stock and "reverse" a fully-dispatched Packing PO -- confirmed live in prod.
      const { availableQty, dispatchedQty, foMappedQty, returnedQty, physicalQty } = await computeSkuAvailability(
        processOrderId, packingOrderId as string, String(pkData.material_id ?? ""), fgSlocId, packingActualQty,
        companyId, String(poData.batch_number ?? ""),
      );
      if (reverseQty > availableQty + 1e-6) {
        const reasons: string[] = [];
        if (dispatchedQty > 1e-6) reasons.push(`${dispatchedQty} already dispatched or on an active Delivery Order${returnedQty > 1e-6 ? `, ${returnedQty} of it returned by the customer` : ""}`);
        if (foMappedQty > 1e-6) reasons.push(`${foMappedQty} mapped to an FO`);
        reasons.push(`${physicalQty} currently in Unrestricted stock for this batch`);
        const reasonText = reasons.length > 0 ? ` (${reasons.join(", ")})` : "";
        return prErr(req, ctx, "PR19_REVERSE_QTY_EXCEEDS_AVAILABLE", 422,
          `Reverse qty exceeds available. Only ${availableQty} of this Packing PO's ${packingActualQty} is available for reversal${reasonText}.`);
      }

      selectedMaterialId = String(pkData.material_id ?? "");
      selectedStorageLocationId = fgSlocId;
      actualTotalOutput = packingActualQty;
      const sfgEquivalentQty = reverseQty;
      const ratioRm = sfgEquivalentQty / processOrderActualQty;
      const ratioPm = reverseQty / packingActualQty;
      reversalRatio = ratioPm;

      const { data: sfgLine, error: sfgLineErr } = await serviceRoleClient
        .schema("erp_production")
        .from("packing_order_line")
        .select("id, material_id, issue_sloc_id, stock_ledger_id, uom_code")
        .eq("packing_order_id", packingOrderId as string)
        .eq("line_type", "SFG")
        .maybeSingle();
      if (sfgLineErr) throw new Error("PR19_CREATE_FAILED");
      const sfgLineData = sfgLine as JsonRecord | null;
      const sfgLineSlocId = toTrimmedString(sfgLineData?.issue_sloc_id) || sfgSlocId;

      const materialMap = await getMaterialMapByIds(
        [selectedMaterialId, toTrimmedString(sfgLineData?.material_id) || String(poData.material_id ?? "")],
        "id, base_uom_code",
      );
      const fgBaseUom = String(materialMap.get(selectedMaterialId)?.base_uom_code ?? "KG");
      const sfgMaterialId = toTrimmedString(sfgLineData?.material_id) || String(poData.material_id ?? "");
      const sfgBaseUom = String(materialMap.get(sfgMaterialId)?.base_uom_code ?? "KG");

      // §104.9: an opening-origin FG batch (PR23) has no real FG/SFG postings — those line
      // stock_ledger_ids are NULL, so the pointers are NULL and values come from current rates.
      const fgLedgerId = toTrimmedString(fgLineData?.stock_ledger_id);
      const sfgLedgerId = toTrimmedString(sfgLineData?.stock_ledger_id);
      const [fgRefMap, sfgRefMap] = await Promise.all([
        resolveStockLedgerRefsByLedgerIds([fgLedgerId]),
        resolveStockLedgerRefsByLedgerIds([sfgLedgerId]),
      ]);
      const fgRef = await resolveLegRef(fgLedgerId, fgRefMap, companyId, selectedMaterialId, fgSlocId);
      const sfgRef = await resolveLegRef(sfgLedgerId, sfgRefMap, companyId, sfgMaterialId, sfgLineSlocId);

      // Step 1: SKU/FG P102 — dissolve reverse_qty out of F003. OUT: snapshot consumes at the
      // current rate; carry the FG's own booked rate (§104.8) for ledger value symmetry.
      movements.push(toMovement({
        documentNumber: docNumber, documentDate: today, postingDate: today,
        movementTypeCode: "P271", companyId, storageLocationId: fgSlocId,
        materialId: selectedMaterialId, quantity: reverseQty, baseUomCode: fgBaseUom, unitValue: fgRef.rate,
        stockTypeCode: "UNRESTRICTED", direction: "OUT", reversalOfId: fgRef.docId,
        batchNumber: String(poData.batch_number ?? ""),
        matDoc,
      }, "SKU_OUT"));
      lineInserts.push({
        line_type: "SKU", material_id: selectedMaterialId, formulation_material_id: null, included: true,
        qty: reverseQty, uom_code: fgBaseUom, movement_type_code: "P271", direction: "OUT",
        storage_location_id: fgSlocId, line_ref: "SKU_OUT", display_order: 1,
      });

      // Step 2: SFG P262 — reverses the original Packing-PO-Final P261, brings the SFG back
      // into existence at S003. IN: restore at the SFG's own booked rate (§104.8) so the
      // weighted average is not diluted toward zero.
      movements.push(toMovement({
        documentNumber: docNumber, documentDate: today, postingDate: today,
        movementTypeCode: "P272", companyId, storageLocationId: sfgLineSlocId,
        materialId: sfgMaterialId, quantity: sfgEquivalentQty, baseUomCode: sfgBaseUom, unitValue: sfgRef.rate,
        stockTypeCode: "UNRESTRICTED", direction: "IN", reversalOfId: sfgRef.docId,
        batchNumber: String(poData.batch_number ?? ""),
        matDoc,
      }, "SFG_IN"));
      lineInserts.push({
        line_type: "SFG", material_id: sfgMaterialId, formulation_material_id: null, included: true,
        qty: sfgEquivalentQty, uom_code: sfgBaseUom, movement_type_code: "P272", direction: "IN",
        storage_location_id: sfgLineSlocId, line_ref: "SFG_IN", display_order: 2,
      });

      // Step 3: SFG P261 again, immediately — this is the reversal's own
      // trace-down step into RM/INT, NOT the original packing consumption.
      // No reversalOfId: it's a fresh issue, net SFG balance across steps
      // 2+3 is unchanged but the ledger keeps two distinguishable entries.
      // Same SFG rate as Step 2 so the +q/-q pair nets to zero value as well as zero qty.
      movements.push(toMovement({
        documentNumber: docNumber, documentDate: today, postingDate: today,
        movementTypeCode: "P271", companyId, storageLocationId: sfgLineSlocId,
        materialId: sfgMaterialId, quantity: sfgEquivalentQty, baseUomCode: sfgBaseUom, unitValue: sfgRef.rate,
        stockTypeCode: "UNRESTRICTED", direction: "OUT", reversalOfId: null,
        batchNumber: String(poData.batch_number ?? ""),
        matDoc,
      }, "SFG_OUT2"));
      lineInserts.push({
        line_type: "SFG", material_id: sfgMaterialId, formulation_material_id: null, included: true,
        qty: sfgEquivalentQty, uom_code: sfgBaseUom, movement_type_code: "P271", direction: "OUT",
        storage_location_id: sfgLineSlocId, line_ref: "SFG_OUT2", display_order: 3,
      });

      // Step 4: RM/INT P262, proportional (from the original Process PO
      // batch's own Actual RM Ratio, ratioRm — batch-wide, not this one PO).
      rmIntLines = await buildRmIntPreview(processOrderId, ratioRm);
      const { data: polRows, error: polErr } = await serviceRoleClient
        .schema("erp_production")
        .from("process_order_line")
        .select("id, material_id, actual_material_id, issue_sloc_id, stock_ledger_id")
        .in("id", rmIntLines.map((l) => l.process_order_line_id));
      if (polErr) throw new Error("PR19_CREATE_FAILED");
      const polMap = new Map(((polRows ?? []) as JsonRecord[]).map((row) => [String(row.id), row]));
      const rmMaterialMap = await getMaterialMapByIds(rmIntLines.map((l) => l.material_id), "id, base_uom_code");
      const rmRefMap = await resolveStockLedgerRefsByLedgerIds(
        [...polMap.values()].map((row) => toTrimmedString(row.stock_ledger_id)),
      );

      let displayOrder = 4;
      for (const rmLine of rmIntLines) {
        if (rmLine.proportional_actual_qty <= 0) continue;
        const pol = polMap.get(rmLine.process_order_line_id);
        const slocId = toTrimmedString(pol?.issue_sloc_id);
        if (!slocId) throw new Error("PR19_LINE_SLOC_REQUIRED");
        const effectiveMaterialId = toTrimmedString(pol?.actual_material_id) || rmLine.material_id;
        const baseUom = String(rmMaterialMap.get(effectiveMaterialId)?.base_uom_code ?? "KG");
        // §104.8 / §104.9: original issue rate, or current rate for opening-origin lines
        // (IN reversal at 0 dilutes the WAC).
        const rmRef = await resolveLegRef(
          toTrimmedString(pol?.stock_ledger_id), rmRefMap, companyId, effectiveMaterialId, slocId,
        );

        movements.push(toMovement({
          documentNumber: docNumber, documentDate: today, postingDate: today,
          movementTypeCode: "P272", companyId, storageLocationId: slocId,
          materialId: effectiveMaterialId, quantity: rmLine.proportional_actual_qty, baseUomCode: baseUom, unitValue: rmRef.rate,
          stockTypeCode: "UNRESTRICTED", direction: "IN", reversalOfId: rmRef.docId,
          // Same batch tag Verify's own P261 issue carries on RM/INT lines -- traceability only.
          batchNumber: String(poData.batch_number ?? ""),
          matDoc,
        }, rmLine.process_order_line_id));
        lineInserts.push({
          line_type: rmLine.line_material_type, material_id: effectiveMaterialId, formulation_material_id: rmLine.material_id,
          included: true, qty: rmLine.proportional_actual_qty, uom_code: baseUom, movement_type_code: "P272", direction: "IN",
          storage_location_id: slocId, line_ref: rmLine.process_order_line_id, display_order: displayOrder,
        });
        displayOrder += 1;
      }

      // Step 5: PM P262, checkbox-checked lines only, proportional to ratioPm
      // (this specific Packing PO's own actual output). Excluded lines get
      // no movement — logged for audit with included=false.
      const { data: pmLines, error: pmErr } = await serviceRoleClient
        .schema("erp_production")
        .from("packing_order_line")
        .select("id, material_id, actual_material_id, total_qty, actual_qty, issue_sloc_id, stock_ledger_id")
        .eq("packing_order_id", packingOrderId as string)
        .eq("line_type", "PM");
      if (pmErr) throw new Error("PR19_CREATE_FAILED");
      const pmRefMap = await resolveStockLedgerRefsByLedgerIds(
        ((pmLines ?? []) as JsonRecord[]).map((row) => toTrimmedString(row.stock_ledger_id)),
      );
      const pmMaterialIds = ((pmLines ?? []) as JsonRecord[]).flatMap((row) => [
        toTrimmedString(row.actual_material_id) || String(row.material_id ?? ""),
      ]);
      const pmMaterialMap = await getMaterialMapByIds(pmMaterialIds, "id, base_uom_code");
      const pmBaseQtyMap = await resolvePmLineBaseQtyMap(packingOrderId as string, (pmLines ?? []) as JsonRecord[]);
      const pmUomByLineId = new Map(((pmLines ?? []) as JsonRecord[]).map((row) => {
        const effectiveId = toTrimmedString(row.actual_material_id) || String(row.material_id ?? "");
        return [String(row.id), String(pmMaterialMap.get(effectiveId)?.base_uom_code ?? "")] as const;
      }));
      const pmPlan = await buildPmReversalPlan({
        packingOrderId: packingOrderId as string, numPacks: pkData.num_packs, fillQtyPerPack: pkData.fill_qty_per_pack,
        outputQty: packingActualQty, reverseQty, pmLines: (pmLines ?? []) as JsonRecord[], pmBaseQtyMap, uomByLineId: pmUomByLineId,
      });
      const pmPlanByLineId = new Map(pmPlan.lines.map((l) => [l.line_id, l]));
      // Validate every user-supplied PM quantity BEFORE anything is posted.
      for (const [lineId, qty] of pmLineQuantities) {
        const plan = pmPlanByLineId.get(lineId);
        if (!plan) return prErr(req, ctx, "PR19_PM_LINE_NOT_FOUND", 404, "A PM quantity was supplied for a line that does not belong to this Packing PO.");
        if (plan.is_discrete && Math.abs(qty - Math.round(qty)) > 1e-6) {
          return prErr(req, ctx, "PR19_PM_QTY_NOT_WHOLE", 422, "Packaging that is counted (barrels, labels...) can only be returned in whole numbers.");
        }
        if (qty > plan.max_qty + 1e-6) {
          return prErr(req, ctx, "PR19_PM_QTY_EXCEEDS_RETURNABLE", 422, `Only ${plan.max_qty} of this packaging line can still be returned (the rest was already returned or was never used).`);
        }
      }

      for (const pmLine of (pmLines ?? []) as JsonRecord[]) {
        const pmLineId = String(pmLine.id);
        const proportionalQty = pmLineQuantities.has(pmLineId)
          ? (pmLineQuantities.get(pmLineId) as number)
          : (pmPlanByLineId.get(pmLineId)?.default_qty ?? 0);
        const effectiveMaterialId = toTrimmedString(pmLine.actual_material_id) || String(pmLine.material_id ?? "");
        const included = !pmLineExclusions.has(pmLineId);

        if (!included || proportionalQty <= 0) {
          lineInserts.push({
            line_type: "PM", material_id: effectiveMaterialId, formulation_material_id: String(pmLine.material_id ?? ""),
            included: false, qty: proportionalQty, uom_code: String(pmMaterialMap.get(effectiveMaterialId)?.base_uom_code ?? "KG"),
            movement_type_code: null, direction: null, storage_location_id: toTrimmedString(pmLine.issue_sloc_id) || null,
            line_ref: null, display_order: displayOrder,
          });
          displayOrder += 1;
          continue;
        }

        const slocId = toTrimmedString(pmLine.issue_sloc_id);
        if (!slocId) throw new Error("PR19_LINE_SLOC_REQUIRED");
        const baseUom = String(pmMaterialMap.get(effectiveMaterialId)?.base_uom_code ?? "KG");
        // §104.8 / §104.9: original issue rate, or current rate for opening-origin PM lines
        // (IN reversal at 0 dilutes the WAC).
        const pmRef = await resolveLegRef(
          toTrimmedString(pmLine.stock_ledger_id), pmRefMap, companyId, effectiveMaterialId, slocId,
        );

        movements.push(toMovement({
          documentNumber: docNumber, documentDate: today, postingDate: today,
          movementTypeCode: "P272", companyId, storageLocationId: slocId,
          materialId: effectiveMaterialId, quantity: proportionalQty, baseUomCode: baseUom, unitValue: pmRef.rate,
          stockTypeCode: "UNRESTRICTED", direction: "IN", reversalOfId: pmRef.docId,
          batchNumber: null,
          matDoc,
        }, pmLineId));
        lineInserts.push({
          line_type: "PM", material_id: effectiveMaterialId, formulation_material_id: String(pmLine.material_id ?? ""),
          included: true, qty: proportionalQty, uom_code: baseUom, movement_type_code: "P272", direction: "IN",
          storage_location_id: slocId, line_ref: pmLineId, display_order: displayOrder,
        });
        displayOrder += 1;
      }
    }

    // §106 Phase 3 (§106.6) — Reco/Costing credit rows. The Stock layer was unwound above
    // (as `movements`); the Costing layer must be unwound too, or SUM()-based AP reco would
    // still bill the full original consumption. Written as NEGATIVE (credit) RM/INT rows
    // tagged source_txn_type='PARTIAL_REVERSAL', under their own Reco document, referencing
    // this PARTIAL_REV business number. Net costing = SUM() then reconciles production minus
    // reversals. Mirrors the original PRODUCTION rows' denormalised header (COID-style flat
    // table). Reuses `rmIntLines` from the branch above (already built at the correct ratio)
    // instead of calling buildRmIntPreview a second time.
    const recoCreditRows = rmIntLines
      .filter((line) => line.proportional_actual_qty > 0)
      .map((line) => ({
        company_id: companyId,
        po_number: String(poData.po_number ?? ""),
        batch_number: String(poData.batch_number ?? ""),
        po_type: String(poData.po_type ?? ""),
        prodshade_material_id: String(poData.material_id ?? ""),
        machine_id: poData.machine_id ?? null,
        process_order_id: processOrderId,
        process_order_line_id: line.process_order_line_id,
        material_id: line.material_id,
        line_material_type: line.line_material_type,
        standard_qty: -line.proportional_standard_qty,
        actual_qty: -line.proportional_actual_qty,
        approved_status: line.approved_status,
        ap_approved_qty: -line.proportional_ap_approved_qty,
        variance_qty: -line.proportional_variance_qty,
        storage_location_id: line.storage_location_id,
        reco_document_number: recoDoc.docNumber,
        reco_document_year: recoDoc.docYear,
        source_txn_type: "PARTIAL_REVERSAL",
        reference_document_number: docNumber,
        reference_document_type: "PARTIAL_REV",
        last_updated_by: postedBy,
      }));

    // §Q1-2026-09-29 (business owner, SAP comparison, table item #7) — PR19 posts real
    // stock movements (P102/P262/P261) just like Verify/COR6, so it must be blocked
    // under an active PID too. Checked here against every combo the whole request is
    // about to post (both SFG and SKU branches funnel into this same `movements` array),
    // right before the single transactional post — no partial-post risk either way.
    //
    // Batch-precise for the SFG/FG legs (SFG_OUT/SFG_IN/SFG_OUT2/SKU_OUT — the fixed
    // line_ref strings both branches above use for these), same reasoning as Verify/COR6's
    // own SFG check: MI04/MI05's Batch Number is a fixed identity for these, mirroring
    // physical_inventory_block's own stored batch_number. The RM/INT (process_order_line_id
    // refs) and PM (packing_order_line_id refs) legs carry a batch tag on their OWN ledger
    // posting for traceability only — that is NOT the same thing as how the PID itself
    // registered them (always blended/batch-less), so they deliberately get no batchNumber
    // key here, same as every other RM/PM/INT check in this codebase.
    const SFG_FG_LEG_REFS = new Set(["SFG_OUT", "SFG_IN", "SFG_OUT2", "SKU_OUT"]);
    const pr19BlockedCombo = await findFirstPhysicalInventoryBlock(
      String(poData.company_id),
      movements.map((m) => {
        const isSfgFgLeg = SFG_FG_LEG_REFS.has(String(m.line_ref));
        return {
          materialId: String(m.material_id ?? ""),
          storageLocationId: String(m.storage_location_id ?? ""),
          stockType: String(m.stock_type_code ?? ""),
          ...(isSfgFgLeg ? { batchNumber: toTrimmedString(poData.batch_number) || null } : {}),
        };
      }),
    );
    if (pr19BlockedCombo) {
      return prErr(req, ctx, "PR19_PI_BLOCKED", 409, "One or more materials/locations in this reversal are under an active Physical Inventory count for this batch — reversal is blocked until the PID is posted or cancelled.");
    }

    // §8D / feasibility §107.8 — every movement above plus the header/line/reco writes
    // now go through ONE transactional RPC (erp_production.complete_partial_batch_reversal,
    // registered against reference_document_type='PARTIAL_REV'). A pre-generated id lets
    // the completion function insert the header row with a known id up front.
    const reversalId = crypto.randomUUID();
    await postDocument({
      referenceDocumentId: reversalId,
      movements,
      postedBy,
      context: {
        header: {
          id: reversalId,
          company_id: companyId,
          document_number: docNumber,
          po_type: String(poData.po_type ?? ""),
          prodshade_material_id: String(poData.material_id ?? ""),
          source_batch_number: String(poData.batch_number ?? ""),
          source_process_order_id: processOrderId,
          selected_row_type: rowType,
          selected_material_id: selectedMaterialId,
          selected_storage_location_id: selectedStorageLocationId,
          selected_packing_order_id: rowType === "SKU" ? packingOrderId : null,
          reverse_qty: reverseQty,
          actual_total_output: actualTotalOutput,
          reversal_ratio: reversalRatio,
          salvage_batch_number: salvageBatchNumber,
          salvage_process_order_id: salvageProcessOrderId,
          created_by: postedBy,
        },
        lines: lineInserts,
        reco_rows: recoCreditRows,
      },
    });

    return okResponse({
      data: {
        id: reversalId,
        document_number: docNumber,
        row_type: rowType,
        reverse_qty: reverseQty,
        reversal_ratio: reversalRatio,
        line_count: lineInserts.length,
      },
    }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PR19_CREATE_FAILED";
    return prErr(req, ctx, code,
      code === "PR19_INVALID" ? 400
        : (code === "PR19_REVERSE_QTY_EXCEEDS_AVAILABLE" || code === "PR19_SALVAGE_BATCH_INVALID" || code.startsWith("PR19_PM_QTY")) ? 422
        : code.endsWith("_NOT_FOUND") ? 404
        : 500,
      "Partial batch reversal failed");
  }
}

// GET /api/production/partial-reversals?company_id=&po_type=&prodshade_material_id=&batch_number=
// PR20 — collapsed list (CSN-tracker style). Filters optional; company_id
// required for scoping.
export async function listPartialBatchReversalsHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    assertProdReadRole(ctx);
    const url = new URL(req.url);
    const companyId = toTrimmedString(url.searchParams.get("company_id") ?? "");
    const poType = toUpperTrimmedString(url.searchParams.get("po_type") ?? "");
    const prodshadeMaterialId = toTrimmedString(url.searchParams.get("prodshade_material_id") ?? "");
    const batchNumber = toTrimmedString(url.searchParams.get("batch_number") ?? "");
    if (!companyId) return prErr(req, ctx, "PR20_INVALID", 400, "company_id required");
    await assertPartialReversalCompanyScope(ctx, companyId);

    let query = serviceRoleClient
      .schema("erp_production")
      .from("partial_batch_reversal")
      .select(
        "id, document_number, po_type, prodshade_material_id, source_batch_number, source_process_order_id, " +
        "selected_row_type, selected_material_id, selected_storage_location_id, selected_packing_order_id, " +
        "reverse_qty, actual_total_output, reversal_ratio, salvage_batch_number, salvage_process_order_id, " +
        "status, created_by, created_at",
      )
      .eq("company_id", companyId)
      .order("created_at", { ascending: false });
    if (VALID_PO_TYPES.has(poType)) query = query.eq("po_type", poType);
    if (prodshadeMaterialId) query = query.eq("prodshade_material_id", prodshadeMaterialId);
    if (batchNumber) query = query.eq("source_batch_number", batchNumber);

    const { data, error } = await query;
    if (error) {
      console.error("[partial_reversal.listPartialBatchReversalsHandler] query failed:", JSON.stringify(error));
      throw new Error("PR20_LIST_FAILED");
    }
    const rows = (data ?? []) as JsonRecord[];

    const materialIds = rows.flatMap((r) => [String(r.prodshade_material_id ?? ""), String(r.selected_material_id ?? "")]);
    const slocIds = rows.map((r) => String(r.selected_storage_location_id ?? ""));
    const poIds = rows.map((r) => String(r.selected_packing_order_id ?? "")).filter(Boolean);
    const userIds = rows.map((r) => String(r.created_by ?? "")).filter(Boolean);

    const [materialMap, slocMap, packingOrderMap, userDisplayMap] = await Promise.all([
      getMaterialMapByIds(materialIds, "id, pace_code, material_name, external_code, shade_code"),
      getStorageLocationMapByIds(slocIds),
      poIds.length > 0
        ? serviceRoleClient.schema("erp_production").from("packing_order").select("id, po_number").in("id", poIds)
          .then(({ data: d }) => new Map(((d ?? []) as JsonRecord[]).map((r) => [String(r.id), r])))
        : Promise.resolve(new Map<string, JsonRecord>()),
      resolveUserDisplayNames(userIds),
    ]);

    const data_ = rows.map((r) => ({
      ...r,
      prodshade_material: materialMap.get(String(r.prodshade_material_id ?? "")) ?? null,
      selected_material: materialMap.get(String(r.selected_material_id ?? "")) ?? null,
      selected_storage_location: slocMap.get(String(r.selected_storage_location_id ?? "")) ?? null,
      selected_packing_order: packingOrderMap.get(String(r.selected_packing_order_id ?? "")) ?? null,
      created_by_display: userDisplayMap.get(String(r.created_by ?? "")) ?? null,
    }));

    return okResponse({ data: data_ }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PR20_LIST_FAILED";
    return prErr(req, ctx, code, code === "PR20_INVALID" ? 400 : (code === "PR19_SCOPE_VIOLATION" ? 403 : 500), "Partial reversal list failed");
  }
}

// GET /api/production/partial-reversals/:id
// PR20 — expanded row detail: full granular line-level breakdown.
export async function getPartialBatchReversalHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    assertProdReadRole(ctx);
    const id = getIdFromPath(req);
    if (!id) return prErr(req, ctx, "PR20_INVALID", 400, "id required");

    const { data: header, error: headerErr } = await serviceRoleClient
      .schema("erp_production")
      .from("partial_batch_reversal")
      .select(
        "id, company_id, document_number, po_type, prodshade_material_id, source_batch_number, source_process_order_id, " +
        "selected_row_type, selected_material_id, selected_storage_location_id, selected_packing_order_id, " +
        "reverse_qty, actual_total_output, reversal_ratio, salvage_batch_number, salvage_process_order_id, " +
        "status, created_by, created_at",
      )
      .eq("id", id)
      .maybeSingle();
    if (headerErr) throw new Error("PR20_DETAIL_FAILED");
    if (!header) return prErr(req, ctx, "PR20_NOT_FOUND", 404, "Partial batch reversal not found");
    const headerData = header as JsonRecord;
    await assertPartialReversalCompanyScope(ctx, String(headerData.company_id ?? ""));

    const { data: lines, error: linesErr } = await serviceRoleClient
      .schema("erp_production")
      .from("partial_batch_reversal_line")
      .select("id, line_type, material_id, formulation_material_id, included, qty, uom_code, movement_type_code, direction, storage_location_id, stock_ledger_id, display_order")
      .eq("reversal_id", id)
      .order("display_order", { ascending: true });
    if (linesErr) throw new Error("PR20_DETAIL_FAILED");
    const lineRows = (lines ?? []) as JsonRecord[];

    const materialIds = [
      String(headerData.prodshade_material_id ?? ""), String(headerData.selected_material_id ?? ""),
      ...lineRows.flatMap((l) => [String(l.material_id ?? ""), String(l.formulation_material_id ?? "")]),
    ];
    const slocIds = [String(headerData.selected_storage_location_id ?? ""), ...lineRows.map((l) => String(l.storage_location_id ?? ""))];
    const packingOrderId = toTrimmedString(headerData.selected_packing_order_id);
    const salvageProcessOrderId = toTrimmedString(headerData.salvage_process_order_id);
    const creatorId = toTrimmedString(headerData.created_by);

    const [materialMap, slocMap, packingOrderMap, salvageMap, userDisplayMap, sourcePo] = await Promise.all([
      getMaterialMapByIds(materialIds, "id, pace_code, material_name, external_code, shade_code, base_uom_code"),
      getStorageLocationMapByIds(slocIds),
      packingOrderId
        ? serviceRoleClient.schema("erp_production").from("packing_order").select("id, po_number").eq("id", packingOrderId).maybeSingle()
          .then(({ data: d }) => (d as JsonRecord | null))
        : Promise.resolve(null),
      salvageProcessOrderId
        ? serviceRoleClient.schema("erp_production").from("process_order").select("id, po_number, batch_number").eq("id", salvageProcessOrderId).maybeSingle()
          .then(({ data: d }) => (d as JsonRecord | null))
        : Promise.resolve(null),
      resolveUserDisplayNames(creatorId ? [creatorId] : []),
      serviceRoleClient.schema("erp_production").from("process_order").select("id, po_number, batch_number")
        .eq("id", String(headerData.source_process_order_id ?? "")).maybeSingle()
        .then(({ data: d }) => (d as JsonRecord | null)),
    ]);

    return okResponse({
      data: {
        ...headerData,
        prodshade_material: materialMap.get(String(headerData.prodshade_material_id ?? "")) ?? null,
        selected_material: materialMap.get(String(headerData.selected_material_id ?? "")) ?? null,
        selected_storage_location: slocMap.get(String(headerData.selected_storage_location_id ?? "")) ?? null,
        selected_packing_order: packingOrderMap,
        salvage_process_order: salvageMap,
        source_process_order: sourcePo,
        created_by_display: creatorId ? userDisplayMap.get(creatorId) ?? null : null,
        lines: lineRows.map((l) => ({
          ...l,
          material: materialMap.get(String(l.material_id ?? "")) ?? null,
          formulation_material: l.formulation_material_id ? materialMap.get(String(l.formulation_material_id ?? "")) ?? null : null,
          storage_location: l.storage_location_id ? slocMap.get(String(l.storage_location_id ?? "")) ?? null : null,
        })),
      },
    }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PR20_DETAIL_FAILED";
    return prErr(req, ctx, code, code === "PR20_INVALID" ? 400 : (code === "PR20_NOT_FOUND" ? 404 : (code === "PR19_SCOPE_VIOLATION" ? 403 : 500)), "Partial reversal detail failed");
  }
}
