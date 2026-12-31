// What the agent does with one line it heard: the chat tier's decision, its reply, its trade, and the order it makes of a request.
import { offeredActivity } from "../activities.ts";
import { shownOrder } from "../chat-place.ts";
import { countedAnswers } from "../chat-reply.ts";
import { repeatsOrder, tradeDecides } from "../chat-reply-checks.ts";
import type { ChatDecision, ChatLine, Objective } from "../mind.ts";
import { monotonicNow, wallTimeOf } from "../monotonic-clock.ts";
import { noteLineSaid } from "./goodbye.ts";
import { holdsForPartner } from "../relations/handoff.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import type { ChestAnswer, ChestAsk, LendNo } from "../relations/chest-board.ts";
import { withoutTrade } from "../relations/chat-trade.ts";
import { askFromReply } from "../relations/heard-to-me.ts";
import { orderVerdict, refuseAsks, turnedDown } from "../relations/order-refusal.ts";
import { reachedBy } from "../relations/checks.ts";
import { placedLine, withoutAnyPlaceSaid } from "../relations/places.ts";
import type { TradeAsks } from "../relations/trading.ts";
import type { BotSnapshot, PlayerMessage, Position } from "../runtime-client.ts";
import type { Heard } from "../inbox.ts";
import { answerNeed } from "../village/help.ts";
import { castShownVote } from "../village/voter.ts";
import { decideHeard, isOtherAgent, lineKept, namedIn, orderTextsOf, readAgain, replyFate, wordsCarryToBot, type ChatRoutingHost, type HeardDecision } from "./chat-routing.ts";
import { topWork } from "./stack.ts";
import type { TradePlaces } from "./talk-setup.ts";
import { isOwnGoal, type Work } from "./work.ts";

/** What handling one line asks of the agent it belongs to. */
export interface HandleHost extends ChatRoutingHost {
  readonly asks: TradeAsks;
  readonly tradePlaces: TradePlaces;
  /** Puts the line in the chat history, and returns it. */
  remember(speaker: string, text: string): ChatLine;
  annotate(line: ChatLine, to: readonly string[]): void;
  /** `since`: when the message being answered was heard. Resolves once the line is sent. `place`: what it ends with. */
  speak(text: string, since: number, to: readonly string[], whisperTo: string | null, shout: boolean, place?: Position): Promise<void>;
  take(objective: Objective, whisperTo: string | null, duringTrade?: string): void;
  queue(objective: Objective, whisperTo: string | null, duringTrade?: string): void;
}

/** The part of a decision about a line that the order and the trade need: its speaker's trade, its taken form and its type. */
interface LineOutcome {
  readonly decision: ChatDecision;
  readonly lineDecision: ChatDecision;
  readonly routed: "act" | "later";
  readonly tradeId: string | null;
  /** A turned-down yes left unsaid: a bot asker was told "refused" then. */
  readonly unspoken: boolean;
}

/**
 * Reacts to one incoming message. Returns once the reply is queued, not spoken, so "stop" is never stuck behind work.
 * `heard`: the message as the inbox gave it; when its speaker has said something since, {@link replyFate} tells whether
 * the reply is said, dropped, or the line read again (a "stop" still stops: only its line is dropped).
 */
