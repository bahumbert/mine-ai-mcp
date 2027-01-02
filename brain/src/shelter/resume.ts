// Shelter progress, roofing and the bounded return and climb after an interruption.
import { sleepMs } from "../wall-timers.ts";
import type { ActOutcome, Body } from "../body.ts";
import type { OwedItem } from "../relations/items.ts";
import type { BotRuntime, Position, ProtectedArea } from "../runtime-client.ts";
import type { ExitThreat } from "../runtime-exit-threats.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { closedAt, holdIfClosed } from "./closed-cell.ts";
import { carriedRoof, cellOf, MAX_RESUMES, stopped, timingsOf, type ShelterTimings } from "./flow-basics.ts";
import { DEPTH, isInHole, isInPocket, isInShaft, type ShelterSpot } from "./spot.ts";

export { cellOf, stopped, timingsOf, type ShelterTimings };

// Unmeasured against evade distances; the live shelter run records them (plan T6).
const RETURN_RADIUS = 8;

/** The hole as the memory and the monitor know it: the surface cell it is dug from, how deep, and whether it is roofed. */
export interface ShelterHole {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly depth: number;
  readonly roofed: boolean;
  /** The dimension it was dug in; a hole saved before the record held it has none (`isInHoleDimension`). */
  readonly dimension?: string;
}

export interface ShelterContext {
  readonly runtime: BotRuntime;
  readonly body: Body;
  readonly signal: AbortSignal;
  readonly areas: readonly ProtectedArea[];
  /** True once the night is over (or there is no night where she is). */
  readonly dayCame: () => Promise<boolean>;
  /** Carried blocks the objective needs: never the roof. */
  readonly needed?: ReadonlySet<string>;
  /** My side of the agreed trades not yet given: a kind an open trade owes whole is never the roof (the caller passes `SkillContext.owed`). */
  readonly owed?: () => readonly OwedItem[];
  /** Told what her own dug doorway gives back (the caller passes `SkillContext.dugBack`). */
  readonly dugBack?: SkillContext["dugBack"];
  /** The small home's shut-in found a door in the doorway: the home is hung, to be written so. */
  readonly onDoorFound?: () => void;
  /** Called while she waits, so a watchdog sees the step is alive (plan T3b). */
  readonly alive?: () => void;
  /** Called when she holds the closed cell she stands in (`holdIfClosed`): the caller words the result as a stay, not a dig. */
  readonly onStayed?: () => void;
  /** Called with the hole at each depth the dig reaches, and as it is roofed or left open: once per depth, never a second time. */
  readonly onHole?: (hole: ShelterHole) => void;
  /** The hole the memory holds for this bot (the caller passes `SkillContext.shelter()`): a dig_shelter that finds her in it whole (`readMyHole`) uses it. */
  readonly remembered?: ShelterHole | null;
  /** The waits' lengths; a test seam, the constants by default. */
  readonly timings?: Partial<ShelterTimings>;
  /** Monotonic clock for the shelter deadline; injectable for deterministic tests. */
  readonly now?: () => number;
  /** Told true when a shelter begins inside another step (the bed shelter) and false when it ends, however it ends. */
  readonly shelterPhase?: (on: boolean) => void;
}

/** `heldInstead`: asked before a busy body's call is sent again; true drops it, the busy refusal returned (`retryBusy`). */
export type ShelterAct = (tool: "navigate" | "raw_action" | "sleep" | "pick_up_items" | "equip", input: Record<string, unknown>, heldInstead?: () => Promise<boolean>) => Promise<ActOutcome>;
/** Whether the runtime refused because a reflex still holds the body. */
export const isBusy = (outcome: ActOutcome) => outcome.status === "refused" && outcome.code === "ACTION_BUSY";

/** The roof of the hole: the carried block chosen, whether the server placed it, and how the final text says it. */
export interface Roof {
  readonly block: string | null;
  readonly placed: boolean;
  readonly words: string;
}

/** The roof of a hole whose roof retry placed none. */
export const NOT_PLACED: Roof = { block: null, placed: false, words: "in an open hole (the roof was not placed)" };

