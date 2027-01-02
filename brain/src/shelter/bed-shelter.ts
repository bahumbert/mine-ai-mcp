// The night shelter with a bed: a hole with a two-cell bed pocket beside it, one night slept there, then the climb out.
import { sleepResultSchema } from "#src/actions/sleep/contract.js";
import { bedtimeActive } from "../agent/situations.ts";
import type { ActOutcome } from "../body.ts";
import type { BlockKind, BotRuntime, Position } from "../runtime-client.ts";
import type { BotSnapshot } from "../runtime-status.ts";
import type { SkillResult } from "../skills.ts";
import { bedRetry, MOB_REFUSAL_CODE, SECOND_TRY, type MobRefusal, type RetryTally } from "./bed-retry.ts";
import { digIn, digShelterFlow, digUnlessHeldBelow, endAfterDig, reachASpot, reportOpenHole, searchShelter, tellHole, waitForDay, WHY, type DayWait, type ShelterSpent } from "./dig-in.ts";
import { cellOf, finishShelter, heldBelow, isBusy, resumeShelter, retryBusy, roofAfterReturn, roofFromFloor, stopped, withResumes, type ShelterAct, type ShelterContext, type ShelterProgress } from "./resume.ts";
import { closedAt } from "./closed-cell.ts";
import { DEPTH, describeNoSpot, isInHole, MAX_CANDIDATES, pocketCells, SEARCH_RADIUS, type ShelterSpot, type SpotSearch } from "./spot.ts";

/** What a `sleep` call told: whether it reached the morning, and what the model is told. */
interface BedNight {
  readonly morning: boolean;
  readonly words: string;
  /** The morning came from a `sleep` sent again after a refusal for mobs. */
  readonly secondTry?: boolean;
}

interface BedProgress extends ShelterProgress {
  /** Null until the night's `sleep` call answered (a cut call is no answer: she sleeps again). */
  night: BedNight | null;
  /** A `sleep` refused for mobs, with no later call answered or cut: `night` stays null. */
  mobRefusal: MobRefusal | null;
  readonly retries: RetryTally;
  /** The words of the last `sleep` call that was cut before it answered. */
  cut: string | null;
  /** Whether a `sleep` call was sent from this hole: from then on a bed may stand there. */
  sleepSent: boolean;
  /** The bed's cell, as a `sleep` answer or a read of the pocket showed it. */
  bed: Position | null;
  /** A `sleep` answer said the bed no longer stands: taken back, or gone. */
  bedGone: boolean;
  /** Set once the pocket's digs are over: a later pass never digs there again, where the bed may stand. */
  pocketDug: boolean;
  /** The bed window came with the roof not placed, so no `sleep` was sent; false again once a roof is on. */
  openPocket: boolean;
  waitedMs: number;
  /** Whether a cooperative end is asked: the night may still be on, so no further `sleep` call. */
  readonly finishAsked: () => boolean;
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
  let stayed = false;
  // Dug only when the hole is roofed or reaches the full depth: a hole left open part way is "tried".
  const onHole: ShelterContext["onHole"] = (hole) => { if (hole.roofed || hole.depth === DEPTH) dug = true; context.onHole?.(hole); };
  // A closed cell she already stood in and held is used, not tried (D2); a hole dug after it is told as dug.
  const onStayed = () => { stayed = true; context.onStayed?.(); };
  const result = await digShelterFlow({ ...context, onHole, onStayed }, { spent }, shouldFinish);
  if (result.status === "stopped") return result;
  const unDug = stayed ? "used the closed cell I stood in" : "tried a plain shelter";
  const how = dug ? "dug a plain shelter" : unDug;
  return { ...result, detail: `no room for a bed beside a hole here: ${how}; ${result.detail}` };
}

/** The patches beside the bot's own, as offsets in patches: east, west, south, north. */
const BESIDE = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/** The bed search of the patches beside the bot's own, each spot's cost counting the walk from where the bot stands. */
async function searchBeside(context: ShelterContext, status: BotSnapshot, own: SpotSearch): Promise<SpotSearch> {
  const { position } = status;
  const spots: ShelterSpot[] = [];
  for (const [dx, dz] of BESIDE) {
    const centre = { ...position, x: position.x + dx * (2 * SEARCH_RADIUS + 1), z: position.z + dz * (2 * SEARCH_RADIUS + 1) };
    const found = await searchShelter(context.runtime, { ...status, position: centre }, context.areas, { bed: true, walkFrom: position });
    spots.push(...found.spots);
  }
  spots.sort((a, b) => a.cost - b.cost);
  return { ...own, spots: spots.slice(0, MAX_CANDIDATES) };
}

