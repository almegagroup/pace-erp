/*
 * Parity of the browser's instant replay (frontend mtsLevelSim.js) against the real family planner.
 * No edit: the replay must equal the engine. With an edit: where it differs is the documented drift (design doc "Known drift");
 * this test prints the numbers instead of loosening anything.
 */
import { planFamily, type FamilyPlannerInput } from "./mts_family_planner.logic.ts";
import { simulateLevels } from "../../../../../frontend/src/pages/dashboard/procurement/planning/mtsLevelSim.js";

const add = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const AS_OF = "2026-12-01"; const END = "2027-03-31";
const days: string[] = []; for (let d = AS_OF; d <= END; d = add(d, 1)) days.push(d);
const pol = (id: string, target: number, critical: number) => ({ material_id: id, target_days: target, critical_days: critical, vendor_moq_qty_base: null, order_multiple_qty_base: null, configured_lead_time_days: null, cycle_days: 30,
  vendor_options: [{ vendor_id: "V", lead_time_days: 5, moq_qty_base: null, order_multiple_qty_base: null, unit_cost: 1, cycle_days: 30 }] });

function family(kind: "mhec" | "single" | "group_only" | "zero"): FamilyPlannerInput {
  const base = { as_of: AS_OF, horizon_end: END, confirmed_arrivals: [] as any[], plan_buys: false, level_days: true, unshipped_keys: new Set<string>() };
  if (kind === "single") return { ...base, opening_qty_by_material: { M: 60000 }, own_demand: days.map((d) => ({ material_id: "M", required_by: d, qty_base: 1000 })), group_demand: [], policies: [pol("M", 30, 15)] } as any;
  if (kind === "zero") return { ...base, opening_qty_by_material: { M: 5000 }, own_demand: [], group_demand: [], policies: [pol("M", 30, 15)] } as any;
  if (kind === "group_only") return { ...base, opening_qty_by_material: { A: 30000, B: 20000 }, own_demand: [],
    group_demand: days.map((d) => ({ group_id: "G", candidates: ["A", "B"], required_by: d, qty_base: 900 })), policies: [pol("A", 30, 15), pol("B", 30, 15)] } as any;
  // MHEC-like: A exclusive + group P (A,B) + group Q (A,B,C), a receipt of C.
  return { ...base, opening_qty_by_material: { A: 17000, B: 75000, C: 26000 },
    own_demand: days.map((d) => ({ material_id: "A", required_by: d, qty_base: 110 })),
    group_demand: [
      ...days.map((d) => ({ group_id: "P", candidates: ["A", "B"], required_by: d, qty_base: 45 })),
      ...days.map((d) => ({ group_id: "Q", candidates: ["A", "B", "C"], required_by: d, qty_base: 1400 })),
    ],
    confirmed_arrivals: [{ material_id: "C", eta_to_plant: "2026-12-29", qty_base: 25000, source_key: "A|C|0|X" }],
    policies: [pol("A", 30, 20), pol("B", 30, 20), pol("C", 30, 20)] } as any;
}

type Run = ReturnType<typeof planFamily>;
function toSim(run: Run, input: FamilyPlannerInput) {
  const key = (k: string, id: string) => `${k}|${id}`;
  const ownUse = (id: string, d: string) => input.own_demand.filter((x) => x.material_id === id && x.required_by === d).reduce((s, x) => s + x.qty_base, 0);
  const grpUse = (id: string, d: string) => input.group_demand.filter((x) => x.group_id === id && x.required_by === d).reduce((s, x) => s + x.qty_base, 0);
  const levels = run.level_policies.map((p) => ({
    label: key(p.level_kind, p.level_id), members: [...p.members], target_days: p.target_days ?? undefined, max_days: p.desired_days ?? undefined,
    days: run.level_days.map((r) => {
      const l = r.levels.find((x) => x.level_kind === p.level_kind && x.level_id === p.level_id);
      return { day: r.day, use: p.level_kind === "OWN" ? ownUse(p.level_id, r.day) : grpUse(p.level_id, r.day), reserve: l?.reserve_qty ?? 0 };
    }),
  }));
  const events = run.level_events.filter((e) => e.kind !== "RECEIPT").map((e) => ({ day: e.day, level: key(e.level_kind, e.level_id ?? ""), kind: e.kind, qty: e.qty, wanted: e.wanted, shortfall: e.shortfall, pool_before: e.pool_before }));
  return { levels, pool: run.level_days.map((r) => ({ day: r.day, qty: r.pool_qty })), events };
}

