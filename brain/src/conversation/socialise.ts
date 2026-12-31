/** The `socialising` routine: call or walk up to a partner, open the conversation, stay with them until it ends. */
import { namesWord } from "../llm-mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import { saidText } from "../said-text.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { invitationPutText } from "../village/prompts.ts";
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
 * Says the fact of a village vote that holds `partner`'s answer, kept once seen. It is read only from the moment the line
 * is said (as the talk opens and at its end, since a short vote closes before the talk does): a vote already over then
 * excuses nothing.
 */
function voteWatch(talks: ConversationController, partner: string): () => string | null {
  let seen: string | null = null;
  return () => (seen = talks.silentByVote(partner) ?? seen);
}

/**
 * What to report when words carry to `partner` and they said no line since `since`, neither in the talk still on with
 * them nor in one that ended; null otherwise. A talk an order took over before they answered stops the routine: run
 * again, it opens anew. `did_not_come` is trading's miss: no answer counts as one, and as a refusal only the second time.
 * A silence a village vote explains (`vote`) is no miss: the step is done with that fact (collaboration S4).
 */
function unanswered(talks: ConversationController, partner: string, since: number, vote: () => string | null): SkillResult | null {
  if (talks.hasSpoken(partner)) return null;
  const end = talks.lastEnd(partner);
  const over = end !== null && end.endedAt >= since ? end : null;
  const stillOn = talks.isMember(partner);
  // A whisper reaches them at any distance, with Localized Chat too.
  const reached = talks.wordsCarryTo(partner) || (stillOn ? talks.current?.whisper : over?.whisper) === true;
  if (!reached || over?.answered === true || (!stillOn && over === null)) return null;
  if (!stillOn && over?.reason === "taken_over") return { status: "stopped" };
  const held = vote();
  return held !== null ? { status: "done", detail: held, voteWait: true } : { status: "failed", detail: `${partner} did not answer`, reason: "did_not_come" };
}

/** Resolves once no conversation is on, the signal aborts or the monotonic `deadline` passes. */
async function untilTalkOver(talks: ConversationController, clock: Clock, signal: AbortSignal, deadline = Infinity): Promise<void> {
  while (!signal.aborted && talks.current !== null && clock.now() < deadline) await clock.sleep(FOLLOW_POLL_MS, signal);
}

/** Resolves when following is to end: no conversation is on, the signal aborts, or a partner words carry to got too far to stand with. */
async function untilFollowEnds({ runtime, talks, partner }: SocialiseDeps, clock: Clock, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && talks.current !== null) {
    // A status that cannot be read ends nothing here: the follow step reports what is wrong with the body.
    const snapshot = talks.wordsCarryTo(partner) ? await runtime.status().catch(() => null) : null;
    if (snapshot !== null && talks.heldFromHere(snapshot, partner, false)) return;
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
  const vote = voteWatch(talks, partner);
  // Set aside while it talked and back with the conversation over: it talked, it opens nothing new.
  if (talks.current === null && deps.newTalk !== true) {
    const silent = unanswered(talks, partner, since, vote);
    if (silent !== null && silent.status !== "stopped") return silent;
    // A talk an order cut before they answered (`silent` "stopped") was not the one it came for.
    const earlier = silent === null ? talks.lastTalk(partner) : null;
    if (earlier !== null && earlier.endedAt >= since) return talked(earlier, partner);
  }
  let snapshot = await runtime.status();
  let position = positionOf(snapshot, partner);
  const facts = { ...openFacts, ...(deps.newTalk === true && { takesOver: true as const }) };
  // Their line may open the talk while the model thinks, and the bot's own is then not said: that is the talk it came for
  // (one with them, `holds`: a bot only named in another's talk has been told nothing). A trade errand (`newTalk`) needs its own line said.
  const opened = (): Promise<boolean> => talks.openSocial(partner, position, { ...facts, snapshot }, signal, deps.openWaitMs).then((open) => open || (deps.newTalk !== true && talks.holds(partner))).finally(vote); // that line may have opened a vote
  const log = deps.log ?? (() => undefined);
  const fromHere = talks.heldFromHere(snapshot, partner, openFacts.intent !== undefined);
  // Out of earshot a call goes out, unless a move can be proposed to them: then they are walked to, so the proposal is
  // said close by (plan 2026-12-23-collab-s1-move-in Task 9c). A partner spoken to from here is neither called nor walked to.
  const proposable = talks.mayPropose(partner, { ...facts, snapshot });
  let calls = !fromHere && (position === null || (beyondTalk(snapshot, position, limits.talkRange) && !proposable));
  let talkBefore = talks.current !== null;
  if (fromHere) {
    // Nothing to do first: the opening below reaches it from here.
  } else if (!calls && position !== null && manhattan(snapshot.position, position) > limits.openingDistance) {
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
    if (!calls && !talkBefore && deps.newTalk !== true && (await ownTurnNear(deps, snapshot, false)) && talks.current === null) return reportedTalk(deps, clock, vote);
  }
  if (calls) {
    // A talk opened while they walked: no call was made, so no turn says one was.
    talkBefore ||= talks.current !== null;
    // Out of earshot: the opening line calls them over, then they are waited for.
    if (!(await opened())) return signal.aborted ? stopped : noOpening(talks, partner);
    // A proposal whispered to them carries any distance: they are not waited for at their position (plan 2026-12-23-collab-s1-move-in Task 5g).
    if (talks.current?.whisper === true) return whisperedTalk(deps, clock, vote);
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
    if (!talkBefore && (await ownTurnNear(deps, snapshot, true)) && talks.current === null) return reportedTalk(deps, clock, vote);
  }
  // A far partner hears only what is said to it: a talk with others is waited out by the opening, never stood in for one.
  // A trade errand's opening (`newTalk`) is said even with a talk on, unless it was the call above.
  const talkOn = talks.current !== null && (!fromHere || talks.holds(partner)) && (deps.newTalk !== true || calls);
  if (talkOn || signal.aborted) {
    // Opened while they came (or by their own line): nothing more to say first.
    if (calls && !signal.aborted) await deps.opened?.(snapshot);
  } else if (!(await opened())) {
    return signal.aborted ? stopped : noOpening(talks, partner);
  } else {
    await deps.opened?.(snapshot);
  }
  if (signal.aborted) return stopped;
  return stayWith(deps, clock, fromHere, vote);
}

