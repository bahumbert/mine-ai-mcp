// Building a house from a template (build): the site, its home plot, its protection and leveling, then the stages and the claim sign.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { placeText } from "#src/world/place-text.js";
import type { Step } from "../actions.ts";
import { billOfMaterials, STRUCTURAL_ROLES, type MaterialCount } from "../building/blueprint.ts";
import { builtWith, unfinishedHousePlan } from "../building/house-facts.ts";
import { houseBox, siteBox } from "../building/house-site.ts";
import { carriedDoor, checkMaterials, roleCells,rolesFromBlocks, shapesForMaterials } from "../building/materials.ts";
import { STRUCTURE_WORDS } from "../building/structures.ts";
import { builderStand, chooseSite, planTemplate, siteAt, wallRun, type HousePlan, type Site } from "../building/plan.ts";
import { billFrom, buildAgain, callWorks, missingForStage, scaffoldNeed, scaffoldReserve, stageAt, stageCellsNow, stagesBuilt } from "../building/stage-progress.ts";
import { classicTemplate, familiesOf, housesOf, templateFor, templateOfKind, TEMPLATES, type BuildAs, type FirstStepChoices, type Template } from "../building/templates.ts";
import { remadeClause } from "../building/tool-loss.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { FREE_PLOT_LABEL, type Plot } from "../land/plots.ts";
import { protectHouseBox, protectPlot, releasePlot } from "../land/reserve.ts";
import { withMaterialsKept, type Release } from "../gathering/gather-materials.ts";
import type { KnownPlace } from "../mind.ts";
import { earlierProtections } from "../protected-areas.ts";
import { billShortfall } from "../relations/items.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { scaffoldReserveBetween, walkKeeping } from "../walks.ts";
import { announceWarehouse, freeHouseSite, leftAs, settleBuildAs, startFree, startWarehouse, warehouseSite, warehouseWords, withWarehouseJob } from "../village/build-as.ts";
import { moveBuildSite, moveHouseLeft, moveOfHouse } from "../village/move.ts";
import { claimClause, claimHouse, claimWaitsForSupport, claimWritten, type ClaimResult } from "./claim-sign.ts";
import { buildParts, spareCells } from "./house-parts.ts";
import { checkNewHouseSite } from "./house-site-checks.ts";
import { distanceBetween, findPlayer } from "./positions.ts";
import { houseInPlot, releaseArea } from "./protect-area.ts";
import { levelZone } from "./level-zone.ts";
import type { Cell } from "./structure-audit.ts";
import { noteAfterFinish, previousOfReplaced, resumedClause, type PreviousNote } from "./unfinished-note.ts";

export { houseBox, siteBox };

/** An unfinished house is resumed only by a build step this close to its door; farther away a new one is started. */
export const RESUME_RANGE = 6;
/** The end of a finished build's result (a house or a wall): the model reads it as the build being over (plan 2026-11-29-build-engine-stages-order-registry-a3 T17). */
export const BUILD_COMPLETE = "; the build is complete: nothing of it is left to build";

/**
 * Builds a house from a template where the bot stands, facing the requester, with carried blocks only (the
 * model fetches them first with `get_items`); one `build_structure` call per batch. A house left unfinished (a cell
 * refused, the step set aside) is finished at the same site by the next build of the same kind.
 */
export async function build(context: SkillContext, step: Extract<Step, { skill: "build" }>): Promise<SkillResult> {
  return step.as === "warehouse" ? withWarehouseJob(context, () => buildFromStep(context, step)) : buildFromStep(context, step);
}

