// The misses of one objective: which explore results count as a fruitless search of a target (spec 2026-12-16-l6-explore-enough D2).
import assert from "node:assert/strict";
import test from "node:test";
import type { ExploreOutcome } from "../skills.ts";
import { countExplore, Misses, RecentSearches, type Search } from "./searches.ts";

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

// ---- the last hour's searches (D3) ----------------------------------------------------------------------------------

const HOUR = 60 * MIN;

test("RecentSearches: misses of one target add up across objectives, most minutes first, with the last word sent", () => {
  const recent = new RecentSearches();
  assert.deepEqual(recent.view(0), []);
  recent.note(missed("sheep", { label: "sheep" }), 2 * MIN, 0);
  recent.note(missed("iron_ore"), 5 * MIN, 1 * MIN);
  recent.note(missed("sheep", { label: "white_wool" }), 4 * MIN, 2 * MIN);
  assert.deepEqual(recent.view(3 * MIN), [
    { target: "sheep", label: "white_wool", times: 2, minutes: 6 },
    { target: "iron_ore", label: "iron_ore", times: 1, minutes: 5 },
  ]);
});

test("RecentSearches: an entry is the last hour's up to 60 minutes old and gone after; the others of its target stay", () => {
  const recent = new RecentSearches();
  recent.note(missed("sheep"), 2 * MIN, 0);
  recent.note(missed("sheep"), 3 * MIN, 50 * MIN);
  assert.equal(recent.view(HOUR)[0]?.times, 2, "exactly 60 minutes old: still there");
  assert.deepEqual(recent.view(HOUR + 1), [{ target: "sheep", label: "sheep", times: 1, minutes: 3 }], "a millisecond past: the first leaves, the second stays");
  assert.deepEqual(recent.view(50 * MIN + HOUR + 1), []);
});

test("RecentSearches: a find removes its target and no other", () => {
  const recent = new RecentSearches();
  recent.note(missed("sheep"), MIN, 0);
  recent.note(missed("iron_ore"), MIN, MIN);
  recent.note(missed("sheep", { found: true, known: true }), MIN, 2 * MIN);
  assert.deepEqual(recent.view(3 * MIN).map((search) => search.target), ["iron_ore"]);
  recent.note(missed("sheep"), MIN, 3 * MIN);
  assert.equal(recent.view(4 * MIN).find((search) => search.target === "sheep")?.times, 1, "after the find, sheep starts again from one");
});

test("RecentSearches: the first walk that names a place for a target is no miss, the next is, as in Misses; a find forgets the place", () => {
  const recent = new RecentSearches();
  recent.note(missed("sheep", { known: true }), MIN, 0);
  recent.note(missed("cow", { known: true }), MIN, 0);
  assert.deepEqual(recent.view(MIN), [], "a place for sheep is no place for cow");
  recent.note(missed("sheep", { known: true }), 2 * MIN, MIN);
  assert.deepEqual(recent.view(2 * MIN), [{ target: "sheep", label: "sheep", times: 1, minutes: 2 }]);
  recent.note(missed("sheep", { found: true, known: true }), MIN, 2 * MIN);
  recent.note(missed("sheep", { known: true }), MIN, 3 * MIN);
  assert.deepEqual(recent.view(3 * MIN), [], "the find forgot the remembered place: the next known walk is a first one again");
});

test("RecentSearches: a place remembered exactly an hour ago still counts as a first, one remembered longer ago does not", () => {
  const remembered = new RecentSearches();
  remembered.note(missed("sheep", { known: true }), MIN, 0);
  remembered.note(missed("sheep", { known: true }), MIN, HOUR);
  assert.equal(remembered.view(HOUR)[0]?.times, 1, "60 minutes old: the place is remembered, this walk is the miss");
  const forgotten = new RecentSearches();
  forgotten.note(missed("sheep", { known: true }), MIN, 0);
  forgotten.note(missed("sheep", { known: true }), MIN, HOUR + 1);
  assert.deepEqual(forgotten.view(HOUR + 1), [], "past the hour the place is forgotten: this walk is a first one");
  forgotten.note(missed("sheep", { known: true }), MIN, HOUR + 2);
  assert.equal(forgotten.view(HOUR + 2)[0]?.times, 1, "and the next one is a miss");
});

test("RecentSearches: at most five targets, those with the most minutes", () => {
  const recent = new RecentSearches();
  ["a", "b", "c", "d", "e", "f", "g"].forEach((target, index) => recent.note(missed(target), (index + 1) * MIN, index));
  assert.deepEqual(recent.view(10).map((search) => search.target), ["g", "f", "e", "d", "c"]);
});

test("RecentSearches: the view is a copy: changing it changes no record", () => {
  const recent = new RecentSearches();
  recent.note(missed("sheep"), MIN, 0);
  const first = recent.view(MIN);
  (first as Search[]).pop();
  assert.equal(recent.view(MIN).length, 1);
});
