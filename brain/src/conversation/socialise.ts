/** The `socialising` routine: call or walk up to a partner, open the conversation, stay with them until it ends. */
import { namesWord } from "../llm-mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { sleepMs } from "../wall-timers.ts";
import type { ConversationController, OpenFacts } from "./controller.ts";
import { manhattan } from "./state.ts";

/** A partner out of earshot is waited for this long after the call (spec 2026-10-18-conversations-design). */
const CALL_WAIT_MS = 60_000;
/** How often the partner is looked for while waiting for them, and the conversation while following them. */
const WAIT_POLL_MS = 2_000;
const FOLLOW_POLL_MS = 1_000;
/** How close it keeps to the partner while they talk. */
const FOLLOW_DISTANCE = 3;
/** The routine reports at most this long after the talk, whatever its gist is waiting for. */
const GIST_REPORT_MS = 10_000;

export interface Clock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** An abort ends the wait early, never throws: the routine reads `signal.aborted` after it. */
const sleepOn = (ms: number, signal: AbortSignal): Promise<void> => sleepMs(ms, signal).catch(() => undefined);

/** Wall time: the relations book's clock, for the wall times it persists (`agent-relations.ts`); the waits for a partner run on `monotonicClock`. */
export const realClock: Clock = {
  now: () => Date.now(),
  sleep: sleepOn,
};

/** Monotonic milliseconds: what `socialise` and the trade routine measure their windows on (the call's wait), never compared with a wall time. */
export const monotonicClock: Clock = {
  now: monotonicNow,
  sleep: sleepOn,
};

export interface SocialiseDeps {
  readonly runtime: BotRuntime;
  readonly signal: AbortSignal;
  readonly partner: string;
  readonly talks: ConversationController;
  readonly context: SkillContext;
  /** What the opening call is told besides the snapshot, which is taken fresh. */
  readonly openFacts: Omit<OpenFacts, "snapshot">;
  /** The persona's settings the routine needs: opening distance, talk range, the conversation's minutes cap. */
  readonly limits: { readonly openingDistance: number; readonly talkRange: number; readonly maxMinutes: number };
  /** When the objective started, as a wall time (a talk's `endedAt` is one): a talk with the partner that ended since is the one it came for. */
  readonly since: number;
  /** No talk that ended or goes on is the one it came for: the order for a trade errand came in one its partner may have been named into, and its terms are said first. */
  readonly newTalk?: true;
  /** How long a deliberate opening waits for the model, a conversation slot or the bot's own talk (real time); default none. */
  readonly openWaitMs?: number;
  /** Run once its own opening line went out to a partner in earshot (a trade errand proposes its terms then). */
  readonly opened?: (snapshot: BotSnapshot) => Promise<void>;
  /** Monotonic: the call's wait deadline; default {@link monotonicClock}. */
  readonly clock?: Clock;
  /** Logs the routine's choice between walking and calling (default none). */
  readonly log?: (line: string) => void;
}

/** The first partner the objective names as a word, else the nearest one with a position, else the first. */
export function pickPartner(objective: string, partners: readonly string[], snapshot: BotSnapshot): string | null {
  const named = partners.find((partner) => namesWord(objective, partner));
  if (named !== undefined) return named;
  let nearest: { partner: string; away: number } | null = null;
  for (const partner of partners) {
    const position = positionOf(snapshot, partner);
    if (position === null) continue;
    const away = manhattan(snapshot.position, position);
    if (nearest === null || away < nearest.away) nearest = { partner, away };
  }
  return nearest?.partner ?? partners[0] ?? null;
}

export function positionOf(snapshot: BotSnapshot, partner: string): Position | null {
  return snapshot.players.find((player) => player.username.toLowerCase() === partner.toLowerCase())?.position ?? null;
}

/** Out of earshot: no position (out of sight), or further away than the talk range. */
function beyondTalk(snapshot: BotSnapshot, at: Position | null, talkRange: number): boolean {
  return at === null || manhattan(snapshot.position, at) > talkRange;
}

/**
 * The `socialising` routine (a code routine like the night shelter: its steps are fixed, a model call per step would
 * only cost latency): call or walk up to the partner, open the conversation, stay with them until it ends.
 */