/**
 * A spot with a bed pocket in a patch beside the bot's own, walked to. Null when none is reached, a walk was cut (a
 * reflex took the body: no more tries), or the bot stands in a closed cell, which the plain shelter then holds; a
 * result when the walk ended in a stop or the day.
 */
async function reachBeside(context: ShelterContext, act: ShelterAct, search: SpotSearch): Promise<ShelterSpot | SkillResult | null> {
  let cut = false;
  const watched: ShelterAct = async (tool, input, heldInstead) => {
    const outcome = await act(tool, input, heldInstead);
    cut ||= outcome.preempted || outcome.status === "cancelled";
    return outcome;
  };
  const inClosedCell = async () => await closedAt(context.runtime, (await context.runtime.status()).position) !== null;
  const gaveUp: SkillResult = { status: "failed", detail: "no walk to a bed spot" };
  const reached = await reachASpot(context, watched, search, async () => (cut || await inClosedCell() ? gaveUp : null));
  return "status" in reached && reached.status === "failed" ? null : reached;
}

/**
 * A spot with a bed pocket, walked to: in the bot's own patch, else in one beside it. Else the whole result: the plain
 * shelter's, or why there is no ground at all.
 */
async function findBedShelter(context: ShelterContext, act: ShelterAct, spent: ShelterSpent, shouldFinish: (() => boolean) | undefined): Promise<ShelterSpot | SkillResult> {
  const status = await context.runtime.status();
  const search = await searchShelter(context.runtime, status, context.areas, { bed: true });
  if (search.spots.length > 0) {
    const reached = await reachASpot(context, act, search);
    return "status" in reached ? withResumes(reached, spent.causes) : reached;
  }
  const beside = await searchBeside(context, status, search);
  if (beside.spots.length > 0) {
    const reached = await reachBeside(context, act, beside);
    if (reached !== null) return "status" in reached ? withResumes(reached, spent.causes) : reached;
  }
  // From where the walks, if any, left the bot.
  const plain = await searchShelter(context.runtime, beside.spots.length > 0 ? await context.runtime.status() : status, context.areas);
  if (plain.spots.length > 0) return plainShelter(context, spent, shouldFinish);
  return withResumes({ status: "failed", detail: `no ground for a shelter with a bed: ${describeNoSpot(search, "sleep")}` }, spent.causes);
}

/** The kind of the block in each cell, undefined where unloaded; null when the read failed. */
async function kindsAt(runtime: BotRuntime, cells: readonly Position[]): Promise<readonly (BlockKind | undefined)[] | null> {
  const read = await runtime.cellsAt(cells).catch(() => null);
  const kinds = read === null ? null : await runtime.blockKinds(read.map((cell) => cell.name)).catch(() => null);
  if (read === null || kinds === null) return null;
  return read.map((cell) => (cell.loaded ? kinds[cell.name] : undefined));
}

/** The game's `beds` tag. */
const isBed = (kind: BlockKind | undefined) => kind?.tags?.includes("beds") === true;

/**
 * The cells to dig: not those read as open, nor a bed left standing by an earlier night.
 * `unread` when the read failed: all of them then, and each dig's result tells what the cell is.
 */
async function cellsToDig(runtime: BotRuntime, cells: readonly Position[]): Promise<{ readonly cells: readonly Position[]; readonly unread: boolean }> {
  const kinds = await kindsAt(runtime, cells);
  if (kinds === null) return { cells, unread: true };
  return { cells: cells.filter((_, index) => kinds[index]?.solid !== false && !isBed(kinds[index])), unread: false };
}

