// What an agent holds for relations: the book (saved as notes), the trade controller, and the calls the agent makes into them.
import type { Body } from "../body.ts";
import { orderRefusalNote } from "../chat-reply-checks.ts";
import type { ConversationRelations } from "../conversation/controller.ts";
import { manhattan } from "../conversation/state.ts";
import { monotonicClock, positionOf, realClock, type Clock } from "../conversation/socialise.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { memoryNote, relationContextPrefix, relationNotesQuery, type Memory, type Recalled } from "../memory.ts";
import type { ChatDecision, ChatInput, Mind, TradeDecision } from "../mind.ts";
import { lineFactsOf } from "../model-lanes.ts";
import { alwaysObeys } from "../order-consent.ts";
import type { Persona } from "../persona.ts";
import type { BotRuntime, BotSnapshot, HurtBy, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { distanceBetween } from "../skills/positions.ts";
import { answerAsk } from "./ask-all.ts";
import type { BoardAsk, BoardOffer, TradeBoard } from "./board.ts";
import { RelationBook } from "./book.ts";
import { judgedSwap, resendRefusedTrade, restatedLine, withoutRepeat, type CheckedTrade, type SwapJudge } from "./chat-trade.ts";
import { TradeController } from "./controller.ts";
import { awaitPayment, partnerWitness, type MeetingHost } from "./partner-meeting.ts";
import { GIVE_ALLOWANCE_MS, handoffOutcome, type PartnerWitness, runHandoff, type Handoff, type HandoffEnd, thrownEnd } from "./handoff.ts";
import { ObeyMoods, type ObeyMood } from "./obey.ts";
import { GIVE_OUTSIDE_TRADE } from "./order-refusal.ts";
import { NO_STOCK, ownChestsLines, readOwnStock, withStored, type OwnStock } from "./own-chests.ts";
import { ownChestFor } from "./partner-chest.ts";
import { badErrandNote, notObeyingLine, offerGiver, offerLine, openingRelationLines, tooFarLine } from "./prompts.ts";
import { expireRequests, heardFrom, openRequest, answerRequest, requestLines, withExpiredRequests } from "./requests.ts";
import { wordsCarryAnyDistance } from "../words-carry.ts";
import { type DecisionSeen, reachedBy } from "./checks.ts";
import { distanceSentence } from "./places.ts";
import { newRelation } from "./record.ts";
import { drifted, newScoredRows, scoringOf, withHurt } from "./score.ts";
import { overWords } from "./trade.ts";
import type { ItemCount, Relation, RelationEvent, TradeEvent } from "./types.ts";

/** With only a player's window open (no trade), the tick runs this often at most: it only watches for a payment tossed before the deal. */
const WATCH_LOOK_MS = 2_000;

/** Open requests are looked at for running out this often at most (monotonic clock; the requests' own times are wall times). */
const REQUEST_CHECK_MS = 5_000;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** What a hand-over moves in a trade, read before a model call and compared with the trade after it ({@link AgentRelations.handMoved}). */
export interface HandMark {
  readonly id: string;
  readonly gaveAt: number | null;
  readonly receivedAt: number | null;
  readonly endedAt: number | null;
}

export type LookAnswer = "ticked" | "busy_wait" | "idle";

/** What the agent tells of the hand-off it runs. */
export interface HandoffRun {
  /** What a toss and its credit run under: a stop of the hand-off's own signal waits for them. */
  readonly finishing?: AbortSignal;
  /** Whether a stopped hand-off stays on the agent's stack, to be taken up again. */
  readonly keptBelow?: () => boolean;
}

export interface AgentRelationsDeps {
  readonly persona: Persona;
  readonly mind: Mind;
  readonly runtime: BotRuntime;
  readonly body: Body;
  /** The agent puts the hand-off on its stack. */
  readonly takeHandoff: (h: Handoff) => void;
  /** Whether the name is another agent (a bot of the project), not a player. */
  readonly isAgent: (name: string) => boolean;
  /** What the running objective lacks, as the chat tier is told; the inventory of the snapshot at hand, else the last one looked at. */
  readonly lacks: (inventory?: BotSnapshot["inventory"]) => readonly string[];
  /** The items the running objective is short of its count: an ask to anyone is answered with none of them. */
  readonly shortOfObjective: (inventory: BotSnapshot["inventory"]) => readonly string[];
  readonly journal: (e: TradeEvent | RelationEvent) => void;
  readonly log: (line: string) => void;
  /** The clock the book (wall times) and the waits for a partner's payment and record (durations) run on; the real ones (`realClock` for the book, `monotonicClock` for the waits) unless a test moves one clock for both. */
  readonly clock?: Clock;
  /** The monotonic clock the trade ledgers' windows and the look and request-check throttles run on; `monotonicNow` unless a test moves it. */
  readonly monotonic?: () => number;
  /** The brain's trade board, when the characters of one process trade with each other. */
  readonly board?: TradeBoard;
  /** The server has a chat mod (Localized Chat): the relations texts stay as without wild trade (spec 2026-12-24-wild-trade), and an agent out of reach is then told so, as a player is (task 3b). */
  readonly localized: boolean;
  /** Blocks (Manhattan) my talk carries: Localized Chat's range when the server has it, else the staying distance. */
  readonly hearingRange: number;
  /** Whether the player is in the game now (at the agent's last look). */
  readonly isOnline: (name: string) => boolean;
  /** A line from that name is in the inbox or its chat decision is still running. */
  readonly waitingFrom: (name: string) => boolean;
  /** The random source of the roll on whether an order is taken (its own, so no other draw moves it); `Math.random` unless a test scripts it. */
  readonly obeyRandom?: () => number;
  /** The place a name told in its lines and that is still held (task 8b): `ToldPlaces.of`, when the brain keeps told places. */
  readonly told?: (name: string) => Position | null;
  /** Keeps a place that came with no line naming me (an ask to anyone's): `ToldPlaces.told`. */
  readonly tellPlace?: (name: string, place: Position) => void;
  /** Says a line to all, ending with `place`: a yes to an ask to anyone. */
  readonly say?: (line: string, place: Position) => Promise<void>;
}

export class AgentRelations {
  readonly book: RelationBook;
  readonly trades: TradeController;
  /** Note writes run one after the other in the background: the book never waits for the body's queue. */
  private writes: Promise<unknown> = Promise.resolve();
  private looking = false;
  /** Monotonic readings of the last look and the last request check (none yet: the first of each runs at once). */
  private lastLookAt = -Infinity;
  private lastRequestCheckAt = -Infinity;
  private readonly moods: ObeyMoods;
  /** The asks to anyone read already: each is answered once. */
  private readonly asksRead = new WeakSet<BoardAsk>();

  constructor(private readonly deps: AgentRelationsDeps) {
    const { persona, log } = deps;
    this.moods = new ObeyMoods(persona.settings.relations.obey);
    this.book = new RelationBook({ save: (memory) => this.queue(() => this.saveNote(memory)), remove: (context) => this.queue(() => this.forgetNotes(context)), now: () => this.now(), log, scoring: scoringOf(persona.settings.relations) });
    this.trades = new TradeController({
      self: persona.username, persona, book: this.book, settings: persona.settings.relations, now: () => this.monotonicNow(), wallNow: () => Date.now(),
      takeHandoff: deps.takeHandoff, journal: deps.journal, log, anyDistance: (name) => this.reachesAnyDistance(name), told: (name) => this.toldPlaceOf(name), ...(deps.board !== undefined && { board: deps.board }),
      ownChest: (from) => ownChestFor(deps.runtime, persona.username, from),
    });
  }

  /** Whether a trade reaches `name` at any distance, as words do ({@link wordsCarryAnyDistance}): read by the trades, the chat block and who can be asked. */
  reachesAnyDistance(name: string): boolean {
    return wordsCarryAnyDistance(this.deps, name);
  }

  /** The place the name told in its lines and that is still held (task 8b), or null. */
  toldPlaceOf(name: string): Position | null {
    return this.deps.told?.(name) ?? null;
  }

  /** Wall time: the book's, and what the requests' times are compared with. */
  private now(): number {
    return (this.deps.clock ?? realClock).now();
  }

  private monotonicNow(): number {
    return (this.deps.monotonic ?? monotonicNow)();
  }

  /** The records recalled at start; requests that ran out while the brain was away are dropped (nobody watched the wait). */
  load(recalled: Pick<Recalled, "relations" | "skipped">): void {
    const { requestAnswerMinutes } = this.book.scoring.score;
    this.book.load(recalled.relations.map((r) => expireRequests(r, this.now(), requestAnswerMinutes, { atLoad: true }).relation));
    if (recalled.skipped > 0) this.deps.log(`could not read ${recalled.skipped} relation note(s): skipped`);
    this.deps.log(`remembers ${recalled.relations.length} relation(s)`);
  }

  /** The relations block and the trade field for a chat request: the speaker's record, the other members', what the objective lacks, what my own chests hold (`stock`), that an agent speaker out of reach cannot be gone to, and that the roll turned the speaker's orders down (`chatFields` holds the reply to that). */
  chatBlock(speaker: string, others: readonly string[], snapshot: BotSnapshot, stock?: OwnStock): NonNullable<ChatInput["relations"]> {
    const toldAt = this.toldPlaceOf(speaker);
    const { inReach, away } = reachedBy(speaker, snapshot, this.deps.persona.settings.relations.tradeReach, this.reachesAnyDistance(speaker), toldAt !== null);
    // Another agent out of reach (out of view, or far in a localized chat): it is told not to offer a walk to them (a player is gone to at any distance).
    const tooFar = this.deps.isAgent(speaker) && !inReach ? tooFarLine(speaker, away) : "";
    const mine = this.book.get(speaker);
    // A name the persona lists in `authority` is never rolled (owner 2026-12-22): `obeys` has nothing for it, so its order is taken.
    const rolled = alwaysObeys(this.deps.persona, speaker) ? null : this.rollFor(speaker);
    const refused = rolled !== null && !rolled.mood.obeys ? rolled : null;
    const refusing = refused === null ? "" : notObeyingLine(speaker, refused.current);
    if (refused !== null) this.deps.log(`${speaker}'s requests are turned down for now: rated ${Math.round(refused.current)}, chance ${Math.round(refused.mood.chance * 100)} %, rolled no`);
    const offer = this.offerToRead(speaker);
    const seenOfferId = offer?.id;
    const { near, far } = stock ?? NO_STOCK;
    // What an own chest holds is not lacking: it is fetched, not traded for.
    const lacks = this.deps.lacks(withStored(snapshot.inventory, [...near, ...far]));
    // The conversation lists the speaker too: each name once (any case), so the speaker's summary is not printed twice.
    const partners = [speaker, ...others].filter((name, i, all) => all.findIndex((other) => other.toLowerCase() === name.toLowerCase()) === i);
    // The offer the speaker made me on the board: shown after the trade block, so the model answers it in its "trade" field.
    // A bot that told its place is said to be this far (task 8b), from where it stands when it is in view (N3), else from the told
    // place; a player tells none, so its offer line is as before. With the chat mod nothing is said of a place or a walk.
    const seenAt = toldAt === null || this.deps.localized ? null : positionOf(snapshot, speaker) ?? toldAt;
    const awayLine = seenAt === null || offer === undefined ? undefined : distanceSentence(speaker, Math.round(distanceBetween(snapshot.position, seenAt)), seenAt, offerGiver(offer), true);
    const shownOffer = offer === undefined ? "" : offerLine(speaker, offer, this.trades.freeOf(speaker, snapshot, stock?.near), awayLine);
    if (shownOffer !== "") this.deps.log(`trade: offer of ${speaker} shown`);
    const chests = ownChestsLines(stock ?? NO_STOCK);
    return {
      block: [this.trades.block(partners, lacks, snapshot), chests, shownOffer, tooFar, refusing].filter((part) => part !== "").join("\n"),
      standing: [this.trades.block([speaker], []), chests].filter((part) => part !== "").join("\n"),
      tradeOn: true, requests: mine === null ? [] : requestLines(mine, speaker, this.now()), ...(seenOfferId !== undefined && { seenOfferId }),
    };
  }

  /** A chat input's relations fields: the block, and the order refusal when the roll that block made turned the speaker down. */
  chatFields(speaker: string, others: readonly string[], snapshot: BotSnapshot, stock?: OwnStock): Pick<ChatInput, "relations" | "orderRefusal"> {
    const relations = this.chatBlock(speaker, others, snapshot, stock);
    return { relations, ...(this.obeys(speaker)?.obeys === false && { orderRefusal: orderRefusalNote(speaker) }) };
  }

  /** What my own chests hold, near and farther (`own-chests.ts`): what a trade can count on beyond the bag. A failed read answers the last one. */
  async ownStock(snapshot: BotSnapshot): Promise<OwnStock> {
    const read = await readOwnStock(this.deps.runtime, this.deps.persona.username, snapshot);
    if (read !== null) this.trades.holdings.note(read);
    return this.trades.holdings.noted();
  }

  /** Whether the speaker's orders are taken now: the stored roll while it holds, else a new one on the drifted score (the first impression for a stranger). */
  private rollFor(speaker: string): { readonly mood: ObeyMood; readonly current: number } {
    const current = this.rating(speaker);
    return { mood: this.moods.moodOf(speaker, current, this.now(), this.deps.obeyRandom ?? Math.random), current };
  }

  /** How I rate the speaker now: the stored score drifted to this moment (the first impression for a stranger). */
  rating(speaker: string): number {
    const now = this.now();
    const { temperament } = this.book.scoring;
    return drifted(this.book.get(speaker) ?? newRelation(speaker, now, temperament.firstImpression), now, temperament).score;
  }

  /** The proposal of theirs a chat call with them shows me: open on the board, and no yes to my ask to anyone (it carries a place), which is for the pick alone. */
  offerToRead(speaker: string): BoardOffer | undefined {
    const posted = this.deps.board?.offerFrom(speaker, this.deps.persona.username);
    return posted?.place === undefined ? posted : undefined;
  }

  /** Whether the speaker's offer to me on the board is still the one that was read (`seenOfferId`): a reply that read an offer applies only to it. */
  offerStillStands(speaker: string, seenOfferId: string | undefined): boolean {
    return seenOfferId !== undefined && this.deps.board?.offerFrom(speaker, this.deps.persona.username)?.id === seenOfferId;
  }

  /** The roll made for the speaker's line (read without expiry: a long model call never rolls twice); null when none was made, so the order is taken. */
  obeys(speaker: string): ObeyMood | null {
    return this.moods.stored(speaker);
  }

  /** The id of the trade or board offer open between me and the speaker (mine first, then an offer either way), else null. */
  tradeOpenWith(speaker: string): string | null {
    const { board, persona } = this.deps;
    return this.trades.openWith(speaker)?.id ?? board?.offerFrom(speaker, persona.username)?.id ?? board?.offerFrom(persona.username, speaker)?.id ?? null;
  }

  /** The open trade with the speaker as it stands now; null with none. */
  handMark(speaker: string): HandMark | null {
    const trade = this.trades.openWith(speaker);
    return trade === undefined ? null : { id: trade.id, gaveAt: trade.gaveAt, receivedAt: trade.receivedAt, endedAt: trade.endedAt };
  }

  /** Whether the trade of `mark` was given, was paid or ended since the mark was read. */
  handMoved(mark: HandMark): boolean {
    const trade = this.book.trades().find((t) => t.id === mark.id);
    return trade !== undefined && (trade.gaveAt !== mark.gaveAt || trade.receivedAt !== mark.receivedAt || trade.endedAt !== mark.endedAt);
  }

  /**
   * Why a `give_item` of `count` `item` to the requester `player` must not run now, else null: it is no part of any trade
   * (spec 2026-11-08-trading-p2-fixes D2). It runs when an agreed trade still owes that much of the item, or a held trade awaits it;
   * with a trade or offer open it is refused (its hand-off is how items move); `cameToNothing` (the order's line carried a trade
   * that the checks refused) refuses it too when nothing is open.
   */
  giveOutsideTrade(player: string, item: string, count: number, cameToNothing: boolean): string | null {
    if (this.tradeCounts(player, item, count)) return null;
    const left = this.leftOf(player, item);
    const open = this.tradeOpenWith(player);
    if (open !== null) return `${GIVE_OUTSIDE_TRADE} not given: ${player} and I have trade ${open} open; its hand-off is how items move between us${left > 0 && left < count ? `, which owes ${left} ${item} more` : ""}`;
    return cameToNothing ? `${GIVE_OUTSIDE_TRADE} not given: the trade ${player} spoke of with this order came to nothing; a give outside a trade is no part of it` : null;
  }

  /** How much of `item` an agreed trade with `player` still has me give. */
  private leftOf(player: string, item: string): number {
    const target = this.trades.outsideGiveTarget(player, item, true);
    return target === undefined ? 0 : this.trades.leftToGive(target.id)?.find((g) => g.item === item)?.count ?? 0;
  }

  /** Whether a give of `count` `item` to `player` is part of a trade: an agreed one still owes that much, or a held one awaits it. */
  tradeCounts(player: string, item: string, count: number): boolean {
    return this.leftOf(player, item) >= count || this.trades.heldAwaits(player, item);
  }

  /** Whether `item` is what I give in an agreed trade still open with `player`: more of it is that side again, not a gift of something else. */
  myOpenSideHas(player: string, item: string): boolean {
    const open = this.trades.openWith(player);
    return open !== undefined && open.state !== "proposed" && open.give.some((g) => g.item === item);
  }

  /**
   * The decision as it goes on: a propose or accept that re-states a trade of the book before it is decided (the speaker's open trades,
   * or the trade done just before the line was heard) is no trade part, so it loses its trade (one line logged) and the line stands, marked with the trade it repeats
   * (spec 2026-11-08-trading-p2-fixes D7b; the mark: live t27c, 2026-12-22).
   */
  withoutRestatement(decision: ChatDecision, speaker: string, heardAt: number): ChatDecision {
    const restated = decision.trade === undefined ? undefined : this.trades.restatement(decision.trade, speaker, { afterRefusal: false, heardAt });
    if (restated === undefined || decision.trade === undefined) return decision;
    this.deps.log(restatedLine(restated, decision.trade));
    return withoutRepeat(decision, restated);
  }

  /** The reply with the answer its line gives, in words only, to the speaker's offer it was shown (ticket #27): the line itself is the character's, and the answer goes on as a trade of the reply does. */
  async withSpokenAnswer(decision: ChatDecision, input: ChatInput, signal: AbortSignal): Promise<ChatDecision> {
    const { username: speaker, message: heard } = input.message;
    const offer = this.deps.board?.offerFrom(speaker, this.deps.persona.username);
    const unanswered = decision.trade === undefined && decision.errand === undefined && decision.tradeDropped === undefined && (decision.route === "talk" || decision.route === "act" || decision.route === "later");
    if (!unanswered || decision.say === "" || offer === undefined || offer.id !== input.relations?.seenOfferId) return decision;
    const terms = { give: offer.get, get: offer.give, first: offer.first === "me" ? "them" : "me" } as const;
    try {
      const answer = await this.deps.mind.spokenAnswer({ partner: speaker, heard, say: decision.say, give: terms.give, get: terms.get, line: lineFactsOf(input) }, signal);
      this.deps.log(`  my line to ${speaker} names no answer to ${offer.id}; read as: ${answer}`);
      return answer === "yes" || answer === "no" ? { ...decision, trade: { action: answer === "yes" ? "accept" : "decline", ...terms } } : decision;
    } catch (error) {
      if (signal.aborted) throw error;
      this.deps.log(`  could not read whether my line answers ${speaker}'s offer: ${String(error)}`);
      return decision;
    }
  }

  /**
   * The reply with the swap its order goes to make with someone else judged, as a swap with the speaker is: one the
   * character finds bad for itself goes back once, and the second answer stands.
   */
  async withErrandJudged(decision: ChatDecision, input: ChatInput, signal: AbortSignal): Promise<ChatDecision> {
    const { errand } = decision;
    if (errand === undefined) return decision;
    const { log, mind } = this.deps;
    const judged = await judgedSwap(errand, input.snapshot, { judge: this.swapJudge(input, signal), log, signal });
    if (judged?.verdict !== "bad") return decision;
    const block = `${input.relations?.block ?? ""}\n\n${badErrandNote(input.message.username, errand, judged)}`;
    return mind.chat({ ...input, relations: { tradeOn: true, ...input.relations, block } }, signal);
  }

  /** How the character judges a swap in the reply to this line. */
  private swapJudge(input: ChatInput, signal: AbortSignal): SwapJudge {
    const { persona, mind, lacks } = this.deps;
    return ({ give, get }, snapshot) => {
      const { near, far } = this.trades.holdings.noted();
      return mind.judgeSwap({ persona, give, get, snapshot, near, lacks: lacks(withStored(snapshot.inventory, [...near, ...far])), line: lineFactsOf(input) }, signal);
    };
  }

  /** A reply that carries a trade: the trade is checked on the world as it is now, and sent back once when the checks refuse it or the character judges the swap bad for itself; the snapshot of the last check comes with it. */
  checkedTrade(first: ChatDecision, input: ChatInput, o: { readonly speaker: string; readonly heardAt: number; readonly snapshot: BotSnapshot; readonly signal: AbortSignal }): Promise<CheckedTrade> {
    return resendRefusedTrade({ mind: this.deps.mind, judge: this.swapJudge(input, o.signal), input, first, trades: this.trades, log: this.deps.log, fresh: () => this.deps.runtime.status(), readStock: (snapshot) => this.ownStock(snapshot), ...o });
  }

  /** Why this swap cannot be proposed to `partner` now, else null. */
  async whyNoTrade(trade: TradeDecision, partner: string, snapshot: BotSnapshot): Promise<string | null> {
    await this.ownStock(snapshot);
    return this.trades.checkDecision(trade, partner, snapshot);
  }

  /** The trade a decision carries becomes a trade (its line was spoken already); its id when one was proposed or agreed, else null. `seen` is what the answered line was read against. */
  async decided(decision: ChatDecision, speaker: string, snapshot: BotSnapshot, seen?: Pick<DecisionSeen, "heardAt" | "seenOfferId" | "asked">): Promise<string | null> {
    if (decision.trade === undefined) return null;
    return this.trades.onDecision(decision.trade, speaker, snapshot, seen === undefined ? undefined : { ...seen, say: decision.say }).catch((error: unknown) => {
      this.deps.log(`could not record the trade with ${speaker}: ${String(error)}`);
      return null;
    });
  }

  /** The speaker's line answered one of my open requests: a refusal or a done scores in the same write that closes it. */
  async answered(decision: ChatDecision, speaker: string): Promise<void> {
    const mine = decision.myRequest;
    if (mine === undefined) return;
    const before = this.book.get(speaker);
    if (before === null || before.requests[mine.n - 1] === undefined) return void this.deps.log(`my_request ${mine.n} (${mine.answer}) from ${speaker} names no open request: ignored`);
    await this.scoredUpdate(speaker, (r) => answerRequest(r, mine.n, mine.answer, this.now(), this.book.scoring))
      .catch((error: unknown) => this.deps.log(`could not note ${speaker}'s answer to my request: ${String(error)}`));
  }

  /** One book update that journals a row for each event it added, and only those (rows are told apart inside the update, so a change queued by another writer is not counted twice). */
  private async scoredUpdate(partner: string, change: (r: Relation) => Relation): Promise<void> {
    let rows: RelationEvent[] = [];
    await this.book.update(partner, (r) => {
      const next = change(r);
      rows = newScoredRows(r, next);
      return next;
    });
    for (const row of rows) this.deps.journal(row);
  }

  /** My own line asked these characters for something: each becomes an open request (heard, or not, when it was said). */
  asked(names: readonly string[], what: string, whisperTo: string | null, snapshot: BotSnapshot): void {
    const now = this.now();
    for (const name of names) {
      const online = snapshot.players.find((p) => same(p.username, name));
      const known = this.book.get(name);
      if (same(name, this.deps.persona.username) || (online === undefined && known === null)) continue;
      const heard = online !== undefined && ((whisperTo !== null && same(whisperTo, name)) || (online.position !== null && manhattan(online.position, snapshot.position) <= this.deps.hearingRange));
      void this.book.update(online?.username ?? known?.partner ?? name, (r) => openRequest(r, what, now, heard)).catch((error: unknown) => this.deps.log(`could not note my request to ${name}: ${String(error)}`));
    }
  }

  /** A line to me from this character, read at `at`: the requests I made of them before it are answered, so their silence is never scored. A stranger gets no record. */
  heardFrom(name: string, at: number = this.now()): void {
    if (this.book.get(name) === null) return;
    // No look at the open requests here: the ask's own update may still be queued, and this one runs after it.
    void this.book.update(name, (r) => heardFrom(r, at)).catch((error: unknown) => this.deps.log(`could not note a line from ${name} against my requests: ${String(error)}`));
  }

  /** A player hit me: it scores as a `hurt` unless this attacker's last hit is inside the debounce window (decided inside the update, so two hits in one tick score once). */
  hurt(h: HurtBy): Promise<void> {
    const now = this.now();
    return this.scoredUpdate(h.attacker, (r) => withHurt(r, h.direct, now, this.book.scoring))
      .catch((error: unknown) => this.deps.log(`could not note the hit by ${h.attacker}: ${String(error)}`));
  }

  /** Requests that ran out are closed and the ignored ones score, as the clock says (no model call, no brain tick needed). */
  private expireOpenRequests(): void {
    const checkedAt = this.monotonicNow();
    if (checkedAt - this.lastRequestCheckAt < REQUEST_CHECK_MS) return;
    this.lastRequestCheckAt = checkedAt;
    const now = this.now();
    const { requestAnswerMinutes } = this.book.scoring.score;
    for (const r of this.book.records()) {
      const o = { waiting: this.deps.waitingFrom(r.partner), offline: !this.deps.isOnline(r.partner) };
      if (expireRequests(r, now, requestAnswerMinutes, o).relation === r) continue;
      void this.scoredUpdate(r.partner, (current) => {
        // Read inside the update: a line queued before it may have marked a request heard since this look.
        for (const q of expireRequests(current, now, requestAnswerMinutes, o).heardDropped) this.deps.log(`request to ${r.partner} for ${q.what} dropped: they spoke since`);
        return withExpiredRequests(current, now, this.book.scoring, o);
      })
        .catch((error: unknown) => this.deps.log(`could not close my requests to ${r.partner}: ${String(error)}`));
    }
  }

  /** A `give_item` step ended done outside a hand-off: it counts toward my side of the open trade with that player. */
  gaveOutside(player: string, item: string, count: number): void {
    void this.trades.gaveOutside(player, item, count).catch((error: unknown) => this.deps.log(`could not count a give to ${player} in the trade: ${String(error)}`));
  }

  /** What the conversation controller asks of the records. */
  forConversations(): ConversationRelations {
    return {
      blocksFor: (names) => names.map((name) => ({ name, block: this.book.summaries([name], (id) => this.trades.giveProgress(id))[0] ?? "" })),
      openingLines: (names) => openingRelationLines(names.map((partner) => ({ partner, relation: this.book.get(partner) })), this.deps.lacks(), Date.now(), this.book.scoring),
      asked: (names, what, snapshot) => this.asked(names, what, null, snapshot),
      talked: (names) => names.forEach((name) => void this.book.update(name, (r) => ({ ...r, talkedAt: this.now() })).catch((error: unknown) => this.deps.log(`could not note a talk with ${name}: ${String(error)}`))),
      ended: (partners) => void this.trades.onConversationEnded(partners).catch((error: unknown) => this.deps.log(`could not note a conversation's judgments: ${String(error)}`)),
    };
  }

  /** The records of those the character has dealt with, for the goal tier. */
  lines(partners: readonly string[]): string[] {
    return this.book.summaries(partners.filter((partner) => this.book.get(partner) !== null), (id) => this.trades.giveProgress(id));
  }

  /** One partner's relation line as the relations write it, a stranger's included ("not dealt with before"): a hit's facts (spec D7). */
  lineOf(partner: string): string {
    return this.book.summaries([partner], (id) => this.trades.giveProgress(id)).join("");
  }

  /**
   * The agent's poll: while a trade is open, its tick runs in the background (never held up by, nor holding up, a step).
   * `ownWork`: a step or hand-off ran since the last tick, so every gain is the bot's own unless an open trade is owed it.
   * "ticked": a tick started with the yields; "idle": nothing is open, so no gain is counted; "busy_wait": a tick runs or the watch throttle skipped it, so the yields must wait for the next look.
   */
  look(ownStepYields: ReadonlySet<string>, onStack: ReadonlySet<string>, signal: AbortSignal, ownWork = false): LookAnswer {
    const now = this.monotonicNow();
    if (!signal.aborted) this.expireOpenRequests();
    if (signal.aborted || !this.trades.busy()) {
      this.trades.forgetSeen();
      return "idle";
    }
    if (this.looking || (this.trades.onlyWatching() && now - this.lastLookAt < WATCH_LOOK_MS)) return "busy_wait";
    this.looking = true;
    this.lastLookAt = now;
    let ticking = false;
    void (async () => {
      const snapshot = await this.deps.runtime.status();
      this.trades.reconcileHandoffs(onStack);
      // A standing offer of mine is judged on my chests (an accept comes by the board): they may have changed since I read them.
      if (this.book.trades().some((trade) => trade.state === "proposed")) await this.ownStock(snapshot);
      ticking = true;
      await this.trades.tick(snapshot, ownStepYields, signal, ownWork);
    })()
      .catch((error: unknown) => {
        // A tick that started has set its own baseline from the snapshot it read; only a failure before it leaves the old one.
        if (!ticking) this.trades.forgetSeen();
        this.deps.log(`trade check failed: ${String(error)}`);
      })
      .finally(() => { this.looking = false; });
    return "ticked";
  }

  /**
   * Answers each ask to anyone on the board that is not mine and not read yet, in the background: no talk and no order of
   * mine is touched. `open`: whether trading can be taken on now. Resolves when the answers started here are over.
   */
  async answerAsks(signal: AbortSignal, open: (snapshot: BotSnapshot) => boolean): Promise<void> {
    const { board, persona, runtime, mind, lacks, shortOfObjective: short, log, tellPlace, say } = this.deps;
    if (board === undefined || tellPlace === undefined || say === undefined || signal.aborted) return;
    const asks = board.openAsks().filter((ask) => !same(ask.from, persona.username) && !this.asksRead.has(ask));
    await Promise.all(asks.map((ask) => {
      this.asksRead.add(ask);
      return answerAsk({ persona, runtime, signal, board, book: this.book, trades: this.trades, mind, lacks, short, open, told: tellPlace, say, log }, ask)
        .catch((error: unknown) => log(`could not answer ${ask.from}'s ask: ${String(error)}`));
    }));
  }

  /** How many relations ticks counted gains (ran with a baseline): the agent's own-work window moves by it. */
  countedTicks(): number {
    return this.trades.countedTicks();
  }

  /** Runs one hand-off and tells the controller how it ended. */
  async runHandoff(h: Handoff, context: SkillContext, o: HandoffRun = {}): Promise<HandoffEnd> {
    if (h.kind === "await") return awaitPayment(h.tradeId, h.partner, { ...context, ...this.ledgerFacts() }, this.meetingWith(h.partner));
    if (h.kind === "fetch") return this.fetchLeft(h, context, o);
    let end: HandoffEnd;
    try {
      // A give queued behind a long order may find its trade ended meanwhile (a deadline broke it): nothing is given.
      const over = h.kind === "give" ? this.trades.closedAs(h.tradeId) : null;
      if (h.kind === "give" && over !== null) {
        this.trades.handoffSkipped(h.tradeId);
        return { outcome: "failed", detail: `the trade with ${h.partner} is over (${over}): nothing given` };
      }
      // A give made outside this hand-off (another objective's give_item) counts: only what is left is given.
      const left = h.kind === "give" ? this.trades.leftToGive(h.tradeId) ?? [] : h.items;
      if (h.kind === "give" && left.length === 0) {
        this.trades.handoffSkipped(h.tradeId);
        return { outcome: "done", detail: "already handed over" };
      }
      const taken: ItemCount[] = [];
      if (h.kind === "give") this.trades.giveRunning(h.tradeId, true);
      const back = { getBackMs: Math.max(0, this.trades.payBackLeftMs(h.tradeId) - GIVE_ALLOWANCE_MS), stillDue: () => this.trades.closedAs(h.tradeId) === null, closed: this.trades.closing(h.tradeId) };
      end = handoffOutcome(await runHandoff(this.handingOver(context), { ...h, items: left }, (credit) => taken.push(credit), back, this.witnessOf(h), o.finishing));
      // What the partner took counts even when the rest was not taken: the retake gives only what is left.
      if (taken.length > 0) await this.trades.tookInHandoff(h.tradeId, taken);
    } catch (error) {
      end = thrownEnd(error);
    } finally {
      this.trades.giveRunning(h.tradeId, false);
    }
    // A give set aside below a situation stays the agent's: it is not asked for again while it is kept.
    if (end.outcome !== "dropped") await this.trades.handoffEnded(h.tradeId, end.outcome, end.detail);
    else if (o.keptBelow?.() !== true) {
      if (end.cut === true) this.trades.handoffCut(h.tradeId, end.detail);
      else this.trades.handoffDropped(h.tradeId);
    }
    if (h.kind !== "give" || (end.walk !== true && end.outcome !== "not_there")) return end;
    const said = end.detail.endsWith(".") ? end.detail : `${end.detail}.`;
    return { outcome: end.outcome, detail: `${said} ${this.afterWalk(h.tradeId, h.partner, end.outcome === "not_there")}` };
  }

  /** The fetch of what a partner left in my chest: the trade counted it already, so only the fetch itself is told how it ended. */
  private async fetchLeft(h: Extract<Handoff, { kind: "fetch" }>, context: SkillContext, { keptBelow }: HandoffRun): Promise<HandoffEnd> {
    const end = await runHandoff(this.handingOver(context), h).then(handoffOutcome, thrownEnd);
    // One kept below a situation stays the running one: it is taken up again there, or its going from the stack is seen.
    if (end.outcome !== "dropped" || keptBelow?.() !== true) this.trades.fetchEnded(end.outcome);
    return end;
  }

  /** What a step's or a hand-off's context hears of the trade ledger and tells it: what my trades are owed, and what my own dug doorway gave back. */
  ledgerFacts(): Required<Pick<SkillContext, "owed" | "dugBack">> {
    return { owed: () => this.trades.owed(), dugBack: (items, carried) => this.trades.dugBack(items, carried) };
  }

  /** A give's or a fetch's context: it also tells what it takes out of a chest (a step's gains are its own by kind, `OwnWork`). */
  private handingOver(context: SkillContext): SkillContext {
    return { ...context, ...this.ledgerFacts(), takingOut: (asked, carried) => this.trades.takingOut(asked, carried) };
  }

  /** What is true next after a walk to a waiting partner failed or found nobody, once the controller counted it. */
  private afterWalk(tradeId: string, partner: string, nobody: boolean): string {
    const closed = this.trades.closedAs(tradeId);
    if (closed !== null) return overWords(closed);
    if (this.trades.leftToGive(tradeId) === null) return "Your side is given: nothing more to hand over.";
    const busy = this.trades.partnerBusy(tradeId);
    if (busy !== null) return `The trade stays: ${partner} ${busy}; your give is tried again by itself once they are free.`;
    return `The trade stays: your give is tried again by itself${nobody ? ` once you see ${partner}` : ""}.`;
  }

  private meetingWith(partner: string): MeetingHost {
    const { persona, board, clock = monotonicClock } = this.deps;
    return { trades: this.trades, persona, clock, meeting: this.trades.walksTo(partner) ? board : undefined };
  }

  /** The partner's witness for a give ({@link partnerWitness}); undefined for a player. */
  private witnessOf(h: Exclude<Handoff, { kind: "await" | "fetch" }>): PartnerWitness | undefined {
    const { board, log } = this.deps;
    if (h.kind !== "give" || board?.isLocal(h.partner) !== true) return undefined;
    return partnerWitness(h, { ...this.meetingWith(h.partner), board, log });
  }

  private queue(step: () => Promise<void>): Promise<void> {
    this.writes = this.writes.then(step).catch((error: unknown) => this.deps.log(`could not write a relation note: ${String(error)}`));
    return Promise.resolve();
  }

  private async saveNote(memory: Memory): Promise<void> {
    const outcome = await this.deps.body.act("note_save", memoryNote(memory, this.book.scoring), "Remember what I know of this character.");
    if (outcome.status !== "succeeded") this.deps.log(`could not save a relation (${outcome.status}): ${outcome.error ?? ""}`);
  }

  /** Deletes the older notes of the partner a context (`relation:<partner>`) names. */
  private async forgetNotes(context: string): Promise<void> {
    const partner = context.slice("relation:".length);
    const rows = await this.deps.runtime.queryBotData(relationNotesQuery(this.deps.persona.username, partner));
    const prefix = relationContextPrefix(partner);
    const ids = rows.filter((row) => String(row[1] ?? "").startsWith(prefix)).map((row) => Number(row[0])).filter((id) => Number.isInteger(id));
    if (ids.length === 0) return;
    const outcome = await this.deps.body.act("note_delete", { note_ids: ids }, "Forget the older notes of this relation.");
    if (outcome.status !== "succeeded") this.deps.log(`could not forget old relation notes (${outcome.status}): ${outcome.error ?? ""}`);
  }
}
