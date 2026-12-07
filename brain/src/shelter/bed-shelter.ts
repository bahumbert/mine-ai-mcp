// The night shelter with a bed: a hole with a two-cell bed pocket beside it, one night slept there, then the climb out.
import { sleepResultSchema, type SleepEvidence } from "#src/actions/sleep/contract.js";
import { bedtimeActive } from "../agent/situations.ts";
import type { ActOutcome } from "../body.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { digIn, digShelterFlow, endAfterDig, reachASpot, searchShelter, waitForDay, WHY, type DayWait, type ShelterSpent } from "./dig-in.ts";
import { cellOf, finishShelter, isBusy, resumeShelter, retryBusy, roofAfterReturn, stopped, withResumes, type ShelterAct, type ShelterContext, type ShelterProgress } from "./resume.ts";
import { DEPTH, describeNoSpot, isInHole, pocketCells, type ShelterSpot } from "./spot.ts";

/**
 * What the night's one `sleep` call answered: whether it reached the morning, what the model is told, and where the
 * runtime says the bed is and what its take-back did.
 */
interface BedNight {
  readonly morning: boolean;
  readonly words: string;
  readonly bedPosition?: SleepEvidence["bedPosition"];
  readonly bedTakeBack?: SleepEvidence["bedTakeBack"];
}

interface BedProgress extends ShelterProgress {
  /** Null until the night's `sleep` call answered. */
  night: BedNight | null;
  /** Set once the pocket's digs are over: a later pass never digs there again, where the bed may stand. */
  pocketDug: boolean;
  waitedMs: number;
}

/** The two ways to submit: `act` waits out a busy body, `rawAct` does not. */
interface BedActs {
  readonly act: ShelterAct;
  readonly rawAct: ShelterAct;
}

/** Why a round of the shelter must be resumed. */
interface Interruption {
  readonly cause: string;
  readonly what: string;
}

/** No column holds a bed pocket: the plain shelter instead, the bed still carried, on what this night already spent. */
async function plainShelter(context: ShelterContext, spent: ShelterSpent, shouldFinish: (() => boolean) | undefined): Promise<SkillResult> {
  let dug = false;
  const onHole: ShelterContext["onHole"] = (hole) => { dug = true; context.onHole?.(hole); };
  const result = await digShelterFlow({ ...context, onHole }, { spent }, shouldFinish);
  if (result.status === "stopped") return result;
  return { ...result, detail: `no room for a bed beside a hole here: ${dug ? "dug" : "tried"} a plain shelter; ${result.detail}` };
}

/** A spot with a bed pocket, walked to; else the whole result: the plain shelter's, or why there is no ground at all. */
async function findBedShelter(context: ShelterContext, act: ShelterAct, spent: ShelterSpent, shouldFinish: (() => boolean) | undefined): Promise<ShelterSpot | SkillResult> {
  const status = await context.runtime.status();
  const search = await searchShelter(context.runtime, status, context.areas, { bed: true });
  if (search.spots.length > 0) {
    const reached = await reachASpot(context, act, search);
    return "status" in reached ? withResumes(reached, spent.causes) : reached;
  }
  const plain = await searchShelter(context.runtime, status, context.areas);
  if (plain.spots.length > 0) return plainShelter(context, spent, shouldFinish);
  return withResumes({ status: "failed", detail: `no ground for a shelter with a bed: ${describeNoSpot(search)}` }, spent.causes);
}

/**
 * The cells to dig: not those read as open, nor a bed (the game's `beds` tag) left standing by an earlier night.
 * `unread` when the read failed: all of them then, and each dig's result tells what the cell is.
 */
async function cellsToDig(runtime: BotRuntime, cells: readonly Position[]): Promise<{ readonly cells: readonly Position[]; readonly unread: boolean }> {
  const read = await runtime.cellsAt(cells).catch(() => null);
  const kinds = read === null ? null : await runtime.blockKinds(read.map((cell) => cell.name)).catch(() => null);
  if (read === null || kinds === null) return { cells, unread: true };
  const isLeft = (index: number) => {
    const kind = read[index]?.loaded === true ? kinds[read[index].name] : undefined;
    return kind?.solid === false || kind?.tags?.includes("beds") === true;
  };
  return { cells: cells.filter((_, index) => !isLeft(index)), unread: false };
}

