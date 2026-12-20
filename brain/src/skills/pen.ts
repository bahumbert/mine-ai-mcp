// pen: build a fenced pen with two gates beside the home from the fences and the gates the bot carries, and free it (plan 2026-12-14-animal-farm-pen a6; two gates plan 2026-12-19 animal-farm-capture-a2 b0). The cull and the bring are in pen-cull.ts and pen-bring.ts.
import { sameDimension } from "../bot-data-sql.ts";
import { PEN_SIZES, penState, planPen, type PenPlan } from "../building/pen.ts";
import { choosePenSite, isFree, penReadBox } from "../building/pen-site.ts";
import type { HomeRecord } from "../mind.ts";
import type { KnownPen } from "../memory.ts";
import { areaKey, type BotRuntime, type CarriedStack, type Position, type ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { carried } from "../gathering/stacks.ts";
import { HOME_LIGHT_RANGE } from "./light-plan.ts";
import { homeOutOfReach } from "./light-zone.ts";
import { PEN_LABEL, cellText, fail, planOf, regionOf, save, sameCell, type PenStep } from "./pen-note.ts";
import { bringPen } from "./pen-bring.ts";
import { cullPen } from "./pen-cull.ts";
import { shutGates, type ShutResult } from "./pen-gates.ts";
import { releaseArea } from "./protect-area.ts";
import { noteArea } from "./protected-areas.ts";

export { PEN_LABEL };
const PEN_REASON = "Keep digging out of my animal pen.";
const NO_HOUSE = "you have no house; a pen is built by a house";
/** The `pen` clause of {@link homeOutOfReach}: what the skill does at the home. */
const PEN_WORKS = "a pen is built close to your home, never elsewhere";

/** The fences and the gate it carries: the member of each game tag it carries the most of (a pen is one kind of fence). */
interface PenParts {
  readonly fence: CarriedStack | null;
  readonly gate: CarriedStack | null;
}

async function carriedParts(runtime: BotRuntime, inventory: readonly CarriedStack[]): Promise<PenParts> {
  const names = [...new Set(inventory.map((stack) => stack.name))];
  const kinds = await runtime.blockKinds(names);
  const most = (tag: string): CarriedStack | null => names
    .filter((name) => kinds[name]?.tags?.includes(tag) === true)
    .map((name) => ({ name, count: carried(inventory, name) }))
    .sort((a, b) => b.count - a.count)[0] ?? null;
  return { fence: most("fences"), gate: most("fence_gates") };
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

/** Frees the pen's region and drops its note; the fences stay where they are. The only way to a new pen. */
async function releasePen(context: SkillContext): Promise<SkillResult> {
  const kept = context.pen?.() ?? null;
  if (kept === null) return fail("you have no pen to release");
  const region = regionOf(await context.runtime.protectedRegions(), kept, context.self);
  if (region !== undefined) {
    const released = await releaseArea(context, region.regionId);
    if (released.status !== "done") return released;
  }
  if (!await save(context, null)) return fail('could not save that your pen is released; send pen do:"release" again');
  return { status: "done", detail: `released your pen at gate ${cellText(kept.gate)}: its fences stay where they are, and you may build another pen` };
}

/** The sizes that fit around the home, read once over the biggest pen's box: a refusal that says which ones, not "try a smaller size". */
async function sizesThatFit(runtime: BotRuntime, home: HomeRecord, regions: readonly ProtectedArea[], self: string | undefined): Promise<number[]> {
  const box = penReadBox(home, PEN_SIZES.max);
  const area = await runtime.blocksIn(box.min, box.max);
  const sizes = Array.from({ length: PEN_SIZES.max - PEN_SIZES.min + 1 }, (_, index) => PEN_SIZES.min + index);
  return sizes.filter((size) => "plan" in choosePenSite(home, size, area, regions, self));
}

/** A pen not made yet: the bill, the site, then its note `building` before anything is protected or placed. */
async function newPen(context: SkillContext, home: HomeRecord, status: { dimension: string; inventory: readonly CarriedStack[] }, size: number): Promise<SkillResult> {
  const { runtime } = context;
  const parts = await carriedParts(runtime, status.inventory);
  // The counts of a new pen (two gates) do not depend on the site: any plan of this size holds them.
  const counts = planPen(home.door, "north", size);
  const bill = shortBill(`a size ${size} pen`, { fences: counts.fences, gates: counts.gates.length }, parts);
  if (bill !== null) return fail(bill);
  const regions = await runtime.protectedRegions();
  const reading = penReadBox(home, size);
  const site = choosePenSite(home, size, await runtime.blocksIn(reading.min, reading.max), regions, context.self);
  if ("refused" in site) {
    const fits = await sizesThatFit(runtime, home, regions, context.self);
    return fail(`size ${size} does not fit here: ${site.refused}; sizes that fit: ${fits.length === 0 ? "none" : fits.join(", ")}`);
  }
  const { plan } = site;
  const pen: KnownPen = { state: "building", box: plan.box, gate: plan.gate, gates: 2, facing: plan.facing, size, dimension: status.dimension, madeAt: new Date().toISOString(), homeDoor: home.door };
  if (!await save(context, pen)) return fail("could not save the note of your pen: nothing was protected or built");
  const built = await finishPen(context, pen, true);
  return built.status === "done" ? shutGate(context, { ...pen, state: "ready" }, built.detail) : built;
}

/** The pen's region: the one it has, else a new one over its box (protected before the first fence, ADR-012). */
async function ensureRegion(context: SkillContext, pen: KnownPen, plan: PenPlan): Promise<{ regionId: number } | { failure: string }> {
  const existing = regionOf(await context.runtime.protectedRegions(), pen, context.self);
  if (existing !== undefined) return { regionId: existing.regionId };
  const protection = await context.runtime.protectRegion({ min: plan.box.min, max: plan.box.max, label: PEN_LABEL, reason: PEN_REASON });
  if (protection.status === "failed") return { failure: `could not protect the site of a size ${pen.size} pen: ${protection.error}` };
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
function foreignText(read: RingRead): string {
  return `${read.foreign.map(({ cell, name }) => `ring cell ${cellText(cell)} holds ${name}`).join("; ")}: break it, or pen do:"release" and build elsewhere`;
}

/**
 * Makes the ring whole in the pen's own region: reads the ring, builds the cells that are gone (never digging another
 * block), reads it again, and only a whole ring with a gate saves the note `ready`. A pen that is stopped, cancelled or
 * crashed in between keeps its `building` note and its region, and the next `pen` step comes here again (a resume).
 */
async function finishPen(context: SkillContext, pen: KnownPen, fresh: boolean, mended: Mended | null = null): Promise<SkillResult> {
  const plan = planOf(pen);
  const region = await ensureRegion(context, pen, plan);
  if ("failure" in region) {
    if (fresh) await save(context, null);
    return fail(region.failure);
  }
  if (context.signal.aborted) return { status: "stopped" };
  const before = await readRing(context.runtime, plan);
  if (before.unread.length > 0) return fail(`the ring of your pen at ${cellText(pen.gate)} is not loaded: go there first`);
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
  return shortBill(`finishing your size ${pen.size} pen`, { fences: todo.length - gates, gates }, parts);
}

/** One `build_structure` of the missing cells, or the result that ends the step (a short bill, a cancel). */
async function buildCells(context: SkillContext, pen: KnownPen, plan: PenPlan, todo: readonly Position[]): Promise<{ error: string } | { result: SkillResult }> {
  const inventory = (await context.runtime.status()).inventory;
  const bill = await ringBill(context.runtime, inventory, pen, plan, todo);
  if (bill !== null) return { result: fail(bill) };
  const parts = await carriedParts(context.runtime, inventory);
  const blocks = ringBlocks(plan, todo, { fence: parts.fence?.name ?? "", gate: parts.gate?.name ?? "" });
  context.progress?.(`building a size ${pen.size} pen at gate ${cellText(pen.gate)}`);
  const built = await context.body.act("build_structure", { blocks, remove_wrong_blocks: false }, `Build the fence ring and gate of my size ${pen.size} pen.`, { signal: context.signal });
  return { error: built.error ?? (built.status === "succeeded" ? "" : `build_structure ${built.status}`) };
}

/** The ring read again after a build: whole is `ready`, a ring with nothing in it gives the region back, anything between stays a `building` pen. */
async function settlePen(context: SkillContext, pen: KnownPen, plan: PenPlan, regionId: number, error: string | null, mended: Mended | null): Promise<SkillResult> {
  const after = await readRing(context.runtime, plan);
  const standing = plan.ring.length - after.missing.length - after.unread.length;
  if (after.foreign.length > 0) return fail(foreignText(after));
  if (after.unread.length > 0) return fail(`the ring of your pen at ${cellText(pen.gate)} is not loaded: go there first`);
  if (after.missing.length === 0) return readyPen(context, pen, regionId, mended);
  if (standing === 0) {
    const given = await releaseArea(context, regionId);
    await save(context, null);
    const cause = error !== null && error !== "" ? error : "build_structure reported success but no fence stands in the ring";
    return fail(`could not build the pen: ${cause}${given.status === "done" ? "; its region is released" : ""}`);
  }
  const why = error === null || error === "" ? "" : ` (${error})`;
  return fail(`the pen is half built: ${standing} of ${plan.ring.length} ring cells stand${why}; send pen build again to finish it`);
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
  return { status: "done", detail: saved ? detail : `${detail}; the note of your pen could not be saved: send pen build again to save it` };
}

/**
 * The pen's gates, each shut from outside it when it reads open or when the bot stands inside its box: one walk to the
 * cell behind the first gate (plan 2026-12-19 animal-farm-capture-a2 b0), then `use_gate` on each gate that reads open.
 * Answer: a gate not read gives `<detail>; the gates were not read`; every gate read shut gives `<detail>; gate shut`. The gates are read again after the
 * walk: a route opens a gate it passes and does not walk back to close it out of reach (`opened-passages.ts`), so the read
 * taken before the walk can be stale for a gate it read shut. A gate that reads shut is left as it is; one not read (`open`
 * absent: unknown, never open) is left as it is and not claimed shut, so "gate shut" is said only when every gate of the pen
 * reads shut after the step.
 */
async function shutGate(context: SkillContext, pen: KnownPen, detail: string): Promise<SkillResult> {
  const shut: ShutResult = await shutGates(context, pen);
  if (shut.kind === "stopped") return { status: "stopped" };
  if (shut.kind === "failed") return fail(shut.text);
  return shut.kind === "shut" ? { status: "done", detail: `${detail}; gate shut` } : { status: "done", detail: `${detail}; the gates were not read` };
}

/**
 * A pen with a note mended: a `building` note, or a ready one whose ring lost fences, is built up again the way a half pen is
 * (the note says `building` while the fences go in, the region is the pen's own); then its gate is shut from outside. A ring
 * cell holding another block is reported and left alone, never dug.
 */
async function mendPen(context: SkillContext, kept: KnownPen): Promise<SkillResult> {
  const { runtime } = context;
  const status = await runtime.status();
  const away = Math.round(Math.hypot(status.position.x - kept.gate.x, status.position.z - kept.gate.z));
  if (away > HOME_LIGHT_RANGE) return fail(`your pen at ${cellText(kept.gate)} is ${away} blocks away: go there first`);
  const plan = planOf(kept);
  const before = await readRing(runtime, plan);
  if (before.unread.length > 0) return fail(`the ring of your pen at ${cellText(kept.gate)} is not loaded: go there first`);
  const todo = before.missing.filter((cell) => !before.foreign.some((other) => sameCell(other.cell, cell)));
  if (kept.state !== "building" && todo.length === 0) {
    if (before.foreign.length > 0) return fail(foreignText(before));
    return shutGate(context, kept, "pen whole");
  }
  // A ready pen's short bill is answered before its note turns `building`: the note stays ready, so the next step is still a mend of a ready pen.
  if (kept.state !== "building") {
    const bill = await ringBill(runtime, status.inventory, kept, plan, todo);
    if (bill !== null) return fail(bill);
  }
  if (kept.state !== "building" && !await save(context, { ...kept, state: "building" })) return fail("could not save the note of your pen: nothing was put back");
  // A resumed build (a `building` note) keeps its "built" answer; only a ready pen whose ring lost cells is reported as mended.
  const gates = todo.filter((cell) => isGateCell(plan, cell)).length;
  const mended: Mended | null = kept.state === "building" ? null : { fences: todo.length - gates, gates };
  const built = await finishPen(context, { ...kept, state: "building" }, false, mended);
  return built.status === "done" ? shutGate(context, kept, built.detail) : built;
}

/** The clause a build of another size gets when the known pen stands: the size the pen keeps and what changes it (`release`). */
function keptSizeClause(keptSize: number): string {
  return `; your pen is size ${keptSize} and build does not change it: pen do:"release" frees it, then build another size`;
}

/** The pen the bot has a note of: answered when it is in another dimension or built for another home; a pen with a note is mended (`mendPen`), whatever its state. One pen only: a note is never replaced by a second one. A `done` answer for another size names the size the pen keeps. */
async function knownPen(context: SkillContext, kept: KnownPen, home: HomeRecord, dimension: string, size: number): Promise<SkillResult> {
  if (!sameDimension(kept.dimension, dimension)) return fail(`your pen at ${cellText(kept.gate)} is in ${kept.dimension}; pen do:"release" frees it`);
  if (!sameCell(kept.homeDoor, home.door)) {
    const away = Math.round(Math.hypot(kept.gate.x - home.door.x, kept.gate.z - home.door.z));
    return fail(`your pen at ${cellText(kept.gate)} is ${away} blocks from your home; pen do:"release" frees it`);
  }
  const answer = await mendPen(context, kept);
  return answer.status === "done" && size !== kept.size ? { ...answer, detail: `${answer.detail}${keptSizeClause(kept.size)}` } : answer;
}

/**
 * Builds a pen by the home like a player: the ring of fences and two gates side by side from what is carried, in its own protected
 * region, with its note kept `building` until the ring is read whole. When to build and how big are the model's choices
 * (Rule #0). A bot with no house of its own builds none (owner rule 2026-12-14); `release` frees the pen it has.
 */
export async function pen(context: SkillContext, step: PenStep): Promise<SkillResult> {
  if (step.do === "release") return releasePen(context);
  if (step.do === "cull") return cullPen(context, step);
  if (step.do === "bring") return bringPen(context, step);
  if (step.size === undefined) return fail(`pen build takes a size, ${PEN_SIZES.min} to ${PEN_SIZES.max}`);
  if (step.size < PEN_SIZES.min || step.size > PEN_SIZES.max) return fail(`pen build takes a size, ${PEN_SIZES.min} to ${PEN_SIZES.max} (the insides a bring leads animals into)`);
  const kept = context.pen?.() ?? null;
  // The owner rule comes first, before any other text: a new pen and a building one need a house of its own; a ready pen is answered whatever the house.
  if (kept?.state !== "ready" && context.ownHouses?.().length === 0) return fail(NO_HOUSE);
  const home = context.home?.() ?? null;
  const status = await context.runtime.status();
  const outOfReach = homeOutOfReach(home, status, PEN_WORKS);
  if (home === null || outOfReach !== null) return fail(outOfReach ?? "");
  if (kept !== null) return knownPen(context, kept, home, status.dimension, step.size);
  return newPen(context, home, status, step.size);
}
