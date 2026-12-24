/*
 * File-ID: 27.FE-PR24-BE
 * File-Path: supabase/functions/api/_core/production/order_information_system.handlers.ts
 * Gate: 27
 * Phase: 27
 * Domain: PRODUCTION
 * Purpose: PR24 "Order Information System" — SAP COOIS-equivalent selection screen + full
 *          transaction ledger report for Process/Packing Orders. See feasibility doc §122.
 * Authority: Backend
 */

import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { okResponse, errorResponse } from "../response.ts";
import type { ProdHandlerContext } from "./production.shared.ts";
import { assertProdReadRole, toTrimmedString, toUpperTrimmedString } from "./production.shared.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { fetchAllRows } from "../../_shared/fetchAllRows.ts";

type JsonRecord = Record<string, unknown>;

const MAX_DATE_RANGE_DAYS = 365;
const MAX_ORDERS_MATCHED = 200;

export function oisErr(req: Request, ctx: ProdHandlerContext, code: string, status: number, msg: string): Response {
  return errorResponse(code, msg, ctx.request_id, "NONE", status, {}, req);
}

export function parseMultiValueParams(url: URL, pluralKey: string, singularKey?: string): string[] {
  const collected = [
    ...url.searchParams.getAll(pluralKey),
    singularKey ? url.searchParams.get(singularKey) ?? "" : "",
  ];
  return [...new Set(
    collected
      .flatMap((entry) => String(entry ?? "").split(","))
      .map((entry) => toTrimmedString(entry))
      .filter(Boolean),
  )];
}

export function parseIsoDate(value: string): Date | null {
  if (!value) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

// §122.5 — no rank gate, company-boundary only. Mirrors listProcessOrders/listPackingOrders'
// own scoping (§112) — returns null for SA/GA/admin-bypass (no filter), otherwise the
// caller's real erp_map.user_companies list. A requested company outside that list is
// silently dropped, never a 403 here — the caller-facing "no leak" behavior for PO Number
// lookups depends on this never revealing which companies exist vs which the user can see.
export async function resolveAllowedCompanyIds(ctx: ProdHandlerContext): Promise<string[] | null> {
  if (ctx.context.isAdmin === true || ctx.roleCode === "SA" || ctx.roleCode === "GA") {
    return null;
  }
  const { data, error } = await serviceRoleClient
    .schema("erp_map")
    .from("user_companies")
    .select("company_id")
    .eq("auth_user_id", ctx.auth_user_id);
  if (error) {
    console.error("[order_information_system.getReport] user_companies query failed:", JSON.stringify(error));
    throw new Error("PROD_OIS_SCOPE_FAILED");
  }
  return [...new Set(((data ?? []) as JsonRecord[]).map((row) => String(row.company_id ?? "")).filter(Boolean))];
}

export function scopeCompanyIds(allowed: string[] | null, requested: string[]): string[] | null {
  if (!allowed) return requested.length > 0 ? requested : null; // SA/GA: unfiltered unless caller narrowed it themselves
  if (requested.length === 0) return allowed;
  const scoped = requested.filter((id) => allowed.includes(id));
  return scoped; // deliberately NOT throwing on a denied id — see resolveAllowedCompanyIds' no-leak note
}

type PostingScopedOrderIds = {
  processOrderIds: string[];
  packingOrderIds: string[];
};

/**
 * PR24 is a posting-date report. Resolve its candidate orders from the
 * movements in the selected period before applying the normal PO filters.
 * Selecting the newest created POs first is incorrect for a historical date
 * range: an August report can otherwise only see September/October orders.
 */
async function resolvePostingScopedOrderIds(
  companyIds: string[] | null,
  dateFrom: string,
  dateTo: string,
): Promise<PostingScopedOrderIds> {
  const pageSize = 1000;
  // Previously this paged through EVERY stock_ledger row of the period (all
  // companies, every RM/PM line) just to read stock_document_id / batch_number,
  // then re-resolved those thousands of document ids. Now: (a) only the
  // PROC_PO / PACK_PO-tagged stock_document headers of the period (one row per
  // posting event, reference id already on the row), and (b) only the ledger
  // rows that actually carry a batch_number (the PID/other-tag branch below).
  // Both scans run in parallel.
  const fetchPaged = async (
    build: (offset: number) => PromiseLike<{ data: unknown; error: unknown }>,
  ): Promise<JsonRecord[]> => {
    const rows: JsonRecord[] = [];
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await build(offset);
      if (error) throw new Error("PROD_OIS_LEDGER_FETCH_FAILED");
      const page = (data ?? []) as JsonRecord[];
      rows.push(...page);
      if (page.length < pageSize) break;
    }
    return rows;
  };

  const [documents, batchLedgerKeys] = await Promise.all([
    fetchPaged((offset) => {
      let query = serviceRoleClient.schema("erp_inventory").from("stock_document")
        .select("reference_document_type, reference_document_id, company_id")
        .in("reference_document_type", ["PROC_PO", "PACK_PO"])
        .gte("posting_date", dateFrom)
        .lte("posting_date", dateTo)
        .order("posting_date", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + pageSize - 1);
      if (companyIds) query = query.in("company_id", companyIds);
      return query;
    }),
    fetchPaged((offset) => {
      let query = serviceRoleClient.schema("erp_inventory").from("stock_ledger")
        .select("batch_number, company_id")
        .not("batch_number", "is", null)
        .gte("posting_date", dateFrom)
        .lte("posting_date", dateTo)
        .order("posting_date", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + pageSize - 1);
      if (companyIds) query = query.in("company_id", companyIds);
      return query;
    }),
  ]);

  const batchNumbers = [...new Set(
    batchLedgerKeys.map((row) => toTrimmedString(row.batch_number)).filter(Boolean),
  )];
  const ledgerCompanyIds = [...new Set(
    [...documents, ...batchLedgerKeys].map((row) => toTrimmedString(row.company_id)).filter(Boolean),
  )];
  const effectiveCompanyIds = companyIds ?? ledgerCompanyIds;

  const processOrderIds = new Set<string>();
  const packingOrderIds = new Set<string>();
  for (const document of documents) {
    const id = toTrimmedString(document.reference_document_id);
    if (!id) continue;
    if (toUpperTrimmedString(document.reference_document_type) === "PROC_PO") processOrderIds.add(id);
    if (toUpperTrimmedString(document.reference_document_type) === "PACK_PO") packingOrderIds.add(id);
  }

  // PID and other linked movements can be tagged to another document type but
  // still carry the Process PO batch. Include their owning process/packing POs.
  if (batchNumbers.length > 0) {
    const batchProcessRows = await fetchInChunks<JsonRecord>(batchNumbers, (batchChunk) => {
      let query = serviceRoleClient.schema("erp_production").from("process_order")
        .select("id")
        .in("batch_number", batchChunk);
      if (effectiveCompanyIds.length > 0) query = query.in("company_id", effectiveCompanyIds);
      return query;
    }).catch(() => { throw new Error("PROD_OIS_LOOKUP_FAILED"); });
    for (const row of batchProcessRows) processOrderIds.add(String(row.id));
  }

  // A Process-tab report with linked packing must include parents of directly
  // posted Packing POs; the Packing tab needs POs belonging to a batch-matched
  // Process PO as well.
  if (packingOrderIds.size > 0) {
    const directPackingRows = await fetchInChunks<JsonRecord>([...packingOrderIds], (idChunk) =>
      serviceRoleClient.schema("erp_production").from("packing_order")
        .select("process_order_id")
        .in("id", idChunk),
    ).catch(() => { throw new Error("PROD_OIS_LOOKUP_FAILED"); });
    for (const row of directPackingRows) {
      const processOrderId = toTrimmedString(row.process_order_id);
      if (processOrderId) processOrderIds.add(processOrderId);
    }
  }
  if (processOrderIds.size > 0) {
    const linkedPackingRows = await fetchInChunks<JsonRecord>([...processOrderIds], (idChunk) =>
      serviceRoleClient.schema("erp_production").from("packing_order")
        .select("id")
        .in("process_order_id", idChunk),
    ).catch(() => { throw new Error("PROD_OIS_LOOKUP_FAILED"); });
    for (const row of linkedPackingRows) packingOrderIds.add(String(row.id));
  }

  return { processOrderIds: [...processOrderIds], packingOrderIds: [...packingOrderIds] };
}

