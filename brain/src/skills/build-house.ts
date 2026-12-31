// Building a house from a template (build): the site, its home plot, its protection and leveling, then the stages and the claim sign; its end is `house-finished.ts`.
import { placeText } from "#src/world/place-text.js";
import type { Step } from "../actions.ts";
import { billOfMaterials, type MaterialCount } from "../building/blueprint.ts";
import { unfinishedHousePlan } from "../building/house-facts.ts";
import { houseBox, siteBox } from "../building/house-site.ts";
import { builderStand, chooseSite, planTemplate, siteAt, type HousePlan, type Site } from "../building/plan.ts";
import { billFrom, buildAgain, callWorks, resumeStage, scaffoldNeed, scaffoldReserve, stageAt, stageCellsNow } from "../building/stage-progress.ts";
import { classicTemplate, familiesOf, housesOf, templateFor, templateOfKind, TEMPLATES, type BuildAs, type FirstStepChoices, type Template } from "../building/templates.ts";
import { remadeClause } from "../building/tool-loss.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { FREE_PLOT_LABEL, smallOf, type Plot } from "../land/plots.ts";
import { protectHouseBox, protectPlot, releasePlot } from "../land/reserve.ts";
import { withMaterialsKept, type Release } from "../gathering/materials-kept.ts";
import { claimClause, finishHouse } from "./house-finished.ts";
import { billShortfall } from "../relations/items.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { scaffoldReserveBetween, walkKeeping } from "../walks.ts";
import { leftAs, settleBuildAs } from "../village/build-as.ts";
import { startFree } from "../village/free-house.ts";
import { moveBuildSite } from "../village/move-build.ts";
import { moveHouseLeft, moveOfHouse } from "../village/move-house.ts";
import { freeHouseSite, warehouseSite } from "../village/village-site.ts";
import { announceWarehouse, startWarehouse, turnedUpWarehouseRefusal, withWarehouseJob } from "../village/warehouse-build.ts";
import { claimAsBuilt } from "./claim-sign.ts";
import { houseDoorChoice, newHouseMaterials, repeatedMaterials, type DoorChoice, withDoorWords } from "./house-materials.ts";
import { buildParts, spareCells } from "./house-parts.ts";
import { billFinalCheck, stageRefusal } from "./house-shortfall.ts";
import { checkNewHouseSite, choicesToTell, ownDoorAway } from "./house-site-checks.ts";
import { distanceBetween, findPlayer } from "./positions.ts";
import { houseInPlot, releaseArea } from "./protect-area.ts";
import { sameCell, type Cell } from "./structure-audit.ts";
import { previousOfReplaced, resumedClause, type PreviousNote } from "./unfinished-note.ts";
import { holdSite, prepareSite } from "./site-prep.ts";
import { houseRecordAt, standingHouse } from "./recorded-house.ts";
import { mayFinishStandingHome, smallHomePlanAt, smallHomeShort } from "./small-home-build.ts";
import { takenSiteRefusal, TAKEN_HEAD } from "./taken-site.ts";

export { houseBox, siteBox };

/** An unfinished house is resumed only by a build step this close to its door; farther away a new one is started. */
export const RESUME_RANGE = 6;
/** The end of a finished build's result (a house or a wall): the model reads it as the build being over (plan 2026-11-29-build-engine-stages-order-registry-a3 T17). */
export const BUILD_COMPLETE = "; the build is complete: nothing of it is left to build";

