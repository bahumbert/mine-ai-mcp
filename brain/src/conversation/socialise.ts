/** The `socialising` routine: call or walk up to a partner, open the conversation, stay with them until it ends. */
import { namesWord } from "../llm-mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { sleepMs } from "../wall-timers.ts";
import type { ConversationController, OpenFacts } from "./controller.ts";
import { isListed, manhattan } from "./state.ts";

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
  /** How long a deliberate opening waits for the model, a conversation slot or the bot's own talk (real time); default none. */
  readonly openWaitMs?: number;
  /** Monotonic: the call's wait deadline; default {@link monotonicClock}. */
  readonly clock?: Clock;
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

/**
 * Whether the partner is spoken to from where the bot stands: words carry to it and it is online, but farther than the
 * talk range or out of sight.
 */
function spokenToFromAfar(talks: ConversationController, snapshot: BotSnapshot, partner: string, talkRange: number): boolean {
  if (!talks.wordsCarryTo(partner) || !isListed(snapshot, partner)) return false;
  const position = positionOf(snapshot, partner);
  return position === null || manhattan(snapshot.position, position) > talkRange;
}

/**
 * Whether the talk is held from where the bot stands, with no walk, call wait or follow: the partner is far (see
 * {@link spokenToFromAfar}), or she came to trade with an online partner words carry to (nobody walks before a deal).
 */
function heldFromHere(talks: ConversationController, snapshot: BotSnapshot, partner: string, talkRange: number, trading: boolean): boolean {
  if (spokenToFromAfar(talks, snapshot, partner, talkRange)) return true;
  return trading && talks.wordsCarryTo(partner) && isListed(snapshot, partner);
}

/**
 * What to report when words carry to `partner` and they said no line since `since`, neither in the talk still on with
 * them nor in one that ended; null otherwise. A talk an order took over before they answered stops the routine: run
 * again, it opens anew. `did_not_come` is trading's miss: no answer counts as one, and as a refusal only the second time.
 */
function unanswered(talks: ConversationController, partner: string, since: number): SkillResult | null {
  if (!talks.wordsCarryTo(partner) || talks.hasSpoken(partner)) return null;
  const end = talks.lastEnd(partner);
  const over = end !== null && end.endedAt >= since ? end : null;
  const stillOn = talks.isMember(partner);
  if (over?.answered === true || (!stillOn && over === null)) return null;
  return !stillOn && over?.reason === "taken_over" ? { status: "stopped" } : { status: "failed", detail: `${partner} did not answer`, reason: "did_not_come" };
}

/** Resolves once no conversation is on, the signal aborts or the monotonic `deadline` passes. */
async function untilTalkOver(talks: ConversationController, clock: Clock, signal: AbortSignal, deadline = Infinity): Promise<void> {
  while (!signal.aborted && talks.current !== null && clock.now() < deadline) await clock.sleep(FOLLOW_POLL_MS, signal);
}

/** Resolves when following is to end: no conversation is on, the signal aborts, or a partner words carry to got too far to stand with. */
async function untilFollowEnds({ runtime, talks, partner, limits }: SocialiseDeps, clock: Clock, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && talks.current !== null) {
    // A status that cannot be read ends nothing here: the follow step reports what is wrong with the body.
    const snapshot = talks.wordsCarryTo(partner) ? await runtime.status().catch(() => null) : null;
    if (snapshot !== null && spokenToFromAfar(talks, snapshot, partner, limits.talkRange)) return;
    await clock.sleep(FOLLOW_POLL_MS, signal);
  }
}

/** Follows the partner while {@link untilFollowEnds} has not, for at most `minutes`: the step is aborted when it has. */
async function followWhileTalking(deps: SocialiseDeps, clock: Clock, minutes: number): Promise<SkillResult> {
  const { partner, context, signal } = deps;
  const follow = new AbortController();
  const joined = AbortSignal.any([signal, follow.signal]);
  const watching = untilFollowEnds(deps, clock, joined).then(() => follow.abort());
  try {
    return await runStep({ skill: "follow_player", player: partner, distance: FOLLOW_DISTANCE, minutes }, { ...context, signal: joined });
  } finally {
    // A step that throws (a body down) leaves no watcher behind either.
    follow.abort();
    await watching;
  }
}

/**
 * The `socialising` routine (a code routine like the night shelter: its steps are fixed, a model call per step would
 * only cost latency): call or walk up to the partner, open the conversation, stay with them until it ends. A partner
 * words carry to and too far to stand with, or one she came to trade with, is spoken to from here: no walk, no call, no
 * follow (nor once it gets that far during the talk). Words carry and they never answered: it failed.
 */
export async function socialise(deps: SocialiseDeps): Promise<SkillResult> {
  const { runtime, signal, partner, talks, context, openFacts, limits, since } = deps;
  const clock = deps.clock ?? monotonicClock;
  const stopped: SkillResult = { status: "stopped" };
  // Set aside while it talked and back with the conversation over: it talked, it opens nothing new.
  if (talks.current === null) {
    const silent = unanswered(talks, partner, since);
    if (silent?.status === "failed") return silent;
    // A talk an order cut before they answered (`silent` "stopped") was not the one it came for.
    const earlier = silent === null ? talks.lastTalk(partner) : null;
    if (earlier !== null && earlier.endedAt >= since) return talked(earlier, partner);
  }
  let snapshot = await runtime.status();
  let position = positionOf(snapshot, partner);
  const fromHere = heldFromHere(talks, snapshot, partner, limits.talkRange, openFacts.intent !== undefined);
  if (fromHere) {
    // Nothing to do first: the opening below reaches it from here.
  } else if (position === null || manhattan(snapshot.position, position) > limits.talkRange) {
    // Out of earshot: the opening line calls them over, then they are waited for.
    if (!(await talks.openSocial(partner, position, { ...openFacts, snapshot }, signal, deps.openWaitMs))) return signal.aborted ? stopped : noOpening(talks, partner);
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
  } else if (manhattan(snapshot.position, position) > limits.openingDistance) {
    const walked = await runStep({ skill: "go_to_player", player: partner }, context);
    if (walked.status !== "done") return walked;
    snapshot = await runtime.status();
    position = positionOf(snapshot, partner);
  }
  // A far partner hears only what is said to it: a talk with others is waited out by the opening, never stood in for one.
  const talkOn = talks.current !== null && (!fromHere || talks.holds(partner));
  if (talkOn || signal.aborted) {
    // Opened while they came (or by their own line): nothing more to say first.
  } else if (!(await talks.openSocial(partner, position, { ...openFacts, snapshot }, signal, deps.openWaitMs))) {
    return signal.aborted ? stopped : noOpening(talks, partner);
  }
  if (signal.aborted) return stopped;
  // Stay until the conversation ends, at most its minutes cap: beside the partner, or where it stands.
  const minutes = Math.max(1, Math.ceil(limits.maxMinutes));
  const deadline = clock.now() + minutes * 60_000;
  if (!fromHere) {
    const result = await followWhileTalking(deps, clock, minutes);
    if (signal.aborted) return stopped;
    if (result.status === "failed" && talks.current !== null) return result;
  }
  await untilTalkOver(talks, clock, signal, deadline);
  if (signal.aborted) return stopped;
  const silent = unanswered(talks, partner, since);
  if (silent !== null) return silent;
  // The gist may wait for a model slot for minutes: the routine reports with the topic after a few seconds.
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
  const why = talks.openRefusal;
  return { status: "failed", detail: `had nothing to say to ${partner}${why === null ? "" : ` (${why})`}`, reason: "no_talk" };
}
