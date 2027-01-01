// Who the agent hears, what a line it hears is read as, and the chat tier's decision about it (waiting for a model server that is away).
import { sleepMs } from "../wall-timers.ts";
import type { AgentOptions } from "../agent.ts";
import { ModelUnavailable } from "../chat-model.ts";
import type { ConversationController } from "../conversation/controller.ts";
import { positionOf } from "../conversation/socialise.ts";
import { beyondTalkRange, heardFarAway, lineDistance, noteNoPosition, type NoPositionSince } from "../conversation/state.ts";
import type { Heard, Inbox } from "../inbox.ts";
import { namesWord } from "../llm-mind.ts";
import { CHAT_RETRY_MS } from "../model-wait.ts";
import { monotonicNow, wallTimeOf } from "../monotonic-clock.ts";
import type { ChatDecision, ChatInput, ChatLine, HomeRecord, KnownPlace, PlayerJoinInput } from "../mind.ts";
import { shownOrder } from "../chat-place.ts";
import { withRiskWeighed, withStopKept } from "../order-risk.ts";
import type { AgentRelations, HandMark } from "../relations/agent-relations.ts";
import { isMemberBot } from "../order-consent.ts";
import { barredOnly, lendOnly } from "../relations/chest-asks.ts";
import type { ChestAsk } from "../relations/chest-board.ts";
import { endedByGoodbye } from "./goodbye.ts";
import { lineIsToMe, markHeardAt } from "../relations/heard-to-me.ts";
import { placeSaid, withoutAnyPlaceSaid } from "../relations/places.ts";
import { bodyAway } from "../runtime-errors.ts";
import type { BotRuntime, BotSnapshot, PlayerMessage, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { distanceBetween } from "../skills/positions.ts";
import { isStopLine, stopLineIsMine } from "../stop-line.ts";
import type { WhoWasNamed } from "../who-was-named.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import { pensLine } from "../caring-finders.ts";
import { isListedAgent, wordsCarryAnyDistance } from "../words-carry.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { refreshPen } from "./pen-census.ts";
import { answerOnly } from "../village/answer-line.ts";
import type { VillageController } from "../village/controller.ts";
import { asksMe, helpOnly, shownNeed, type HelpHost, type ShownNeed } from "../village/help.ts";
import { asksMyVote, shownVote, voteOnly } from "../village/voter.ts";
import { joinOnly } from "../village/player-talk.ts";
import type { TradePlaces } from "./talk-setup.ts";
import type { Work } from "./work.ts";

/** How long a chat line waits for the pen's census read before it is answered without waiting for the read. */
const CHAT_PEN_WAIT_MS = 2_000;

/**
 * Her pens' census line for a chat reply: the pens are read first, but no longer than CHAT_PEN_WAIT_MS for all of them, and
 * a stop (`signal`) ends the wait at once. The read goes on in the background when it loses the race; a read that wins
 * releases the bound's timer. Each chat read logs `chat pen read: <census|not_loaded|failed|skipped|late> <ms>`: the kind is
 * the nearest pen's read, `skipped` when no pen was due (a stop logs nothing: it is no lost race), so a run's `brain.log`
 * counts them. Undefined without a pen note, or when the line cannot be made.
 */
export async function chatPenLine(memory: AgentMemory, options: Pick<AgentOptions, "runtime" | "log">, snapshot: BotSnapshot, signal: AbortSignal): Promise<string | undefined> {
  if (memory.pens.length === 0) return undefined;
  const startedAt = monotonicNow();
  const read = refreshPen(memory, options.runtime, snapshot, options.log)
    .then((answers) => ({ kind: answers[0]?.answer.kind ?? "skipped" }) as const)
    .catch((error: unknown) => {
      options.log(`could not read her pen for chat: ${String(error)}`);
      return { kind: "failed" } as const;
    });
  const bound = new AbortController();
  const wait = sleepMs(CHAT_PEN_WAIT_MS, AbortSignal.any([signal, bound.signal])).then(() => ({ kind: signal.aborted ? "stopped" : "late" }) as const, () => ({ kind: "stopped" }) as const);
  try {
    const ended = await Promise.race([read, wait]);
    if (ended.kind !== "stopped") options.log(`chat pen read: ${ended.kind} ${Math.round(monotonicNow() - startedAt)}`);
  } finally {
    bound.abort();
  }
  try {
    return pensLine(memory.pens, snapshot.position, Date.now(), snapshot.dimension) ?? undefined;
  } catch {
    return undefined;
  }
}

/** What the talk and the chat routing remember between lines: who is online, the last look at the world, who was a member before their line. */
export interface TalkState {
  /** Who was online at the last look, as spelled in the game: the names a line may hold. */
  onlineNames: readonly string[];
  /** The last look at the world by the conversation check: where players stood when a line carries no distance. */
  lastLook: BotSnapshot | null;
  /** Who the looks list with no position, since when: a line from one of them for 3 s is heard as from beyond talk range. */
  readonly noPositionSince: NoPositionSince;
  /** Whether each speaker (lowercase) was already in the conversation when their last line was heard. */
  readonly memberBeforeLine: Map<string, boolean>;
}

/** What the chat routing reads from the agent it belongs to. `runSignal` is a getter: `Agent.run` replaces the signal at start. */
export interface ChatRoutingHost {
  readonly options: AgentOptions;
  readonly history: ChatLine[];
  readonly inbox: Inbox;
  /** Her own areas and the other bots' near `snapshot` (the list the model reads). */
  areasToShow(snapshot: BotSnapshot): Promise<readonly ProtectedArea[]>;
  /** Her own areas alone (`memory.areas`, what the consent guard reads): the village member rule (Task 3b) reads them, never the shown list. */
  ownAreas(): readonly ProtectedArea[];
  /** Others' sign claims around where `snapshot` stands, read again for this line (the last list when the read fails). */
  refreshClaims(snapshot: BotSnapshot): Promise<readonly SignClaimFact[]>;
  /** Its conversations; null when the brain runs without them. */
  readonly talks: ConversationController | null;
  /** Its relations and trades; null when `settings.relations.enabled` is false. */
  readonly relations: AgentRelations | null;
  /** Its part in a village move; null or absent without a village board or relations. */
  readonly village?: VillageController | null;
  /** What it reads of its village's needs (`village/help.ts`); absent without a village board or relations. */
  readonly help?: HelpHost;
  /** The places told in trades (task 8a2 reads a bot's line's place here); absent in a test host that has none. */
  readonly tradePlaces?: TradePlaces;
  readonly stack: readonly Work[];
  readonly state: TalkState;
  readonly whoWasNamed: WhoWasNamed;
  /** When each player (lower case) last said anything. */
  readonly lastHeard: Map<string, number>;
  activity(): string;
  knownPlaces(): KnownPlace[];
  /** The house the agent calls home (null when it has none); absent when the host does not wire one. */
  home?(): HomeRecord | null;
  /** Whether the objective on top of the stack is an order from someone. */
  orderOnTop(): boolean;
  /** The requests on the stack asked by `name` (any case). */
  openOrdersOf(name: string): number;
  /** The line is the speaker's stop: ends their work and rests (see `Agent.stopAndRest`). */
  stopAndRest(speaker: string): void;
  /** The players it is fighting through a `fight_player` step that a stop from `speaker` ends (the stop word calls those fights off). */
  fightsEndedBy(speaker: string): readonly string[];
  /** Counts one more failure of the model server in a row and returns how long to wait before asking again. */
  modelFailed(error: ModelUnavailable): number;
  resetModelFailures(): void;
  runSignal(): AbortSignal;
  combatStanceView?(snapshot: BotSnapshot): CombatStanceView;
  /** Her pen's census line for this snapshot, undefined without a pen note (read within a bound, ended by `signal`, see Agent). */
  penLine?(snapshot: BotSnapshot, signal: AbortSignal): Promise<string | undefined>;
}

/** Wall time between tries of a chat line while the body is away: a restart is a host process, not server-paced (restarts took 12-30 s in run 3). */
export const CHAT_BODY_WAIT_MS = 5_000;

/** Why a line the body was away for is dropped now (its speaker spoke since, or it is older than CHAT_RETRY_MS), else null: it is asked again. */
function staleReason(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, heardAt: number): string | null {
  if (heard !== undefined && host.inbox.superseded(message.username, heard.seq)) return "its speaker said something since";
  return monotonicNow() - heardAt >= CHAT_RETRY_MS ? "no answer in time" : null;
}

/**
 * Waits out one failure the chat tier asks again: a model outage (its wait is `modelFailed`'s), or a body that is away
 * (a try each CHAT_BODY_WAIT_MS, its wait logged once per line through `bodyWait`). True to ask the line again; false
 * when it is dropped or, in a model outage, left for its speaker's newer lines ({@link leftForNewerLines}); logged here.
 */
async function waitToAskAgain(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, heardAt: number, error: unknown, bodyWait: { logged: boolean }): Promise<boolean> {
  if (error instanceof ModelUnavailable) {
    const delay = host.modelFailed(error);
    if (leftForNewerLines(host, message, heard, error)) return false;
    if (monotonicNow() - heardAt >= CHAT_RETRY_MS) {
      host.options.log(`chat tier unavailable, "${message.message}" dropped (no answer in time): ${error.message}`);
      return false;
    }
    await sleepMs(delay, host.runSignal()).catch(() => undefined);
    return !host.runSignal().aborted;
  }
  const reason = staleReason(host, message, heard, heardAt);
  if (reason !== null) {
    host.options.log(`body away, "${message.message}" dropped (${reason})`);
    return false;
  }
  if (!bodyWait.logged) host.options.log(`chat line "${message.message}" waits for the body: ${String(error)}`);
  bodyWait.logged = true;
  await sleepMs(CHAT_BODY_WAIT_MS, host.runSignal()).catch(() => undefined);
  return !host.runSignal().aborted;
}

/** What the chat tier decided about a line, with the snapshot and talk it was made in (`checked`: the world its trade was last checked on, read after the model call). */
export interface HeardDecision {
  readonly decision: ChatDecision;
  readonly snapshot: BotSnapshot;
  readonly checked?: BotSnapshot;
  /** The id of the talk on when the call was made, absent with none: the reply counts in that talk only. */
  readonly talkId?: string;
  readonly seenOfferId?: string;
  /** The village offer the call was shown, which alone an accept or a refuse may close. */
  readonly villageSeenOfferId?: string;
  /** The chest ask the call was shown (the speaker's to me, or mine to a player), which alone a lend or lent yes or no may answer. */
  readonly chestAsk?: ChestAsk;
  /** The member's need the call was shown, which alone a help yes or no may answer. */
  readonly need?: ShownNeed;
  /** The id of the village vote the call was shown, which alone a vote yes or no may answer. */
  readonly seenVoteId?: string;
  /** What the call was shown of a player speaker, by whose kind a "join" yes or no is applied. */
  readonly player?: PlayerJoinInput;
  /** The open trade with a bot speaker as it was before the model call; absent for a player and with no open trade. */
  readonly handMark?: HandMark;
}

/** Whether the name is another agent of the project (not a player). */
export function isOtherAgent(host: ChatRoutingHost, name: string): boolean {
  return isListedAgent(host.options.otherAgents, name);
}

/**
 * {@link wordsCarryAnyDistance} read from the start options, since a brain may run without conversations or relations.
 * A line between such bots may end with its place (task 8a2); a player's line and a localized chat's never do: their
 * texts stay as they were.
 */
export function wordsCarryToBot(host: ChatRoutingHost, name: string): boolean {
  return wordsCarryAnyDistance({ isAgent: (other) => isOtherAgent(host, other), localized: host.options.localizedChat !== undefined }, name);
}

/**
 * Tells the trades' places the place a bot's line ends with (before the chat call). `takeMessage` tells it per raw line,
 * before the line joins the inbox; `decideHeard` tells it again for the line it decides, which refreshes the place's time,
 * so a place a line carries is not pruned while that line waits or is answered.
 */
function toldPlaceOfLine(host: ChatRoutingHost, message: PlayerMessage): void {
  if (!wordsCarryToBot(host, message.username)) return;
  const at = placeSaid(message.message);
  if (at !== null) host.tradePlaces?.places.told(message.username, at);
}

/** A line as the talk and the chat history keep it: a bot's without its place, which is told to the trades instead. */
export function lineKept(host: ChatRoutingHost, message: PlayerMessage): string {
  return wordsCarryToBot(host, message.username) ? withoutAnyPlaceSaid(message.message) : message.message;
}

/** What each order on the stack from `speaker` (any case) asks: as stored, and without its place words, so a restatement naming no place is that order and another place is a new one. */
export function orderTextsOf(stack: readonly Work[], speaker: string): string[] {
  return stack.filter(({ objective }) => objective.requester?.toLowerCase() === speaker.toLowerCase()).flatMap(({ objective }) => [objective.text, shownOrder(objective, true)]);
}

/** The characters and players a line holds as words (not its speaker), as spelled in the game. */
export function namedIn(host: ChatRoutingHost, message: PlayerMessage): string[] {
  const { persona, otherAgents, knownNames } = host.options;
  const candidates = [persona.username, ...otherAgents.names(), ...(knownNames ?? []), ...host.state.onlineNames, ...(host.talks?.current?.members ?? [])];
  const seen = new Set<string>([message.username.toLowerCase()]);
  return candidates.filter((name) => {
    if (seen.has(name.toLowerCase()) || !namesWord(message.message, name)) return false;
    seen.add(name.toLowerCase());
    return true;
  });
}

/** How far talk goes: what the server carries (Localized Chat), else the persona's own talk distance. */
function talkRangeOf(host: ChatRoutingHost): number {
  return host.options.localizedChat?.range ?? host.options.persona.settings.conversation.stayingDistance;
}

/** Whether a player's line came from within talk range: its distance, else where the last look put them. */
function withinTalkRange(host: ChatRoutingHost, message: PlayerMessage): boolean {
  const distance = lineDistance(message, host.state.lastLook);
  return distance !== undefined && distance <= talkRangeOf(host);
}

/** Who the last look puts beyond talk range; the speaker of a whisper never is, and one whose line carries its distance is judged by it. */
function farFrom(host: ChatRoutingHost, message: PlayerMessage): (name: string) => boolean {
  const range = talkRangeOf(host);
  return (name) => {
    if (name.toLowerCase() === message.username.toLowerCase()) {
      if (message.channel === "whisper") return false;
      if (message.distance !== undefined) return message.distance > range;
    }
    return beyondTalkRange(name, host.state.lastLook, host.state.noPositionSince, range, monotonicNow());
  };
}

/**
 * Who the agent hears at all; whether a message is meant for it is the chat tier's call (no name needed). Another
 * agent is heard only inside a conversation: a member of it, or a line naming this character or a member (an opening
 * or a join, see {@link AgentOptions.otherAgents}).
 */
function hears(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, named: readonly string[]): boolean {
  const speaker = message.username.toLowerCase();
  const agent = isOtherAgent(host, message.username);
  // A line naming her makes its speaker a member: whether they already were is what a request of theirs is judged by. A line read again was looked at then, and the talk holds its first part already.
  const again = heard?.readAgain === true;
  if (!again) host.state.memberBeforeLine.set(speaker, host.talks?.isMember(message.username) === true);
  // The answer to an offer comes by whisper, naming nobody: it is heard, and joins no conversation (collaboration S1). A
  // proposing whisper that names me opens a talk with its speaker when I am in none (plan 2026-12-23-collab-s1-move-in
  // Task 5g); in a talk with another bot it stays as it was.
  const proposal = message.channel === "whisper" && host.talks?.isMember(message.username) !== true && host.village?.talk.proposedToMe(message.username) === true;
  const idle = host.talks?.current === null;
  const namesMe = named.some((name) => name.toLowerCase() === host.options.persona.username.toLowerCase());
  if (proposal && !(idle && namesMe)) return true;
  // So is the whisper of a bot that asks for items out of my chest, asks me to fetch some, or asks my vote: it joins a
  // conversation only when it names me (specs 2026-12-23-collab-s2a-chests D4, -s2b-needs D5 and -s4-votes D3).
  const asked = message.channel === "whisper" && host.talks?.isMember(message.username) !== true && (host.relations?.chests?.awaits(message.username) === true || asksMe(host.help, message.username) || asksMyVote(host.help, message.username));
  if (asked && !namesMe) return true;
  // A village question is no answer to her goodbye: the talk she closed with its speaker does not keep it from opening one, as any line naming her.
  if (proposal || asked) host.talks?.forgetGoodbye(message.username);
  host.talks?.heard(message.username, lineKept(host, again ? { ...message, message: heard.lastLine } : message), named, message.channel, !agent && withinTalkRange(host, message), farFrom(host, message));
  return !agent || host.talks?.isMember(message.username) === true;
}

/**
 * What becomes of a reply that is ready: `say` it; `drop` it (a stop word came since, or another member answered a line
 * that did not name her); or read the line `again` with what its speaker added since. A plain answer to a person is said
 * all the same: it was asked for, and what they said next is answered after it. So is a line read again once already. A
 * stop is acted on at once whatever its line becomes; a request it carries is read again with the rest.
 */
export function replyFate(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, decision: ChatDecision, named: readonly string[]): "say" | "drop" | "again" {
  if (heard === undefined) return "say";
  const { inbox } = host;
  const [self, speaker] = [host.options.persona.username.toLowerCase(), message.username.toLowerCase()];
  if (inbox.stoppedSince(speaker, heard.seq)) return "drop";
  const toHer = message.addressed || message.channel === "whisper" || named.some((name) => name.toLowerCase() === self);
  const others = host.talks?.current?.members.filter((name) => ![self, speaker].includes(name.toLowerCase())) ?? [];
  if (!toHer && inbox.spokeSince(others, heard.seq)) return "drop";
  if (!inbox.wentOn(speaker, heard.seq) || heard.readAgain === true) return "say";
  if (decision.route === "stop") return decision.request.trim() === "" ? "drop" : "again";
  if (decision.route === "ignore") return "drop";
  return decision.route === "talk" && decision.trade === undefined && !isOtherAgent(host, message.username) ? "say" : "again";
}

/** Puts a line back in front of what its speaker said since: it leaves the history, where the joined message brings it back. False when nothing of theirs waits any more: the line is not read again. */
export function readAgain(host: ChatRoutingHost, heard: Heard): boolean {
  if (!host.inbox.putBack(heard)) return false;
  const kept = lineKept(host, heard.message);
  const at = host.history.findLastIndex((line) => line.speaker === heard.message.username && line.text === kept);
  if (at !== -1) host.history.splice(at, 1);
  return true;
}

/** The model server gave no answer about a line: whether to give the line up for now, because its speaker went on (it is read again with what they said, unless a stop word came). */
function leftForNewerLines(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, error: ModelUnavailable): boolean {
  if (heard === undefined || heard.readAgain === true || !host.inbox.wentOn(message.username, heard.seq)) return false;
  const stopped = host.inbox.stoppedSince(message.username, heard.seq);
  host.options.log(`chat tier unavailable, "${message.message}" ${stopped ? "dropped (a stop word came since)" : "is read again with what its speaker said since"}: ${error.message}`);
  if (!stopped) readAgain(host, heard);
  return true;
}

/**
 * In a conversation of three or more, not every member answers every line (spec 2026-10-18): a line naming members
 * but not her is only recorded; a line naming nobody is answered after a random wait, unless a member spoke meanwhile.
 * True: go on to the chat tier.
 */
async function conversationGate(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, named: readonly string[]): Promise<boolean> {
  const talk = host.talks?.current;
  if (talk === null || talk === undefined || talk.members.length < 3) return true;
  const { persona, log } = host.options;
  const self = persona.username.toLowerCase();
  if (message.addressed || message.channel === "whisper" || named.some((name) => name.toLowerCase() === self)) return true;
  if (named.some((name) => host.talks?.isMember(name))) {
    log(`  group: ${message.username} named ${named.join(", ")}, not me: recorded, no answer`);
    return false;
  }
  if (host.relations?.chests?.awaitsPlayer(message.username) === true) return true;
  const [from, to] = persona.settings.conversation.groupReplyJitterMs;
  await sleepMs(from + (host.options.random ?? Math.random)() * (to - from), host.runSignal()).catch(() => undefined);
  const others = (host.talks?.current?.members ?? []).filter((name) => name.toLowerCase() !== self);
  if (heard !== undefined && host.inbox.spokeSince(others, heard.seq)) {
    log("  group: a member spoke meanwhile, no answer");
    return false;
  }
  return true;
}

/** Whether the line is heard, may be answered now, and what the chat tier decides; the speaker counts as waiting meanwhile (requests made to them are not ignored). */
export async function decideHeard(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, heardAt: number, talkedTo: { name: string; secondsAgo: number } | undefined, named: readonly string[]): Promise<HeardDecision | null> {
  const release = host.inbox.hold(message.username);
  const call = { made: false };
  try {
    if (!hears(host, message, heard, named)) return null;
    toldPlaceOfLine(host, message);
    if (endedByGoodbye(host, message)) return null;
    if (!(await conversationGate(host, message, heard, named))) return null;
    const chat = await decideChat(host, message, heard, heardAt, talkedTo, call);
    // Marked before the release below: the waiting hold must not end before the mark, or the request expires unheard.
    // A tier that could not read the line gives the speaker the benefit of the doubt; a line refused above marks nothing.
    const markAt = markHeardAt(chat, { aborted: host.runSignal().aborted, readAt: heard?.readAt ?? heardAt, justTalkedToAnother: talkedTo !== undefined, self: host.options.persona.username.toLowerCase() });
    if (markAt !== null) host.relations?.heardFrom(message.username, wallTimeOf(markAt));
    return chat;
  } finally {
    release();
    if (heard !== undefined && !call.made) host.options.speakerBudget?.refund(message.username); // the token the inbox took bought no chat model call
  }
}

/** A reply once its trades were checked; `checked`: the world its own trade was last checked on. */
type CheckedReply = Pick<HeardDecision, "decision" | "checked">;

/**
 * The chat tier's first answer as it goes on: its trades checked, then its order weighed. An answer to a chest ask, need,
 * vote, move or player's asking takes on no order or trade of its own, a reply to a chest ask it may not lend for takes on
 * no order, and a second answer (a refused trade's line, a weighed order) is held to the same.
 */
async function checkedReply(host: ChatRoutingHost, first: ChatDecision, input: ChatInput, village: ChatInput["village"], heard: Heard | undefined, heardAt: number): Promise<CheckedReply> {
  const { log } = host.options;
  const speaker = input.message.username;
  const answersOnly = (reply: ChatDecision): ChatDecision => joinOnly(barredOnly(voteOnly(helpOnly(lendOnly(answerOnly(reply, village, log), speaker, log), speaker, log), input, speaker, log), input.chest?.barred !== undefined, speaker, log), speaker, log);
  const traded = await withTradesChecked(host, answersOnly(first), input, heardAt);
  const weighed = await withOrderWeighed(host, { ...traded, decision: answersOnly(traded.decision) }, input, heard, heardAt);
  return { ...weighed, decision: answersOnly(weighed.decision) };
}

/**
 * The checked reply with the risk of its order weighed: after the trade checks, which may turn a trade into a plain order;
 * a reply that will not be said is not weighed. A second answer has its trade or errand checked as the first one's was; it
 * is not weighed again, and a stop stays one.
 */
async function withOrderWeighed(host: ChatRoutingHost, reply: CheckedReply, input: ChatInput, heard: Heard | undefined, heardAt: number): Promise<CheckedReply> {
  const { decision } = reply;
  if (replyFate(host, input.message, heard, decision, namedIn(host, input.message)) !== "say") return reply;
  const { mind, log } = host.options;
  const weighed = await withRiskWeighed(decision, input, { mind, log, signal: host.runSignal() });
  if (weighed === decision) return reply;
  const second = await withTradesChecked(host, weighed, input, heardAt);
  return { ...reply, ...second, decision: weighed.route === "stop" ? withStopKept(second.decision) : second.decision };
}

/** `tradesChecked`; a stop whose check fails is kept, with nothing it takes on: what they want ended ends. Any other reply's failure is the caller's. */
async function withTradesChecked(host: ChatRoutingHost, reply: ChatDecision, input: ChatInput, heardAt: number): Promise<CheckedReply> {
  return await tradesChecked(host, reply, input, heardAt).catch((error: unknown): CheckedReply => {
    if (reply.route !== "stop" || host.runSignal().aborted) throw error;
    host.options.log(`  its trade could not be checked: the stop is kept, nothing it takes on is (${String(error)})`);
    const { trade: _trade, errand: _errand, ...stop } = reply;
    return { decision: { ...stop, request: "" } };
  });
}

/** A reply as its trades stand: an answer to an offer read out of its words, a swap it is sent to make judged, its own trade checked on the world as it is now. */
async function tradesChecked({ relations, runSignal }: ChatRoutingHost, reply: ChatDecision, input: ChatInput, heardAt: number): Promise<CheckedReply> {
  if (relations === null) return { decision: reply };
  const signal = runSignal();
  const decision = await relations.withErrandJudged(await relations.withSpokenAnswer(reply, input, signal), input, signal);
  if (decision.trade === undefined) return { decision };
  const traded = await relations.checkedTrade(decision, input, { speaker: input.message.username, heardAt: wallTimeOf(heardAt), snapshot: input.snapshot, signal });
  return { decision: traded.decision, checked: traded.snapshot };
}

/**
 * The chat tier's decision about `message` (a trade in it checked), with the snapshot and conversation it was made
 * in, or null when there is none to act on. A model server that does not answer is waited for and asked again while
 * the line is under {@link CHAT_RETRY_MS} old and its speaker has said nothing since (then it is read again with the newer
 * lines). A body that is away (stopped, its session lost, or restarted: {@link bodyAway}) is waited for too, a try each
 * {@link CHAT_BODY_WAIT_MS}, and logged once when the wait starts; a line its speaker followed up meanwhile is dropped
 * there. A stop of the agent ends either wait at once. Any other failure drops the line, as it always did.
 */
export async function decideChat(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, heardAt: number, talkedTo: { name: string; secondsAgo: number } | undefined, call: { made: boolean } = { made: false }): Promise<HeardDecision | null> {
  const { persona, mind, log, runtime } = host.options;
  const { state } = host;
  const bodyWait = { logged: false };
  for (;;) {
    try {
      const snapshot = await runtime.status();
      host.relations?.trades.saw(snapshot);
      state.onlineNames = snapshot.players.map((player) => player.username);
      noteNoPosition(state.noPositionSince, snapshot.players, monotonicNow());
      const conversation = host.talks?.facts();
      const talkId = host.talks?.current?.id;
      const claimEveryoneLine = host.options.everyone?.claimFor(message, snapshot, persona.username, heard?.lastLine ?? message.message);
      // A shout with no server distance is as far as the speaker is seen in this snapshot: the model is told how far it came, straight, as the players list prints it (a whisper carries any distance, so it is not).
      // Past a chat mod's talk range, which counts block by block, it is told the range's measure: "beyond your talk range" is judged on the number.
      const seenAt = positionOf(snapshot, message.username);
      const distance = lineDistance(message, snapshot);
      const blocks = distance ?? 0;
      const pastRange = host.options.localizedChat !== undefined && blocks > host.options.localizedChat.range;
      const heardMessage = message.channel === "chat" && message.distance === undefined && seenAt !== null ? { ...message, distance: pastRange ? blocks : distanceBetween(snapshot.position, seenAt) } : message;
      const farAway = message.channel === "chat" && heardFarAway(message, snapshot, state.noPositionSince, monotonicNow());
      // A speaker not in the player list (a spectator, one who just left) is told as far, but their line stays open to her.
      // A bot words carry to is never far talk: its line in a talk with me is mine to read wherever it stands.
      const beyondTalk = message.channel === "chat" && !wordsCarryToBot(host, message.username) && (distance === undefined ? beyondTalkRange(message.username, snapshot, state.noPositionSince, talkRangeOf(host), monotonicNow()) : distance > talkRangeOf(host));
      const open = host.openOrdersOf(message.username);
      const claims = await host.refreshClaims(snapshot);
      const pen = await host.penLine?.(snapshot, host.runSignal()).catch(() => undefined);
      await host.village?.atStatus(snapshot);
      const village = host.village?.talk.chatInput(message.username, snapshot);
      const chest = await host.relations?.chests?.shown(message.username, snapshot);
      const need = shownNeed(host.help, message.username, persona.preferences);
      const vote = shownVote(host.help, host.relations, message.username);
      const player = host.village?.players.chatInput(message.username, snapshot);
      // The place a bot told in its line, for a request of it that the model writes from where it is not seen (task 8a2).
      const heardPlace = wordsCarryToBot(host, message.username) ? host.tradePlaces?.places.of(message.username) ?? null : null;
      const ownStock = await host.relations?.ownStock(snapshot);
      const shownAreas = await host.areasToShow(snapshot);
      // Task 3b: a bot recorded as a member of her village (the share rule of order-consent `isMemberBot`, read from her own areas as the guard reads them) is named in the trust line.
      const otherAgents = host.options.otherAgents.names();
      const villagers = otherAgents.filter((name) => isMemberBot(name, { persona, otherAgents, areas: host.ownAreas() })).sort();
      const input: ChatInput = {...(chest?.facts !== undefined && { chest: chest.facts }), ...(need !== undefined && { need: need.facts }), ...(vote !== undefined && { vote }), ...(player !== undefined && { player }), persona, message: heardMessage, ...(heardPlace !== null && { heardPlace }), ...(host.home !== undefined && { home: host.home() }), ...(pen !== undefined && { pen }), ...(farAway && { heardFarAway: true }), ...(beyondTalk && { beyondTalk: true }), fromAgent: isOtherAgent(host, message.username), ...(heard !== undefined && heard.dropped > 0 && { unreadLines: heard.dropped }), ...(open > 0 && { speakerOrders: { open, max: persona.settings.chat.openOrdersPerRequester, texts: orderTextsOf(host.stack, message.username) } }), history: host.history.slice(0, -1), snapshot, combatStance: host.combatStanceView?.(snapshot), activity: host.activity(), places: host.knownPlaces(), areas: [...shownAreas], ...(villagers.length > 0 && { villagers }), claims, canWait: host.orderOnTop(), knownNames: host.options.knownNames ?? [], ...(talkedTo !== undefined && { talkedTo }), ...(conversation !== undefined && { conversation }), ...(claimEveryoneLine !== undefined && { claimEveryoneLine }), ...host.relations?.chatFields(message.username, conversation?.others ?? [], snapshot, ownStock, village?.offered === true || vote !== undefined || player?.kind === "answer"), ...(village !== undefined && { village }) };
      const handMark = isOtherAgent(host, message.username) ? host.relations?.handMark(message.username) ?? null : null;
      call.made = true; // a call may go out (and fail) below: the speaker's token stays spent, a retry takes no second one
      const first = await mind.chat(input, host.runSignal());
      call.made = first.asked !== false;
      if (call.made) host.relations?.chests?.heard(chest?.ask);
      const { decision, checked } = await checkedReply(host, first, input, village, heard, heardAt);
      host.resetModelFailures();
      return { decision, snapshot, ...(checked !== undefined && { checked }), ...(talkId !== undefined && { talkId }), ...(handMark !== null && { handMark }), ...(input.relations?.seenOfferId !== undefined && { seenOfferId: input.relations.seenOfferId }), ...(village?.seenOfferId !== undefined && { villageSeenOfferId: village.seenOfferId }), ...(chest?.ask !== undefined && { chestAsk: chest.ask }), ...(need !== undefined && { need }), ...(vote !== undefined && { seenVoteId: vote.id }), ...(player !== undefined && { player }) };
    } catch (error) {
      if (host.runSignal().aborted) return null;
      if (!(error instanceof ModelUnavailable) && !bodyAway(error)) {
        log(`chat tier failed on "${message.message}": ${String(error)}`);
        return null;
      }
      if (!(await waitToAskAgain(host, message, heard, heardAt, error, bodyWait))) return null;
    }
  }
}

/** One line the poll read: noted as heard, offered to the relations and the shared chat, and queued for the chat tier. Returns false when it is not to be queued (its own line coming back). */
export function takeMessage(host: ChatRoutingHost, message: PlayerMessage): boolean {
  const { persona, everyone } = host.options;
  // Its own line coming back is never a member's: it must not reset a silence or wake its own chat.
  if (message.username.toLowerCase() === persona.username.toLowerCase()) return false;
  host.lastHeard.set(message.username.toLowerCase(), monotonicNow());
  host.relations?.trades.heardLine(message.username, Date.now(), message.distance ?? null);
  // Only a line spoken to me answers an ask (owner 2026-10-29); the ones the code cannot tell are read by the chat tier (decideHeard).
  const [self, named] = [persona.username.toLowerCase(), namedIn(host, message)];
  if (lineIsToMe(message, { self, isMember: host.talks?.isMember(message.username) === true, named }))host.relations?.heardFrom(message.username);
  if (message.channel === "chat") everyone?.heard(message.username, message.message, persona.username, message.distance ?? null);
  stopAtOnceOnStopWord(host, message);
  toldPlaceOfLine(host, message);
  const toHer = message.addressed || message.channel === "whisper" || named.some((name) => name.toLowerCase() === self);
  host.inbox.push(message, toHer ? "her" : named.length > 0 ? "others" : undefined);
  return true;
}

/** How long a stop word's call-off of a fight may take before it is given up (the stop itself never waits for it). */
const CALL_OFF_BOUND_MS = 5_000;

/** Calls the fight with `player` off, bounded; a failure or a silence is logged once and changes nothing else. */
export async function callOffFightOnStop(runtime: Pick<BotRuntime, "callOffFight">, log: (line: string) => void, player: string): Promise<void> {
  const limit = new AbortController();
  const silent = sleepMs(CALL_OFF_BOUND_MS, limit.signal).then(() => { throw new Error(`no answer in ${CALL_OFF_BOUND_MS / 1_000} s`); });
  try {
    await Promise.race([runtime.callOffFight(player), silent]);
  } catch (error) {
    log(`stop word: call-off of the fight with ${player} failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    limit.abort();
  }
}

/** A line that is only an owner's stop word, and is hers, ends the speaker's work at once, with no model call and no speaker token; the line still goes to the chat tier. */
function stopAtOnceOnStopWord(host: ChatRoutingHost, message: PlayerMessage): void {
  const { persona, stopWords, log, journal } = host.options;
  const named = namedIn(host, message);
  if (!isStopLine(message.message, stopWords ?? [], named)) return;
  const heard = !isOtherAgent(host, message.username) || host.talks?.isMember(message.username) === true;
  if (!stopLineIsMine({ named, self: persona.username, channel: message.channel, heard, speakerHasOrder: host.openOrdersOf(message.username) > 0, talkedToOther: host.whoWasNamed.peek(message, monotonicNow()) !== undefined || host.whoWasNamed.lastNamedIsOther(host.inbox.waitingLines(message.username)) })) return;
  // The stop word is the owner's "stop fighting" (spec O3): it drops the mark of the fights it ends. Started first and not awaited: the stop is at once.
  for (const player of host.fightsEndedBy(message.username)) void callOffFightOnStop(host.options.runtime, host.options.log, player);
  host.stopAndRest(message.username);
  log(`stop word from ${message.username}: stopped at once (${host.inbox.dropWaitingFrom(message.username)} earlier lines dropped)`);
  journal?.({ kind: "stop", speaker: message.username, text: message.message, channel: message.channel });
}
