// The agent's stack of objectives (Work): where later work waits, and the two ways a stop ends work on it: everything, or one player's share.
import { SITUATION_STOP } from "../actions.ts";
import { isShelterStep } from "./way-out.ts";
import { isOwnGoal, newWork, type SituationState, type StepDecision, type Work } from "./work.ts";

/** The top ordinary objective, ignoring situation events. */
export function topWork(stack: readonly Work[]): Work | undefined {
  return stack.findLast((work) => work.situation === null);
}

/**
 * The ordinary work a held situation question compares with the one it was asked over (`ordinary`): a village errand
 * taken on since and not yet started is read past, so its arrival does not throw the answer away (it cannot start while
 * the question is open). A hand-off is read past too, as in `objectiveWork`.
 */
export function workUnderQuestion(stack: readonly Work[], ordinary: Work | undefined): Work | undefined {
  return stack.findLast((work) => work.situation === null && work.objective.handoff === undefined && (work === ordinary || work.objective.needErrand === undefined || work.taken > 0));
}

/**
 * The work of the objective under way: a hand-off is none of its own, it serves a trade of the one under it. An open
 * night or bedtime question compares this too (through `workUnderQuestion`), so a hand-off that comes or goes meanwhile
 * voids no answer.
 */
export function objectiveWork(stack: readonly Work[]): Work | undefined {
  return stack.findLast((work) => work.situation === null && work.objective.handoff === undefined);
}

/** The ordinary work beneath this event, or the bottom event when there is none. */
export function neededWork(stack: readonly Work[], work: Work): Work {
  const below = stack.slice(0, stack.indexOf(work) + 1);
  return objectiveWork(below) ?? topWork(below) ?? below[0] ?? work;
}

/** Each hand-off that waits below a shelter step, and the work whose step it is. */
const waitsForShelter = new WeakMap<Work, Work>();

/**
 * Puts a trade hand-off's work on the stack. A shelter step under way is never stopped for it: it waits below that work
 * until the step ends, stopped or not (`shelterStepOver`). With a situation on top it goes below the situations, which go on uncut, and
 * runs once they are over (true); else it goes on top, the step running there stopped (false). A hand-off under way is
 * stopped as a situation stops it: a toss already made is finished and credited.
 */
export function pushHandoff(stack: Work[], work: Work): boolean {
  const sheltering = stack.findLast((entry) => isShelterStep(entry.running));
  if (sheltering !== undefined && sheltering.situation === null) {
    stack.splice(stack.indexOf(sheltering), 0, work);
    waitsForShelter.set(work, sheltering);
    return true;
  }
  if (stack.at(-1)?.situation != null) {
    stack.splice(stack.findLastIndex((entry) => entry.situation === null) + 1, 0, work);
    return true;
  }
  const top = stack.at(-1);
  top?.step?.abort(top.objective.handoff === undefined ? undefined : SITUATION_STOP);
  pushAbove(stack, work);
  return false;
}

/**
 * After a step of `work`, however it ended: the hand-offs that waited for it go just above it, and start (`handoffStep`
 * looks at the way out first). A stopped step raises them too (later-brain F1). A question or an order that stopped it
 * lies above them, so they cut nothing; with nothing above (a death, a stall), the hand-off is next at once.
 */
function shelterStepOver(stack: Work[], work: Work): void {
  if (!stack.includes(work)) return;
  const waiting = stack.filter((entry) => waitsForShelter.get(entry) === work);
  for (const handoff of waiting) stack.splice(stack.indexOf(handoff), 1);
  stack.splice(stack.indexOf(work) + 1, 0, ...waiting);
}

/**
 * One step of `work`, run by `run`, then its hand-offs that waited for it start (`shelterStepOver`: a trade's hand-off
 * that waited for a shelter, or for the work's next step at a mob). A step that throws (a body restart) raises them
 * the same way, then throws on.
 */
export async function runStepOver<R>(stack: Work[], work: Work, run: () => Promise<R>): Promise<R> {
  try {
    return await run();
  } finally {
    shelterStepOver(stack, work);
  }
}