/** Digs the bed pocket from the shaft until done or the day comes; the cell and outcome of a dig that failed. */
async function digPocket(context: ShelterContext, act: ShelterAct, spot: ShelterSpot): Promise<{ readonly cell: Position; readonly outcome: ActOutcome } | null> {
  const { cells, unread } = await cellsToDig(context.runtime, pocketCells(spot));
  for (const cell of cells) {
    if (context.signal.aborted || await context.dayCame()) return null;
    const outcome = await act("raw_action", { operation: "dig", x: cell.x, y: cell.y, z: cell.z });
    // An unread cell whose block did not change was most likely open already (`raw-action.ts` fails a dig of air).
    const alreadyOpen = unread && outcome.code === "RAW_DIG_NOT_OBSERVED";
    if (outcome.status !== "succeeded" && !alreadyOpen) return { cell, outcome };
  }
  return null;
}

/** The night's words from the `sleep` outcome; the morning only when the runtime's result says so. */
function nightOf(outcome: ActOutcome): BedNight {
  const sleep = sleepResultSchema.safeParse(outcome.result).data?.sleep;
  const morning = outcome.status === "succeeded" && sleep?.morning === true;
  const words = outcome.error ?? sleep?.observation ?? `sleep ${outcome.status}`;
  return { morning, words, bedPosition: sleep?.bedPosition, bedTakeBack: sleep?.bedTakeBack };
}

/**
 * Steps onto the shaft floor (a bot in a pocket cell blocks every bed footprint) and sleeps once. An interruption when
 * the step failed; null when the shelter ended before a sleep (the day, a cooperative exit, a body busy until then).
 */
async function sleepFromFloor(context: ShelterContext, act: ShelterAct, spot: ShelterSpot): Promise<BedNight | Interruption | null> {
  const floor = { x: spot.x, y: spot.y - DEPTH, z: spot.z };
  if (cellOf((await context.runtime.status()).position) !== cellOf(floor)) {
    const moved = await act("navigate", { ...floor, range: 0 });
    if (await context.dayCame()) return null;
    if (moved.status !== "succeeded") return { cause: moved.error ?? moved.status, what: "could not step to the shaft floor" };
  }
  const outcome = await act("sleep", {});
  // `retryBusy` gives a busy refusal back only once the shelter is over.
  return isBusy(outcome) ? null : nightOf(outcome);
}

/** What the model reads about the bed, before the words of the climb. */
function bedWords(state: BedProgress): string {
  const floor = `${state.spot.x} ${state.spot.y - state.depth} ${state.spot.z}`;
  if (state.night?.morning === true) return `slept in my bed in a shelter at ${floor}: ${state.night.words}`;
  return `sheltered at ${floor}; the bed: ${state.night?.words ?? "not used, the shelter ended before I slept"}`;
}

/** Climbs out and tells what became of the bed. */
async function finishBed(context: ShelterContext, rawAct: ShelterAct, state: BedProgress): Promise<SkillResult> {
  const words = bedWords(state);
  const result = await finishShelter(context, rawAct, state, state.waitedMs);
  return result.status === "stopped" ? result : { ...result, detail: `${words}; ${result.detail}` };
}

/** What a wait in the hole that ended on a stop, the day or a push means for the shelter. */
async function waitEnded(context: ShelterContext, rawAct: ShelterAct, state: BedProgress, wait: DayWait): Promise<SkillResult | Interruption> {
  if (wait.outcome === "stopped") return stopped;
  if (wait.outcome === "day") return finishBed(context, rawAct, state);
  return { cause: `left the hole at ${cellOf(wait.now)}`, what: "could not stay in the hole" };
}

/** The night's one sleep, its time counted as time sheltered; what {@link sleepFromFloor} answered. */
async function sleepOnce(context: ShelterContext, act: ShelterAct, state: BedProgress): Promise<BedNight | Interruption | null> {
  const now = context.now ?? (() => performance.now());
  const started = now();
  const slept = await sleepFromFloor(context, act, state.spot);
  if (slept === null || "cause" in slept) return slept;
  state.night = slept;
  state.waitedMs += now() - started;
  return slept;
}