/**
 * Builds a house from a template near the bot (`siteOf`), facing the requester, with carried blocks only (the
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
  if (template === undefined) return context.signal.aborted ? { status: "stopped" } : { status: "failed", detail: noTemplate(step.template, templates) };
  const what = `a ${template.kind}`;
  const unfinished = context.building?.unfinished;
  const started = await resumedOrNew(context, step, template, templates, snapshot);
  if ("status" in started) return started;
  const { resumed } = started;
  // The player the house is for: the step's `for` (the model named them, over a running order), else whoever asked.
  const asker = step.for ?? context.requester;
  // Her own house has no asker to face or to name (an ordered house is the asker's unless the step says `own`; a `for`
  // naming herself, in any letter case as Minecraft names go, is hers). A house built "as" is its builder's, whoever asked.
  const own = step.as !== undefined || (resumed?.owner === undefined ? step.own === true || asker === undefined || asker.toLowerCase() === context.self?.toLowerCase() : context.self !== undefined && sameOwner(resumed.owner, context.self));
  const toward = own || asker === undefined ? null : findPlayer(snapshot, asker)?.position ?? null;
  // A resumed house keeps the materials it was started with; of the step's, only its door may be taken (`houseDoorChoice`).
  // A small home takes none: its blocks are chosen from those carried (`smallHomePlan`).
  const small = smallOf(template);
  // A build at the door of a house on record goes on with it or says it stands, never a new site (spec 2026-12-24-small-homes D2).
  const standing = resumed === null ? await standingHouse(context, step, { template, at: started.at, own }, snapshot) : null;
  if (standing !== null) return standing;
  const chosen = resumed === null && small === undefined ? await newHouseMaterials(context, template, step, snapshot, own) : { materials: resumed?.materials ?? {}, shapes: resumed?.shapes ?? {}, plainRoles: resumed?.plainRoles ?? [] };
  if (typeof chosen === "string") return context.signal.aborted ? { status: "stopped" } : { status: "failed", detail: `cannot build ${what} with those materials: ${chosen}` };
  const { materials } = chosen;
  // The step each refusal tells the model to repeat keeps this step's choices while the house has no record to keep
  // them (live 2026-11-27), its player too: repeated with no order running, it stays theirs (plan sign-claims-a5 T21).
  // `as` is carried by a resumed house's steps too: without it they would not resume it.
  const again: FirstStepChoices = { ...(resumed === null && { own, materials: repeatedMaterials(step.materials, materials), ...(!own && asker !== undefined && { for: asker }), ...(step.facing !== undefined && { facing: step.facing }), ...(step.ignore_claims === true && { ignoreClaims: true }) }), ...(step.as !== undefined && { as: step.as }) };
  const planAt = (spot: Site) => planTemplate(template, spot, chosen.materials, chosen.shapes, chosen.plainRoles);
  const sited = await siteOf(context, step, { planAt, own, at: started.at, toward, resumed: resumed?.site, snapshot });
  if ("status" in sited) return sited;
  const { at, placement, why } = sited;
  // Every result of a house that moved off the bot's spot says so: a step repeated from it names the new door.
  const moved = (result: SkillResult): SkillResult => why === undefined || result.status === "stopped" || result.detail === undefined ? result : noted(result, why);
  // What the results of a house not yet begun may name (`choicesToTell`); a build begun keeps its place and names it.
  const told = resumed === null ? await choicesToTell(context, step, { template, door: placement.door, dimension: snapshot.dimension, homed: homed(own, template, step.as) }, again) : again;
  // A site still to level has nothing of the home standing: what stands there now is dug out, never counted as its walls.
  const home = small === undefined ? null : await smallHomePlanAt(context, template, placement, snapshot, resumed !== null && resumed.prepared !== false, told);
  if (home !== null && "status" in home) return moved(home);
  if (context.signal.aborted) return { status: "stopped" };
  const house = home ?? await houseDoorChoice(context, { step, own, resumed, note: noteUnfinished }, planAt(placement));
  if (context.signal.aborted) return { status: "stopped" }; // a cancel during the door's question wins over any refusal below
  const { plan } = house;
  const site = `${plan.site.door.x},${plan.site.door.y},${plan.site.door.z}`;
  // A resumed house's result says what it resumed (spec D5), its door as it stands now; a stopped result has no detail and stays as it is.
  const said = (result: SkillResult): SkillResult => resumed === null || result.status === "stopped" || result.detail === undefined || result.detail.startsWith(TAKEN_HEAD) ? moved(result) : noted(result, resumedClause({ ...resumed, materials: house.plan.materials }, template, step));
  let replaced = "";
  let replacedWhenBuilt = "";
  if (resumed === null) {
    // The status after the walk, when the site of a small home had to be reached first: a way told is from where the bot stands.
    const fresh = await checkNewHouseSite({ context, step, plan, namedDoor: house.namedDoor, what, site, snapshot: home?.snapshot ?? snapshot, own, homed: homed(own, template, step.as), again: told, unfinished, toward, ownShortage: home !== null });
    if ("status" in fresh) return moved(fresh);
    ({ replaced, replacedWhenBuilt } = fresh);
  }
  // A small home short of blocks, a new one or a resumed one, says how many, before anything is protected or noted.
  const short = home === null ? null : smallHomeShort(home, told, site);
  if (short !== null) return moved(short);
  // The bill is not scaffolding while the house is built: the walks of the site's leveling used the very blocks it needs
  // (live 2026-10-04: 16 of 36 cobblestone); nor is the scaffold its cells out of reach need, on the walk to the site (live 2026-11-11).
  // The walk keeps the whole bill: where a resumed house goes on is read at the site.
  const whole = home?.bill ?? billFrom(plan, 0);
  if (at !== null) {
    const failed = await walkToSite(context, { plan, what, at, whole, resumed: resumed !== null, again: told });
    if (failed !== null) return said(failed);
  }
  const result = await buildCleared(context, step, { own, asker, resumed, house, home, dimension: snapshot.dimension, replaced, replacedWhenBuilt, again, told, unfinished }).then(said);
  return result.status === "stopped" ? result : { ...result, site };
}

/** A house {@link buildFromStep} has cleared to build: its site is good and, when the step named one, reached. */
interface Cleared extends Pick<SitePlan, "own" | "resumed" | "house" | "replaced" | "replacedWhenBuilt" | "again" | "told"> {
  /** The player an ordered house is for. */
  readonly asker: string | undefined;
  /** A small home's plan: its bill is its own. */
  readonly home: { readonly bill: readonly MaterialCount[] } | null;
  readonly dimension: string;
  readonly unfinished: UnfinishedHouse | null | undefined;
}

