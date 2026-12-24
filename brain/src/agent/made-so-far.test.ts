// Tests the objective's carried changes and completed-step history.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { newWork } from "./work.ts";
import { endTexts, madeSoFar, madeText, noteDone, observe } from "./made-so-far.ts";

// Each objective end: how it is recorded, its progress, the reason it is narrated with, and the label of the record.
test("endTexts records a done, a failed with no done step, and a failed after a done step", () => {
  const done = { gained: [], used: [], doneSteps: 1, doneLabels: [], stepsTaken: 1, minutes: 0 };
  const partly = { gained: [{ item: "oak_log", count: 4 }], used: [], doneSteps: 1, doneLabels: [], stepsTaken: 2, minutes: 0 };
  const rows: Array<[string, Parameters<typeof endTexts>[0], number, "done" | "failed", string, ReturnType<typeof endTexts>]> = [
    ["a done objective: recorded done, its detail the reason", done, 1, "done", "Mia has 10 logs", { recorded: "done", progress: "carried no change compared with the start; 1 step succeeded", reason: '"Mia has 10 logs"', label: "done" }],
    ["a failure with no done step: recorded failed, no progress in the reason", null, 0, "failed", "no logs", { recorded: "failed", progress: "carried change unknown; 0 steps succeeded", reason: '"no logs"', label: "failed" }],
    ["a failure after a done step: recorded partly, its progress in the reason", partly, 1, "failed", "no more", { recorded: "partly", progress: "carried +4 oak_log compared with the start; 1 step succeeded", reason: '"no more"; carried +4 oak_log compared with the start; 1 step succeeded', label: "partly done" }],
  ];
  for (const [name, made, doneSteps, outcome, detail, want] of rows) assert.deepEqual(endTexts(made, doneSteps, outcome, detail), want, name);
});

test("the made text says one step in the singular, and the plural otherwise", () => {
  const made = { gained: [], used: [], doneSteps: 1, doneLabels: [], stepsTaken: 1, minutes: 0 };
  assert.equal(madeText(null, 1), "carried change unknown; 1 step succeeded");
  assert.equal(madeText(made, 1), "carried no change compared with the start; 1 step succeeded");
  assert.equal(madeText(made, 2), "carried no change compared with the start; 2 steps succeeded");
});

test("keeps the first inventory and computes sorted rises and falls", () => {
  const work = newWork({ text: "test", requester: null, purpose: null });
  const snapshot = new FakeRuntime().snapshot;
  const first = { ...snapshot, inventory: [{ name: "oak_log", count: 1 }, { name: "oak_log", count: 1 }, { name: "coal", count: 3 }] };
  const last = { ...snapshot, inventory: [{ name: "oak_log", count: 14 }, { name: "cooked_beef", count: 3 }, { name: "coal", count: 1 }] };
  assert.equal(madeSoFar(work, 0), null);
  observe(work, first, 1000);
  observe(work, last, 61000);
  observe(work, null, 62000);
  work.taken = 3;
  assert.deepEqual(madeSoFar(work, 121000), { gained: [{ item: "oak_log", count: 12 }, { item: "cooked_beef", count: 3 }], used: [{ item: "coal", count: 2 }], doneSteps: 0, doneLabels: [], stepsTaken: 3, minutes: 2 });
});

test("orders equal changes by name and floors elapsed minutes", () => {
  const work = newWork({ text: "test", requester: null, purpose: null });
  const snapshot = new FakeRuntime().snapshot;
  observe(work, { ...snapshot, inventory: [{ name: "zinc", count: 4 }, { name: "apple", count: 4 }, { name: "coal", count: 7 }] }, 1000);
  observe(work, { ...snapshot, inventory: [{ name: "zinc", count: 2 }, { name: "apple", count: 2 }, { name: "coal", count: 1 }, { name: "wood", count: 3 }, { name: "bread", count: 3 }] }, 1001);
  const before = madeSoFar(work, 60999)!;
  assert.deepEqual(before.gained, [{ item: "bread", count: 3 }, { item: "wood", count: 3 }]);
  assert.deepEqual(before.used, [{ item: "coal", count: 6 }, { item: "apple", count: 2 }, { item: "zinc", count: 2 }]);
  assert.equal(before.minutes, 0);
  assert.equal(madeSoFar(work, 61000)?.minutes, 1);
});

test("counts repeated successes while keeping only distinct recent labels", () => {
  const work = newWork({ text: "test", requester: null, purpose: null });
  observe(work, new FakeRuntime().snapshot, 0);
  noteDone(work, "repeated");
  noteDone(work, "repeated");
  assert.deepEqual(madeSoFar(work, 0)?.doneLabels, ["repeated"]);
  for (let i = 0; i < 25; i++) noteDone(work, `step ${i}`);
  const made = madeSoFar(work, 0)!;
  assert.equal(made.doneSteps, 27);
  assert.equal(made.doneLabels.length, 20);
  assert.equal(made.doneLabels[0], "step 5");
  assert.equal(made.doneLabels[19], "step 24");
});
