/*
 * Loader for the QA lots (owner 2026-12-03): every open Inward QA document of the company's planned materials with its GRN / PO / CSN.
 * Read-only. The pure shaping is in mts_qa_lots.logic.ts.
 */
import { fetchInChunks } from "../../_shared/chunkedIn.ts";
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { buildQaLots, type QaDocRow, type QaLot } from "./mts_qa_lots.logic.ts";
import { toMaterialBase, type MaterialInfo } from "./mts_requirement.logic.ts";

type Row = Record<string, unknown>;
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export async function loadQaLots(companyId: string, materialIds: readonly string[], materials: Map<string, MaterialInfo>, asOf: string): Promise<QaLot[]> {
  if (materialIds.length === 0) return [];
  const docRows = await fetchInChunks<Row>([...materialIds], (chunk) => serviceRoleClient.schema("erp_procurement").from("inward_qa_document")
    .select("id, qa_number, qa_created_at, grn_id, po_id, material_id, qa_stock_qty, uom_code").eq("company_id", companyId).eq("status", "PENDING").in("material_id", chunk));
  if (docRows.length === 0) return [];
  const docs: QaDocRow[] = docRows.map((d) => ({
    id: text(d.id), qa_number: text(d.qa_number), qa_created_at: d.qa_created_at ? text(d.qa_created_at) : null, grn_id: d.grn_id ? text(d.grn_id) : null,
    po_id: d.po_id ? text(d.po_id) : null, material_id: text(d.material_id), qa_stock_qty: Number(d.qa_stock_qty ?? 0), uom_code: text(d.uom_code),
  }));
  const ids = (list: Array<string | null>) => [...new Set(list.filter((x): x is string => Boolean(x)))];
  const [decisions, grns, pos, csns] = await Promise.all([
    fetchInChunks<Row>(docs.map((d) => d.id), (chunk) => serviceRoleClient.schema("erp_procurement").from("inward_qa_decision_line").select("qa_document_id, decision_qty").in("qa_document_id", chunk)),
    fetchInChunks<Row>(ids(docs.map((d) => d.grn_id)), (chunk) => serviceRoleClient.schema("erp_procurement").from("goods_receipt").select("id, grn_number, grn_date").in("id", chunk)),
    fetchInChunks<Row>(ids(docs.map((d) => d.po_id)), (chunk) => serviceRoleClient.schema("erp_procurement").from("purchase_order").select("id, po_number").in("id", chunk)),
    fetchInChunks<Row>(ids(docs.map((d) => d.grn_id)), (chunk) => serviceRoleClient.schema("erp_procurement").from("consignment_note").select("grn_id, csn_number").in("grn_id", chunk)),
  ]);
  const decidedByDoc = new Map<string, number>();
  for (const l of decisions) decidedByDoc.set(text(l.qa_document_id), (decidedByDoc.get(text(l.qa_document_id)) ?? 0) + Number(l.decision_qty ?? 0));
  const csnNumberByGrn = new Map<string, string>();
  for (const c of csns) if (!csnNumberByGrn.has(text(c.grn_id))) csnNumberByGrn.set(text(c.grn_id), text(c.csn_number));
  return buildQaLots({
    docs, decidedByDoc, asOf,
    grnById: new Map(grns.map((g) => [text(g.id), { grn_number: text(g.grn_number), grn_date: g.grn_date ? text(g.grn_date) : null }])),
    poNumberById: new Map(pos.map((p) => [text(p.id), text(p.po_number)])),
    csnNumberByGrn,
    toBase: (materialId, qty, uom) => toMaterialBase(materials.get(materialId), qty, uom),
  });
}
