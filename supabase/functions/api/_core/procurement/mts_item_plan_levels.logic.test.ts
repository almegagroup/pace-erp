import { buildLevelsDaily } from "./mts_item_plan_levels.logic.ts";

const eq = (actual: unknown, expected: unknown, message: string) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
};
const label = (id: string) => `M-${id}`;
const policies: any = [
  { level_kind: "OWN", level_id: "a", members: ["a"], target_days: 30, critical_days: 20, desired_days: 60, reserve_now: 600, cover_days_now: 60 },
  { level_kind: "GROUP", level_id: "g", members: ["a", "b"], target_days: 25, critical_days: 12, desired_days: 45, reserve_now: 900, cover_days_now: 30 },
];
const levelDays: any = [
  { day: "2026-12-01", pool_qty: 500, pool_by: [], levels: [
    { level_kind: "OWN", level_id: "a", level_key: "OWN|a", members: ["a"], cover_days: 60, max_cover_days: 60, min_days: 30, max_days: 60, reserve_qty: 600 },
    { level_kind: "GROUP", level_id: "g", level_key: "GROUP|g", members: ["a", "b"], cover_days: 30, max_cover_days: 31, min_days: 25, max_days: 45, reserve_qty: 900 }] },
  { day: "2026-12-02", pool_qty: 520.4444, pool_by: [], levels: [
    { level_kind: "OWN", level_id: "a", level_key: "OWN|a", members: ["a"], cover_days: 59, max_cover_days: 59, min_days: 30, max_days: 60, reserve_qty: 590 },
    { level_kind: "GROUP", level_id: "g", level_key: "GROUP|g", members: ["a", "b"], cover_days: null, max_cover_days: null, min_days: 25, max_days: 45, reserve_qty: 880 }] },
];
const input = {
  level_days: levelDays, level_policies: policies,
  own_demand: [{ material_id: "a", required_by: "2026-12-01", qty_base: 10 }, { material_id: "a", required_by: "2026-12-02", qty_base: 10 }],
  group_demand: [{ group_id: "g", candidates: ["a", "b"], required_by: "2026-12-01", qty_base: 20 }, { group_id: "g", candidates: ["a", "b"], required_by: "2026-12-01", qty_base: 10 }],
  materialLabel: label, groupLabel: (id: string) => `G-${id}`,
};

Deno.test("buildLevelsDaily: one block per level, named, with its own days", () => {
  const out = buildLevelsDaily(input as any);
  eq(out.levels.map((l) => l.label), ["Exclusive — M-a", "G-g"], "Exclusive then group, names only");
  eq(out.levels[0].members, ["M-a"], "member names");
  eq([out.levels[1].target_days, out.levels[1].max_days, out.levels[1].critical_days], [25, 45, 12], "group Min / Max / Critical");
});

Deno.test("buildLevelsDaily: use is the level's own demand series, summed per day", () => {
  const out = buildLevelsDaily(input as any);
  eq(out.levels[0].days.map((d) => d.use), [10, 10], "Exclusive uses its own demand");
  eq(out.levels[1].days.map((d) => d.use), [30, 0], "group demand on the same day is summed; no demand = 0");
});

Deno.test("buildLevelsDaily: a level with no demand has use 0 and null cover, and the pool follows the engine", () => {
  const out = buildLevelsDaily(input as any);
  eq(out.levels[1].days[1].cover_days, null, "no cover when the engine gives none");
  eq(out.pool, [{ day: "2026-12-01", qty: 500 }, { day: "2026-12-02", qty: 520.444 }], "pool per day, rounded to 3 dp");
});

import { planFamily } from "./mts_family_planner.logic.ts";

Deno.test("level_days is a recording flag: asking for it does not change a single planner row", () => {
  const add = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const days: string[] = []; for (let d = "2026-12-01"; d <= "2027-02-28"; d = add(d, 1)) days.push(d);
  const policy: any = { material_id: "M", target_days: 30, critical_days: 15, vendor_moq_qty_base: null, order_multiple_qty_base: null, configured_lead_time_days: null, cycle_days: 30,
    vendor_options: [{ vendor_id: "V", lead_time_days: 5, moq_qty_base: null, order_multiple_qty_base: null, unit_cost: 1, cycle_days: 30 }] };
  const base: any = {
    as_of: "2026-12-01", horizon_end: "2027-02-28", opening_qty_by_material: { M: 60000 },
    own_demand: days.map((d) => ({ material_id: "M", required_by: d, qty_base: 1000 })), group_demand: [],
    confirmed_arrivals: [{ material_id: "M", eta_to_plant: "2026-12-20", qty_base: 25000, source_key: "A|M|0|X" }],
    policies: [policy], unshipped_keys: new Set(),
  };
  const without = planFamily(base);
  const withFlag = planFamily({ ...base, level_days: true });
  eq(JSON.stringify(withFlag.rows), JSON.stringify(without.rows), "same rows");
  eq(withFlag.level_days.length > 0, true, "and the level records are present when asked");
});
