// A pick the asked menu hid on purpose: sent back with its reason, and the correction kept true of each new menu.
import type { WorkDecision } from "../mind.ts";
import type { PendingDecision } from "./pending-decision.ts";
import { withheldMatch } from "./situation-options.ts";

/** Journals what a pick of the pending question came to. */
export type PickJournal = (entry: { readonly event: "refused"; readonly choiceForm: string; readonly reason: string }) => void;

/** A step the asked menu hid on purpose is journaled `refused` and given back to the next request with its reason. */
export function refuseWithheld(pending: PendingDecision, answer: WorkDecision, journal: PickJournal): boolean {
  if (answer.kind !== "step") return false;
  const situation = pending.input.situation!;
  const withheld = withheldMatch(situation.view, answer.step);
  if (withheld === undefined) return false;
  const pick = JSON.stringify(answer.step);
  journal({ event: "refused", choiceForm: pick, reason: withheld.text });
  pending.input = { ...pending.input, situation: { ...situation, refused: { pick, reason: withheld.text } } };
  return true;
}

/** The correction must be true of the menu now asked: it takes that menu's reason, and goes once the step is no longer hidden. */
export function refreshRefusal(pending: PendingDecision): void {
  const { refused, ...situation } = pending.input.situation!;
  if (refused === undefined) return;
  const withheld = withheldMatch(situation.view, JSON.parse(refused.pick));
  pending.input = { ...pending.input, situation: { ...situation, ...(withheld === undefined ? {} : { refused: { pick: refused.pick, reason: withheld.text } }) } };
}
