// Tests of the pen's parts and bill, shared by the pen skill and the opportunity hints (plan 2026-12-20 ranching-sooner Task 2).
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { carriedParts, penBill, penBillCounts, penBillText } from "./pen-parts.ts";

const FENCE = { name: "oak_fence", count: 22 };
const OTHER_FENCE = { name: "spruce_fence", count: 10 };
const GATE = { name: "oak_fence_gate", count: 2 };

function runtimeWithTags(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.blockTags = {
    oak_fence: ["fences"],
    spruce_fence: ["fences"],
    oak_fence_gate: ["fence_gates"],
  };
  return runtime;
}

test("the bill of a size 5 pen: 22 fences and 2 gates, from the pen geometry at the smallest size", () => {
  const counts = penBillCounts();
  assert.equal(counts.size, 5);
  assert.equal(counts.fences, 22);
  assert.equal(counts.gates, 2);
  assert.equal(penBillCounts(9).fences, 38);
});

test("nothing carried: the short text at level 0, the whole line", () => {
  const bill = penBill({ fence: null, gate: null });
  assert.equal(bill.largest, null);
  assert.equal(
    penBillText(bill, 0),
    "- Pen: you have no pen; the smallest that takes animals, size 5, takes 22 fences and 2 fence gates (each of one kind of the game's fences and fence_gates); you carry 0 fences and 0 fence gates: get_items fetches the rest, then pen build.",
  );
});

test("nothing carried: the level 1 line", () => {
  assert.equal(penBillText(penBill({ fence: null, gate: null }), 1), "- Pen: none; size 5 takes 22 fences and 2 fence gates; you carry 0 and 0.");
});

test("a bill for one kind (forAnimal): level 1 names the kind (plan 2026-12-21-several-pens Task 8, row i)", () => {
  const line = penBillText({ ...penBill({ fence: null, gate: null }), forAnimal: "cow" }, 1);
  assert.equal(line, "- Pen: none for cow; size 5 takes 22 fences and 2 fence gates; you carry 0 and 0.");
});

test("a bill for one kind at level 0: the kind in the no-pen text, and `then pen do:\"build\",\"size\":5,\"animal\":\"cow\"` (the size the bill names, so the step can be sent as written) when no size is carried for (plan 2026-12-21-several-pens, review N1)", () => {
  const bill = { ...penBill({ fence: null, gate: null }), forAnimal: "cow" };
  assert.equal(penBillText(bill, 0), `- Pen: you have no pen for cow; the smallest that takes animals, size 5, takes 22 fences and 2 fence gates (each of one kind of the game's fences and fence_gates); you carry 0 fences and 0 fence gates: get_items fetches the rest, then pen do:"build","size":5,"animal":"cow".`);
  assert.equal(penBillText({ ...penBill({ fence: FENCE, gate: GATE }), forAnimal: "cow" }, 0), `- Pen: you have no pen for cow; you carry the 22 fences and 2 fence gates a size 5 pen takes (fences for size 5 at most).`);
});

test("the carried fences and gates are told apart: 3 fences and 1 gate in the short text and the level 1 line", () => {
  const bill = penBill({ fence: { name: "oak_fence", count: 3 }, gate: { name: "oak_fence_gate", count: 1 } });
  assert.equal(bill.largest, null);
  assert.equal(
    penBillText(bill, 0),
    "- Pen: you have no pen; the smallest that takes animals, size 5, takes 22 fences and 2 fence gates (each of one kind of the game's fences and fence_gates); you carry 3 fences and 1 fence gates: get_items fetches the rest, then pen build.",
  );
  assert.equal(penBillText(bill, 1), "- Pen: none; size 5 takes 22 fences and 2 fence gates; you carry 3 and 1.");
});

test("level 1 with enough parts: the short line, not the enough text", () => {
  assert.equal(penBillText(penBill({ fence: FENCE, gate: GATE }), 1), "- Pen: none; size 5 takes 22 fences and 2 fence gates; you carry 22 and 2.");
});

test("carriedParts reads the fences of one kind only: 22 of one and 10 of another give 22, never a sum", async () => {
  const runtime = runtimeWithTags();
  const parts = await carriedParts((names) => runtime.blockKinds(names), [FENCE, OTHER_FENCE, GATE]);
  assert.equal(penBill(parts).carriedFences, 22);
  assert.equal(penBill(parts).carriedGates, 2);
});

test("22 fences and 2 gates: the enough text, the largest size they make is 5", () => {
  const bill = penBill({ fence: FENCE, gate: GATE });
  assert.equal(bill.largest, 5);
  assert.equal(
    penBillText(bill, 0),
    "- Pen: you have no pen; you carry the 22 fences and 2 fence gates a size 5 pen takes (fences for size 5 at most).",
  );
});

test("38 fences and 2 gates: the largest size is 9", () => {
  assert.equal(penBill({ fence: { name: "oak_fence", count: 38 }, gate: GATE }).largest, 9);
});

test("a gate short for every size: no largest, even with fences enough", () => {
  assert.equal(penBill({ fence: { name: "oak_fence", count: 60 }, gate: null }).largest, null);
});

test("carriedParts reads the inventory each call: two calls through a counting reader make two reads", async () => {
  const runtime = runtimeWithTags();
  let reads = 0;
  const counting = (names: readonly string[]) => {
    reads += 1;
    return runtime.blockKinds(names);
  };
  await carriedParts(counting, [FENCE]);
  await carriedParts(counting, [FENCE]);
  assert.equal(reads, 2);
});
