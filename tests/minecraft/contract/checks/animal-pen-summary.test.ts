// The pen exit's per-arm summary (plan 2026-12-14-animal-farm-capture-a2 task b1e, "Rows per arm per rate"): counts, losses with their crossing phase, ranges, and the task each arm rests on.
import assert from "node:assert/strict";
import test from "node:test";
import { RESTS_ON, summarizeArms } from "./animal-pen-summary.ts";

const row = (outcome: string, extra: Record<string, unknown> = {}) => ({ outcome, allInTicks: 20, ticks: 380, feet: { far: { x: 0.5, z: 5.8 }, shut: { x: 0.5, z: -0.7 } }, crossings: [], ...extra });

test("an arm's summary counts kept rows and names each loss, a cow outside or a gate left open, with its crossing phases", () => {
  const summary = summarizeArms({
    "Q9#1": row("kept"),
    "Q9#2": row("cow outside", { crossings: [{ cow: 0, dir: "in", phase: "in" }, { cow: 0, dir: "out", phase: "shut" }] }),
    "Q9#3": row("gate open"),
  });
  assert.equal(summary.Q9!.n, 3);
  assert.equal(summary.Q9!.kept, 1);
  assert.deepEqual(summary.Q9!.losses, [
    { trial: "Q9#2", outcome: "cow outside", crossings: ["in at in", "out at shut"] },
    { trial: "Q9#3", outcome: "gate open", crossings: [] },
  ]);
});

test("an arm's summary gives the min and max of the all-inside ticks, the ticks and each stop's x and z", () => {
  const summary = summarizeArms({
    "Q1#1": row("kept", { allInTicks: 20, ticks: 377, feet: { far: { x: 0.5, z: 5.76 } } }),
    "Q1#2": row("kept", { allInTicks: 40, ticks: 395, feet: { far: { x: 0.4, z: 5.5 } } }),
  });
  assert.deepEqual(summary.Q1!.allInTicks, { min: 20, max: 40 });
  assert.deepEqual(summary.Q1!.ticks, { min: 377, max: 395 });
  assert.deepEqual(summary.Q1!.stops.far, { x: { min: 0.4, max: 0.5 }, z: { min: 5.5, max: 5.76 } });
});

test("a row that threw counts in n and in threw, never in the ranges, and a row without stops (D3) still counts", () => {
  const summary = summarizeArms({ "Q2#1": { threw: "no answer" }, "D3#1": { outcome: "kept", ticks: 300 } });
  assert.equal(summary.Q2!.n, 1);
  assert.equal(summary.Q2!.threw, 1);
  assert.equal(summary.Q2!.allInTicks, null);
  assert.equal(summary.D3!.kept, 1);
  assert.deepEqual(summary.D3!.stops, {});
});

test("a discovery arm's rows are no loss: J's 'inside 0' is a count of cows that came in", () => {
  const summary = summarizeArms({ "J#1": row("inside 0"), "J#2": row("inside 1") });
  assert.deepEqual(summary.J!.losses, []);
  assert.deepEqual(summary.J!.outcomes, { "inside 0": 1, "inside 1": 1 });
});

test("every arm of the schedule says which task rests on it, as the plan's task b1e names them", () => {
  assert.equal(RESTS_ON.Q1, "b5");
  assert.equal(RESTS_ON.Q2, "b5, b7");
  assert.match(RESTS_ON.Q9!, /^b5\b/u);
  assert.equal(RESTS_ON.J, "b5's one-gate text");
  assert.equal(RESTS_ON.D3, "b1c's arm D, the control");
  assert.equal(summarizeArms({ "Q2#1": row("kept") }).Q2!.restsOn, "b5, b7");
});
