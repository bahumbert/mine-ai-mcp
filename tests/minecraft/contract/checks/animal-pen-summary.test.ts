// The pen exit's per-arm summary (plan 2026-12-14-animal-farm-capture-a3, task c1b, from b1e; arms renamed by plan 2026-12-14-animal-farm-capture-a4, task d1a): counts, losses with their crossing phase, the ranges of the legs, the settle reads and the gaps at the open, and the task each arm rests on.
import assert from "node:assert/strict";
import test from "node:test";
import { RESTS_ON, summarizeArms } from "./animal-pen-summary.ts";

const row = (outcome: string, extra: Record<string, unknown> = {}) => ({ outcome, allInTicks: 20, ticks: 380, feet: { far: { x: 0.5, z: 5.8 }, shut: { x: 0.5, z: -0.7 } }, crossings: [], ...extra });

test("an arm's summary counts kept rows and names each loss, a cow outside or a gate left open, with its crossing phases", () => {
  const summary = summarizeArms({
    "N9#1": row("kept"),
    "N9#2": row("cow outside", { crossings: [{ cow: 0, dir: "in", phase: "in" }, { cow: 0, dir: "out", phase: "shut" }] }),
    "N9#3": row("gate open"),
  });
  assert.equal(summary.N9!.n, 3);
  assert.equal(summary.N9!.kept, 1);
  assert.deepEqual(summary.N9!.losses, [
    { trial: "N9#2", outcome: "cow outside", crossings: ["in at in", "out at shut"] },
    { trial: "N9#3", outcome: "gate open", crossings: [] },
  ]);
});

test("an arm's summary gives the min and max of the all-inside ticks, the ticks and each stop's x and z", () => {
  const summary = summarizeArms({
    "N1#1": row("kept", { allInTicks: 20, ticks: 377, feet: { far: { x: 0.5, z: 5.76 } } }),
    "N1#2": row("kept", { allInTicks: 40, ticks: 395, feet: { far: { x: 0.4, z: 5.5 } } }),
  });
  assert.deepEqual(summary.N1!.allInTicks, { min: 20, max: 40 });
  assert.deepEqual(summary.N1!.ticks, { min: 377, max: 395 });
  assert.deepEqual(summary.N1!.stops.far, { x: { min: 0.4, max: 0.5 }, z: { min: 5.5, max: 5.76 } });
});

test("a row that threw counts in n and in threw, never in the ranges, and a row without stops still counts", () => {
  const summary = summarizeArms({ "N2#1": { threw: "no answer" }, "N1#1": { outcome: "kept", ticks: 300 } });
  assert.equal(summary.N2!.n, 1);
  assert.equal(summary.N2!.threw, 1);
  assert.equal(summary.N2!.allInTicks, null);
  assert.equal(summary.N1!.kept, 1);
  assert.deepEqual(summary.N1!.stops, {});
});

test("an arm's summary gives the range of its legs' farthest gaps, of the three settle reads, and of the gaps at the open", () => {
  const summary = summarizeArms({
    "N2#1": row("kept", {
      legs: { in: [{ farthestGap: 2.4 }, { farthestGap: 3.9 }], lure: [{ farthestGap: 1.8 }], lane: [{ farthestGap: 2.9 }] },
      settle: [[1.2, 1.4], [2.0, 2.2], [2.9, 3.1]],
      openGaps: { toDoor: [4.1, 3.6], between: 1.7 },
    }),
    "N2#2": row("kept", {
      legs: { in: [{ farthestGap: 2.0 }], lure: [], lane: [{ farthestGap: 3.3 }] },
      settle: [[1.0, 1.5], [1.9, 2.5], [2.7, 3.0]],
      openGaps: { toDoor: [3.8, 4.4], between: 1.9 },
    }),
  });
  assert.deepEqual(summary.N2!.legGap, { min: 1.8, max: 3.9 });
  assert.deepEqual(summary.N2!.settleGap, [{ min: 1.0, max: 1.5 }, { min: 1.9, max: 2.5 }, { min: 2.7, max: 3.1 }]);
  assert.deepEqual(summary.N2!.openToDoor, { min: 3.6, max: 4.4 });
  assert.deepEqual(summary.N2!.openBetween, { min: 1.7, max: 1.9 });
});

test("a one-cow row has no gap between cows at the open, and the summary leaves it out of that range", () => {
  const summary = summarizeArms({ "N1#1": row("kept", { openGaps: { toDoor: [3.2], between: null } }) });
  assert.deepEqual(summary.N1!.openToDoor, { min: 3.2, max: 3.2 });
  assert.equal(summary.N1!.openBetween, null);
});

test("every arm says which task rests on it, as the plan's task d1a names them", () => {
  assert.equal(RESTS_ON.N1, "b5b (exit N)");
  assert.equal(RESTS_ON.N1o, "b5b (exit N)");
  assert.equal(RESTS_ON.N2, "b5b (exit N), b7");
  assert.match(RESTS_ON.N9!, /^b5b \(admission: the largest size kept\)$/u);
  assert.equal(RESTS_ON.A2, "-a4 (control)");
  assert.equal(summarizeArms({ "N2#1": row("kept") }).N2!.restsOn, "b5b (exit N), b7");
});

test("RESTS_ON names every arm of the schedule and no other", () => {
  assert.deepEqual(Object.keys(RESTS_ON).sort(), ["A2", "N1", "N1o", "N2", "N9"]);
});