export async function handleLine(host: HandleHost, message: PlayerMessage, heard?: Heard): Promise<void> {
  const heardAt = monotonicNow();
  host.lastHeard.set(message.username.toLowerCase(), heardAt);
  const { log } = host.options;
  const line = host.remember(message.username, lineKept(host, message));
  const talkedTo = host.whoWasNamed.note(message, heardAt);
  const named = namedIn(host, message);
  const chat = await decideHeard(host, message, heard, heardAt, talkedTo, named);
  if (chat === null) return;
  // `snapshot` is the chat call's start (the payment baseline of a trade it makes); `checked` is the world after the model call.
  const { decision: read, snapshot, checked, talkId: talkAtCall, seenOfferId, villageSeenOfferId, chestAsk, need, seenVoteId } = chat;
  using reply = new ReplyOut();
  const count = (): Promise<ChatDecision> => countAnswers(host, chat, message.username, reply.out);
  const seen = { heardAt: wallTimeOf(heardAt), ...(seenOfferId !== undefined && { seenOfferId }) };
  // Its speaker went on while the model thought: what they asked may have changed (spec 2026-10-09-chat-handling, A), but it is never left unanswered (ticket 27).
  const fate = replyFate(host, message, heard, read, named);
  // What they said of my requests counts even if the reply below is dropped: it was said. So does an answer to their
  // offer, chest ask, need or vote. A line put back to be read again is counted at that reading, if it comes.
  const decision = fate === "again" ? read : await count();
  const { route } = decision;
  const request = route === "act" || route === "later" ? ` ${JSON.stringify(decision.request)}` : "";
  log(`${message.username}: ${JSON.stringify(message.message)} -> ${route}${request}, say ${JSON.stringify(decision.say)}${decision.type === undefined ? "" : ` (${decision.type})`}`);
  // Whom it read the line as spoken to stays with the line: a follow-up is read in that light (live 2026-10-04:
  // "fix it now" after "Opus, Vex is going through the ocean" was taken by Vex).
  if (decision.to !== undefined) host.annotate(line, decision.to);
  // A "stop" that carries a request stops what runs (if anything), then the request is the order (live 2026-10-11, L7:
  // "release that area" routed stop while idle, and the area stayed; a busy agent dropped it the same way).
  const carriesRequest = decision.route === "stop" && decision.request.trim() !== "";
  const routed = carriesRequest ? "act" : decision.route;
  const superseded = fate !== "say";
  const overtaken = !superseded && overtakenByHandOver(host, { ...chat, decision });
  const restated = superseded ? decision : host.relations?.withoutRestatement(decision, message.username, seen.heardAt) ?? decision;
  const unspoken = !superseded && isTurnedDownYes(host, message.username, restated);
  // A whisper of someone outside the running talk is no line of it, and neither is its reply: it counts in no talk.
  const aside = message.channel === "whisper" && host.talks?.isMember(message.username) !== true;
  const talkId = aside ? undefined : talkAtCall;
  host.options.journal?.({ kind: "chat", speaker: message.username, text: message.message, channel: message.channel, lines: heard?.lines ?? 1, ...(heard !== undefined && heard.dropped > 0 && { dropped: heard.dropped }), ...(heard !== undefined && heard.heldMs >= 1_000 && { heldMs: heard.heldMs }), route, say: decision.say, superseded, ...(overtaken && { overtaken }), ...(unspoken && { unspoken }), ...(decision.secondLook !== undefined && { secondLook: decision.secondLook }), ...(talkId !== undefined && { conversation: talkId }), ...(decision.to !== undefined && { to: decision.to }), ...(decision.place !== undefined && { place: decision.place }), ...(decision.startsNow !== undefined && { startsNow: decision.startsNow }), ...(decision.type !== undefined && { type: decision.type }) });
  if (fate !== "say") {
    const kept = await dropSuperseded(host, decision, fate, message.username, snapshot, seen);
    if (fate === "again" && (kept || heard === undefined || !readAgain(host, heard))) await count();
    return;
  }
  if (isForOneNamedBefore(host, message.username, decision, talkedTo) || routed === "ignore") return;
  // An overtaken line is not said, so it proposes and cancels no move either; what it answered was counted above.
  if (overtaken) {
    dropOvertaken(host, decision, message.username, talkId);
    return tellAskerOfTalkedNo(host, message, restated);
  }
  // An unspoken yes is no line of hers: it opens no request and counts for nothing in the talk; its goodbye still ends it.
  // It is told to nobody, so it proposes and cancels no move either.
  const unsaid = unspoken ? { ...decision, say: "" } : decision;
  const { going, spoken, whisperTo, onSaid } = lineToSay(host, message, { decision, unsaid, seenOfferId, villageSeenOfferId }, snapshot);
  // The silence is all a bot asker gets, so it is told "refused" here, whatever then refuses the order (review 2026-12-24).
  if (unspoken && isOtherAgent(host, message.username)) host.relations?.askAnswered(message.username, lineKept(host, message), "refused");
  const said = sayReply(host, spoken, message.username, { since: heard?.readAt ?? heardAt, whisperTo, at: (checked ?? snapshot).position }); // typing counts from the read time: the burst window and the model's wait were typing (spec 2026-11-18 D4)
  reply.sending(said);
  onSaid?.(said);
  noteLineSaid(host, spoken, message.username, talkId);
  openRequestsOnceSaid(host, said, spoken, message.username, whisperTo, snapshot);
  // A stop with a request stops the work before `decided`: the give the line's own trade pushes is no work to stop (spec 2026-11-07-gift-asked-for D4).
  if (carriesRequest && host.stack.length > 0) host.stopAndRest(message.username);
  const lineDecision = going === decision ? restated : host.relations?.withoutRestatement(going, message.username, seen.heardAt) ?? going;
  const tradeId = lineDecision.trade === undefined ? null : await host.relations?.decided(lineDecision, message.username, snapshot, { ...seen, asked: routed === "act" || routed === "later" }) ?? null;
  // A trade proposed to the bot (or agreed with it) ends the pause of its own trading objectives.
  if (tradeId !== null) host.asks.resume();
  // A reply to the chest ask, need or vote of a bot outside the running talk is no line of that talk: the talk stays as it was (specs 2026-12-23-collab-s2a-chests D4, -s2b-needs D5, -s4-votes D3).
  const ofTalk = (chestAsk === undefined && need === undefined && seenVoteId === undefined) || host.talks?.isMember(message.username) === true;
  spokeInConversation(host, spoken, message.username, ofTalk ? talkId : undefined);
  // A stop word came during the trade decision: the order is not taken (the stop route below still stops). Anything else they said since is read next: the yes was said, so it holds.
  if ((routed === "act" || routed === "later") && heard !== undefined && host.inbox.stoppedSince(message.username, heard.seq)) return void log("  superseded during the trade decision: no order taken");
  // A stop ends the speaker's work and the character's own goals only, the other players' queued orders stay, with or
  // without a request (owner, 2026-10-16, review R18, SF4: "a stop ends only the speaker's work").
  if (routed === "stop") host.stopAndRest(message.username);
  // A line that made a trade is that trade's action: its hand-off is what she does, not an order on top whose give the trade never sees (live 2026-10-19, B1).
  if ((routed === "act" || routed === "later") && tradeId !== null) {
    log(`the request is trade ${tradeId}: no order taken (${JSON.stringify(decision.request)})`);
    return;
  }
  if (routed !== "act" && routed !== "later") return tellAskerOfTalkedNo(host, message, lineDecision);
  takeRequest(host, message, { decision: going, lineDecision, routed, tradeId, unspoken }, whisperTo, checked ?? snapshot);
}

