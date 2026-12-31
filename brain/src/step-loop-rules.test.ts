import assert from "node:assert/strict";
import test from "node:test";
import type { StepRecord } from "./mind.ts";
import { Misses } from "./agent/searches.ts";
import { heldDropLead } from "./skills/held-drop.ts";
import type { ExploreOutcome } from "./skills.ts";
import { failureClass, loopVerdict, type LoopState } from "./step-loop-rules.ts";

const LIMITS = { maxSameStepInARow: 3, maxSkillFailuresInARow: 6, maxFruitlessExplores: 4 };

const failed = (step: string, detail: string): StepRecord => ({ step, outcome: "failed", detail });
const done = (step: string, detail: string): StepRecord => ({ step, outcome: "done", detail });

/** The state after `steps` ran, each leaving the inventory in `carried` (one entry per step). */
function stateAfter(steps: StepRecord[], carried: (string | null)[] = steps.map(() => "dirt:1")): LoopState {
  return { steps, carried, failing: { skill: "", count: 0 } };
}

function verdictOf(state: LoopState, skill = "collect_block", limits = LIMITS): string | null {
  return loopVerdict(state, state.steps.at(-1)!, skill, limits)?.text ?? null;
}

test("the same step failing the same way in a row ends the objective", () => {
  const lost = failed("collect 5 birch_log", "no birch_log within 64 blocks");
  assert.equal(verdictOf(stateAfter([lost, lost])), null);
  assert.equal(verdictOf(stateAfter([lost, lost, lost])), "collect 5 birch_log failed the same way 3 times in a row: no birch_log within 64 blocks");
});

// Plan 2026-12-27-fix-stuck-bots Task 5: the lead a held go_to puts before its detail differs only in numbers from walk to walk.
test("three held walks that differ only in numbers still end the objective", () => {
  const lead = (blocks: number, damage: number, health: number) => heldDropLead({ blocks, damage, health, criticalHealth: 6, takeable: true, carried: `No block carried to build with. In reach for collect_block: ${blocks} oak_log (nearest ${blocks} 63 0).` }, false);
  const walks = [lead(6, 3, 20), lead(7, 4, 19.5), lead(8, 5, 18)].map((words) => failed("go to -6 63 0", `${words}[NAVIGATION_STOPPED] Pathfinder stopped: no path.`));
  assert.match(verdictOf(stateAfter(walks), "go_to") ?? "", /^go to -6 63 0 failed the same way 3 times: You are held here: /u);
});

test("the same step done in a row with the inventory unchanged changed nothing; with it changing, it is the same step not reaching the objective", () => {
  const collect = done("collect 32 cobblestone", "collected 32 cobblestone");
  assert.equal(verdictOf(stateAfter([collect, collect, collect], ["a:1", "a:1", "a:1"])), "collect 32 cobblestone changed nothing 3 times in a row: collected 32 cobblestone");
  assert.equal(verdictOf(stateAfter([collect, collect, collect], ["a:1", "a:33", "a:65"])), "the same step (collect 32 cobblestone) was done 3 times in a row and the objective is not reached");
});

test("a drop that worked is never counted as gaining, whatever the inventory did", () => {
  const drop = done("drop 4 dirt", "dropped 4 dirt");
  assert.equal(verdictOf(stateAfter([drop, drop, drop], ["a:9", "a:5", "a:9"]), "drop_item"), "drop 4 dirt changed nothing 3 times in a row: dropped 4 dirt");
});

