// The `sleep` skill: the walk home when asked; one runtime sleep; after an evening day use, a wait for the bed window and
// one more; and at night where a carried bed has no safe zone, the shelter dug for it.
import { sleepResultSchema } from "#src/actions/sleep/contract.js";
import { withoutOwnPlots } from "#src/world/protected-regions.js";
import { SERVER_CLOCK_STOPPED_MS } from "#src/world/world-age.js";
import type { Step } from "../actions.ts";
import { BEDTIME_START_TICK, bedtimeActive } from "../agent/situations.ts";
import type { ActOutcome } from "../body.ts";
import { BodyDown } from "../body-down.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { carriesFamily } from "../inventory-room.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";
import { bedShelterFlow } from "../shelter/bed-shelter.ts";
import { bedFitsRoom, bedInRoom, layoutOfHouse, type HomeLayout } from "../shelter/home-shelter.ts";
import { isAt } from "../shelter/home-shut.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { sleepMs } from "../wall-timers.ts";
import { shelterNight } from "./dig-shelter.ts";
import { goTo } from "./single-action.ts";
import { answered, stepOf } from "./step-outcome.ts";

/** How often the wait for the bed window reads the status. */
const BED_WINDOW_POLL_MS = 1_000;

/**
 * Sleeps. With `home` it first walks to the bot's own home and sleeps there (`sleepAtOwnHome`). An evening day use is not
 * yet the night the step was chosen for: it waits for the bed window and calls once more (review 2026-12-08 shelter-2
 * S1). A night `[BED_NO_SAFE_ZONE]` digs the bed shelter (owner 2026-12-07), by day it is the step's failure. A take-back
 * other than `taken` in the first answer stays ahead of the second answer's words.
 */
export async function sleep(context: SkillContext, step: Extract<Step, { skill: "sleep" }>, why: string): Promise<SkillResult> {
  return step.home === true ? await sleepAtOwnHome(context, why) : await sleepInABed(context, why);
}

const NO_HOME_OF_OWN = 'you have no home of your own yet: {"skill":"sleep"} uses a bed where you are';
const NOT_INSIDE_HOME = 'I did not get inside my home: {"skill":"sleep","home":true} tries again';
const NO_PAIR_IN_ROOM = 'my room has no two free cells side by side for a bed: {"skill":"sleep"} uses a bed where you are';
/** A room with no bed to sleep in: nothing is carried to put there, so no `sleep` is sent from it. */
const NO_BED_FOR_HOME = 'you carry no bed and none stands in your home: get a bed with get_items, then {"skill":"sleep","home":true}';

/**
 * Walks to the bot's home, then sleeps as ever: a bed left standing there is not taken back (a home is a safe zone). A
 * small home with a room is walked into (its inner cell) and the `sleep` is sent only from inside, with a pair of cells
 * for the bed: the runtime would put a carried bed in the yard otherwise. Another house is walked to its door. What the
 * walk said (a door left open, a lost tool) stays ahead of the step's words.
 */
async function sleepAtOwnHome(context: SkillContext, why: string): Promise<SkillResult> {
  const at = await walkToHome(context, why);
  if (!("walked" in at)) return at;
  // Arrived but stopped before the sleep: nothing was slept, so the step is not done.
  if (context.signal.aborted) return { status: "stopped" };
  const slept = await sleepInside(context, at.layout, why);
  return slept.status === "stopped" ? slept : { ...slept, detail: `${at.walked.detail}; ${slept.detail}` };
}

/** Where the walk home ended: the layout of the house (null: no layout) and the walk's own done answer. */
interface AtHome {
  readonly layout: HomeLayout | null;
  readonly walked: Extract<SkillResult, { status: "done" }>;
}