/** Waits in the hole for the bed window, sleeps once, and waits out what is left of the night. */
async function stayTheNight(context: ShelterContext, { act, rawAct }: BedActs, state: BedProgress): Promise<SkillResult | Interruption> {
  if (state.night === null) {
    const wait = await waitForDay(context, state.spot, bedtimeActive);
    state.waitedMs += wait.waitedMs;
    if (wait.outcome !== "until") return waitEnded(context, rawAct, state, wait);
    const slept = await sleepOnce(context, act, state);
    if (context.signal.aborted) return stopped;
    if (slept !== null && "cause" in slept) return slept;
    if (slept === null || slept.morning) return finishBed(context, rawAct, state);
  }
  const wait = await waitForDay(context, state.spot);
  state.waitedMs += wait.waitedMs;
  return waitEnded(context, rawAct, state, wait);
}

/** One pass from the depth reached: the shaft, its roof, then the pocket under cover, then the night. */
async function shelterRound(context: ShelterContext, acts: BedActs, state: BedProgress): Promise<SkillResult | Interruption> {
  const { act, rawAct } = acts;
  const dug = await digIn(context, act, state.spot, state.depth);
  if ("status" in dug) return dug;
  state.depth = dug.depth; state.landed = dug.landed;
  const ended = await endAfterDig(context, rawAct, state, dug.failure, state.waitedMs);
  if (ended !== null) return ended;
  if (dug.failure !== undefined) return { cause: dug.failure.error ?? dug.failure.status, what: `could not dig the hole at ${state.spot.x} ${state.spot.y - state.depth - 1} ${state.spot.z}` };
  state.roof = await roofAfterReturn(context, rawAct, state);
  if (context.signal.aborted) return stopped;
  context.onHole?.({ x: state.spot.x, y: state.spot.y, z: state.spot.z, depth: state.depth, roofed: state.roof.placed });
  const stuck = state.pocketDug ? null : await digPocket(context, act, state.spot);
  if (context.signal.aborted) return stopped;
  if (stuck === null) {
    state.pocketDug = true;
    return stayTheNight(context, acts, state);
  }
  if (isBusy(stuck.outcome) && await context.dayCame()) return finishBed(context, rawAct, state);
  return { cause: stuck.outcome.error ?? stuck.outcome.status, what: `could not dig the bed pocket at ${cellOf(stuck.cell)}` };
}

/** Runs the shelter's rounds, retaining the dug depth, the night's answer and the interruption causes across resumes. */
async function runBedShelter(context: ShelterContext, acts: BedActs, shouldFinish: (() => boolean) | undefined): Promise<SkillResult> {
  const spot = await findBedShelter(context, acts.act, { causes: [], waitedMs: 0 }, shouldFinish);
  if ("status" in spot) return spot;
  const state: BedProgress = { spot, depth: 0, landed: true, roof: null, causes: [], night: null, pocketDug: false, waitedMs: 0 };
  for (;;) {
    const round = await shelterRound(context, acts, state);
    if ("status" in round) return withResumes(round, state.causes);
    const resumed = await resumeShelter(context, acts.act, state, round.cause, round.what);
    if (typeof resumed !== "string") return withResumes(resumed, state.causes);
    if (resumed === "end") {
      const inHole = isInHole((await context.runtime.status()).position, state.spot);
      const result = inHole ? await finishBed(context, acts.rawAct, state) : { status: "done" as const, detail: "the shelter time ended" };
      return withResumes(result, state.causes);
    }
    if (resumed === "search") {
      const next = await findBedShelter(context, acts.act, state, shouldFinish);
      if ("status" in next) return next;
      state.spot = next; state.depth = 0; state.landed = true; state.roof = null; state.pocketDug = false;
    }
  }
}

/**
 * Digs a hole with a bed pocket, roofs it, sleeps there once the bed window opens and climbs out by day; where no pocket
 * fits, the plain night shelter. `shouldFinish` asks for a cooperative end: no further sleep call, she climbs out.
 * `context.dayCame` is the end of the shelter's night (the evening is still night).
 */
export async function bedShelterFlow(context: ShelterContext, shouldFinish?: () => boolean): Promise<SkillResult> {
  context.shelterPhase?.(true);
  try {
    if (context.signal.aborted) return stopped;
    const own: ShelterContext = { ...context, dayCame: async () => shouldFinish?.() === true || await context.dayCame() };
    if (await own.dayCame()) return withResumes({ status: "done", detail: "no night here: nothing to shelter from" }, []);
    const rawAct: ShelterAct = (tool, input) => own.body.act(tool, input, WHY, { signal: own.signal });
    return await runBedShelter(own, { act: retryBusy(own, rawAct), rawAct }, shouldFinish);
  } finally {
    context.shelterPhase?.(false);
  }
}