export async function socialise(deps: SocialiseDeps): Promise<SkillResult> {
  const { runtime, signal, partner, talks, context, openFacts, limits, since } = deps;
  const clock = deps.clock ?? monotonicClock;
  const stopped: SkillResult = { status: "stopped" };
  // Set aside while it talked and back with the conversation over: it talked, it opens nothing new.
  if (talks.current === null && deps.newTalk !== true) {
    const earlier = talks.lastTalk(partner);
    if (earlier !== null && earlier.endedAt >= since) return talked(earlier, partner);
  }
  let snapshot = await runtime.status();
  let position = positionOf(snapshot, partner);
  const facts = { ...openFacts, ...(deps.newTalk === true && { takesOver: true as const }) };
  // Their line may open the talk while the model thinks, and the bot's own is then not said: that is the talk it came for.
  // A trade errand (`newTalk`) needs its own line said.
  const opened = async (): Promise<boolean> => (await talks.openSocial(partner, position, { ...facts, snapshot }, signal, deps.openWaitMs)) || (deps.newTalk !== true && talks.isMember(partner));
  const log = deps.log ?? (() => undefined);
  // Out of earshot a call goes out, unless a move can be proposed to them: then they are walked to, so the proposal is
  // said close by (plan 2026-12-23-collab-s1-move-in Task 9c).
  const proposable = talks.mayPropose(partner, { ...facts, snapshot });
  let calls = position === null || (beyondTalk(snapshot, position, limits.talkRange) && !proposable);
  let talkBefore = talks.current !== null;
  if (!calls && position !== null && manhattan(snapshot.position, position) > limits.openingDistance) {
    if (beyondTalk(snapshot, position, limits.talkRange)) log(`socialise: walking to ${partner}, ${manhattan(snapshot.position, position)} blocks, not calling: a move can be proposed`);
    const walked = await runStep({ skill: "go_to_player", player: partner }, context);
    if (signal.aborted) return stopped;
    snapshot = await runtime.status();
    position = positionOf(snapshot, partner);
    // The move is read again once the walk ends: it may no longer be proposable (plan step 2).
    if (beyondTalk(snapshot, position, limits.talkRange) && talks.mayPropose(partner, { ...facts, snapshot })) {
      log(`socialise: ${partner} not reached: calling`);
      calls = true;
    } else if (walked.status !== "done") {
      return walked;
    }
    if (!calls && !talkBefore && deps.newTalk !== true && (await ownTurnNear(deps, snapshot, false)) && talks.current === null) return reportedTalk(talks, partner, clock, signal);
  }
  if (calls) {
    // A talk opened while they walked: no call was made, so no turn says one was.
    talkBefore ||= talks.current !== null;
    // Out of earshot: the opening line calls them over, then they are waited for.
    if (!(await opened())) return signal.aborted ? stopped : noOpening(talks, partner);
    // A proposal whispered to them carries any distance: they are not waited for at their position (plan 2026-12-23-collab-s1-move-in Task 5g).
    if (talks.current?.whisper === true) return whisperedTalk(talks, partner, clock, signal, limits.maxMinutes);
    const deadline = clock.now() + CALL_WAIT_MS;
    for (;;) {
      await clock.sleep(WAIT_POLL_MS, signal);
      if (signal.aborted) return stopped;
      snapshot = await runtime.status();
      position = positionOf(snapshot, partner);
      if (position !== null && manhattan(snapshot.position, position) <= limits.openingDistance) break;
      // The record is gone before they came (the tick ended it): the call failed, it is not made again.
      if (talks.current === null) return { status: "failed", detail: `${partner} did not come`, reason: "did_not_come" };
      if (clock.now() >= deadline) {
        talks.end("out_of_range", signal);
        return { status: "failed", detail: `${partner} did not come`, reason: "did_not_come" };
      }
    }
    if (!talkBefore && (await ownTurnNear(deps, snapshot, true)) && talks.current === null) return reportedTalk(talks, partner, clock, signal);
  }
  if ((talks.current !== null && (deps.newTalk !== true || calls)) || signal.aborted) {
    // Opened while they came (or by their own line): nothing more to say first.
    if (calls && !signal.aborted) await deps.opened?.(snapshot);
  } else if (!(await opened())) {
    return signal.aborted ? stopped : noOpening(talks, partner);
  } else {
    await deps.opened?.(snapshot);
  }
  if (signal.aborted) return stopped;
  return stayWith(deps, clock);
}

