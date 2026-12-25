// What a finished house leaves in the memory: the place, the home record, and the ends of a village move.
import { builtWith } from "../building/house-facts.ts";
import { houseBox } from "../building/house-site.ts";
import type { KnownPlace } from "../mind.ts";
import type { SkillContext } from "../skills.ts";
import { noteOldDoor } from "../village/move.ts";
import type { SitePlan } from "./build-house.ts";
import type { ClaimResult } from "./claim-sign.ts";

/**
 * Remembers a finished house as a place; the first own house it knows (no home record, no own house learned before:
 * an older memory's nearest own house is already its home) is also its home, the choice of `set_home` coming later. The
 * house of a village move is the home whatever stood, marked `moved` and `forMove`, and its written claim ends the move.
 * A house built "as" (the warehouse, a free house) is no home and no own house: the place only keeps its claim.
 */
export async function rememberHouse(context: SkillContext, { own: built, moving, plan, identity, again }: Pick<SitePlan, "own" | "moving" | "plan" | "identity" | "again">, name: string, { record: claim, written }: { readonly record: NonNullable<ClaimResult["claim"]> | undefined; readonly written: boolean }): Promise<void> {
  const own = built && again.as === undefined;
  const { template } = plan;
  const { door, facing } = plan.site;
  const roof = plan.roofTop;
  const memory = { ...builtWith(plan), ...identity, ...(claim !== undefined && { claim }), ...(moving && { forMove: true as const }), ...(again.as !== undefined && { as: again.as }) };
  // A classic file is remembered by its size and style as before; any other template by its id and family.
  const house: NonNullable<KnownPlace["house"]> = template.classic === undefined
    ? { template: template.id, family: template.family, ...memory }
    : { size: template.classic.size, style: template.classic.style, ...memory };
  const firstOwn = own && context.setHome !== undefined && context.home?.() === null && (context.ownHouses?.().length ?? 0) === 0;
  context.remember?.({ name, detail: `door ${door.x} ${door.y} ${door.z} facing ${facing}; stand on its roof at ${roof.x} ${roof.y} ${roof.z}`, ...(own && { own: true }), house });
  if (firstOwn || moving) {
    const dimension = identity.dimension ?? (await context.runtime.status()).dimension;
    // The old house is noted before the move's house replaces it: `move_things` empties it.
    if (moving) noteOldDoor(context.villageMove, context.home?.() ?? null, { door, dimension });
    context.setHome?.({ name, door, facing, dimension, ...houseBox(plan.batches.flat()), house, ...(moving && { moved: true }) });
  }
  if (moving && written) context.villageMove?.moveDone(door);
}
