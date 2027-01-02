// The order check in the work loop: asked after an order's finished step, its "finished" ends the order (plan
// 2026-12-10-order-completion-a8 T37). An own goal is asked the same after a step that ended done whole (T3, plan
// 2026-12-26-l7-goal-end), logged as a goal check. A turn of the loop holds the check or the work call, never both: after "goes on"
// the loop turns and the work call decides on a fresh status.
import { ModelUnavailable } from "../chat-model.ts";
import type { Mind, WorkDecision } from "../mind.ts";
import { orderCheckRuns, workGoesOn, type OrderCheckAnswer } from "../order-end-check.ts";
import type { Persona } from "../persona.ts";
import type { Work } from "./work.ts";

/** Checks in a row on one step that found the model away before the step is let to the work call. */
const MAX_CHECK_AWAY = 2;

/** What the check reads from the agent it belongs to (`DecideStepHost` is one). */
export interface OrderEndHost {
  readonly options: {
    readonly persona: Persona;
    readonly mind: Pick<Mind, "checksOrders" | "checkOrder">;
    readonly log: (line: string) => void;
  };
  readonly stack: readonly Work[];
  settled(): Promise<void>;
  resetModelFailures(): void;
}

/**
 * Whether the check is asked now: a check model is set, `orderCheckRuns` holds for the last step (an order's step that
 * ended done and does not go on, or an own goal's step done whole), no earlier step still says more of it is left
 * (`workGoesOn`), and this step was not asked about yet. `orderCheckRuns` makes the last step one that ended done, so the
 * summary `readOrderCheck` gives is never empty here.
 */
export function orderCheckDue(host: OrderEndHost, work: Work): boolean {
  const last = work.steps.at(-1);
  if (!host.options.mind.checksOrders || last === work.checked) return false;
  return orderCheckRuns(work.objective, work.situation !== null, last) && !workGoesOn(work.steps);
}

/**
 * Whether a part of the order is known to be left, so that the work model's own `done` goes back once
 * (`doneWithPartLeftSendBack`): the check's last answer was "goes on" and no later step ended done, or an earlier step
 * still says more of it is left (`workGoesOn`, where the check is not asked). A last step that goes on itself has its own
 * send-back (`doneAfterPartSendBack`): the order may have asked for just that part. A newest step that was held ran
 * nothing and no check follows it, so the order is not over.
 */
export function partLeft(work: Work): boolean {
  if (work.objective.requester === null || work.situation !== null) return false;
  if (work.steps.at(-1)?.held === true) return true;
  if (work.steps.findLast((step) => step.held !== true)?.goesOn !== undefined) return false;
  const asked = work.saidLeft === null ? -1 : work.steps.indexOf(work.saidLeft);
  return (asked >= 0 && work.steps.slice(asked + 1).every((step) => step.outcome !== "done" || step.held === true)) || workGoesOn(work.steps);
}

/**
 * Asks the check about `work`, called only when it is due. "Finished" gives the `done` decision (not marked: `advance` may
 * still set the order aside, then it is asked again); "goes on" marks the step, and the loop turns to the work call. Null:
 * the call was stopped (a night question, a stop) or the order is no longer on top, nothing marked. The model away is
 * rethrown (the loop waits as for a work call), and a second time in a row on one step lets the work call run.
 */
export async function askOrderCheck(host: OrderEndHost, work: Work, signal: AbortSignal): Promise<WorkDecision | null> {
  const { persona, mind, log } = host.options;
  const last = work.steps.at(-1) ?? null;
  const text = JSON.stringify(work.objective.text);
  const check = work.objective.requester === null ? "goal check" : "order check";
  let answer: OrderCheckAnswer;
  try {
    answer = await mind.checkOrder({ persona, objective: work.objective, steps: [...work.steps] }, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof ModelUnavailable) {
      work.checkAway += 1;
      if (work.checkAway >= MAX_CHECK_AWAY) { work.checked = last; work.checkAway = 0; }
      throw error;
    }
    await host.settled();
    if (signal.aborted || host.stack.at(-1) !== work) return null;
    log(`${check} failed on ${text}: ${String(error)}`);
    work.checked = last;
    work.checkAway = 0;
    return null;
  }
  await host.settled();
  if (signal.aborted || host.stack.at(-1) !== work) return null;
  host.resetModelFailures();
  work.checkAway = 0;
  log(`${check} on ${text}: ${answer.finished ? "finished" : "goes on"}`);
  if (answer.finished) return { kind: "done", summary: answer.summary };
  work.checked = last;
  work.saidLeft = last;
  return null;
}
