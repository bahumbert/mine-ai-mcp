// What an agent holds for relations: the book (saved as notes), the trade controller, and the calls the agent makes into them.
import type { OrderStock } from "../agent/order-stock.ts";
import type { Body } from "../body.ts";
import { BodyDown } from "../body-down.ts";
import type { ConversationRelations } from "../conversation/controller.ts";
import { manhattan } from "../conversation/state.ts";
import { monotonicClock, realClock, type Clock } from "../conversation/socialise.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { memoryNote, relationContextPrefix, relationNotesQuery, type Memory, type Recalled } from "../memory.ts";
import type { ChatDecision, ChatInput, Mind, TradeDecision } from "../mind.ts";
import { alwaysObeys } from "../order-consent.ts";
import type { Persona } from "../persona.ts";
import type { BotRuntime, BotSnapshot, HurtBy } from "../runtime-client.ts";
import type { CombatEvent, FightEnd } from "../runtime-events.ts";
import type { SkillContext } from "../skills.ts";
import type { TradeBoard } from "./board.ts";
import { RelationBook } from "./book.ts";
import { judgedSwap, resendRefusedTrade, restatedLine, withoutRepeat, type CheckedTrade, type SwapJudge } from "./chat-trade.ts";
import { TradeController } from "./controller.ts";
import { awaitTheirSide, GIVE_ALLOWANCE_MS, handoffOutcome, type PartnerWitness, runHandoff, type Handoff, type HandoffEnd } from "./handoff.ts";
import { ObeyMoods, type ObeyMood } from "./obey.ts";
import { sideText } from "./items.ts";
import { GIVE_OUTSIDE_TRADE } from "./order-refusal.ts";
import { NO_STOCK, ownChestsLines, readOwnStock, withStored, type OwnStock } from "./own-chests.ts";
import { ownChestFor } from "./partner-chest.ts";
import { badErrandNote, notObeyingLine, openingRelationLines, openOfferLine, tooFarLine } from "./prompts.ts";
import { expireRequests, heardFrom, modelAnswerCounts, openRequest, answerRequest, requestLines, withExpiredRequests, type RequestAnswer } from "./requests.ts";
import type { DecisionSeen } from "./checks.ts";
import { orderTaken, stockGiven, stockShare } from "./asking-cost.ts";
import { carried, readBag, type Stacks } from "../gathering/stacks.ts";
import { newRelation, scoredUpdate } from "./record.ts";
import { drifted, hitCount, hitRow, isHit, killerOf, killRow, scoringOf, settleRow, withHit, withKill, withSettle, withStrike } from "./score.ts";
import { isOpen } from "./trade.ts";
import { reachOf } from "./trading.ts";
import { MINUTE_MS, type ItemCount, type Relation, type RelationEvent, type TradeEvent } from "./types.ts";

/** With only a player's window open (no trade), the tick runs this often at most: it only watches for a payment tossed before the deal. */
const WATCH_LOOK_MS = 2_000;

/** Open requests are looked at for running out this often at most (monotonic clock; the requests' own times are wall times). */
const REQUEST_CHECK_MS = 5_000;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export type LookAnswer = "ticked" | "busy_wait" | "idle";

