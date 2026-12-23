// The misses of one objective: which explore results count as a fruitless search of a target (spec 2026-12-16-l6-explore-enough D2).
import assert from "node:assert/strict";
import test from "node:test";
import type { ExploreOutcome } from "../skills.ts";
import { countExplore, Misses } from "./searches.ts";

const MIN = 60_000;
/** A walk that went its whole way and found nothing, for `target`; `over` changes any field. */
const missed = (target: string | null, over: Partial<ExploreOutcome> = {}): ExploreOutcome => ({ target, label: target, found: false, complete: true, known: false, ...over });

/** Notes the same result `times` times, each of `ms`. */
function noteTimes(misses: Misses, outcome: ExploreOutcome, times: number, ms = MIN): void {
  for (let i = 0; i < times; i++) misses.note(outcome, ms);
}

test("complete walks that found nothing count one miss each for their target, with their minutes", () => {
  const misses = new Misses();
  assert.equal(misses.worst(), null);
  misses.note(missed("sheep"), 2 * MIN);
  misses.note(missed("sheep"), 3 * MIN);
  assert.deepEqual(misses.worst(), { target: "sheep", label: "sheep", times: 2, minutes: 5 });
});

test("the words sent for one target (sheep, white_wool) count together, the target is what is shown by its latest word", () => {
  const misses = new Misses();
  noteTimes(misses, missed("sheep", { label: "sheep" }), 3);
  misses.note(missed("sheep", { label: "white_wool" }), MIN);
  assert.deepEqual(misses.worst(), { target: "sheep", label: "white_wool", times: 4, minutes: 4 });
});

test("two targets count apart: the worst is the one missed most, the one that took longer among equals", () => {
  const misses = new Misses();
  noteTimes(misses, missed("sheep"), 2);
  noteTimes(misses, missed("iron_ore"), 3);
  assert.equal(misses.worst()?.target, "iron_ore");
  noteTimes(misses, missed("sheep"), 2);
  assert.deepEqual(misses.worst(), { target: "sheep", label: "sheep", times: 4, minutes: 4 });
  const tied = new Misses();
  noteTimes(tied, missed("iron_ore"), 3, MIN);
  noteTimes(tied, missed("sheep"), 3, 5 * MIN);
  assert.equal(tied.worst()?.target, "sheep", "equal counts: the longer search");
  noteTimes(tied, missed("iron_ore"), 1, 20 * MIN);
  assert.equal(tied.worst()?.target, "iron_ore", "one more miss wins over minutes");
});

test("a find clears the count of its target only", () => {
  const misses = new Misses();
  noteTimes(misses, missed("sheep"), 3);
  noteTimes(misses, missed("iron_ore"), 1);
  misses.note(missed("sheep", { found: true, known: true }), MIN);
  assert.equal(misses.worst()?.target, "iron_ore");
  assert.equal(misses.worst()?.times, 1);
  noteTimes(misses, missed("sheep"), 1);
  assert.equal(misses.worst()?.times, 1, "after the find, sheep starts again from one");
});

test("a walk with no target, and a walk cut short, count nothing and keep the count", () => {
  const misses = new Misses();
  noteTimes(misses, missed("sheep"), 2);
  noteTimes(misses, missed(null), 5);
  noteTimes(misses, missed("sheep", { complete: false }), 5);
  assert.deepEqual(misses.worst(), { target: "sheep", label: "sheep", times: 2, minutes: 2 });
  assert.equal(new Misses().worst(), null);
  const alone = new Misses();
  noteTimes(alone, missed(null), 5);
  assert.equal(alone.worst(), null);
});

test("the first walk whose report names a place for a target is remembered, no miss; the next one is a miss; each target has its own first", () => {
  const misses = new Misses();
  misses.note(missed("sheep", { known: true }), 4 * MIN);
  misses.note(missed("cow", { known: true }), MIN);
  assert.equal(misses.worst(), null, "a place for sheep is no place for cow");
  misses.note(missed("sheep", { known: true }), 2 * MIN);
  assert.deepEqual(misses.worst(), { target: "sheep", label: "sheep", times: 1, minutes: 2 });
  misses.note(missed("sheep"), MIN);
  misses.note(missed("sheep", { known: true }), MIN);
  assert.equal(misses.worst()?.times, 3, "named or not, later walks count; the remembered place stays");
});

test("a find forgets the remembered place: the next known walk of that target is a first one again", () => {
  const misses = new Misses();
  misses.note(missed("sheep", { known: true }), MIN);
  misses.note(missed("sheep", { found: true, known: true }), MIN);
  misses.note(missed("sheep", { known: true }), MIN);
  assert.equal(misses.worst(), null);
});

test("countExplore: no target and a cut-short walk count nothing, a find clears, the first named place is remembered, later walks miss", () => {
  const none = new Set<string>();
  assert.deepEqual(countExplore(missed(null), none), { kind: "none" });
  assert.deepEqual(countExplore(missed("sheep", { complete: false }), none), { kind: "none" });
  assert.deepEqual(countExplore(missed("sheep", { complete: false, found: true }), none), { kind: "found", target: "sheep" }, "a find counts even from a cut-short walk");
  assert.deepEqual(countExplore(missed("sheep", { known: true }), none), { kind: "placed", target: "sheep" });
  assert.deepEqual(countExplore(missed("sheep", { known: true }), new Set(["sheep"])), { kind: "missed", target: "sheep", label: "sheep" });
  assert.deepEqual(countExplore(missed("sheep", { known: true }), new Set(["cow"])), { kind: "placed", target: "sheep" }, "a place for cow is no place for sheep");
  assert.deepEqual(countExplore(missed("sheep", { label: null }), none), { kind: "missed", target: "sheep", label: "sheep" }, "no word sent: the target");
});
