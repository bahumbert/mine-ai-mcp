// pen-visit: the words and reads a step that went into the pen ends on (plan 2026-12-19 l6-review-b-fixes Task 2).
import assert from "node:assert/strict";
import test from "node:test";
import { PEN_PLAN, FENCED, fencedRuntime, standAt } from "../agent/pen-census-fixtures.test.ts";
import type { CensusAnswer } from "../agent/pen-census.ts";
import type { PenCensus } from "../memory.ts";
import { areaKey } from "../runtime-client.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { fewerClause, gatesAfterVisit, visitBefore } from "./pen-visit.ts";

const census = (animals: PenCensus["animals"]): PenCensus => ({ seenAt: "t1", changedAt: "t1", animals, gateOpen: false, gateMissing: 0, gone: 0 });
const read = (animals: PenCensus["animals"]): CensusAnswer => ({ kind: "census", census: census(animals) });
const cows = (adults: number, young = 0): PenCensus["animals"] => [{ name: "cow", adults, young }];
const COW = (count: number) => ({ animal: "cow", count });
const BEFORE_UNREAD = "; your pen could not be counted before the visit";
const AFTER_UNREAD = "; your pen could not be counted after the visit";

test("fewerClause: a side that was not read says so and no number is taken from the other; a count read on both sides names the fall past the expected kills, on each side of the bound", () => {
  const sheep = { name: "sheep", adults: 4, young: 0 };
  const rows: { name: string; before: PenCensus | null; after: CensusAnswer; expected: { animal: string; count: number } | null; want: string }[] = [
    { name: "before not read", before: null, after: read(cows(2)), expected: COW(0), want: BEFORE_UNREAD },
    { name: "after not loaded", before: census(cows(2)), after: { kind: "not_loaded" }, expected: COW(0), want: AFTER_UNREAD },
    { name: "after failed", before: census(cows(2)), after: { kind: "failed", error: "boom" }, expected: null, want: AFTER_UNREAD },
    { name: "after no pen", before: census(cows(2)), after: { kind: "no_pen" }, expected: null, want: AFTER_UNREAD },
    { name: "neither side read", before: null, after: { kind: "not_loaded" }, expected: null, want: BEFORE_UNREAD + AFTER_UNREAD },
    { name: "a kind absent from after lost grown and young, less the kills", before: census(cows(2, 1)), after: read([]), expected: COW(1), want: "; 2 cow left your pen" },
    { name: "a kind absent from after, no kills expected", before: census(cows(2, 1)), after: read([sheep]), expected: null, want: "; 3 cow left your pen" },
    { name: "fall 3, 3 expected: nothing missing", before: census(cows(4, 1)), after: read(cows(2)), expected: COW(3), want: "" },
    { name: "fall 4, 3 expected: one more than asked", before: census(cows(4, 1)), after: read(cows(1)), expected: COW(3), want: "; 1 cow left your pen" },
    { name: "fall 2, 3 expected: fewer kills than asked is the hunt's own answer", before: census(cows(4, 1)), after: read(cows(3)), expected: COW(3), want: "" },
    { name: "both sides equal", before: census(cows(4, 1)), after: read(cows(4, 1)), expected: COW(0), want: "" },
    { name: "a kind that rose", before: census(cows(1)), after: read(cows(3)), expected: null, want: "" },
    { name: "the expected count belongs to its own kind only", before: census(cows(2)), after: read(cows(1)), expected: { animal: "sheep", count: 1 }, want: "; 1 cow left your pen" },
  ];
  for (const { name, before, after, expected, want } of rows) assert.equal(fewerClause(before, after, expected, "your pen"), want, name);
});

test("fewerClause: each kind with a fall is named in the order of the census before; a young one lost counts like a grown one", () => {
  const before = census([{ name: "sheep", adults: 3, young: 0 }, { name: "cow", adults: 2, young: 1 }, { name: "pig", adults: 1, young: 0 }]);
  const after = read([{ name: "cow", adults: 2, young: 0 }, { name: "sheep", adults: 1, young: 0 }, { name: "pig", adults: 1, young: 0 }]);
  assert.equal(fewerClause(before, after, null, "your pen"), "; 2 sheep left your pen; 1 cow left your pen");
});

test("visitBefore: the census read at once, or null when the pen cannot be read or the context has no reader", async () => {
  const seen = census(cows(2));
  assert.deepEqual(await visitBefore(contextFor(fencedRuntime(), { penCensus: async () => ({ kind: "census", census: seen }) })), seen);
  for (const answer of [{ kind: "not_loaded" }, { kind: "no_pen" }, { kind: "failed", error: "boom" }] as const) {
    assert.equal(await visitBefore(contextFor(fencedRuntime(), { penCensus: async () => answer })), null, answer.kind);
  }
  assert.equal(await visitBefore(contextFor(fencedRuntime())), null, "no reader in the context");
});

test("gatesAfterVisit: a walk out refused from inside a pen whose gates both read shut says they read shut and the bot is still inside, with the walk's error", async () => {
  const runtime = fencedRuntime(false);
  standAt(runtime, 0.5, -3.5);
  runtime.failNext.navigate = { error: "[NAVIGATION_STOPPED] An entity occupies the doorway" };
  assert.deepEqual(await gatesAfterVisit(contextFor(runtime), FENCED), { clause: "the gates of your pen read shut; you are still inside your pen: [NAVIGATION_STOPPED] An entity occupies the doorway" });
});

test("gatesAfterVisit: each way the gates read after a visit gives its clause, or stopped (the cull tests hold the walk and the use_gate calls)", async () => {
  const shut = fencedRuntime(false);
  assert.deepEqual(await gatesAfterVisit(contextFor(shut), FENCED), { clause: "the gates of your pen read shut" });
  assert.deepEqual(shut.submitted, [], "a gate that reads shut is not walked to");

  const unread = fencedRuntime(false);
  unread.openCells.delete(areaKey(PEN_PLAN.gates[0]!.x, PEN_PLAN.gates[0]!.y, PEN_PLAN.gates[0]!.z));
  assert.deepEqual(await gatesAfterVisit(contextFor(unread), FENCED), { clause: "a gate of your pen could not be read: pen build checks and shuts it" });

  const refused = fencedRuntime(true);
  refused.failNext.use_gate = { error: "the gate is too far" };
  assert.deepEqual(await gatesAfterVisit(contextFor(refused), FENCED), { clause: "the gates of your pen could not be shut: the gate is too far" });

  const lost = fencedRuntime(true);
  standAt(lost, 0.5, -3.5);
  lost.failNext.navigate = { error: "no route out" };
  assert.deepEqual(await gatesAfterVisit(contextFor(lost), FENCED), { clause: "the gates of your pen could not be shut: no route out" });

  const stopped = fencedRuntime(true);
  const controller = new AbortController();
  stopped.succeedEffects.navigate = () => controller.abort();
  assert.deepEqual(await gatesAfterVisit(contextFor(stopped, { signal: controller.signal }), FENCED), { stopped: true });
  assert.deepEqual(stopped.submitted.map((call) => call.tool), ["navigate"], "no use_gate follows a stop in the walk");
});
