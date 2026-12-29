// A build at the door of a house this bot has on record there, its own or one it built for another: that house goes on, or is said to stand complete.
import { placeText } from "#src/world/place-text.js";
import { sameOwner } from "../../../src/world/plots.ts";
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { WorldCell } from "../building/blueprint.ts";
import { readHouse, type HouseRead } from "../building/house-read.ts";
import { planTemplate } from "../building/plan.ts";
import { buildAgain, stageCells } from "../building/stage-progress.ts";
import { templateOfHouse, type Template } from "../building/templates.ts";
import { smallOf } from "../land/plots.ts";
import type { KnownPlace } from "../mind.ts";
import { areaKey, type BotSnapshot, type Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { mayFinishStandingHome, standingSmallHome, walkToSite } from "./small-home-build.ts";
import { sameCell } from "./structure-audit.ts";

/** A place with its house record. */
export type HousePlace = KnownPlace & { readonly house: NonNullable<KnownPlace["house"]> };

/**
 * The house on record whose door is `door` in `dimension`: the bot's own first (its home among them), else the newest
 * note of one it built for another or "as" something (such a house is no own house, so only the places list holds it).
 */
export function houseRecordAt(context: Pick<SkillContext, "ownHouses" | "places">, door: Position, dimension: string): HousePlace | undefined {
  const atDoor = (place: KnownPlace): place is HousePlace =>
    place.house?.dimension !== undefined && sameDimension(place.house.dimension, dimension) && sameCell(place.house.door, door);
  return (context.ownHouses?.() ?? []).find(atDoor) ?? (context.places?.() ?? []).filter((place) => place.own !== true).findLast(atDoor);
}

/**
 * How a `build` step ends when it is about a house on record: a small home finished at its door (`standingSmallHome`), a
 * larger house that stands complete said to be so. Null: the step builds as any other. `at`: the door the step names.
 */
export async function standingHouse(context: SkillContext, step: Extract<Step, { skill: "build" }>, { template, at, own }: { readonly template: Template; readonly at: Position | null; readonly own: boolean }, snapshot: BotSnapshot): Promise<SkillResult | null> {
  if (smallOf(template) === undefined) return at === null ? null : await finishedStagedHouse(context, step, template, at, snapshot);
  // One beside someone, or a move's, starts its own site (`mayFinishStandingHome`).
  return mayFinishStandingHome(context, step) && (own || at !== null) ? await standingSmallHome(context, template, at, snapshot, step.for) : null;
}

/** Whether the step is about the recorded house: its template, built as the step says, for the player a `for` names. */
function asksFor(context: SkillContext, step: Extract<Step, { skill: "build" }>, template: Template, { house }: HousePlace): boolean {
  if (step.beside !== undefined || step.side !== undefined || step.as !== house.as) return false;
  if (templateOfHouse(house, context.templates)?.id !== template.id) return false;
  const owner = house.owner ?? context.self;
  return step.for === undefined || (owner !== undefined && sameOwner(step.for, owner));
}

/**
 * The answer to a build at the door of a house larger than a small home that stands complete: done, nothing built. A
 * house with a cell not read from here is walked to first. Null when no such house is at the door, or a cell of it is not
 * as planned: the site checks then answer.
 */
async function finishedStagedHouse(context: SkillContext, step: Extract<Step, { skill: "build" }>, template: Template, door: Position, snapshot: BotSnapshot): Promise<SkillResult | null> {
  const place = houseRecordAt(context, door, snapshot.dimension);
  if (place === undefined || !asksFor(context, step, template, place)) return null;
  const { house } = place;
  const plan = planTemplate(template, { door: house.door, facing: house.facing }, house.materials, house.shapes, house.plainRoles);
  const cells = stageCells(plan, { first: 0, last: plan.batches.length - 1 });
  let world = await wholeRead(context, cells);
  if (world === null) {
    const walked = await walkToSite(context, template, plan.site, { plan, bill: [] }, { ...(house.as !== undefined && { as: house.as }) });
    if (walked !== null) return walked;
    world = await wholeRead(context, cells);
  }
  if (context.signal.aborted) return { status: "stopped" };
  if (world === null) return { status: "failed", detail: `the blocks of the site of a ${template.kind} at ${placeText(house.door)} could not all be read: ${buildAgain(plan, { ...(house.as !== undefined && { as: house.as }) })} tries again` };
  if (cells.some((cell) => world.get(areaKey(cell.x, cell.y, cell.z)) !== cell.block)) return null;
  const whose = house.as !== undefined ? `the ${template.kind} you built` : place.own === true ? `your ${template.kind}` : `the ${template.kind} for ${house.owner}`;
  return { status: "done", detail: `${whose} at ${placeText(house.door)} is already finished: nothing was built` };
}

/** What `cells` hold, null unless every one was read: a chunk not loaded leaves cells out, a failed read tells none. */
async function wholeRead(context: SkillContext, cells: readonly WorldCell[]): Promise<HouseRead["world"] | null> {
  const read = await readHouse(context.runtime, cells);
  return read === null || cells.some((cell) => !read.world.has(areaKey(cell.x, cell.y, cell.z))) ? null : read.world;
}
