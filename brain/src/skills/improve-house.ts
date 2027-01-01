// Swapping the temporary parts of her own house for the template's blocks (improve_house).
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { isAir } from "../../../src/world/block-classification.ts";
import { billOfMaterials, type BlockRole, type MaterialCount, type WorldCell } from "../building/blueprint.ts";
import { readHouse, unseenWords, type HouseRead } from "../building/house-read.ts";
import { cellsToSwap, claimCells, defaultSwapRoles, takenByClaim } from "../building/house-swap.ts";
import { houseBox } from "../building/house-site.ts";
import { improvement, temporaryRoles } from "../building/materials.ts";
import { builderStand, type HousePlan, type Materials, type Site } from "../building/plan.ts";
import { describeShortfall, fetchClause, inPlaceWorks, scaffoldNeed, scaffoldReserve } from "../building/stage-progress.ts";
import { resumeStep, templateOfHouse, type Template } from "../building/templates.ts";
import { remadeClause } from "../building/tool-loss.ts";
import { withMaterialsKept, type Release } from "../gathering/materials-kept.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { billShortfall } from "../relations/items.ts";
import { areaKey } from "../runtime-types.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { moveHidingHouse } from "../village/move-hides.ts";
import { smallOf } from "../land/plots.ts";
import { protectHouseBox, protectPlot, releasePlot } from "../land/reserve.ts";
import { walkKeeping } from "../walks.ts";
import { noted } from "./build-house.ts";
import { buildParts, spareCells } from "./house-parts.ts";
import { isHomeHouse } from "./set-home.ts";
import { sameCell } from "./structure-audit.ts";

/**
 * Swaps the temporary parts of its own house for the template's blocks, in place (spec D3): only the cells whose world block
 * is not the target are sent, and `build_structure` digs the wrong block of a cell and places the right one. A small home
 * sends one cell per call, its door only when asked, and is checked by a box read once the swap ends. Of the parts named,
 * those not temporary are left and said (spec D4b: bots named all ten).
 */
export async function improveHouse(context: SkillContext, step: Extract<Step, { skill: "improve_house" }>): Promise<SkillResult> {
  const place = context.ownHouse?.() ?? null;
  const house = place?.house;
  if (place === null || house === undefined) return { status: "failed", detail: await noHouseDetail(context) };
  const template = templateOfHouse(house, context.templates);
  if (template === undefined) return { status: "failed", detail: `${place.name} is no longer a house you know how to build: its temporary parts stay as they are` };
  // Temporary parts: other blocks than the template's, and full-block parts the template would shape (a house from a list of blocks).
  const temporary = temporaryRoles(house.materials, template, house.plainRoles);
  if (temporary.length === 0) return { status: "failed", detail: "you have no temporary house of your own to improve" };
  const asked = step.roles ?? defaultSwapRoles(house, temporary);
  const roles = asked.filter((role) => temporary.includes(role));
  const notTemporary = asked.filter((role) => !temporary.includes(role));
  if (roles.length === 0 && notTemporary.length > 0) return { status: "failed", detail: `your house is not temporary in ${notTemporary.join(", ")}: its temporary parts are ${temporary.join(", ")}` };
  if (roles.length === 0) return { status: "failed", detail: `the only temporary part of your ${template.kind} is its door: improve it with roles ["door"]` };
  const result = await swapParts(context, { place, house, template, roles });
  if (notTemporary.length === 0 || !("detail" in result)) return result;
  return { ...result, detail: `${result.detail}; ${notTemporary.join(", ")} are not temporary: left as they are` };
}

