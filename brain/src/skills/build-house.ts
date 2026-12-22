// Building a house from the persona's style (build): the site, its protection and leveling, then the parts.
import { placeText } from "#src/world/place-text.js";
import { MAX_LISTED_BLOCKS, type Step } from "../actions.ts";
import { isCanopy } from "../block-kinds.ts";
import { describeMaterials, shortfall, STRUCTURAL_ROLES, type MaterialCount } from "../building/blueprint.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { carriedDoor, checkMaterials, cheapHouseBlocks, roleCells, rolesFromBlocks, shapesForMaterials, temporaryRoles } from "../building/materials.ts";
import { builderStand, chooseSite, planHouse, siteAt, styleOrDefault, type HousePlan, type Materials, type Site } from "../building/plan.ts";
import type { Style } from "../building/styles.ts";
import { HOUSE_SIZES, type HouseSize } from "../building/house.ts";
import { levelBox } from "../building/terrain.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { homePlotClash, type Plot } from "../land/plots.ts";
import { protectHouseBox, protectPlot, releasePlot } from "../land/reserve.ts";
import { describeWay } from "../gathering/fetch-farther.ts";
import { withMaterialsKept, type Release } from "../gathering/gather-materials.ts";
import { areaKey, type BotRuntime, type BotSnapshot, type Position, type ProtectedArea } from "../runtime-client.ts";
import type { KnownPlace } from "../mind.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { buildParts, spareCells } from "./house-parts.ts";
import { ensureClaimSign, signToUse, type ClaimResult } from "./claim-sign.ts";
import { levelZone } from "./level-zone.ts";
import { distanceBetween, findPlayer, navigateInput } from "./positions.ts";
import { houseInPlot, releaseArea } from "./protect-area.ts";
import { areaNamed, boxesOverlap, describeOverlaps, nearestClearSpot, overlapsOf, SITE_SEARCH } from "./protected-areas.ts";
import { sameCell } from "./structure-audit.ts";

/** An unfinished house is resumed only by a build step this close to its door; farther away a new one is started. */
export const RESUME_RANGE = 6;

/**
 * Builds a house from the persona's style where the bot stands, facing the requester, with carried blocks only (the
 * model fetches them first with `get_items`); one `build_structure` call per batch. A house left unfinished (a cell
 * refused, the step set aside) is finished at the same site by the next build of the same kind.
 */