/**
 * Puts the hand-off `work` below the ordinary work under it, to start after that work's next step; false with none under
 * it, and then it is off the stack.
 */
export function waitBelowOrdinary(stack: Work[], work: Work): boolean {
  const at = stack.indexOf(work);
  const ordinary = objectiveWork(stack.slice(0, at));
  stack.splice(at, 1);
  if (ordinary === undefined) return false;
  stack.splice(stack.indexOf(ordinary), 0, work);
  waitsForShelter.set(work, ordinary);
  return true;
}

/** Whether a situation is above `work`: stopped for it, the work stays on the stack and is taken up again after it. */
export function underSituation(stack: readonly Work[], work: Work): boolean {
  const at = stack.indexOf(work);
  return at >= 0 && stack.slice(at + 1).some((entry) => entry.situation !== null);
}

/** The controller of the hand-off running now, wherever it lies on the stack. */
export function handoffController(stack: readonly Work[]): AbortController | undefined {
  return stack.findLast((work) => work.objective.handoff !== undefined && work.running !== null)?.running?.controller;
}

/**
 * Plan w2-a3 T3: a planned step was decided for the scene it was on; once something is pushed above it, that scene
 * has changed, so every planned step is dropped and the model is asked again with the later view. A running step and
 * its controller are left as they are. Live 2026-12-08 s2: a hit's fight ran 7.6 min later, 120 blocks away.
 */
export function setAside(stack: readonly Work[]): void {
  for (const work of stack) {
    work.planned = null;
    // A walk after it is no longer the answer to a step hint.
    if (work.hint) work.hint.next = false;
  }
}

/** Pushes work above the stack's work, setting the planned steps below it aside first (plan w2-a3 T3). */
export function pushAbove(stack: Work[], work: Work): void {
  setAside(stack);
  stack.push(work);
}

/**
 * Puts work to be done later just below the top ordinary work. A village errand waits below everything but the character's
 * own goals: every order, hand-off, earlier errand and situation comes first (collaboration S2b, spec D5).
 */
export function putBelow(stack: Work[], work: Work): void {
  const above = work.objective.needErrand === undefined ? topWork(stack) : stack.find((other) => !isOwnGoal(other));
  if (above === undefined) pushAbove(stack, work);
  else stack.splice(stack.indexOf(above), 0, work);
}

/** Add a decided situation without interrupting the running work; the planned steps below it are set aside first. */
export function pushSituation(stack: Work[], state: SituationState, text: string, planned: StepDecision): Work {
  const work = newWork({ text, requester: null, purpose: null }, null, state, planned);
  pushAbove(stack, work);
  return work;
}

/** "stop": everything on the stack ends, its own goal included. Empties `stack` in place. */
export function stopAll(stack: Work[]): void {
  for (const work of stack) work.step?.abort();
  stack.length = 0;
}

/**
 * "stop" from a player: the orders that player gave and the character's own goals end, the orders of
 * other players stay on the stack (review R18). Removes them from `stack` in place.
 */
export function stopWorkOf(stack: Work[], speaker: string): void {
  const ends = endedBy(speaker);
  for (const work of stack.filter(ends)) work.step?.abort();
  const kept = stack.filter((work) => !ends(work));
  stack.splice(0, stack.length, ...kept);
}

/** Whether a "stop" from `speaker` ends this work: their orders and the character's own goals. */
const endedBy = (speaker: string) => ({ objective }: Work): boolean => objective.requester === null || objective.requester.toLowerCase() === speaker.toLowerCase();

/** The players the running `fight_player` steps are fighting in the work a "stop" from `speaker` ends, each once. */
export function fightsEndedBy(stack: readonly Work[], speaker: string): string[] {
  const players = stack.filter(endedBy(speaker)).flatMap((work) => (work.running?.step.skill === "fight_player" ? [work.running.step.player] : []));
  return [...new Set(players)];
}