/** {@link improveHouse} for `roles`, all of them temporary: from where the bot is to the parts swapped. */
async function swapParts(context: SkillContext, { place, house, template, roles }: Pick<ImprovePlan, "place" | "house" | "template" | "roles">): Promise<SkillResult> {
  const kind = template.kind;
  const what = `your ${kind}`;
  // Where the bot is decides the world the swap reads and sends to: a house is improved in its own dimension only.
  const snapshot = await context.runtime.status();
  if (house.dimension !== undefined && !sameDimension(snapshot.dimension, house.dimension)) return { status: "failed", detail: `${what} is in the ${house.dimension}: go there first, then improve again` };
  const { after, rest, plainRoles, changed } = improvement(template, house, roles);
  const read = await readAtHouse(context, { site: after.site, changed, kind, what });
  if ("status" in read) return read;
  const world = read.now?.world ?? null;
  // The cells not yet right: the bill, the scaffold, the reserve and the walk all use this list (spec D3).
  const toSwap = cellsToSwap(changed, world, house);
  const bill = billOfMaterials(toSwap);
  const sending = sendingPlan(house, after, toSwap);
  const signClause = signBlockClause(house, changed, world);
  if (toSwap.length === 0) {
    // Nothing to build; the house keeps its protection as after any improve.
    const guard = await protectImproved(context, house, template, after);
    if ("status" in guard) return guard;
    keepRecord(context, place, house, rest, plainRoles);
    return { status: "done", detail: doneDetail(what, roles, template, rest, plainRoles, `${signClause}${unseenWords(read.now?.unseen ?? [])}`, guard.noPlot) };
  }
  const { missing, owedNote } = billShortfall(bill, snapshot.inventory, context.owed?.() ?? []);
  // A roof swapped in place is reached the same way a roof built is: from the ground, by the routes' scaffold.
  const scaffold = scaffoldNeed(inPlaceWorks(after, toSwap), house.door.y, snapshot.inventory, snapshot.policy?.scaffoldBlocks, bill.map((entry) => entry.item));
  // The whole bill goes with the refusal: the step's record keeps it, its work keeps the names.
  if (missing.length > 0 || scaffold !== null) return { status: "failed", detail: `missing ${describeShortfall({ missing, scaffold })} to improve ${what} (the rest is carried${owedNote === "" ? "" : `; ${owedNote}`}): ${fetchClause({ missing, scaffold })}, then improve again`, bill };
  const walked = await walkToHouse(context, { site: after.site, kind, what, bill, scaffold: scaffoldReserve(inPlaceWorks(after, toSwap), house.door.y, snapshot.policy?.scaffoldBlocks, bill.map((entry) => entry.item)) });
  if (walked !== null) return walked;
  return withMaterialsKept(context.runtime, bill.map((entry) => entry.item), (release) => improveOnSite(context, { place, house, template, roles, after, changed, sending, toSwap, rest, plainRoles, signClause, bill, kind, what, release }));
}

/** The walk to a house's builder stand, the bill's blocks and `scaffold` kept for it: null once there, else the result that ends the step. */
async function walkToHouse(context: SkillContext, { site, kind, what, bill, scaffold }: { readonly site: Site; readonly kind: string; readonly what: string; readonly bill: readonly MaterialCount[]; readonly scaffold: ReturnType<typeof scaffoldReserve> }): Promise<SkillResult | null> {
  const { x, y, z } = site.door;
  context.progress?.(`walking to my ${kind} at ${x} ${y} ${z}`);
  const there = await walkKeeping(context, builderStand(site), `Walk to my ${kind}.`, { items: bill.map((entry) => entry.item), reserve: [], scaffold }, bill);
  if (context.signal.aborted) return { status: "stopped" };
  return there.status === "succeeded" ? null : { status: "failed", detail: `could not reach ${what} at ${x} ${y} ${z}: ${there.error ?? there.status}` };
}

/**
 * `changed` as they stand (`readHouse`). A cell in a chunk not loaded from where the bot stands is never counted: it
 * walks to the house first and reads again. A result ends the step.
 */
async function readAtHouse(context: SkillContext, { site, changed, kind, what }: { readonly site: Site; readonly changed: readonly WorldCell[]; readonly kind: string; readonly what: string }): Promise<{ readonly now: HouseRead | null } | SkillResult> {
  const now = await readHouse(context.runtime, changed);
  if (now === null || changed.every((cell) => now.world.has(areaKey(cell.x, cell.y, cell.z)))) return { now };
  const walked = await walkToHouse(context, { site, kind, what, bill: billOfMaterials(changed), scaffold: [] });
  return walked ?? { now: await readHouse(context.runtime, changed) };
}

/**
 * Why no house is offered to improve (`houseToImprove`): a small home at home with temporary parts still lacks its door or
 * its sign, and the step that adds them in its dimension is named; else there is no temporary house.
 */
async function noHouseDetail(context: SkillContext): Promise<string> {
  const none = "you have no temporary house of your own to improve";
  const home = context.home?.();
  const house = home?.house;
  const template = house?.starter === true ? templateOfHouse(house, context.templates) : undefined;
  if (!home || !house || template === undefined || temporaryRoles(house.materials, template, house.plainRoles).length === 0) return none;
  const lacks = [...(house.hung === true ? [] : ["a door"]), ...(house.claim === undefined ? ["a sign"] : [])].join(" and ");
  if (lacks === "") return none;
  const needs = `your ${template.kind} still needs ${lacks} before its blocks are swapped`;
  const { dimension } = await context.runtime.status();
  // A home the pending move hides gets no build step, but for a player's order (`mayFinishStandingHome`).
  const move = context.requester === undefined ? await moveHidingHouse(context, { door: house.door, dimension: home.dimension }, dimension) : null;
  if (move !== null) {
    const walk = move.landIn === null ? "" : `go to ${move.landIn}, then `;
    return `${needs}; that old home is left as it is while you move beside ${move.partner}: ${walk}{"skill":"build","own":true} builds your house there`;
  }
  // A build step at the door's coordinates in another dimension would start a second home there.
  if (!sameDimension(dimension, home.dimension)) return `${needs}, and it is in the ${home.dimension}: go there first`;
  const build = resumeStep({ kind: template.kind, template: template.id, site: { door: house.door } }, context.templates, { own: true });
  return `${needs}: fetch ${lacks}, then build again at its door: ${build}`;
}

