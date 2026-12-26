// One claim check on arrival at a remembered house, rearmed only by a departure.
import type { MaterialCount } from "../building/blueprint.ts";
import { unfinishedHousePlan } from "../building/house-facts.ts";
import { planTemplate, type HousePlan, type Materials, type Site } from "../building/plan.ts";
import { templateOfHouse, type BuildAs } from "../building/templates.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { placeNoteKey } from "../memory-places.ts";
import type { KnownPlace } from "../mind.ts";
import { areaKey, BodyDown, type BotSnapshot, type Position } from "../runtime-client.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";
import { RESUME_RANGE } from "../skills/build-house.ts";
import { ensureClaimSign, type ClaimResult } from "../skills/claim-sign.ts";
import { distanceBetween } from "../skills/positions.ts";
import { isHomeHouse } from "../skills/set-home.ts";
import { DOORS_TAG } from "../skills/house-parts.ts";

export interface VisitHouse {
  readonly door: Position;
  readonly dimension: string;
  readonly owner: string;
  readonly what: string;
  /** What the house is built as: a free house's sign names nobody. */
  readonly as?: BuildAs | undefined;
  readonly claim: ClaimResult["claim"];
  /** A starter home is claimed only once its door stands at its door cell (task 2c; spec D2). */
  readonly starter: boolean;
  /** The house's plan from its template (null when nobody has a template for it any more: nothing to claim a sign for). */
  readonly plan: () => HousePlan | null;
  readonly remember: (claim: NonNullable<ClaimResult["claim"]>) => void;
}

/** The plan of a house at its site from the template it stands for, null for a house with no known template. */
function planOfHouse(house: { readonly template?: string; readonly kind?: string; readonly style?: string; readonly size?: string }, site: Site, materials: Materials | undefined, shapes: NonNullable<UnfinishedHouse["shapes"]> | undefined): HousePlan | null {
  const template = templateOfHouse(house);
  return template === undefined ? null : planTemplate(template, site, materials ?? {}, shapes ?? {});
}

/** The owner a house note names, or self for a legacy note of an own place; undefined when neither is known. */
function ownerOfNote(context: SkillContext, place: KnownPlace): string | undefined {
  return place.house?.owner ?? (place.own === true ? context.self : undefined);
}

/** Whether a door hangs at a starter's door cell; an unknown or unloaded cell does not count (no claim is made for it). */
async function doorStands(context: SkillContext, at: Position): Promise<boolean> {
  try {
    const { blocks, kinds } = await context.runtime.blocksIn(at, at);
    const kind = kinds[blocks.get(areaKey(at.x, at.y, at.z)) ?? ""];
    return kind !== undefined && kind.known !== false && (kind.tags ?? []).includes(DOORS_TAG);
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return false;
  }
}

/**
 * One visit per house: the newest note of each dimension and door ({@link placeNoteKey}: two houses of one template share a
 * name). Legacy ownership is safe only for an explicitly own house.
 */
export function visitHouses(context: SkillContext, places: readonly KnownPlace[]): VisitHouse[] {
  const newest = new Map<string, KnownPlace>();
  for (const place of places) {
    const house = place.house;
    if (house?.dimension === undefined || ownerOfNote(context, place) === undefined) continue;
    newest.set(placeNoteKey(place), place);
  }
  const houses: VisitHouse[] = [];
  for (const place of newest.values()) {
    const house = place.house;
    const owner = ownerOfNote(context, place);
    if (house === undefined || owner === undefined || house.dimension === undefined) continue;
    // A free house is visited while the note holds it: once claimed or ended, nothing is written there.
    if (house.as === "free" && context.villageMove?.freeHouses?.holds(house.door) !== true) continue;
    houses.push({
      door: house.door, dimension: house.dimension, owner, what: place.name, as: house.as, claim: house.claim ?? null, starter: house.starter === true,
      plan: () => planOfHouse(house, house, house.materials, house.shapes),
      remember: (claim) => {
        context.remember?.({ ...place, house: { ...house, owner, claim } });
        // The home is read from its own record, so a claim of the home's sign is written there too.
        const home = context.home?.() ?? null;
        if (home !== null && isHomeHouse(home, house.door, house.dimension)) context.setHome?.({ ...home, house: { ...home.house, owner, claim } });
      },
    });
  }
  const unfinished = context.building?.unfinished;
  if (unfinished?.owner !== undefined && unfinished.dimension !== undefined) houses.push({
    door: unfinished.site.door, dimension: unfinished.dimension, owner: unfinished.owner, what: unfinished.kind, as: unfinished.as,
    // The same blueprint as build, without surveying the world between visits.
    claim: unfinished.claim ?? null, starter: unfinishedHousePlan(unfinished)?.template.starter === true, plan: () => unfinishedHousePlan(unfinished),
    remember: (claim) => { context.building!.unfinished = { ...unfinished, claim }; },
  });
  return houses;
}

/** Build rechecks every batch on resume, so all its material kinds remain reserved (P4-21 T12 review). */
function reservedForHouse(context: SkillContext): readonly MaterialCount[] {
  const house = context.building?.unfinished;
  if (house === undefined || house === null) return [];
  return unfinishedHousePlan(house)?.bill ?? [];
}

export class ClaimVisits {
  private readonly wasFar = new Map<string, boolean>();

  /** Consume the arrival before awaiting anything, including failed reads and aborted model calls. */
  async check(context: SkillContext, houses: readonly VisitHouse[], after: BotSnapshot): Promise<string | null> {
    let arriving: VisitHouse | undefined;
    for (const house of houses) {
      const { x, y, z } = house.door;
      const key = `${house.dimension.replace(/^minecraft:/u, "")}|${x},${y},${z}`;
      const distance = sameDimension(house.dimension, after.dimension) ? distanceBetween(house.door, after.position) : Infinity;
      if (distance > 2 * RESUME_RANGE) this.wasFar.set(key, true);
      else if (arriving === undefined && distance <= RESUME_RANGE && this.wasFar.get(key) !== false) {
        this.wasFar.set(key, false);
        arriving = house;
      }
    }
    if (arriving === undefined || context.signal.aborted) return null;
    if (arriving.starter && !(await doorStands(context, arriving.door))) return null;
    const spot = arriving.plan()?.sign ?? null;
    if (spot === null) return null;
    const result = await ensureClaimSign(context, { spot, door: arriving.door, owner: arriving.owner, dimension: arriving.dimension, what: arriving.what, as: arriving.as }, {
      craft: true, reserved: reservedForHouse(context), at: after, knownClaim: arriving.claim,
    });
    if (result.claim !== null && JSON.stringify(result.claim) !== JSON.stringify(arriving.claim)) arriving.remember(result.claim);
    return `claim visit: ${result.status}; ${result.detail}`;
  }
}
