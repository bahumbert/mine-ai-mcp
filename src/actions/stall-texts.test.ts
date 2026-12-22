// The stop texts of a stalled tend, smelt or lead name the next step the model can take (plan 2026-12-22-level6-leftovers-runtime T4). The codes stay as they are: the brain reads them.
import assert from "node:assert/strict";
import test from "node:test";
import { smeltItemOutcomes } from "./smelt-item/contract.js";
import { tendCropsOutcomes } from "./tend-crops/contract.js";

test("a stalled tend says to tend the farm again for what is left", () => {
  assert.equal(
    tendCropsOutcomes.stalled(60, 1200, 3),
    "[TEND_STALLED] No cell changed for 60 s and 1200 world ticks (walked 3 blocks meanwhile). Tend the farm again for what is left.",
  );
  assert.equal(
    tendCropsOutcomes.stalled(60, null, 0),
    "[TEND_STALLED] No cell changed for 60 s and unknown world ticks (walked 0 blocks meanwhile). Tend the farm again for what is left.",
  );
});

test("a smelt stopped short of its count says the step the codes name, and the stall step names another furnace", () => {
  assert.equal(
    smeltItemOutcomes.stalled(1, 3, 2, 0, 0.5),
    "[SMELT_STALLED] Furnace cook progress stopped at 50%; retrieved 1/3 cooked, 2 raw, and 0 fuel. Smelt the raw items again for what is left, with another furnace if this one stops again.",
  );
  assert.equal(
    smeltItemOutcomes.fuelStarved(0, 3, 3, 0),
    "[SMELT_FUEL_STARVED] Furnace fuel was exhausted with input remaining; retrieved 0/3 cooked, 3 raw, and 0 fuel. Smelt the raw items again with more fuel.",
  );
  assert.equal(
    smeltItemOutcomes.safetyTimeout(2, 3, 1, 0, null),
    "[SMELT_SAFETY_TIMEOUT] Furnace transaction reached its outer safety limit at unknown progress; retrieved 2/3 cooked, 1 raw, and 0 fuel. Smelt the raw items again.",
  );
});

test("a smelt at its full count ends with no furnace step: the same text ends a succeeded smelt", () => {
  // The bound of the step: one short of the count gets it (above), the count itself does not.
  const full = [
    smeltItemOutcomes.stalled(3, 3, 0, 0, 1),
    smeltItemOutcomes.fuelStarved(3, 3, 0, 0),
    smeltItemOutcomes.safetyTimeout(3, 3, 0, 0, 1),
  ];
  assert.deepEqual(full, [
    "[SMELT_STALLED] Furnace cook progress stopped at 100%; retrieved 3/3 cooked, 0 raw, and 0 fuel.",
    "[SMELT_FUEL_STARVED] Furnace fuel was exhausted with input remaining; retrieved 3/3 cooked, 0 raw, and 0 fuel.",
    "[SMELT_SAFETY_TIMEOUT] Furnace transaction reached its outer safety limit at 100% progress; retrieved 3/3 cooked, 0 raw, and 0 fuel.",
  ]);
});