/**
 * The plan sent: a small home's one cell per call, its sign block no part of it (the claim check would else ask that block to
 * be the plan's); any other house's parts with the cells the plan wants empty spared (never built into).
 */
function sendingPlan(house: NonNullable<KnownPlace["house"]>, after: HousePlan, toSwap: readonly WorldCell[]): HousePlan {
  if (house.starter !== true) return { ...after, batches: after.batches.map((batch) => batch.filter((cell) => !isAir({ name: cell.block }))) };
  return { ...after, cells: after.cells.filter((cell) => !takenByClaim(cell, house)), batches: toSwap.map((cell) => [cell]) };
}

/** What the result says of the block a small home's sign hangs on, when the swap leaves it as it stands; else "". */
function signBlockClause(house: NonNullable<KnownPlace["house"]>, changed: readonly WorldCell[], world: ReadonlyMap<string, string> | null): string {
  if (house.starter !== true) return "";
  const kept = changed.find((cell) => takenByClaim(cell, house) && world?.get(areaKey(cell.x, cell.y, cell.z)) !== cell.block);
  return kept === undefined ? "" : `; the ${kept.role} block your sign hangs on stays as it is`;
}

/** What {@link improveHouse} worked out before the house is protected and improved. */
interface ImprovePlan {
  readonly place: KnownPlace;
  readonly house: NonNullable<KnownPlace["house"]>;
  readonly template: Template;
  readonly roles: readonly BlockRole[];
  /** The whole house as the template plans it: its box and its spare cells. */
  readonly after: HousePlan;
  /** The cells of the roles swapped. */
  readonly changed: readonly WorldCell[];
  /** The plan sent: the cells not yet right (`toSwap`), one per call for a small home. */
  readonly sending: HousePlan;
  readonly toSwap: readonly WorldCell[];
  readonly rest: Materials;
  readonly plainRoles: readonly BlockRole[];
  /** What the result says of a block a small home's sign hangs on and the swap left; else "". */
  readonly signClause: string;
  readonly bill: readonly MaterialCount[];
  readonly kind: string;
  readonly what: string;
  /** Gives the bill's blocks back to the scaffold list once no part still places them (`withMaterialsKept`). */
  readonly release: Release;
}

/**
 * Protects the house again under the same label (the runtime keeps one region per box), as a build does: the region's id, or
 * the failed result. The home gets its home plot again first; an old home whose plot is refused keeps its house box alone
 * and says so in the result (`noPlot`).
 */
async function protectImproved(context: SkillContext, house: NonNullable<KnownPlace["house"]>, template: Template, after: HousePlan): Promise<{ readonly regionId: number; readonly noPlot?: string } | SkillResult> {
  const { kind } = template;
  const home = context.home?.();
  const atHome = home !== null && home !== undefined && isHomeHouse(home, house.door, house.dimension);
  const reserved = atHome ? await protectPlot(context, "home", house.door, kind, `Keep my home plot of the ${kind} I am improving.`, context.self, { small: smallOf(template) }) : undefined;
  const { outcome: protection, noPlot } = await protectHouseBox(context, reserved, houseBox(after.batches.flat()), kind, `Keep my own digging out of the ${kind} I am improving.`, context.self);
  if (protection.status === "failed") {
    // A plot this step made, with no box in it, is given back (an improve keeps what stands).
    if (reserved !== undefined && !("refused" in reserved) && reserved.created) await releasePlot(context, reserved.plot);
    return { status: "failed", detail: `could not protect your ${kind}: ${protection.error}` };
  }
  return { regionId: protection.area.regionId, ...(noPlot !== undefined && { noPlot }) };
}

