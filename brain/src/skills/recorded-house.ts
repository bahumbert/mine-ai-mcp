// A build at the door of a house this bot has on record there, its own or one it built for another: that house goes on, or is said to stand complete.
import { placeText } from "#src/world/place-text.js";
import { sameOwner } from "../../../src/world/plots.ts";
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { WorldCell } from "../building/blueprint.ts";
import { readHouse, type HouseRead } from "../building/house-read.ts";
import { planTemplate, type HousePlan } from "../building/plan.ts";
import { buildAgain, stageCells } from "../building/stage-progress.ts";
import { templateOfHouse, type FirstStepChoices, type Template } from "../building/templates.ts";
import { smallOf } from "../land/plots.ts";
import type { KnownPlace } from "../mind.ts";
import { areaKey, type BotSnapshot, type Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { BUILD_COMPLETE, RESUME_RANGE } from "./build-house.ts";
import { claimHouse } from "./claim-sign.ts";
import { claimClause, claimWritten, wholeIfComplete } from "./house-finished.ts";
import { distanceBetween } from "./positions.ts";
import { mayFinishStandingHome, rememberStanding, standingSmallHome, walkToSite } from "./small-home-build.ts";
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

/**
 * Whether the step is about the recorded house: its template, built as the step says (a step naming no `as` means a house
 * built "as" something too), for the player a `for` names.
 */
function asksFor(context: SkillContext, step: Extract<Step, { skill: "build" }>, template: Template, { house }: HousePlace): boolean {
  if (step.beside !== undefined || step.side !== undefined || (step.as !== undefined && step.as !== house.as)) return false;
  if (templateOfHouse(house, context.templates)?.id !== template.id) return false;
  const owner = house.owner ?? context.self;
  return step.for === undefined || (owner !== undefined && sameOwner(step.for, owner));
}

/**
 * The answer to a build at the door of a house larger than a small home whose cells all stand: done, nothing built, its
 * claim sign seen to (`claimStandingHouse`). A house with a cell not read from here is walked to first. Null when no such
 * house is at the door, or a cell of it is not as planned: the site checks then answer.
 */
async function finishedStagedHouse(context: SkillContext, step: Extract<Step, { skill: "build" }>, template: Template, door: Position, snapshot: BotSnapshot): Promise<SkillResult | null> {
  const place = houseRecordAt(context, door, snapshot.dimension);
  if (place === undefined || !asksFor(context, step, template, place)) return null;
  const { house } = place;
  const plan = planTemplate(template, { door: house.door, facing: house.facing }, house.materials, house.shapes, house.plainRoles);
  const cells = stageCells(plan, { first: 0, last: plan.batches.length - 1 });
  const whose: FirstStepChoices = house.as !== undefined ? { as: house.as } : place.own === true ? { own: true } : { ...(house.owner !== undefined && { for: house.owner }) };
  let world = await wholeRead(context, cells);
  if (world === null) {
    const walked = await walkToSite(context, template, plan.site, { plan, bill: [] }, whose);
    if (walked !== null) return walked;
    world = await wholeRead(context, cells);
  }
  if (context.signal.aborted) return { status: "stopped" };
  if (world === null) return { status: "failed", detail: `the blocks of the site of a ${template.kind} at ${placeText(house.door)} could not all be read: ${buildAgain(plan, whose)} tries again` };
  if (cells.some((cell) => world.get(areaKey(cell.x, cell.y, cell.z)) !== cell.block)) return null;
  const called = house.as !== undefined ? `the ${template.kind} you built` : place.own === true ? `your ${template.kind}` : `the ${template.kind} for ${house.owner}`;
  const said = `${called} at ${placeText(house.door)}`;
  // A house built "as" something keeps its own way with its sign (`free-house.ts`, the warehouse).
  const unsigned = house.as === undefined ? await claimStandingHouse(context, { place, template, plan, said, whose }) : null;
  return unsigned ?? { status: "done", whole: true, detail: `${said} is already finished: nothing was built` };
}

/** A house whose cells all stand, as its claim sign is seen to: how a result names it (`said`) and the step that means it. */
interface StandingHouse {
  readonly place: HousePlace;
  readonly template: Template;
  readonly plan: HousePlan;
  readonly said: string;
  readonly whose: FirstStepChoices;
}

/**
 * The claim sign of a house whose cells all stand: read, and written with a sign carried. Until it stands the house is not
 * finished (no newcomer can take it), so the result says why and names the step. Null when it stands, when another text
 * or block holds its spot (nothing to do there), or when the house takes none.
 */
async function claimStandingHouse(context: SkillContext, { place, template, plan, said, whose }: StandingHouse): Promise<SkillResult | null> {
  const { house } = place;
  if (plan.sign === null || house.owner === undefined) return null;
  // A sign is read and written from within reach of the house only (`ensureClaimSign`).
  if (distanceBetween(house.door, (await context.runtime.status()).position) > RESUME_RANGE) {
    const walked = await walkToSite(context, template, plan.site, { plan, bill: [] }, whose);
    if (walked !== null) return walked;
  }
  const claim = await claimHouse(context, { plan, identity: { owner: house.owner, dimension: house.dimension }, what: `a ${template.kind}` }, house.claim);
  if (claim?.status === "stopped" || context.signal.aborted) return { status: "stopped" };
  if (claim?.claim && JSON.stringify(claim.claim) !== JSON.stringify(house.claim)) rememberStanding(context, place, plan, { ...house, claim: claim.claim });
  if (claim === null || claim.status === "standing" || claim.status === "taken") return null;
  const end = claimWritten(claim) ? BUILD_COMPLETE : ` Then ${buildAgain(plan, whose)} again.`;
  return { status: "done", ...wholeIfComplete(end), detail: `${said}: nothing was built${claimClause(claim, house.owner)}${end}` };
}

/** What `cells` hold, null unless every one was read: a chunk not loaded leaves cells out, a failed read tells none. */
async function wholeRead(context: SkillContext, cells: readonly WorldCell[]): Promise<HouseRead["world"] | null> {
  const read = await readHouse(context.runtime, cells);
  return read === null || cells.some((cell) => !read.world.has(areaKey(cell.x, cell.y, cell.z))) ? null : read.world;
}
