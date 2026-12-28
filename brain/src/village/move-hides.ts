// What a pending village move hides (collaboration S1, spec D6): an old house no text may give a step for while the
// partner is here, as the work prompt, the unfinished note and a skill's result each ask it.
import { sameOwner } from "../../../src/world/plots.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";
import type { PendingVillageMove } from "./move.ts";
import { besideLand, landDimension, type MoveFacts } from "./partner-land.ts";

/**
 * Whether a pending move keeps an old house untold, so that no text gives a step that builds there: the partner is here,
 * and the house is not the move's own. `house` null: no house of the move at all (a surveyed site, a bigger home of the
 * old land). Its own dimension is judged; a house with none, the bot's (`known`).
 */
export function hiddenByMove(move: PendingVillageMove | null | undefined, known: MoveFacts, house: { readonly door: Position; readonly dimension?: string | undefined } | null): boolean {
  if (move?.partnerOnline !== true) return false;
  return house === null || !besideLand(move, { ...known, dimension: house.dimension ?? known.dimension }, house.door);
}

/**
 * {@link hiddenByMove} for the unfinished note. Only an unfinished home of the bot's own is an old home: a wall, a
 * warehouse, a free house and a house for another player are work still to do, and stay told.
 */
export function unfinishedHiddenByMove(move: PendingVillageMove | null | undefined, known: MoveFacts, house: UnfinishedHouse | null | undefined): boolean {
  if (house === null || house === undefined || house.as !== undefined || (house.structure ?? "house") !== "house") return false;
  if (house.owner !== undefined && !sameOwner(house.owner, known.self)) return false;
  return hiddenByMove(move, known, { door: house.site.door, dimension: house.dimension });
}

/** {@link unfinishedHiddenByMove} for a skill's result, the land read only while a move is pending, in `dimension`. */
export async function unfinishedHiddenFromSkill(context: SkillContext, unfinished: UnfinishedHouse | null | undefined, dimension: string): Promise<boolean> {
  const pending = await pendingFromSkill(context, dimension);
  return pending !== null && unfinishedHiddenByMove(pending.move, pending.known, unfinished);
}

/**
 * The pending move that keeps `house` untold in a skill's result (`hiddenByMove`), else null: its partner, and the
 * dimension of the partner's land when the bot stands in another, else null.
 */
export async function moveHidingHouse(context: SkillContext, house: { readonly door: Position; readonly dimension?: string | undefined }, dimension: string): Promise<{ readonly partner: string; readonly landIn: string | null } | null> {
  const pending = await pendingFromSkill(context, dimension);
  if (pending === null || !hiddenByMove(pending.move, pending.known, house)) return null;
  const there = landDimension(pending.move, pending.known);
  return { partner: pending.move.partner, landIn: there !== undefined && !sameDimensionName(there, dimension) ? there : null };
}

/** The pending move and what its houses are read against for a skill, in `dimension`; null with none, and nothing is read. */
async function pendingFromSkill(context: SkillContext, dimension: string): Promise<{ readonly move: PendingVillageMove; readonly known: MoveFacts } | null> {
  const move = context.villageMove?.pendingMove() ?? null;
  if (move === null || context.self === undefined) return null;
  return { move, known: { areas: await context.runtime.protectedRegions(), claims: context.claims ?? [], self: context.self, dimension } };
}
