// My give's walk to where a partner out of sight said it waits, and how that walk's end reads (plan 2026-12-24-wild-trade Task 9).
import type { ActOutcome } from "../body.ts";
import type { Position } from "../runtime-client.ts";
import { holeWalkField } from "../shelter/resume.ts";
import type { SkillContext } from "../skills.ts";
import { findPlayer, GO_TO_RANGE, isInView, navigateInput } from "../skills/positions.ts";
import { bodyTaken } from "../skills/step-outcome.ts";
import type { HandoffResult } from "./handoff.ts";

/** What my give needs to walk to a partner that waits where it said: only the giver walks. */
export interface WalkToWaiter {
  /** Where the partner waits: the spot its wait told, else the place of its trade lines; null when neither is held. */
  readonly spot: () => Position | null;
  /** Tells the partner I am on my way to it; `spot`: where the walk goes. */
  readonly onMyWay: (spot: Position) => void;
}

const blockText = (at: Position): string => `${Math.floor(at.x)} ${Math.floor(at.z)}`;
export const sameBlock = (a: Position, b: Position): boolean => Math.floor(a.x) === Math.floor(b.x) && Math.floor(a.y) === Math.floor(b.y) && Math.floor(a.z) === Math.floor(b.z);

/** One walk from `from` to `spot`, cancelled at once when the partner comes into view. */
function walkTo(context: SkillContext, partner: string, from: Position, spot: Position, signal: AbortSignal): Promise<ActOutcome> {
  return context.body.act("navigate", { ...navigateInput(spot, GO_TO_RANGE), ...holeWalkField(from, context.shelter?.()) }, `Walk to where ${partner} waits.`, {
    signal,
    interruptWhen: () => isInView(context.runtime, partner),
  });
}

/** How my give ends when a walk left the partner out of sight and it told no newer spot: a walk cut short drops the hand-off, one that failed fails the give, one that arrived found nobody. */
function walkEnd(outcome: ActOutcome, partner: string, spot: Position): HandoffResult {
  // A reflex that takes the body settles the walk cancelled: the give is taken again, no try counted.
  if (outcome.preempted || bodyTaken(outcome)) return { status: "failed", detail: `the walk to where ${partner} waits was cut: ${outcome.error ?? `navigate ${outcome.status}`}`, reason: "body_taken" };
  // `partial`: the walk stopped short (a tool lost in a portal), so it says nothing of who is there.
  if (outcome.status !== "succeeded") return { status: "failed", detail: `could not walk to where ${partner} said they are (${blockText(spot)}): ${outcome.error ?? `navigate ${outcome.status}`}`, walk: true };
  return { status: "not_there", detail: `${partner} is not where they said (${blockText(spot)})` };
}

/**
 * Walks to where the partner waits while it is out of sight, and on to a newer spot it told meanwhile. Null: the give
 * goes on (the partner is in view, or no spot is held); else how the give ends.
 */
export async function walkToWaiter(context: SkillContext, partner: string, walk: WalkToWaiter, closed: AbortSignal | undefined): Promise<HandoffResult | null> {
  const signal = closed === undefined ? context.signal : AbortSignal.any([context.signal, closed]);
  let last: { readonly spot: Position; readonly outcome: ActOutcome } | null = null;
  for (;;) {
    const here = await context.runtime.status();
    const seen = findPlayer(here, partner);
    if (context.signal.aborted) return { status: "stopped" };
    if (closed?.aborted === true) return { status: "failed", detail: "the trade is over: nothing given" };
    const spot = walk.spot();
    if (seen?.position != null || spot === null) return null;
    if (seen === undefined) return { status: "not_there", detail: `${partner} is not in the world now` };
    if (last !== null && sameBlock(last.spot, spot)) return walkEnd(last.outcome, partner, spot);
    walk.onMyWay(spot);
    last = { spot, outcome: await walkTo(context, partner, here.position, spot, signal) };
  }
}