function compare(sim: any, engine: Run) {
  let poolMax = 0; let levelMax = 0; let daysOff = 0;
  for (const p of sim.pool) { const e = engine.level_days.find((r) => r.day === p.day); if (e) poolMax = Math.max(poolMax, Math.abs(p.after - e.pool_qty)); }
  for (const l of sim.levels) for (const row of l.rows) {
    const [kind, id] = l.label.split("|");
    const e = engine.level_days.find((r) => r.day === row.day)?.levels.find((x) => x.level_kind === kind && x.level_id === id);
    if (!e) continue;
    const diff = Math.abs(row.closing - e.reserve_qty);
    levelMax = Math.max(levelMax, diff); if (diff > 1) daysOff += 1;
  }
  return { poolMax: Math.round(poolMax), levelMax: Math.round(levelMax), daysOff };
}

const SHAPES = ["mhec", "single", "group_only", "zero"] as const;

for (const shape of SHAPES) {
  Deno.test(`parity (${shape}): no edit — the replay equals the engine`, () => {
    const input = family(shape);
    const run = planFamily(input);
    const sim = simulateLevels({ ...toSim(run, input), lots: [] });
    const r = compare(sim, run);
    if (r.poolMax > 1 || r.levelMax > 1) throw new Error(`no-edit parity failed for ${shape}: ${JSON.stringify(r)}`);
  });
}

for (const shape of ["mhec", "group_only", "single"] as const) {
  Deno.test(`parity (${shape}): one added lot — report the drift`, () => {
    const input = family(shape);
    const mat = shape === "mhec" ? "C" : shape === "group_only" ? "A" : "M";
    const lot = { material_id: mat, plant_eta: add(AS_OF, 40), qty_base: 20000 };
    const base = planFamily(input);
    const edited = planFamily({ ...input, manual_lots: [lot] } as any);
    const sim = simulateLevels({ ...toSim(base, input), lots: [{ day: lot.plant_eta, qty: lot.qty_base, material: lot.material_id }] });
    const r = compare(sim, edited);
    console.log(`DRIFT add-lot ${shape}: ${JSON.stringify(r)}`);
    // Known drift (design doc): a family where one material serves only some levels (mhec) can differ on the days the engine
    // moves a Min date or holds a refill back. Everything else must match to 1 KG.
    const allowedDays = shape === "mhec" ? 30 : 0;
    if (r.daysOff > allowedDays || (shape !== "mhec" && (r.poolMax > 1 || r.levelMax > 1))) throw new Error(`parity drift grew for ${shape}: ${JSON.stringify(r)}`);
  });
  Deno.test(`parity (${shape}): one removed receipt — report the drift`, () => {
    const input = family(shape);
    if (!input.confirmed_arrivals.length) return;
    const base = planFamily(input);
    const arrival = input.confirmed_arrivals[0];
    const edited = planFamily({ ...input, confirmed_arrivals: [] } as any);
    const sim = simulateLevels({ ...toSim(base, input), lots: [{ day: arrival.eta_to_plant as string, qty: -arrival.qty_base, material: arrival.material_id }] });
    const r = compare(sim, edited);
    console.log(`DRIFT remove-receipt ${shape}: ${JSON.stringify(r)}`);
    if (r.daysOff > 0 || r.poolMax > 1) throw new Error(`parity drift grew for remove-receipt ${shape}: ${JSON.stringify(r)}`);
  });
}
