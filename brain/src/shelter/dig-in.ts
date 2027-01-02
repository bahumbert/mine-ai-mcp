// The shelter flow: walk to a spot, dig the hole, step into it, roof it, wait inside for the day, climb out.
import { sleepMs } from "../wall-timers.ts";
import type { ActOutcome } from "../body.ts";
import { withPeerAreas } from "../protected-areas.ts";
import type { BotRuntime, BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { distanceBetween } from "../skills/positions.ts";
import { DEPTH, describeNoSpot, entryOf, isInHole, readMyHole, shelterBox, shelterSpots, spotCells, type ShelterSpot, type SpotOptions, type SpotSearch } from "./spot.ts";
import { closedAt, holdIfClosed } from "./closed-cell.ts";
import { shelterHealthWords } from "./health-words.ts";
import { foodToEat } from "../agent/food-options.ts";
import { cellOf, finishShelter, heldBelow, isBusy, OWN_PLOTS_OPEN, resumeShelter, retryBusy, roofAfterReturn, roofFromFloor, stopped, timingsOf, withResumes, type Roof, type ShelterAct, type ShelterContext, type ShelterProgress } from "./resume.ts";

export type { ShelterContext, ShelterHole, ShelterTimings } from "./resume.ts";

/**
 * The shelter flow of the skill `dig_shelter`: finds ground where a closed hole can be dug (`shelter/spot.ts`), walks
 * there, digs it three deep, steps into it when the bot's box rests on a neighbour and stays up, roofs it with a carried
 * block that stays put, waits inside for the day, then digs the roof and climbs out.
 *
 * The model calls it as `dig_shelter`; P4-18 owns the night decision. There is no automatic night trigger.
 */

/** The most physics ticks she walks forward to drop into a hole her box rests over (the centre of the cell is at most 0.5 away). */
const STEP_IN_MAX_TICKS = 5;
// Game knowledge: walking is about 0.2 blocks a physics tick once going (Minecraft wiki "Walking": 4.317 blocks a
// second at 20 ticks a second is 0.216), less from rest: scenario `shelter/off-centre-drop-in` measured 0.25 blocks
// for 2 ticks. The ticks to the middle of the cell are rounded up; the box only has to come within 0.2 of the middle.
const WALK_BLOCKS_PER_TICK = 0.2;

export const WHY = "Night is dangerous: I dig in and wait for the day.";

/** What a night already spent before this shelter: its interruptions count toward the resume bound, its wait toward the total. */
export interface ShelterSpent {
  readonly causes: readonly string[];
  readonly waitedMs: number;
}

export interface ShelterOptions {
  /** Minutes to hide when begun by day; a shelter begun at night waits for day. */
  readonly minutes?: number;
  /** Given by the bed shelter when it falls back to this one. */
  readonly spent?: ShelterSpent;
}

/** Where players and the nearest mobs stand, from the status: two bots never share a 1x1 hole. */
function occupantsOf(status: BotSnapshot): readonly Position[] {
  const players = status.players.flatMap((player) => (player.position === null ? [] : [player.position]));
  return [...players, ...status.mobs.flatMap((mob) => (mob.position === undefined ? [] : [mob.position]))];
}

/** Waits until the status shows her feet at `spot.y - depth` (the fall after a dig); false when it does not within the bound. */
async function awaitLanding(context: ShelterContext, spot: ShelterSpot, depth: number): Promise<boolean> {
  const { landingMs, landingPollMs } = timingsOf(context);
  const deadline = performance.now() + landingMs;
  for (;;) {
    if (Math.floor((await context.runtime.status()).position.y) <= spot.y - depth) return true;
    if (context.signal.aborted || performance.now() >= deadline) return false;
    await sleepMs(landingPollMs, context.signal).catch(() => undefined);
  }
}

/**
 * Walks forward onto the middle of the dug cell: a bot whose centre is over the hole but whose box rests on the
 * neighbour does not fall by itself (scenarios `shelter/off-centre-stays-up` and `off-centre-drop-in`). Nothing to do
 * when she is already in the middle of the cell.
 */
async function stepIntoCell(context: ShelterContext, act: ShelterAct, spot: ShelterSpot): Promise<void> {
  const { position } = await context.runtime.status();
  const [toX, toZ] = [spot.x + 0.5 - position.x, spot.z + 0.5 - position.z];
  const ticks = Math.min(STEP_IN_MAX_TICKS, Math.ceil(Math.max(Math.abs(toX), Math.abs(toZ)) / WALK_BLOCKS_PER_TICK));
  if (ticks === 0) return;
  // `look` at a cell takes whole block coordinates (the runtime refuses 0.5), so the heading is given as angles: the
  // yaw mineflayer's `lookAt` computes for a point (`Math.atan2(-dx, -dz)`), level, since only the yaw steers `forward`.
  const looked = await act("raw_action", { operation: "look", yaw: Math.atan2(-toX, -toZ), pitch: 0 });
  // A refused look leaves the heading unknown: walking then could take her anywhere on the surface at night.
  if (context.signal.aborted || looked.status !== "succeeded") return;
  await act("raw_action", { operation: "control", state: "forward", ticks });
}

/**
 * The first cell dug: she drops in, or is walked in once when her box rests on the neighbour; a result when she does
 * not land, with nothing dug below (no hole to wait in yet, so the model is told at once).
 */
async function dropIntoFirstCell(context: ShelterContext, act: ShelterAct, spot: ShelterSpot): Promise<SkillResult | null> {
  if (await awaitLanding(context, spot, 1)) return null;
  if (context.signal.aborted) return stopped;
  await stepIntoCell(context, act, spot);
  if (context.signal.aborted) return stopped;
  if (await awaitLanding(context, spot, 1)) return null;
  if (context.signal.aborted) return stopped;
  const feet = cellOf((await context.runtime.status()).position);
  return { status: "failed", detail: `could not drop into the hole at ${spot.x} ${spot.y - 1} ${spot.z} (feet at ${feet}); go_to a spot a few blocks away and dig in there` };
}

/** A dig not sent because she is held in a closed cell under her hole: a failure, so the flow resumes and holds her. */
const LEFT_THE_HOLE: ActOutcome = { status: "failed", error: "left the hole", code: null, preempted: false };

/**
 * Digs `cell` of her hole, `depth` cells of its shaft dug so far. After the first, not once she is held in a closed cell
 * under it (`heldBelow`), whose roof the cell may be: asked before the dig and again before a busy body's dig is sent
 * again. {@link LEFT_THE_HOLE} then.
 */
export async function digUnlessHeldBelow(context: ShelterContext, act: ShelterAct, hole: { readonly spot: ShelterSpot; readonly depth: number }, cell: Position): Promise<ActOutcome> {
  let held = false;
  const isHeld = async () => (held = hole.depth > 0 && await heldBelow(context, hole.spot, hole.depth));
  if (await isHeld()) return LEFT_THE_HOLE;
  const dug = await act("raw_action", { operation: "dig", x: cell.x, y: cell.y, z: cell.z }, isHeld);
  return held ? LEFT_THE_HOLE : dug;
}

/**
 * Digs down one cell at a time and waits for the fall after each (a cell already open is only waited for). The day
 * coming stops the digging at the depth reached. `landed` is whether she was seen on the lowest cell dug: below the
 * first cell an unseen fall is a late client (`LANDING_MS`), not a reason to leave the hole she is most likely in, so
 * the digging goes on and the roof is skipped.
 */
export async function digIn(context: ShelterContext, act: ShelterAct, spot: ShelterSpot, startDepth: number, reached?: (depth: number) => void): Promise<{ readonly depth: number; readonly landed: boolean; readonly failure?: ActOutcome } | SkillResult> {
  let landed = true;
  for (let depth = startDepth + 1; depth <= DEPTH; depth += 1) {
    if (await context.dayCame()) return { depth: depth - 1, landed };
    if (depth > spot.dug) {
      const dug = await digUnlessHeldBelow(context, act, { spot, depth: depth - 1 }, { x: spot.x, y: spot.y - depth, z: spot.z });
      // A cell that is open is a hole of this depth, whatever comes next (a fall, an order): `reached` keeps it when the digging stops.
      if (dug.status === "succeeded") reached?.(depth);
      if (context.signal.aborted) return stopped;
      if (dug.status !== "succeeded") return { depth: depth - 1, landed, failure: dug };
    } else {
      reached?.(depth);
    }
    if (depth === 1) {
      const unlanded = await dropIntoFirstCell(context, act, spot);
      if (unlanded !== null) return unlanded;
    } else {
      landed = await awaitLanding(context, spot, depth);
      if (context.signal.aborted) return stopped;
    }
  }
  return { depth: DEPTH, landed };
}

export type DayWait = { readonly outcome: "day"; readonly waitedMs: number } | { readonly outcome: "stopped"; readonly waitedMs: number } | { readonly outcome: "left"; readonly now: Position; readonly waitedMs: number };

/**
 * Waits for the day, looking at where she is: `left` when she is no longer in the hole (a death, a reflex, a push);
 * `until` when the caller's own end of the wait holds first (the bed window).
 */
export function waitForDay(context: ShelterContext, spot: ShelterSpot): Promise<DayWait>;
export function waitForDay(context: ShelterContext, spot: ShelterSpot, until: (status: BotSnapshot) => boolean): Promise<DayWait | { readonly outcome: "until"; readonly waitedMs: number }>;
export async function waitForDay(context: ShelterContext, spot: ShelterSpot, until?: (status: BotSnapshot) => boolean): Promise<DayWait | { readonly outcome: "until"; readonly waitedMs: number }> {
  const now = context.now ?? (() => performance.now());
  const started = now();
  for (;;) {
    if (context.signal.aborted) return { outcome: "stopped", waitedMs: now() - started };
    const status = await context.runtime.status();
    if (!isInHole(status.position, spot)) return { outcome: "left", now: status.position, waitedMs: now() - started };
    if (await context.dayCame()) return { outcome: "day", waitedMs: now() - started };
    if (until?.(status) === true) return { outcome: "until", waitedMs: now() - started };
    context.alive?.();
    await sleepMs(timingsOf(context).waitSliceMs, context.signal).catch(() => undefined);
  }
}

/**
 * Why the spot's own cells cannot be trusted, read cell by cell: a waterlogged block (a stair, a slab) fills a wall
 * with water the per-name kinds of the box read cannot see, and an unloaded cell is unknown. Null when they are fine;
 * also null when the read itself failed: the dig's own results then tell what the hole is.
 */
async function cellFlaw(runtime: BotRuntime, spot: ShelterSpot): Promise<"open_walls" | "unknown_cells" | null> {
  const cells = await runtime.cellsAt(spotCells(spot)).catch(() => null);
  if (cells === null) return null;
  if (cells.some((cell) => !cell.loaded)) return "unknown_cells";
  return cells.some((cell) => cell.holdsWater) ? "open_walls" : null;
}

/** Walks to the hole's spot; the error when she could not, null when she stands on it. */
async function walkToSpot(context: ShelterContext, act: ShelterAct, spot: ShelterSpot, heldInstead: () => Promise<boolean>): Promise<string | null> {
  const here = (await context.runtime.status()).position;
  const entry = entryOf(spot);
  if (Math.floor(here.x) === entry.x && Math.floor(here.z) === entry.z && Math.floor(here.y) === entry.y) return null;
  const moved = await act("navigate", { ...entry, range: 0 }, heldInstead);
  return moved.status === "succeeded" ? null : `${moved.error ?? moved.status}`;
}

/**
 * The first candidate she can stand on: one whose cells read clean, then walked to; a failed walk tries the next.
 * A result when none could be (counting the ones dropped by the cell read in the no-spot text) or an order stopped her.
 * `beforeWalk` is asked before each walk out, and once when no spot was reached: a non-null answer ends the search.
 */
export async function reachASpot(context: ShelterContext, act: ShelterAct, search: SpotSearch, beforeWalk?: () => Promise<ShelterSpot | SkillResult | null>): Promise<ShelterSpot | SkillResult> {
  const dropped = { open_walls: 0, unknown_cells: 0 };
  let walked = 0;
  let lastError = "";
  const instead: { found: ShelterSpot | SkillResult | null } = { found: null };
  const isHeld = async () => (instead.found = beforeWalk === undefined ? null : await beforeWalk()) !== null;
  for (const spot of search.spots) {
    const flaw = await cellFlaw(context.runtime, spot);
    if (flaw !== null) { dropped[flaw] += 1; continue; }
    walked += 1;
    if (await isHeld()) return instead.found!;
    const error = await walkToSpot(context, act, spot, isHeld);
    if (context.signal.aborted) return stopped;
    if (instead.found !== null) return instead.found;
    if (error === null) return spot;
    if (await context.dayCame()) return { status: "done", detail: "the shelter time ended before reaching a spot" };
    lastError = error;
  }
  // A closed cell she ended in (a reflex's hide during the last walk) is the shelter, not a failure that sends her out.
  if (await isHeld()) return instead.found!;
  if (walked > 0) return { status: "failed", detail: `could not reach any of ${walked} spots to dig in: ${lastError}; go_to another place and dig in there` };
  // The best spots are neighbours that share cells, so one flawed cell drops them all: say the other columns were not read.
  return { status: "failed", detail: `the ${search.spots.length} best spots each had water or an unloaded cell around their hole (${dropped.open_walls} with water, ${dropped.unknown_cells} unloaded); the other columns were not read: go_to another place and dig in there` };
}

/**
 * The one ground search of the flow, of the bed shelter and of the menu that offers them (`agent/shelter-ground.ts`):
 * they cannot disagree on one world. `areas` are her own; the other bots' areas near her are read here, one read per
 * search, so no caller can miss them: a hole dug inside one is refused by the runtime (plan 2026-11-28-sign-claims-a5 T19).
 */
export async function searchShelter(runtime: Pick<BotRuntime, "blocksIn" | "peerRegions">, status: BotSnapshot, areas: readonly ProtectedArea[], options: SpotOptions = {}): Promise<SpotSearch> {
  const box = shelterBox(status.position, options);
  const everyone = await withPeerAreas(areas, runtime, status.position);
  return shelterSpots(await runtime.blocksIn(box.min, box.max), status.position, everyone, occupantsOf(status), options);
}

/**
 * Find and reach a fresh shelter from the current position. A closed cell she stands in is held before any walk out of it,
 * and when the search finds no spot at all she stays in it (open-topped) rather than fail. A change during a hold (moved
 * out, cell opened) outdates the search: she looks again from where she is; the resume bound ends the repeats.
 */
async function findShelter(context: ShelterContext, act: ShelterAct, progress: Pick<ShelterProgress, "causes" | "waitedMs">): Promise<ShelterSpot | SkillResult> {
  const status = await context.runtime.status();
  // In a walled cell with its top open, its own column is tried first: the one hole that takes no walk out.
  const walled = await closedAt(context.runtime, status.position) !== null;
  const search = await searchShelter(context.runtime, status, context.areas, { ownColumnFirst: walled });
  const hold = async (noSpot: boolean) => {
    const held = await holdIfClosed(context, act, progress, noSpot);
    return held === "changed" ? findShelter(context, act, progress) : held;
  };
  if (search.spots.length === 0) return (await hold(true)) ?? { status: "failed", detail: describeNoSpot(search) };
  return reachASpot(context, act, search, () => hold(false));
}

/**
 * What ends a shelter right after its digging, before any roof: the shelter's time over (while passing open cells, on a
 * busy body, or with nothing dug). Null when the digging leaves a hole to go on with, or a failure to resume from.
 */
export async function endAfterDig(context: ShelterContext, act: ShelterAct, state: ShelterProgress, failure: ActOutcome | undefined, waitedMs: number): Promise<SkillResult | null> {
  if (failure === undefined && state.depth < state.spot.dug && isInHole((await context.runtime.status()).position, state.spot)) {
    state.depth = state.spot.dug;
    return finishShelter(context, act, state, waitedMs);
  }
  if (failure !== undefined && isBusy(failure) && await context.dayCame()) {
    const position = (await context.runtime.status()).position;
    return state.depth > 0 && isInHole(position, state.spot) ? finishShelter(context, act, state, waitedMs) : { status: "done", detail: `the shelter time ended; now at ${cellOf(position)}` };
  }
  return failure === undefined && state.depth === 0 ? { status: "done", detail: "the shelter time ended when I reached the spot: nothing dug" } : null;
}

/**
 * An open hole: one wait slice, then the roof tried again from the floor (`roofFromFloor`: a late fall or a refused place
 * left it open), then the wait for the day as before. The retry comes a slice later: a refused place answers 0.1-0.14 s
 * after the dig (run 54), so an immediate retry would likely be refused too.
 */
async function waitThenRoof(context: ShelterContext, act: ShelterAct, state: ShelterProgress): Promise<DayWait> {
  let slices = 0;
  const slice = await waitForDay(context, state.spot, () => { slices += 1; return slices >= 2; });
  if (slice.outcome !== "until") return slice;
  state.roof = await roofFromFloor(context, act, state);
  if (context.signal.aborted) return { outcome: "stopped", waitedMs: slice.waitedMs };
  if (state.roof.placed) tellHole(context, state, true);
  const rest = await waitForDay(context, state.spot);
  return { ...rest, waitedMs: slice.waitedMs + rest.waitedMs };
}

/** Tells the memory the hole at its current depth: `roofed`, or open; `reported` keeps it from a second call at that depth. */
export function tellHole(context: ShelterContext, state: ShelterProgress, roofed: boolean): void {
  context.onHole?.({ x: state.spot.x, y: state.spot.y, z: state.spot.z, depth: state.depth, roofed });
  state.reported = state.depth;
}

/** A hole left open above depth 0 is told to the memory once, however the shelter ended, so a walk back finds it (`reported` marks it told). */
export function reportOpenHole(context: ShelterContext, state: ShelterProgress): void {
  if (state.depth > 0 && state.roof?.placed !== true && state.reported !== state.depth) tellHole(context, state, false);
}

/** The hostile mobs the health line names: the nearest this many. */
const HOSTILES_NAMED = 3;

/**
 * What is outside now, for the health line of a stay that did not heal her: it is night, and the nearest hostile mobs with
 * their distance in blocks. "" when neither holds (a day with no hostile near).
 */
export function outsideWords(status: Pick<BotSnapshot, "position" | "clock" | "hostiles">): string {
  const night = status.clock?.phase === "night" ? "it is still night outside" : null;
  const near = [...(status.hostiles ?? [])]
    .map((mob) => ({ name: mob.name, blocks: Math.round(distanceBetween(mob.position, status.position)) }))
    .sort((a, b) => a.blocks - b.blocks)
    .slice(0, HOSTILES_NAMED);
  const mobs = near.length === 0 ? null : `hostile mobs near: ${near.map((mob) => `${mob.name} ${mob.blocks} blocks`).join(", ")}`;
  return [night, mobs].filter((words) => words !== null).join("; ");
}

/** Her health, food, the name of the food she eats now (null for none) and what is outside, as the status shows them now; null when the read fails. */
async function healthNow(runtime: BotRuntime): Promise<{ readonly health: number; readonly food: number; readonly carried: string | null; readonly outside: string } | null> {
  const status = await runtime.status().catch(() => null);
  if (status === null) return null;
  return { health: status.health, food: status.food, carried: foodToEat(status)?.name ?? null, outside: outsideWords(status) };
}

/**
 * The health line a done or failed result ends with, when the shelter reached a hole or a closed cell (spec D3): her health
 * before the shelter against now. A failed read, or a result with no hole and no closed cell, leaves the result as it is.
 */
async function withHealthLine(result: SkillResult, healthBefore: number | null, reached: boolean, runtime: BotRuntime): Promise<SkillResult> {
  if (!reached || healthBefore === null || (result.status !== "done" && result.status !== "failed")) return result;
  const now = await healthNow(runtime);
  if (now === null) return result;
  return { ...result, detail: `${result.detail ?? ""}; ${shelterHealthWords(healthBefore, now.health, now.food, now.carried, now.outside)}` };
}

/**
 * The hole the memory holds, when she is on its floor and it is still whole (`readMyHole`; spec 2027-01-01-p5-nights D4):
 * its spot as dug, so the flow searches nothing, with its roof when the roof cell is still solid, and the bed pocket she
 * is in. Null otherwise: the search then goes on.
 */
async function rememberedSpot(context: ShelterContext): Promise<{ readonly spot: ShelterSpot; readonly depth: number; readonly roof: Roof | null } | null> {
  const hole = context.remembered;
  if (hole === null || hole === undefined) return null;
  const mine = await readMyHole(context.runtime, await context.runtime.status(), hole);
  if (mine === null) return null;
  const roof = mine.roof === null ? null : { block: mine.roof, placed: true, words: `in a hole roofed with ${mine.roof}` };
  const spot: ShelterSpot = { x: hole.x, y: hole.y, z: hole.z, support: mine.support, face: mine.face, dug: hole.depth, cost: 0, ...(mine.pocket && { bed: mine.pocket }) };
  return { spot, depth: hole.depth, roof };
}

/** From the bed pocket to the shaft floor, before its roof is checked. A failed walk leaves her in the pocket, which counts as in the hole. */
async function walkIntoShaft(act: ShelterAct, kept: { readonly spot: ShelterSpot; readonly depth: number }): Promise<void> {
  const { spot, depth } = kept;
  if (spot.bed !== undefined) await act("navigate", { x: spot.x, y: spot.y - depth, z: spot.z, range: 0, ...OWN_PLOTS_OPEN });
}

/**
 * Run the shelter stages, retaining the dug depth and interruption causes across resumes; the open hole is told on every
 * exit. `healthBefore` is her health when the shelter began (null when unread): the result says what the stay did for it.
 */
async function runShelter(context: ShelterContext, act: ShelterAct, rawAct: ShelterAct, spent: ShelterSpent, healthBefore: number | null): Promise<SkillResult> {
  const progress = { causes: [...spent.causes], waitedMs: spent.waitedMs };
  const stayed = { reached: false };
  const staying: ShelterContext = { ...context, onStayed: () => { stayed.reached = true; context.onStayed?.(); } };
  const kept = await rememberedSpot(staying);
  if (kept !== null) await walkIntoShaft(act, kept);
  if (context.signal.aborted) return stopped;
  const spot = kept?.spot ?? await findShelter(staying, act, progress);
  if ("status" in spot) return withHealthLine(withResumes(spot, progress.causes), healthBefore, stayed.reached, context.runtime);
  const state: ShelterProgress = { spot, depth: kept?.depth ?? 0, landed: true, roof: kept?.roof ?? null, causes: progress.causes, waitedMs: progress.waitedMs };
  // The finally tells the open hole also when a step throws (N5 of plan T6 review).
  try {
    // A kept hole under full depth is dug on from where it ended.
    const result = await digAndShelter(staying, act, rawAct, state, stayed, kept?.depth === DEPTH);
    return await withHealthLine(result, healthBefore, stayed.reached || state.depth > 0, context.runtime);
  } finally {
    reportOpenHole(context, state);
  }
}

/**
 * The dig, the roof and the wait, resumed until the shelter ends; `state` carries the hole across resumes. `stayed.reached`
 * is set before a search moves on from a hole, so the result of the new spot still says what the first hole did for her.
 * `kept`: the hole is the remembered one at full depth, so its first pass digs nothing (spec 2027-01-01-p5-nights D4.2).
 */
async function digAndShelter(context: ShelterContext, act: ShelterAct, rawAct: ShelterAct, state: ShelterProgress, stayed: { reached: boolean }, kept = false): Promise<SkillResult> {
  let digsNothing = kept;
  for (;;) {
    const dug = digsNothing
      ? { depth: state.depth, landed: state.landed, failure: undefined }
      : await digIn(context, act, state.spot, state.depth, (depth) => { state.depth = depth; });
    digsNothing = false;
    if ("status" in dug) return withResumes(dug, state.causes);
    state.depth = dug.depth; state.landed = dug.landed;
    let cause = dug.failure?.error ?? (dug.failure === undefined ? undefined : dug.failure.status);
    let what = `could not dig the hole at ${state.spot.x} ${state.spot.y - state.depth - 1} ${state.spot.z}`;
    const ended = await endAfterDig(context, rawAct, state, dug.failure, state.waitedMs ?? 0);
    if (ended !== null) return withResumes(ended, state.causes);
    if (cause === undefined) {
      state.roof = await roofAfterReturn(context, rawAct, state);
      if (context.signal.aborted) return stopped;
      tellHole(context, state, state.roof.placed);
      const wait = state.roof.placed ? await waitForDay(context, state.spot) : await waitThenRoof(context, rawAct, state);
      state.waitedMs = (state.waitedMs ?? 0) + wait.waitedMs;
      if (wait.outcome === "stopped") return stopped;
      if (wait.outcome === "day") return withResumes(await finishShelter(context, rawAct, state, state.waitedMs), state.causes);
      cause = `left the hole at ${cellOf(wait.now)}`;
      what = "could not stay in the hole";
    }
    const resumed = await resumeShelter(context, act, state, cause, what);
    if (typeof resumed !== "string") return withResumes(resumed, state.causes);
    if (resumed === "end") {
      const position = (await context.runtime.status()).position;
      const result = isInHole(position, state.spot) ? await finishShelter(context, rawAct, state, state.waitedMs ?? 0) : { status: "done" as const, detail: "the shelter time ended" };
      return withResumes(result, state.causes);
    }
    if (resumed === "search") {
      const found = await findShelter(context, act, state);
      if ("status" in found) return withResumes(found, state.causes);
      reportOpenHole(context, state);
      stayed.reached ||= state.depth > 0;
      state.spot = found; state.depth = 0; state.landed = true; state.roof = null; state.reported = undefined;
    }
  }
}

const REQUEST_WORDS = "; the shelter was ended early for another decision";
const SKIP_WORDS = "; the night was skipped: the clock jumped to day, as when players sleep";
/** Ticks the time of day may move beyond the world age's own step before the step counts as a sleep skip. */
const SKIP_EXCESS_TICKS = 200;

/**
 * The words that say why a shelter ended early, from the status clocks read at its start and its end: a request to end,
 * or a time of day that jumped on while the world age did not (players asleep skip the night). Empty when neither applies
 * or a field is missing.
 */
export function endCauseWords(start: BotSnapshot["clock"], end: BotSnapshot["clock"], onRequest: boolean): string {
  if (onRequest) return REQUEST_WORDS;
  if (start?.timeOfDay === undefined || start.worldAge === undefined || end?.timeOfDay === undefined || end.worldAge === undefined) return "";
  const timeStep = (end.timeOfDay - start.timeOfDay + 24_000) % 24_000;
  return timeStep - (end.worldAge - start.worldAge) > SKIP_EXCESS_TICKS ? SKIP_WORDS : "";
}

/** The status clock, undefined when the status cannot be read. */
async function clockOf(runtime: BotRuntime): Promise<BotSnapshot["clock"]> {
  return (await runtime.status().catch(() => null))?.clock;
}

/** How a shelter's end is watched: the day check, whether an end was asked, and the end words. */
export interface EndWatch {
  /** The day check the flow goes on with: true on a request to end, at the deadline, or when the day came. */
  readonly dayCame: () => Promise<boolean>;
  /** Whether any check found a request to end, taken back since or not. */
  readonly asked: () => boolean;
  /** The words a done result ends with, "" for none; null when the signal aborted during the end read. */
  readonly words: (stay: { readonly byDay: boolean; readonly slept: boolean }) => Promise<string | null>;
}

/**
 * Watches how a shelter ends: its start clock (none when it began by day), each check for a request to end, and the day or
 * the deadline. A request taken back no longer counts as the reason, and a night the bot slept through gets no skip words.
 */
export async function watchEnd(context: ShelterContext, startedByDay: boolean, deadline: number, shouldFinish?: () => boolean): Promise<EndWatch> {
  const startClock = startedByDay ? undefined : await clockOf(context.runtime);
  const now = context.now ?? (() => performance.now());
  let asked = false;
  let endedBy: "request" | "other" | undefined;
  const dayCame = async (): Promise<boolean> => {
    if (shouldFinish?.() === true) { asked = true; endedBy ??= "request"; return true; }
    const over = now() >= deadline || (!startedByDay && await context.dayCame());
    // A request taken back no longer counts: what ends the shelter now is the day or the minutes.
    endedBy = over ? "other" : undefined;
    return over;
  };
  const words = async ({ byDay, slept }: { readonly byDay: boolean; readonly slept: boolean }): Promise<string | null> => {
    let endClock: BotSnapshot["clock"];
    if (!startedByDay) {
      endClock = await clockOf(context.runtime);
      if (context.signal.aborted) return null;
    }
    return endCauseWords(startClock, slept ? undefined : endClock, endedBy === "request" && !byDay);
  };
  return { dayCame, asked: () => asked, words };
}

/** Digs, shelters until the requested end, and climbs out, resuming interruptions within a bound. */
export async function digShelterFlow(context: ShelterContext, options: ShelterOptions = {}, shouldFinish?: () => boolean, onBegun?: (byDay: boolean) => void): Promise<SkillResult> {
  if (context.signal.aborted) return stopped;
  const startedByDay = await context.dayCame();
  if (startedByDay && options.minutes === undefined) return withResumes({ status: "done", detail: "no night here: nothing to shelter from; give minutes to stay in a while" }, []);
  onBegun?.(startedByDay && options.minutes !== undefined);
  const healthBefore = (await healthNow(context.runtime))?.health ?? null;
  const now = context.now ?? (() => performance.now());
  const deadline = !startedByDay || options.minutes === undefined ? Infinity : now() + options.minutes * timingsOf(context).minuteMs;
  const end = await watchEnd(context, startedByDay, deadline, shouldFinish);
  context = { ...context, dayCame: end.dayCame };
  const { body, signal } = context;
  const act: ShelterAct = (tool, input) => body.act(tool, input, WHY, { signal });
  const result = await runShelter(context, retryBusy(context, act), act, options.spent ?? { causes: [], waitedMs: 0 }, healthBefore);
  if (result.status === "stopped") return result;
  const minutesNote = !end.asked() && !startedByDay && options.minutes !== undefined
    ? "; minutes ignored because a shelter begun at night waits for day" : "";
  const words = result.status === "done" ? await end.words({ byDay: false, slept: false }) : "";
  if (words === null) return stopped;
  return minutesNote === "" && words === "" ? result : { ...result, detail: `${result.detail}${minutesNote}${words}` };
}