/** Stays with the partner until the conversation ends: the follow step is aborted as soon as the record is gone. */
async function stayWith(deps: SocialiseDeps, clock: Clock): Promise<SkillResult> {
  const { signal, partner, talks, context, limits } = deps;
  const follow = new AbortController();
  const joined = AbortSignal.any([signal, follow.signal]);
  const watching = (async () => {
    while (!joined.aborted) {
      if (talks.current === null) {
        follow.abort();
        return;
      }
      await clock.sleep(FOLLOW_POLL_MS, joined);
    }
  })();
  const result = await runStep({ skill: "follow_player", player: partner, distance: FOLLOW_DISTANCE, minutes: Math.max(1, Math.ceil(limits.maxMinutes)) }, { ...context, signal: joined });
  follow.abort();
  await watching;
  if (signal.aborted) return { status: "stopped" };
  if (result.status === "failed" && talks.current !== null) return result;
  return reportedTalk(talks, partner, clock, signal);
}

/**
 * The bot's own turn beside the partner once they are near (plan 2026-12-23-collab-s1-move-in Task 9e): after a call has
 * come to them (`called`), or after a walk that ends beside them in a talk the walk opened. The controller says nothing
 * when no move can be proposed to them, or the answer does not name them. Returns true when the turn ran in a talk with
 * the partner and was not aborted: the caller reads the talk's end then, and opens nothing more if it ended.
 */
async function ownTurnNear(deps: SocialiseDeps, snapshot: BotSnapshot, called: boolean): Promise<boolean> {
  const position = positionOf(snapshot, deps.partner);
  if (position === null || manhattan(snapshot.position, position) > deps.limits.openingDistance || !deps.talks.isMember(deps.partner)) return false;
  await deps.talks.ownTurn(deps.partner, position, { ...deps.openFacts, snapshot }, called, deps.signal);
  return !deps.signal.aborted;
}

/**
 * A whispered talk with a partner out of earshot: no walk and no follow. The talk ends by its silence, which the look at
 * the talks ends (`tick`), or by the cap, which this routine ends at its own minutes bound; then it reads as talked.
 */
async function whisperedTalk(talks: ConversationController, partner: string, clock: Clock, signal: AbortSignal, maxMinutes: number): Promise<SkillResult> {
  const deadline = clock.now() + Math.max(1, Math.ceil(maxMinutes)) * 60_000;
  while (talks.current !== null) {
    if (signal.aborted) return { status: "stopped" };
    if (clock.now() >= deadline) {
      talks.end("cap", signal);
      break;
    }
    await clock.sleep(FOLLOW_POLL_MS, signal);
  }
  if (signal.aborted) return { status: "stopped" };
  return reportedTalk(talks, partner, clock, signal);
}

/**
 * The gist may wait for a model slot for minutes: the routine reports with the topic after a few seconds (GIST_REPORT_MS).
 */
async function reportedTalk(talks: ConversationController, partner: string, clock: Clock, signal: AbortSignal): Promise<SkillResult> {
  const waiting = new AbortController();
  await Promise.race([talks.finished(), clock.sleep(GIST_REPORT_MS, AbortSignal.any([signal, waiting.signal]))]);
  waiting.abort();
  return talked(talks.lastTalk(partner), partner);
}

function talked(talk: { readonly topic: string; readonly gist: string } | null, partner: string): SkillResult {
  const gist = talk === null ? "" : talk.gist !== "" ? talk.gist : talk.topic;
  return { status: "done", detail: `talked with ${partner}${gist === "" ? "" : `: ${gist}`}` };
}

/** The routine could not open (reason `no_talk`, which trading reads), then why the controller held back (when it was not the model that had nothing to say). */
function noOpening(talks: ConversationController, partner: string): SkillResult {
  // An invitation put to the village's vote is done, though no talk opened (collaboration S4).
  if (talks.openPutToVote) return { status: "done", detail: `put inviting ${partner} to a vote of your village` };
  const why = talks.openRefusal;
  return { status: "failed", detail: `had nothing to say to ${partner}${why === null ? "" : ` (${why})`}`, reason: "no_talk" };
}
