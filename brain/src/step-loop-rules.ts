// The rules that end an objective whose steps loop (moved out of Agent.advance, so each is tested alone).
import type { Misses } from "./agent/searches.ts";
import type { ObjectiveEnd, StepRecord } from "./mind.ts";

/** Why an objective ends now, in the words its journal and its failure line carry, and the kind of end the journal records. */
export interface LoopVerdict {
  readonly text: string;
  readonly ended: Extract<ObjectiveEnd, "loop" | "searched">;
}

/** What the rules read of an objective's work; `failing` is the one field they update. */
export interface LoopState {
  /** Newest last, the step just run included. */
  readonly steps: readonly StepRecord[];
  /** What was carried after each of `steps` (name:count, sorted; null when unknown). */
  readonly carried: readonly (string | null)[];
  /** The skill whose steps failed last, and how many times in a row. */
  failing: { skill: string; count: number };
  /** The explores of this objective that found nothing (an own objective's only: an order or a situation has none). */
  readonly misses?: Misses;
}

export interface LoopLimits {
  readonly maxSameStepInARow: number;
  readonly maxSkillFailuresInARow: number;
  /** Explores for one target that went their whole way and found nothing before the objective ends. */
  readonly maxFruitlessExplores: number;
}

/**
 * Why the objective must end now, or null when its steps are not looping. `record` is the step just run (the last of
 * `state.steps`) and `skill` its skill. A model that keeps choosing a step that ends the same way is stuck; the loop
 * must not spin until the step cap.
 */
export function loopVerdict(state: LoopState, record: StepRecord, skill: string, limits: LoopLimits): LoopVerdict | null {
  // A step that only told (a place, or items already carried) is an answer: no rule counts it, and the failure streak stays as it was.
  if (record.told === true) return null;
  const text = sameStepVerdict(withoutTold(state), record, skill, limits.maxSameStepInARow);
  if (text !== null) return { text, ended: "loop" };
  // The failure streak is updated first, then the misses: a failed explore counts for both.
  const failing = skillFailureVerdict(state, record, skill, limits.maxSkillFailuresInARow);
  if (failing !== null) return { text: failing, ended: "loop" };
  const search = state.misses?.worst() ?? null;
  if (search === null || search.times < limits.maxFruitlessExplores) return null;
  return { text: `explored ${search.times} times for ${search.label} in this objective, ${Math.max(1, Math.round(search.minutes))} min, and found none: reach the objective another way, or do something else`, ended: "searched" };
}

/** The state without its told steps (an answer is no step done), each step keeping the carried entry of its own. */
function withoutTold(state: LoopState): LoopState {
  if (state.steps.every((step) => step.told !== true)) return state;
  const kept = state.steps.flatMap((step, index) => step.told === true ? [] : [index]);
  return { ...state, steps: kept.map((index) => state.steps[index]!), carried: kept.map((index) => state.carried[index] ?? null) };
}

/** The rules of steps repeating: the same step, the same failure; null when none applies. */
function sameStepVerdict(state: LoopState, record: StepRecord, skill: string, same: number): string | null {
  const last = state.steps.slice(-same);
  const stuckInARow = record.outcome !== "interrupted" && !gainedInventory(state, record, skill, same) && last.length === same
    && last.every((step) => step.step === record.step && step.outcome === record.outcome && step.detail === record.detail);
  if (stuckInARow) return `${record.step} ${record.outcome === "done" ? "changed nothing" : "failed the same way"} ${same} times in a row: ${record.detail}`;
  // The same step done `same` times in a row ends the objective as failed, gaining or not (a requester must not be told
  // done) (live 2026-10-11 run 10: "collect 16 dirt" 60+ times, "get 1 oak_boat" 13): a gain that never ends the
  // objective is no progress for it. A failed or another step in between resets the count, and a job done part by part
  // with the same step is not counted.
  if (record.outcome === "done" && last.length === same && last.every((step) => step.step === record.step && step.outcome === "done") && !eachPartNew(last)) {
    return `the same step (${record.step}) was done ${same} times in a row and the objective is not reached`;
  }
  // The same failure between other steps is the same loop (live 2026-10-09: Ayla's farm in a cave failed "25 not
  // tillable (air)" 20 times in 11 minutes, each time after a different step; Vex's explore for coal_ore, 9 times in
  // four ways). The detail names what failed, so a step written differently that fails the same way counts too.
  // A failure that differs only in its numbers ("no path to 10 64 20", then "no path to 11 64 20") is the same loop
  // when the inventory was the same known one (carried) at both, not when the inventory was unknown or changed.
  if (record.outcome === "failed" && sameFailureCount(state, record) >= same) {
    return `${record.step} failed the same way ${same} times: ${record.detail}`;
  }
  return null;
}

/** Every result before the newest asked for the same step again, each having done another part: one job, not a stuck step. */
function eachPartNew(steps: readonly StepRecord[]): boolean {
  const parts = steps.map((step) => step.goesOn);
  return parts.slice(0, -1).every((part) => part !== undefined) && new Set(parts).size === parts.length;
}

/**
 * A step done each time but leaving the inventory different gained something (live 2026-10-09: three "collected 32
 * cobblestone" in a row ended an objective as "changed nothing"): only an unchanged inventory means it is stuck. A drop
 * or a store is never "gaining": one that worked needs no repeat, and drop, pick up, drop moves the inventory too (live
 * 2026-10-10 run 7: one drop step 26 times in a row); a store, a fetch and a store of the same item are no progress.
 */
function gainedInventory(state: LoopState, record: StepRecord, skill: string, same: number): boolean {
  const carriedLast = state.carried.slice(-same);
  return record.outcome === "done" && skill !== "drop_item" && skill !== "store_items" && carriedLast.some((kept) => kept !== carriedLast[0]);
}

/** Failed steps (the newest included) with the record's detail, or the record's class under the same known carried inventory. */
function sameFailureCount(state: LoopState, record: StepRecord): number {
  const current = state.carried.at(-1) ?? null;
  return state.steps.filter((step, index) => {
    if (step.outcome !== "failed") return false;
    if (step.detail === record.detail) return true;
    const kept = state.carried[index] ?? null;
    return failureClass(step.detail) === failureClass(record.detail) && kept !== null && current !== null && kept === current;
  }).length;
}

/** A failure's class: its detail with each number (an optional minus sign, digits, an optional decimal part) replaced by `#`. */
export function failureClass(detail: string): string {
  return detail.replace(/-?\d+(\.\d+)?/g, "#");
}

/** Counts one skill's failures in a row (any other outcome resets it; an interrupted step leaves it) and ends the objective at the limit. */
function skillFailureVerdict(state: LoopState, record: StepRecord, skill: string, limit: number): string | null {
  if (record.outcome === "interrupted") return null;
  state.failing = record.outcome === "failed"
    ? { skill, count: state.failing.skill === skill ? state.failing.count + 1 : 1 }
    : { skill: "", count: 0 };
  if (state.failing.count < limit) return null;
  return `${skill.replaceAll("_", " ")} failed ${state.failing.count} times in a row, whichever way it was tried; the last: ${record.detail}`;
}