/** {@link improveHouse} from the protection of the house to the end. */
async function improveOnSite(context: SkillContext, { place, house, template, roles, after, changed, sending, toSwap, rest, plainRoles, signClause, bill, kind, what, release }: ImprovePlan): Promise<SkillResult> {
  const guard = await protectImproved(context, house, template, after);
  if ("status" in guard) return guard;
  const remadeNotes: { readonly item: string; readonly note: string }[] = [];
  const spare = await spareCells(context, houseBox(after.batches.flat()), house.door, house.dimension);
  const parts = await withoutSwapped(context, sending, template, house, roles);
  // The claim sign and its block are never dug: routes keep them, and the claim check refuses a part that would change them.
  const stopped = await buildParts(context, parts, what, { reserved: bill, keepAlways: claimCells(house), spare, region: guard.regionId, leave: () => undefined, again: "; improve your house again", remadeNotes, release, told: `my ${kind}`, ...(house.starter === true && { audit: false }) });
  if (stopped !== null) return noted(stopped, remadeClause(remadeNotes));
  // A house that is no small home stands swapped now: recorded before the read below, so a body down there keeps it.
  if (house.starter !== true) keepRecord(context, place, house, rest, plainRoles);
  // What is left unseen is said; a small home's swap ends with this read too: every swapped cell holds its target, else
  // the count not yet right is said. A read that fails says so: a count from it would be a guess.
  const now = await readHouse(context.runtime, changed);
  if (house.starter === true) {
    if (now === null) return noted({ status: "failed", detail: `could not read ${what} to check the swap: improve ${what} again to finish it` }, remadeClause(remadeNotes));
    const left = toSwap.filter((cell) => now.world.get(areaKey(cell.x, cell.y, cell.z)) !== cell.block).length;
    if (left > 0) return noted({ status: "failed", detail: `${left} cells of ${what} are not yet right: improve ${what} again` }, remadeClause(remadeNotes));
    keepRecord(context, place, house, rest, plainRoles);
  }
  return { status: "done", detail: doneDetail(what, roles, template, rest, plainRoles, `${signClause}${unseenWords(now?.unseen ?? [])}${remadeClause(remadeNotes)}`, guard.noPlot) };
}

/**
 * The plan sent without the cells of the temporary parts not asked here that already hold the template's block (a swap
 * that ended with cells left): the record still names those parts temporary, and their old block is never put back. A
 * read that fails leaves the plan as it is.
 */
async function withoutSwapped(context: SkillContext, sending: HousePlan, template: Template, house: NonNullable<KnownPlace["house"]>, roles: readonly BlockRole[]): Promise<HousePlan> {
  const others = temporaryRoles(house.materials, template, house.plainRoles).filter((role) => !roles.includes(role));
  if (others.length === 0) return sending;
  const target = improvement(template, house, others).changed;
  const now = await readHouse(context.runtime, target);
  if (now === null) return sending;
  const swapped = target.filter((cell) => now.world.get(areaKey(cell.x, cell.y, cell.z)) === cell.block);
  return { ...sending, batches: sending.batches.map((batch) => batch.filter((cell) => !swapped.some((done) => sameCell(done, cell)))) };
}

/** The house's record with its temporary parts as `rest` leaves them: the home's record when it is the home, else the place's. */
function keepRecord(context: SkillContext, place: KnownPlace, house: NonNullable<KnownPlace["house"]>, rest: Materials, plainRoles: readonly BlockRole[]): void {
  const home: HomeRecord | null | undefined = context.home?.();
  const atHome = home !== null && home !== undefined && isHomeHouse(home, house.door, house.dimension);
  const { plainRoles: _improved, ...kept } = house;
  const improved = { ...kept, materials: rest, ...(plainRoles.length > 0 && { plainRoles }) };
  // The home is kept in its record, never as a place under its "your home: ..." name; any other house is a place.
  if (atHome && home !== null && home !== undefined) context.setHome?.({ ...home, house: improved });
  else context.remember?.({ ...place, house: improved });
}

/** The done sentence: the roles swapped, what stays temporary, the step's clauses (the sign's block left, the remade tools) and a home plot not yet kept. */
function doneDetail(what: string, roles: readonly BlockRole[], template: Template, rest: Materials, plainRoles: readonly BlockRole[], clauses: string, noPlot?: string): string {
  const swapped = roles.map((role) => template.palette[role] ?? "nothing"); // a role the house has no block for has nothing to swap back
  const still = [...Object.entries(rest).map(([role, block]) => `${role} ${block}`), ...plainRoles.filter((role) => rest[role] === undefined).map((role) => `${role} as full blocks`)].join(", ");
  return `improved ${what}: ${roles.join(", ")} now ${swapped.join(", ")}${still === "" ? "" : `; still temporary: ${still}`}${clauses}${noPlot === undefined ? "" : `; no home plot yet: ${noPlot}`}`;
}