// GET /api/production/order-information-system/stroke-options?company_id=
// PR24's own Stroke filter list. The page used to call the Stroke Master list API for this, which needs
// PROD_STROKE_MASTER:VIEW (a Production/QA resource) -- so every PR24 user outside those departments got a
// 403 on page load. PR24 is open to everyone (PROD_ORDER_INFO_SYSTEM:VIEW), and the filter only needs
// each APPROVED stroke's id and number, so it gets its own endpoint under its own resource, scoped to the
// caller's own companies exactly like the report itself.
export async function listOisStrokeOptionsHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    assertProdReadRole(ctx);
    const url = new URL(req.url);
    const requestedCompanyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const allowedCompanyIds = await resolveAllowedCompanyIds(ctx);
    const companyIds = scopeCompanyIds(allowedCompanyIds, requestedCompanyIds);
    // A company the caller does not have (or none asked for, by SA/GA) resolves to "nothing", never "all".
    if (!companyIds || companyIds.length === 0) return okResponse({ data: [] }, ctx.request_id, req);

    const rows = await fetchAllRows<JsonRecord>((from, to) => serviceRoleClient
      .schema("erp_production").from("stroke_master")
      .select("id, stroke_number")
      .eq("status", "APPROVED")
      .in("company_id", companyIds)
      .order("stroke_number", { ascending: true }).order("id", { ascending: true })
      .range(from, to));
    return okResponse({ data: rows }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PROD_OIS_STROKE_OPTIONS_FAILED";
    return oisErr(req, ctx, code, 500, "Stroke options failed");
  }
}