test("one job done part by part with the same step is no stuck step; a part named twice or not named ends it", () => {
  // One build step per stage: each record is that step done, `part` what it names as still the same job.
  const records = (...parts: (string | undefined)[]) => parts.map((part, index): StepRecord => ({ ...done("build house", `did part ${index}`), ...(part !== undefined && { goesOn: part }) }));
  const stuck = "the same step (build house) was done 3 times in a row and the objective is not reached";
  const verdict = (...parts: (string | undefined)[]) => verdictOf(stateAfter(records(...parts)), "build");
  assert.equal(verdict("a", "b", "c"), null);
  assert.equal(verdict("a", "b", undefined), null, "the newest is the finish");
  assert.equal(verdict("a", undefined, undefined), stuck);
  assert.equal(verdict(undefined, "b", "c"), stuck, "the oldest of the three did not go on");
  assert.equal(verdict("a", undefined, "c"), stuck, "the middle one did not go on");
  assert.equal(verdict("a", "b", "a"), stuck, "the part named twice");
  assert.equal(verdict("a", "a", "b"), stuck, "the part named twice");
  const same = { ...done("build house", "did the same"), goesOn: "a" };
  assert.equal(verdictOf(stateAfter([same, same, same]), "build"), "build house changed nothing 3 times in a row: did the same");
});

test("a store that worked is never counted as gaining, whatever the inventory did: the same store three times changed nothing", () => {
  const store = done("store all cobblestone at home", "stored 64 cobblestone in your home chest at 1 64 -2");
  assert.equal(verdictOf(stateAfter([store, store, store], ["a:64", "a:0", "a:64"]), "store_items"), "store all cobblestone at home changed nothing 3 times in a row: stored 64 cobblestone in your home chest at 1 64 -2");
  assert.equal(verdictOf(stateAfter([store, store, store], ["a:64", "a:0", "a:64"]), "get_items"), "the same step (store all cobblestone at home) was done 3 times in a row and the objective is not reached", "a skill that is not a drop or a store still gains when the inventory changes");
});

test("a failure or another step in between breaks the in-a-row count of the same step", () => {
  const collect = done("collect 16 dirt", "collected 16 dirt");
  const sand = done("collect 16 sand", "collected 16 sand");
  assert.equal(verdictOf(stateAfter([collect, sand, collect], ["a:1", "a:2", "a:3"])), null);
  assert.equal(verdictOf(stateAfter([collect, failed("collect 16 dirt", "no dirt"), collect], ["a:1", "a:2", "a:3"])), null);
});

test("the same failure between other steps ends the objective", () => {
  const lost = failed("collect 5 birch_log", "no birch_log within 64 blocks");
  const craft = failed("craft 1 birch_thing", "no such item");
  assert.equal(verdictOf(stateAfter([lost, craft, lost, craft, lost])), "collect 5 birch_log failed the same way 3 times: no birch_log within 64 blocks");
  assert.equal(verdictOf(stateAfter([lost, craft, lost])), null);
});

test("a failed step written differently but with the same detail counts as the same failure", () => {
  const detail = "25 not tillable (air)";
  const steps = [failed("farm wheat", detail), failed("farm wheat 5x5", detail), failed("farm carrots", detail)];
  assert.equal(verdictOf(stateAfter(steps)), "farm carrots failed the same way 3 times: 25 not tillable (air)");
});

test("one skill failing in a row, however it is tried, ends the objective at the limit and any other outcome resets the count", () => {
  const state = stateAfter([failed("a", "x1")]);
  state.failing = { skill: "collect_block", count: 5 };
  assert.equal(verdictOf(state, "collect_block"), "collect block failed 6 times in a row, whichever way it was tried; the last: x1");
  assert.deepEqual(state.failing, { skill: "collect_block", count: 6 });
  const other = stateAfter([done("b", "ok")]);
  other.failing = { skill: "collect_block", count: 5 };
  assert.equal(verdictOf(other, "craft_item"), null);
  assert.deepEqual(other.failing, { skill: "", count: 0 });
});

test("an interrupted step ends nothing and leaves the failure streak as it was", () => {
  const state = stateAfter([done("a", "ok"), done("a", "ok"), { step: "a", outcome: "interrupted", detail: "set aside" }]);
  state.failing = { skill: "collect_block", count: 4 };
  assert.equal(verdictOf(state), null);
  assert.deepEqual(state.failing, { skill: "collect_block", count: 4 });
});