/** A cleared house on its site: the stage it goes on at, what that and the later ones take and whose it is, then {@link buildOnSite}. */
async function buildCleared(context: SkillContext, step: Extract<Step, { skill: "build" }>, { own, asker, resumed, house, home, dimension, replaced, replacedWhenBuilt, again, told, unfinished }: Cleared): Promise<SkillResult> {
  const { plan } = house;
  // One read (spec D2): what the house still takes and the stage it goes on at come from this one answer.
  const start = resumed === null ? 0 : await resumeStage(plan, resumed.part, context.runtime);
  if (context.signal.aborted) return { status: "stopped" };
  const remaining = home?.bill ?? billFrom(plan, plan.stages[start]!.first);
  const identity = resumed === null
    ? { ...(own ? context.self !== undefined && { owner: context.self } : { owner: asker }), dimension }
    : { ...(resumed.owner !== undefined && { owner: resumed.owner }), ...(resumed.dimension !== undefined && { dimension: resumed.dimension }) };
  // The note this house keeps of the one it replaces (one level).
  const previous = resumed === null ? previousOfReplaced(context, plan, identity.dimension, unfinished) : resumed.previous ?? null;
  // Whether this is the house of the pending move: it is then marked, and its claim ends the move.
  const moving = step.as === undefined && homed(own, plan.template, step.as) && (await moveOfHouse(context, { ...identity, door: plan.site.door })) !== null;
  return await withMaterialsKept(context.runtime, remaining.map((entry) => entry.item), (release) => buildOnSite(context, { own, moving, resumed, house, start, remaining, replaced, replacedWhenBuilt, identity, step, again, told, previous, release }), home === null ? undefined : () => home.bill.map((entry) => entry.item));
}