/** The roof of a hole the shelter left before any roof was tried (the day came, or the time ended, first). */
const ENDED_BEFORE_ROOF: Roof = { block: null, placed: false, words: "in an open hole (the shelter ended before the roof was on)" };

/** What the model can do from inside the hole. */
const leaveHint = (spot: ShelterSpot) => `go_to a spot on the surface nearby (${spot.x} ${spot.y} ${spot.z}) to get out`;

/** The field that lets a walk cross her own plot's digs: a route refuses them otherwise, and the hole may reach its lowest row. */
export const OWN_PLOTS_OPEN = { open_own_plots: true } as const;

/**
 * The walk's `open_own_plots` field (spec s9 SF2): sent only by a walk that starts inside the hole, its shaft down to the
 * floor (`isInShaft`) or a spot's bed pocket (a remembered `ShelterHole` has a depth and no pocket); a walk that starts
 * outside it, below it, or with no hole sends none, so it never digs under the yard.
 */
export function holeWalkField(position: Position, hole: ShelterHole | ShelterSpot | null | undefined): { readonly open_own_plots?: true } {
  if (hole === null || hole === undefined) return {};
  const inside = "support" in hole
    ? isInShaft(position, hole, DEPTH) || isInPocket(position, hole)
    : isInShaft(position, hole, hole.depth);
  return inside ? OWN_PLOTS_OPEN : {};
}

export interface ShelterProgress {
  spot: ShelterSpot;
  depth: number;
  landed: boolean;
  roof: Roof | null;
  readonly causes: string[];
  /** The depth last told to the memory through `onHole` for this spot; a hole is told once per depth. */
  reported?: number;
  /** The minutes waited so far in the shelter, the closed-cell hold's included (`holdIfClosed`). */
  waitedMs?: number;
}

/** Her feet stand in the hole's column, from its floor up to the surface cell: in the hole or on its roof (not one column aside). */
function inHoleColumn(position: Position, spot: ShelterSpot, depth: number): boolean {
  return depth > 0 && Math.floor(position.x) === spot.x && Math.floor(position.z) === spot.z && Math.floor(position.y) >= spot.y - depth && Math.floor(position.y) <= spot.y;
}

/** Places the carried block against the support, only when she was seen on the floor of the full-depth hole. */
async function roofHole(context: ShelterContext, act: ShelterAct, spot: ShelterSpot, dug: { readonly depth: number; readonly landed: boolean }): Promise<Roof> {
  const open = (why: string): Roof => ({ block: null, placed: false, words: `in an open hole (${why})` });
  if (dug.depth < DEPTH || !dug.landed) return open("the roof was not placed");
  const block = await carriedRoof(context);
  if (block === null) return open("no carried block that stays put");
  const { support, face } = spot;
  const placed = await act("raw_action", { operation: "place", block_name: block, x: support.x, y: support.y, z: support.z, face });
  return placed.status === "succeeded" ? { block, placed: true, words: `in a hole roofed with ${block}` } : { ...open("the roof was not placed"), block };
}

/** A threat at the way out as the model reads it: `creeper 3 blocks`. */
export function mobWords({ name, distance }: ExitThreat): string {
  const blocks = Math.round(distance);
  return `${name} ${blocks} ${blocks === 1 ? "block" : "blocks"}`;
}

/** The step that keeps her in her hole. */
export const SHELTER_STAY = `To stay: {"skill":"dig_shelter","minutes":<1-15>}.`;

/** The way out's threats in the words a step's detail gives: `creeper 3 blocks from the way out (0 64 0)`, in the order given. */
export function wayOutWords(threats: readonly ExitThreat[], spot: ShelterSpot): string {
  return threats.map((threat) => `${mobWords(threat)} from the way out (${spot.x} ${spot.y} ${spot.z})`).join(", ");
}

/**
 * Her own look before she opens the roof or walks out of the hole: a hostile mob that would reach the way out keeps the
 * hole shut (spec 2027-01-01-p5-nights D4). A clear or failed read walks out as before; a stop during the read stops.
 */