test("failureClass replaces each number of a detail with #, keeping the words", () => {
  assert.equal(failureClass("no path to 10 64 -20 (visited 1 nodes)"), "no path to # # # (visited # nodes)");
  assert.equal(failureClass("reach 1.5 blocks"), "reach # blocks");
});

test("a failure whose numbers differ but whose class is the same, with the same inventory, counts as the same failure", () => {
  const first = failed("walk to 10 64 20", "no path to 10 64 20");
  const second = failed("walk to 11 64 20", "no path to 11 64 20");
  const third = failed("walk to 12 64 21", "no path to 12 64 21");
  const kept = ["a:1", "a:1", "a:1"];
  assert.equal(verdictOf(stateAfter([first, done("collect 4 dirt", "ok"), second], kept)), null);
  assert.equal(verdictOf(stateAfter([first, second], kept.slice(0, 2))), null);
  const between: StepRecord[] = [first, { step: "walk", outcome: "interrupted", detail: "set aside" }, done("collect 4 dirt", "ok"), second, third];
  assert.equal(verdictOf(stateAfter(between, [...kept, "a:1", "a:1"])), "walk to 12 64 21 failed the same way 3 times: no path to 12 64 21");
});

test("failures of the same class count only while the carried inventory is known and unchanged", () => {
  const first = failed("walk to 10 64 20", "no path to 10 64 20");
  const second = failed("walk to 11 64 20", "no path to 11 64 20");
  const third = failed("walk to 12 64 21", "no path to 12 64 21");
  assert.equal(verdictOf(stateAfter([first, second, third], [null, null, null])), null);
  assert.equal(verdictOf(stateAfter([first, second, third], [null, "a:1", "a:1"])), null);
  assert.equal(verdictOf(stateAfter([first, second, third], ["a:1", "a:1", null])), null);
});

test("failures of the same class with a changed inventory are not the same failure", () => {
  const first = failed("collect 12 oak_log", "missing 12 oak_log");
  const second = failed("collect 4 oak_log", "missing 4 oak_log");
  const third = failed("collect 2 oak_log", "missing 2 oak_log");
  assert.equal(verdictOf(stateAfter([first, second, third], ["a:1", "a:2", "a:3"])), null);
});

const MIN = 60_000;
const DIRECTIONS = ["north", "east", "south", "west", "north-east", "south-west"];
const miss = (target: string, label = target): ExploreOutcome => ({ target, label, found: false, complete: true, known: false });

/** The state after `times` explores in as many directions, each noted as `outcome` for `ms` as the step recorder notes it (`ms` 2 min). */
function searchedState(times: number, outcome: ExploreOutcome = miss("sheep")): LoopState {
  const steps = DIRECTIONS.slice(0, times).map((direction) => done(`explore ${direction} for ${outcome.label}`, `walked ${direction}, nothing`));
  const misses = new Misses();
  for (let i = 0; i < times; i++) misses.note(outcome, 2 * MIN);
  return { ...stateAfter(steps), misses };
}

test("the miss limit ends an objective whose explores found nothing, with the count and the minutes, and says why", () => {
  const state = searchedState(4);
  const verdict = loopVerdict(state, state.steps.at(-1)!, "explore", LIMITS);
  assert.deepEqual(verdict, { text: "explored 4 times for sheep in this objective, 8 min, and found none: reach the objective another way, or do something else", ended: "searched" });
});

test("one miss fewer than the limit ends nothing, and a limit of 2 ends at two", () => {
  assert.equal(verdictOf(searchedState(3), "explore"), null);
  assert.equal(verdictOf(searchedState(1), "explore", { ...LIMITS, maxFruitlessExplores: 2 }), null);
  const two = searchedState(2);
  assert.equal(loopVerdict(two, two.steps.at(-1)!, "explore", { ...LIMITS, maxFruitlessExplores: 2 })?.ended, "searched");
});

test("the words sent for the target are the ones named: the latest, not the first", () => {
  const state = searchedState(3, miss("sheep", "sheep"));
  state.misses?.note(miss("sheep", "white_wool"), 2 * MIN);
  assert.match(loopVerdict(state, state.steps.at(-1)!, "explore", LIMITS)?.text ?? "", /^explored 4 times for white_wool in this objective, 8 min,/u);
});

