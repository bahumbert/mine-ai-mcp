// The house for the partner, on the bot's own goal (plan 2026-12-23-collab-s1-move-in Task 9p). A `build` for the partner while
// the move is pending is the house the bot agreed to move into, its own home beside their land: a `for` on it is refused
// with the fact, and a `for` alone is sent back once with what it would build. A partner's house begun here is gone on
// with only near its door or inside it (build-house.ts `resumable`, RESUME_RANGE 6): the notice is left out for it
// (`partnerBegun`), and a `for` build farther off starts a new house with no notice (open: plan decision for the master).
import { describeStepError, type Step } from "../actions.ts";
import type { WorkInput } from "../mind.ts";
import { SendBack } from "../model-ask.ts";
import { sameOwner } from "../../../src/world/plots.ts";

/** The keys a house for the partner loses when it is sent as the bot's own house. */
const FOR_OWN_KEYS = ["for", "as", "structure", "x", "y", "z"] as const;

/** The partner's name when a `build` for them is asked on the bot's own goal while the move is pending and its house not begun, else null. */
export function houseForPartner(input: Pick<WorkInput, "villageMove" | "objective">, step: unknown): string | null {
  const move = input.villageMove;
  if (move === undefined || move.partnerBegun === true || input.objective.requester !== null) return null;
  if (typeof step !== "object" || step === null) return null;
  const { skill, structure, as, for: target } = step as Record<string, unknown>;
  if (skill !== "build" || (structure !== undefined && structure !== "house") || as !== undefined) return null;
  return typeof target === "string" && sameOwner(target, move.partner) ? move.partner : null;
}

/** The fact the reply to a refused `own` with `for` gets: the house the bot agreed to move into is its own, with no `for`. */
export function partnerHouseFact(partner: string): string {
  return `"${partner}" has a house already: the house you agreed to move into is your own ("own":true, no "for")`;
}

/** The whole message of a refused step: the schema's words, and the house fact when the reply is the bot's own house for the partner. */
export function stepFault(input: Pick<WorkInput, "villageMove" | "objective">, replyStep: unknown, error: Parameters<typeof describeStepError>[1], offeredLines: Parameters<typeof describeStepError>[2]): string {
  const fault = `step: ${describeStepError(replyStep, error, offeredLines)}`;
  const own = typeof replyStep === "object" && replyStep !== null && (replyStep as { own?: unknown }).own === true;
  const partner = own ? houseForPartner(input, replyStep) : null;
  return partner === null ? fault : `${fault}. ${partnerHouseFact(partner)}`;
}

/** The send-back of a `build` for the partner sent without `own` while the move's house stands unbuilt: once per objective, the same step sent again stands. */
export function houseForPartnerNotice(step: Extract<Step, { skill: "build" }>, input: WorkInput): SendBack | null {
  const partner = houseForPartner(input, step);
  if (partner === null || input.villageMove?.room === null || (input.claimHouse?.length ?? 0) > 0) return null;
  const kept = Object.fromEntries(Object.entries(step).filter(([key]) => !(FOR_OWN_KEYS as readonly string[]).includes(key)));
  const json = JSON.stringify({ ...kept, own: true });
  const told = `this house would be for "${partner}", who has a house already. The house you agreed to move into is your own and does not stand yet: ${json} builds it beside their land.`;
  const ending = step.beside === undefined && step.side === undefined ? ` Sent again as it is, it is a house for "${partner}"` : ` For a house for "${partner}", send your step without "beside" and "side"`;
  return new SendBack(told + ending, "house-for-partner", "house-for-partner");
}