/**
 * The door the step gives and the unfinished house it goes on with, or how the step ends at once. The unfinished house is
 * resumed where it stands; asked to build somewhere else, she starts a new one (live 2026-10-02: "change of plan, build
 * it right here" resumed the old pond-side site). At given coordinates (its door), wherever she happens to stand (live
 * 2026-10-02: asked for a house at a place, she walked to a crafting table for the materials and built where the table
 * was). The house of a pending village move, or one built "as", left unfinished is gone back to and finished, wherever
 * she stands; a house built "as" that may not be started ends the step.
 */
async function resumedOrNew(context: SkillContext, step: Extract<Step, { skill: "build" }>, template: Template, templates: ReadonlyMap<string, Template>, snapshot: BotSnapshot): Promise<{ readonly at: Position | null; readonly resumed: UnfinishedHouse | null } | SkillResult> {
  const given: Position | null = step.x !== undefined && step.y !== undefined && step.z !== undefined ? { x: step.x, y: step.y, z: step.z } : null;
  const unfinished = context.building?.unfinished;
  const back = given === null ? leftAs(step, unfinished, snapshot.dimension) ?? await moveHouseLeft(context, step, unfinished, snapshot.dimension) : null;
  const near = resumable(unfinished, { template, as: step.as }, templates, back ?? given ?? snapshot.position);
  // A door the step names that holds another house on record means that house, not the note beside it.
  const elsewhere = near !== null && given !== null && !sameCell(near.site.door, given) && houseRecordAt(context, given, snapshot.dimension) !== undefined;
  const resumed = near !== null && (elsewhere || await passesOverHalfBuilt(context, step, template, near)) ? null : near;
  const unstarted = step.as === undefined ? null : (step.as === "warehouse" ? startWarehouse : startFree)(context, template, { unfinished, resumed, dimension: snapshot.dimension });
  return unstarted ?? { at: back !== null && resumed !== null ? back : given, resumed };
}

/**
 * Where the house is placed and the door it is walked to: a resumed house's own site; else the step's door or where the
 * bot stands, unless the village gives the new house its site, judged on the template's own shape (a small home's blocks
 * are chosen at the site). A site the village refuses ends the step. An own house that nothing gives a site moves off a
 * spot too near another's land (`ownDoorAway`): `why` says so.
 */
async function siteOf(context: SkillContext, step: Extract<Step, { skill: "build" }>, house: { readonly planAt: (site: Site) => HousePlan; readonly own: boolean; readonly at: Position | null; readonly toward: Position | null; readonly resumed: Site | undefined; readonly snapshot: BotSnapshot }): Promise<{ readonly at: Position | null; readonly placement: Site; readonly why?: string } | SkillResult> {
  const { planAt, own, at, toward, snapshot } = house;
  if (house.resumed !== undefined) return { at, placement: house.resumed };
  const placement = at === null ? chooseSite(snapshot.position, toward, step.facing) : siteAt(at, toward, step.facing);
  const plan = planAt(placement);
  const beside = await villageSite(context, step, { planAt, plan, own, at });
  if (beside !== null) return "status" in beside ? beside : { at: beside.door, placement: siteAt(beside.door, toward, step.facing) };
  const away = at === null && homed(own, plan.template, step.as) ? await ownDoorAway(context, step, { plan, toward, snapshot }) : null;
  if (away === null) return { at, placement };
  return "status" in away ? away : { at: away.door, placement: siteAt(away.door, toward, step.facing), why: away.why };
}