test("a state with no misses record ends nothing for misses (an order's and a situation's work keep today's rules)", () => {
  const state = stateAfter([done("explore north for sheep", "walked north, nothing")]);
  assert.equal(verdictOf(state, "explore"), null);
});

test("the other rules still end an objective as a loop", () => {
  const lost = failed("collect 5 birch_log", "no birch_log within 64 blocks");
  assert.equal(loopVerdict(stateAfter([lost, lost, lost]), lost, "collect_block", LIMITS)?.ended, "loop");
  const skillState = stateAfter([failed("a", "x1")]);
  skillState.failing = { skill: "collect_block", count: 5 };
  assert.equal(loopVerdict(skillState, skillState.steps.at(-1)!, "collect_block", LIMITS)?.ended, "loop");
});

test("the failure streak is updated before the misses decide, and a skill failure limit wins over the misses", () => {
  const state = searchedState(4);
  state.failing = { skill: "explore", count: 2 };
  assert.equal(loopVerdict(state, state.steps.at(-1)!, "explore", LIMITS)?.ended, "searched");
  assert.deepEqual(state.failing, { skill: "", count: 0 }, "a done explore resets the streak");
  const four = searchedState(4);
  const both: LoopState = { ...four, steps: [...four.steps, failed("explore west for sheep", "no path")], carried: [...four.carried, "dirt:1"] };
  both.failing = { skill: "explore", count: 5 };
  assert.equal(loopVerdict(both, both.steps.at(-1)!, "explore", LIMITS)?.ended, "loop");
  assert.deepEqual(both.failing, { skill: "explore", count: 6 });
});

// A step that only told a place (`told`) is an answer, not a step done: no rule counts it (plan 2026-12-16-l6-explore-enough Task 6).
const told = (step: string): StepRecord => ({ step, outcome: "done", detail: "not walked: a sheep went out of sight 3 minutes ago at 1 2, 5 blocks from you: go_to 1 2 first", told: true });

test("a told step ends nothing and leaves the failure streak and the misses as they were", () => {
  const state = searchedState(4);
  state.failing = { skill: "explore", count: 2 };
  const answer = told("explore north for sheep");
  const withTold: LoopState = { ...state, steps: [...state.steps, answer], carried: [...state.carried, "dirt:1"] };
  assert.equal(loopVerdict(withTold, answer, "explore", LIMITS), null, "even with the misses at the limit");
  assert.deepEqual(withTold.failing, { skill: "explore", count: 2 }, "a done answer does not reset the streak");
});

test("a told step between two walks does not count in the same step done in a row", () => {
  const walked = done("explore north for sheep", "explored north: no sheep seen on the way");
  const answer = told("explore north for sheep");
  assert.equal(verdictOf(stateAfter([walked, answer, walked], ["a:1", "a:2", "a:3"]), "explore"), null);
  const next = done("explore north for sheep", "explored north: no sheep seen on the way, other");
  assert.match(verdictOf(stateAfter([walked, answer, walked, next], ["a:1", "a:1", "a:2", "a:3"]), "explore") ?? "", /^the same step \(explore north for sheep\) was done 3 times in a row/u);
});

test("the minutes in the verdict are rounded to the nearest, at least 1", () => {
  const minutesWords = (ms: number): string | null => {
    const misses = new Misses();
    for (let i = 0; i < 4; i++) misses.note(miss("sheep"), ms / 4);
    const state: LoopState = { ...stateAfter([done("explore north for sheep", "walked")]), misses };
    return loopVerdict(state, state.steps.at(-1)!, "explore", LIMITS)?.text.match(/, (\d+ min),/u)?.[1] ?? null;
  };
  assert.equal(minutesWords(20_000), "1 min", "under half a minute still says 1");
  assert.equal(minutesWords(149_000), "2 min");
  assert.equal(minutesWords(150_000), "3 min");
});
