// The work tier's send-backs that a step or a `done` is sent back once per objective: a repeat of a step that just
// succeeded, a `done` right after a part that goes on (plan 2026-12-10-order-completion T2), and a `done` on an order with
// a part left (ticket #27).
import type { StepRecord } from "./mind.ts";

/** The key of the once-per-objective send-back of a `done` right after a part (shares the `resent` set). */
const DONE_AFTER_PART = "done after part";
/** The key of the once-per-objective send-back of a `done` on an order with a part left. */
const DONE_WITH_PART_LEFT = "done with a part left";

/** A step that just succeeded, sent again identically, goes back once per objective (live 2026-10-11, orders test:
 * "give 4 oak_log to Tester" done 9 times, 36 logs; the guards skip a step that gains). Not after a part of a job, nor
 * after a result that says the same step again is a normal move: "answer done" would end an order still waiting. */
export function repeatSendBack(label: string, last: StepRecord | undefined, resent: Set<string>): string | null {
  if (last !== undefined && last.outcome === "done" && last.goesOn === undefined && !last.sendAgain && last.step === label && !resent.has(label)) {
    resent.add(label);
    return `"${label}" just succeeded: if the objective is reached, answer done; send it again only if the objective needs it done once more`;
  }
  return null;
}

/** A `done` right after a step that ended done and said it goes on is sent back once per objective (seen once in the
 * 2026-12-05 scale-12 run, `lvlt12`: a part taken for the whole order). The second `done` is taken. */
export function doneAfterPartSendBack(last: StepRecord | undefined, resent: Set<string>): string | null {
  if (last?.outcome === "done" && last.goesOn !== undefined && !resent.has(DONE_AFTER_PART)) {
    resent.add(DONE_AFTER_PART);
    return `the last step ("${last.step}") said it goes on (${last.goesOn}): answer done only if the order asked for just that part; else send the step again`;
  }
  return null;
}

/** A `done` on an order known to have a part left (`partLeft`, `agent/order-end.ts`) is sent back once per objective, the
 * order named again (live 2026-12-19: logs meant for Steve given to Tom, called done against three "goes on" of the check;
 * ticket #27). The second `done` is taken: the check can be wrong. */
export function doneWithPartLeftSendBack(order: string, left: boolean | undefined, resent: Set<string>): string | null {
  if (left !== true || resent.has(DONE_WITH_PART_LEFT)) return null;
  resent.add(DONE_WITH_PART_LEFT);
  return `The order ${JSON.stringify(order)} is not done yet: no result of your steps shows every part of it done. Send the step that does that part now. If that part cannot be done, answer give_up with the reason: whoever asked hears it.`;
}
