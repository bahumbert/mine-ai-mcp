// The build of a small home (a starter template): its plan filled from the blocks carried (and, on a resume, those standing), with a door and sign only when they can be hung.
import { billOfMaterials, type MaterialCount, type WorldCell } from "../building/blueprint.ts";
import { houseBox } from "../building/house-site.ts";
import { carriedDoor } from "../building/materials.ts";
import { builderStand, planTemplate, type HousePlan, type Site } from "../building/plan.ts";
import { fillStarter, type StarterFill } from "../building/small-home.ts";
import { buildAgain } from "../building/stage-progress.ts";
import type { FirstStepChoices, Template } from "../building/templates.ts";
import { heldCounts, spareCounter, type OwedItem } from "../relations/items.ts";
import { areaKey, BodyDown, type BlockArea, type BlockKind, type BotSnapshot, type Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { walkKeeping } from "../walks.ts";
import { placeText } from "#src/world/place-text.js";
import type { DoorChoice } from "./house-materials.ts";
import { DOORS_TAG } from "./house-parts.ts";

/** The item families whose blocks a home never takes: a crafting table or a chest is for use, not for a wall. */
const UNUSED_FAMILIES: readonly string[] = ["station", "storage"];

/** A small home as this call builds it: its plan (the door and sign stay as chosen here), what it lacks, and the blocks still to place. */
export interface SmallHomePlan extends DoorChoice {
  /** The cells above the ground (and the ground, when it cannot be kept) that no carried block covers. */
  readonly short: number;
  /** The carried blocks the home may use, counted in all. */
  readonly usable: number;
  /** The blocks still to place: the plan's cells but those already standing as planned. */
  readonly bill: readonly MaterialCount[];
  /** Cells it rests on were not read (a chunk not loaded, a failed read of a home with parts standing): the plan is not to be built. */
  readonly unread: boolean;
  /** The status it was planned from. */
  readonly snapshot: BotSnapshot;
}

/**
 * {@link smallHomePlan}, walking to the site first when its cells are not read from where the bot stands: a cell not read
 * is never taken for empty (no shortage told of it, no standing wall dug). A result ends the step.
 */
export async function smallHomePlanAt(context: SkillContext, template: Template, site: Site, snapshot: BotSnapshot, standing: boolean, again: FirstStepChoices): Promise<SmallHomePlan | SkillResult> {
  const home = await smallHomePlan(context, template, site, snapshot, standing);
  if (!home.unread || context.signal.aborted) return home;
  const where = `the site of a ${template.kind} at ${placeText(site.door)}`;
  context.progress?.(`walking to ${where}`);
  const there = await walkKeeping(context, builderStand(site), `Walk to ${where}.`, { items: home.bill.map((entry) => entry.item), reserve: [], scaffold: [] }, home.bill);
  if (context.signal.aborted) return { status: "stopped" };
  if (there.status !== "succeeded") return { status: "failed", detail: `could not reach ${where}: ${there.error ?? there.status}; ${buildAgain(home.plan, again)} tries again` };
  const near = await smallHomePlan(context, template, site, await context.runtime.status(), standing);
  return near.unread ? { status: "failed", detail: `the blocks of ${where} could not all be read: ${buildAgain(near.plan, again)} tries again` } : near;
}

/**
 * The plan of the small home of `template` at `site`. `standing`: parts of it stand (a resume), so its cells are read and
 * a standing block is kept; on a new site only the ground under the door is read, and it stays when a block can stand
 * there. The door is the standing one, else a carried one, else none; the sign only with a door and a carried sign.
 */
async function smallHomePlan(context: SkillContext, template: Template, site: Site, snapshot: BotSnapshot, standing: boolean): Promise<SmallHomePlan> {
  const cells = planTemplate(template, site).cells;
  const unused = new Set((await Promise.all(UNUSED_FAMILIES.map((family) => context.runtime.itemFamily(family)))).flat());
  const carried = spareCarried(snapshot.inventory, context.owed?.() ?? []);
  const world = await standingBlocks(context, cells, site.door, standing);
  const kinds: Readonly<Record<string, BlockKind>> = { ...(await context.runtime.blockKinds([...carried.keys()])), ...world?.kinds };
  const kindOf = (name: string) => kinds[name];
  const fill = fillWithGround(cells, site.door, world, carried, kindOf, unused);
  const spare = snapshot.inventory.filter((stack) => (carried.get(stack.name) ?? 0) > 0);
  const door = standingDoor(world, site.door) ?? carriedDoor(spare, kindOf);
  // A home is signed only with a sign in hand: none is crafted while it is built.
  const signed = door !== undefined && spare.some((stack) => stack.families?.includes("sign") === true);
  const materials = { ...fill.summary, ...(door !== undefined && door !== template.palette.door && { door }) };
  const plan = planTemplate(template, site, materials, {}, [], { blocks: fill.blocks, ...(door === undefined && { door: false }), ...(!signed && { sign: false }) });
  const bill = billOfMaterials(plan.cells.filter((cell) => world?.blocks.get(areaKey(cell.x, cell.y, cell.z)) !== cell.block));
  const unread = world === null ? standing : [...world.blocks.values()].some((name) => world.kinds[name]?.known === false);
  return { plan, namedDoor: undefined, redoorFor: async () => !context.signal.aborted, short: fill.short, usable: fill.usable, bill, unread, snapshot };
}

/** The refusal of a home the carried blocks do not cover, null when they do. */
export function smallHomeShort({ short, usable }: Pick<SmallHomePlan, "short" | "usable">, site: string): SkillResult | null {
  return short === 0 ? null : { status: "failed", detail: `missing ${short} full blocks of any kind for the small home (you carry ${usable})`, site };
}

/** Whether a plan of a small home hangs a door (a plan without one digs the doorway instead). */
const hangsDoor = (plan: HousePlan) => plan.cells.some((cell) => cell.role === "door");

/** The marks a built house's record carries: that it is a small home, and that its door hangs. None for any other house. */
export function smallHomeMarks(plan: HousePlan): { readonly starter?: true; readonly hung?: true } {
  return plan.template.starter === true ? { starter: true, ...(hangsDoor(plan) && { hung: true }) } : {};
}

/** How a built house's result ends: `complete` (the build-is-complete words), except for a small home whose door or sign is still to come. */
export function builtHouseEnd(plan: HousePlan, complete: string): string {
  if (plan.template.starter !== true) return complete;
  if (!hangsDoor(plan)) return "; it has no door yet";
  return plan.sign === null ? "" : complete;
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

/**
 * `fillStarter`, but a ground that cannot be kept (sand, a hole, a failed read) takes a carried block like any cell: the
 * floor cell is filled as a cell at the door's level and moved back down. The floor is never a temporary part.
 */
function fillWithGround(cells: readonly WorldCell[], door: Position, world: BlockArea | null, carried: ReadonlyMap<string, number>, kindOf: (name: string) => BlockKind | undefined, unused: ReadonlySet<string>): StarterFill {
  const ground = areaKey(door.x, door.y - 1, door.z);
  const fill = fillStarter(cells, world, carried, kindOf, unused);
  if (fill.blocks.has(ground)) return fill;
  const lifted = fillStarter(cells.map((cell) => (cell.role === "floor" ? { ...cell, y: door.y } : cell)), world, carried, kindOf, unused);
  const blocks = new Map(lifted.blocks);
  const taken = blocks.get(areaKey(door.x, door.y, door.z));
  blocks.delete(areaKey(door.x, door.y, door.z));
  if (taken !== undefined) blocks.set(ground, taken);
  const { floor: _floor, ...summary } = lifted.summary;
  return { ...lifted, blocks, summary };
}

/** The door block standing at `at` among the read cells, undefined when none does (or nothing was read there). */
function standingDoor(world: BlockArea | null, at: Position): string | undefined {
  const name = world?.blocks.get(areaKey(at.x, at.y, at.z));
  return name !== undefined && (world?.kinds[name]?.tags ?? []).includes(DOORS_TAG) ? name : undefined;
}