/** Digs the bed pocket from the shaft until done or the day comes; the cell and outcome of a dig that failed. */
async function digPocket(context: ShelterContext, act: ShelterAct, spot: ShelterSpot): Promise<{ readonly cell: Position; readonly outcome: ActOutcome } | null> {
  const { cells, unread } = await cellsToDig(context.runtime, pocketCells(spot));
  for (const cell of cells) {
    if (context.signal.aborted || await context.dayCame()) return null;
    const outcome = await digUnlessHeldBelow(context, act, { spot, depth: DEPTH }, cell);
    // An unread cell whose block did not change was most likely open already (`raw-action.ts` fails a dig of air).
    const alreadyOpen = unread && outcome.code === "RAW_DIG_NOT_OBSERVED";
    if (outcome.status !== "succeeded" && !alreadyOpen) return { cell, outcome };
  }
  return null;
}

/**
 * The refusals that answer the night's `sleep` (spec 2026-12-07-l4b-shelter-bed D4): she waits for day, but for a
 * refusal for mobs, tried again once they are gone (`bed-retry.ts`). Any other failure of the call is an interruption.
 */
const REFUSALS: ReadonlySet<string> = new Set(["BED_HOSTILES_NEARBY", "BED_SLEEP_REJECTED", "BED_NO_SAFE_ZONE", "BED_PLACEMENT_FAILED"]);

export const isAnswer = ({ status, code }: ActOutcome) =>
  status === "succeeded" || status === "partial" || (status === "failed" && REFUSALS.has(code ?? ""));

/** What a `sleep` call told of the night: the morning only when the runtime's result says so, and its words. */
export function nightOf(outcome: ActOutcome) {
  const sleep = sleepResultSchema.safeParse(outcome.result).data?.sleep;
  const morning = outcome.status === "succeeded" && sleep?.morning === true;
  return { sleep, morning, words: outcome.error ?? sleep?.observation ?? `sleep ${outcome.status}` };
}

/** Records what a `sleep` call told of the bed. */
function noteSleep(state: BedProgress, outcome: ActOutcome): BedNight {
  const { sleep, morning, words } = nightOf(outcome);
  state.sleepSent = true;
  state.bed = sleep?.bedPosition ?? state.bed;
  const takeBack = sleep?.bedTakeBack?.outcome;
  state.bedGone ||= takeBack === "taken" || takeBack === "gone";
  return { morning, words };
}

/** A bed a `sleep` from this hole left. `seen` false: the call was cut and the pocket cannot be read, so it may stand. */
interface LeftBed {
  readonly at: Position;
  readonly seen: boolean;
}

/**
 * Looks for the bed a `sleep` from this hole left standing, and remembers the cell it saw: the cell an answer named, or
 * a pocket cell read as a bed when the call was cut. A cell that cannot be read keeps what is known; null when no bed.
 */
async function lookForBed(context: ShelterContext, state: BedProgress): Promise<LeftBed | null> {
  if (!state.sleepSent || state.bedGone) return null;
  const cells = state.bed === null ? pocketCells(state.spot) : [state.bed];
  const kinds = await kindsAt(context.runtime, cells);
  const found = cells.find((_, index) => isBed(kinds?.[index]));
  const unread = kinds === null || kinds.includes(undefined);
  state.bed = found ?? state.bed;
  if (state.bed !== null) return found !== undefined || unread ? { at: state.bed, seen: true } : null;
  // An answer that names no bed placed none; only a cut call can have placed one unsaid.
  return state.night === null && state.mobRefusal === null && unread ? { at: cells[0]!, seen: false } : null;
}

const bedClause = ({ at, seen }: LeftBed) => (seen ? `the bed stays at ${cellOf(at)}` : `a bed may stand at ${cellOf(at)}`);
const bedNextStep = ({ seen }: LeftBed) => (seen ? "go back and call sleep by day to take it back" : "the pocket could not be read: go back and look");

/** Tells the hole as its roof step left it; a roof that is on closes the pocket. */
function noteHole(context: ShelterContext, state: BedProgress): void {
  const roofed = state.roof?.placed === true;
  if (roofed) state.openPocket = false;
  tellHole(context, state, roofed);
}

/** Tries a missing roof again from the shaft floor, and tells the hole anew only when that put it on. */
async function roofAgain(context: ShelterContext, act: ShelterAct, state: BedProgress): Promise<void> {
  const wasPlaced = state.roof?.placed === true;
  state.roof = await roofFromFloor(context, act, state);
  if (!wasPlaced && state.roof.placed) noteHole(context, state);
}

/**
 * Steps onto the shaft floor (a bot in a pocket cell blocks every bed footprint) and sleeps once, in a roofed hole only:
 * `open` when the roof is still not placed, and no call is sent. An interruption when the step failed or the call was
 * cut; null when the shelter ended before a sleep (the day, a cooperative exit, a body busy until then).
 */
