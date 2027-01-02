// One claim check on arrival at a remembered house, rearmed by a departure, or by what the check lacked: the door, a sign.
import type { MaterialCount } from "../building/blueprint.ts";
import { starterStep } from "../caring-finders.ts";
import { unfinishedHousePlan } from "../building/house-facts.ts";
import { planTemplate, type HousePlan, type Materials, type Site } from "../building/plan.ts";
import { templateOfHouse, type BuildAs } from "../building/templates.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { placeNoteKey } from "../memory-places.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { areaKey, BodyDown, type BotSnapshot, type Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { BUILD_COMPLETE, RESUME_RANGE } from "../skills/build-house.ts";
import { carriedSign, claimWaitsForSupport, ensureClaimSign, type ClaimResult } from "../skills/claim-sign.ts";
import { distanceBetween } from "../skills/positions.ts";
import { isHomeHouse } from "../skills/set-home.ts";
import { sameCell } from "../skills/structure-audit.ts";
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
  /** A house still being built: its sign waits for the porch cell it stands on. */
  readonly building?: true;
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
    door: unfinished.site.door, dimension: unfinished.dimension, owner: unfinished.owner, what: unfinished.kind, as: unfinished.as, building: true,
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

/** A step's detail once its house got its sign right after it: the words that asked for one (`noSign`) end with the ending that follows the sign (the finished build's, or the open cell's over the door). */
export function signedAfter(detail: string, result: SkillResult, hungAt: Position | undefined): string {
  if (hungAt === undefined || result.status !== "done" || result.noSign === undefined || !sameCell(result.noSign.door, hungAt)) return detail;
  return detail.replace(result.noSign.words, () => `; its sign hangs now${result.noSign?.after ?? BUILD_COMPLETE}`);
}

/** What makes the next look at a house near the bot: its arrival there, what the last look lacked, or nothing until it has been away. */
type Due = "arrival" | "door or porch" | "sign" | "seen";

/** A house's key in the visits' memory: its dimension and its door. */
const visitKey = ({ x, y, z }: Position, dimension: string): string => `${dimension.replace(/^minecraft:/u, "")}|${x},${y},${z}`;

export class ClaimVisits {
  private readonly due = new Map<string, Due>();
  /** The houses whose sign spot held something of another's at the last look: no build hangs a sign there. */
  private readonly taken = new Set<string>();

  /**
   * How to hang the sign a step brought (`before`, `after`: the bags; `owed`: what a trade owes), said while the own small home
   * `home` has its door and no sign: the build step walks there itself. Null for a sign carried before, a signed home, one
   * with no door yet, and one whose sign spot the last look found taken.
   */
  signToHang(home: HomeRecord | null, before: BotSnapshot, after: BotSnapshot["inventory"], owed: readonly MaterialCount[]): string | null {
    const sign = carriedSign(after, owed);
    if (home === null || sign === null || carriedSign(before.inventory, owed) !== null) return null;
    const { house, door, dimension } = home;
    if (house.starter !== true || house.hung !== true || house.template === undefined || house.claim?.placed === true) return null;
    if (!sameDimension(dimension, before.dimension) || this.taken.has(visitKey(door, dimension))) return null;
    return `you carry ${sign.item}, and your small home has its door and no sign: ${starterStep(house.template, door)} hangs it`;
  }

  /** The due houses near the bot: first those with a sign to see to (just arrived at, or a sign is carried now), then those that waited for a part. */
  private dueNear(houses: readonly VisitHouse[], after: BotSnapshot, owed: readonly MaterialCount[]): VisitHouse[] {
    const ready: VisitHouse[] = [];
    const unready: VisitHouse[] = [];
    for (const house of houses) {
      const key = visitKey(house.door, house.dimension);
      const distance = sameDimension(house.dimension, after.dimension) ? distanceBetween(house.door, after.position) : Infinity;
      if (distance > 2 * RESUME_RANGE) this.due.set(key, "arrival");
      if (distance > RESUME_RANGE) continue;
      const due = this.due.get(key) ?? "arrival";
      if (due === "arrival" || (due === "sign" && carriedSign(after.inventory, owed) !== null)) ready.push(house);
      else if (due === "door or porch") unready.push(house);
    }
    return [...ready, ...unready];
  }

  /**
   * One claim a step at most. Consume the arrival before awaiting anything, including failed reads and aborted model calls. A
   * look that found no door, no porch cell under the sign yet, or no sign to be had leaves the house due while the bot is near
   * (who builds a home does not walk away from it first); past a house that waits for a part, the next due one is looked at.
   * `hungAt`: the door of the house whose sign this look placed, filled or found standing.
   */
  async check(context: SkillContext, houses: readonly VisitHouse[], after: BotSnapshot): Promise<{ readonly clause: string; readonly hungAt?: Position } | null> {
    const owed = context.owed?.() ?? [];
    for (const house of this.dueNear(houses, after, owed)) {
      const key = visitKey(house.door, house.dimension);
      this.due.set(key, "seen");
      if (context.signal.aborted) return null;
      if (house.starter && !(await doorStands(context, house.door))) {
        this.due.set(key, "door or porch");
        continue;
      }
      const plan = house.plan();
      if (plan === null || plan.sign === null) continue;
      if (house.building === true && await claimWaitsForSupport(context, plan)) {
        this.due.set(key, "door or porch");
        continue;
      }
      const result = await ensureClaimSign(context, { spot: plan.sign, door: house.door, owner: house.owner, dimension: house.dimension, what: house.what, as: house.as }, {
        craft: true, reserved: [...reservedForHouse(context), ...owed], at: after, knownClaim: house.claim,
      });
      if (result.status === "no_sign") this.due.set(key, "sign");
      if (result.status === "taken") this.taken.add(key);
      else this.taken.delete(key);
      if (result.claim !== null && JSON.stringify(result.claim) !== JSON.stringify(house.claim)) house.remember(result.claim);
      const hung = result.status === "placed" || result.status === "filled" || result.status === "standing";
      return { clause: `claim visit: ${result.status}; ${result.detail}`, ...(hung && { hungAt: house.door }) };
    }
    return null;
  }
}