export async function build(context: SkillContext, step: Extract<Step, { skill: "build" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  const style = styleOrDefault(context.style);
  const kind = `${step.size} ${style.id} house`;
  const what = `a ${kind}`;
  // The unfinished house is resumed where it stands; asked to build somewhere else, she starts a new one (live
  // 2026-10-02: "change of plan, build it right here" resumed the old pond-side site).
  // At given coordinates (its door), wherever she happens to stand (live 2026-10-02: asked for a house at a place,
  // she walked to a crafting table for the materials and built where the table was).
  const at = step.x !== undefined && step.y !== undefined && step.z !== undefined ? { x: step.x, y: step.y, z: step.z } : null;
  const unfinished = context.building?.unfinished;
  const resumed = unfinished?.kind === kind && distanceBetween(at ?? snapshot.position, unfinished.site.door) <= RESUME_RANGE ? unfinished : null;
  // Her own house has no asker to face or to name (an ordered house is the asker's unless the step says `own`).
  const own = resumed?.owner === undefined ? step.own === true || context.requester === undefined : context.self !== undefined && sameOwner(resumed.owner, context.self);
  const toward = own || context.requester === undefined ? null : findPlayer(snapshot, context.requester)?.position ?? null;
  // A resumed house keeps the materials it was started with; the step's are ignored then.
  const chosen = resumed === null ? await newHouseMaterials(context, style, step, snapshot.inventory) : { materials: resumed.materials ?? {}, shapes: resumed.shapes ?? {}, plainRoles: resumed.plainRoles ?? [] };
  if (typeof chosen === "string") return { status: "failed", detail: `cannot build ${what} with those materials: ${chosen}` };
  const plan = planHouse(style, step.size, resumed?.site ?? (at === null ? chooseSite(snapshot.position, toward) : siteAt(at, toward)), chosen.materials, chosen.shapes, chosen.plainRoles);
  // A resumed house's result says what it resumed (spec D5); a stopped result has no detail and stays as it is.
  const said = (result: SkillResult): SkillResult => {
    if (resumed === null || result.status === "stopped" || result.detail === undefined) return result;
    return { ...result, detail: `${result.detail}${resumedClause(resumed, kind, step)}` };
  };
  if (resumed === null) {
    // A new site clear of every protected area before anything is protected or dug, and if not, where the nearest
    // clear one is (live 2026-10-03: told only "choose another zone clear of it", she stepped one block at a time,
    // and each refused start left its site protected for good: 16 house boxes, most of them never built).
    const areas = await context.runtime.protectedRegions();
    const blocked = overlapsOf(areas, siteBox(plan));
    // The home plot (21 x 21 around the door) of a house must not overlap another home plot of the same bot; a house built
    // for another player reserves none, so it clashes with none.
    const homeClash = (door: Position): ProtectedArea | undefined => !own || context.self === undefined ? undefined : homePlotClash(areas, context.self, snapshot.dimension, door);
    const clashing = homeClash(plan.site.door);
    if (blocked.length > 0 || clashing !== undefined) {
      const yours = own && blocked.length > 0 ? overHousesOfHers(context, blocked, snapshot.dimension, siteBox(plan)) : null;
      if (yours !== null) return { status: "failed", detail: `the site of ${what} (door at ${placeText(plan.site.door)}) ${yours}` };
      if (blocked.length === 0 && clashing !== undefined) {
        const near = nearestClearSite(areas, style, step.size, plan.site, toward, (door) => homeClash(door) === undefined);
        const clear = near === null ? null : await groundedDoor(context.runtime, near);
        const where = clear === null
          ? `no site clear of home plots within ${SITE_SEARCH} blocks: ask whoever asked you, or build somewhere else`
          : `the nearest site clear of them has its door ${describeWay(snapshot.position, clear)}, at ${placeText(clear)}: build there with those coordinates, or ask whoever asked you`;
        const site = `the site of ${what} (door at ${placeText(plan.site.door)})`;
        // Only over the bot's own home is there a house to build away from or improve (plan 2026-12-22-level6-d-fixes-brain B5b, S5).
        const overlapping = clashing.plot?.kind === "home" && context.self !== undefined && sameOwner(clashing.owner, context.self)
          ? `your home #${clashing.regionId}: build at least 21 blocks from that door, or improve that house`
          : areaNamed(clashing, context.self);
        return { status: "failed", detail: `${site}: its home plot would overlap ${overlapping}; ${where}` };
      }
      const found = nearestClearSite(areas, style, step.size, plan.site, toward, (door) => homeClash(door) === undefined);
      const clear = found === null ? null : await groundedDoor(context.runtime, found);
      const where = clear === null
        ? `no site clear of protected areas within ${SITE_SEARCH} blocks: ask whoever asked you, or build somewhere else`
        : `the nearest site clear of them has its door ${describeWay(snapshot.position, clear)}, at ${placeText(clear)}: build there with those coordinates, or ask whoever asked you`;
      return { status: "failed", detail: `the site of ${what} (door at ${placeText(plan.site.door)}) ${describeOverlaps(context, blocked)}; ${where}` };
    }
    const sign = await signToFetch(context.runtime);
    const missing = shortfall(signedBill(plan.bill, sign), snapshot.inventory);
    // Only what is missing, named as the step that fetches it: get_items adds to what she carries, so asking for the
    // whole bill fetched it twice and filled her inventory (live 2026-10-02).
    if (missing.length > 0) {
      const ready = own ? await readyHouseClause({ context, step, plan, inventory: snapshot.inventory, missing, sign, at }) : "";
      return { status: "failed", detail: `missing ${describeMaterials(missing)} for ${what} (the rest is carried): fetch exactly the missing items with get_items, then build again${ready}`, bill: signedBill(plan.bill, sign) };
    }
  }
  if (at !== null) {
    const stand = builderStand(plan.site);
    context.progress?.(`walking to the site of ${what} at ${placeText(at)}`);
    const there = await context.body.act("navigate", navigateInput(stand, 1), `Walk to the site of ${what}.`, { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
    if (there.status !== "succeeded") return said({ status: "failed", detail: `could not reach the site of ${what} at ${placeText(at)}: ${there.error ?? there.status}` });
  }
  // The bill is not scaffolding while the house is built: the walks of the site's leveling used the very blocks it needs
  // (live 2026-10-04: 16 of 36 cobblestone).
  const identity = resumed === null
    ? { ...(own ? context.self !== undefined && { owner: context.self } : { owner: context.requester }), dimension: snapshot.dimension }
    : { ...(resumed.owner !== undefined && { owner: resumed.owner }), ...(resumed.dimension !== undefined && { dimension: resumed.dimension }) };
  return withMaterialsKept(context.runtime, plan.bill.map((entry) => entry.item), (release) => buildOnSite(context, { step, kind, what, style, own, resumed, plan, identity, previous: resumed === null ? withoutPrevious(context.building?.unfinished) : resumed.previous ?? null, release })).then(said);
}

/** The note the house replaced, keeping its own `previous` out: one level of history (null: none). */
function withoutPrevious(note: UnfinishedHouse | null | undefined): PreviousNote | null {
  if (note === null || note === undefined) return null;
  const { previous: _replaced, ...kept } = note;
  return kept;
}

/** An unfinished note without its own `previous`: the one a house keeps of the note it replaced. */
type PreviousNote = NonNullable<UnfinishedHouse["previous"]>;

/** The clause a resumed house's result ends with: what it resumed, its saved materials, and that the step's were not used when it named others. */
function resumedClause(resumed: UnfinishedHouse, kind: string, step: Extract<Step, { skill: "build" }>): string {
  const savedMaterials = resumed.materials ?? {};
  const saved = Object.entries(savedMaterials).map(([role, block]) => `${role} ${block}`);
  const withSaved = saved.length === 0 ? "" : ` with its saved materials (${saved.join(", ")})`;
  const others = step.materials !== undefined && namesOtherMaterials(savedMaterials, step.materials);
  return `; resumed your unfinished ${kind}${withSaved}${others ? ", not the step's materials" : ""}`;
}

/** Whether the step names a role or a listed block that the saved materials do not hold (the same ones named again name none). */
function namesOtherMaterials(saved: Materials, listed: Materials | string[]): boolean {
  if (Array.isArray(listed)) return listed.some((block) => !Object.values(saved).includes(block));
  return Object.entries(listed).some(([role, block]) => saved[role] !== block);
}

/** What a new house is made of: the step's role map or its list of full blocks filled into the structural roles; else the sentence that refuses them. */
async function newHouseMaterials(context: SkillContext, style: Style, step: Extract<Step, { skill: "build" }>, inventory: BotSnapshot["inventory"]): Promise<Pick<HousePlan, "materials" | "shapes" | "plainRoles"> | string> {
  const listed = step.materials;
  if (!Array.isArray(listed)) {
    const materials = listed ?? {};
    const refusal = Object.keys(materials).length === 0 ? null : checkMaterials(materials, style, await context.runtime.blockKinds(Object.values(materials).filter((block) => block !== "air")));
    return refusal ?? { materials, shapes: shapesForMaterials(style, materials), plainRoles: [] };
  }
  const kinds = await context.runtime.blockKinds([...new Set([...listed, ...inventory.map((stack) => stack.name)])]);
  const falling = listed.find((block) => kinds[block]?.falls === true);
  if (falling !== undefined) return `${falling} falls when nothing holds it up: list full blocks that stay in place`;
  const unknown = listed.find((block) => kinds[block] === undefined);
  if (unknown !== undefined) return `${unknown} is no block id: list full blocks you carry`;
  const notFull = listed.find((block) => kinds[block]?.fullCube !== true);
  if (notFull !== undefined) return `${notFull} is not a full block: list full blocks you carry`;
  const carried = new Map<string, number>();
  for (const stack of inventory) carried.set(stack.name, (carried.get(stack.name) ?? 0) + stack.count);
  const { materials } = rolesFromBlocks(listed, roleCells(style, step.size), carried, carriedDoor(inventory, (name) => kinds[name]));
  return checkMaterials(materials, style, kinds) ?? { materials, shapes: {}, plainRoles: STRUCTURAL_ROLES };
}

/**
 * What a site says when each protected area it overlaps is hers, holds the door of a finished house of hers, and the site
 * overlaps that house itself (an area wider than its house, a base of radius 31, is no reason to name it): that it is
 * her house there, and that `improve_house` swaps the parts of a temporary one (when it is the house that step works
 * on); no site elsewhere is offered, the answer to "build another house here" being the house already standing (bench
 * `.agent/bench/replay-l6fix.ts` `overlap own-house`: 14 of 46 `build` steps after the answer against 41 of 46 with
 * today's text). Null for any other overlap.
 */
function overHousesOfHers(context: SkillContext, blocked: readonly ProtectedArea[], dimension: string, site: { readonly min: Position; readonly max: Position }): string | null {
  const held = blocked.map((area) => context.ownHouses?.().find(({ house }) => house !== undefined && context.self !== undefined && sameOwner(area.owner, context.self) && holdsDoor(area, house.door) && (house.dimension === undefined || sameDimension(dimension, house.dimension))));
  if (held.length === 0 || held.some((place) => place === undefined)) return null;
  if (!held.every((place) => boxesOverlap(boxOfHouse(place!.house!), site))) return null;
  // `improve_house` works on one house (`ownHouse`): its parts are named only when that house is one of those held.
  const improvable = context.ownHouse?.()?.house;
  const temporary = improvable !== undefined && held.some((place) => sameCell(place!.house!.door, improvable.door)) && temporaryRoles(improvable.materials, styleOrDefault(improvable.style), improvable.plainRoles).length > 0;
  const areas = blocked.map((area) => `#${area.regionId} '${area.label}' (yours: the house you built there)`).join(", ");
  return `overlaps protected area${blocked.length === 1 ? "" : "s"} ${areas}${temporary ? "; improve_house swaps its temporary parts" : ""}`;
}

/** Whether the cell `door` lies inside `area`'s box. */
function holdsDoor(area: ProtectedArea, door: Position): boolean {
  return door.x >= area.min.x && door.x <= area.max.x && door.y >= area.min.y && door.y <= area.max.y && door.z >= area.min.z && door.z <= area.max.z;
}

/** The sign a fresh house's bill adds when none is carried (the one `signToUse` picks, no crafting during construction); null: one is carried, none is ready or the read failed. */
async function signToFetch(runtime: BotRuntime): Promise<string | null> {
  try {
    const sign = await signToUse(runtime, []);
    return sign === null || sign.carried ? null : sign.item;
  } catch {
    return null;
  }
}

/** The house's whole bill: its blocks, and one of the sign to fetch when one must be. */
function signedBill(bill: readonly MaterialCount[], sign: string | null): readonly MaterialCount[] {
  return sign === null ? bill : [...bill, { item: sign, count: 1 }];
}

/**
 * The wording of a refusal's ready step: the bench arm `house ready` of `.agent/bench/replay-l6fix.ts` (13 of 42 recorded
 * calls then sent a `build` with a list of blocks, against 0 of 42 with the refusal alone), letter for letter.
 */
const READY_HOUSE = { lead: "; or now, a temporary house from the full blocks you carry: ", trail: " (improve_house swaps in your style's blocks later)", also: "; it also takes " };

/**
 * For a small house of her own refused for what she lacks: the `build` step the blocks she carries already cover (a list
 * of full blocks that stay in place), and the door and sign it still takes. Empty when only the door and the sign are
 * missing (the refusal already names them), when no carried blocks cover the house or when their kinds cannot be read.
 */
async function readyHouseClause({ context, step, plan, inventory, missing, sign, at }: { context: SkillContext; step: Extract<Step, { skill: "build" }>; plan: HousePlan; inventory: BotSnapshot["inventory"]; missing: readonly MaterialCount[]; sign: string | null; at: Position | null }): Promise<string> {
  const door = plan.materials.door ?? plan.style.palette.door;
  if (step.size !== "small" || missing.every(({ item }) => item === door || item === sign)) return "";
  let cheap: ReturnType<typeof cheapHouseBlocks>;
  try {
    const kinds = await context.runtime.blockKinds(inventory.map((stack) => stack.name));
    cheap = cheapHouseBlocks(plan.style, inventory, (name) => kinds[name], MAX_LISTED_BLOCKS);
  } catch {
    return "";
  }
  if (!("blocks" in cheap)) return "";
  const ready = JSON.stringify({ skill: "build", structure: "house", size: "small", own: true, materials: cheap.blocks, ...(at !== null && at) });
  const takes = [cheap.door ? null : `1 ${cheap.styleDoor}`, sign === null ? null : `1 ${sign}`].filter((item) => item !== null);
  return `${READY_HOUSE.lead}${ready}${READY_HOUSE.trail}${takes.length === 0 ? "" : READY_HOUSE.also + takes.join(", ")}`;
}

/** What {@link build} worked out before the house is protected and built. */
interface SitePlan {
  readonly step: Extract<Step, { skill: "build" }>;
  readonly kind: string;
  readonly what: string;
  readonly style: ReturnType<typeof styleOrDefault>;
  readonly own: boolean;
  readonly resumed: UnfinishedHouse | null;
  readonly plan: HousePlan;
  readonly identity: Pick<UnfinishedHouse, "owner" | "dimension">;
  /** The note this house keeps of the one it replaced (`withoutPrevious`), or of the resumed note's `previous`. */
  readonly previous: PreviousNote | null;
  /** Gives the bill's blocks back to the scaffold list once no part still places them (`withMaterialsKept`). */
  readonly release: Release;
}

/** Old notes without an owner or dimension cannot safely acquire an automatic claim. */
async function claimHouse(context: SkillContext, { plan, identity, what }: SitePlan, knownClaim?: ClaimResult["claim"]): Promise<ClaimResult | null> {
  if (plan.sign === null || identity.owner === undefined || identity.dimension === undefined) return null;
  try {
    return await ensureClaimSign(context, { spot: plan.sign, door: plan.site.door, owner: identity.owner, dimension: identity.dimension, what }, { craft: false, reserved: plan.bill, knownClaim });
  } catch (error) {
    return { status: context.signal.aborted ? "stopped" : "failed", detail: `${String(error)}; inspect the claim cell on the next visit.`, claim: null };
  }
}

/** Confirmed text needs no end-pass repair; every other result gets the planned final check. */
function claimWritten(claim: ClaimResult | null): boolean {
  return claim !== null && ["standing", "placed", "filled"].includes(claim.status);
}

/** Sign trouble describes the claim, without changing a successfully built house's result. */
function claimClause(claim: ClaimResult | null, owner: string | undefined): string {
  if (claim === null) return "";
  return claimWritten(claim) ? `; claim sign placed: ${owner}; ${claim.detail}` : `; no claim sign yet: ${claim.status}; ${claim.detail}`;
}

/** What a build holds on its site: the home plot it reserved, the house box it protected, and the parts standing (`standing`). */
interface Held {
  /** The home plot reserved for this build, with whether this call made it (null: none reserved, or the store refused). */
  plot: { readonly plot: Plot; readonly created: boolean } | undefined;
  /** The house box's region, once protected. */
  box?: number;
  /** How many parts stand: 0 means nothing does yet (the resume's part, then whatever the build left). */
  standing: number;
  /**
   * The note that stood before a new house's build, put back whole when the build ends with nothing kept (there is one
   * slot): not after parts were refused or stopped, whose answer and half-placed blocks keep this house's note for a
   * resume. Null for a resumed house (giving up then puts back its `previous`), and for a new one when no note stood (it has
   * no `previous`).
   */
  readonly before: UnfinishedHouse | null;
  /** The note this house keeps of the one it replaced (one level): what a give-up leaves when `before` is null. */
  readonly previous: PreviousNote | null;
  /** The house's dimension, the plot's (an old note has none). */
  readonly dimension: string | undefined;
  /** The house is given up: the plot on its door goes, whether this call made it or not. */
  givenUp: boolean;
}

/**
 * Gives back what a build holds when no part of the house stands: its house box by its own id first (releasePlot finds
 * boxes by the owner's name, which a context without a name does not match), then the plot this build made. A house given
 * up gives back its plot whoever made it, unless the door of a known or of another unfinished house lies in it. A stop or
 * a failure after a part stands keeps both, and so does a resume with a part standing.
 */
async function giveBack(context: SkillContext, held: Held): Promise<void> {
  if (held.standing !== 0) return;
  if (held.box !== undefined) await releaseArea(context, held.box);
  if (held.plot === undefined) return;
  const goes = held.givenUp ? houseInPlot(context, held.plot.plot, held.dimension) === null : held.plot.created;
  if (goes) await releasePlot(context, held.plot.plot);
}

/** Writes the note of the unfinished house (null: none) and saves it at once. */
function noteUnfinished(context: SkillContext, note: UnfinishedHouse | null): void {
  if (context.building === undefined) return;
  context.building.unfinished = note;
  context.saveUnfinished?.();
}

/**
 * A new house that ends with no part standing and no resume promised: the note that stood before, if any, comes back
 * (there is one slot). With none before, its own note stays, to resume.
 */
function restoreNoteBefore(context: SkillContext, held: Held): void {
  if (held.standing === 0 && held.before !== null) noteUnfinished(context, held.before);
}

/** Gives the house of this build up: nothing of it stays noted or kept; {@link giveBack} then releases what it held. */
function giveUp(context: SkillContext, held: Held): void {
  held.standing = 0;
  held.givenUp = true;
  noteUnfinished(context, held.before ?? held.previous);
}

/** The note of the house a build works on: `part` parts stand, its site `prepared` or still to level. */
function unfinishedNote({ kind, plan, identity, previous }: SitePlan, { part, prepared, claim, refused }: Pick<UnfinishedHouse, "part" | "prepared" | "claim" | "refused">): UnfinishedHouse {
  return { kind, site: plan.site, part, prepared, materials: plan.materials, ...(Object.keys(plan.shapes).length > 0 && { shapes: plan.shapes }), ...(plan.plainRoles.length > 0 && { plainRoles: plan.plainRoles }), ...identity, ...(claim !== undefined && { claim }), ...(refused !== undefined && refused.length > 0 && { refused }), ...(previous !== null && { previous }) };
}

/**
 * The note a finished house leaves in the slot: the note it replaced (`held.before` whole, else the one it kept as
 * `previous`), unless that note's house is this one, which is superseded: the same dimension (or none known) and an
 * overlapping box. Null when nothing is left.
 */
function noteAfterFinish(context: SkillContext, { plan, identity }: SitePlan, previous: UnfinishedHouse | null): UnfinishedHouse | null {
  if (previous === null) return null;
  const otherDimension = identity.dimension !== undefined && previous.dimension !== undefined && !sameDimension(identity.dimension, previous.dimension);
  if (otherDimension) return previous;
  const replacedBox = houseBox(unfinishedPlan(context, previous).batches.flat());
  return boxesOverlap(replacedBox, houseBox(plan.batches.flat())) ? null : previous;
}

/**
 * The plan of an unfinished note, the blueprint a build and a visit resume: the same blueprint as build, without surveying
 * the world between visits.
 */
export function unfinishedPlan(context: SkillContext, house: UnfinishedHouse): HousePlan {
  const size = house.kind.split(" ")[0] as HouseSize;
  if (!(size in HOUSE_SIZES)) throw new Error(`Unknown unfinished house size: ${size}`);
  return planHouse(styleOrDefault(context.style), size, house.site, house.materials ?? {}, house.shapes ?? {}, house.plainRoles ?? []);
}

/**
 * {@link build} from the protection of the site to the end. The home plot (21 x 21 around the door, ADR-035) is the bot's
 * own house's only: a house built for another player reserves none, and its box is protected alone. A home plot another
 * home of hers overlaps is refused for a new house (before gathering); an unfinished house that is resumed is still
 * finished, with its box alone and the answer saying it has no plot (live 2026-12-21).
 */
async function buildOnSite(context: SkillContext, sitePlan: SitePlan): Promise<SkillResult> {
  const { kind, what, resumed, plan, own } = sitePlan;
  const reserved = own ? await protectPlot(context, "home", plan.site.door, kind, `Keep my home plot of the ${kind} I am building.`, context.self) : undefined;
  if (reserved !== undefined && "refused" in reserved && resumed === null) return { status: "failed", detail: `could not reserve the home plot of ${what}: ${reserved.refused}` };
  const before = resumed === null ? context.building?.unfinished ?? null : null;
  const held: Held = { plot: reserved !== undefined && !("refused" in reserved) ? reserved : undefined, standing: resumed?.part ?? 0, before, previous: sitePlan.previous, dimension: sitePlan.identity.dimension, givenUp: false };
  // Noted and saved before the site is touched: a brain killed from here on leaves a house the next build finishes.
  if (resumed === null) noteUnfinished(context, unfinishedNote(sitePlan, { part: 0, prepared: false }));
  try {
    return await buildInHome(context, sitePlan, reserved, held);
  } catch (error) {
    // A throw after the reservation gives back what nothing stands on, as a failed or stopped build does, then goes on.
    // A give-back that throws too leaves the note as it is (naming what is still held, unless the house was already
    // given up), and the first error goes on.
    const givenBack = await giveBack(context, held).then(() => true, () => false);
    if (givenBack && resumed === null && held.standing === 0) noteUnfinished(context, before);
    throw error;
  }
}

/** {@link buildOnSite} from the house box to the end, with what it holds in `held`. */
async function buildInHome(context: SkillContext, sitePlan: SitePlan, reserved: Awaited<ReturnType<typeof protectPlot>> | undefined, held: Held): Promise<SkillResult> {
  const { kind, what, resumed, plan, identity } = sitePlan;
  // The house box in the plot: protected before the first block and again on every resume (the runtime keeps one region
  // per box): its own gathering and goals must not dig into the house (ADR-012). The build itself still works inside it.
  const { outcome: protection, noPlot } = await protectHouseBox(context, reserved, houseBox(plan.batches.flat()), kind, `Keep my own digging out of the ${kind} I am building.`, context.self);
  if (protection.status === "failed") {
    await giveBack(context, held);
    if (resumed === null) noteUnfinished(context, held.before);
    return { status: "failed", detail: `could not protect the site of ${what}: ${protection.error}` };
  }
  held.box = protection.area.regionId;
  let claimRecord = resumed?.claim;
  // The parts standing only grow: a stop that names an earlier part (the first check of a resumed house) keeps the ones that stand.
  const leaveUnfinished = (part: number, prepared = true, refused = resumed?.refused) => {
    held.standing = Math.max(held.standing, part);
    // The record counts the parts that stand, never all of them: a resume checks the last part again. Saved at each
    // change, so a brain killed with parts standing does not take the house for one with nothing standing.
    const recorded = Math.min(held.standing, plan.batches.length - 1);
    noteUnfinished(context, unfinishedNote(sitePlan, { part: recorded, prepared, claim: claimRecord, refused }));
  };
  // The site first, the first time only: everything above the floor in the house's box dug, holes under it filled, so
  // no part meets terrain, water or loose stone (live 2026-10-01/02).
  if (resumed === null || resumed.prepared === false) {
    // The site's own home plot is the house's land, not a neighbour: levelling inside it is the build's own work.
    const unprepared = await prepareHouseSite(context, { plan, kind, what }, protection.area.regionId, held.plot?.plot.regionId, { giveBack: () => giveBack(context, held), giveUp: () => giveUp(context, held), leaveUnfinished });
    if (unprepared !== null) {
      restoreNoteBefore(context, held);
      return unprepared;
    }
    // The site is ready: noted, so a brain killed from here on does not level the standing parts away.
    leaveUnfinished(held.standing);
  }
  let claim = await claimHouse(context, sitePlan, claimRecord);
  claimRecord = claim?.claim ?? claimRecord;
  if (claim?.status === "stopped" || context.signal.aborted) {
    await giveBack(context, held);
    leaveUnfinished(held.standing);
    restoreNoteBefore(context, held);
    return { status: "stopped" };
  }
  const spare = await spareCells(context, houseBox(plan.batches.flat()), plan.site.door, identity.dimension);
  const stopped = await buildParts(context, plan, what, {
    reserved: plan.bill,
    spare,
    release: sitePlan.release,
    keepAlways: plan.sign === null ? [] : [plan.sign.position, plan.sign.support, ...(claimRecord?.attach === "wall" || claim?.status === "unknown" || claim?.status === "taken" ? [plan.sign.wall] : [])],
    leave: (part, refused) => leaveUnfinished(part, true, refused),
    // Each part that settled as built stands in the record at once, so a throw after it keeps the house's place.
    settled: (parts) => leaveUnfinished(parts),
    refusedBefore: resumed?.refused,
    again: context.building === undefined ? "" : "; building it again resumes it there",
    // A house given up is no house any more: the give back releases its box, and its plot unless another house is in it.
    abandon: () => giveUp(context, held),
  });
  if (stopped !== null) {
    await giveBack(context, held);
    return stopped.status === "failed" ? { ...stopped, detail: `${stopped.detail}${claimClause(claim, identity.owner)}` } : stopped;
  }
  // Every part is built and checked: the house stands whole, so a throw from here on keeps its plot and box.
  held.standing = plan.batches.length;
  if (!claimWritten(claim)) {
    claim = await claimHouse(context, sitePlan, claimRecord);
    claimRecord = claim?.claim ?? claimRecord;
    if (claim?.status === "stopped" || context.signal.aborted) {
      leaveUnfinished(plan.batches.length - 1);
      return { status: "stopped" };
    }
  }
  const { door, facing } = plan.site;
  await rememberHouse(context, sitePlan, claimRecord);
  // Changed only once the house is remembered: a brain killed in between still has its note. The slot then holds the
  // note this house replaced (one level), unless that note's house is this one.
  noteUnfinished(context, noteAfterFinish(context, sitePlan, held.before ?? held.previous));
  return { status: "done", built: true, detail: `built ${what}, door at ${placeText(door)} facing ${facing}${claimClause(claim, identity.owner)}${noPlot === undefined ? "" : `; no home plot yet: ${noPlot}`}` };
}

/**
 * Remembers a finished house as a place; the first own house it knows (no home record, no own house learned before:
 * an older memory's nearest own house is already its home) is also its home, the choice of `set_home` coming later.
 */
async function rememberHouse(context: SkillContext, { step, kind, style, own, plan, identity }: SitePlan, claim: NonNullable<ClaimResult["claim"]> | undefined): Promise<void> {
  const { door, facing } = plan.site;
  const roof = plan.roofTop;
  const house: NonNullable<KnownPlace["house"]> = { size: step.size, style: style.id, door, facing, materials: plan.materials, ...(Object.keys(plan.shapes).length > 0 && { shapes: plan.shapes }), ...(plan.plainRoles.length > 0 && { plainRoles: plan.plainRoles }), ...identity, ...(claim !== undefined && { claim }) };
  const name = `the ${kind} you built${own ? "" : ` for ${identity.owner ?? context.requester}`}`;
  const firstOwn = own && context.setHome !== undefined && context.home?.() === null && (context.ownHouses?.().length ?? 0) === 0;
  context.remember?.({ name, detail: `door ${door.x} ${door.y} ${door.z} facing ${facing}; stand on its roof at ${roof.x} ${roof.y} ${roof.z}`, ...(own && { own: true }), house });
  if (firstOwn) context.setHome?.({ name, door, facing, dimension: identity.dimension ?? (await context.runtime.status()).dimension, ...houseBox(plan.batches.flat()), house });
}

/** How a build whose site cannot be made ready ends: what it holds given back, the house left for later or given up. */
interface SiteEnds {
  readonly giveBack: () => Promise<void>;
  readonly giveUp: () => void;
  readonly leaveUnfinished: (part: number, prepared: boolean) => void;
}

/** Levels the site of a house about to be built; null when it is ready, else the result that ends the build. */
async function prepareHouseSite(context: SkillContext, { plan, kind, what }: Pick<SitePlan, "plan" | "kind" | "what">, regionId: number, plotId: number | undefined, { giveBack, giveUp, leaveUnfinished }: SiteEnds): Promise<SkillResult | null> {
  const box = houseBox(plan.batches.flat());
  // Clearing and levelling the site is reshaping ground, not building (spec 2026-10-04-activity-time-travel-terraforming).
  context.phase?.("terraforming");
  const prepared = await levelZone(context, { minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z }, plan.site.door.y, `the site of ${what}`, {
    // Blocks do not fall: a house needs its ring level and the water above its floor gone, not a pond filled under
    // it (live 2026-10-02: 258 cobblestone mined for a site over a pond). Its own floor goes in even over water.
    below: 1,
    placedLater: new Set(plan.batches.flat().filter((cell) => cell.block !== "air").map((cell) => `${cell.x},${cell.y},${cell.z}`)),
  }, plan.bill, [regionId, ...(plotId === undefined ? [] : [plotId]), ...earlierProtections(context, kind, plan.site.door, regionId, await context.runtime.protectedRegions())]);
  // Nothing of the house stands yet: its site is not kept protected (a resume protects it again).
  if (prepared.status === "stopped" || context.signal.aborted) {
    leaveUnfinished(0, false);
    await giveBack();
    return { status: "stopped" };
  }
  if (prepared.status === "failed") {
    // A site another protected area overlaps cannot be prepared later either: the unfinished house is forgotten, not
    // offered again and again (live 2026-10-07: Ayla's unfinished house overlapped her other house #12; she went
    // back to it, protected a "temp_house" over it, and tried again).
    if (/overlaps protected area/u.test(prepared.detail)) {
      giveUp();
      await giveBack();
      return { status: "failed", detail: `could not prepare the site of ${what}: ${prepared.detail}; that unfinished house is given up: build a new one somewhere clear` };
    }
    await giveBack();
    leaveUnfinished(0, false);
    return { status: "failed", detail: `could not prepare the site of ${what}: ${prepared.detail}` };
  }
  context.phase?.("building");
  return null;
}

/**
 * Her own earlier protections of this same house: a region of hers, with its label, around its door (live 2026-10-04:
 * resuming her unfinished house, its site was refused for overlapping #12, the same house protected before with a
 * slightly different box). Read from the runtime, not from what this session learnt: after a restart the old box is
 * still there, and it is hers all the same.
 */
function earlierProtections(context: SkillContext, label: string, door: Position, current: number, areas: readonly ProtectedArea[]): number[] {
  return areas.filter((area) =>
    area.regionId !== current && context.self !== undefined && sameOwner(area.owner, context.self) && area.label === label &&
    door.x >= area.min.x - 1 && door.x <= area.max.x + 1 && door.z >= area.min.z - 1 && door.z <= area.max.z + 1,
  ).map((area) => area.regionId);
}

/** Everything a new house touches: its protected box and the box its site leveling digs and fills. */
export function siteBox(plan: ReturnType<typeof planHouse>): { readonly min: Position; readonly max: Position } {
  const house = houseBox(plan.batches.flat());
  const level = levelBox({ minX: house.min.x, maxX: house.max.x, minZ: house.min.z, maxZ: house.max.z }, plan.site.door.y);
  return {
    min: { x: house.min.x, y: Math.min(house.min.y, level.min.y), z: house.min.z },
    max: { x: house.max.x, y: Math.max(house.max.y, level.max.y), z: house.max.z },
  };
}

/**
 * The door of the nearest house site, at the same height, whose house and leveling overlap no protected area, as
 * `build` at those coordinates would plan it (facing whoever it is for); null when none lies within
 * {@link SITE_SEARCH} blocks. Geometry only: the ground there is leveled by the build as usual.
 */
function nearestClearSite(areas: readonly ProtectedArea[], style: ReturnType<typeof styleOrDefault>, size: HouseSize, refused: Site, toward: Position | null, fits: (door: Position) => boolean): Position | null {
  // One plan per facing, then moved: the box of a door elsewhere is the same box shifted.
  const boxes = new Map<string, { readonly min: Position; readonly max: Position }>();
  const boxFor = (door: Position) => {
    const facing = siteAt(door, toward).facing;
    let box = boxes.get(facing);
    if (box === undefined) {
      box = siteBox(planHouse(style, size, { door: refused.door, facing }));
      boxes.set(facing, box);
    }
    const [dx, dz] = [door.x - refused.door.x, door.z - refused.door.z];
    return { min: { x: box.min.x + dx, y: box.min.y, z: box.min.z + dz }, max: { x: box.max.x + dx, y: box.max.y, z: box.max.z + dz } };
  };
  return nearestClearSpot(areas, refused.door, boxFor, fits);
}

/** How far above and below a suggested site the ground of its column is looked for. */
const GROUND_SEARCH = 16;

/**
 * `door` moved to the walking level of its column: the feet cell over the highest solid block (leaves are not ground)
 * within {@link GROUND_SEARCH} of its height, as the walk to the site needs a cell to stand on (live 2026-10-11: a
 * door suggested at 70 over ground at 66, and the `go to` there failed NAVIGATION_TARGET_UNSUPPORTED). Unchanged when
 * the column shows no ground in that range.
 */
async function groundedDoor(runtime: BotRuntime, door: Position): Promise<Position> {
  const area = await runtime.blocksIn({ x: door.x, y: door.y - GROUND_SEARCH, z: door.z }, { x: door.x, y: door.y + GROUND_SEARCH, z: door.z });
  const solid = (y: number) => {
    const block = area.blocks.get(areaKey(door.x, y, door.z));
    return block !== undefined && area.kinds[block]?.solid === true && !isCanopy(area.kinds[block]);
  };
  for (let y = door.y + GROUND_SEARCH; y >= door.y - GROUND_SEARCH; y -= 1) {
    if (solid(y)) return { ...door, y: y + 1 };
  }
  return door;
}

/**
 * A house's protected box: its cells, a one-block ring around them and the layer under them, so gathering beside it
 * cannot undermine a wall or take the doorstep (live 2026-10-01: dirt dug under Tom's doorway).
 */
export function houseBox(cells: readonly Position[]): { readonly min: Position; readonly max: Position } {
  const xs = cells.map((cell) => cell.x);
  const ys = cells.map((cell) => cell.y);
  const zs = cells.map((cell) => cell.z);
  return {
    min: { x: Math.min(...xs) - 1, y: Math.min(...ys) - 1, z: Math.min(...zs) - 1 },
    max: { x: Math.max(...xs) + 1, y: Math.max(...ys), z: Math.max(...zs) + 1 },
  };
}

/** The protected box of a house of hers, as `build` planned it (a note's size, style, door and materials). */
export function boxOfHouse(house: NonNullable<KnownPlace["house"]>): ReturnType<typeof houseBox> {
  return houseBox(planHouse(styleOrDefault(house.style), house.size, { door: house.door, facing: house.facing }, house.materials, house.shapes, house.plainRoles).batches.flat());
}
