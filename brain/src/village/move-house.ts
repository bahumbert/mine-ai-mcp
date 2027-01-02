// Which house is the house of a village move (collaboration S1, spec D6): the one standing for it, the one being built
// for it, the one left unfinished, and the step its missing door asks for.
import { sameOwner } from "../../../src/world/plots.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { resumeStep, TEMPLATES } from "../building/templates.ts";
import type { KnownPlace } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";
import type { PendingVillageMove } from "./move.ts";
import { besideLand, type MoveFacts } from "./partner-land.ts";

/**
 * The house built for the move that already stands, whatever became the home since: the first of `houses` with its mark
 * whose home plot is beside the partner's land, judged in its own dimension (a bot away from it hears the same); else null.
 */
export function moveHouse(move: PendingVillageMove, known: MoveFacts, houses: readonly KnownPlace[]): NonNullable<KnownPlace["house"]> | null {
  return houses.find(({ house }) => house?.forMove === true && house.dimension !== undefined && besideLand(move, { ...known, dimension: house.dimension }, house.door))?.house ?? null;
}

/**
 * The `build` that hangs the door of the move's small home while none hangs, else null: no claim is written on a small
 * home before its door hangs, so that step comes before its sign.
 */
export function moveDoorStep(house: NonNullable<KnownPlace["house"]>): string | null {
  if (house.starter !== true || house.hung === true) return null;
  return resumeStep({ kind: "house", template: house.template, site: { door: house.door } }, TEMPLATES, { own: true });
}

/**
 * The pending move this house is built for, else null: a house of the bot's own whose door puts its home plot beside the
 * partner's land. A partner away changes nothing: the house begun is still the move's.
 */
export async function moveOfHouse(context: Pick<SkillContext, "villageMove" | "self" | "claims" | "runtime">, house: { readonly owner?: string; readonly door?: Position; readonly dimension?: string }): Promise<PendingVillageMove | null> {
  const move = context.villageMove?.pendingMove() ?? null;
  const { owner, door, dimension } = house;
  if (move === null || owner === undefined || door === undefined || dimension === undefined || context.self === undefined || !sameOwner(owner, context.self)) return null;
  const known = { areas: await context.runtime.protectedRegions(), claims: context.claims ?? [], self: context.self, dimension };
  return besideLand(move, known, door) ? move : null;
}

/** What a `build` step says of whom its house is for. */
type BuildsFor = { readonly own?: boolean | undefined; readonly for?: string | undefined };

/** Whether the house a `build` asks for is the bot's own: said by `own`, or asked for by nobody else. */
export function buildsOwnHouse(context: Pick<SkillContext, "requester" | "self">, step: BuildsFor): boolean {
  const asker = step.for ?? context.requester;
  return step.own === true || asker === undefined || sameOwner(asker, context.self ?? "");
}

/**
 * The door of the move's house left unfinished in this dimension, which the next `build` of the bot's own house goes back
 * to (a house for another player does not); else null.
 */
export async function moveHouseLeft(context: Pick<SkillContext, "villageMove" | "self" | "claims" | "runtime" | "requester">, step: BuildsFor, unfinished: UnfinishedHouse | null | undefined, dimension: string): Promise<Position | null> {
  if (!buildsOwnHouse(context, step)) return null;
  if (unfinished?.dimension === undefined || unfinished.as !== undefined || !sameDimensionName(unfinished.dimension, dimension)) return null;
  const { owner, site } = unfinished;
  return (await moveOfHouse(context, { owner, door: site.door, dimension: unfinished.dimension })) === null ? null : site.door;
}