/** {@link build} of the house the step names. */
async function buildFromStep(context: SkillContext, step: Extract<Step, { skill: "build" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  const templates = context.templates ?? TEMPLATES;
  // No template and no size: the persona's small house of its own style.
  const template = step.template === undefined ? classicTemplate(context.style, step.size ?? "small", templates) : templateFor(step.template, templates);
  if (template === undefined) return { status: "failed", detail: noTemplate(step.template, templates) };
  const what = `a ${template.kind}`;
  // The unfinished house is resumed where it stands; asked to build somewhere else, she starts a new one (live
  // 2026-10-02: "change of plan, build it right here" resumed the old pond-side site).
  // At given coordinates (its door), wherever she happens to stand (live 2026-10-02: asked for a house at a place,
  // she walked to a crafting table for the materials and built where the table was).
  let at: Position | null = step.x !== undefined && step.y !== undefined && step.z !== undefined ? { x: step.x, y: step.y, z: step.z } : null;
  const unfinished = context.building?.unfinished;
  // The house of a pending village move, or one built "as", left unfinished is gone back to and finished, wherever she stands.
  const back = at === null ? leftAs(step, unfinished, snapshot.dimension) ?? await moveHouseLeft(context, step, unfinished, snapshot.dimension) : null;
  const resumed = resumable(unfinished, { template, as: step.as }, templates, back ?? at ?? snapshot.position);
  if (back !== null && resumed !== null) at = back;
  const unstarted = step.as === undefined ? null : (step.as === "warehouse" ? startWarehouse : startFree)(context, template, { unfinished, resumed });
  if (unstarted !== null) return unstarted;
  // The player the house is for: the step's `for` (the model named them, over a running order), else whoever asked.
  const asker = step.for ?? context.requester;
  // Her own house has no asker to face or to name (an ordered house is the asker's unless the step says `own`; a `for`
  // naming herself, in any letter case as Minecraft names go, is hers). A house built "as" is its builder's, whoever asked.
  const own = step.as !== undefined || (resumed?.owner === undefined ? step.own === true || asker === undefined || asker.toLowerCase() === context.self?.toLowerCase() : context.self !== undefined && sameOwner(resumed.owner, context.self));
  const toward = own || asker === undefined ? null : findPlayer(snapshot, asker)?.position ?? null;
  // A resumed house keeps the materials it was started with; the step's are ignored then.
  const chosen = resumed === null ? await newHouseMaterials(context, template, step, snapshot.inventory) : { materials: resumed.materials ?? {}, shapes: resumed.shapes ?? {}, plainRoles: resumed.plainRoles ?? [] };
  if (typeof chosen === "string") return { status: "failed", detail: `cannot build ${what} with those materials: ${chosen}` };
  const { materials } = chosen;
  // The step each refusal tells the model to repeat keeps this step's choices while the house has no record to keep
  // them (live 2026-11-27), its player too: repeated with no order running, it stays theirs (plan sign-claims-a5 T21).
  // (A house from a list of blocks repeats with the roles those blocks were filled into.) `as` is carried by a resumed
  // house's steps too: without it they would not resume it.
  const again: FirstStepChoices = { ...(resumed === null && { own, materials, ...(!own && asker !== undefined && { for: asker }), ...(step.facing !== undefined && { facing: step.facing }) }), ...(step.as !== undefined && { as: step.as }) };
  const planAt = (spot: Site) => planTemplate(template, spot, chosen.materials, chosen.shapes, chosen.plainRoles);
  let plan = planAt(resumed?.site ?? (at === null ? chooseSite(snapshot.position, toward, step.facing) : siteAt(at, toward, step.facing)));
  const beside = resumed === null ? await villageSite(context, step, { planAt, plan, own, at }) : null;
  if (beside !== null) {
    if ("status" in beside) return beside;
    at = beside.door;
    plan = planAt(siteAt(at, toward, step.facing));
  }
  const site = `${plan.site.door.x},${plan.site.door.y},${plan.site.door.z}`;
  // A resumed house's result says what it resumed (spec D5); a stopped result has no detail and stays as it is.
  const said = (result: SkillResult): SkillResult => {
    if (resumed === null || result.status === "stopped" || result.detail === undefined) return result;
    return { ...result, detail: `${result.detail}${resumedClause(resumed, template.kind, step)}` };
  };
  const notes = resumed !== null ? { replaced: "", replacedWhenBuilt: "" } : await checkNewHouseSite({ context, step, plan, what, snapshot, own, homed: homed(own, template, step.as), at, toward, unfinished, again, site });
  if ("status" in notes) return notes;
  // The bill is not scaffolding while the house is built: the walks of the site's leveling used the very blocks it needs
  // (live 2026-10-04: 16 of 36 cobblestone); nor is the scaffold its cells out of reach need, on the walk to the site (live 2026-11-11).
  const startStage = resumed === null ? 0 : stageAt(plan, resumed.part);
  const remaining = billFrom(plan, plan.stages[startStage]!.first);
  if (at !== null) {
    const failed = await walkToSite(context, { plan, what, at, from: startStage, remaining, resumed: resumed !== null, again });
    if (failed !== null) return said(failed);
  }
  const identity = resumed === null
    ? { ...(own ? context.self !== undefined && { owner: context.self } : { owner: asker }), dimension: snapshot.dimension }
    : { ...(resumed.owner !== undefined && { owner: resumed.owner }), ...(resumed.dimension !== undefined && { dimension: resumed.dimension }) };
  // The note this house keeps of the one it replaces (one level).
  const previous = resumed === null ? previousOfReplaced(context, plan, identity.dimension, unfinished) : resumed.previous ?? null;
  // Whether this is the house of the pending move: it is then marked, and its claim ends the move.
  const moving = step.as === undefined && homed(own, template, step.as) && (await moveOfHouse(context, { ...identity, door: plan.site.door })) !== null;
  const result = await withMaterialsKept(context.runtime, remaining.map((entry) => entry.item), (release) => buildOnSite(context, { own, moving, resumed, plan, remaining, ...notes, identity, again, previous, release })).then(said);
  return result.status === "stopped" ? result : { ...result, site };
}

/** Walks to the site of a house whose door is given, keeping what its stages still take; null once there, else how the step ends. */
async function walkToSite(context: SkillContext, site: { plan: HousePlan; what: string; at: Position; from: number; remaining: readonly MaterialCount[]; resumed: boolean; again: FirstStepChoices }): Promise<SkillResult | null> {
  const { plan, what, at, from, remaining, resumed, again } = site;
  context.progress?.(`walking to the site of ${what} at ${placeText(at)}`);
  const bill = remaining.map((entry) => entry.item);
  const scaffold = await scaffoldReserveBetween(context, plan, { first: plan.stages[from]!.first, last: plan.stages.at(-1)!.last }, bill, resumed);
  const there = await walkKeeping(context, builderStand(plan.site), `Walk to the site of ${what}.`, { items: bill, reserve: [], scaffold }, remaining);
  if (context.signal.aborted) return { status: "stopped" };
  return there.status === "succeeded" ? null : { status: "failed", detail: `could not reach the site of ${what} at ${placeText(at)}: ${there.error ?? there.status}; ${buildAgain(plan, again)} tries again` };
}

/** Whether a build makes a home plot: a house of the bot's own or a free house, the warehouse not (a house for another player and a wall reserve none). */
function homed(own: boolean, template: Template, as: BuildAs | undefined): boolean {
  return own && as !== "warehouse" && template.structure === "house";
}

/**
 * The site the village gives a new house: a warehouse's or a free house's beside the village land, else the pending move's
 * beside the partner's; null to build where the step or the bot says. A house built "as" is never the move's: the move
 * neither places it nor refuses its `beside` and `side`.
 */
async function villageSite(context: SkillContext, step: Extract<Step, { skill: "build" }>, house: { readonly planAt: (site: Site) => HousePlan; readonly plan: HousePlan; readonly own: boolean; readonly at: Position | null }): Promise<{ readonly door: Position } | SkillResult | null> {
  const { planAt, plan, own, at } = house;
  if (step.as !== undefined) return (step.as === "warehouse" ? warehouseSite : freeHouseSite)(context, step, planAt, at);
  return moveBuildSite(context, step, { plan, homed: homed(own, plan.template, step.as), at });
}

/** The unfinished house a `build` goes on with: its own template and `as`, with the bot (or the step's place) near its door or inside its house box. */
function resumable(unfinished: UnfinishedHouse | null | undefined, { template, as }: { readonly template: Template; readonly as: BuildAs | undefined }, templates: ReadonlyMap<string, Template>, from: Position): UnfinishedHouse | null {
  if (unfinished === null || unfinished === undefined) return null;
  if (unfinished.as !== as) return null;
  if ((unfinished.template ?? templateOfKind(unfinished.kind, templates)?.id) !== template.id) return null;
  if (distanceBetween(from, unfinished.site.door) <= RESUME_RANGE) return unfinished;
  // A 30-wide house puts a bot standing in it far from its door.
  const plan = unfinishedHousePlan(unfinished, templates);
  if (plan === null) return null;
  const { min, max } = houseBox(plan.batches.flat());
  const inside = from.x >= min.x && from.x < max.x + 1 && from.z >= min.z && from.z < max.z + 1 && from.y >= min.y && from.y < max.y + 2;
  return inside ? unfinished : null;
}

/** Why `build` has no template to build: the id the step gave is unknown, or no classic file of her style and size exists. */
function noTemplate(id: string | undefined, templates: ReadonlyMap<string, Template>): string {
  const known = housesOf(templates).map((template) => template.id).sort().join(", ");
  return id === undefined
    ? `no small or medium house of your own style is known: build one of these with "template": ${known}`
    : `no house template "${id}": the ones you know are ${known} (families: ${familiesOf(templates).join(", ")})`;
}

/** `result` with `note` at the end of its detail, whichever way the step ends (the old record is replaced as soon as the new house starts). */
export function noted(result: SkillResult, note: string): SkillResult {
  return result.status === "stopped" ? result : { ...result, detail: `${result.detail}${note}` };
}

/** What a new house is made of: the step's role map or its list of full blocks filled into the structural roles; else the sentence that refuses them. */
async function newHouseMaterials(context: SkillContext, template: Template, step: Extract<Step, { skill: "build" }>, inventory: BotSnapshot["inventory"]): Promise<Pick<HousePlan, "materials" | "shapes" | "plainRoles"> | string> {
  const listed = step.materials;
  if (!Array.isArray(listed)) {
    const materials = listed ?? {};
    const refusal = Object.keys(materials).length === 0 ? null : checkMaterials(materials, template, await context.runtime.blockKinds(Object.values(materials).filter((block) => block !== DIG_CLEAR_BLOCK)));
    return refusal ?? { materials, shapes: shapesForMaterials(template, materials), plainRoles: [] };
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
  const { materials } = rolesFromBlocks(listed, roleCells(template), carried, carriedDoor(inventory, (name) => kinds[name]));
  return checkMaterials(materials, template, kinds) ?? { materials, shapes: {}, plainRoles: STRUCTURAL_ROLES };
}

/** What {@link build} worked out before the house is protected and built. */
interface SitePlan {
  readonly own: boolean;
  /** The house of a pending village move: it becomes the home, marked `moved`. */
  readonly moving: boolean;
  readonly resumed: UnfinishedHouse | null;
  readonly plan: HousePlan;
  /** What the stages from the current one on still take: not scaffolding while the house is built. */
  readonly remaining: readonly MaterialCount[];
  /** Ends the result of a new house for the note that left the record for it ("; your unfinished … is no longer tracked …"); "" when none did. */
  readonly replaced: string;
  /** The same for a house built to its end in the step that started it: the note that stood comes back whole then, unless this house takes its place. */
  readonly replacedWhenBuilt: string;
  readonly identity: Pick<UnfinishedHouse, "owner" | "dimension">;
  /** A new house's own and materials, carried by every step a refusal of this step tells the model to repeat; a resumed house's carry only its `as`. */
  readonly again: FirstStepChoices;
  /** The note this house keeps of the one it replaced (`previousOfReplaced`), or of the resumed note's `previous`. */
  readonly previous: PreviousNote | null;
  /** Gives the bill's blocks back to the scaffold list once no part still places them (`withMaterialsKept`). */
  readonly release: Release;
}

/** What a build holds on its site: the home plot it reserved, the house box it protected, and the parts standing (`standing`). */
interface Held {
  /** The home plot reserved for this build, with whether this call made it (null: none reserved, or the store refused). */
  plot: { readonly plot: Plot; readonly created: boolean } | undefined;
  readonly as: BuildAs | undefined; // none: an ordinary house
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
  /** The note this house keeps of the one it replaced (one level, `previousOfReplaced`): what a give-up leaves when `before` is null. */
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
 * a failure after a part stands keeps both, and so does a resume with a part standing. The plot of a house built "as" goes
 * with its note only (`settleBuildAs`).
 */
async function giveBack(context: SkillContext, held: Held): Promise<void> {
  if (held.standing !== 0) return;
  if (held.box !== undefined) await releaseArea(context, held.box);
  if (held.plot === undefined || held.as !== undefined) return;
  const goes = held.givenUp ? houseInPlot(context, held.plot.plot, held.dimension) === null : held.plot.created;
  if (goes) await releasePlot(context, held.plot.plot);
}

/**
 * Writes the note of the unfinished house (null: none) and saves it at once: a call that throws skips the save after the
 * step (run 17b), and a brain killed mid-build must find it. Both save hooks are told (each is absent in a context that
 * has the other).
 */
export function noteUnfinished(context: SkillContext, note: UnfinishedHouse | null): void {
  if (context.building === undefined) return;
  context.building.unfinished = note;
  context.saveUnfinished?.();
  context.saveBuilding?.();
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

/**
 * The one record of the house a build works on: `part` parts stand, its site `prepared` or still to level. It holds the
 * template's fields (its id and family, the structure when it is no house, the stage reached with its name and count, the
 * materials, shapes and plain roles) and the home's (the claim, the cells refused, the note it keeps of the one it replaced).
 */
function unfinishedNote({ plan, identity, previous, again: { as } }: Pick<SitePlan, "plan" | "identity" | "previous" | "again">, { part, prepared, claim, refused }: Pick<UnfinishedHouse, "part" | "prepared" | "claim" | "refused">): UnfinishedHouse {
  const { template } = plan;
  const stage = stageAt(plan, part);
  return {
    kind: template.kind, template: template.id, family: template.family, ...(template.structure !== "house" && { structure: template.structure }), ...(as !== undefined && { as }), site: plan.site, part, prepared, materials: plan.materials,
    ...(Object.keys(plan.shapes).length > 0 && { shapes: plan.shapes }), ...(plan.plainRoles.length > 0 && { plainRoles: plan.plainRoles }), ...identity, ...(claim !== undefined && { claim }),
    stage, stages: plan.stages.length, stageName: plan.stages[stage]!.name,
    ...(refused !== undefined && refused.length > 0 && { refused }), ...(previous !== null && { previous }),
  };
}

/**
 * {@link build} from the protection of the site to the end. The home plot (21 x 21 around the door, ADR-035) is the bot's
 * own house's only, and the warehouse plot the warehouse's: a house built for another player and a wall reserve none, and
 * their box is protected alone. A plot another home of hers overlaps is refused for a new house (before gathering); an
 * unfinished house that is resumed is still finished, with its box alone and the answer saying it has no plot (live
 * 2026-12-21). A house built "as" needs its plot, resumed or not: without one the warehouse's sign would make it a member's
 * house, and a free house would stand on no land of its own.
 */
async function buildOnSite(context: SkillContext, sitePlan: SitePlan): Promise<SkillResult> {
  const { resumed, plan, own, again: { as } } = sitePlan;
  const { kind } = plan.template;
  const what = `a ${kind}`;
  const plotKind = as === "warehouse" ? "warehouse" : homed(own, plan.template, as) ? "home" : null;
  const reserved = plotKind === null ? undefined : await protectPlot(context, plotKind, plan.site.door, as === "free" ? FREE_PLOT_LABEL : kind, `Keep my ${plotKind} plot of the ${kind} I am building.`, context.self);
  if (reserved !== undefined && "refused" in reserved && (resumed === null || as !== undefined)) return { status: "failed", detail: `could not reserve the ${plotKind} plot of ${what}: ${reserved.refused}` };
  const before = resumed === null ? context.building?.unfinished ?? null : null;
  const held: Held = { plot: reserved !== undefined && !("refused" in reserved) ? reserved : undefined, as, standing: resumed?.part ?? 0, before, previous: sitePlan.previous, dimension: sitePlan.identity.dimension, givenUp: false };
  // Noted and saved before the site is touched: a brain killed from here on leaves a house the next build finishes.
  if (resumed === null) noteUnfinished(context, unfinishedNote(sitePlan, { part: 0, prepared: false }));
  // The members learn the warehouse before its sign: they keep its plot as a warehouse, never a house.
  const warehousePlot = held.plot?.plot.kind === "warehouse" ? held.plot.plot : null;
  if (warehousePlot !== null) announceWarehouse(context, plan, warehousePlot, held.dimension);
  const settled = async () => (as === undefined || held.plot === undefined ? undefined : settleBuildAs(context, as, plan, held.plot.plot, { built: held.standing === plan.batches.length, dimension: held.dimension }));
  let result: SkillResult;
  try {
    result = await buildInHome(context, sitePlan, reserved, held);
  } catch (error) {
    // A throw after the reservation gives back what nothing stands on, as a failed or stopped build does, then goes on.
    // A give-back that throws too leaves the note as it is (naming what is still held, unless the house was already
    // given up), and the first error goes on.
    const givenBack = await giveBack(context, held).then(() => true, () => false);
    if (givenBack && resumed === null && held.standing === 0) noteUnfinished(context, before);
    await settled().catch((dropped: unknown) => context.villageMove?.warehouse?.dropped(dropped));
    throw error;
  }
  await settled();
  return result;
}

/** {@link buildOnSite} from the house box to the end, with what it holds in `held`: the template's stages run inside the home's plot and box. */
async function buildInHome(context: SkillContext, sitePlan: SitePlan, reserved: Awaited<ReturnType<typeof protectPlot>> | undefined, held: Held): Promise<SkillResult> {
  const { resumed, plan, remaining, replaced, identity, again } = sitePlan;
  const { template } = plan;
  const { kind } = template;
  const what = `a ${kind}`;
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
  // Every change of the record is saved at once: a call that throws skips the save after the step (run 17b).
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
    const unprepared = await prepareSite(context, { plan, what, remaining, regionId: protection.area.regionId, plotId: held.plot?.plot.regionId, again }, { giveBack: () => giveBack(context, held), giveUp: () => giveUp(context, held), leaveUnfinished });
    if (unprepared !== null) {
      // The note that stood before is back in the slot when nothing of this house is kept: nothing left the record then.
      const restored = held.standing === 0 && held.before !== null;
      restoreNoteBefore(context, held);
      return restored ? unprepared : noted(unprepared, replaced);
    }
    // The site is ready: noted at once, so a brain killed from here on does not level the standing parts away (a restart
    // after this must never level again: it digs the house's walls too).
    leaveUnfinished(held.standing);
  }
  // A sign that stands on a cell of the house waits for that cell: no claim yet, and no claim cell to keep from the parts.
  const claimWaits = await claimWaitsForSupport(context, plan, claimRecord);
  let claim = claimWaits ? null : await claimHouse(context, { plan, identity, what, as: again.as }, claimRecord);
  claimRecord = claim?.claim ?? claimRecord;
  if (claim?.status === "stopped" || context.signal.aborted) {
    await giveBack(context, held);
    leaveUnfinished(held.standing);
    restoreNoteBefore(context, held);
    return { status: "stopped" };
  }
  const remadeNotes: { readonly item: string; readonly note: string }[] = [];
  const keepAlways = plan.sign === null || claimWaits ? [] : [plan.sign.position, plan.sign.support, ...(claimRecord?.attach === "wall" || claim?.status === "unknown" || claim?.status === "taken" ? [plan.sign.wall] : [])];
  // The light a house of hers already shows (the cells a torch or a lantern stands in) is spared by the build, not dug as a wrong block.
  const spare = await spareCells(context, houseBox(plan.batches.flat()), plan.site.door, identity.dimension);
  const stopped = await buildStages(context, {
    plan, what, resumed, remaining, remadeNotes, keepAlways, spare, region: protection.area.regionId, again, release: sitePlan.release,
    leave: (part, refused) => leaveUnfinished(part, true, refused),
    // Each part that settled as built stands in the record at once, so a throw after it keeps the house's place.
    settled: (parts) => leaveUnfinished(parts),
    // A house given up is no house any more: the give back releases its box, and its plot unless another house is in it.
    abandon: () => giveUp(context, held),
  });
  if (stopped !== null) {
    await giveBack(context, held);
    // Only a warehouse built to its end is told its chests wait for the sign.
    return noted(stopped, `${stopped.status === "failed" ? claimClause(claim, identity.owner, again.as === "free" ? "free" : undefined) : ""}${replaced}${remadeClause(remadeNotes)}`);
  }
  // Every part is built and checked: the house stands whole, so a throw from here on keeps its plot and box.
  held.standing = plan.batches.length;
  return finishBuild(context, sitePlan, held, { claim, claimRecord, noPlot, remadeNotes, leaveUnfinished });
}

/** What {@link buildInHome} leaves for the end of a house whose every part stands. */
interface Standing {
  readonly claim: ClaimResult | null;
  readonly claimRecord: NonNullable<ClaimResult["claim"]> | undefined;
  readonly noPlot: string | undefined;
  readonly remadeNotes: readonly { readonly item: string; readonly note: string }[];
  readonly leaveUnfinished: (part: number) => void;
}

/** The claim sign still to write, then the finished build remembered and said (a wall or a house). */
async function finishBuild(context: SkillContext, sitePlan: SitePlan, held: Held, standing: Standing): Promise<SkillResult> {
  const { own, plan, replacedWhenBuilt, identity, again } = sitePlan;
  const { template } = plan;
  const { kind } = template;
  const what = `a ${kind}`;
  const { noPlot, remadeNotes, leaveUnfinished } = standing;
  let { claim, claimRecord } = standing;
  if (!claimWritten(claim)) {
    claim = await claimHouse(context, { plan, identity, what, as: again.as }, claimRecord);
    claimRecord = claim?.claim ?? claimRecord;
    if (claim?.status === "stopped" || context.signal.aborted) {
      leaveUnfinished(plan.batches.length - 1);
      return { status: "stopped" };
    }
  }
  const name = again.as === "warehouse" ? warehouseWords(context.areas ?? [], context.self ?? "") : again.as === "free" ? `the ${kind} you built, free for a newcomer` : `the ${kind} you built${own ? "" : ` for ${identity.owner ?? context.requester}`}`;
  const clauses = `${claimClause(claim, identity.owner, again.as)}${replacedWhenBuilt}${remadeClause(remadeNotes)}`;
  // The claim sign is no part of the bill: with it still to write, the build is not over, so the words wait for it.
  const complete = claim === null || claimWritten(claim) ? BUILD_COMPLETE : "";
  // The slot changes only once the build is remembered: a brain killed in between still has its note. It then holds the
  // note this house replaced, or the one it kept of that note, unless a note's house is this one (`noteAfterFinish`).
  const after = () => noteUnfinished(context, noteAfterFinish(context, plan, identity.dimension, held.before ?? held.previous));
  if (template.structure !== "house") {
    const finished = rememberFinishedWall(context, plan, name, clauses, complete);
    after();
    return finished;
  }
  const { door, facing } = plan.site;
  await rememberHouse(context, sitePlan, name, { record: claimRecord, written: claimWritten(claim) });
  after();
  return { status: "done", built: true, detail: `built ${what}, door at ${placeText(door)} facing ${facing}${clauses}${noPlot === undefined ? "" : `; no home plot yet: ${noPlot}`}${complete}` };
}

/**
 * Remembers a finished house as a place; the first own house it knows (no home record, no own house learned before:
 * an older memory's nearest own house is already its home) is also its home, the choice of `set_home` coming later. The
 * house of a village move is the home whatever stood, marked `moved` and `forMove`, and its written claim ends the move.
 * A house built "as" (the warehouse, a free house) is no home and no own house: the place only keeps its claim.
 */
async function rememberHouse(context: SkillContext, { own: built, moving, plan, identity, again }: Pick<SitePlan, "own" | "moving" | "plan" | "identity" | "again">, name: string, { record: claim, written }: { readonly record: NonNullable<ClaimResult["claim"]> | undefined; readonly written: boolean }): Promise<void> {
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
  if (firstOwn || moving) context.setHome?.({ name, door, facing, dimension: identity.dimension ?? (await context.runtime.status()).dimension, ...houseBox(plan.batches.flat()), house, ...(moving && { moved: true }) });
  if (moving && written) context.villageMove?.moveDone(door);
}

/**
 * Remembers a finished wall as a place to go back to, never a house or a home (spec build-engine-stages-order-registry-a1
 * Q-W5): no `house`, and no `own` either, which alone counts as having a home (`homeOf`, the no-home opportunity). The
 * result it gives never starts with "built": the run analysis counts those as houses.
 */
function rememberFinishedWall(context: SkillContext, plan: HousePlan, name: string, clauses: string, complete: string): SkillResult {
  const { door: start, facing } = plan.site;
  const { toward, length } = wallRun(plan);
  const where = `${start.x} ${start.y} ${start.z} facing ${facing}, running ${toward} for ${length} blocks`;
  context.remember?.({ name, detail: `start ${where}` });
  return { status: "done", detail: `finished a ${plan.template.kind}, start at ${where}${clauses}${complete}` };
}

/** How a build whose site cannot be made ready ends: what it holds given back, the house left for later or given up. */
interface SiteEnds {
  readonly giveBack: () => Promise<void>;
  readonly giveUp: () => void;
  readonly leaveUnfinished: (part: number, prepared: boolean) => void;
}

/**
 * The site first, the first time only: everything above the floor in the house's box dug, holes under it filled, so
 * no part meets terrain, water or loose stone (live 2026-10-01/02). Null when it is ready (the caller records it as
 * prepared), else the result that ends the step. `plotId`: the home plot the site lies in, the house's own land.
 */
async function prepareSite(context: SkillContext, site: { plan: HousePlan; what: string; remaining: readonly MaterialCount[]; regionId: number; plotId: number | undefined; again: FirstStepChoices }, { giveBack, giveUp, leaveUnfinished }: SiteEnds): Promise<SkillResult | null> {
  const { plan, what, remaining, regionId, plotId, again } = site;
  const box = houseBox(plan.batches.flat());
  // Clearing and levelling the site is reshaping ground, not building (spec 2026-10-04-activity-time-travel-terraforming).
  context.phase?.("terraforming");
  const prepared = await levelZone(context, { minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z }, plan.site.door.y, `the site of ${what}`, {
    // Blocks do not fall: a house needs its ring level and the water above its floor gone, not a pond filled under
    // it (live 2026-10-02: 258 cobblestone mined for a site over a pond). Its own floor goes in even over water.
    below: 1,
    placedLater: new Set(plan.batches.flat().filter((cell) => cell.block !== DIG_CLEAR_BLOCK).map((cell) => `${cell.x},${cell.y},${cell.z}`)),
  }, remaining, [regionId, ...(plotId === undefined ? [] : [plotId]), ...earlierProtections(context, plan.template.kind, plan.site.door, regionId, await context.runtime.protectedRegions())]);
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
      return { status: "failed", detail: `could not prepare the site of ${what}: ${prepared.detail}; that unfinished ${STRUCTURE_WORDS[plan.template.structure].noun} is given up: build a new one somewhere clear` };
    }
    await giveBack();
    leaveUnfinished(0, false);
    return { status: "failed", detail: `could not prepare the site of ${what}: ${prepared.detail}; ${buildAgain(plan, again)} tries again` };
  }
  context.phase?.("building");
  return null;
}

/** What {@link buildStages} runs with: the plan and its record's hooks (`leave`, `settled`, `abandon`), as `buildParts` takes them. */
interface StagesRun {
  readonly plan: HousePlan;
  readonly what: string;
  readonly resumed: UnfinishedHouse | null;
  readonly remaining: readonly MaterialCount[];
  readonly remadeNotes: { readonly item: string; readonly note: string }[];
  readonly keepAlways: readonly Position[];
  readonly spare: readonly Position[];
  readonly region: number;
  readonly again: FirstStepChoices;
  readonly release: Release;
  readonly leave: (part: number, refused?: readonly Cell[]) => void;
  readonly settled: (parts: number) => void;
  readonly abandon: () => void;
}

/**
 * The stages of the house, one after the other, each only when its blocks are carried: a stage whose blocks are not ends
 * the step (`done` when this step built a stage before it, `failed` when it built none), the record saying which stage is
 * next. A resumed house bills its current stage by the cells not yet right. Null once every stage is built and the
 * final check of all parts has passed. `keepAlways`: the claim cells, kept during every stage and the final check.
 */
async function buildStages(context: SkillContext, run: StagesRun): Promise<SkillResult | null> {
  const { plan, what, resumed, remaining, remadeNotes, keepAlways, spare, region, again } = run;
  const start = resumed === null ? 0 : stageAt(plan, resumed.part);
  const options = {
    reserved: remaining,
    remadeNotes,
    keepAlways,
    spare,
    region,
    release: run.release,
    leave: run.leave,
    settled: run.settled,
    refusedBefore: resumed?.refused,
    again: context.building === undefined ? "" : `; ${buildAgain(plan, again)} resumes it`,
    abandon: run.abandon,
  };
  for (let index = start; index < plan.stages.length; index += 1) {
    const stage = plan.stages[index]!;
    if (index > start) run.leave(stage.first);
    // The cells still to place are read once: the bill and the blocks to stand on both come from them, on a fresh status (the routes may have spent scaffold since the last stage).
    const cells = await stageCellsNow(plan, stage, index === start && resumed !== null ? context.runtime : null);
    const status = await context.runtime.status();
    const { missing, owedNote } = billShortfall(billOfMaterials(cells), status.inventory, context.owed?.() ?? []);
    const kept = remaining.map((entry) => entry.item), works = callWorks(plan, stage, cells);
    const scaffold = scaffoldNeed(works, plan.site.door.y, status.inventory, status.policy?.scaffoldBlocks, kept);
    if (missing.length > 0 || scaffold !== null) {
      const shortfall = { missing, owedNote, scaffold };
      return index === start
        ? { status: "failed", detail: missingForStage(plan, index, what, shortfall, { fresh: false, again }) }
        : { status: "done", goesOn: `stage ${index}`, detail: stagesBuilt(plan, start, index, shortfall, again) };
    }
    // A stage that stands on no scaffold of its own keeps the later stages' scaffold; one that needs its own uses what it has (its check was made alone).
    const reserve = scaffoldReserve(works, plan.site.door.y, status.policy?.scaffoldBlocks, kept).length > 0 || index === plan.stages.length - 1
      ? []
      : await scaffoldReserveBetween(context, plan, { first: plan.stages[index + 1]!.first, last: plan.stages.at(-1)!.last }, kept, false);
    const stopped = await buildParts(context, plan, what, { ...options, from: stage.first, to: stage.last, audit: false, reserve });
    if (stopped !== null) return stopped;
  }
  // The final check of every part: anything a later stage disturbed, or dug out since, is put back before the house counts as built.
  return buildParts(context, plan, what, { ...options, from: 0, to: -1 });
}