/** Walks to the site of a house whose door is given, keeping its whole bill (where a resumed house goes on is read at the site); null once there, else how the step ends. */
async function walkToSite(context: SkillContext, site: { plan: HousePlan; what: string; at: Position; whole: readonly MaterialCount[]; resumed: boolean; again: FirstStepChoices }): Promise<SkillResult | null> {
  const { plan, what, at, whole, resumed, again } = site;
  const where = again.unnamed === true ? "" : ` at ${placeText(at)}`;
  context.progress?.(`walking to the site of ${what}${where}`);
  const bill = whole.map((entry) => entry.item);
  const scaffold = await scaffoldReserveBetween(context, plan, { first: 0, last: plan.stages.at(-1)!.last }, bill, resumed);
  const there = await walkKeeping(context, builderStand(plan.site), `Walk to the site of ${what}.`, { items: bill, reserve: [], scaffold }, whole);
  if (context.signal.aborted) return { status: "stopped" };
  return there.status === "succeeded" ? null : { status: "failed", detail: `could not reach the site of ${what}${where}: ${there.error ?? there.status}; ${buildAgain(plan, again)} tries again` };
}

/**
 * The site the village gives a new house: a warehouse's or a free house's beside the village land, else the pending move's
 * beside the partner's; null to build where the step or the bot says. A house built "as" is never the move's: the move
 * neither places it nor refuses its `beside` and `side`.
 */
async function villageSite(context: SkillContext, step: Extract<Step, { skill: "build" }>, house: { readonly planAt: (site: Site) => HousePlan; readonly plan: HousePlan; readonly own: boolean; readonly at: Position | null }): Promise<{ readonly door: Position } | SkillResult | null> {
  const { planAt, plan, own, at } = house;
  if (step.as !== undefined) return (step.as === "warehouse" ? warehouseSite : freeHouseSite)(context, step, planAt, at);
  return moveBuildSite(context, step, { plan, homed: homed(own, plan.template, step.as), at, other: !own && plan.template.structure === "house" });
}

/** Whether a build makes a home plot: only a house of the bot's own does (one for another player, a wall and the warehouse reserve none). */
function homed(own: boolean, template: Template, as: BuildAs | undefined): boolean {
  return own && as !== "warehouse" && template.structure === "house";
}

/**
 * The unfinished house `build` of `template` goes on with: its own template, built as the step says (a warehouse or a free
 * house is not gone on with as a home, nor a home as one of them), with the bot (or the step's place) near its door or
 * inside its house box.
 */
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

/**
 * Whether a step leaves the bot's own half-built home it stands near and starts another: the finished home's rule
 * (`mayFinishStandingHome`) for a small home, and for any house while a move is pending with its partner online, except the
 * move's own house and a step "as", which goes on with its own. Its note stays for a later step.
 */
