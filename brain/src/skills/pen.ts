// pen: build a fenced pen with two gates on a plot beside the home's land from the fences and the gates the bot carries, and free it (plan 2026-12-14-animal-farm-pen a6; two gates plan 2026-12-19 animal-farm-capture-a2 b0; plots plan 2026-12-21-land-plots-w2 Task 10). The plot is in pen-plot.ts, the cull and the bring in pen-cull.ts and pen-bring.ts.
import { placeText } from "../../../src/world/place-text.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { PEN_SIZES, penState, planPen, type PenPlan } from "../building/pen.ts";
import { isFree } from "../building/pen-site.ts";
import { landOutOfReach } from "../land/plots.ts";
import { villageLand } from "../village/land.ts";
import { protectBuilt } from "../land/reserve.ts";
import type { HomeRecord } from "../mind.ts";
import type { KnownPen } from "../memory.ts";
import { areaKey, type BotRuntime, type BotSnapshot, type CarriedStack, type Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { carriedParts as carriedPenParts, type PenParts } from "../building/pen-parts.ts";
import { HOME_LIGHT_RANGE } from "../land/light-range.ts";
import { homeOutOfReach } from "./light-zone.ts";
import { PEN_LABEL, PEN_REASON, cellText, fail, keptSizeClause, penPlotOf, penStep, penWords, planOf, regionOf, save, sameCell, standingPen, type PenStep } from "./pen-note.ts";
import { findPenSite, freePen, prepareGround, reservePen, type PenSite } from "./pen-plot.ts";
import { bringPen } from "./pen-bring.ts";
import { cullPen } from "./pen-cull.ts";
import { shutGates, type ShutResult } from "./pen-gates.ts";
import { notShutClause, stillInsideClause } from "./pen-visit.ts";
import { noteArea } from "./protected-areas.ts";

export { PEN_LABEL };
const NO_HOUSE = "you have no house; a pen is built by a house";
/** The `pen` clause of {@link homeOutOfReach}: what the skill does at the home. */
const PEN_WORKS = "a pen is built close to your home, never elsewhere";
/**
 * The word a new pen's `animal` names must be a creature of this game, read before anything is reserved (plan 2026-12-21-several-pens
 * Task 4a). A read that throws or does not list the word gives no check; the refusal names the closest words the game has.
 */
async function notAMob(runtime: BotRuntime, animal: string): Promise<string | null> {
  const read = await runtime.nameFacts([animal]).catch(() => null);
  const facts = read?.[animal];
  if (facts === undefined || facts.creature) return null;
  return `${animal} is no mob of this game${facts.closest.length === 0 ? "" : `: closest ${facts.closest.join(", ")}`}`;
}

/** The pen's parts the bot carries, read through the runtime's block kinds. */
function carriedParts(runtime: BotRuntime, inventory: readonly CarriedStack[]): Promise<PenParts> {
  return carriedPenParts((names) => runtime.blockKinds(names), inventory);
}

/** Why what it carries is short for `fences` and `gates` more cells, as the step to take; null when it carries enough. */
function shortBill(what: string, need: { fences: number; gates: number }, parts: PenParts): string | null {
  const [fences, gates] = [parts.fence?.count ?? 0, parts.gate?.count ?? 0];
  if (fences >= need.fences && gates >= need.gates) return null;
  const takes = [...(need.fences > 0 ? [`${need.fences} fences`] : []), ...(need.gates > 0 ? [`${need.gates} fence gate${need.gates === 1 ? "" : "s"}`] : [])].join(" and ");
  return `${what} takes ${takes}; you carry ${fences} fences and ${gates} fence gates: fetch the miss`;
}

/** The cells a mend put back: the fences, and how many of the gates among them (a gate-only mend has no fences). */
interface Mended {
  readonly fences: number;
  readonly gates: number;
}

/** What a read of the ring found: the cells not holding their fence or gate, the ones of those holding another block, and the cells not read. */
interface RingRead {
  readonly missing: readonly Position[];
  readonly foreign: readonly { readonly cell: Position; readonly name: string }[];
  readonly unread: readonly Position[];
}

const isGateCell = (plan: PenPlan, cell: Position): boolean => plan.gates.some((gate) => sameCell(gate, cell));

async function readRing(runtime: BotRuntime, plan: PenPlan): Promise<RingRead> {
  const area = await runtime.blocksIn(plan.box.min, plan.box.max);
  // The gate's `open` is read by `shutGate`, the one step that needs it: the ring read does not read the gate again.
  const state = penState(area, plan, plan.gates.map(() => null));
  const missing = plan.ring.filter((cell) => state.gone.some((gone) => sameCell(gone, cell)) || state.gatesMissing.some((gate) => sameCell(gate, cell)));
  const foreign = missing.flatMap((cell) => (isFree(area, cell) ? [] : [{ cell, name: area.blocks.get(areaKey(cell.x, cell.y, cell.z)) ?? "" }]));
  return { missing, foreign, unread: state.unread };
}

/**
 * Frees the plot and fence box of the pen the step means and drops its note; the fences stay where they are. The step names
 * the kind (`animal`), or none for the pen of any kind. The only way to a new pen of that kind.
 */
async function releasePen(context: SkillContext, step: PenStep): Promise<SkillResult> {
  const kept = context.pen?.() ?? null;
  const kind = step.animal === undefined ? "" : `${step.animal} `;
  if (kept === null) return fail(step.animal === undefined ? await noAnyKindPen(context) : `you have no ${step.animal} pen to release`);
  const released = await freePen(context, kept);
  if (released.status !== "done") return released;
  if (!await save(context, null)) return fail(`could not save that ${penWords(kept)} is released; send ${penStep(kept, "release")} again`);
  return { status: "done", detail: `released your ${kind}pen at gate ${cellText(kept.gate)}: its fences stay where they are, and you may build another pen` };
}

/**
 * The refusal of a bare release with no pen of any kind to free. When the bot keeps pens of one kind, it names the step that frees the
 * one nearest the bot (plan 2026-12-21-several-pens Task 4b): a bare release never frees a pen of one kind.
 */
async function noAnyKindPen(context: SkillContext): Promise<string> {
  const kinded = (context.pens?.() ?? []).filter((pen) => pen.animal !== undefined);
  if (kinded.length === 0) return "you have no pen for any kind to release";
  const status = await context.runtime.status();
  const distance = (pen: KnownPen): number => Math.hypot(status.position.x - pen.gate.x, status.position.z - pen.gate.z);
  const nearest = kinded.reduce((best, pen) => (distance(pen) < distance(best) ? pen : best));
  return `you have no pen for any kind to release; ${penStep(nearest, "release")} frees ${penWords(nearest)}`;
}

/** A pen not made yet: the bill, the place on the land, its plot and fence box, then its note, its ground and its fences. */
async function newPen(context: SkillContext, home: HomeRecord, status: { dimension: string; inventory: readonly CarriedStack[] }, step: PenStep & { size: number }): Promise<SkillResult> {
  const { runtime } = context;
  const { size } = step;
  if (size % 2 === 0) return fail("a new pen is 5, 7 or 9 wide inside: an even size has no middle block");
  const parts = await carriedParts(runtime, status.inventory);
  // The counts of a new pen (two gates) do not depend on the site: any plan of this size holds them.
  const counts = planPen(home.door, "north", size);
  const bill = shortBill(`a size ${size} pen`, { fences: counts.fences, gates: counts.gates.length }, parts);
  if (bill !== null) return fail(bill);
  const site = await findPenSite(context, { ...(step.beside !== undefined && { beside: step.beside }), ...(step.side !== undefined && { side: step.side }) }, size, step.ignore_claims);
  if ("refused" in site) return fail(site.refused);
  const reserved = await reservePen(context, site);
  if ("refused" in reserved) return fail(`could not protect the site of a size ${size} pen: ${reserved.refused}`);
  const { plan } = site;
  const pen: KnownPen = { state: "building", box: plan.box, gate: plan.gate, gates: 2, facing: plan.facing, size, dimension: status.dimension, madeAt: new Date().toISOString(), homeDoor: home.door, regionId: reserved.regionId, ...(step.animal !== undefined && { animal: step.animal }) };
  const built = await buildOnPlot(context, pen, site, [reserved.plot.regionId, reserved.regionId], step.ignore_claims === true);
  if (built.status !== "done") return built;
  context.landSurvey?.clearHold("pen", site.land, site.middle);
  return tookNewGround(await shutGate(context, { ...pen, state: "ready" }, built.detail, built.partly === true));
}

/** A new or resumed pen took ground when its build is done, part done or not (`tookGround` skips a part-done answer). */
const tookNewGround = (result: SkillResult): SkillResult => (result.status === "done" ? { ...result, built: true } : result);

/**
 * The note, the ground, then the fences of a reserved new pen. A stop or a failure before the fences (the note unsaved, the
 * ground not made flat) gives the plot and fence box back and drops the note; a give-back the runtime refuses keeps the
 * note, the only way `release` finds them. Once the fences go in the pen keeps them, and a stop leaves a `building` pen to resume.
 */
async function buildOnPlot(context: SkillContext, pen: KnownPen, site: PenSite, ownRegions: readonly number[], ignoreClaims: boolean): Promise<SkillResult> {
  let groundReady = false;
  let noted = false;
  try {
    noted = await save(context, pen);
    if (!noted) return fail(`could not save the note of ${penWords(pen)}: nothing was built; send ${penStep(pen, "build", ignoreClaims)} again`);
    const unfit = await prepareGround(context, site, ownRegions, pen, ignoreClaims);
    if (unfit !== null) return unfit;
    groundReady = true;
    return await finishPen(context, pen);
  } finally {
    if (!groundReady && (await freePen(context, pen)).status === "done" && noted) await save(context, null);
  }
}

/** The pen's region: the one it has, else a new one over its box, in its plot when it has one (protected before the first fence, ADR-012). */
async function ensureRegion(context: SkillContext, pen: KnownPen, plan: PenPlan): Promise<{ regionId: number } | { failure: string }> {
  const regions = await context.runtime.protectedRegions();
  const existing = regionOf(regions, pen, context.self);
  if (existing !== undefined) return { regionId: existing.regionId };
  const plot = penPlotOf(regions, pen, context.self);
  const protection = plot === undefined
    ? await context.runtime.protectRegion({ min: plan.box.min, max: plan.box.max, label: PEN_LABEL, reason: PEN_REASON })
    : await protectBuilt(context, plot, plan.box, PEN_LABEL, PEN_REASON, context.self);
  if (protection.status === "failed") return { failure: `could not protect the site of ${penWords(pen, { size: pen.size })}: ${protection.error}` };
  noteArea(context, protection.area);
  return { regionId: protection.area.regionId };
}

/** The blocks that put the missing ring cells in: the fence in each fence cell, the gate in its cell facing into the pen. */
function ringBlocks(plan: PenPlan, missing: readonly Position[], parts: { fence: string; gate: string }): { x: number; y: number; z: number; block_name: string; facing?: PenPlan["facing"] }[] {
  return missing.map((cell) => isGateCell(plan, cell)
    ? { ...cell, block_name: parts.gate, facing: plan.facing }
    : { ...cell, block_name: parts.fence });
}

/** The cells of a ring that hold another block, as the answer: they are left alone, never dug (the way on is the model's). */
function foreignText(read: RingRead, pen: Pick<KnownPen, "animal">): string {
  return `${read.foreign.map(({ cell, name }) => `ring cell ${cellText(cell)} holds ${name}`).join("; ")}: break it, or ${penStep(pen, "release")} and build elsewhere`;
}

/**
 * Makes the ring whole in the pen's own region: reads the ring, builds the cells that are gone (never digging another
 * block), reads it again, and only a whole ring with a gate saves the note `ready`. A pen that is stopped, cancelled or
 * crashed in between keeps its `building` note and its region, and the next `pen` step comes here again (a resume).
 */
async function finishPen(context: SkillContext, pen: KnownPen, mended: Mended | null = null): Promise<SkillResult> {
  const plan = planOf(pen);
  const region = await ensureRegion(context, pen, plan);
  if ("failure" in region) return fail(region.failure);
  if (context.signal.aborted) return { status: "stopped" };
  const before = await readRing(context.runtime, plan);
  if (before.unread.length > 0) return fail(`the ring of ${penWords(pen)} at ${cellText(pen.gate)} is not loaded: go there first`);
  const todo = before.missing.filter((cell) => !before.foreign.some((other) => sameCell(other.cell, cell)));
  const outcome = todo.length === 0 ? null : await buildCells(context, pen, plan, todo);
  if (outcome !== null && "result" in outcome) return outcome.result;
  if (context.signal.aborted) return { status: "stopped" };
  return settlePen(context, pen, plan, region.regionId, outcome?.error ?? null, mended);
}

/** The bill of the cells still missing, as the text of a short one; null when what the bot carries covers them. */
async function ringBill(runtime: BotRuntime, inventory: readonly CarriedStack[], pen: KnownPen, plan: PenPlan, todo: readonly Position[]): Promise<string | null> {
  const parts = await carriedParts(runtime, inventory);
  const gates = todo.filter((cell) => isGateCell(plan, cell)).length;
  return shortBill(`finishing ${penWords(pen, { size: pen.size })}`, { fences: todo.length - gates, gates }, parts);
}

/** One `build_structure` of the missing cells, or the result that ends the step (a short bill, a cancel). */
async function buildCells(context: SkillContext, pen: KnownPen, plan: PenPlan, todo: readonly Position[]): Promise<{ error: string } | { result: SkillResult }> {
  const inventory = (await context.runtime.status()).inventory;
  const bill = await ringBill(context.runtime, inventory, pen, plan, todo);
  if (bill !== null) return { result: fail(bill) };
  const parts = await carriedParts(context.runtime, inventory);
  const blocks = ringBlocks(plan, todo, { fence: parts.fence?.name ?? "", gate: parts.gate?.name ?? "" });
  context.progress?.(`building ${penWords(pen, { whose: "my", size: pen.size })} at gate ${cellText(pen.gate)}`);
  const built = await context.body.act("build_structure", { blocks, remove_wrong_blocks: false }, `Build the fence ring and gate of my size ${pen.size} pen.`, { signal: context.signal });
  return { error: built.error ?? (built.status === "succeeded" ? "" : `build_structure ${built.status}`) };
}

/** The ring read again after a build: whole is `ready`, a ring with nothing in it gives the region back, anything between stays a `building` pen. */
async function settlePen(context: SkillContext, pen: KnownPen, plan: PenPlan, regionId: number, error: string | null, mended: Mended | null): Promise<SkillResult> {
  const after = await readRing(context.runtime, plan);
  const standing = plan.ring.length - after.missing.length - after.unread.length;
  if (after.foreign.length > 0) return fail(foreignText(after, pen));
  if (after.unread.length > 0) return fail(`the ring of ${penWords(pen)} at ${cellText(pen.gate)} is not loaded: go there first`);
  if (after.missing.length === 0) return readyPen(context, pen, regionId, mended);
  if (standing === 0) {
    const given = await freePen(context, { ...pen, regionId });
    if (given.status === "done") await save(context, null);
    const cause = error !== null && error !== "" ? error : "build_structure reported success but no fence stands in the ring";
    return fail(`could not build ${penWords(pen)}: ${cause}; ${given.status === "done" ? "its region is released" : `${penStep(pen, "release")} frees its site`}`);
  }
  const why = error === null || error === "" ? "" : ` (${error})`;
  return fail(`${penWords(pen)} is half built: ${standing} of ${plan.ring.length} ring cells stand${why}; send ${penStep(pen, "build")} again to finish it`);
}

/** The answer of a mend: what was put back, by its count of fences and its gate ("the gate put back" when only the gate was gone). */
function mendedText(mended: Mended): string {
  const put = [mended.fences > 0 ? `${mended.fences} fences` : null, mended.gates === 0 ? null : mended.gates === 1 ? "the gate" : "the gates"].filter((part) => part !== null).join(" and ");
  return `pen mended: ${put} put back`;
}

/** The ready pen's note once its ring is whole; `mended` is what was put back, null when the ring was built, not mended. */
async function readyPen(context: SkillContext, pen: KnownPen, regionId: number, mended: Mended | null): Promise<SkillResult> {
  const detail = mended === null ? `pen of size ${pen.size} built at gate ${cellText(pen.gate)}` : mendedText(mended);
  const saved = await save(context, { ...pen, state: "ready", regionId });
  if (saved) return { status: "done", detail };
  return { status: "done", partly: true, detail: `${detail}; the note of ${penWords(pen)} could not be saved: send ${penStep(pen, "build")} again to save it` };
}

/**
 * The pen's gates, each shut from outside it when it reads open or when the bot stands inside its box: one walk to the
 * cell behind the first gate (plan 2026-12-19 animal-farm-capture-a2 b0), then `use_gate` on each gate that reads open.
 * Answer: a gate not read gives `<detail>; the gates were not read`; every gate read shut gives `<detail>; gate shut` (with `; you are still inside your
 * pen: <walk error>` when the walk out was refused from inside); a shut that failed gives failed `<detail>; the gates of your pen could not be shut: <words>`. The gates are read again after the
 * walk: a route opens a gate it passes and does not walk back to close it out of reach (`opened-passages.ts`), so the read
 * taken before the walk can be stale for a gate it read shut. A gate that reads shut is left as it is; one not read (`open`
 * absent: unknown, never open) is left as it is and not claimed shut, so "gate shut" is said only when every gate of the pen
 * reads shut after the step.
 * Part done (`partly`): a gate not read, or the caller's `partly` (a ready note not saved, a build part done). A gate read
 * shut keeps the caller's `partly`, so a note not saved is still sent again with the gate shut.
 * Nothing of the pen is left (`whole`, spec 2026-12-26-l7-goal-end D1) only when neither part done nor left inside it.
 */
async function shutGate(context: SkillContext, pen: KnownPen, detail: string, partly: boolean): Promise<SkillResult> {
  const shut: ShutResult = await shutGates(context, pen);
  if (shut.kind === "stopped") return { status: "stopped" };
  if (shut.kind === "failed") return fail(`${detail}; ${notShutClause(shut.text, penWords(pen))}`);
  const answer = shut.kind === "unread" ? `${detail}; the gates were not read` : `${detail}; gate shut${shut.stillInside === undefined ? "" : `; ${stillInsideClause(shut.stillInside, penWords(pen))}`}`;
  if (partly || shut.kind === "unread") return { status: "done", partly: true, detail: answer };
  return { status: "done", ...(shut.stillInside === undefined && { whole: true as const }), detail: answer };
}

/** The part a bare pen build's done answer at a standing pen gets: it builds no other pen, and how a pen for one kind is asked. */
const NO_OTHER_PEN = '; no other pen was built: a pen for one kind is pen do:"build" with a "size" and "animal":"<id>"';

/**
 * A pen with a note mended: a `building` note, or a ready one whose ring lost fences, is built up again the way a half pen is
 * (the note says `building` while the fences go in, the region is the pen's own); then its gate is shut from outside. A ring
 * cell holding another block is reported and left alone, never dug. The answer says when the place the step named (`placeNamed`) was not used.
 * A `bare` build (no "animal") at a pen that stands whole says it built no other pen, and the way to build one for a kind (`NO_OTHER_PEN`).
 */
async function mendPen(context: SkillContext, kept: KnownPen, placeNamed: boolean, bare: boolean): Promise<SkillResult> {
  const { runtime } = context;
  const status = await runtime.status();
  const away = Math.round(Math.hypot(status.position.x - kept.gate.x, status.position.z - kept.gate.z));
  if (away > HOME_LIGHT_RANGE) return fail(`${penWords(kept)} at ${cellText(kept.gate)} is ${away} blocks away: go there first`);
  const plan = planOf(kept);
  const before = await readRing(runtime, plan);
  if (before.unread.length > 0) return fail(`the ring of ${penWords(kept)} at ${cellText(kept.gate)} is not loaded: go there first`);
  const todo = before.missing.filter((cell) => !before.foreign.some((other) => sameCell(other.cell, cell)));
  if (kept.state !== "building" && todo.length === 0) {
    if (before.foreign.length > 0) return fail(foreignText(before, kept));
    const answer = await shutGate(context, kept, `pen whole: ${standingPen(kept)}${placeNamed ? ", so the place you named was not used" : ""}`, false);
    return bare && answer.status === "done" ? { ...answer, detail: `${answer.detail}${NO_OTHER_PEN}` } : answer;
  }
  // A ready pen's short bill is answered before its note turns `building`: the note stays ready, so the next step is still a mend of a ready pen.
  if (kept.state !== "building") {
    const bill = await ringBill(runtime, status.inventory, kept, plan, todo);
    if (bill !== null) return fail(bill);
  }
  if (kept.state !== "building" && !await save(context, { ...kept, state: "building" })) return fail(`could not save the note of ${penWords(kept)}: nothing was put back`);
  // A resumed build (a `building` note) keeps its "built" answer; only a ready pen whose ring lost cells is reported as mended.
  const gates = todo.filter((cell) => isGateCell(plan, cell)).length;
  const mended: Mended | null = kept.state === "building" ? null : { fences: todo.length - gates, gates };
  const built = await finishPen(context, { ...kept, state: "building" }, mended);
  if (built.status !== "done") return built;
  const shut = await shutGate(context, kept, `${built.detail}${placeNamed ? `; the place you named was not used: ${standingPen(kept)}` : ""}`, built.partly === true);
  // A resumed build took ground; a mend of a ready pen did not.
  return mended === null ? tookNewGround(shut) : shut;
}

/**
 * The pen the step means (`context.pen`: the pen of its kind, or of any kind on a bare step) is answered when it is in another
 * dimension or built for another home; a pen with a note is mended (`mendPen`), whatever its state. A second pen is built only
 * for a kind with no pen of its own (`pen()`). A `done` answer for another size names the size the pen keeps.
 */
async function knownPen(context: SkillContext, kept: KnownPen, home: HomeRecord, dimension: string, step: PenStep & { size: number }): Promise<SkillResult> {
  if (!sameDimension(kept.dimension, dimension)) return fail(`${penWords(kept)} at ${cellText(kept.gate)} is in ${kept.dimension}; ${penStep(kept, "release")} frees it`);
  if (!sameCell(kept.homeDoor, home.door)) {
    const away = Math.round(Math.hypot(kept.gate.x - home.door.x, kept.gate.z - home.door.z));
    return fail(`${penWords(kept)} at ${cellText(kept.gate)} is ${away} blocks from your home; ${penStep(kept, "release")} frees it`);
  }
  const answer = await mendPen(context, kept, step.beside !== undefined || step.side !== undefined, step.animal === undefined);
  if (answer.status !== "done" || step.size === kept.size) return answer;
  // The size asked does not stand and the clause names the step to it: the answer is not `whole`.
  const { whole: _keptSize, ...rest } = answer;
  return { ...rest, detail: `${answer.detail}${keptSizeClause(kept)}` };
}

/**
 * Why a pen is not worked from where the bot stands: no home, a home in another dimension, or farther than
 * HOME_LIGHT_RANGE from the home's land (from its door while an old home has no plot); null when it is in reach.
 */
async function penOutOfReach(context: SkillContext, home: HomeRecord | null, status: BotSnapshot, named: string): Promise<string | null> {
  if (home === null || !sameDimension(home.dimension, status.dimension)) return homeOutOfReach(home, status, PEN_WORKS);
  const land = villageLand(await context.runtime.protectedRegions(), context.self ?? "", status.dimension, home.door);
  if (land.length === 0) return homeOutOfReach(home, status, PEN_WORKS);
  return landOutOfReach(land, status, PEN_WORKS) === null ? null : `${named} goes by your home: go there (door ${placeText(home.door)})`;
}

/**
 * Builds a pen on the home's land like a player: the ring of fences and two gates side by side from what is carried, on its
 * own plot, with its note kept `building` until the ring is read whole. When to build, how big and where are the model's choices
 * (Rule #0). A bot with no house of its own builds none (owner rule 2026-12-14); `release` frees the pen of the kind it names.
 * The answer says what was done; a bare build at a pen that stands whole also says how a pen for one kind is asked (`NO_OTHER_PEN`).
 */
export async function pen(context: SkillContext, step: PenStep): Promise<SkillResult> {
  if (step.do === "release") return releasePen(context, step);
  if (step.do === "cull") return cullPen(context, step);
  if (step.do === "bring") return bringPen(context, step);
  if (step.size === undefined) return fail(`pen build takes a size, ${PEN_SIZES.min} to ${PEN_SIZES.max}`);
  if (step.size < PEN_SIZES.min || step.size > PEN_SIZES.max) return fail(`pen build takes a size, ${PEN_SIZES.min} to ${PEN_SIZES.max} (the insides a bring leads animals into)`);
  const kept = context.pen?.() ?? null;
  // The owner rule comes first, before any other text: a new pen and a building one need a house of its own; a ready pen is answered whatever the house.
  if (kept?.state !== "ready" && context.ownHouses?.().length === 0) return fail(NO_HOUSE);
  const home = context.home?.() ?? null;
  const status = await context.runtime.status();
  const outOfReach = await penOutOfReach(context, home, status, penWords(kept ?? {}));
  if (home === null || outOfReach !== null) return fail(outOfReach ?? "");
  if (kept !== null) return knownPen(context, kept, home, status.dimension, { ...step, size: step.size });
  if (step.animal !== undefined) {
    const refused = await notAMob(context.runtime, step.animal);
    if (refused !== null) return fail(refused);
  }
  return newPen(context, home, status, { ...step, size: step.size });
}