/** Stays until the conversation ends, at most its minutes cap: beside the partner, or where it stands (`fromHere`). */
async function stayWith(deps: SocialiseDeps, clock: Clock, fromHere: boolean, vote: () => string | null): Promise<SkillResult> {
  const { signal, talks, limits } = deps;
  vote(); // an own turn beside them may have opened one
  const minutes = Math.max(1, Math.ceil(limits.maxMinutes));
  const deadline = clock.now() + minutes * 60_000;
  if (!fromHere) {
    const result = await followWhileTalking(deps, clock, minutes);
    if (signal.aborted) return { status: "stopped" };
    if (result.status === "failed" && talks.current !== null) return result;
  }
  await untilTalkOver(talks, clock, signal, deadline);
  if (signal.aborted) return { status: "stopped" };
  return reportedTalk(deps, clock, vote);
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
 * the talks ends (`tick`), or by the cap, which this routine ends at its own minutes bound; then it is reported as any talk.
 */
async function whisperedTalk(deps: SocialiseDeps, clock: Clock, vote: () => string | null): Promise<SkillResult> {
  const { talks, signal } = deps;
  const deadline = clock.now() + Math.max(1, Math.ceil(deps.limits.maxMinutes)) * 60_000;
  while (talks.current !== null) {
    if (signal.aborted) return { status: "stopped" };
    if (clock.now() >= deadline) {
      talks.end("cap", signal);
      break;
    }
    await clock.sleep(FOLLOW_POLL_MS, signal);
  }
  if (signal.aborted) return { status: "stopped" };
  return reportedTalk(deps, clock, vote);
}

/**
 * The end of a talk the routine waited for: a partner that said nothing first (`unanswered`), else the talk. The gist may
 * wait for a model slot for minutes: the routine reports with the topic after a few seconds (GIST_REPORT_MS).
 */
async function reportedTalk(deps: SocialiseDeps, clock: Clock, vote: () => string | null): Promise<SkillResult> {
  const { talks, partner, signal, since } = deps;
  const silent = unanswered(talks, partner, since, vote);
  if (silent !== null) return silent;
  const waiting = new AbortController();
  await Promise.race([talks.finished(), clock.sleep(GIST_REPORT_MS, AbortSignal.any([signal, waiting.signal]))]);
  waiting.abort();
  return talked(talks.lastTalk(partner), partner);
}

function talked(talk: { readonly topic: string; readonly gist: string } | null, partner: string): SkillResult {
  const said = talk === null ? "" : talk.gist !== "" ? saidText(talk.gist, 300) : talk.topic === "" ? "" : saidText(talk.topic, 80);
  return { status: "done", detail: `talked with ${partner}${said === "" ? "" : `: ${said}`}` };
}

/**
 * The routine could not open (reason `no_talk`, which trading reads): the controller's reason when it has one, else
 * "had nothing to say" (the model declined, or its line did not name the partner).
 */
function noOpening(talks: ConversationController, partner: string): SkillResult {
  // An invitation put to the village's vote is done, though no talk opened (collaboration S4).
  if (talks.openPutToVote) return { status: "done", detail: invitationPutText(partner) };
  const why = talks.openRefusal;
  return { status: "failed", detail: why === null ? `had nothing to say to ${partner}` : `could not open a talk with ${partner} (${why})`, reason: "no_talk" };
}
