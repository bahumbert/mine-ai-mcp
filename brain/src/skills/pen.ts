// pen: build a fenced pen with one gate beside the home from the fences and the gate the bot carries, and free it (plan 2026-12-14-animal-farm-pen a6).
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { PEN_SIZES, planPen, type PenPlan } from "../building/pen.ts";
import { choosePenSite, isFree, penReadBox } from "../building/pen-site.ts";
import type { HomeRecord } from "../mind.ts";
import type { KnownPen } from "../memory.ts";
import { areaKey, type BotRuntime, type CarriedStack, type Position, type ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { carried } from "../gathering/stacks.ts";
import { homeOutOfReach } from "./light-zone.ts";
import { releaseArea } from "./protect-area.ts";
import { noteArea } from "./protected-areas.ts";

/** The label of the region a pen protects: the monitor and the herd stage find the pen's region by its note, this word tells a person what it is. */
export const PEN_LABEL = "pen";
const PEN_REASON = "Keep digging out of my animal pen.";
const NO_HOUSE = "you have no house; a pen is built by a house";

const fail = (detail: string): SkillResult => ({ status: "failed", detail });
const cellText = ({ x, y, z }: Position): string => `${x} ${y} ${z}`;
const sameCell = (a: Position, b: Position): boolean => a.x === b.x && a.y === b.y && a.z === b.z;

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

/** What a read of the ring found: the cells not holding their fence or gate, the ones of those holding another block, and the cells not read. */
interface RingRead {
  readonly missing: readonly Position[];
  readonly foreign: readonly { readonly cell: Position; readonly name: string }[];
  readonly unread: readonly Position[];
}

async function readRing(runtime: BotRuntime, plan: PenPlan): Promise<RingRead> {
  const area = await runtime.blocksIn(plan.box.min, plan.box.max);
  const missing: Position[] = [];
  const foreign: { cell: Position; name: string }[] = [];
  const unread: Position[] = [];
  for (const cell of plan.ring) {
    const name = area.blocks.get(areaKey(cell.x, cell.y, cell.z));
    const kind = name === undefined ? undefined : area.kinds[name];
    if (name === undefined || kind === undefined || kind.known === false) unread.push(cell);
    else if (kind.tags?.includes(sameCell(cell, plan.gate) ? "fence_gates" : "fences") !== true) {
      missing.push(cell);
      if (!isFree(area, cell)) foreign.push({ cell, name });
    }
  }
  return { missing, foreign, unread };
}

/** The note a `pen` step keeps: false when the save was not seen to succeed. */
async function save(context: SkillContext, pen: KnownPen | null): Promise<boolean> {
  return context.rememberPen === undefined ? false : await context.rememberPen(pen);
}

/**
 * The pen's own region among the protected ones: one of the bot's on the pen's box, the one with the note's id, else
 * (a crash before the id was noted) the one labelled `pen`. An id alone is never enough: region ids are handed out again
 * after a delete, so a stale one may name another region, and `release` would free what it protects.
 */
function regionOf(regions: readonly ProtectedArea[], pen: KnownPen, self: string | undefined): ProtectedArea | undefined {
  const onBox = regions.filter((region) => region.owner === self && sameCell(region.min, pen.box.min) && sameCell(region.max, pen.box.max));
  return onBox.find((region) => region.regionId === pen.regionId) ?? onBox.find((region) => region.label === PEN_LABEL);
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
async function sizesThatFit(runtime: BotRuntime, home: HomeRecord, regions: readonly ProtectedArea[]): Promise<number[]> {
  const box = penReadBox(home, PEN_SIZES.max);
  const area = await runtime.blocksIn(box.min, box.max);
  const sizes = Array.from({ length: PEN_SIZES.max - PEN_SIZES.min + 1 }, (_, index) => PEN_SIZES.min + index);
  return sizes.filter((size) => "plan" in choosePenSite(home, size, area, regions));
}

/** A pen not made yet: the bill, the site, then its note `building` before anything is protected or placed. */
async function newPen(context: SkillContext, home: HomeRecord, status: { dimension: string; inventory: readonly CarriedStack[] }, size: number): Promise<SkillResult> {
  const { runtime } = context;
  const parts = await carriedParts(runtime, status.inventory);
  const bill = shortBill(`a size ${size} pen`, { fences: 4 * size + 3, gates: 1 }, parts);
  if (bill !== null) return fail(bill);
  const regions = await runtime.protectedRegions();
  const reading = penReadBox(home, size);
  const site = choosePenSite(home, size, await runtime.blocksIn(reading.min, reading.max), regions);
  if ("refused" in site) {
    const fits = await sizesThatFit(runtime, home, regions);
    return fail(`size ${size} does not fit here; sizes that fit: ${fits.length === 0 ? "none" : fits.join(", ")}`);
  }
  const { plan } = site;
  const pen: KnownPen = { state: "building", box: plan.box, gate: plan.gate, facing: plan.facing, size, dimension: status.dimension, madeAt: new Date().toISOString(), homeDoor: home.door };
  if (!await save(context, pen)) return fail("could not save the note of your pen: nothing was protected or built");
  return finishPen(context, pen, true);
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
  return missing.map((cell) => sameCell(cell, plan.gate)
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
async function finishPen(context: SkillContext, pen: KnownPen, fresh: boolean): Promise<SkillResult> {
  const plan = planPen(pen.gate, pen.facing, pen.size);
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
  return settlePen(context, pen, plan, region.regionId, outcome?.error ?? null);
}

/** One `build_structure` of the missing cells, or the result that ends the step (a short bill, a cancel). */
async function buildCells(context: SkillContext, pen: KnownPen, plan: PenPlan, todo: readonly Position[]): Promise<{ error: string } | { result: SkillResult }> {
  const parts = await carriedParts(context.runtime, (await context.runtime.status()).inventory);
  const gateMissing = todo.some((cell) => sameCell(cell, plan.gate));
  const bill = shortBill(`finishing your size ${pen.size} pen`, { fences: todo.length - (gateMissing ? 1 : 0), gates: gateMissing ? 1 : 0 }, parts);
  if (bill !== null) return { result: fail(bill) };
  const blocks = ringBlocks(plan, todo, { fence: parts.fence?.name ?? "", gate: parts.gate?.name ?? "" });
  context.progress?.(`building a size ${pen.size} pen at gate ${cellText(pen.gate)}`);
  const built = await context.body.act("build_structure", { blocks, remove_wrong_blocks: false }, `Build the fence ring and gate of my size ${pen.size} pen.`, { signal: context.signal });
  return { error: built.error ?? (built.status === "succeeded" ? "" : `build_structure ${built.status}`) };
}

/** The ring read again after a build: whole is `ready`, a ring with nothing in it gives the region back, anything between stays a `building` pen. */
async function settlePen(context: SkillContext, pen: KnownPen, plan: PenPlan, regionId: number, error: string | null): Promise<SkillResult> {
  const after = await readRing(context.runtime, plan);
  const standing = plan.ring.length - after.missing.length - after.unread.length;
  if (after.foreign.length > 0) return fail(foreignText(after));
  if (after.unread.length > 0) return fail(`the ring of your pen at ${cellText(pen.gate)} is not loaded: go there first`);
  if (after.missing.length === 0) return readyPen(context, pen, regionId);
  if (standing === 0) {
    const given = await releaseArea(context, regionId);
    await save(context, null);
    const cause = error !== null && error !== "" ? error : "build_structure reported success but no fence stands in the ring";
    return fail(`could not build the pen: ${cause}${given.status === "done" ? "; its region is released" : ""}`);
  }
  const why = error === null || error === "" ? "" : ` (${error})`;
  return fail(`the pen is half built: ${standing} of ${plan.ring.length} ring cells stand${why}; send pen build again to finish it`);
}

async function readyPen(context: SkillContext, pen: KnownPen, regionId: number): Promise<SkillResult> {
  const detail = `pen of size ${pen.size} built at gate ${cellText(pen.gate)}`;
  const saved = await save(context, { ...pen, state: "ready", regionId });
  return { status: "done", detail: saved ? detail : `${detail}; the note of your pen could not be saved: send pen build again to save it` };
}

/** The pen the bot has a note of: answered when it is in another dimension or built for another home, a `building` one finished, a ready one named until the mend lands. One pen only: `release` is the way to another. */
async function knownPen(context: SkillContext, kept: KnownPen, home: HomeRecord, dimension: string): Promise<SkillResult> {
  if (!sameDimension(kept.dimension, dimension)) return fail(`your pen at ${cellText(kept.gate)} is in ${kept.dimension}; pen do:"release" frees it`);
  if (!sameCell(kept.homeDoor, home.door)) {
    const away = Math.round(Math.hypot(kept.gate.x - home.door.x, kept.gate.z - home.door.z));
    return fail(`your pen at ${cellText(kept.gate)} is ${away} blocks from your home; pen do:"release" frees it`);
  }
  if (kept.state === "ready") return fail(`you have a pen at ${kept.gate.x} ${kept.gate.z}; pen do:"release" frees it to build another`);
  return finishPen(context, kept, false);
}

/**
 * Builds a pen by the home like a player: the ring of fences and one gate from what is carried, in its own protected
 * region, with its note kept `building` until the ring is read whole. When to build and how big are the model's choices
 * (Rule #0). A bot with no house of its own builds none (owner rule 2026-12-14); `release` frees the pen it has.
 */
export async function pen(context: SkillContext, step: Extract<Step, { skill: "pen" }>): Promise<SkillResult> {
  if (step.do === "release") return releasePen(context);
  if (step.size === undefined) return fail(`pen build takes a size, ${PEN_SIZES.min} to ${PEN_SIZES.max}`);
  const kept = context.pen?.() ?? null;
  // The owner rule comes first, before any other text: a new pen and a building one need a house of its own; a ready pen is answered whatever the house.
  if (kept?.state !== "ready" && context.ownHouses?.().length === 0) return fail(NO_HOUSE);
  const home = context.home?.() ?? null;
  const status = await context.runtime.status();
  const outOfReach = homeOutOfReach(home, status);
  if (home === null || outOfReach !== null) return fail(outOfReach ?? "");
  if (kept !== null) return knownPen(context, kept, home, status.dimension);
  return newPen(context, home, status, step.size);
}
