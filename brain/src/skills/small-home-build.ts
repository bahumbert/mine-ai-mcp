// The build of a small home (a starter template): its plan filled from the blocks carried (and, on a resume, those standing), with a door and sign only when they can be hung.
import { isAir } from "../../../src/world/block-classification.ts";
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { billOfMaterials, describeMaterials, type MaterialCount, type WorldCell } from "../building/blueprint.ts";
import { houseBox } from "../building/house-site.ts";
import { carriedDoor } from "../building/materials.ts";
import { builderStand, chooseSite, planTemplate, siteAt, styleOrDefault, type HousePlan, type Site } from "../building/plan.ts";
import { countStarter, fillStarter, groundUnder, holeGroundCells, isOverDoor, type StarterFill, unusedItems, withoutOverDoor } from "../building/small-home.ts";
import { buildAgain } from "../building/stage-progress.ts";
import { starterFor, templateOfHouse, type FirstStepChoices, type Template } from "../building/templates.ts";
import { heldCounts, spareCounter, type OwedItem } from "../relations/items.ts";
import { areaKey, BodyDown, type BlockArea, type BlockKind, type BotSnapshot, type Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { walkKeeping } from "../walks.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { bedIngredientNames } from "../bed-recipe.ts";
import { placeText } from "#src/world/place-text.js";
import { BUILD_COMPLETE, RESUME_RANGE } from "./build-house.ts";
import { claimHouse } from "./claim-sign.ts";
import type { DoorChoice } from "./house-materials.ts";
import { buildParts, DOORS_TAG } from "./house-parts.ts";
import { claimClause, claimWritten, houseDetail, wholeIfComplete } from "./house-finished.ts";
import { distanceBetween } from "./positions.ts";
import { houseRecordAt, type HousePlace } from "./recorded-house.ts";
import { isHomeHouse } from "./set-home.ts";

/** A small home as this call builds it: its plan (the door and sign stay as chosen here), what it lacks, and the blocks still to place. */
export interface SmallHomePlan extends DoorChoice {
  /** The cells above the ground (and the ground, when it cannot be kept) that no carried block covers, of the plan in force. */
  readonly short: number;
  /** The carried blocks the home may use, counted in all. */
  readonly usable: number;
  /** The blocks still to place of the plan in force: the plan's cells but those already standing as planned. */
  readonly bill: readonly MaterialCount[];
  /** Cells it rests on were not read (a chunk not loaded, a failed read of a home with parts standing): the plan is not to be built. */
  readonly unread: boolean;
  /** The cell over the door is all that is left to place. */
  readonly onlyOverDoor: boolean;
  /** The cell over the door stays open: no carried block fills it (a home built before the roof covered it). */
  readonly overDoorLeftOut: boolean;
  /** The status the first plan was made from. */
  readonly snapshot: BotSnapshot;
  /** The refusal of the blocks chosen now ({@link smallHomeShort}); null when they cover the home. */
  readonly shortNow: (again: FirstStepChoices) => SkillResult | null;
  /** The blocks still to place, as chosen now (the plan in force). */
  readonly billNow: () => readonly MaterialCount[];
}

/** What a small home's first plan chose, and its later plans keep: the door, the sign and the ground filled under its walls. */
interface KeptChoices {
  readonly door: string | undefined;
  readonly signed: boolean;
  readonly holes: readonly WorldCell[];
}

/** A small home planned from one read: its plan, what it lacks and the choices it made. */
interface SmallHomeFill {
  readonly plan: HousePlan;
  readonly short: number;
  readonly usable: number;
  readonly bill: readonly MaterialCount[];
  readonly unread: boolean;
  readonly onlyOverDoor: boolean;
  readonly overDoorLeftOut: boolean;
  readonly snapshot: BotSnapshot;
  readonly choices: KeptChoices;
}

/** A small home on record as built; `claimed`: its claim sign is written, so it is checked against that sign, not a sign carried. */
export interface BuiltHome {
  readonly claimed: boolean;
}

/**
 * {@link smallHomePlan}, walking to the site first when its cells are not read from where the bot stands: a cell not read
 * is never taken for empty (no shortage told of it, no standing wall dug). A result ends the step.
 */
export async function smallHomePlanAt(context: SkillContext, template: Template, site: Site, snapshot: BotSnapshot, standing: boolean, again: FirstStepChoices, built?: BuiltHome): Promise<SmallHomePlan | SkillResult> {
  const home = await smallHomePlan(context, template, site, snapshot, standing, built);
  if (!home.unread || context.signal.aborted) return home;
  const where = siteWhere(template, site, again);
  const walked = await walkToSite(context, template, site, home, again);
  if (walked !== null) return walked;
  const near = await smallHomePlan(context, template, site, await context.runtime.status(), standing, built);
  return near.unread ? { status: "failed", detail: `the blocks of ${where} could not all be read: ${buildAgain(near.plan, again)} tries again` } : near;
}

/** The site named in a result: a small home's kind, and its door unless its coordinates are not to be named. */
function siteWhere(template: Template, site: Site, { unnamed }: FirstStepChoices): string {
  return `the site of a ${template.kind}${unnamed === true ? "" : ` at ${placeText(site.door)}`}`;
}

/**
 * Walks the bot to the builder's stand at `site`, the blocks of `home` carried for the walk: null once there, a failed
 * result when the walk fails (the step to repeat named), stopped when cancelled.
 */
export async function walkToSite(context: SkillContext, template: Template, site: Site, home: Pick<SmallHomePlan, "bill" | "plan">, again: FirstStepChoices): Promise<SkillResult | null> {
  const where = siteWhere(template, site, again);
  context.progress?.(`walking to ${where}`);
  const there = await walkKeeping(context, builderStand(site), `Walk to ${where}.`, { items: home.bill.map((entry) => entry.item), reserve: [], scaffold: [] }, home.bill);
  if (context.signal.aborted) return { status: "stopped" };
  return there.status === "succeeded" ? null : { status: "failed", detail: `could not reach ${where}: ${there.error ?? there.status}; ${buildAgain(home.plan, again)} tries again` };
}

/**
 * The plan of the small home of `template` at `site`, from one read. `standing`: parts of it stand (a resume), so its cells
 * are read and a standing block is kept; on a new site only the ground under the door is read, and it stays when a block
 * can stand there. The door is the standing one, else a carried one, else none; the sign only with a door and a sign to
 * hang or a claim already written ({@link BuiltHome}).
 * `built`: a home on record as built, whose cell over the door is filled only with a block left over (`fillStarter`).
 * `kept` (a later plan of the same home): its door, sign and ground are those the first plan chose, none added.
 */
async function fillSmallHome(context: SkillContext, template: Template, site: Site, snapshot: BotSnapshot, standing: boolean, built: BuiltHome | undefined, kept?: KeptChoices): Promise<SmallHomeFill> {
  const cells = planTemplate(template, site).cells;
  const unused = await unusedItems(context.runtime);
  const carried = spareCarried(snapshot.inventory, context.owed?.() ?? []);
  const world = await standingBlocks(context, cells, site.door, standing);
  const kinds: Readonly<Record<string, BlockKind>> = { ...(await context.runtime.blockKinds([...carried.keys()])), ...world?.kinds };
  const kindOf = (name: string) => kinds[name];
  const last = await bedIngredientNames(context.runtime, snapshot);
  // The ground under the walls of a standing home that has a hole there (spec 2026-12-25-vg1-homes T7): floor cells to fill first.
  const holes = kept?.holes ?? (standing && world !== null ? holeGroundCells(cells, world, kindOf, unused) : []);
  const fill = fillWithGround([...cells, ...holes], site.door, { world, carried, kindOf, unused, last, asBuilt: built !== undefined });
  const spare = snapshot.inventory.filter((stack) => (carried.get(stack.name) ?? 0) > 0);
  const door = kept !== undefined ? kept.door : (standingDoor(world, site.door) ?? carriedDoor(spare, kindOf));
  // A home is signed only with a sign in hand (none is crafted while it is built), or with the claim it has already written.
  const signed = kept?.signed ?? (door !== undefined && (built?.claimed === true || spare.some((stack) => stack.families?.includes("sign") === true)));
  const materials = { ...fill.summary, ...(door !== undefined && door !== template.palette.door && { door }) };
  const planned = fill.overDoorLeftOut ? withoutOverDoor(template) : template;
  const plan = planTemplate(planned, site, materials, {}, [], { blocks: fill.blocks, ground: holes, ...(door === undefined && { door: false }), ...(!signed && { sign: false }) });
  const toPlace = plan.cells.filter((cell) => world?.blocks.get(areaKey(cell.x, cell.y, cell.z)) !== cell.block);
  const solid = toPlace.filter((cell) => !isAir({ name: cell.block }));
  const onlyOverDoor = solid.length === 1 && isOverDoor(solid[0]!, site.door);
  const unread = world === null ? standing : [...world.blocks.values()].some((name) => world.kinds[name]?.known === false);
  return { plan, short: fill.short, usable: fill.usable, bill: billOfMaterials(toPlace), unread, onlyOverDoor, overDoorLeftOut: fill.overDoorLeftOut, snapshot, choices: { door, signed, holes } };
}

/**
 * The small home of `template` at `site` as its build plans it: the first plan ({@link fillSmallHome}), then each stage
 * plans it again from the bag then (`redoorFor`, the blocks only: a plan with a cell unread is not taken). Its shortage and
 * blocks are those of the plan in force.
 */
async function smallHomePlan(context: SkillContext, template: Template, site: Site, snapshot: BotSnapshot, standing: boolean, built: BuiltHome | undefined): Promise<SmallHomePlan> {
  const first = await fillSmallHome(context, template, site, snapshot, standing, built);
  let latest = first;
  return {
    get plan() { return latest.plan; },
    namedDoor: undefined,
    get short() { return latest.short; },
    get usable() { return latest.usable; },
    get bill() { return latest.bill; },
    get unread() { return latest.unread; },
    get onlyOverDoor() { return latest.onlyOverDoor; },
    get overDoorLeftOut() { return latest.overDoorLeftOut; },
    snapshot,
    shortNow: (again) => smallHomeShort(latest, again, placeText(site.door)),
    billNow: () => latest.bill,
    redoorFor: async () => {
      if (context.signal.aborted) return false;
      const now = await fillSmallHome(context, template, site, await context.runtime.status(), true, built, first.choices);
      if (!now.unread) latest = now;
      return !context.signal.aborted;
    },
  };
}

/** The refusal of a home the carried blocks do not cover, with the step to repeat once they are fetched; null when they do. */
export function smallHomeShort({ short, usable, plan }: Pick<SmallHomePlan, "short" | "usable" | "plan">, again: FirstStepChoices, site: string): SkillResult | null {
  if (short === 0) return null;
  const lacking = `missing ${short} full ${short === 1 ? "block" : "blocks"} of any kind for the small home (you carry ${usable})`;
  return { status: "failed", detail: `${lacking}: fetch ${short} more (soil or stone), then ${buildAgain(plan, again)} again`, site };
}

/**
 * The own small home that stands half built in `dimension`, else null: any other step would start a second home (the
 * hint and a refused house's offer both read it).
 */
export function halfBuiltStarter(house: UnfinishedHouse | null | undefined, self: string | undefined, dimension: string): UnfinishedHouse | null {
  if (!house || templateOfHouse(house)?.starter !== true) return null;
  if (house.owner !== undefined && (self === undefined || !sameOwner(house.owner, self))) return null;
  return house.dimension === undefined || sameDimension(house.dimension, dimension) ? house : null;
}

/**
 * The step a refused own house ends with when no own home stands (spec 2026-12-24-small-homes D6): the starter of the
 * persona's style family, as the hint and the `build` line name it, built from the blocks she carries. Empty when she has
 * a home or one half built (the refusal's note of it names its step), when no starter exists, when the carried blocks
 * leave the starter short (the ground under its door counted where the bot stands, `countStarter`), or when a read fails
 * (the refusal then stands as it is).
 */
export async function starterOffer(context: SkillContext, { position, inventory, dimension }: Pick<BotSnapshot, "position" | "inventory" | "dimension">): Promise<string> {
  if (context.home?.() != null || (context.ownHouses?.().length ?? 0) > 0) return "";
  if (halfBuiltStarter(context.building?.unfinished, context.self, dimension) !== null) return "";
  const template = starterFor(styleOrDefault(context.style).family);
  if (template === undefined) return "";
  try {
    const site = chooseSite(position, null);
    const unused = await unusedItems(context.runtime);
    const carried = spareCarried(inventory, context.owed?.() ?? []);
    const ground = await groundUnder(context.runtime, site.door);
    const kinds: Readonly<Record<string, BlockKind>> = await context.runtime.blockKinds([...carried.keys(), ...(ground === null ? [] : [ground])]);
    const { blocks, usable } = countStarter(planTemplate(template, site).cells, carried, ground, (name) => kinds[name], unused);
    if (blocks > usable) return "";
    return `; or now, a small home from the blocks you carry: ${JSON.stringify({ skill: "build", template: template.id, own: true })}`;
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return "";
  }
}

/** Whether a plan of a small home hangs a door (a plan without one digs the doorway instead). */
const hangsDoor = (plan: HousePlan) => plan.cells.some((cell) => cell.role === "door");

/** The marks a built house's record carries: that it is a small home, and that its door hangs. None for any other house. */
export function smallHomeMarks(plan: HousePlan): { readonly starter?: true; readonly hung?: true } {
  return plan.template.starter === true ? { starter: true, ...(hangsDoor(plan) && { hung: true }) } : {};
}

/**
 * How a built house's result ends: `complete` (the build-is-complete words), except for a small home whose door or sign is
 * still to come, which names the next step: the whole build step at its door (spec D2), `whose` saying own or for whom.
 */
export function builtHouseEnd(plan: HousePlan, complete: string, whose: FirstStepChoices): string {
  if (plan.template.starter !== true) return complete;
  const again = `then ${buildAgain(plan, whose)} again`;
  if (!hangsDoor(plan)) return `; it has no door yet: fetch a door, ${again}`;
  return plan.sign === null ? `; it has no sign yet: fetch a sign, ${again}` : complete;
}

/** A built small home's ending while its cell over the door is open (no carried block closed it): said in place of the build-is-complete words. The step is spelled out with its coordinates, as the door and sign endings spell it (a step without them finds its home only within reach). */
const overDoorOpen = (plan: HousePlan, whose: FirstStepChoices): string =>
  `; the cell over its door is open: carry one full block, then ${buildAgain(plan, whose)} again`;

/** The result's note that `end` ({@link builtHouseEnd}) asks for the small home's sign: a sign hung right after the step takes the words back, and `after` (the build-is-complete words, unless the cell over the door is open) ends the step then. */
export function askedForSign(plan: HousePlan, end: string, after: string = BUILD_COMPLETE): { readonly noSign?: { readonly door: Position; readonly words: string; readonly after: string } } {
  return plan.template.starter === true && hangsDoor(plan) && plan.sign === null ? { noSign: { door: plan.site.door, words: end, after } } : {};
}

/** What the bag may spend of each block it holds: what a trade owes or holds is left out. */
function spareCarried(inventory: BotSnapshot["inventory"], owed: readonly OwedItem[]): ReadonlyMap<string, number> {
  const spare = spareCounter([], heldCounts(owed, inventory))(inventory);
  return new Map([...new Set(inventory.map((stack) => stack.name))].map((name) => [name, Math.max(0, spare(name))]));
}

/** The blocks the fill may keep: the cells of a home with parts standing, the ground under the door on a new site. A failed read gives null. */
async function standingBlocks(context: SkillContext, cells: readonly WorldCell[], door: Position, standing: boolean): Promise<BlockArea | null> {
  const ground = { x: door.x, y: door.y - 1, z: door.z };
  const { min, max } = standing ? houseBox(cells) : { min: ground, max: ground };
  try {
    return await context.runtime.blocksIn(min, max);
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return null;
  }
}

/** What {@link fillStarter} fills a home's cells from, by its names there. */
interface FillFrom {
  readonly world: BlockArea | null;
  readonly carried: ReadonlyMap<string, number>;
  readonly kindOf: (name: string) => BlockKind | undefined;
  readonly unused: ReadonlySet<string>;
  readonly last: ReadonlySet<string>;
  readonly asBuilt: boolean;
}

/**
 * `fillStarter`, but a ground that cannot be kept (sand, a hole, a failed read) takes a carried block like any cell: the
 * floor cell under the door is filled as a cell at the door's level and moved back down. The floor is never a temporary
 * part; the floor cells under a wall (`holeGroundCells`) stay at their level.
 */
function fillWithGround(cells: readonly WorldCell[], door: Position, from: FillFrom): StarterFill {
  const ground = areaKey(door.x, door.y - 1, door.z);
  const filled = (planned: readonly WorldCell[]) => fillStarter(planned, from.world, from.carried, from.kindOf, from.unused, from.last, from.asBuilt);
  const fill = filled(cells);
  if (fill.blocks.has(ground)) return fill;
  const underDoor = (cell: WorldCell) => cell.role === "floor" && cell.x === door.x && cell.z === door.z;
  const lifted = filled(cells.map((cell) => (underDoor(cell) ? { ...cell, y: door.y } : cell)));
  const blocks = new Map(lifted.blocks);
  const taken = blocks.get(areaKey(door.x, door.y, door.z));
  blocks.delete(areaKey(door.x, door.y, door.z));
  if (taken !== undefined) blocks.set(ground, taken);
  return { ...lifted, blocks };
}

/** The door block standing at `at` among the read cells, undefined when none does (or nothing was read there). */
function standingDoor(world: BlockArea | null, at: Position): string | undefined {
  const name = world?.blocks.get(areaKey(at.x, at.y, at.z));
  return name !== undefined && (world?.kinds[name]?.tags ?? []).includes(DOORS_TAG) ? name : undefined;
}

/**
 * Whether a build step may be the one that goes on with a home of the bot's own that stands, finished or half built: not one
 * that places the house beside someone, not one "as" the warehouse or a free house, and, while a move is pending with its
 * partner online, a step of the bot's own goal only when it names x y z (else the move picks its site). A player's order
 * (`requester`, or `for` another than the bot) is not held to the move.
 */
export function mayFinishStandingHome(context: Pick<SkillContext, "villageMove" | "requester" | "self">, step: Extract<Step, { skill: "build" }>): boolean {
  if (step.beside !== undefined || step.side !== undefined || step.as !== undefined) return false;
  const forAnother = step.for !== undefined && !sameOwner(step.for, context.self ?? "");
  if (context.requester !== undefined || forAnother || step.x !== undefined) return true;
  return context.villageMove?.pendingMove()?.partnerOnline !== true;
}

/** A small home that stands and the template it was built from. */
interface StandingStarter {
  readonly place: HousePlace;
  readonly template: Template;
}

/**
 * The own starter house a build step of the starter `asked` is at, in the bot's dimension, with the template it was built
 * from: the one whose door is the step's cell, whichever starter the step names (another family's at that door means that
 * home, review 2026-12-24 s5 S4), or with no cell named the nearest one of `asked` within `RESUME_RANGE` of the bot.
 * Undefined when none is.
 */
function ownStandingStarter(context: SkillContext, asked: Template, at: Position | null, snapshot: BotSnapshot): StandingStarter | undefined {
  let best: StandingStarter | undefined;
  let bestDistance = Infinity;
  for (const place of context.ownHouses?.() ?? []) {
    const house = place.house;
    if (house?.starter !== true || house.dimension === undefined || !sameDimension(house.dimension, snapshot.dimension)) continue;
    const template = templateOfHouse(house, context.templates);
    if (template === undefined || (at === null && template.id !== asked.id)) continue;
    const cellAt = at !== null && house.door.x === at.x && house.door.y === at.y && house.door.z === at.z;
    const distance = at === null ? distanceBetween(house.door, snapshot.position) : cellAt ? 0 : Infinity;
    if (distance > (at === null ? RESUME_RANGE : 0) || distance >= bestDistance) continue;
    best = { place: { ...place, house }, template };
    bestDistance = distance;
  }
  return best;
}

/**
 * The small home of `asked` this bot built for another player whose door is `door`: none when the step's `for` (`named`)
 * is another player than the one its record names, whom it stays for whatever else the step says.
 */
function starterForAnother(context: SkillContext, asked: Template, door: Position, dimension: string, named: string | undefined): StandingStarter | undefined {
  const place = houseRecordAt(context, door, dimension);
  const house = place?.house;
  if (place === undefined || place.own === true || house?.starter !== true || house.as !== undefined || house.owner === undefined) return undefined;
  if (named !== undefined && !sameOwner(named, house.owner)) return undefined;
  const template = templateOfHouse(house, context.templates);
  return template?.id === asked.id ? { place: { ...place, house }, template } : undefined;
}

/** What the model is told a standing home got from this call. A door that hung before the call and still stands is not what it got: the blocks placed are. */
function gotByStandingHome(plan: HousePlan, hungBefore: boolean, { bill, onlyOverDoor }: Pick<SmallHomePlan, "bill" | "onlyOverDoor">): string {
  const door = plan.cells.find((cell) => cell.role === "door");
  if (door === undefined) return " now has no door";
  if (!hungBefore || bill.some(({ item }) => item === door.block)) return " now has its door";
  return onlyOverDoor ? ": the roof over its door is closed now" : `: ${describeMaterials(bill)} placed where it was open`;
}

/** The house's record as it stands now: the place it is kept under, the home when it is the home, and the claim it has. */
export function rememberStanding(context: SkillContext, place: HousePlace, plan: HousePlan, house: HousePlace["house"]): void {
  context.remember?.({ name: place.name, detail: houseDetail(plan), ...(place.own === true && { own: true }), house });
  const home = context.home?.() ?? null;
  if (home !== null && isHomeHouse(home, house.door, house.dimension)) context.setHome?.({ ...home, house });
}

/**
 * A build step at the door of its own starter house, or of one it built for another (`named`: the step's `for`), finishes
 * that house (spec 2026-12-24-small-homes D2): its door, its sign and its record, with no site check, no levelling and no
 * air cell sent. The house is never given up nor its plot released here: a stop or a refused cell leaves it as it stood.
 * A house for another never becomes the bot's own. Null when no such house is at the step.
 */
export async function standingSmallHome(context: SkillContext, asked: Template, at: Position | null, snapshot: BotSnapshot, named?: string): Promise<SkillResult | null> {
  const standing = ownStandingStarter(context, asked, at, snapshot) ?? (at === null ? undefined : starterForAnother(context, asked, at, snapshot.dimension, named));
  if (standing === undefined) return null;
  const { place, template } = standing;
  const { house } = place;
  const site = siteAt(house.door, null, house.facing);
  const another = place.own === true ? undefined : house.owner;
  const whose: FirstStepChoices = another === undefined ? { own: true } : { for: another };
  const again: FirstStepChoices = { ...whose, facing: house.facing };
  const called = another === undefined ? "your small home" : `the ${template.kind} for ${another}`;
  const home = await smallHomePlanAt(context, template, site, snapshot, true, again, { claimed: Boolean(house.claim) });
  if ("status" in home) return home;
  const short = smallHomeShort(home, again, placeText(site.door));
  if (short !== null) return short;
  // Beyond the bot's reach of the house, it walks back to the site first: the claim sign is written from there (as a build walks).
  const here = await context.runtime.status();
  if (distanceBetween(house.door, here.position) > RESUME_RANGE) {
    const walked = await walkToSite(context, template, site, home, again);
    if (walked !== null) return walked;
  }
  const { plan } = home;
  // Unchanged (spec 2026-12-25-vg1-homes T9): nothing left to place, the door hung before this call and still planned, so the repeat says so.
  const unchanged = home.bill.length === 0 && house.hung === true && hangsDoor(plan);
  // Read before the build, which places the bill.
  const got = gotByStandingHome(plan, house.hung === true, home);
  const what = `a ${template.kind}`;
  const spare = plan.cells.filter((cell) => isAir({ name: cell.block })).map(({ x, y, z }) => ({ x, y, z }));
  // The house was checked when it was first built: one pass sends each cell once (the block under a door with both of its calls), with no audit pass again.
  const parts = await buildParts(context, plan, what, { reserved: home.bill, leave: () => undefined, again: `; ${buildAgain(plan, again)} resumes it`, remadeNotes: [], spare, audit: false });
  if (parts !== null) return parts;
  if (context.signal.aborted) return { status: "stopped" };
  // The door hangs (or not) before the claim is asked for, so a stop in the claim keeps what was built.
  // A door that hangs is the one the plan names: the wood of a door taken down (a birch door's) is no longer the house's.
  const { door: _takenDown, ...standingMaterials } = house.materials;
  // The old `hung` mark goes first: a plan that hangs no door (none carried, the door gone) must not keep it.
  const { hung: _wasHung, ...kept } = house;
  const updated = { ...kept, ...smallHomeMarks(plan), materials: { ...(hangsDoor(plan) ? standingMaterials : house.materials), ...plan.materials } };
  rememberStanding(context, place, plan, updated);
  const claim = await claimHouse(context, { plan, identity: { owner: house.owner, dimension: house.dimension }, what }, house.claim);
  if (claim?.status === "stopped" || context.signal.aborted) return { status: "stopped" };
  if (claim?.claim && JSON.stringify(claim.claim) !== JSON.stringify(house.claim)) rememberStanding(context, place, plan, { ...updated, claim: claim.claim });
  const end = builtHouseEnd(plan, claim === null || claimWritten(claim) ? BUILD_COMPLETE : "", whose);
  // The cell over the door is still open: the ending says so where the build-is-complete words would be; `whole` is as before.
  const open = home.overDoorLeftOut && end === BUILD_COMPLETE;
  const afterSign = home.overDoorLeftOut ? overDoorOpen(plan, whose) : BUILD_COMPLETE;
  const complete = open ? afterSign : end;
  const said = `${called} at ${placeText(house.door)}`;
  if (unchanged && claim?.status === "standing") return { status: "done", whole: true, detail: open ? `${said}: nothing was built${complete}` : `${said} is already finished: nothing was built` };
  const marks = { ...askedForSign(plan, complete, afterSign), ...wholeIfComplete(end) };
  if (unchanged) return { status: "done", ...marks, detail: `${said}: nothing was built${claimClause(claim, house.owner)}${complete}` };
  return { status: "done", ...marks, detail: `${said}${got}${claimClause(claim, house.owner)}${complete}` };
}