/**
 * When the reply to a line is out, for what code says after it: once the line it sends is sent, or, when it sends none,
 * as soon as the line is done with (`using`).
 */
class ReplyOut implements Disposable {
  readonly out: Promise<void>;
  private resolve!: () => void;
  private reject!: (error: unknown) => void;
  private sends = false;

  constructor() {
    this.out = new Promise<void>((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
    this.out.catch(() => undefined); // a line that could not be sent, with nothing waiting for it
  }

  sending(said: Promise<void>): void {
    this.sends = true;
    said.then(this.resolve, this.reject);
  }

  [Symbol.dispose](): void {
    if (!this.sends) this.resolve();
  }
}

/**
 * Counts what the line says of my requests, and its answer to an offer, chest ask, need, vote or player's asking. Returns
 * the decision as it goes on from here: an accept the village code does not agree is said as nothing, and a player's line
 * another bot took is answered with nothing. `replied`: resolves once the reply is out ({@link ReplyOut}).
 */
async function countAnswers(host: HandleHost, chat: NonNullable<Awaited<ReturnType<typeof decideHeard>>>, speaker: string, replied: Promise<void>): Promise<ChatDecision> {
  const { decision, snapshot, villageSeenOfferId, chestAsk, need, seenVoteId, player } = chat;
  const { log } = host.options;
  const read = countedAnswers(decision);
  await host.relations?.answered(read, speaker);
  // The chat call was told the roll turned the speaker down, but a reply read some other way (held, left alone) was never sent back for its yes.
  const rolled = turnedDown(host.relations, speaker);
  // No roll decides an ask of the speaker's own goods back.
  const open = rolled ? refuseAsks(read, chestAsk?.back) : read;
  if (rolled) journalRolledHelp(host, speaker, read);
  const answered = await host.village?.talk.answer(open, speaker, villageSeenOfferId, snapshot) ?? open;
  const errand = answerNeed(host.help, answered.help, need, log);
  if (errand !== null) takeErrand(host, errand);
  // A host's yes may pass the vote and agree the move: the cards are written now, as after an accept.
  if (castShownVote(host.help, answered.vote, seenVoteId, speaker, log)) await host.village?.atStatus(snapshot);
  if (answered.lend !== undefined) {
    const taken = await answerChestAsk(host, speaker, { lend: answered.lend, counts: answered.lendCounts }, chestAsk, snapshot);
    // A row only where the answer is taken: a roll's no has its "rolled" why whatever the board says; `by: model` is a no the model said and the roll did not turn.
    if (taken?.lend === "no") {
      const why = rolled && chestAsk?.back !== true ? "rolled" : taken.why;
      if (why !== undefined) journalNoAsk(host, speaker, "lend", why, read.lend === "no" && read.refusedByCode?.lend !== true ? "model" : "code");
    }
  }
  // An ask the call was told it may not lend for has no "lend" field: its no is the code's.
  const barred = host.relations?.chests?.answerBarred(speaker, chestAsk);
  if (barred?.lend === "no" && barred.why !== undefined) journalNoAsk(host, speaker, "lend", barred.why, "code");
  // A player's words on my own ask, or on what they lent me (spec 2026-12-23-collab-s2a-chests D10): no roll applies to them.
  if (answered.lent !== undefined) host.relations?.chests?.playerAnswered(speaker, answered.lent, chestAsk, answered.lentCounts);
  // A player who asks to live there, or answers an invitation (players-in-villages D3, D4): the word or the vote, and what is left to say.
  if (answered.join === undefined || player === undefined || host.village === undefined || host.village === null) return answered;
  return { ...answered, say: (await host.village.players.apply(speaker, answered.join, answered.say, player, replied)).say };
}

/**
 * The journal row of a need the roll turned down (spec 2026-12-26-collab-share-and-lend Task 7): a yes the code refused
 * (`refusedByCode`, set where the yes was turned to a no) is `by: code`; a no the model said is its own (`by: model`).
 * The chest ask's row is written where its answer is taken (`countAnswers`).
 */
function journalRolledHelp(host: HandleHost, speaker: string, read: ChatDecision): void {
  if (read.help === "yes" || read.help === "no") journalNoAsk(host, speaker, "help", "rolled", read.help === "no" && read.refusedByCode?.help !== true ? "model" : "code");
}

/** One journal row of an ask that ends no: `why` the roll's, or the code's `LendNo`; `by` the model when it said the no. */
function journalNoAsk(host: HandleHost, speaker: string, ask: "lend" | "help", why: "rolled" | LendNo, by: "model" | "code"): void {
  host.options.journal?.({ kind: "ask_refused", speaker, ask, why, by });
}

/**
 * My answer to a chest ask. A yes is counted again on the world as it is now: what was promised or left the bag during
 * the model call is not lent. With no look around, the yes is not taken. `heard`: the world the chat call saw.
 */
async function answerChestAsk(host: HandleHost, speaker: string, { lend, counts }: { readonly lend: NonNullable<ChatDecision["lend"]>; readonly counts: ChatDecision["lendCounts"] }, ask: ChestAsk | undefined, heard: BotSnapshot): Promise<ChestAnswer | undefined> {
  const { runtime, log } = host.options;
  let now = heard;
  if (lend === "yes") {
    try {
      now = await runtime.status();
    } catch (error) {
      log(`could not look around before lending, so my yes to ${speaker}'s chest ask is not taken: ${String(error)}`);
      return undefined;
    }
  }
  return host.relations?.chests?.answer(speaker, lend, ask, now, counts);
}

/**
 * A line naming nobody, soon after its speaker named another character, is that character's unless the model read it as
 * spoken to her or to everyone (owner, 2026-10-11, L6: Ayla answered "thanks, no rush" meant for Vex although the fact
 * was in her input).
 */
function isForOneNamedBefore(host: HandleHost, speaker: string, decision: ChatDecision, talkedTo: ReturnType<HandleHost["whoWasNamed"]["note"]>): boolean {
  const { persona, log } = host.options;
  if (talkedTo === undefined || (decision.to ?? []).some((name) => name.toLowerCase() === persona.username.toLowerCase() || name.toLowerCase() === "everyone")) return false;
  log(`  ignored: ${speaker} was talking to ${talkedTo.name} ${talkedTo.secondsAgo} s ago, the line names nobody and is not read as spoken to ${persona.username} or everyone`);
  return true;
}

/** Whether the roll turned the speaker's orders down ({@link turnedDown}) and decides this line: an open trade decides its own (`tradeDecides`). */
function rolledNo(host: HandleHost, speaker: string, line: ChatDecision): boolean {
  const relations = host.relations;
  return relations !== null && turnedDown(relations, speaker) && !tradeDecides(relations.tradeOpenWith(speaker) !== null, line);
}

/**
 * A yes to an order the roll turned down: an "act" or "later" with no trade left that repeats none of the speaker's open
 * orders. The order is refused as any such one, and the line is not spoken (live 2026-12-24: "Sure thing!", then nothing).
 */
function isTurnedDownYes(host: HandleHost, speaker: string, line: ChatDecision): boolean {
  if ((line.route !== "act" && line.route !== "later") || line.trade !== undefined) return false;
  return rolledNo(host, speaker, line) && !repeatsOrder(orderTextsOf(host.stack, speaker), line.request);
}

/**
 * Another bot whose request she turns down in words (a "talk" reply to a line read as a request, no trade) is told
 * "refused", as for a yes the roll turns down. While she holds an order of theirs, nothing: the
 * words may be about it (a talk carries no request to compare), and a refusal would close the agreed ask.
 */
function tellAskerOfTalkedNo(host: HandleHost, message: PlayerMessage, line: ChatDecision): void {
  if (line.route !== "talk" || line.type !== "request" || line.trade !== undefined || host.openOrdersOf(message.username) > 0) return;
  if (isOtherAgent(host, message.username) && rolledNo(host, message.username, line)) host.relations?.askAnswered(message.username, lineKept(host, message), "refused");
}

/**
 * The end of another bot's order, told to its asker (spec 2026-12-23-relation-score-range section 9): "refused" when the
 * consent check refused a give to the asker and nothing reached them, whatever the outcome; else "done" when it ended
 * done; else "dropped".
 */
export function answerOrderEnd(relations: AgentRelations | null, work: Work, outcome: "done" | "failed"): void {
  const { requester, askedLine } = work.objective;
  if (requester === null || askedLine === undefined) return;
  const answer = work.stockRefused && !work.handed ? "refused" : outcome === "done" ? "done" : "dropped";
  relations?.askAnswered(requester, askedLine, answer);
}

/** Another bot's order stopped before its end: its asker is told "dropped", so its open ask closes with no score. */
export function dropStoppedAsk(relations: AgentRelations | null, work: Work): void {
  const { requester, askedLine } = work.objective;
  if (requester !== null && askedLine !== undefined) relations?.askAnswered(requester, askedLine, "dropped");
}

/** Whether the reply is a plain line to a bot that a hand-over with it overtook: it was written for a trade that has moved since. */
function overtakenByHandOver(host: HandleHost, { decision, handMark }: HeardDecision): boolean {
  return handMark !== undefined && decision.route === "talk" && decision.trade === undefined && host.relations?.handMoved(handMark) === true;
}

/** The overtaken line is not said; a goodbye it carried still ends the talk. */
function dropOvertaken(host: HandleHost, decision: ChatDecision, speaker: string, talkId: string | undefined): void {
  host.options.log(`  overtaken: a hand-over with ${speaker} moved while the model thought; the line is dropped`);
  spokeInConversation(host, { say: "", close: decision.close === true }, speaker, talkId);
}

/**
 * Says the reply to `speaker`. To a bot, one that proposes or accepts a swap, or comes while a trade ask is carried for
 * that bot, ends with her place `at`, which is kept as told to it.
 */
function sayReply(host: HandleHost, decision: ChatDecision, speaker: string, o: { readonly since: number; readonly whisperTo: string | null; readonly at: Position }): Promise<void> {
  const swap = decision.trade?.action === "propose" || decision.trade?.action === "accept";
  const line = placedLine(decision.say, { bot: wordsCarryToBot(host, speaker), trade: swap || host.talks?.carriesTradeWith(speaker) === true }, o.at);
  if (line.place !== undefined) host.tradePlaces.places.toldByMe(speaker, line.place);
  return host.speak(line.text, o.since, [speaker], o.whisperTo, decision.shout === true, line.place);
}

/**
 * The request of an `act` or `later` reply becomes an order of its speaker (their authority is the order's), unless
 * the speaker is not obeyed, it is already on the stack, or they already hold the most requests (spec
 * 2026-11-18-chat-flood-bounds D4). `world`: the last look at the world, for a trade errand's reach.
 */
function takeRequest(host: HandleHost, message: PlayerMessage, line: LineOutcome, whisperTo: string | null, world: BotSnapshot): void {
  const { decision, lineDecision, routed, tradeId } = line;
  const { log, persona } = host.options;
  // Another bot's ask is answered to its asker (spec 2026-12-23-relation-score-range section 9: refused, agreed, done); a player's is not.
  // Its line is named without the place it ends with, as its asker keeps it (`openRequestsOnceSaid`).
  const fromBot = isOtherAgent(host, message.username);
  const askedLine = lineKept(host, message);
  const { errand } = decision;
  const asked: Objective = { text: decision.request, requester: message.username, purpose: errand === undefined ? offeredActivity(decision.work) : "trading", ...(decision.place !== undefined && { place: decision.place }), ...(decision.placeClause !== undefined && { placeClause: decision.placeClause }), ...(errand !== undefined && { errand }), ...(fromBot && { askedLine }) };
  // No trade errand across the map: a bot out of reach is told to come (relations block); players are obeyed at any distance.
  // A bot of this brain in view is reached at any distance (task 3b), unless the chat is localized; a bot whose place it
  // told (8b) is reached too, from where Ayla stands. An errand walks to its own partner.
  const told = host.tradePlaces.places.of(message.username) !== null;
  if (errand === undefined && asked.purpose === "trading" && fromBot && !reachedBy(message.username, world, persona.settings.relations.tradeReach, wordsCarryToBot(host, message.username), told).inReach) {
    log(`not taken: ${message.username} is too far away to trade with (${JSON.stringify(decision.request)})`);
    return;
  }
  const verdict = orderVerdict(host.relations, lineDecision, message.username, asked.purpose, tradeId);
  // A request already on her stack is not taken again (live 2026-10-04: "thanks, no rush" while she fetched for
  // Opus's house came back as "later" with the same request, and a second house order was queued under the first).
  const repeated = repeatsOrder(orderTextsOf(host.stack, message.username), asked.text);
  if (verdict.kind === "refused") {
    // A repeat the roll turns down refuses nothing new: the order it repeats was agreed to.
    if (verdict.byMood === true && fromBot && !repeated && !line.unspoken) host.relations?.askAnswered(message.username, askedLine, "refused");
    return void log(verdict.log);
  }
  if (repeated) return void log(`already on "${asked.text}" for ${asked.requester}`);
  const { openOrdersPerRequester: max } = persona.settings.chat;
  const open = host.openOrdersOf(message.username);
  if (open >= max) {
    log(`not taken: ${message.username} already holds ${open} requests (max ${max})`);
    return host.options.journal?.({ kind: "order_refused", speaker: message.username, text: asked.text, reason: "open_orders", open, max });
  }
  if (verdict.log !== undefined) log(verdict.log);
  // Following the order costs its requester (0 for a trusted one, and with relations off); its consent-checked steps are judged without that cost (`refusalOf`).
  const cost = host.relations?.orderTaken(message.username) ?? 0;
  const priced: Objective = cost === 0 ? asked : { ...asked, cost };
  const order: Objective = verdict.tradeCameToNothing === true ? { ...priced, tradeCameToNothing: true } : priced;
  // The partner's give runs first: the order was let through because of the trade (spec 2026-11-08-trading-p2-fixes D3). A bot partner's wait for its side, whose give walks to me, runs first too (K2a).
  if (verdict.duringTrade !== undefined && holdsForPartner(topWork(host.stack)?.objective.handoff, message.username, (partner) => host.relations?.trades.walksTo(partner) === true)) host.queue(order, whisperTo, verdict.duringTrade);
  else if (routed === "act") host.take(order, whisperTo, verdict.duringTrade);
  else takeAfterOwnGoal(host, order, whisperTo, verdict.duringTrade);
  // A taken or queued order is agreed to, one taken during a trade too (spec 2026-12-23-relation-score-range, section 9).
  // The asker reads the order's words as its own request: without the place written for me ("where you stand").
  if (fromBot) host.relations?.askAnswered(message.username, askedLine, "agreed", shownOrder(asked, true));
}

/** A village errand takes the body over the character's own goals only; under anything else it waits, and nothing is stopped (spec 2026-12-23-collab-s2b-needs D5). */
function takeErrand(host: HandleHost, errand: Objective): void {
  if (host.stack.every(isOwnGoal)) host.take(errand, null);
  else host.queue(errand, null);
}

/** A "later" request: taken at once over the character's own goal, queued behind work done for someone. */
function takeAfterOwnGoal(host: HandleHost, objective: Objective, whisperTo: string | null, duringTrade?: string): void {
  // Owner rule (2026-10-01): a player's request always comes before the character's own goal. The prompt says so,
  // but qwen3 still answered "later" to a plain request while on its own goal, so the stack enforces it: "later"
  // only waits behind work done for someone.
  const top = topWork(host.stack);
  if (top === undefined || top.objective.requester === null) host.take(objective, whisperTo, duringTrade);
  else host.queue(objective, whisperTo, duringTrade);
}

/** The line answers a state that is gone and is dropped, but a stop is not: it was meant, and the newer line (read next) does not take it back; nor is the trade an unsaid line still applies ({@link keepsUnsaidTrade}). Returns whether such a trade action was kept. */
async function dropSuperseded(host: HandleHost, decision: ChatDecision, fate: "drop" | "again", speaker: string, snapshot: BotSnapshot, seen: { readonly heardAt: number; readonly seenOfferId?: string }): Promise<boolean> {
  if (decision.route === "stop") {
    host.options.log("  superseded: something was said since; the line is dropped but the stop is kept");
    host.stopAndRest(speaker);
  } else {
    host.options.log(`  superseded: something was said since, the reply is ${fate === "again" ? "not said: the line is read again with it" : "dropped"}`);
  }
  if (!keepsUnsaidTrade(host, decision, speaker, seen.seenOfferId)) return false;
  host.options.log(`  superseded: the line is dropped, its trade ${decision.trade?.action} is kept`);
  if ((await host.relations?.decided(decision, speaker, snapshot, seen) ?? null) !== null) host.asks.resume();
  return true;
}

/** Whether a line that is not said still applies its trade: a bot's accept or decline of the offer it read, while that offer stands (a player's, a propose and a cancel are dropped: owner 2026-10-31). */
function keepsUnsaidTrade(host: HandleHost, decision: ChatDecision, speaker: string, seenOfferId: string | undefined): boolean {
  const action = decision.trade?.action;
  return (action === "accept" || action === "decline") && isOtherAgent(host, speaker) && host.relations?.offerStillStands(speaker, seenOfferId) === true;
}

/**
 * The line as it goes out: `going` is the decision the line stands for (held back when the village leaves its words
 * unsaid), `spoken` that decision with the words to say, `whisperTo` whom it is whispered to. A proposal to live together
 * goes by whisper to the partner, and one that may not be made is not said (collaboration S1); a whisper is answered by
 * whisper (and so is the order it gives), anything else in public chat.
 */
function lineToSay(host: HandleHost, message: PlayerMessage, reply: { readonly decision: ChatDecision; readonly unsaid: ChatDecision; readonly seenOfferId: string | undefined; readonly villageSeenOfferId: string | undefined }, snapshot: BotSnapshot): { readonly going: ChatDecision; readonly spoken: ChatDecision; readonly whisperTo: string | null; readonly onSaid: ((line: Promise<void>) => void) | undefined } {
  const { decision, unsaid } = reply;
  const village = host.village?.talk.speaking(unsaid, message.username, reply.villageSeenOfferId, snapshot) ?? { say: unsaid.say, whisper: false };
  const going = village.say === unsaid.say ? decision : heldBack(host, decision, message.username, reply.seenOfferId);
  // What answers a player's asking to live there is between the two: it is whispered, however they asked.
  const whisper = message.channel === "whisper" || village.whisper || decision.join !== undefined;
  return { going, spoken: { ...going, say: village.say }, whisperTo: whisper ? message.username : null, onSaid: village.said };
}

/**
 * The reply of a line that is held back (a proposal to live together that may not be made, or a host's answer while the
 * vote on its speaker is open): nothing is said, so it says no goodbye, and it loses its trade unless an unsaid line may
 * still apply it. Its order is taken as any line's, and is held to the dropped trade as after a refused one.
 */
function heldBack(host: HandleHost, decision: ChatDecision, speaker: string, seenOfferId: string | undefined): ChatDecision {
  const { close: _close, ...rest } = decision;
  const action = rest.trade?.action;
  if (action === undefined || keepsUnsaidTrade(host, rest, speaker, seenOfferId)) return rest;
  host.options.log(`  the line is not said: its trade ${action} is not taken`);
  return { ...withoutTrade(rest), ...((action === "propose" || action === "accept") && { tradeDropped: true as const }) };
}

/** The ask in the reply becomes an open request when its line is sent, not when decided (typing runs seconds behind earlier speech: a line heard before that is no answer to it); a say that failed opens none. A bot's answer names the line without its place (`lineKept`), so it is kept so. */
function openRequestsOnceSaid(host: HandleHost, said: Promise<void>, decision: ChatDecision, speaker: string, whisperTo: string | null, snapshot: BotSnapshot): void {
  const ask = askFromReply(decision);
  if (ask === null) return;
  const line = [speaker, ...ask.names].some((name) => wordsCarryToBot(host, name)) ? withoutAnyPlaceSaid(decision.say) : decision.say;
  void said.then(() => host.relations?.asked(ask.names, ask.what, whisperTo, snapshot, line), () => undefined);
}

/**
 * Her line in a conversation counts in it, the talk `talkId` it was written in: one that ended or was replaced while
 * the model thought gets none of it. A goodbye (or a line after the cap) ends it. It carries a trade ask to a
 * partner when its reply proposes a trade to them or names them among those it asks: read from its fields, never its words.
 */
function spokeInConversation(host: HandleHost, decision: Pick<ChatDecision, "say" | "close" | "trade" | "asksOf">, answering: string, talkId: string | undefined): void {
  if (talkId === undefined || host.talks?.current?.id !== talkId) return;
  const asks = (partner: string): boolean => {
    const name = partner.toLowerCase();
    return (decision.trade?.action === "propose" && answering.toLowerCase() === name) || (decision.asksOf ?? []).some((asked) => asked.toLowerCase() === name);
  };
  if (decision.say.trim() !== "") host.talks?.said(decision.close === true, answering, host.runSignal(), asks);
  else if (decision.close === true) host.talks?.end("goodbye", host.runSignal(), { unsaid: true });
}