/** The walk to the home both sleeps start with: the inner cell with a layout, else the door. Any answer but a done walk comes back as is. */
async function walkToHome(context: SkillContext, why: string): Promise<AtHome | Exclude<SkillResult, { status: "done" }>> {
  const home = context.home?.() ?? null;
  if (home === null) return { status: "failed", detail: NO_HOME_OF_OWN };
  const status = await context.runtime.status().catch(() => null);
  if (context.signal.aborted) return { status: "stopped" };
  if (status === null) return { status: "failed", detail: "could not read where you stand: send it again" };
  if (!sameDimension(home.dimension, status.dimension)) return { status: "failed", detail: `your home is in ${home.dimension}: go there first` };
  const layout = layoutOfHouse(home.house, context.templates);
  const { x, y, z } = layout?.inner ?? home.door;
  const walked = await goTo(context, { skill: "go_to", x, y, z }, why);
  if (walked.status !== "done") return walked;
  return { layout, walked };
}

const ROOM_HAS_BED = "your home already has a bed; the one you carry stays in your bag";
export const BED_STILL_IN_BAG = "your bed is still in your bag";
const BED_OUT_AT_HOME = "your bed is out of your bag, at your home";
const NIGHT_KEEPS_BED = 'your bed stays in your bag: at night {"skill":"sleep","home":true} stands it at home and sleeps';
const ROOM_UNREAD = `could not read your room: send it again; ${BED_STILL_IN_BAG}`;
const CLOCK_UNREAD = `could not read the time of day: send it again; ${BED_STILL_IN_BAG}`;

/** A catch for a read the step can do without: `answer` in its place. `BodyDown` goes on up: a body kept down is no failed step. */
const unlessBodyDown = <T>(answer: T) => (error: unknown): T => {
  if (error instanceof BodyDown) throw error;
  return answer;
};

/**
 * Stands the only bed carried at home, for `store_items` (spec 2026-12-28-fix-missing-words, design 1). It walks in as
 * `sleepAtOwnHome` does, then sends one `sleep` and reads the answer with `stepOf`, never `answerOf`: no wait for the bed
 * window and no shelter dig. A day sleep stands the bed in the room and takes it from the bag. Done when no bed is carried
 * any more; a bed still carried is failed, and the words say why. A read that throws after the walk fails the step with
 * what was not read, so that a store keeps the words of what went into its chests.
 */
export async function standBedAtHome(context: SkillContext, why: string): Promise<SkillResult> {
  const at = await walkToHome(context, why);
  if (!("walked" in at)) return at;
  const { layout, walked } = at;
  if (context.signal.aborted) return { status: "stopped" };
  const refused = layout === null ? null : await standRefusal(context, layout).catch(unlessBodyDown(ROOM_UNREAD));
  if (context.signal.aborted) return { status: "stopped" };
  if (refused !== null) return { status: "failed", detail: `${walked.detail}; ${refused}` };
  const night = await shelterNight(context.runtime).catch(unlessBodyDown(null));
  if (context.signal.aborted) return { status: "stopped" };
  if (night === null) return { status: "failed", detail: `${walked.detail}; ${CLOCK_UNREAD}` };
  if (night) return { status: "failed", detail: `${walked.detail}; ${NIGHT_KEEPS_BED}` };
  const outcome = await context.body.act("sleep", {}, why, { signal: context.signal });
  // The answer first: a sleep that answered before the stop is the step's answer (as `answerOf`).
  if (context.signal.aborted && !answered(outcome)) return { status: "stopped" };
  const slept = stepOf("sleep", outcome, (result) => sleepResultSchema.safeParse(result).data?.sleep?.observation ?? "slept");
  if (slept.status === "stopped") return slept;
  const carried = await bedStillCarried(context.runtime);
  const words = `${walked.detail}; ${slept.detail}`;
  if (carried === null) return { status: "failed", detail: `${words}; could not read your bag: send it again` };
  return carried ? { status: "failed", detail: `${words}; ${BED_STILL_IN_BAG}` } : { status: "done", detail: `${words}; ${BED_OUT_AT_HOME}` };
}

/** Whether a bed is in the bag now; null when the bag cannot be read. `BodyDown` goes on up. */
export async function bedStillCarried(runtime: Pick<BotRuntime, "status">): Promise<boolean | null> {
  return await runtime.status().then((snapshot) => carriesFamily(snapshot.inventory, "bed"), unlessBodyDown(null));
}