async function passesOverHalfBuilt(context: SkillContext, step: Extract<Step, { skill: "build" }>, template: Template, { owner, site, dimension }: UnfinishedHouse): Promise<boolean> {
  const held = smallOf(template) !== undefined || (template.structure === "house" && context.villageMove?.pendingMove()?.partnerOnline === true);
  if (!held || step.as !== undefined || mayFinishStandingHome(context, step)) return false;
  if (owner !== undefined && (context.self === undefined || !sameOwner(owner, context.self))) return false;
  return (await moveOfHouse(context, { owner, door: site.door, dimension })) === null;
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

/** What {@link build} worked out before the house is protected and built. */
interface SitePlan {
  readonly own: boolean;
  /** The house of a pending village move: remembered as such, and its claim ends the move. */
  readonly moving: boolean;
  readonly resumed: UnfinishedHouse | null;
  readonly house: DoorChoice;
  /** The stage the build goes on at: 0 for a new house, `resumeStage`'s answer for a resumed one. */
  readonly start: number;
  /** What the stages from that one on still take: not scaffolding while the house is built. */
  readonly remaining: readonly MaterialCount[];
  /** Ends the result of a new house for the note that left the record for it ("; your unfinished … is no longer tracked …"); "" when none did. */
  readonly replaced: string;
  /** The same for a house built to its end in the step that started it: the note that stood comes back whole then, unless this house takes its place. */
  readonly replacedWhenBuilt: string;
  readonly identity: Pick<UnfinishedHouse, "owner" | "dimension">;
  readonly step: Extract<Step, { skill: "build" }>;
  /** A new house's own and materials, carried by every step a refusal of this step tells the model to repeat; a resumed house's carry only its `as`. */
  readonly again: FirstStepChoices;
  /** `again` as a result carries it when the record no longer keeps this house (`choicesToTell`). */
  readonly told: FirstStepChoices;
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
function unfinishedNote({ house: { plan, namedDoor }, identity, previous, again: { as } }: Pick<SitePlan, "house" | "identity" | "previous" | "again">, { part, prepared, claim, refused }: Pick<UnfinishedHouse, "part" | "prepared" | "claim" | "refused">): UnfinishedHouse {
  const { template } = plan;
  const stage = stageAt(plan, part);
  return {
    kind: template.kind, template: template.id, family: template.family, ...(template.structure !== "house" && { structure: template.structure }), ...(as !== undefined && { as }), site: plan.site, part, prepared, materials: plan.materials,
    ...(Object.keys(plan.shapes).length > 0 && { shapes: plan.shapes }), ...(plan.plainRoles.length > 0 && { plainRoles: plan.plainRoles }), ...identity, ...(claim !== undefined && { claim }),
    stage, stages: plan.stages.length, stageName: plan.stages[stage]!.name,
    ...(refused !== undefined && refused.length > 0 && { refused }), ...(previous !== null && { previous }), ...(namedDoor !== undefined && { namedDoor }),
  };
}

/**
 * {@link build} from the protection of the site to the end. The home plot (21 x 21 around the door, ADR-035; 9 x 9 for a starter) is the bot's
 * own house's only, and the warehouse plot the warehouse's: a house built for another player and a wall reserve none, and
 * their box is protected alone. A plot another home of hers overlaps is refused for a new house (before gathering); an
 * unfinished house that is resumed is still finished, with its box alone and the answer saying it has no plot (live
 * 2026-12-21). A house built "as" needs its plot, resumed or not: without one the warehouse's sign would make it a member's
 * house, and a free house would stand on no land of its own.
 */
async function buildOnSite(context: SkillContext, sitePlan: SitePlan): Promise<SkillResult> {
  const { resumed, house: { plan }, own, again: { as } } = sitePlan;
  const { kind } = plan.template;
  const what = `a ${kind}`;
  const taken = as === "warehouse" ? turnedUpWarehouseRefusal(context) : null;
  if (taken !== null) return { status: "failed", detail: taken };
  const plotKind = as === "warehouse" ? "warehouse" : homed(own, plan.template, as) ? "home" : null;
  const reserved = plotKind === null ? undefined : await protectPlot(context, plotKind, plan.site.door, as === "free" ? FREE_PLOT_LABEL : kind, `Keep my ${plotKind} plot of the ${kind} I am building.`, context.self, { small: plotKind === "home" ? smallOf(plan.template) : undefined });
  if (reserved !== undefined && "refused" in reserved && (resumed === null || as !== undefined)) {
    await holdSite(context, plan);
    return { status: "failed", detail: `could not reserve the ${plotKind} plot of ${what}: ${reserved.refused}` };
  }
  const before = resumed === null ? context.building?.unfinished ?? null : null;
  const held: Held = { plot: reserved !== undefined && !("refused" in reserved) ? reserved : undefined, as, standing: resumed?.part ?? 0, before, previous: sitePlan.previous, dimension: sitePlan.identity.dimension, givenUp: false };
  // Noted and saved before the site is touched: a brain killed from here on leaves a house the next build finishes.
  if (resumed === null) noteUnfinished(context, unfinishedNote(sitePlan, { part: 0, prepared: false }));
  // The members learn the warehouse before its sign: they keep its plot as a warehouse, never a house.
  const warehousePlot = held.plot?.plot.kind === "warehouse" ? held.plot.plot : null;
  if (warehousePlot !== null) announceWarehouse(context, plan, warehousePlot, held.dimension);
  // `sitePlan.house.plan` is read again: a stage may have chosen another door since this function started.
  const settled = async () => (as === undefined || held.plot === undefined ? undefined : settleBuildAs(context, as, sitePlan.house.plan, held.plot.plot, { built: held.standing === plan.batches.length, dimension: held.dimension }));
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
  const { resumed, house, house: { plan }, remaining, replaced, identity, again } = sitePlan;
  const { template } = plan;
  const { kind } = template;
  const what = `a ${kind}`;
  const taken = await takenSiteRefusal(context, { plan, step: sitePlan.step, own: sitePlan.own, resumed }, { giveBack: () => giveBack(context, held), giveUp: () => giveUp(context, held) });
  if (taken !== null) return taken;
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
    // With an older note to put back, a failure here leaves no record of this house: its step is told as of one not begun.
    const unprepared = await prepareSite(context, { plan, what, remaining, regionId: protection.area.regionId, plotId: held.plot?.plot.regionId, again: held.before === null ? again : sitePlan.told },{ giveBack: () => giveBack(context, held), giveUp: () => giveUp(context, held), leaveUnfinished });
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
  // The sign may wait for a floor cell of the house: it is tried now and after each stage until one stands (spec D3).
  const claim = claimAsBuilt(context, { plan, identity, what, as: again.as }, claimRecord, (record) => { claimRecord = record; leaveUnfinished(held.standing); });
  if (!(await claim.staged())) {
    await giveBack(context, held);
    leaveUnfinished(held.standing);
    restoreNoteBefore(context, held);
    return { status: "stopped" };
  }
  const remadeNotes: { readonly item: string; readonly note: string }[] = [];
  // The light a house of hers already shows (the cells a torch or a lantern stands in) is spared by the build, not dug as a wrong block.
  const spare = await spareCells(context, houseBox(plan.batches.flat()), plan.site.door, identity.dimension);
  const stopped = await buildStages(context, {
    house, what, resumed, start: sitePlan.start, remaining, remadeNotes, keepAlways: claim.keep, staged: claim.staged, spare, region: protection.area.regionId, again, release: sitePlan.release,
    leave: (part, refused) => leaveUnfinished(part, true, refused),
    // Each part that settled as built stands in the record at once, so a throw after it keeps the house's place.
    settled: (parts) => leaveUnfinished(parts),
    // A house given up is no house any more: the give back releases its box, and its plot unless another house is in it.
    abandon: () => giveUp(context, held),
  });
  if (stopped !== null) {
    await giveBack(context, held);
    // Given up for a cell refused twice: the ground there would refuse the next house too.
    if (held.givenUp) await holdSite(context, plan);
    // Only a warehouse built to its end is told its chests wait for the sign.
    return noted(stopped, `${stopped.status === "failed" ? claimClause(claim.last, identity.owner, again.as === "free" ? "free" : undefined) : ""}${replaced}${remadeClause(remadeNotes)}`);
  }
  // Every part is built and checked: the house stands whole, so a throw from here on keeps its plot and box.
  held.standing = plan.batches.length;
  // `house.plan` is read again: a stage may have chosen another door since this function started.
  return finishHouse(context, { own: sitePlan.own, moving: sitePlan.moving, as: again.as, plan: house.plan, identity, noteBefore: held.before ?? held.previous, replacedWhenBuilt: sitePlan.replacedWhenBuilt, claim: claim.last, claimRecord, remadeNotes, noPlot, leaveUnfinished });
}

/** What {@link buildStages} runs with: the plan and its record's hooks (`leave`, `settled`, `abandon`), as `buildParts` takes them. */
interface StagesRun {
  readonly house: DoorChoice;
  readonly what: string;
  readonly resumed: UnfinishedHouse | null;
  readonly start: number;
  readonly remaining: readonly MaterialCount[];
  readonly remadeNotes: { readonly item: string; readonly note: string }[];
  readonly keepAlways: readonly Position[];
  /** Tries the claim after a stage, growing `keepAlways`; false once the build is cancelled. */
  readonly staged: () => Promise<boolean>;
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
 * next. A resumed house bills each stage by the cells not yet right. Null once every stage is built and the
 * final check of all parts has passed. `keepAlways`: the claim cells, kept during every stage and the final check.
 */
async function buildStages(context: SkillContext, run: StagesRun): Promise<SkillResult | null> {
  const { house, what, resumed, start, remaining, remadeNotes, keepAlways, spare, region, again } = run;
  // A small home's blocks are chosen again before each stage (`house.billNow`): what it reserves, keeps and checks is those.
  const billNow = (): readonly MaterialCount[] => house.billNow?.() ?? remaining;
  const options = {
    remadeNotes,
    keepAlways,
    spare,
    region,
    release: run.release,
    leave: run.leave,
    settled: run.settled,
    refusedBefore: resumed?.refused,
    again: context.building === undefined ? "" : `; ${buildAgain(house.plan, again)} resumes it`,
    abandon: run.abandon,
  };
  let built = false; // a stage with cells placed by this call
  for (let index = start; index < house.plan.stages.length; index += 1) {
    if (index > start) run.leave(house.plan.stages[index]!.first);
    if (!(await house.redoorFor(house.plan.stages[index]!))) return { status: "stopped" }; // the door's stage takes the door the bot can have by now (D5)
    // A small home short of blocks now (a spend since the plan) says how many, before the stage reads anything (spec T8).
    const short = house.shortNow?.(again) ?? null;
    if (short !== null) return short;
    const { plan } = house, stage = plan.stages[index]!, bill = billNow();
    // The cells still to place are read once: the bill and the blocks to stand on both come from them, on a fresh status (the routes may have spent scaffold since the last stage).
    // A small home keeps what stands (the ground under its door): every stage of it is read.
    const cells = await stageCellsNow(plan, stage, resumed !== null || plan.template.starter === true ? context.runtime : null);
    const status = await context.runtime.status();
    const { missing, owedNote } = billShortfall(billOfMaterials(cells), status.inventory, context.owed?.() ?? []);
    const kept = bill.map((entry) => entry.item), works = callWorks(plan, stage, cells);
    const scaffold = scaffoldNeed(works, plan.site.door.y, status.inventory, status.policy?.scaffoldBlocks, kept);
    if (context.signal.aborted) return { status: "stopped" }; // a cancel during the stage's reads wins over its refusal
    if (missing.length > 0 || scaffold !== null) return withDoorWords(context, stageRefusal(plan, { start, index, what, shortfall: { missing, owedNote, scaffold }, again, remaining: bill, cells }), house, { missing, scaffold }, again, status.inventory);
    // A stage that stands on no scaffold of its own keeps the later stages' scaffold; one that needs its own uses what it has (its check was made alone).
    const reserve = scaffoldReserve(works, plan.site.door.y, status.policy?.scaffoldBlocks, kept).length > 0 || index === plan.stages.length - 1
      ? []
      : await scaffoldReserveBetween(context, plan, { first: plan.stages[index + 1]!.first, last: plan.stages.at(-1)!.last }, kept, false);
    const stopped = await buildParts(context, plan, what, { ...options, reserved: bill, from: stage.first, to: stage.last, audit: false, reserve });
    if (stopped !== null) return stopped;
    if (!(await run.staged())) return { status: "stopped" };
    built = built || cells.length > 0;
  }
  // The final check of every part: anything a later stage disturbed, or dug out since, is put back before the house counts as built.
  return (await billFinalCheck(context, house, what, again, built ? null : { bill: billNow(), first: house.plan.stages[start]!.first })) ?? buildParts(context, house.plan, what, { ...options, reserved: billNow(), from: 0, to: -1 });
}