// GET /api/production/order-information-system
export async function getOrderInformationReportHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    assertProdReadRole(ctx);
    const url = new URL(req.url);

    const poNumber = toTrimmedString(url.searchParams.get("po_number"));
    const tab = toUpperTrimmedString(url.searchParams.get("tab")) === "PACKING" ? "PACKING" : "PROCESS";
    const requestedCompanyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const orderType = toUpperTrimmedString(url.searchParams.get("order_type"));
    const materialId = toTrimmedString(url.searchParams.get("material_id"));
    const batchNumber = toTrimmedString(url.searchParams.get("batch_number"));
    const machineId = toTrimmedString(url.searchParams.get("machine_id"));
    const segmentCode = toUpperTrimmedString(url.searchParams.get("segment_code"));
    const strokeMasterId = toTrimmedString(url.searchParams.get("stroke_master_id"));
    const statuses = parseMultiValueParams(url, "statuses", "status").map((s) => s.toUpperCase());
    const hasDeviationOnly = toTrimmedString(url.searchParams.get("has_unapproved_deviation")) === "true";
    const showLinkedPacking = toTrimmedString(url.searchParams.get("show_linked_packing")) === "true";
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));

    const allowedCompanyIds = await resolveAllowedCompanyIds(ctx);
    const companyIds = scopeCompanyIds(allowedCompanyIds, requestedCompanyIds);
    // Empty (not null) means: caller explicitly asked for companies they don't have —
    // resolve to "definitely nothing" rather than accidentally falling through to "all".
    if (companyIds !== null && companyIds.length === 0 && requestedCompanyIds.length > 0) {
      return okResponse({ data: [], meta: { order_count: 0, movement_count: 0 } }, ctx.request_id, req);
    }

    const bypassDateRange = Boolean(poNumber);
    if (!bypassDateRange) {
      if (!dateFrom || !dateTo) {
        return oisErr(req, ctx, "PROD_OIS_DATE_RANGE_REQUIRED", 400, "Posting date range is required unless a PO Number is given.");
      }
      const from = parseIsoDate(dateFrom);
      const to = parseIsoDate(dateTo);
      if (!from || !to || to.getTime() < from.getTime()) {
        return oisErr(req, ctx, "PROD_OIS_DATE_RANGE_INVALID", 400, "date_from/date_to are invalid.");
      }
      const diffDays = Math.floor((to.getTime() - from.getTime()) / 86400000);
      if (diffDays > MAX_DATE_RANGE_DAYS) {
        return oisErr(req, ctx, "PROD_OIS_DATE_RANGE_TOO_WIDE", 400, "Date range cannot exceed 365 days.");
      }
    }

    const postingScopedOrderIds = bypassDateRange
      ? null
      : await resolvePostingScopedOrderIds(companyIds, dateFrom, dateTo);

    // ── Step 1: resolve which Process/Packing Orders are in scope ─────────────────────────
    let processOrders: JsonRecord[] = [];
    let packingOrdersDirect: JsonRecord[] = []; // only populated by a direct PACK_PO po_number lookup

    if (poNumber) {
      const isPackingNumber = poNumber.startsWith("94");
      if (isPackingNumber || tab === "PACKING") {
        let pq = serviceRoleClient.schema("erp_production").from("packing_order")
          .select("id, company_id, po_number, po_type, process_order_id, batch_number, status, num_packs, fill_qty_per_pack")
          .eq("po_number", poNumber);
        if (companyIds) pq = pq.in("company_id", companyIds);
        const { data, error } = await pq;
        if (error) throw new Error("PROD_OIS_LOOKUP_FAILED");
        packingOrdersDirect = (data ?? []) as JsonRecord[];
        const processOrderIds = [...new Set(packingOrdersDirect.map((r) => String(r.process_order_id ?? "")).filter(Boolean))];
        if (processOrderIds.length > 0) {
          const { data: parents, error: parentErr } = await serviceRoleClient
            .schema("erp_production").from("process_order")
            .select("id, company_id, po_number, po_type, batch_number, status, stroke_master_id, machine_id")
            .in("id", processOrderIds);
          if (parentErr) throw new Error("PROD_OIS_LOOKUP_FAILED");
          processOrders = (parents ?? []) as JsonRecord[];
        }
      } else {
        let pq = serviceRoleClient.schema("erp_production").from("process_order")
          .select("id, company_id, po_number, po_type, batch_number, status, stroke_master_id, machine_id")
          .eq("po_number", poNumber);
        if (companyIds) pq = pq.in("company_id", companyIds);
        const { data, error } = await pq;
        if (error) throw new Error("PROD_OIS_LOOKUP_FAILED");
        processOrders = (data ?? []) as JsonRecord[];
      }
    } else if (tab === "PROCESS") {
      if (!postingScopedOrderIds?.processOrderIds.length) {
        return okResponse({ data: [], meta: { order_count: 0, movement_count: 0 } }, ctx.request_id, req);
      }
      // §8E: the id list is every PO with a posting in the period -- unbounded, so it must be
      // chunked (one giant .in() overflowed the request URL -> PROD_OIS_LOOKUP_FAILED). Pages
      // are ordered by id (stable for .range()); newest-first + the cap are applied in memory.
      let rows: JsonRecord[];
      try {
        rows = await fetchInChunks<JsonRecord>(postingScopedOrderIds.processOrderIds, (idChunk) => {
          let pq = serviceRoleClient.schema("erp_production").from("process_order")
            .select("id, created_at, company_id, po_number, po_type, batch_number, status, material_id, machine_id, segment_code, stroke_master_id, has_unapproved_deviation")
            .in("id", idChunk)
            .order("id", { ascending: true });
          if (companyIds) pq = pq.in("company_id", companyIds);
          if (orderType) pq = pq.eq("po_type", orderType);
          if (materialId) pq = pq.eq("material_id", materialId);
          if (batchNumber) pq = pq.eq("batch_number", batchNumber);
          if (machineId) pq = pq.eq("machine_id", machineId);
          if (segmentCode) pq = pq.eq("segment_code", segmentCode);
          if (strokeMasterId) pq = pq.eq("stroke_master_id", strokeMasterId);
          if (statuses.length > 0) pq = pq.in("status", statuses);
          if (hasDeviationOnly) pq = pq.eq("has_unapproved_deviation", true);
          return pq;
        });
      } catch {
        throw new Error("PROD_OIS_LOOKUP_FAILED");
      }
      rows.sort((x, y) => String(y.created_at ?? "").localeCompare(String(x.created_at ?? "")));
      processOrders = rows.slice(0, MAX_ORDERS_MATCHED);
    } else {
      if (!postingScopedOrderIds?.packingOrderIds.length) {
        return okResponse({ data: [], meta: { order_count: 0, movement_count: 0 } }, ctx.request_id, req);
      }
      let rows: JsonRecord[];
      try {
        rows = await fetchInChunks<JsonRecord>(postingScopedOrderIds.packingOrderIds, (idChunk) => {
          let pq = serviceRoleClient.schema("erp_production").from("packing_order")
            .select("id, created_at, company_id, po_number, po_type, process_order_id, batch_number, status, material_id, segment_code, num_packs, fill_qty_per_pack")
            .in("id", idChunk)
            .order("id", { ascending: true });
          if (companyIds) pq = pq.in("company_id", companyIds);
          if (orderType) pq = pq.eq("po_type", orderType);
          if (materialId) pq = pq.eq("material_id", materialId);
          if (segmentCode) pq = pq.eq("segment_code", segmentCode);
          if (statuses.length > 0) pq = pq.in("status", statuses);
          return pq;
        });
      } catch {
        throw new Error("PROD_OIS_LOOKUP_FAILED");
      }
      rows.sort((x, y) => String(y.created_at ?? "").localeCompare(String(x.created_at ?? "")));
      packingOrdersDirect = rows.slice(0, MAX_ORDERS_MATCHED);
      const processOrderIds = [...new Set(packingOrdersDirect.map((r) => String(r.process_order_id ?? "")).filter(Boolean))];
      if (processOrderIds.length > 0) {
        const { data: parents, error: parentErr } = await serviceRoleClient
          .schema("erp_production").from("process_order")
          .select("id, company_id, po_number, po_type, batch_number, status, stroke_master_id, machine_id")
          .in("id", processOrderIds);
        if (parentErr) throw new Error("PROD_OIS_LOOKUP_FAILED");
        processOrders = (parents ?? []) as JsonRecord[];
      }
    }

    if (processOrders.length === 0 && packingOrdersDirect.length === 0) {
      return okResponse({ data: [], meta: { order_count: 0, movement_count: 0 } }, ctx.request_id, req);
    }

    // ── Step 2: resolve linked Packing Orders (checkbox, or implied by a direct PACK_PO lookup) ──
    const processOrderIds = processOrders.map((o) => String(o.id));
    const batchNumbers = [...new Set(processOrders.map((o) => toTrimmedString(o.batch_number)).filter(Boolean))];
    const companyIdsInScope = [...new Set(processOrders.map((o) => String(o.company_id)).concat(packingOrdersDirect.map((o) => String(o.company_id))))];

    let linkedPackingOrders: JsonRecord[] = [...packingOrdersDirect];
    if (showLinkedPacking && processOrderIds.length > 0) {
      const linked = await fetchInChunks<JsonRecord>(processOrderIds, (idChunk) =>
        serviceRoleClient.schema("erp_production").from("packing_order")
          .select("id, company_id, po_number, po_type, process_order_id, batch_number, status, num_packs, fill_qty_per_pack")
          .in("process_order_id", idChunk)
          .order("id", { ascending: true }),
      ).catch(() => { throw new Error("PROD_OIS_LOOKUP_FAILED"); });
      const seen = new Set(linkedPackingOrders.map((r) => String(r.id)));
      for (const row of linked) {
        if (!seen.has(String(row.id))) {
          linkedPackingOrders.push(row);
          seen.add(String(row.id));
        }
      }
    }
    const packingOrderIds = linkedPackingOrders.map((o) => String(o.id));

    // ── Step 3: resolve stock_document ids tagged directly to these orders ────────────────
    // processOrderIds/packingOrderIds are capped at MAX_ORDERS_MATCHED, but each order can
    // have several stock_document rows over its lifecycle (Standard/Final/Verify/corrections/
    // reversals), so docIds isn't bounded the same way -- chunked for safety (see
    // _shared/chunkedIn.ts / the IN02/PR24 URL-length fix).
    const docIds = new Set<string>();
    if (processOrderIds.length > 0) {
      const rows = await fetchInChunks<JsonRecord>(processOrderIds, (idChunk) =>
        serviceRoleClient.schema("erp_inventory").from("stock_document")
          .select("id").eq("reference_document_type", "PROC_PO").in("reference_document_id", idChunk))
        .catch(() => { throw new Error("PROD_OIS_LOOKUP_FAILED"); });
      for (const row of rows) docIds.add(String(row.id));
    }
    if (packingOrderIds.length > 0) {
      const rows = await fetchInChunks<JsonRecord>(packingOrderIds, (idChunk) =>
        serviceRoleClient.schema("erp_inventory").from("stock_document")
          .select("id").eq("reference_document_type", "PACK_PO").in("reference_document_id", idChunk))
        .catch(() => { throw new Error("PROD_OIS_LOOKUP_FAILED"); });
      for (const row of rows) docIds.add(String(row.id));
    }

    // ── Step 4: fetch stock_ledger rows — by resolved doc ids, UNION by batch_number ───────
    // §122.2 — both conditions are required: reference-tag alone misses non-PROC_PO/PACK_PO
    // events against the same batch (e.g. a PID difference posting, tagged 'PI'); batch_number
    // alone misses every RM/PM/INT line, which never carries a batch number of its own.
    const ledgerRowsById = new Map<string, JsonRecord>();

    if (docIds.size > 0) {
      const ledgerSelect = "id, stock_document_id, posting_date, company_id, storage_location_id, material_id, batch_number, movement_type_code, direction, quantity, posted_quantity, base_uom_code, value, posted_value, valuation_rate, created_at";
      let rows: JsonRecord[];
      try {
        rows = await fetchInChunks<JsonRecord>([...docIds], (idChunk) => {
          let lq = serviceRoleClient.schema("erp_inventory").from("stock_ledger")
            .select(ledgerSelect)
            .in("stock_document_id", idChunk);
          if (!bypassDateRange) {
            lq = (lq as unknown as { gte: (c: string, v: string) => typeof lq }).gte("posting_date", dateFrom);
            lq = (lq as unknown as { lte: (c: string, v: string) => typeof lq }).lte("posting_date", dateTo);
          }
          // Stable order for the .range() pages by id only: ordering by posting_date made the
          // planner walk the (company, posting_date) index and filter ~all of a company's month
          // instead of using the stock_document_id index. Rows are re-sorted in memory below.
          return lq.order("id", { ascending: true });
        });
      } catch {
        throw new Error("PROD_OIS_LEDGER_FETCH_FAILED");
      }
      for (const row of rows) ledgerRowsById.set(String(row.id), row);
    }

    if (batchNumbers.length > 0) {
      // Found live 2026-11-03 (CMP005): this was a single unchunked, unpaginated
      // query. PostgREST silently caps one response at 1000 rows (error: null), and
      // with no ORDER BY the oldest rows come first -- so a busy company's report
      // stopped at an early date and everything after it vanished. Chunked +
      // paginated via fetchInChunks, with a stable order for the .range() pages.
      let batchRows: JsonRecord[];
      try {
        batchRows = await fetchInChunks<JsonRecord>(batchNumbers, (batchChunk) => {
          let lq = serviceRoleClient.schema("erp_inventory").from("stock_ledger")
            .select("id, stock_document_id, posting_date, company_id, storage_location_id, material_id, batch_number, movement_type_code, direction, quantity, posted_quantity, base_uom_code, value, posted_value, valuation_rate, created_at")
            .in("batch_number", batchChunk)
            .in("company_id", companyIdsInScope)
            .order("id", { ascending: true }); // id-only: lets the planner use idx_sl_batch (re-sorted in memory below)
          if (!bypassDateRange) {
            lq = (lq as unknown as { gte: (c: string, v: string) => typeof lq }).gte("posting_date", dateFrom);
            lq = (lq as unknown as { lte: (c: string, v: string) => typeof lq }).lte("posting_date", dateTo);
          }
          return lq;
        });
      } catch {
        throw new Error("PROD_OIS_LEDGER_FETCH_FAILED");
      }
      for (const row of batchRows) ledgerRowsById.set(String(row.id), row);
    }

    const ledgerRows = [...ledgerRowsById.values()].sort((a, b) => {
      const dateCompare = String(a.posting_date ?? "").localeCompare(String(b.posting_date ?? ""));
      if (dateCompare !== 0) return dateCompare;
      return String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""));
    });

    if (ledgerRows.length === 0) {
      return okResponse({ data: [], meta: { order_count: processOrders.length + packingOrdersDirect.length, movement_count: 0 } }, ctx.request_id, req);
    }

    // ── Step 5: bulk-resolve everything the grid needs to render ───────────────────────────
    const stockDocIds = [...new Set(ledgerRows.map((r) => String(r.stock_document_id)).filter(Boolean))];
    const materialIds = [...new Set(ledgerRows.map((r) => String(r.material_id)).filter(Boolean))];
    const rowCompanyIds = [...new Set(ledgerRows.map((r) => String(r.company_id)).filter(Boolean))];

    // stockDocIds/materialIds scale 1:1 with the row count -- a wide date range with no
    // narrowing filter can put hundreds of distinct ids in a single .in() call, which
    // PostgREST sends as a GET request with the id list encoded in the URL. Found live
    // 2026-08-19 on IN02's equivalent query (~400 ids -> a URL long enough to be rejected
    // before ever reaching Postgres/PostgREST, no server-side log trail either). Chunked via
    // fetchInChunks to keep each request small regardless of result-set size.
    let docRows: JsonRecord[];
    let materialRows: JsonRecord[];
    let companyRows: JsonRecord[];
    try {
      [docRows, materialRows, companyRows] = await Promise.all([
        fetchInChunks<JsonRecord>(stockDocIds, (idChunk) =>
          serviceRoleClient.schema("erp_inventory").from("stock_document")
            .select("id, reference_document_type, reference_document_id, reference_document_number")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(materialIds, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("material_master")
            .select("id, pace_code, external_code, material_name, material_type")
            .in("id", idChunk)),
        fetchInChunks<JsonRecord>(rowCompanyIds, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("companies")
            .select("id, company_code").in("id", idChunk)),
      ]);
    } catch {
      throw new Error("PROD_OIS_ENRICH_FAILED");
    }
    const docMap = new Map(docRows.map((r) => [String(r.id), r]));
    const materialMap = new Map(materialRows.map((r) => [String(r.id), r]));
    const companyMap = new Map(companyRows.map((r) => [String(r.id), r]));

    // APL Qty / Variance / Dosage / Standard sidecar — §122.3, redesigned 2026-08-26.
    // Previously matched by (process_order_id|packing_order_id) + material_id, which stamps
    // the SAME aggregated numbers onto EVERY stock_ledger row for that material — including a
    // later P262 reversal or a correction-added extra P261 line. Confirmed live on prod
    // (CMP006 PO 9300000070, batch BM05698, material WATER): a COR6 correction posted a P262
    // credit of 1.8, and the old logic showed that P262 row with the SAME Standard Qty/Dosage%
    // as the original P261 issue — a user reading the grid row-by-row would double-count it.
    //
    // Fix: each process_order_line/packing_order_line row has its own stock_ledger_id, which
    // always anchors to that line's OWN ORIGINAL posting (verified live — corrections/
    // reversals post a NEW stock_ledger row but never repoint this column). Reco rows are
    // now aggregated per line_id (so a correction against the same line still nets in), then
    // attached ONLY to that line's anchor stock_ledger row. Any other ledger row for the same
    // material in the same order (a P262 reversal, or a second, independent line — e.g. the
    // same RM entered twice in the Stroke recipe, each with its own line + anchor) shows null,
    // never a duplicated/borrowed value. SFG/FG rows still never match (no process_order_line
    // exists for them), so they stay null exactly as before.
    const [procLineRows, packLineRows] = await Promise.all([
      processOrderIds.length > 0
        ? fetchInChunks<JsonRecord>(processOrderIds, (idChunk) =>
            serviceRoleClient.schema("erp_production").from("process_order_line")
              .select("id, process_order_id, material_id, actual_material_id, stock_ledger_id").in("process_order_id", idChunk).not("stock_ledger_id", "is", null))
            .catch(() => { throw new Error("PROD_OIS_ENRICH_FAILED"); })
        : Promise.resolve([]),
      packingOrderIds.length > 0
        ? fetchInChunks<JsonRecord>(packingOrderIds, (idChunk) =>
            serviceRoleClient.schema("erp_production").from("packing_order_line")
              .select("id, packing_order_id, material_id, actual_material_id, stock_ledger_id").in("packing_order_id", idChunk).not("stock_ledger_id", "is", null))
            .catch(() => { throw new Error("PROD_OIS_ENRICH_FAILED"); })
        : Promise.resolve([]),
    ]);
    const [procRecoResp, packRecoResp] = await Promise.all([
      processOrderIds.length > 0
        ? serviceRoleClient.schema("erp_production").from("process_order_line_reco")
            .select("process_order_line_id, ap_approved_qty, variance_qty, dosage_pct, standard_qty, source_txn_type")
            .in("process_order_id", processOrderIds).eq("is_voided", false)
        : Promise.resolve({ data: [], error: null }),
      packingOrderIds.length > 0
        ? serviceRoleClient.schema("erp_production").from("packing_order_line_reco")
            .select("packing_order_line_id, ap_approved_qty, variance_qty, standard_qty, source_txn_type")
            .in("packing_order_id", packingOrderIds).eq("is_voided", false)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (procRecoResp.error || packRecoResp.error) throw new Error("PROD_OIS_ENRICH_FAILED");

    // `ap_approved_qty` is append-only: the original Verify/Final row is followed
    // by signed COR6 correction rows.  Keeping the two pieces separately lets the
    // report show both the final, usable number and the audit trail which produced
    // it.  A single "APL Qty" number without that trail made an original issue look
    // active even after a P262 reversal (for example: 339 - 319 = 20).
    type RecoAgg = {
      apl: number;
      originalApl: number;
      adjustmentApl: number;
      variance: number;
      dosagePct: number | null;
      standardQty: number | null;
    };
    const recoByProcLineId = new Map<string, RecoAgg>();
    for (const row of (procRecoResp.data ?? []) as JsonRecord[]) {
      const key = String(row.process_order_line_id);
      const prev = recoByProcLineId.get(key) ?? {
        apl: 0, originalApl: 0, adjustmentApl: 0, variance: 0, dosagePct: null, standardQty: null,
      };
      const rowDosagePct = row.dosage_pct != null ? Number(row.dosage_pct) : null;
      const approvedQty = Number(row.ap_approved_qty) || 0;
      const isCorrection = toUpperTrimmedString(row.source_txn_type) === "COR6_CORRECTION";
      recoByProcLineId.set(key, {
        apl: prev.apl + approvedQty,
        originalApl: prev.originalApl + (isCorrection ? 0 : approvedQty),
        adjustmentApl: prev.adjustmentApl + (isCorrection ? approvedQty : 0),
        variance: prev.variance + (Number(row.variance_qty) || 0),
        // A correction row against this same line (e.g. COR6_CORRECTION) may have no
        // dosage_pct of its own — add nothing rather than resetting the running total.
        dosagePct: rowDosagePct != null ? (prev.dosagePct ?? 0) + rowDosagePct : prev.dosagePct,
        standardQty: (prev.standardQty ?? 0) + (Number(row.standard_qty) || 0),
      });
    }
    const recoByPackLineId = new Map<string, RecoAgg>();
    for (const row of (packRecoResp.data ?? []) as JsonRecord[]) {
      const key = String(row.packing_order_line_id);
      const prev = recoByPackLineId.get(key) ?? {
        apl: 0, originalApl: 0, adjustmentApl: 0, variance: 0, dosagePct: null, standardQty: null,
      };
      const approvedQty = Number(row.ap_approved_qty) || 0;
      const isCorrection = toUpperTrimmedString(row.source_txn_type) === "COR6_CORRECTION";
      recoByPackLineId.set(key, {
        apl: prev.apl + approvedQty,
        originalApl: prev.originalApl + (isCorrection ? 0 : approvedQty),
        adjustmentApl: prev.adjustmentApl + (isCorrection ? approvedQty : 0),
        variance: prev.variance + (Number(row.variance_qty) || 0),
        // Corrected 2026-08-26: packing_order_line_reco.standard_qty IS a real, populated
        // column (qty_per_pack x num_packs at Final) -- this was previously discarded as
        // null, even though the data existed. There is genuinely no dosage_pct column for
        // PM (Pack BOM has no %-based concept, only qty_per_pack), so that stays null.
        dosagePct: null,
        standardQty: (prev.standardQty ?? 0) + (Number(row.standard_qty) || 0),
      });
    }

    const recoByStockLedgerId = new Map<string, RecoAgg>();
    // This secondary index does not try to guess which one of several identical
    // recipe lines a correction belongs to.  It is used only when one and exactly
    // one approved line matches a non-anchor P261/P262 ledger event, so the report
    // can explicitly say that the reversal is included in that line's net APL.
    const recoByReferenceMaterial = new Map<string, RecoAgg[]>();
    function addReferenceMaterialReco(referenceType: "PROC_PO" | "PACK_PO", referenceId: string, materialId: string, reco: RecoAgg): void {
      if (!referenceId || !materialId) return;
      const key = `${referenceType}|${referenceId}|${materialId}`;
      const existing = recoByReferenceMaterial.get(key) ?? [];
      existing.push(reco);
      recoByReferenceMaterial.set(key, existing);
    }
    for (const line of procLineRows) {
      const reco = recoByProcLineId.get(String(line.id));
      if (reco) {
        recoByStockLedgerId.set(String(line.stock_ledger_id), reco);
        addReferenceMaterialReco(
          "PROC_PO",
          toTrimmedString(line.process_order_id),
          toTrimmedString(line.actual_material_id) || toTrimmedString(line.material_id),
          reco,
        );
      }
    }
    for (const line of packLineRows) {
      const reco = recoByPackLineId.get(String(line.id));
      if (reco) {
        recoByStockLedgerId.set(String(line.stock_ledger_id), reco);
        addReferenceMaterialReco(
          "PACK_PO",
          toTrimmedString(line.packing_order_id),
          toTrimmedString(line.actual_material_id) || toTrimmedString(line.material_id),
          reco,
        );
      }
    }

    // §122.1, refined 2026-08-26 — every row is tagged with the Process Order it ultimately
    // belongs to (directly via a PROC_PO reference, via a linked Packing PO's own parent, or
    // via the batch_number union for non-PO-tagged events like a PID difference), then
    // re-sorted group-by-group into 6 fixed tiers so a large date-range list visually reads
    // as a sequence of distinct order-groups instead of an undifferentiated blob:
    //   1. Process PO's own SFG P101 (the batch's output — always leads its group)
    //   2. Process PO's RM/INT issues (what made that SFG)
    //   3. Packing PO's FG P101 (the SFG turned into a dispatchable SKU)
    //   4. Packing PO's PM issues (what packed that FG)
    //   5. QA movements (P32x/P33x/P34x release/hold/reject family) — regardless of which
    //      order they're tagged to; Process PO Verify's own P321 auto-release leg on the SAME
    //      SFG material as tier 1 belongs here, not tier 1, since it's a QA action, not the
    //      output-creation event itself.
    //   6. Packing PO's SFG P261 (the SFG being consumed to make that FG — closes the loop)
    // Anything not matching any of the above (e.g. a bare P262 reversal leg) falls into a
    // catch-all last tier rather than silently breaking the sort.
    // Stroke Number column (business owner, 2026-09-03) -- resolved from each row's
    // owning Process Order's stroke_master_id, same "owningOrder" every row already
    // computes below for grouping. SFG/FG rows on an INT/MTEST order (no stroke) get
    // null, same as every other "not applicable" field on this report.
    const strokeMasterIds = [...new Set(processOrders.map((o) => toTrimmedString(o.stroke_master_id)).filter(Boolean))];
    const strokeRows = strokeMasterIds.length > 0
      ? await fetchInChunks<JsonRecord>(strokeMasterIds, (idChunk) =>
          serviceRoleClient.schema("erp_production").from("stroke_master")
            .select("id, stroke_number").in("id", idChunk))
          .catch(() => { throw new Error("PROD_OIS_ENRICH_FAILED"); })
      : [];
    const strokeNumberById = new Map(strokeRows.map((r) => [String(r.id), r.stroke_number]));

    // Machine column (business owner, 2026-09-22) -- every Process PO type that
    // requires a machine (MTO/HPS/MTS/INT) carries machine_id directly on
    // process_order, so this is a plain bulk resolve, no join to machine_stock_log
    // needed (that side-table is only for MTS shop-floor sub-bucket attribution,
    // §138.6 -- a completely different concern from "which machine ran this PO").
    // Common across every po_type, not MTS-specific.
    const machineIds = [...new Set(processOrders.map((o) => toTrimmedString(o.machine_id)).filter(Boolean))];
    const machineRows = machineIds.length > 0
      ? await fetchInChunks<JsonRecord>(machineIds, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("machine_master")
            .select("id, machine_code, machine_name").in("id", idChunk))
          .catch(() => { throw new Error("PROD_OIS_ENRICH_FAILED"); })
      : [];
    const machineById = new Map(machineRows.map((r) => [String(r.id), r]));

    const processOrderById = new Map(processOrders.map((o) => [String(o.id), o]));
    const processOrderByBatch = new Map(
      processOrders.filter((o) => toTrimmedString(o.batch_number)).map((o) => [toTrimmedString(o.batch_number), o]),
    );
    const packingOrderById = new Map(linkedPackingOrders.map((po) => [String(po.id), po]));
    const packingOrderToProcessOrder = new Map(
      linkedPackingOrders
        .map((po) => [String(po.id), processOrderById.get(String(po.process_order_id))] as const)
        .filter((entry): entry is [string, JsonRecord] => Boolean(entry[1])),
    );

    const QA_MOVEMENT_PREFIXES = ["P32", "P33", "P34"];
    function computeRowTier(refType: string, materialType: string, movementTypeCode: string): number {
      const mvt = toUpperTrimmedString(movementTypeCode);
      if (QA_MOVEMENT_PREFIXES.some((prefix) => mvt.startsWith(prefix))) return 5;
      if (refType === "PROC_PO") {
        if (materialType === "SFG" && mvt === "P101") return 1;
        if (materialType === "RM" || materialType === "INT") return 2;
      }
      if (refType === "PACK_PO") {
        if (materialType === "FG" && mvt === "P101") return 3;
        if (materialType === "PM") return 4;
        if (materialType === "SFG" && mvt === "P261") return 6;
      }
      return 7;
    }

    // deno-lint-ignore no-explicit-any
    const rows: Array<Record<string, any>> = ledgerRows.map((row) => {
      const doc = docMap.get(String(row.stock_document_id));
      const material = materialMap.get(String(row.material_id));
      const company = companyMap.get(String(row.company_id));
      const refType = toTrimmedString(doc?.reference_document_type);
      const refId = toTrimmedString(doc?.reference_document_id);
      // Keyed by this exact ledger row's own id — only the line's ORIGINAL anchor posting
      // matches (see the recoByStockLedgerId build above); a later reversal/correction
      // posting against the same material is a different stock_ledger row and gets null.
      const reco = recoByStockLedgerId.get(String(row.id));
      const matchingLineRecos = (refType === "PROC_PO" || refType === "PACK_PO")
        ? recoByReferenceMaterial.get(`${refType}|${refId}|${toTrimmedString(row.material_id)}`) ?? []
        : [];
      const uniqueMatchingReco = !reco && matchingLineRecos.length === 1 ? matchingLineRecos[0] : null;
      const isIssueOrReversal = ["P261", "P262"].includes(toUpperTrimmedString(row.movement_type_code));
      const aplTraceNote = uniqueMatchingReco && isIssueOrReversal && Math.abs(uniqueMatchingReco.adjustmentApl) > 0.000001
        ? `Correction/reversal included in Net APL ${uniqueMatchingReco.apl.toFixed(3)}`
        : null;

      let owningOrder: JsonRecord | undefined;
      if (refType === "PROC_PO") owningOrder = processOrderById.get(refId);
      else if (refType === "PACK_PO") owningOrder = packingOrderToProcessOrder.get(refId);
      if (!owningOrder && toTrimmedString(row.batch_number)) owningOrder = processOrderByBatch.get(toTrimmedString(row.batch_number));
      const groupPoNumber = owningOrder ? toTrimmedString(owningOrder.po_number) : (toTrimmedString(doc?.reference_document_number) || "UNGROUPED");

      const materialType = toUpperTrimmedString(material?.material_type);
      const tier = computeRowTier(refType, materialType, String(row.movement_type_code ?? ""));
      // Num Packs / Per Pack only mean anything on the Packing PO's own FG receipt row
      // (tier 3) -- every other row leaves these null, not zero, since "not applicable"
      // and "zero packs" are different facts.
      const packingOrder = tier === 3 ? packingOrderById.get(refId) : undefined;
      // RM/PM/INT stock can legitimately be non-batch-tracked, so older P261
      // ledger rows have no batch tag of their own.  The parent Production/Packing
      // Order still has the batch which that consumption belongs to.  This is a
      // display fallback only: an actual ledger batch always wins and we surface its
      // source so exports never pretend an order-level trace tag was a stock-lot.
      const ledgerBatchNumber = toTrimmedString(row.batch_number);
      const orderBatchNumber = refType === "PACK_PO"
        ? toTrimmedString(packingOrderById.get(refId)?.batch_number)
        : toTrimmedString(owningOrder?.batch_number);
      const resolvedBatchNumber = ledgerBatchNumber || orderBatchNumber || null;
      const batchNumberSource = ledgerBatchNumber ? "LEDGER" : orderBatchNumber ? "ORDER" : null;

      return {
        id: row.id,
        company_id: row.company_id,
        company_code: company?.company_code ?? null,
        posting_date: row.posting_date,
        material_id: row.material_id,
        material_name: material?.material_name ?? null,
        external_code: material?.external_code || material?.pace_code || null,
        pace_code: material?.pace_code ?? null,
        material_type: material?.material_type ?? null,
        stroke_number: owningOrder ? strokeNumberById.get(toTrimmedString(owningOrder.stroke_master_id)) ?? null : null,
        machine_code: owningOrder ? (machineById.get(toTrimmedString(owningOrder.machine_id))?.machine_code ?? null) : null,
        machine_name: owningOrder ? (machineById.get(toTrimmedString(owningOrder.machine_id))?.machine_name ?? null) : null,
        movement_type_code: row.movement_type_code,
        direction: row.direction,
        // Signed: negative for OUT, positive for IN (posted_quantity is a GENERATED column
        // on stock_ledger -- see feasibility doc Section 124).
        quantity: row.posted_quantity,
        base_uom_code: row.base_uom_code,
        batch_number: resolvedBatchNumber,
        batch_number_source: batchNumberSource,
        reference_document_type: refType || null,
        reference_document_number: toTrimmedString(doc?.reference_document_number) || null,
        dosage_pct: reco ? reco.dosagePct : null,
        standard_qty: reco ? reco.standardQty : null,
        // Final approved quantity, after every signed correction/reversal.  The
        // original issue row is the one unambiguous home for this line-level value;
        // the adjacent trace makes the netting explicit instead of leaving users to
        // infer it from a later P262 movement with blank approval columns.
        apl_qty: reco ? reco.apl : null,
        apl_original_qty: reco ? reco.originalApl : null,
        apl_adjustment_qty: reco ? reco.adjustmentApl : null,
        apl_trace_note: aplTraceNote,
        variance_qty: reco ? reco.variance : null,
        num_packs: packingOrder ? packingOrder.num_packs ?? null : null,
        fill_qty_per_pack: packingOrder ? packingOrder.fill_qty_per_pack ?? null : null,
        // Tier 1 (Process PO's own SFG receipt) is where every group visually begins —
        // the frontend bands this row so a long, mixed-date-range list reads as a
        // sequence of distinct groups instead of one undifferentiated blob.
        is_group_start: tier === 1,
        _group_po_number: groupPoNumber,
        _created_at: toTrimmedString(row.created_at),
        _tier: tier,
      };
    });

    // ── PR19 salvage trace (business owner, 2026-12-04) ───────────────────────────────────
    // Three columns, no more:
    //   salvaged_to_batch   -- on every row of a PR19 reversal document: the batch the salvage went to
    //   salvaged_from_batch -- on the salvage batch's own item rows: the batch(es) it was salvaged from
    //   salvage_qty         -- same row: how much of that item came in as salvage (RM/INT/PM only)
    // If the salvage batch never consumed that item itself there is no row to hang the qty on, so a
    // row is ADDED for it (is_salvage_added) -- Posted Qty stays blank since nothing was posted there.
    for (const row of rows) {
      row.salvaged_to_batch = null;
      row.salvaged_from_batch = null;
      row.salvage_qty = null;
      row.is_salvage_added = false;
    }
    const batchesInView = [...new Set(rows.map((r) => toTrimmedString(r.batch_number)).filter(Boolean))];
    if (batchesInView.length > 0) {
      let reversals: JsonRecord[];
      try {
        const revSelect = "id, document_number, source_batch_number, salvage_batch_number, status, created_at";
        const [bySource, bySalvage] = await Promise.all([
          fetchInChunks<JsonRecord>(batchesInView, (c) =>
            serviceRoleClient.schema("erp_production").from("partial_batch_reversal")
              .select(revSelect).in("source_batch_number", c).order("id", { ascending: true })),
          fetchInChunks<JsonRecord>(batchesInView, (c) =>
            serviceRoleClient.schema("erp_production").from("partial_batch_reversal")
              .select(revSelect).in("salvage_batch_number", c).order("id", { ascending: true })),
        ]);
        const byId = new Map<string, JsonRecord>();
        for (const r of [...bySource, ...bySalvage]) byId.set(String(r.id), r);
        reversals = [...byId.values()].filter((r) => toUpperTrimmedString(r.status) === "POSTED");
      } catch {
        throw new Error("PROD_OIS_ENRICH_FAILED");
      }

      if (reversals.length > 0) {
        const salvageBatchByDoc = new Map(
          reversals
            .filter((r) => toTrimmedString(r.salvage_batch_number))
            .map((r) => [toTrimmedString(r.document_number), toTrimmedString(r.salvage_batch_number)] as const),
        );
        for (const row of rows) {
          if (row.reference_document_type === "PARTIAL_REV") {
            row.salvaged_to_batch = salvageBatchByDoc.get(String(row.reference_document_number)) ?? null;
          }
        }

        const viewBatchSet = new Set(batchesInView);
        const salvageReversals = reversals.filter((r) => {
          const sb = toTrimmedString(r.salvage_batch_number);
          return sb && viewBatchSet.has(sb) && processOrderByBatch.has(sb);
        });
        if (salvageReversals.length > 0) {
          const reversalById = new Map(salvageReversals.map((r) => [String(r.id), r]));
          let lineRows: JsonRecord[];
          try {
            lineRows = await fetchInChunks<JsonRecord>([...reversalById.keys()], (c) =>
              serviceRoleClient.schema("erp_production").from("partial_batch_reversal_line")
                .select("id, reversal_id, line_type, material_id, qty")
                .in("reversal_id", c)
                .eq("included", true)
                .in("line_type", ["RM", "INT", "PM"])
                .order("id", { ascending: true }));
          } catch {
            throw new Error("PROD_OIS_ENRICH_FAILED");
          }

          // One entry per (salvage batch, material): total qty + every source batch it came from.
          const salvageItems = new Map<string, {
            salvageBatch: string; materialId: string; lineType: string; qty: number;
            sources: string[]; createdAt: string; reversalId: string;
          }>();
          for (const line of lineRows) {
            const rev = reversalById.get(String(line.reversal_id));
            if (!rev) continue;
            const qty = Number(line.qty ?? 0);
            if (!(qty > 0)) continue;
            const salvageBatch = toTrimmedString(rev.salvage_batch_number);
            const materialIdOfLine = toTrimmedString(line.material_id);
            const key = `${salvageBatch}|${materialIdOfLine}`;
            const source = toTrimmedString(rev.source_batch_number);
            const existing = salvageItems.get(key);
            if (existing) {
              existing.qty += qty;
              if (source && !existing.sources.includes(source)) existing.sources.push(source);
            } else {
              salvageItems.set(key, {
                salvageBatch, materialId: materialIdOfLine, lineType: toUpperTrimmedString(line.line_type), qty,
                sources: source ? [source] : [], createdAt: toTrimmedString(rev.created_at), reversalId: String(rev.id),
              });
            }
          }

          // Materials the salvage batch never consumed itself aren't in materialMap yet.
          const missingMaterialIds = [...new Set([...salvageItems.values()].map((i) => i.materialId))]
            .filter((id) => id && !materialMap.has(id));
          if (missingMaterialIds.length > 0) {
            const extra = await fetchInChunks<JsonRecord>(missingMaterialIds, (c) =>
              serviceRoleClient.schema("erp_master").from("material_master")
                .select("id, pace_code, external_code, material_name, material_type").in("id", c))
              .catch(() => { throw new Error("PROD_OIS_ENRICH_FAILED"); });
            for (const m of extra) materialMap.set(String(m.id), m);
          }

          for (const item of salvageItems.values()) {
            const salvagePo = processOrderByBatch.get(item.salvageBatch);
            if (!salvagePo) continue;
            const sourcesText = item.sources.join(", ");
            // The salvage batch's own consumption row for this exact item, if it has one.
            const host = rows.find((r) =>
              toTrimmedString(r.batch_number) === item.salvageBatch
              && toTrimmedString(r.material_id) === item.materialId
              && r.movement_type_code === "P261"
              && (r.reference_document_type === "PROC_PO" || r.reference_document_type === "PACK_PO")
              && r.salvage_qty == null);
            if (host) {
              host.salvaged_from_batch = sourcesText;
              host.salvage_qty = item.qty;
              continue;
            }
            const anchor = rows.find((r) => toTrimmedString(r.batch_number) === item.salvageBatch);
            const material = materialMap.get(item.materialId);
            const isPm = item.lineType === "PM";
            rows.push({
              id: `salvage-${item.reversalId}-${item.materialId}`,
              company_id: anchor?.company_id ?? salvagePo.company_id,
              company_code: anchor?.company_code ?? null,
              posting_date: item.createdAt ? item.createdAt.slice(0, 10) : anchor?.posting_date ?? null,
              material_id: item.materialId,
              material_name: material?.material_name ?? null,
              external_code: material?.external_code || material?.pace_code || null,
              pace_code: material?.pace_code ?? null,
              material_type: material?.material_type ?? item.lineType,
              stroke_number: anchor?.stroke_number ?? null,
              machine_code: anchor?.machine_code ?? null,
              machine_name: anchor?.machine_name ?? null,
              movement_type_code: null,
              direction: null,
              quantity: null,
              base_uom_code: null,
              batch_number: item.salvageBatch,
              batch_number_source: null,
              reference_document_type: null,
              reference_document_number: null,
              dosage_pct: null,
              standard_qty: null,
              apl_qty: null,
              apl_original_qty: null,
              apl_adjustment_qty: null,
              apl_trace_note: null,
              variance_qty: null,
              num_packs: null,
              fill_qty_per_pack: null,
              is_group_start: false,
              salvaged_to_batch: null,
              salvaged_from_batch: sourcesText,
              salvage_qty: item.qty,
              is_salvage_added: true,
              _group_po_number: toTrimmedString(salvagePo.po_number),
              _created_at: item.createdAt,
              _tier: isPm ? 4 : 2,
            });
          }
        }
      }
    }

    const groupMinDate = new Map<string, string>();
    for (const row of rows) {
      const key = row._group_po_number;
      const current = groupMinDate.get(key);
      if (!current || String(row.posting_date) < current) groupMinDate.set(key, String(row.posting_date));
    }
    rows.sort((a, b) => {
      const groupCompare = (groupMinDate.get(a._group_po_number) ?? "").localeCompare(groupMinDate.get(b._group_po_number) ?? "");
      if (groupCompare !== 0) return groupCompare;
      if (a._group_po_number !== b._group_po_number) return a._group_po_number.localeCompare(b._group_po_number);
      if (a._tier !== b._tier) return a._tier - b._tier;
      const dateCompare = String(a.posting_date ?? "").localeCompare(String(b.posting_date ?? ""));
      if (dateCompare !== 0) return dateCompare;
      return a._created_at.localeCompare(b._created_at);
    });
    for (const row of rows) {
      delete (row as JsonRecord)._group_po_number;
      delete (row as JsonRecord)._created_at;
      delete (row as JsonRecord)._tier;
    }

    return okResponse({
      data: rows,
      meta: { order_count: processOrders.length + packingOrdersDirect.length, movement_count: rows.length },
    }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PROD_OIS_REPORT_FAILED";
    return oisErr(req, ctx, code, 500, "Order Information System report failed");
  }
}

// GET /api/production/order-information-system/batch-counts
// Business owner ask (2026-09-03): a PR24 "Batch Counts" button opens a Date Range
// modal, then a full-page report of how many batches were made per SFG per Stroke
// in that range. "Made" = batch_started_at (the moment a real batch NUMBER is
// generated at Start Batch, per §83.4 — the same event that makes a batch a batch,
// regardless of how far it later got). REVERSED excluded — a reversed batch's
// number is voided (§83.4 "Reverse... makes the batch number permanently dead" /
// RELEASED-for-reuse mechanism), so it never produced real output. Same
// no-rank/company-boundary-only access as the main report above.
export async function getBatchCountsReportHandler(req: Request, ctx: ProdHandlerContext): Promise<Response> {
  try {
    assertProdReadRole(ctx);
    const url = new URL(req.url);
    const requestedCompanyIds = parseMultiValueParams(url, "company_ids", "company_id");
    const dateFrom = toTrimmedString(url.searchParams.get("date_from"));
    const dateTo = toTrimmedString(url.searchParams.get("date_to"));

    if (!dateFrom || !dateTo) {
      return oisErr(req, ctx, "PROD_OIS_DATE_RANGE_REQUIRED", 400, "Date range is required.");
    }
    const from = parseIsoDate(dateFrom);
    const to = parseIsoDate(dateTo);
    if (!from || !to || to.getTime() < from.getTime()) {
      return oisErr(req, ctx, "PROD_OIS_DATE_RANGE_INVALID", 400, "date_from/date_to are invalid.");
    }
    const diffDays = Math.floor((to.getTime() - from.getTime()) / 86400000);
    if (diffDays > MAX_DATE_RANGE_DAYS) {
      return oisErr(req, ctx, "PROD_OIS_DATE_RANGE_TOO_WIDE", 400, "Date range cannot exceed 365 days.");
    }
    // batch_started_at is a timestamptz; date_to must include the whole day.
    const toExclusive = new Date(to.getTime() + 86400000).toISOString();

    const allowedCompanyIds = await resolveAllowedCompanyIds(ctx);
    const companyIds = scopeCompanyIds(allowedCompanyIds, requestedCompanyIds);
    if (companyIds !== null && companyIds.length === 0 && requestedCompanyIds.length > 0) {
      return okResponse({ data: [] }, ctx.request_id, req);
    }

    // No batch_started_at filter here — fetched once, unrestricted by date, so the
    // SAME row set can be grouped into both the selected-range count and the
    // "Till Date" (all-time) count below without a second round trip.
    // Paginated: PostgREST silently caps one response at 1000 rows, which would drop batches
    // from both the range count and the Till Date count with no error.
    let data: JsonRecord[];
    try {
      data = await fetchAllRows<JsonRecord>((from, to) => {
        let pq = serviceRoleClient.schema("erp_production").from("process_order")
          .select("company_id, stroke_master_id, material_id, batch_number, batch_started_at")
          .not("batch_number", "is", null)
          .neq("status", "REVERSED")
          .order("id", { ascending: true })
          .range(from, to);
        if (companyIds) pq = pq.in("company_id", companyIds);
        return pq;
      });
    } catch {
      throw new Error("PROD_OIS_BATCH_COUNTS_FAILED");
    }

    const rangeStartMs = new Date(`${dateFrom}T00:00:00Z`).getTime();
    const rangeEndExclusiveMs = new Date(toExclusive).getTime();
    const rows = (data ?? []) as JsonRecord[];
    // "Till Date" (business owner, 2026-09-03) — the same group's all-time total
    // batch count, next to the selected-range count, regardless of which range
    // was picked in the modal.
    type GroupAgg = { companyId: string; strokeMasterId: string | null; materialId: string; batchNumbersInRange: Set<string>; batchNumbersTillDate: Set<string> };
    const groups = new Map<string, GroupAgg>();
    for (const row of rows) {
      const companyId = String(row.company_id);
      const strokeMasterId = toTrimmedString(row.stroke_master_id) || null;
      const materialId = String(row.material_id);
      const key = `${companyId}::${strokeMasterId ?? ""}::${materialId}`;
      if (!groups.has(key)) groups.set(key, { companyId, strokeMasterId, materialId, batchNumbersInRange: new Set(), batchNumbersTillDate: new Set() });
      const group = groups.get(key)!;
      const batchNumber = toTrimmedString(row.batch_number);
      const batchStartedAtMs = row.batch_started_at ? new Date(String(row.batch_started_at)).getTime() : NaN;
      group.batchNumbersTillDate.add(batchNumber);
      if (Number.isFinite(batchStartedAtMs) && batchStartedAtMs >= rangeStartMs && batchStartedAtMs < rangeEndExclusiveMs) {
        group.batchNumbersInRange.add(batchNumber);
      }
    }

    const groupList = [...groups.values()];
    const strokeMasterIds = [...new Set(groupList.map((g) => g.strokeMasterId).filter((v): v is string => Boolean(v)))];
    const materialIds = [...new Set(groupList.map((g) => g.materialId))];
    const companyIdsInResult = [...new Set(groupList.map((g) => g.companyId))];

    let strokeRows: JsonRecord[];
    let materialRows: JsonRecord[];
    let companyRows: JsonRecord[];
    try {
      [strokeRows, materialRows, companyRows] = await Promise.all([
        strokeMasterIds.length > 0
          ? fetchInChunks<JsonRecord>(strokeMasterIds, (idChunk) =>
              serviceRoleClient.schema("erp_production").from("stroke_master")
                .select("id, stroke_number").in("id", idChunk))
          : Promise.resolve([]),
        fetchInChunks<JsonRecord>(materialIds, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("material_master")
            .select("id, pace_code, external_code, material_name, document_name, material_category, material_type").in("id", idChunk)),
        fetchInChunks<JsonRecord>(companyIdsInResult, (idChunk) =>
          serviceRoleClient.schema("erp_master").from("companies")
            .select("id, company_code").in("id", idChunk)),
      ]);
    } catch {
      throw new Error("PROD_OIS_BATCH_COUNTS_ENRICH_FAILED");
    }
    const strokeMap = new Map(strokeRows.map((r) => [String(r.id), r.stroke_number]));
    const materialMap = new Map(materialRows.map((r) => [String(r.id), r]));
    const companyMap = new Map(companyRows.map((r) => [String(r.id), r]));

    // Row inclusion stays exactly what it was before Till Date existed: only groups
    // with at least one batch actually started IN the selected range. Till Date is
    // an extra column on those same rows, not a reason to widen the row set to
    // every SFG/Stroke combo ever made — that would drown the range the user asked
    // for in all-time noise.
    const result = groupList
      .filter((g) => g.batchNumbersInRange.size > 0)
      .map((g) => {
        const material = materialMap.get(g.materialId);
        const company = companyMap.get(g.companyId);
        return {
          company_id: g.companyId,
          company_code: company?.company_code ?? null,
          stroke_master_id: g.strokeMasterId,
          stroke_number: g.strokeMasterId ? strokeMap.get(g.strokeMasterId) ?? null : null,
          material_id: g.materialId,
          material_name: material?.material_name ?? null,
          document_name: material?.document_name || material?.material_name || null,
          material_category: material?.material_category ?? null,
          material_type: material?.material_type ?? null,
          batch_count: g.batchNumbersInRange.size,
          till_date_count: g.batchNumbersTillDate.size,
        };
      });
    result.sort((a, b) => {
      const companyCompare = String(a.company_code ?? "").localeCompare(String(b.company_code ?? ""));
      if (companyCompare !== 0) return companyCompare;
      const strokeCompare = String(a.stroke_number ?? "").localeCompare(String(b.stroke_number ?? ""), undefined, { numeric: true });
      if (strokeCompare !== 0) return strokeCompare;
      return String(a.material_name ?? "").localeCompare(String(b.material_name ?? ""));
    });

    return okResponse({ data: result }, ctx.request_id, req);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PROD_OIS_BATCH_COUNTS_FAILED";
    return oisErr(req, ctx, code, 500, "Batch Counts report failed");
  }
}