async function lookAtExit(context: ShelterContext, state: ShelterProgress, roof: Roof, waitedMs: number): Promise<{ readonly roofStill: boolean; readonly result: SkillResult } | null> {
  const { spot, depth } = state;
  const position = (await context.runtime.status()).position;
  if (!isInHole(position, spot)) return null;
  // A failed read is `[]` in the runtime (it opens as before); a body stop rejects here and the flow stops.
  const threats = await context.runtime.exitThreats({ x: spot.x, y: spot.y, z: spot.z });
  if (context.signal.aborted) return { roofStill: roof.placed, result: stopped };
  if (threats.length === 0) return null;
  const where = wayOutWords(threats, spot);
  const stay = `${SHELTER_STAY} To leave: go_to a spot away from it. Or fight it.`;
  if (roof.placed) {
    const floor = `${spot.x} ${spot.y - depth} ${spot.z}`;
    return { roofStill: true, result: { status: "done", keptShut: true, sendAgain: true, detail: `sheltered ${roof.words} at ${floor} for ${Math.round(waitedMs / 60_000)} min; I did not open it: ${where}. ${stay}` } };
  }
  // The open roof is as it is: the memory is told so, once for this depth.
  context.onHole?.({ x: spot.x, y: spot.y, z: spot.z, depth, roofed: false });
  state.reported = depth;
  return { roofStill: false, result: { status: "done", keptShut: true, sendAgain: true, detail: `my hole is open above me: ${where}. ${stay}` } };
}

/** Digs the roof when there is one, walks out; `done` only when the walk succeeded. */
async function climbOut(context: ShelterContext, act: ShelterAct, state: ShelterProgress, roof: Roof, waitedMs: number): Promise<{ readonly result: SkillResult; readonly roofStill: boolean }> {
  const kept = await lookAtExit(context, state, roof, waitedMs);
  if (kept !== null) return kept;
  const { spot, depth } = state;
  const opened = roof.placed ? await act("raw_action", { operation: "dig", x: spot.x, y: spot.y - 1, z: spot.z }) : null;
  const roofStill = opened !== null && opened.status !== "succeeded";
  // Her own plot refuses a route's digs, and the hole may reach its lowest row: the climb asks for it open, so it goes up.
  const out = opened !== null && isBusy(opened) ? opened : await act("navigate", { x: spot.x, y: spot.y, z: spot.z, range: 1, ...OWN_PLOTS_OPEN });
  const floor = `${spot.x} ${spot.y - depth} ${spot.z}`;
  if (out.status !== "succeeded") {
    const roofWords = roofStill ? "; its roof is still on" : "";
    const position = (await context.runtime.status()).position;
    const where = isInHole(position, spot) ? "I am still in my hole" : "I could not climb out";
    return { roofStill, result: { status: "failed", detail: `sheltered but ${where}: feet at ${cellOf(position)}${roofWords}: ${out.error ?? out.status}; ${leaveHint(spot)}` } };
  }
  return { roofStill, result: { status: "done", detail: `sheltered ${roof.words} at ${floor} for ${Math.round(waitedMs / 60_000)} min; climbed out` } };
}

/** Retry a busy body without treating the refusal as an interruption. */
export function retryBusy(context: ShelterContext, act: ShelterAct): ShelterAct {
  return async (tool, input, heldInstead) => {
    for (;;) {
      if (context.signal.aborted) return { status: "cancelled", error: "stopped", code: null, preempted: false };
      const result = await act(tool, input);
      if (!isBusy(result)) return result;
      if (await context.dayCame()) return result;
      context.alive?.();
      await sleepMs(timingsOf(context).waitSliceMs, context.signal).catch(() => undefined);
      if (await context.dayCame()) return result;
      // The reflex that held the body may have closed a shell around her (its hide): the caller takes over, no resend.
      if (await heldInstead?.()) return result;
    }
  };
}

/**
 * Her feet are where her shelter dug: the shaft down to the depth reached (or to the cells already open, when deeper), or
 * the bed pocket. Narrower than `isInHole`, which takes any depth under the surface cell.
 */