/** What a gift's hand-off asks of the record of what was fetched for each player (`OrderStock`). */
export type KeptStock = Pick<OrderStock, "keptFor" | "handedOver">;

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
  readonly journal: (e: TradeEvent | RelationEvent) => void;
  readonly log: (line: string) => void;
  /** The clock the book (wall times) and the waits for a partner's payment and record (durations) run on; the real ones (`realClock` for the book, `monotonicClock` for the waits) unless a test moves one clock for both. */
  readonly clock?: Clock;
  /** The monotonic clock the trade ledgers' windows and the look and request-check throttles run on; `monotonicNow` unless a test moves it. */
  readonly monotonic?: () => number;
  /** The brain's trade board, when the characters of one process trade with each other. */
  readonly board?: TradeBoard;
  /** Blocks (Manhattan) my talk carries: Localized Chat's range when the server has it, else the staying distance. */
  readonly hearingRange: number;
  /** Whether the player is in the game now (at the agent's last look). */
  readonly isOnline: (name: string) => boolean;
  /** A line from that name is in the inbox or its chat decision is still running. */
  readonly waitingFrom: (name: string) => boolean;
  /** The random source of the roll on whether an order is taken (its own, so no other draw moves it); `Math.random` unless a test scripts it. */
  readonly obeyRandom?: () => number;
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
  /** My latest death read (wall ms): an older hit did not kill me again, and a fight that ended around it settles nothing. */
  private diedAt = -Infinity;
  /** The fights that ended with something owed, per partner (lower case), until no death can still have cut them; lost on a restart (the grudge is not). */
  private readonly pendingSettles = new Map<string, { readonly partner: string; readonly endedAt: number; readonly owed: number }>();
  /** When the combat events of the previous read were applied (wall ms). */
  private readAt = -Infinity;
  /** Per partner (lower case), `struckAt` as it stood before the latest fight with them began. */
  private readonly struckBefore = new Map<string, number | null>();
  /** The gift trades whose stock was charged already (asking-cost.ts `stockGiven`): one charge per trade. */
  private readonly chargedTrades = new Set<string>();
  /** What was fetched for each player, the step runner's (`keepStock`); null before it: nothing was. */
  private keptStock: KeptStock | null = null;

  constructor(private readonly deps: AgentRelationsDeps) {
    const { persona, log } = deps;
    this.moods = new ObeyMoods(persona.settings.relations.obey);
    this.book = new RelationBook({ save: (memory) => this.queue(() => this.saveNote(memory)), remove: (context) => this.queue(() => this.forgetNotes(context)), now: () => this.now(), log, scoring: scoringOf(persona.settings.relations) });
    this.trades = new TradeController({
      self: persona.username, persona, book: this.book, settings: persona.settings.relations, now: () => this.monotonicNow(), wallNow: () => this.now(),
      takeHandoff: deps.takeHandoff, journal: deps.journal, log, ...(deps.board !== undefined && { board: deps.board }),
      ownChest: (from) => ownChestFor(deps.runtime, persona.username, from),
    });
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

  /** The relations block and the trade field for a chat request: the speaker's record, the other members', what the objective lacks, that an agent speaker out of reach cannot be gone to, and that the roll turned the speaker's orders down. */
  chatBlock(speaker: string, others: readonly string[], snapshot: BotSnapshot, stock: OwnStock = NO_STOCK): NonNullable<ChatInput["relations"]> {
    const { inReach, away } = reachOf(speaker, snapshot, this.deps.persona.settings.relations.tradeReach);
    // Another agent out of reach: it is told not to offer a walk to them (a player is gone to at any distance).
    const tooFar = this.deps.isAgent(speaker) && !inReach ? tooFarLine(speaker, away) : "";
    const mine = this.book.get(speaker);
    // A name the persona lists in `authority` is never rolled (owner 2026-12-22): `obeys` has nothing for it, so its order is taken.
    const rolled = alwaysObeys(this.deps.persona, speaker) ? null : this.rollFor(speaker);
    const refused = rolled !== null && !rolled.mood.obeys ? rolled : null;
    const refusing = refused === null ? "" : notObeyingLine(speaker, refused.current);
    if (refused !== null) this.deps.log(`${speaker}'s requests are turned down for now: rated ${Math.round(refused.current)}, chance ${Math.round(refused.mood.chance * 100)} %, rolled no`);
    const offer = this.deps.board?.offerFrom(speaker, this.deps.persona.username);
    const theirOffer = offer === undefined ? "" : openOfferLine(speaker, offer, snapshot.inventory, stock.near);
    // What an own chest holds is not lacking: it is fetched, not traded for.
    const lacks = this.deps.lacks(withStored(snapshot.inventory, [...stock.near, ...stock.far]));
    // The conversation lists the speaker too: each name once (any case), so the speaker's summary is not printed twice.
    const partners = [speaker, ...others].filter((name, i, all) => all.findIndex((other) => other.toLowerCase() === name.toLowerCase()) === i);
    const chests = ownChestsLines(stock);
    return {
      block: [this.trades.block(partners, lacks), chests, theirOffer, tooFar, refusing].filter((part) => part !== "").join("\n"),
      standing: [this.trades.block([speaker], []), chests].filter((part) => part !== "").join("\n"),
      tradeOn: true, ...(this.swapOpenWith(speaker) && { swapOpen: true as const }), ...(refused !== null && { refuses: true as const, ...(this.tradeOpenWith(speaker) !== null && { tradeOpen: true as const }) }), requests: mine === null ? [] : requestLines(mine, speaker, this.now()), ...(offer !== undefined && { seenOfferId: offer.id }),
    };
  }

  /** What my own chests hold, near and farther (`own-chests.ts`): what a trade can count on beyond the bag. */
  ownStock(snapshot: BotSnapshot): Promise<OwnStock> {
    return readOwnStock(this.deps.runtime, this.deps.persona.username, snapshot);
  }

  /** Whether something of mine rides on a trade or board offer open with the speaker; a gift they owe me is none. */
  private swapOpenWith(speaker: string): boolean {
    const { board, persona } = this.deps;
    return this.book.trades().some((t) => isOpen(t) && same(t.partner, speaker) && t.give.length > 0)
      // An offer's sides are its proposer's: theirs asks of me in `get`, mine in `give`.
      || (board?.offerFrom(speaker, persona.username)?.get.length ?? 0) > 0 || (board?.offerFrom(persona.username, speaker)?.give.length ?? 0) > 0;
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
    return drifted(this.book.get(speaker) ?? newRelation(speaker, now, temperament.defaultOpinion), now, temperament).score;
  }

  /** The character followed an order from `speaker`: its cost is written to their score and journaled; the number is the change (0 for a trusted speaker). */
  orderTaken(speaker: string): number {
    return orderTaken(this.askingDeps(), speaker);
  }

  /** The character gave stock to `partner`: its cost by `share` of the stock, journaled (asking-cost.ts); the number is the change. */
  stockGiven(partner: string, share: number, what: string, tradeId?: string): number {
    return stockGiven(this.askingDeps(), partner, share, what, tradeId);
  }

  private askingDeps() {
    return { book: this.book, persona: this.deps.persona, journal: this.deps.journal, clock: { now: () => this.now() }, log: this.deps.log, chargedTrades: this.chargedTrades };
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
    const { username: speaker, addressed, message: heard } = input.message;
    const offer = this.deps.board?.offerFrom(speaker, this.deps.persona.username);
    const unanswered = decision.trade === undefined && decision.errand === undefined && decision.tradeDropped === undefined && (decision.route === "talk" || decision.route === "act" || decision.route === "later");
    if (!unanswered || decision.say === "" || offer === undefined || offer.id !== input.relations?.seenOfferId) return decision;
    const terms = { give: offer.get, get: offer.give, first: offer.first === "me" ? "them" : "me" } as const;
    try {
      const answer = await this.deps.mind.spokenAnswer({ partner: speaker, heard, say: decision.say, give: terms.give, get: terms.get, line: { fromAgent: input.fromAgent === true, addressed: addressed === true } }, signal);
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
    const line = { fromAgent: input.fromAgent === true, addressed: input.message.addressed === true };
    return ({ give, get }, snapshot) => mind.judgeSwap({ persona, give, get, snapshot, lacks: lacks(snapshot.inventory), line }, signal);
  }

  /** A reply that carries a trade: the trade is checked on the world as it is now, and sent back once when the checks refuse it or the character judges the swap bad for itself; the snapshot of the last check comes with it. */
  checkedTrade(first: ChatDecision, input: ChatInput, o: { readonly speaker: string; readonly heardAt: number; readonly snapshot: BotSnapshot; readonly signal: AbortSignal }): Promise<CheckedTrade> {
    return resendRefusedTrade({ mind: this.deps.mind, judge: this.swapJudge(input, o.signal), input, first, trades: this.trades, log: this.deps.log, fresh: () => this.deps.runtime.status(), stored: async (snapshot) => (await this.ownStock(snapshot)).near, ...o });
  }

  /** Why this swap cannot be proposed to `partner` now, else null. */
  async whyNoTrade(trade: TradeDecision, partner: string, snapshot: BotSnapshot): Promise<string | null> {
    return this.trades.checkDecision(trade, partner, snapshot, (await this.ownStock(snapshot)).near);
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
    const codeWindow = this.book.scoring.score.requestAnswerMinutes * MINUTE_MS;
    if (before === null || !modelAnswerCounts(before, mine.n, mine.answer, this.trades.codeClosedSince(speaker, this.now() - codeWindow))) {
      return void this.deps.log(`my_request ${mine.n} (${mine.answer}) from ${speaker} names no open request, or code answered it or closed another of my requests to them just before: ignored`);
    }
    await scoredUpdate(this.book, speaker, (r) => answerRequest(r, mine.n, mine.answer, this.now(), this.book.scoring), this.deps.journal)
      .catch((error: unknown) => this.deps.log(`could not note ${speaker}'s answer to my request: ${String(error)}`));
  }

  /** The ask of the other bot of this brain `asker`, in the line I heard as `heard`, is answered: the board tells the asker, which scores it in its own record of me. `what`: my words for the order I agreed to. */
  askAnswered(asker: string, heard: string, answer: RequestAnswer, what?: string): void {
    void this.deps.board?.askAnswered(asker, this.deps.persona.username, heard, answer, what);
  }

  /** Whether `name` is a character of this brain: what its code agreed to stays open until its code reports the end. */
  private onBoard(name: string): boolean {
    return this.deps.board?.isLocal(name) === true;
  }

  /** My own line `line` asked these characters for something: each becomes an open request (heard, or not, when it was said). */
  asked(names: readonly string[], what: string, whisperTo: string | null, snapshot: BotSnapshot, line?: string): void {
    const now = this.now();
    for (const name of names) {
      const online = snapshot.players.find((p) => same(p.username, name));
      const known = this.book.get(name);
      if (same(name, this.deps.persona.username) || (online === undefined && known === null)) continue;
      const heard = online !== undefined && ((whisperTo !== null && same(whisperTo, name)) || (online.position !== null && manhattan(online.position, snapshot.position) <= this.deps.hearingRange));
      void this.book.update(online?.username ?? known?.partner ?? name, (r) => openRequest(r, what, now, heard, { doerOnBoard: this.onBoard(name), ...(line !== undefined && { line }) })).catch((error: unknown) => this.deps.log(`could not note my request to ${name}: ${String(error)}`));
    }
  }

  /** A line to me from this character, read at `at`: the requests I made of them before it are answered, so their silence is never scored. A stranger gets no record. */
  heardFrom(name: string, at: number = this.now()): void {
    if (this.book.get(name) === null) return;
    // No look at the open requests here: the ask's own update may still be queued, and this one runs after it.
    void this.book.update(name, (r) => heardFrom(r, at)).catch((error: unknown) => this.deps.log(`could not note a line from ${name} against my requests: ${String(error)}`));
  }

  /** A player hit me: it costs by the health it took, and each hit is journaled with its own amount, 0 included. A thorns hit writes nothing. */
  hurt(h: HurtBy): Promise<void> {
    if (!isHit(h)) return Promise.resolve();
    const now = this.now();
    // The claim before my latest one (kept by struckFirst): a hit that came before that claim may still answer it. Read
    // inside the update, as `strikeMissed` does: a strike queued before this hit has moved it by then.
    return this.scoreFight(h.attacker, `the hit by ${h.attacker}`, (r) => withHit(r, h, now, this.book.scoring, this.struckBefore.get(h.attacker.toLowerCase()) ?? null), (next, delta) => hitRow(next, h, delta));
  }

  /**
   * The hits, deaths and fight ends of one read, applied in their order, then the settlings that are due; called at
   * every read, with no event too. It never rejects.
   */
  async combat(events: readonly CombatEvent[]): Promise<void> {
    const previousReadAt = this.readAt;
    this.readAt = this.now();
    for (const event of events) {
      if (event.kind === "hurt") await this.hurt(event.hurt);
      else if (event.kind === "death") await this.died(event.at);
      else await this.fought(event);
    }
    await this.settleDue(previousReadAt);
  }

  /** Whether a death at `diedAt` cut the fight that ended at `endedAt`: the kill window, either side of the end. */
  private cutByDeath(endedAt: number, diedAt: number): boolean {
    return Math.abs(diedAt - endedAt) <= this.book.scoring.score.hit.killerSeconds * 1000;
  }

  /** My death: a fight it cut settles nothing, and whoever hit me last within the kill window, and since my death before it, pays for it. */
  private async died(at: number): Promise<void> {
    const since = this.diedAt;
    this.diedAt = at;
    for (const [key, settling] of this.pendingSettles) {
      if (this.cutByDeath(settling.endedAt, at)) this.pendingSettles.delete(key);
    }
    const thisLife = this.book.records().filter((r) => r.lastHurt !== null && r.lastHurt > since);
    const killer = killerOf(thisLife, at, this.book.scoring);
    if (killer === null) return;
    await this.scoreFight(killer, `that ${killer} killed me`, (r) => withKill(r, at, this.book.scoring), killRow);
  }

  /**
   * The end of a fight of mine: with no hit landed and a living target, the first strike it claimed is taken back. With
   * one, or the target dead, what they owe now is to be settled, unless my death ended it (one read later says so too).
   */
  private async fought(end: FightEnd): Promise<void> {
    if (end.hitsLanded === 0 && end.outcome !== "target_died") return this.strikeMissed(end.target, end.at);
    if (end.outcome === "bot_died" || this.cutByDeath(end.at, this.diedAt)) return;
    const owed = this.book.get(end.target)?.grudge ?? 0;
    if (owed > 0) this.pendingSettles.set(end.target.toLowerCase(), { partner: end.target, endedAt: end.at, owed });
  }

  /** Settles the fights whose window for a death had closed by the previous read: this one holds every death inside it. */
  private async settleDue(previousReadAt: number): Promise<void> {
    for (const [key, { partner, endedAt, owed }] of this.pendingSettles) {
      if (previousReadAt - endedAt <= this.book.scoring.score.hit.killerSeconds * 1000) continue;
      this.pendingSettles.delete(key);
      const now = this.now();
      await this.scoreFight(partner, `that I got back at ${partner}`, (r) => withSettle(r, now, this.book.scoring, owed), settleRow);
    }
  }

  /** One change a fight makes to the score, saved and journaled with the row `row` makes of it; a failure is logged. */
  private scoreFight(partner: string, what: string, change: (r: Relation) => { readonly relation: Relation; readonly delta: number }, row: (next: Relation, delta: number) => RelationEvent): Promise<void> {
    let delta = 0;
    return this.book.update(partner, (r) => {
      const scored = change(r);
      delta = scored.delta;
      return scored.relation;
    })
      .then((next) => this.deps.journal(row(next, delta)))
      .catch((error: unknown) => this.deps.log(`could not note ${what}: ${String(error)}`));
  }

  /** My fight with this partner begins: I struck first unless they hit me lately. What stood before is kept for `strikeMissed`. */
  async struckFirst(partner: string): Promise<void> {
    const now = this.now();
    await this.book.update(partner, (r) => {
      this.struckBefore.set(partner.toLowerCase(), r.struckAt);
      return withStrike(r, now, this.book.scoring);
    }).catch((error: unknown) => this.deps.log(`could not note that I struck ${partner}: ${String(error)}`));
  }

  /** A fight with them ended with no hit landed: the strike it claimed is taken back, a claim made after `endedAt` stays. */
  async strikeMissed(partner: string, endedAt: number = this.now()): Promise<void> {
    const key = partner.toLowerCase();
    if (!this.struckBefore.has(key)) return;
    await this.book.update(partner, (r) => {
      const before = this.struckBefore.get(key) ?? null;
      // A null claim here was cleared by their hit (score.ts withHit): a cleared claim is never brought back.
      return r.struckAt === before || r.struckAt === null || r.struckAt > endedAt ? r : { ...r, struckAt: before };
    }).catch((error: unknown) => this.deps.log(`could not take back my strike on ${partner}: ${String(error)}`));
  }

  /** How many times this partner hit me inside the count window, now. */
  recentHits(partner: string): number {
    const r = this.book.get(partner);
    return r === null ? 0 : hitCount(r, this.now(), this.book.scoring);
  }

  /** Requests that ran out are closed and the ignored ones score, as the clock says (no model call, no brain tick needed). */
  private expireOpenRequests(): void {
    const checkedAt = this.monotonicNow();
    if (checkedAt - this.lastRequestCheckAt < REQUEST_CHECK_MS) return;
    this.lastRequestCheckAt = checkedAt;
    const now = this.now();
    const { requestAnswerMinutes } = this.book.scoring.score;
    for (const r of this.book.records()) {
      const o = { waiting: this.deps.waitingFrom(r.partner), offline: !this.deps.isOnline(r.partner), doerOnBoard: this.onBoard(r.partner) };
      if (expireRequests(r, now, requestAnswerMinutes, o).relation === r) continue;
      void scoredUpdate(this.book, r.partner, (current) => {
        // Read inside the update: a line queued before it may have marked a request heard since this look.
        for (const q of expireRequests(current, now, requestAnswerMinutes, o).heardDropped) this.deps.log(`request to ${r.partner} for ${q.what} dropped: they spoke since`);
        return withExpiredRequests(current, now, this.book.scoring, o);
      }, this.deps.journal)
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
      asked: (names, what, snapshot, line) => this.asked(names, what, null, snapshot, line),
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

  /** How many relations ticks counted gains (ran with a baseline): the agent's own-work window moves by it. */
  countedTicks(): number {
    return this.trades.countedTicks();
  }

  /** Runs one hand-off and tells the controller how it ended. */
  async runHandoff(h: Handoff, context: SkillContext): Promise<HandoffEnd> {
    if (h.kind === "collect") this.trades.receiving(h.tradeId);
    if (h.kind === "await") return this.awaitPayment(h.tradeId, h.partner, context);
    if (h.kind === "fetch") return this.fetchLeft(h, context);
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
      // A gift (nothing back) is charged by its share of the stock it took: the bag as it was before the hand-off tells that share.
      // (A failed read leaves the hand-off running; only its stock charge is skipped.)
      const gift = h.kind === "give" && this.trades.asksNothing(h.tradeId) ? h : null;
      const bagBefore = gift === null ? null : await readBag(context.runtime);
      if (h.kind === "give") this.trades.giveRunning(h.tradeId, true);
      const back = { getBackMs: Math.max(0, this.trades.payBackLeftMs(h.tradeId) - GIVE_ALLOWANCE_MS), stillDue: () => this.trades.closedAs(h.tradeId) === null };
      try {
        end = handoffOutcome(await runHandoff({ ...context, owed: () => this.trades.owed() }, { ...h, items: left }, (credit) => taken.push(credit), back, this.witnessOf(h)));
      } finally {
        // What the partner took counts even when the rest was not taken, an error included: the retake gives only what is left.
        if (taken.length > 0) await this.trades.tookInHandoff(h.tradeId, taken);
        if (gift !== null) this.settleGift(gift, bagBefore, taken);
      }
    } catch (error) {
      // A body the supervisor keeps down is no failed give: the trade keeps its attempts and the work loop retries when it is back.
      if (error instanceof BodyDown) throw error;
      end = { outcome: "failed", detail: error instanceof Error ? error.message : String(error) };
    } finally {
      this.trades.giveRunning(h.tradeId, false);
    }
    if (end.outcome === "dropped") this.trades.handoffDropped(h.tradeId);
    else await this.trades.handoffEnded(h.tradeId, end.outcome, end.detail);
    return end;
  }

  /** The step runner's record of what was fetched for each player, which a gift's hand-off reads and uses up. */
  keepStock(stock: KeptStock): void {
    this.keptStock = stock;
  }

  /**
   * What a gift's hand-off gave: what was fetched for the partner costs it nothing and is used up by what it took; the rest
   * costs by its share of the stock in the bag before (`bagBefore`, null when unread: no cost). A paid trade never comes
   * here and uses up nothing: the partner paid for what it got, so what was fetched for it stays its own.
   */
  private settleGift({ partner, tradeId }: Extract<Handoff, { kind: "give" }>, bagBefore: Stacks | null, taken: readonly ItemCount[]): void {
    const kept = (item: string) => this.keptStock?.keptFor(this.deps.persona, partner, item) ?? 0;
    const totals = new Map<string, number>();
    for (const { item, count } of taken) totals.set(item, (totals.get(item) ?? 0) + count);
    // Only goods the bag held before are stock: a gift of goods it never held has no share to take (a check refuses such a trade anyway).
    const charged = [...totals].flatMap(([item, count]) => {
      const beyond = count - Math.min(count, kept(item));
      return bagBefore !== null && beyond > 0 && carried(bagBefore, item) > 0 ? [{ item, count: beyond }] : [];
    });
    if (bagBefore !== null && charged.length > 0) this.stockGiven(partner, Math.max(...charged.map(({ item, count }) => stockShare(bagBefore, kept, item, count))), sideText(charged), tradeId);
    this.keptStock?.handedOver(partner, taken);
  }

  /** The fetch of what a partner left in my chest: the trade counted it already, so only the fetch itself is told how it ended. */
  private async fetchLeft(h: Extract<Handoff, { kind: "fetch" }>, context: SkillContext): Promise<HandoffEnd> {
    let end: HandoffEnd = { outcome: "dropped", detail: "stopped" };
    try {
      end = handoffOutcome(await runHandoff(context, h));
    } finally {
      this.trades.fetchEnded(end.outcome === "done");
    }
    return end;
  }

  /** What a give to a character of this brain may ask of the partner: its own record of the trade, a call to come down, and its chest while it is out of sight; undefined for a player. */
  private witnessOf(h: Exclude<Handoff, { kind: "await" | "fetch" }>): PartnerWitness | undefined {
    const { board, persona, clock = monotonicClock } = this.deps;
    if (h.kind !== "give" || board?.isLocal(h.partner) !== true) return undefined;
    return {
      unclaimed: () => this.trades.unclaimedByPartner(h.tradeId), cannotReach: () => board.cannotReach(h.tradeId, persona.username, h.partner), clock, log: this.deps.log,
      chest: { find: (from) => board.chestOf(h.partner, from), left: (at, items) => board.leftInChest(h.tradeId, persona.username, h.partner, at, items) },
    };
  }

  /** The wait for their side: it ends when their payment is credited, at the bound, or when stopped; it never counts as a give. */
  private async awaitPayment(tradeId: string, partner: string, context: SkillContext): Promise<HandoffEnd> {
    const { persona, clock = monotonicClock } = this.deps;
    let end: HandoffEnd;
    try {
      end = handoffOutcome(await awaitTheirSide(context, partner, {
        stillAwaiting: () => this.trades.awaits(tradeId), endedAs: () => this.trades.awaitOver(tradeId), clock, maxMs: Math.min(persona.settings.relations.startMinutes * 60_000, this.trades.payBackLeftMs(tradeId)), openingDistance: persona.settings.conversation.openingDistance,
        askedToCome: () => this.trades.askedToCome(tradeId),
      }));
    } catch (error) {
      if (error instanceof BodyDown) throw error;
      end = { outcome: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
    // A dropped wait may only be set aside below a give or a collect: the controller learns it left the stack from the agent's next look.
    if (end.outcome !== "dropped") this.trades.awaitEnded(tradeId, end.outcome);
    return end;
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
