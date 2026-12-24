import assert from "node:assert/strict";
import test from "node:test";
import { factorMismatch, masterFactorOf, unconfirmedMismatches } from "./aslUomFactor.js";

const conversions = [
  { from_uom_code: "NOS", to_uom_code: "MTR", conversion_factor: "300.000000", active: true, variable_conversion: false },
  { from_uom_code: "ROLL", to_uom_code: "MTR", conversion_factor: null, active: true, variable_conversion: true },
  { from_uom_code: "BOX", to_uom_code: "MTR", conversion_factor: "10", active: false, variable_conversion: false },
];

test("master factor: fixed active conversion, 1 for base, null otherwise", () => {
  assert.equal(masterFactorOf(conversions, "nos", "MTR"), 300);
  assert.equal(masterFactorOf(conversions, "MTR", "MTR"), 1);
  assert.equal(masterFactorOf(conversions, "ROLL", "MTR"), null);
  assert.equal(masterFactorOf(conversions, "BOX", "MTR"), null);
  assert.equal(masterFactorOf(conversions, "", "MTR"), null);
});

test("the old silent default 1 for NOS -> MTR is a mismatch; the deliberate 400 is too, but only 300 matches", () => {
  assert.deepEqual(factorMismatch({ uom_code: "NOS", conversion_factor: "1" }, conversions, "MTR"), { master: 300, entered: 1 });
  assert.deepEqual(factorMismatch({ uom_code: "NOS", conversion_factor: "400" }, conversions, "MTR"), { master: 300, entered: 400 });
  assert.equal(factorMismatch({ uom_code: "NOS", conversion_factor: "300" }, conversions, "MTR"), null);
  assert.equal(factorMismatch({ uom_code: "ROLL", conversion_factor: "5" }, conversions, "MTR"), null, "no master factor: nothing to compare");
});

test("unconfirmed: changed/new mismatches need a tick, untouched saved rows do not", () => {
  const rows = [
    { uom_code: "NOS", conversion_factor: "400", original_uom: "NOS", original_factor: "400", confirmed: false },
    { uom_code: "NOS", conversion_factor: "400", original_uom: "NOS", original_factor: "300", confirmed: false },
    { uom_code: "NOS", conversion_factor: "1", confirmed: true },
    { uom_code: "NOS", conversion_factor: "1" },
  ];
  assert.equal(unconfirmedMismatches(rows, conversions, "MTR").length, 2);
});
