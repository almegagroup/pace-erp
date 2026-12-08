import { assertEquals } from "jsr:@std/assert@1";
import { planQtyInRange, rollUpRequirement, weightedAverageDosage } from "./material_requirement_by_group.logic.ts";

const linesByStroke = new Map([
  ["S3", [{ materialId: "WC", dosagePct: 20 }, { materialId: "SAND", dosagePct: 80 }]],
  ["S5", [{ materialId: "WC", dosagePct: 30 }, { materialId: "SAND", dosagePct: 70 }]],
]);

Deno.test("weighted average of 60 MT @20% and 40 MT @30% is 24", () => {
  const avg = weightedAverageDosage([{ strokeId: "S3", mt: 60 }, { strokeId: "S5", mt: 40 }], linesByStroke);
  assertEquals(avg.get("WC"), 24);
  assertEquals(avg.get("SAND"), 76);
});

Deno.test("weighted average with zero total MT returns an empty map", () => {
  assertEquals(weightedAverageDosage([{ strokeId: "S3", mt: 0 }], linesByStroke).size, 0);
});

Deno.test("a material missing from one stroke counts as 0% for that stroke", () => {
  const lines = new Map([
    ["A", [{ materialId: "X", dosagePct: 10 }]],
    ["B", [{ materialId: "Y", dosagePct: 10 }]],
  ]);
  const avg = weightedAverageDosage([{ strokeId: "A", mt: 50 }, { strokeId: "B", mt: 50 }], lines);
  assertEquals(avg.get("X"), 5);
  assertEquals(avg.get("Y"), 5);
});

Deno.test("planQtyInRange sums only dates inside the inclusive range", () => {
  const daily = new Map([["2026-12-01", 10], ["2026-12-02", 20], ["2026-12-03", 40], ["2026-12-04", 80]]);
  assertEquals(planQtyInRange(daily, "2026-12-02", "2026-12-03"), 60);
  assertEquals(planQtyInRange(daily, "2026-12-03", "2026-12-03"), 40);
});

Deno.test("rollUpRequirement gives 24 for one prodshade of 100 MT at 24% average", () => {
  const out = rollUpRequirement({
    rows: [{ childGroupId: "G1", prodshadeId: "P1", mt: 100, avgDosage: new Map([["WC", 24]]), pm: new Map() }],
  });
  assertEquals(out.get("WC")?.get("G1"), 24);
});

Deno.test("rollUpRequirement sums one material across prodshades of a child group and keeps other groups apart", () => {
  const out = rollUpRequirement({
    rows: [
      { childGroupId: "G1", prodshadeId: "P1", mt: 100, avgDosage: new Map([["WC", 20]]), pm: new Map([["BAG", 500]]) },
      { childGroupId: "G1", prodshadeId: "P2", mt: 50, avgDosage: new Map([["WC", 40]]), pm: new Map([["BAG", 100]]) },
      { childGroupId: "G2", prodshadeId: "P3", mt: 10, avgDosage: new Map([["WC", 10]]), pm: new Map() },
    ],
  });
  assertEquals(out.get("WC")?.get("G1"), 40);
  assertEquals(out.get("WC")?.get("G2"), 1);
  assertEquals(out.get("BAG")?.get("G1"), 600);
});