export function inDugShaft(position: Position, spot: ShelterSpot, depth: number): boolean {
  return isInShaft(position, spot, Math.max(depth, spot.dug)) || isInPocket(position, spot);
}

/**
 * She stands in a closed cell that is not of her hole as dug (a reflex's hide under it): it is the shelter now, so no dig
 * or walk may open it.
 */
export async function heldBelow(context: ShelterContext, spot: ShelterSpot, depth: number): Promise<boolean> {
  const { position } = await context.runtime.status();
  return !inDugShaft(position, spot, depth) && await closedAt(context.runtime, position) !== null;
}

/** The hold at a return, asked again after each change from where she is then; never from her hole as dug. */
async function holdAwayFromHole(context: ShelterContext, act: ShelterAct, state: ShelterProgress): Promise<SkillResult | null> {
  for (;;) {
    if (inDugShaft((await context.runtime.status()).position, state.spot, state.depth)) return null;
    const held = await holdIfClosed(context, act, state);
    if (held !== "changed") return held;
  }
}

type ResumeResult = "returned" | "search" | "end" | SkillResult;

/** What to do once the resumes are spent, from where she is: out of the hole, stay in a walled cell, else dig elsewhere. */
async function giveUpHint(context: ShelterContext, spot: ShelterSpot, position: Position, depth: number): Promise<string> {
  if (inDugShaft(position, spot, depth)) return leaveHint(spot);
  if (await closedAt(context.runtime, position) !== null) return "you are in a walled cell here: call dig_shelter again, do not walk out";
  return isInHole(position, spot) ? leaveHint(spot) : "go_to another place and dig in there";
}

/** One way back after an interruption: a closed cell held elsewhere, a new search from too far, or the walk to the floor reached. */
async function returnToHole(context: ShelterContext, act: ShelterAct, state: ShelterProgress): Promise<ResumeResult | { readonly failed: string }> {
  const hold: { result: SkillResult | null } = { result: null };
  const isHeld = async () => (hold.result = await holdAwayFromHole(context, act, state)) !== null;
  if (await isHeld()) return hold.result!;
  const { position } = await context.runtime.status();
  const { spot, depth } = state;
  if (Math.hypot(position.x - (spot.x + 0.5), position.y - spot.y, position.z - (spot.z + 0.5)) > RETURN_RADIUS) return "search";
  const target = { x: spot.x, y: spot.y - depth, z: spot.z, range: 0 };
  if (Math.floor(position.x) === target.x && Math.floor(position.y) === target.y && Math.floor(position.z) === target.z) return "returned";
  if (context.signal.aborted) return stopped;
  const walk = inHoleColumn(position, spot, depth) ? OWN_PLOTS_OPEN : holeWalkField(position, spot);
  // A busy walk is not sent again after a hold that ended the shelter or saw her moved: distance and field are read anew.
  const causes = state.causes.length;
  const moved = await act("navigate", { ...target, ...walk }, async () => await isHeld() || state.causes.length > causes);
  if (context.signal.aborted) return stopped;
  if (hold.result !== null) return hold.result;
  if (state.causes.length > causes) return returnToHole(context, act, state);
  return moved.status === "succeeded" ? "returned" : { failed: moved.error ?? moved.status };
}

/** Count interruptions, return to the reached floor, or search again after a distant displacement. */
export async function resumeShelter(context: ShelterContext, act: ShelterAct, state: ShelterProgress, cause: string, what: string): Promise<ResumeResult> {
  for (;;) {
    if (context.signal.aborted) return stopped;
    if (state.causes.length >= MAX_RESUMES) {
      const { position } = await context.runtime.status();
      const hint = await giveUpHint(context, state.spot, position, state.depth);
      return { status: "failed", detail: `${what}: ${cause}; gave up after ${MAX_RESUMES} resumes; now at ${cellOf(position)}; ${hint}` };
    }
    state.causes.push(cause.slice(0, 80));
    if (await context.dayCame()) return "end";
    const next = await returnToHole(context, act, state);
    if (typeof next === "string" || !("failed" in next)) return next;
    if (await context.dayCame()) return "end";
    what = "could not return to the hole"; cause = next.failed;
  }
}