/** Why the bed cannot be stood in the room from here: what stops any sleep from it (`roomRefusal`), or a bed already there. */
async function standRefusal(context: SkillContext, layout: HomeLayout): Promise<string | null> {
  const refused = await roomRefusal(context, layout);
  if (refused !== null) return refused;
  return await bedInRoom(context.runtime, layout) ? ROOM_HAS_BED : null;
}

/** The sleep once the walk home is done: with a room, only from inside it and with a bed to sleep in, and what stands after. */
async function sleepInside(context: SkillContext, layout: HomeLayout | null, why: string): Promise<SkillResult> {
  if (layout === null) return await sleepInABed(context, why);
  const refused = await roomRefusal(context, layout);
  if (context.signal.aborted) return { status: "stopped" };
  if (refused !== null) return { status: "failed", detail: refused };
  const slept = await sleepInABed(context, why);
  return slept.status === "done" ? await withBedInRoom(context, layout, slept) : slept;
}

/** Why no `sleep` is sent from here: not inside the room, or no bed there and none to put there; null when it can be. */
async function roomRefusal(context: SkillContext, layout: HomeLayout): Promise<string | null> {
  const here = await context.runtime.status();
  if (!layout.room.some((cell) => isAt(here.position, cell))) return NOT_INSIDE_HOME;
  const carried = carriesFamily(here.inventory, "bed");
  if (await bedFitsRoom(context.runtime, layout, carried) !== false) return null;
  return carried ? NO_PAIR_IN_ROOM : NO_BED_FOR_HOME;
}

/** A done sleep's words with what the room shows after it; the words alone when the room cannot be read. */
async function withBedInRoom(context: SkillContext, layout: HomeLayout, slept: Extract<SkillResult, { status: "done" }>): Promise<SkillResult> {
  const standing = await bedInRoom(context.runtime, layout).catch(() => null);
  if (standing === null) return slept;
  return { ...slept, detail: `${slept.detail}; ${standing ? "a bed stands in my room" : "no bed stands in my room"}` };
}

/** One sleep, the wait for the night after an evening day use, and at night the shelter for a carried bed. */
async function sleepInABed(context: SkillContext, why: string): Promise<SkillResult> {
  const useBed = () => context.body.act("sleep", {}, why, { signal: context.signal });
  const outcome = await useBed();
  const evening = context.signal.aborted ? null : await eveningDayUseStatus(context.runtime, outcome);
  if (evening === null) return await answerOf(context, outcome);
  const window = await awaitBedWindow(context, evening);
  if (window === "stopped") return { status: "stopped" };
  if (window === "ended") return await answerOf(context, outcome);
  // A take-back that did not take the bed back is the bed's news: the second answer's words come after it.
  const left = takeBackLeft(outcome);
  const result = await answerOf(context, await useBed());
  if (left === null || result.status === "stopped") return result;
  return { ...result, detail: `${left} ${result.detail}` };
}

/**
 * The words of an evening day take-back that did not take the bed back (`failed`, `gone`, `kept_*`), as the runtime
 * sent them; null for `taken` or an answer with no take-back.
 */
function takeBackLeft(outcome: ActOutcome): string | null {
  const use = sleepResultSchema.safeParse(outcome.result).data?.sleep;
  return use?.bedTakeBack && use.bedTakeBack.outcome !== "taken" ? use.observation : null;
}

/** Said after a day `[BED_NO_SAFE_ZONE]`: what this step does about it at night (`answerOf`). */
const NIGHT_DIGS_POCKET = "At night, sleep digs a pocket for your carried bed itself where the ground allows.";