async function sleepFromFloor(context: ShelterContext, act: ShelterAct, state: BedProgress): Promise<BedNight | Interruption | "open" | null> {
  const floor = { x: state.spot.x, y: state.spot.y - DEPTH, z: state.spot.z };
  // Held in a closed cell under the hole: no walk down to its floor and no bed there, sent once or again after a busy
  // body; the resume holds her.
  const heldInCell: Interruption = { cause: "left the shaft floor", what: "could not sleep in my bed" };
  let held = false;
  const isHeld = async () => (held = await heldBelow(context, state.spot, DEPTH));
  if (await isHeld()) return heldInCell;
  if (cellOf((await context.runtime.status()).position) !== cellOf(floor)) {
    const moved = await act("navigate", { ...floor, range: 0 }, isHeld);
    if (await context.dayCame()) return null;
    if (held) return heldInCell;
    if (moved.status !== "succeeded") return { cause: moved.error ?? moved.status, what: "could not step to the shaft floor" };
  }
  await roofAgain(context, act, state);
  // A stop, the day or a cooperative end is never told as an open pocket.
  if (context.signal.aborted || await context.dayCame()) return null;
  if (state.roof?.placed !== true) {
    state.openPocket = true;
    return "open";
  }
  // A busy body at the roof try is waited out, and the reflex may have moved her off the floor read above.
  const { position } = await context.runtime.status();
  if (cellOf(position) !== cellOf(floor)) return { cause: `left the shaft floor, now at ${cellOf(position)}`, what: "could not sleep in my bed" };
  // The call may place a new bed where an earlier one was taken back.
  state.bedGone = false;
  state.mobRefusal?.retry.sent();
  const outcome = await act("sleep", {}, isHeld);
  if (held) return heldInCell;
  // `retryBusy` gives a busy refusal back otherwise only once the shelter is over.
  if (isBusy(outcome)) return null;
  const night = noteSleep(state, outcome);
  const refusal = state.mobRefusal;
  state.mobRefusal = null;
  if (outcome.code === MOB_REFUSAL_CODE) {
    state.mobRefusal = { words: night.words, retry: refusal?.retry ?? bedRetry(state.bed ?? pocketCells(state.spot)[0]!, state.retries) };
    return night;
  }
  if (isAnswer(outcome)) {
    state.night = { ...night, secondTry: refusal !== null };
    return state.night;
  }
  state.cut = night.words;
  return { cause: night.words, what: "could not sleep in my bed" };
}

/** What became of the night's sleep: the answer, else the cut call, else why none was sent (`unsent`). */
const sleepWords = (state: BedProgress, unsent: string) => state.night?.words ?? state.mobRefusal?.words ?? (state.cut === null ? unsent : `sleep interrupted (${state.cut})`);

/** What the model reads about the bed, before the words of the climb. */
function bedWords(state: BedProgress): string {
  const floor = `${state.spot.x} ${state.spot.y - state.depth} ${state.spot.z}`;
  if (state.night?.morning === true) return `slept in my bed${state.night.secondTry === true ? SECOND_TRY : ""} in a shelter at ${floor}: ${state.night.words}`;
  const unsent = state.openPocket
    ? "not used: no sleep call, a carried bed is placed only in a closed pocket and this hole is open"
    : "not used, the shelter ended before I slept";
  return `sheltered at ${floor}; the bed: ${sleepWords(state, unsent)}`;
}

/** By day, from the hole, one `sleep` beside the bed still standing (the runtime takes it back); its words, else null. */
async function sleepByDay(context: ShelterContext, rawAct: ShelterAct, state: BedProgress): Promise<string | null> {
  if ((await lookForBed(context, state))?.seen !== true) return null;
  if (!isInHole((await context.runtime.status()).position, state.spot)) return null;
  if (context.signal.aborted || state.finishAsked()) return null;
  return noteSleep(state, await rawAct("sleep", {})).words;
}