/** Replace a missing roof after a return, preserving a roof that remains in place. */
export async function roofAfterReturn(context: ShelterContext, act: ShelterAct, state: ShelterProgress): Promise<Roof> {
  if (state.roof !== null && state.roof.placed) {
    const cell = (await context.runtime.cellsAt([{ x: state.spot.x, y: state.spot.y - 1, z: state.spot.z }]).catch(() => []))[0];
    if (cell === undefined || !cell.loaded) return state.roof;
    const kind = (await context.runtime.blockKinds([cell.name]))[cell.name];
    if (kind?.solid !== false) return state.roof;
  }
  return roofHole(context, act, state.spot, state);
}

/**
 * The roof tried again once she is seen on the shaft floor: a late fall (`LANDING_MS`) or a refused place left it open.
 * A failed step to the floor changes nothing: the step before the sleep tries again and owns the resume.
 */
export async function roofFromFloor(context: ShelterContext, act: ShelterAct, state: ShelterProgress): Promise<Roof> {
  const unchanged = state.roof ?? NOT_PLACED;
  if (state.roof?.placed === true || state.depth < DEPTH) return unchanged;
  if (context.signal.aborted || await context.dayCame()) return unchanged;
  // Held in a closed cell under the hole: no walk back up to its floor, sent once or again after a busy body.
  const isHeld = () => heldBelow(context, state.spot, state.depth);
  if (await isHeld()) return unchanged;
  const floor = { x: state.spot.x, y: state.spot.y - state.depth, z: state.spot.z };
  const isOnFloor = async () => cellOf((await context.runtime.status()).position) === cellOf(floor);
  if (!await isOnFloor()) {
    const moved = await act("navigate", { ...floor, range: 0 }, isHeld);
    if (moved.status !== "succeeded" || !await isOnFloor()) return unchanged;
  }
  state.landed = true;
  return roofAfterReturn(context, act, state);
}

/** Retry a failed climb once, preserving the first failure's roof and next-step detail. */
export async function finishShelter(context: ShelterContext, act: ShelterAct, state: ShelterProgress, waitedMs: number): Promise<SkillResult> {
  const roof = state.roof ?? ENDED_BEFORE_ROOF;
  let climbError = "climb failed";
  let busy = false;
  const recordClimb: ShelterAct = async (tool, input) => {
    const result = await act(tool, input);
    if (isBusy(result)) busy = true;
    if ((tool === "navigate" || busy) && result.status !== "succeeded") climbError = result.error ?? result.status;
    return result;
  };
  const first = await climbOut(context, recordClimb, state, roof, waitedMs);
  if (context.signal.aborted) return stopped;
  if (first.result.status !== "failed") return first.result;
  const position = (await context.runtime.status()).position;
  if (busy) return isInHole(position, state.spot) ? first.result : { status: "done", detail: `the shelter time ended; now at ${cellOf(position)}` };
  if (state.causes.length >= MAX_RESUMES) {
    return { status: "failed", detail: `${first.result.detail}; gave up after ${MAX_RESUMES} resumes; now at ${cellOf(position)}` };
  }
  state.causes.push(climbError.slice(0, 80));
  if (!isInHole(position, state.spot)) return { status: "done", detail: `the shelter time ended; now at ${cellOf(position)}` };
  context.alive?.();
  await sleepMs(timingsOf(context).waitSliceMs, context.signal).catch(() => undefined);
  if (context.signal.aborted) return stopped;
  const second = await climbOut(context, act, state, { ...roof, placed: first.roofStill }, waitedMs);
  if (context.signal.aborted) return stopped;
  return second.result;
}

/** Append the bounded resume history to every completed result. */
export function withResumes(result: SkillResult, causes: readonly string[]): SkillResult {
  if (result.status === "stopped") return result;
  return { ...result, detail: `${result.detail ?? ""}; resumes: ${causes.length}${causes.length ? ` (${causes.join("; ")})` : ""}` };
}
