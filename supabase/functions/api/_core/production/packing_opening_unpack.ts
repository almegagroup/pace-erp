// An opening-stock (PR23) Packing PO never posted anything: its FG came straight from Opening Stock.
// So reversing it means either "the entry was wrong" (stock stays) or "unpack it" (FG back to SFG).
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { todayIsoInKolkata } from "../../_shared/dateUtils.ts";
import { generateMaterialDocNumber } from "../../_shared/materialDocument.ts";
import { findFirstPhysicalInventoryBlock } from "../../_shared/physicalInventoryBlock.ts";
import { fetchAllRows } from "../../_shared/fetchAllRows.ts";
import { getStockLotBalances } from "../procurement/stock_reports.handlers.ts";

type JsonRecord = Record<string, unknown>;

const STOCK_TYPES = ["UNRESTRICTED", "QUALITY_INSPECTION", "BLOCKED"];
const text = (value: unknown) => String(value ?? "").trim();

/** True when this Packing PO is an opening-stock record, i.e. it never moved stock itself. */
export async function isOpeningEntryPackingOrder(po: JsonRecord): Promise<boolean> {
  if (text(po.status) !== "FINAL") return false;
  const [lines, docs] = await Promise.all([
    serviceRoleClient.schema("erp_production").from("packing_order_line")
      .select("id").eq("packing_order_id", text(po.id)).eq("line_type", "FG").is("stock_ledger_id", null).limit(1),
    serviceRoleClient.schema("erp_inventory").from("stock_document")
      .select("id").eq("reference_document_type", "PACK_PO").eq("reference_document_number", text(po.po_number))
      .limit(1),
  ]);
  if (lines.error || docs.error) throw new Error("PROD_PACK_OPENING_CHECK_FAILED");
  return (lines.data ?? []).length > 0 && (docs.data ?? []).length === 0;
}

/** Moves whatever is still held as this Packing PO's FG back into its SFG batch, and marks the PO REVERSED. */
export async function unpackOpeningPackingOrder(po: JsonRecord, userId: string): Promise<void> {
  const companyId = text(po.company_id);
  const batchNumber = text(po.batch_number);
  const { data: lines, error: lineError } = await serviceRoleClient.schema("erp_production")
    .from("packing_order_line")
    .select("line_type, material_id, actual_material_id, issue_sloc_id")
    .eq("packing_order_id", text(po.id)).in("line_type", ["FG", "SFG"]);
  if (lineError) throw new Error("PROD_PACK_UNPACK_LINES_FAILED");
  const lineOf = (type: string) => ((lines ?? []) as JsonRecord[]).find((line) => text(line.line_type) === type);
  const fgMaterialId = text(lineOf("FG")?.actual_material_id) || text(lineOf("FG")?.material_id);
  const sfgMaterialId = text(lineOf("SFG")?.actual_material_id) || text(lineOf("SFG")?.material_id);
  const sfgLocationId = text(lineOf("SFG")?.issue_sloc_id);
  if (!batchNumber || !fgMaterialId || !sfgMaterialId || !sfgLocationId) {
    throw new Error("PROD_PACK_UNPACK_DATA_INCOMPLETE");
  }

  const ledger = await fetchAllRows<JsonRecord>((from, to) =>
    serviceRoleClient.schema("erp_inventory").from("stock_ledger")
      .select("storage_location_id").eq("company_id", companyId).eq("material_id", fgMaterialId)
      .eq("batch_number", batchNumber).order("ledger_seq", { ascending: true }).range(from, to));
  const { data: materials, error: materialError } = await serviceRoleClient.schema("erp_master")
    .from("material_master").select("id, base_uom_code").in("id", [fgMaterialId, sfgMaterialId]);
  if (materialError) throw new Error("PROD_PACK_UNPACK_DATA_INCOMPLETE");
  const uom = new Map(((materials ?? []) as JsonRecord[]).map((row) => [text(row.id), text(row.base_uom_code) || "KG"]));

  const holdings: Array<{ locationId: string; stockType: string; quantity: number }> = [];
  for (const locationId of new Set(ledger.map((row) => text(row.storage_location_id)))) {
    const lots = await getStockLotBalances({ companyId, materialId: fgMaterialId, storageLocationId: locationId, materialType: "FG" });
    const lot = lots.find((row) => text(row.batch_number) === batchNumber && text(row.packing_po_number) === text(po.po_number));
    for (const stockType of STOCK_TYPES) {
      const quantity = Number(lot?.[stockType] ?? 0);
      if (quantity < -0.000001) throw new Error("PROD_PACK_UNPACK_NEGATIVE_LOT");
      if (quantity > 0.000001) holdings.push({ locationId, stockType, quantity });
    }
  }
  if (holdings.length === 0) return; // nothing left to unpack

  const blocked = await findFirstPhysicalInventoryBlock(companyId, holdings.flatMap((h) => [
    { materialId: fgMaterialId, storageLocationId: h.locationId, stockType: h.stockType, batchNumber },
    { materialId: sfgMaterialId, storageLocationId: sfgLocationId, stockType: h.stockType, batchNumber },
  ]));
  if (blocked) throw new Error("PROD_PACK_PI_BLOCKED");

  const { data: snapshots, error: snapshotError } = await serviceRoleClient.schema("erp_inventory")
    .from("stock_snapshot").select("storage_location_id, stock_type_code, valuation_rate")
    .eq("company_id", companyId).eq("material_id", fgMaterialId);
  if (snapshotError) throw new Error("PROD_PACK_UNPACK_DATA_INCOMPLETE");
  const rateOf = new Map(((snapshots ?? []) as JsonRecord[]).map((row) =>
    [`${text(row.storage_location_id)}|${text(row.stock_type_code)}`, Number(row.valuation_rate ?? 0)]));

  const matDoc = await generateMaterialDocNumber(companyId);
  const today = todayIsoInKolkata();
  const movements = holdings.flatMap((h) => {
    const common = {
      document_number: text(po.po_number), document_date: today, posting_date: today,
      company_id: companyId, quantity: h.quantity, unit_value: rateOf.get(`${h.locationId}|${h.stockType}`) ?? 0,
      stock_type_code: h.stockType, batch_number: batchNumber, reversal_of_id: null,
      material_doc_number: matDoc.docNumber, material_doc_year: matDoc.docYear,
      reference_document_number: text(po.po_number),
    };
    return [
      { ...common, movement_type_code: "P102", direction: "OUT", storage_location_id: h.locationId, material_id: fgMaterialId, base_uom_code: uom.get(fgMaterialId) ?? "KG" },
      { ...common, movement_type_code: "P262", direction: "IN", storage_location_id: sfgLocationId, material_id: sfgMaterialId, base_uom_code: uom.get(sfgMaterialId) ?? "KG" },
    ];
  });

  const { error } = await serviceRoleClient.schema("erp_inventory").rpc("post_document", {
    p_reference_document_type: "PACK_PO",
    p_reference_document_id: text(po.id),
    p_movements: movements,
    p_posted_by: userId,
    p_context: { action: "OPENING_UNPACK", user_id: userId },
  });
  if (error) {
    console.error("[packing_opening_unpack] post_document failed:", JSON.stringify(error));
    throw new Error(`PROD_PACK_UNPACK_FAILED: ${text(error.message) || "unknown error"}`);
  }
}
