// pen: build a fenced pen with two gates beside the home from the fences and the gates the bot carries, and free it (plan 2026-12-14-animal-farm-pen a6; two gates plan 2026-12-19 animal-farm-capture-a2 b0).
import { z } from "zod";
import { leadAnimalsOutcomes, leadAnimalsResultSchema, type LeadAnimalsReceipt } from "#src/actions/lead-animals/contract.js";
import type { Step } from "../actions.ts";
import { PEN_READ_RANGE, type CensusAnswer } from "../agent/pen-census.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { ActOutcome } from "../body.ts";
import { FACING_VECTOR } from "../building/blueprint.ts";
import { PEN_SIZES, penState, planPen, type PenPlan } from "../building/pen.ts";
import { choosePenSite, isFree, penReadBox } from "../building/pen-site.ts";
import type { HomeRecord } from "../mind.ts";
import type { KnownPen, PenCensus } from "../memory.ts";
import { areaKey, type BotRuntime, type CarriedStack, type Position, type ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { carried } from "../gathering/stacks.ts";
import { HOME_LIGHT_RANGE } from "./light-plan.ts";
import { homeOutOfReach } from "./light-zone.ts";
import { navigateInput } from "./positions.ts";
import { releaseArea } from "./protect-area.ts";
import { noteArea } from "./protected-areas.ts";
import { receiptOf, resultOf } from "./single-action.ts";

/** The label of the region a pen protects: the monitor and the herd stage find the pen's region by its note, this word tells a person what it is. */
export const PEN_LABEL = "pen";
const PEN_REASON = "Keep digging out of my animal pen.";
const NO_HOUSE = "you have no house; a pen is built by a house";
/** The most kills one hunt takes: the tool's own bound (`max_kills` 1-64, `src/actions/hunt-mob/contract.ts`); a surplus above it is a second cull. */
const CULL_MAX_KILLS = 64;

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

/** The plan of a note: one gate for a note saved before the two-gate pens (`gates` absent), else the gates it has. */
const planOf = (pen: KnownPen): PenPlan => planPen(pen.gate, pen.facing, pen.size, pen.gates ?? 1);

const isGateCell = (plan: PenPlan, cell: Position): boolean => plan.gates.some((gate) => sameCell(gate, cell));

async function readRing(runtime: BotRuntime, plan: PenPlan): Promise<RingRead> {
  const area = await runtime.blocksIn(plan.box.min, plan.box.max);
  // The gate's `open` is read by `shutGate`, the one step that needs it: the ring read does not read the gate again.
  const state = penState(area, plan, plan.gates.map(() => null));
  const missing = plan.ring.filter((cell) => state.gone.some((gone) => sameCell(gone, cell)) || state.gatesMissing.some((gate) => sameCell(gate, cell)));
  const foreign = missing.flatMap((cell) => (isFree(area, cell) ? [] : [{ cell, name: area.blocks.get(areaKey(cell.x, cell.y, cell.z)) ?? "" }]));
  return { missing, foreign, unread: state.unread };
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
  // The counts of a new pen (two gates) do not depend on the site: any plan of this size holds them.
  const counts = planPen(home.door, "north", size);
  const bill = shortBill(`a size ${size} pen`, { fences: counts.fences, gates: counts.gates.length }, parts);
  if (bill !== null) return fail(bill);
  const regions = await runtime.protectedRegions();
  const reading = penReadBox(home, size);
  const site = choosePenSite(home, size, await runtime.blocksIn(reading.min, reading.max), regions);
  if ("refused" in site) {
    const fits = await sizesThatFit(runtime, home, regions);
    return fail(`size ${size} does not fit here; sizes that fit: ${fits.length === 0 ? "none" : fits.join(", ")}`);
  }
  const { plan } = site;
  const pen: KnownPen = { state: "building", box: plan.box, gate: plan.gate, gates: 2, facing: plan.facing, size, dimension: status.dimension, madeAt: new Date().toISOString(), homeDoor: home.door };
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
 * The pen's gates, each shut from outside it when it reads open: one walk to the cell behind the first gate (plan
 * 2026-12-19 animal-farm-capture-a2 b0), then `use_gate` on each gate that reads open. The gates are read again after the
 * walk: a route opens a gate it passes and does not walk back to close it out of reach (`opened-passages.ts`), so the read
 * taken before the walk can be stale for a gate it read shut. A gate that reads shut is left as it is; one not read (`open`
 * absent: unknown, never open) is left as it is and not claimed shut, so "gate shut" is said only when every gate of the pen
 * reads shut after the step.
 */
async function shutGate(context: SkillContext, pen: KnownPen, detail: string): Promise<SkillResult> {
  const plan = planOf(pen);
  let cells = await context.runtime.cellsAt(plan.gates);
  if (cells.some((cell) => cell?.open === true)) {
    const first = plan.gates[0];
    const [dx, dz] = FACING_VECTOR[pen.facing];
    const outside = { x: first.x - dx, y: first.y, z: first.z - dz };
    const there = await context.body.act("navigate", navigateInput(outside, 0), "Walk out of my pen to shut its gates.", { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
    if (there.status !== "succeeded") return fail(there.error ?? `walking out of your pen ${there.status}`);
    cells = await context.runtime.cellsAt(plan.gates);
  }
  let allShut = true;
  for (const [index, gate] of plan.gates.entries()) {
    const open = cells[index]?.open;
    if (open !== true) {
      if (open !== false) allShut = false;
      continue;
    }
    const shut = await context.body.act("use_gate", { x: gate.x, y: gate.y, z: gate.z, open: false }, "Shut the gate of my pen.", { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
    if (shut.status !== "succeeded") return fail(shut.error ?? `shutting the gate of your pen ${shut.status}`);
  }
  return allShut ? { status: "done", detail: `${detail}; gate shut` } : { status: "done", detail };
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

/** The pen the bot has a note of: answered when it is in another dimension or built for another home; a pen with a note is mended (`mendPen`), whatever its state. One pen only: a note is never replaced by a second one. */
async function knownPen(context: SkillContext, kept: KnownPen, home: HomeRecord, dimension: string): Promise<SkillResult> {
  if (!sameDimension(kept.dimension, dimension)) return fail(`your pen at ${cellText(kept.gate)} is in ${kept.dimension}; pen do:"release" frees it`);
  if (!sameCell(kept.homeDoor, home.door)) {
    const away = Math.round(Math.hypot(kept.gate.x - home.door.x, kept.gate.z - home.door.z));
    return fail(`your pen at ${cellText(kept.gate)} is ${away} blocks from your home; pen do:"release" frees it`);
  }
  return mendPen(context, kept);
}

const NO_PEN = "you have no pen: pen build first";
type PenStep = Extract<Step, { skill: "pen" }>;

/** What a cull's hunt reports of itself (`HuntMobResult.hunt`): the kills it counted and the loose drops it picked up; anything else it said is not read. */
const huntAnswerSchema = z.object({
  hunt: z.object({
    kills: z.number().int().nonnegative().optional(),
    cull: z.object({ gains: z.array(z.object({ item: z.string(), count: z.number() })).optional(), end: z.string().nullable().optional() }).optional(),
  }).optional(),
});

/** The grown and the young of one kind in a census; a kind not in it has none of either. */
function herdOf(census: PenCensus, animal: string): { adults: number; young: number } {
  const kind = census.animals.find((entry) => entry.name === animal);
  return { adults: kind?.adults ?? 0, young: kind?.young ?? 0 };
}

/** The refusal a read of the pen that gave no census stands for, in the spec's words: the pen not loaded and a failed read are told the same (the failure is in the agent's log). */
function unreadText(answer: CensusAnswer): string {
  return answer.kind === "no_pen" ? NO_PEN : "your pen is not in view now: go within 32 blocks of it";
}

/** The pen note when the pen is in the bot's dimension and its gate within the pen's read range, else the refusal that tells the bot to build or go there (the cull and the bring ask the pen first). */
async function penInReach(context: SkillContext): Promise<KnownPen | SkillResult> {
  const kept = context.pen?.() ?? null;
  const status = await context.runtime.status();
  if (kept === null || !sameDimension(kept.dimension, status.dimension)) return fail(NO_PEN);
  const away = Math.hypot(status.position.x - kept.gate.x, status.position.z - kept.gate.z);
  if (away > PEN_READ_RANGE) return fail(`your pen is ${Math.round(away)} blocks away (gate ${cellText(kept.gate)}): go there first`);
  return kept;
}

/** What a cull stands on once its pen is found: the kind and the number to keep, the pen's own region, a census read at once and the reader for the one after the hunt. */
interface Cull {
  readonly animal: string;
  readonly keep: number;
  readonly regionId: number;
  readonly census: PenCensus;
  readonly read: () => Promise<CensusAnswer>;
}

/** The pen a cull is made in, or the refusal when the pen is not there, too far, has no region of its own or cannot be read; `keep` is asked after the pen, as `bring` asks its pen first. */
async function cullPlace(context: SkillContext, step: PenStep): Promise<Cull | SkillResult> {
  const kept = await penInReach(context);
  if ("status" in kept) return kept;
  if (step.animal === undefined) return fail('cull needs "animal": which kind to cull');
  if (step.keep === undefined) return fail(`cull needs "keep": how many grown ${step.animal} to leave`);
  const region = regionOf(await context.runtime.protectedRegions(), kept, context.self);
  if (region === undefined) return fail("your pen has no protected region of its own: pen build mends it first");
  const read = context.penCensus;
  if (read === undefined) return fail("your pen cannot be read here");
  const answer = await read();
  if (answer.kind !== "census") return fail(unreadText(answer));
  return { animal: step.animal, keep: step.keep, regionId: region.regionId, census: answer.census, read };
}

/** What stands in the pen after a hunt, in words: the grown and young of the kind, or that they could not be counted (never a count the read did not give). */
function leftText(after: CensusAnswer, animal: string): string {
  if (after.kind !== "census") return "the animals left could not be counted";
  const { adults, young } = herdOf(after.census, animal);
  return `${adults} grown and ${young} young left`;
}

/** The answer of a cull's hunt: its kills (its own count, else the grown ones the census lost), its loose drops, and what is left; the hunt's error leads a failed one. */
function cullAnswer(cull: Cull, hunt: ActOutcome, after: CensusAnswer): SkillResult {
  const answered = huntAnswerSchema.safeParse(hunt.result ?? {});
  const kills = answered.data?.hunt?.kills ?? (after.kind === "census" ? Math.max(0, herdOf(cull.census, cull.animal).adults - herdOf(after.census, cull.animal).adults) : null);
  const left = leftText(after, cull.animal);
  if (hunt.status !== "succeeded") return fail(`${hunt.error ?? `collect_mob_drop ${hunt.status}`}; ${kills === null ? "" : `${kills} killed; `}${left}`);
  const gains = answered.data?.hunt?.cull?.gains ?? [];
  // The hunt ends done with its kills when the inventory fills (`cull.end` `inventory_full`): the grown ones above the keep are still there, and why.
  const full = answered.data?.hunt?.cull?.end === "inventory_full" ? "; your inventory is full, which ended the hunt: make room, then cull again" : "";
  return { status: "done", detail: `culled ${kills === null ? "" : `${kills} `}${cull.animal}, got ${gains.length === 0 ? "nothing" : gains.map((gain) => `${gain.count} ${gain.item}`).join(", ")}${full}; ${left}` };
}

/**
 * Kills the grown animals of one kind in the pen beyond `keep`, the model's number: a census read at once says how many
 * stand grown, then one hunt of that kind in the pen's own region (`max_kills` the surplus, at most 64, `keep_adults` the
 * floor the runtime counts again before each attack; young are never quarry). It answers from a census read after the hunt.
 */
async function cullPen(context: SkillContext, step: PenStep): Promise<SkillResult> {
  const cull = await cullPlace(context, step);
  if ("status" in cull) return cull;
  if (context.signal.aborted) return { status: "stopped" };
  const grown = herdOf(cull.census, cull.animal).adults;
  if (grown - cull.keep <= 0) return { status: "done", detail: `you have ${grown} grown ${cull.animal} in your pen; keep ${cull.keep} leaves none to cull` };
  context.progress?.(`culling my ${cull.animal} in the pen down to ${cull.keep}`);
  const input = { mob_name: cull.animal, region_id: cull.regionId, max_kills: Math.min(grown - cull.keep, CULL_MAX_KILLS), keep_adults: cull.keep };
  const hunt = await context.body.act("collect_mob_drop", input, `Cull my grown ${cull.animal} in my pen down to ${cull.keep}.`, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  return cullAnswer(cull, hunt, await cull.read());
}

/** The cell in the middle of the pen's inside, at its floor (an even side takes the lower of its two middle cells): where `lead_animals` leads the followers to. */
function insideCentre({ inside }: PenPlan): Position {
  return { x: Math.floor((inside.min.x + inside.max.x) / 2), y: inside.min.y, z: Math.floor((inside.min.z + inside.max.z) / 2) };
}

/** What a bring ended with, as facts: the runtime's own done line, the followers inside and outside the pen, and what the gates read at the end. */
function broughtText(receipt: LeadAnimalsReceipt): string {
  const outside = Math.max(0, receipt.followed - receipt.inside);
  const gates = receipt.gateOpen === true ? "a gate of your pen reads open" : receipt.gateOpen === false ? "the gates read shut" : "the gates were not read";
  const where = { x: Math.floor(receipt.at.x), y: Math.floor(receipt.at.y), z: Math.floor(receipt.at.z) };
  return `${leadAnimalsOutcomes.done(receipt.animal, receipt.followed, where, receipt.lost)}; ${receipt.inside} inside your pen${outside > 0 ? `, ${outside} outside` : ""}, ${gates}`;
}

/**
 * Leads the animals of one kind near the bot into its pen (`lead_animals`, plan 2026-12-14-animal-farm-capture b6): the
 * pen's inside centre, its gates and its inside as the box. The runtime's refusals (a pen too small or too large, none near,
 * no food) pass through as the step's failure text. A done call keeps its counts on the note as `lastBrought`: the note as it
 * stands after the call (a census read meanwhile stays), never the one the step started with.
 */
async function bringPen(context: SkillContext, step: PenStep): Promise<SkillResult> {
  const kept = await penInReach(context);
  if ("status" in kept) return kept;
  if (step.animal === undefined) return fail('bring needs "animal": which kind to lead into your pen');
  if (kept.state !== "ready") return fail(`your pen at ${cellText(kept.gate)} is still being built: pen build finishes it`);
  if (context.signal.aborted) return { status: "stopped" };
  const plan = planOf(kept);
  context.progress?.(`leading my ${step.animal} into the pen`);
  const outcome = await context.body.act("lead_animals", { animal: step.animal, to: insideCentre(plan), gates: plan.gates, box: plan.inside }, `Lead the ${step.animal} near me into my pen.`, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  if (outcome.status !== "succeeded") return resultOf("lead_animals", outcome, "");
  const receipt = receiptOf(leadAnimalsResultSchema, outcome.result);
  if (receipt === null) return { status: "done", detail: `led ${step.animal}; the runtime gave no counts` };
  const detail = broughtText(receipt);
  const now = context.pen?.() ?? null;
  if (now === null) return { status: "done", detail };
  const brought = { animal: step.animal, inside: receipt.inside, lost: receipt.lost, at: new Date().toISOString() };
  return { status: "done", detail: await save(context, { ...now, lastBrought: brought }) ? detail : `${detail}; the note of your pen could not be saved` };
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
