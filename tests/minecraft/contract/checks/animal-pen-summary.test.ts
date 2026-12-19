// The pen exit's per-arm summary (plan 2026-12-14-animal-farm-capture-a3, task c1b, from b1e): counts, losses with their crossing phase, the ranges of the legs, the settle reads and the gaps at the open, and the task each arm rests on.
import assert from "node:assert/strict";
import test from "node:test";
import { RESTS_ON, summarizeArms } from "./animal-pen-summary.ts";

const row = (outcome: string, extra: Record<string, unknown> = {}) => ({ outcome, allInTicks: 20, ticks: 380, feet: { far: { x: 0.5, z: 5.8 }, shut: { x: 0.5, z: -0.7 } }, crossings: [], ...extra });

test("an arm's summary counts kept rows and names each loss, a cow outside or a gate left open, with its crossing phases", () => {
  const summary = summarizeArms({
    "P9#1": row("kept"),
    "P9#2": row("cow outside", { crossings: [{ cow: 0, dir: "in", phase: "in" }, { cow: 0, dir: "out", phase: "shut" }] }),
    "P9#3": row("gate open"),
  });
  assert.equal(summary.P9!.n, 3);
  assert.equal(summary.P9!.kept, 1);
  assert.deepEqual(summary.P9!.losses, [
    { trial: "P9#2", outcome: "cow outside", crossings: ["in at in", "out at shut"] },
    { trial: "P9#3", outcome: "gate open", crossings: [] },
  ]);
});

test("an arm's summary gives the min and max of the all-inside ticks, the ticks and each stop's x and z", () => {
  const summary = summarizeArms({
    "P1#1": row("kept", { allInTicks: 20, ticks: 377, feet: { far: { x: 0.5, z: 5.76 } } }),
    "P1#2": row("kept", { allInTicks: 40, ticks: 395, feet: { far: { x: 0.4, z: 5.5 } } }),
  });
  assert.deepEqual(summary.P1!.allInTicks, { min: 20, max: 40 });
  assert.deepEqual(summary.P1!.ticks, { min: 377, max: 395 });
  assert.deepEqual(summary.P1!.stops.far, { x: { min: 0.4, max: 0.5 }, z: { min: 5.5, max: 5.76 } });
});

test("a row that threw counts in n and in threw, never in the ranges, and a row without stops still counts", () => {
  const summary = summarizeArms({ "P2#1": { threw: "no answer" }, "P1#1": { outcome: "kept", ticks: 300 } });
  assert.equal(summary.P2!.n, 1);
  assert.equal(summary.P2!.threw, 1);
  assert.equal(summary.P2!.allInTicks, null);
  assert.equal(summary.P1!.kept, 1);
  assert.deepEqual(summary.P1!.stops, {});
});

test("an arm's summary gives the range of its legs' farthest gaps, of the three settle reads, and of the gaps at the open", () => {
  const summary = summarizeArms({
    "P2#1": row("kept", {
      legs: { in: [{ farthestGap: 2.4 }, { farthestGap: 3.9 }], lure: [{ farthestGap: 1.8 }], lane: [{ farthestGap: 2.9 }] },
      settle: [[1.2, 1.4], [2.0, 2.2], [2.9, 3.1]],
      openGaps: { toDoor: [4.1, 3.6], between: 1.7 },
    }),
    "P2#2": row("kept", {
      legs: { in: [{ farthestGap: 2.0 }], lure: [], lane: [{ farthestGap: 3.3 }] },
      settle: [[1.0, 1.5], [1.9, 2.5], [2.7, 3.0]],
      openGaps: { toDoor: [3.8, 4.4], between: 1.9 },
    }),
  });
  assert.deepEqual(summary.P2!.legGap, { min: 1.8, max: 3.9 });
  assert.deepEqual(summary.P2!.settleGap, [{ min: 1.0, max: 1.5 }, { min: 1.9, max: 2.5 }, { min: 2.7, max: 3.1 }]);
  assert.deepEqual(summary.P2!.openToDoor, { min: 3.6, max: 4.4 });
  assert.deepEqual(summary.P2!.openBetween, { min: 1.7, max: 1.9 });
});

test("a one-cow row has no gap between cows at the open, and the summary leaves it out of that range", () => {
  const summary = summarizeArms({ "P1#1": row("kept", { openGaps: { toDoor: [3.2], between: null } }) });
  assert.deepEqual(summary.P1!.openToDoor, { min: 3.2, max: 3.2 });
  assert.equal(summary.P1!.openBetween, null);
});

test("every arm says which task rests on it, as the plan's task c1b names them", () => {
  assert.equal(RESTS_ON.P1, "b5b (exit A)");
  assert.equal(RESTS_ON.P1o, "b5b (exit A)");
  assert.equal(RESTS_ON.P2, "b5b (exit A), b7");
  assert.match(RESTS_ON.P9!, /^b5b\b/u);
  assert.equal(summarizeArms({ "P2#1": row("kept") }).P2!.restsOn, "b5b (exit A), b7");
});
