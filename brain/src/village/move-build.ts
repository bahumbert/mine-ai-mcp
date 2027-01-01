// What a `build` step does with a pending village move (collaboration S1, spec D6): the site it takes beside the
// partner, or why the step is refused.
import type { HousePlan } from "../building/plan.ts";
import { claimsToKeepOff } from "../protected-areas.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { moveDoorStep, moveHouse } from "./move-house.ts";
import { moveSite, type MoveWish } from "./move-site.ts";

/** A build step's fields that a move refusal reads: the wish, and what the build is for. */
type MoveStep = MoveWish & {
  readonly skill?: string;
  readonly for?: string;
  readonly own?: boolean;
  readonly structure?: string;
  readonly template?: string;
  readonly as?: string;
  readonly ignore_claims?: boolean | undefined;
};

/** The refusal when a house for someone else asks for a beside: the step that builds the agreed house, and the step for the other one. */
function otherHouseWords(step: MoveStep, partner: string, requester: string | undefined): string {
  const who = step.for ?? requester ?? "";
  const agreed: Record<string, unknown> = { skill: "build", own: true };
  for (const [key, value] of Object.entries(step)) {
    if (value === undefined || ["skill", "for", "structure", "as", "own"].includes(key)) continue;
    agreed[key] = value;
  }
  return `"beside" and "side" place your own house beside ${partner}, and this build is for ${JSON.stringify(who)}. To build the house you agreed to move into, send ${JSON.stringify(agreed)}; to build for ${JSON.stringify(who)}, send it without "beside" and "side"`;
}

/**
 * The site a new house takes beside the partner while a move is pending (spec D6): its door; the end of the step (refused,
 * or stopped on the way); or null when it builds as usual (no move to make, or an `x y z` site with no `beside` or `side`).
 * `homed`: the house is the bot's own, the only one a move places.
 */
export async function moveBuildSite(
  context: SkillContext,
  step: MoveStep,
  house: { readonly plan: HousePlan; readonly homed: boolean; readonly at: Position | null; readonly other: boolean },
): Promise<{ readonly door: Position } | SkillResult | null> {
  const wish = step.beside !== undefined || step.side !== undefined;
  const refused = (detail: string): SkillResult => ({ status: "failed", detail });
  const move = context.villageMove?.pendingMove() ?? null;
  if (move === null) return wish ? refused("beside and side are for moving next to someone you agreed to live with") : null;
  if (!house.homed) {
    if (!wish) return null;
    return refused(house.other && move.partnerOnline ? otherHouseWords(step, move.partner, context.requester) : `"beside" and "side" place your own house beside ${move.partner}: leave them out of this build`);
  }
  if (!move.partnerOnline) return wish ? refused(`${move.partner} is away: "beside" and "side" wait until they are back; leave them out to build where you are or at "x","y","z"`) : null;
  if (!wish && house.at !== null) return null;
  const status = await context.runtime.status();
  const areas = await context.runtime.protectedRegions();
  const claims = claimsToKeepOff(context, step.ignore_claims);
  const standing = moveHouse(move, { areas, claims, self: context.self ?? "", dimension: status.dimension }, context.ownHouses?.() ?? []);
  if (standing !== null) {
    const step = moveDoorStep(standing);
    const sign = "carry a sign and walk back to it from farther off: it is claimed when you arrive if the sign's spot is free";
    const left = step === null ? `it still needs its claim sign; ${sign}` : `it has no door yet: get a door, then send ${step}; its claim sign comes after that: ${sign}`;
    return refused(`your house beside ${move.partner} already stands, its door at ${placeText(standing.door)}: ${left}`);
  }
  const site = await moveSite(context, step, house.plan, areas, claims);
  if (context.signal.aborted) return { status: "stopped" };
  return "refused" in site ? refused(site.refused) : site;
}