/** Calls `sleep` by day when a bed was left standing, climbs out and tells what became of the bed. */
async function finishBed(context: ShelterContext, rawAct: ShelterAct, state: BedProgress): Promise<SkillResult> {
  const night = bedWords(state);
  const byDay = await sleepByDay(context, rawAct, state);
  if (context.signal.aborted) return stopped;
  const result = await finishShelter(context, rawAct, state, state.waitedMs);
  const words = byDay === null ? night : `${night}; by day: ${byDay}`;
  return result.status === "stopped" ? result : { ...result, detail: `${words}; ${result.detail}` };
}

/** What a wait in the hole that ended on a stop, the day or a push means for the shelter. */
async function waitEnded(context: ShelterContext, rawAct: ShelterAct, state: BedProgress, wait: DayWait): Promise<SkillResult | Interruption> {
  if (wait.outcome === "stopped") return stopped;
  if (wait.outcome === "day") return finishBed(context, rawAct, state);
  return { cause: `left the hole at ${cellOf(wait.now)}`, what: "could not stay in the hole" };
}

/** The night's sleep, its time counted as time sheltered; what {@link sleepFromFloor} answered. */
async function sleepOnce(context: ShelterContext, act: ShelterAct, state: BedProgress): ReturnType<typeof sleepFromFloor> {
  const now = context.now ?? (() => performance.now());
  const started = now();
  const slept = await sleepFromFloor(context, act, state);
  state.waitedMs += now() - started;
  return slept;
}

/** Waits in the hole, asking each slice who blocks the refused bed, until another `sleep` is due. */
async function waitForRetry(context: ShelterContext, state: BedProgress, { retry }: MobRefusal): ReturnType<typeof waitForDay> {
  let waitedMs = 0;
  for (;;) {
    let looks = 0;
    const wait = await waitForDay(context, state.spot, () => ++looks >= 2);
    waitedMs += wait.waitedMs;
    if (wait.outcome !== "until") return { ...wait, waitedMs };
    const blockers = await context.runtime.bedBlockers(retry.bed);
    if (context.signal.aborted) return { outcome: "stopped", waitedMs };
    if (retry.due(blockers)) return { outcome: "until", waitedMs };
  }
}

/**
 * Waits in the hole for the bed window, sleeps until a call answers (again after a refusal for mobs, once they are gone),
 * and waits out what is left of the night.
 */