/** The step's answer to one settled `sleep` call: the bed shelter for a night no safe zone, else the call's own words. */
async function answerOf(context: SkillContext, outcome: ActOutcome): Promise<SkillResult> {
  // The answer first: a sleep that answered before the stop is the step's answer (plan 2026-12-20-goal-met-reads-done Task 5).
  if (context.signal.aborted && !answered(outcome)) return { status: "stopped" };
  // A sleep `partial` is no counted part of a goal (the bot woke at night): it reads failed, as before (spec D2b).
  if (outcome.status === "partial") return { status: "failed", detail: outcome.error ?? "sleep partial" };
  if (outcome.code === "BED_NO_SAFE_ZONE") {
    if (await shelterNight(context.runtime)) return await shelterWithBed(context);
    return { status: "failed", detail: `${outcome.error ?? `sleep ${outcome.status}`} ${NIGHT_DIGS_POCKET}` };
  }
  // A night call answers only once the bot is out of bed, and a day call sets the respawn point or takes the bed back: the
  // detail is what the action observed, "slept" only for an unreadable answer (report 2026-11-29-p410sc-sleep-answer-analysis).
  return stepOf("sleep", outcome, (result) => sleepResultSchema.safeParse(result).data?.sleep?.observation ?? "slept");
}

/** {@link shelterNight} of a status already read, so that one look at the clock is one read. */
const isShelterNight = (snapshot: BotSnapshot) => shelterNight({ status: () => Promise.resolve(snapshot) });

/**
 * The status to wait from when the bed was only used by day (respawn point set, or the bed taken back) in an evening,
 * else null. The hour is the answer's own, at which the runtime chose the day use: a use that ran past the window's
 * start still owes its night.
 */
async function eveningDayUseStatus(runtime: BotRuntime, outcome: ActOutcome): Promise<BotSnapshot | null> {
  if (outcome.status !== "succeeded") return null;
  const use = sleepResultSchema.safeParse(outcome.result).data?.sleep;
  if (!use || use.asleep || use.morning || !(use.respawnSet || use.bedTakeBack) || use.timeOfDay >= BEDTIME_START_TICK) return null;
  // A status that cannot be read starts no wait: the day use stays the step's answer.
  const snapshot = await runtime.status().catch(() => null);
  return snapshot !== null && await isShelterNight(snapshot) ? snapshot : null;
}

/**
 * Waits where she stands for the bed window: no shelter phase, so another choice ends the step as any `sleep`. `stopped`:
 * the step was aborted, or she died since `before` (no action runs here to be cancelled by it). `ended`: no night to wait
 * for any more (another dimension, a skipped night), no status to read, or a time of day that stood still for
 * {@link SERVER_CLOCK_STOPPED_MS}. Only a time of day that moved shows the step alive.
 */
async function awaitBedWindow(context: SkillContext, before: BotSnapshot): Promise<"open" | "ended" | "stopped"> {
  let timeOfDay: number | undefined;
  let movedAt = monotonicNow();
  for (;;) {
    const snapshot = await sleepMs(BED_WINDOW_POLL_MS, context.signal).then(() => context.runtime.status()).catch(() => null);
    if (context.signal.aborted) return "stopped";
    if (snapshot === null) return "ended";
    // A respawn restores health before the next read: the durable death record tells of it too.
    if (snapshot.health <= 0 || (snapshot.lastDeath != null && snapshot.lastDeath.observedAt !== before.lastDeath?.observedAt)) return "stopped";
    if (bedtimeActive(snapshot)) return "open";
    if (!await isShelterNight(snapshot)) return "ended";
    const read = snapshot.clock?.timeOfDay;
    if (read !== timeOfDay) {
      if (timeOfDay !== undefined) context.alive?.();
      timeOfDay = read;
      movedAt = monotonicNow();
    } else if (monotonicNow() - movedAt >= SERVER_CLOCK_STOPPED_MS) return "ended";
  }
}

/** The bed shelter with what a `dig_shelter` step gets, and the hook that tells the host she is sheltering. */
async function shelterWithBed(context: SkillContext): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  return await bedShelterFlow({
    runtime: context.runtime,
    body: context.body,
    signal: context.signal,
    areas: withoutOwnPlots(context.areas ?? [], context.self),
    needed: context.needed?.(snapshot),
    owed: context.owed,
    alive: context.alive,
    dayCame: async () => !(await shelterNight(context.runtime)),
    onHole: context.rememberShelter,
    shelterPhase: context.shelterPhase,
  }, context.shelterExitRequested);
}