async function stayTheNight(context: ShelterContext, { act, rawAct }: BedActs, state: BedProgress): Promise<SkillResult | Interruption> {
  while (state.night === null) {
    const wait = state.mobRefusal === null ? await waitForDay(context, state.spot, bedtimeActive) : await waitForRetry(context, state, state.mobRefusal);
    state.waitedMs += wait.waitedMs;
    if (wait.outcome !== "until") return waitEnded(context, rawAct, state, wait);
    const slept = await sleepOnce(context, act, state);
    if (context.signal.aborted) return stopped;
    // An open pocket waits out the night as after an answer; `night` stays null, so a later round may still sleep.
    if (slept === "open") break;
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
  const dug = await digIn(context, act, state.spot, state.depth, (depth) => { state.depth = depth; });
  if ("status" in dug) return dug;
  state.depth = dug.depth; state.landed = dug.landed;
  const ended = await endAfterDig(context, rawAct, state, dug.failure, state.waitedMs);
  if (ended !== null) return ended;
  if (dug.failure !== undefined) return { cause: dug.failure.error ?? dug.failure.status, what: `could not dig the hole at ${state.spot.x} ${state.spot.y - state.depth - 1} ${state.spot.z}` };
  state.roof = await roofAfterReturn(context, rawAct, state);
  if (context.signal.aborted) return stopped;
  noteHole(context, state);
  const stuck = state.pocketDug ? null : await digPocket(context, act, state.spot);
  if (context.signal.aborted) return stopped;
  if (stuck === null) {
    state.pocketDug = true;
    await roofAgain(context, rawAct, state);
    if (context.signal.aborted) return stopped;
    return stayTheNight(context, acts, state);
  }
  if (isBusy(stuck.outcome) && await context.dayCame()) return finishBed(context, rawAct, state);
  return { cause: stuck.outcome.error ?? stuck.outcome.status, what: `could not dig the bed pocket at ${cellOf(stuck.cell)}` };
}

/** Every end of a dug bed shelter but a stop: its resumes, then the bed when one stands or may. */
async function endOfNight(context: ShelterContext, state: BedProgress, result: SkillResult): Promise<SkillResult> {
  const ended = withResumes(result, state.causes);
  if (ended.status === "stopped") return ended;
  const bed = await lookForBed(context, state);
  return bed === null ? ended : { ...ended, detail: `${ended.detail}; ${bedClause(bed)}` };
}

/** Displaced too far to return: with a bed there, or maybe there, the shelter ends, never a second pocket. Else null. */
async function bedLeftBehind(context: ShelterContext, state: BedProgress, { what, cause }: Interruption): Promise<SkillResult | null> {
  const bed = await lookForBed(context, state);
  if (bed === null) return null;
  const here = cellOf((await context.runtime.status()).position);
  if (context.signal.aborted) return stopped;
  return withResumes({ status: "failed", detail: `${what}: ${cause}; ${bedClause(bed)} (${bedNextStep(bed)}); now at ${here}` }, state.causes);
}

/** A return that ended in a held closed cell, away from the bed's hole: what became of the sleep, and of a bed left. */
async function endInCell(context: ShelterContext, state: BedProgress, result: SkillResult): Promise<SkillResult> {
  const ended = withResumes(result, state.causes);
  if (ended.status === "stopped") return ended;
  const bed = await lookForBed(context, state);
  const left = bed === null ? "" : `; ${bedClause(bed)} (${bedNextStep(bed)})`;
  return { ...ended, detail: `${ended.detail}; the bed: ${sleepWords(state, "not used: I held a closed cell instead of sleeping")}${left}` };
}

/**
 * Runs the shelter's rounds, retaining the dug depth, the bed, the night's answer and the causes across resumes. An open
 * hole is told to the memory on every exit, a thrown error included (`reportOpenHole`).
 */
async function runBedShelter(context: ShelterContext, acts: BedActs, shouldFinish: (() => boolean) | undefined): Promise<SkillResult> {
  const spot = await findBedShelter(context, acts.act, { causes: [], waitedMs: 0 }, shouldFinish);
  if ("status" in spot) return spot;
  const state: BedProgress = {
    spot, depth: 0, landed: true, roof: null, causes: [], night: null, mobRefusal: null, retries: { sent: 0 }, cut: null, sleepSent: false, bed: null, bedGone: false,
    pocketDug: false, openPocket: false, waitedMs: 0, finishAsked: () => shouldFinish?.() === true,
  };
  try {
    return await bedRounds(context, acts, state, shouldFinish);
  } finally {
    reportOpenHole(context, state);
  }
}

/** The rounds of {@link runBedShelter}: one pass from the depth reached, then the resume or the search for a new spot. */
async function bedRounds(context: ShelterContext, acts: BedActs, state: BedProgress, shouldFinish: (() => boolean) | undefined): Promise<SkillResult> {
  for (;;) {
    const round = await shelterRound(context, acts, state);
    if ("status" in round) return endOfNight(context, state, round);
    let heldCell = false;
    const onStayed = () => { heldCell = true; context.onStayed?.(); };
    const resumed = await resumeShelter({ ...context, onStayed }, acts.act, state, round.cause, round.what);
    if (typeof resumed !== "string") return (heldCell ? endInCell : endOfNight)(context, state, resumed);
    if (resumed === "end") {
      const inHole = isInHole((await context.runtime.status()).position, state.spot);
      const result = inHole ? await finishBed(context, acts.rawAct, state) : { status: "done" as const, detail: "the shelter time ended" };
      return endOfNight(context, state, result);
    }
    if (resumed === "search") {
      const left = await bedLeftBehind(context, state, round);
      if (left !== null) return left;
      const next = await findBedShelter(context, acts.act, state, shouldFinish);
      if ("status" in next) return next;
      // The old hole is told before the new spot replaces it (the finally of runBedShelter then sees the new one).
      reportOpenHole(context, state);
      state.spot = next; state.depth = 0; state.landed = true; state.roof = null; state.pocketDug = false;
      state.sleepSent = false; state.bed = null; state.bedGone = false; state.openPocket = false; state.mobRefusal = null; state.reported = undefined;
    }
  }
}

/**
 * Digs a hole with a bed pocket, roofs it, sleeps there once the bed window opens (no call while the roof is not placed)
 * and climbs out by day, calling `sleep` once more by day when the bed still stands; where no pocket fits, the plain
 * night shelter. A cut sleep is resumed. `shouldFinish` asks for a cooperative end: no further sleep call, she climbs out.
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
