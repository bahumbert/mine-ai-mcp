// The per-agent trade controller: chat decisions become trades, payments are credited, deadlines run, hand-offs and judgments are asked for.
import type { GistPartner, TradeDecision } from "../mind.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { manhattan } from "../conversation/state.ts";
import { AwaitedGifts } from "./awaited-gifts.ts";
import { relationsBlockOf } from "./block-lines.ts";
import type { BoardOffer, BoardPeer, TradeEndWhy } from "./board.ts";
import type { RequestAnswer } from "./requests.ts";
import { checkTradeDecision, type DecisionSeen, isAskedGift, isGiftToMe } from "./checks.ts";
import type { TradeControllerDeps } from "./controller-deps.ts";
import { DealHoldings } from "./deal-holdings.ts";
import { creditArrived, creditGains, type CreditHost } from "./credits.ts";
import { writeGist } from "./gist-nudge.ts";
import { GiveBook } from "./gives.ts";
import { awaitKey, type HandoffEnd } from "./handoff.ts";
import { gaveOutside, type HandoffHost, giveIfCovered, handoffEnded, type Seen, seenIn, startAgreed, startDeferred, tookInHandoff, wantedByTrades } from "./handoff-lifecycle.ts";
import { HandoffQueue } from "./handoff-queue.ts";
import { type OwedItem, sideText } from "./items.ts";
import { TradeLedgers } from "./ledgers.ts";
import { promisedElsewhere, whyUnpayable } from "./payable.ts";
import { boardPeerHandlers } from "./peer.ts";
import { OwnProposals } from "./proposals.ts";
import { LeftForMe, type Place } from "./partner-chest.ts";
import { PartnerRecord, stepGiveKey } from "./partner-record.ts";
import { PayBackPauses } from "./pay-back-pause.ts";
import { PickupAllowance } from "./pickup-allowance.ts";
import { heldAwaits } from "./held.ts";
import { heldWindow } from "./record.ts";
import { recordTrade, savePause, settleOpenTrades, syncPauses } from "./trade-writes.ts";
import { agreesToOffer, agreeTrade, cancelTrade, closedBeforeGiven, endedWhileWaiting, flipped, giverFirst, type HeldWindow, isOpen, owedItems, partnerPosition, repeatOfDone, restatedTrade, sameDealTerms, sameTerms, stillOwesMe, tradeOfAsk } from "./trade.ts";
import { type Clocks, type GiveProgress, type ItemCount, MINUTE_MS, type Trade } from "./types.ts";
import { awaitsTheirSide, collectViewOf, creditedTo, creditHostOf, endedSince, leftToGive, outsideGiveTarget, owedBy, owedTo, payBackLeftMs, type TradeEventName } from "./views.ts";

export type { TradeControllerDeps } from "./controller-deps.ts";

type EventName = TradeEventName;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export class TradeController implements BoardPeer {
  private previous: Seen | null = null;
  /** The posted needs awaited at the last tick: what reaches the bag since then may be theirs. */
  private watched: ReadonlySet<string> = new Set();
  private position: Position | null = null;
  private partners: ReadonlyMap<string, Position | null> = new Map();
  private readonly gives: GiveBook;
  private readonly queue: HandoffQueue;
  /** What partners left in my chests, to fetch. */
  private readonly leftForMe: LeftForMe;
  /** What a deal counts as mine against a partner, and my own chests as last read (`deal-holdings.ts`). */
  readonly holdings: DealHoldings;
  /** The earlier ledger, who stood near, and the collect fallback. */
  private readonly ledgers: TradeLedgers;
  private readonly allowance = new PickupAllowance();
  /** The gifts of players still to come. */
  private readonly gifts: AwaitedGifts;
  /** My proposals: made, replaced, and agreed when paid or asked for. */
  private readonly proposals: OwnProposals;
  private readonly nobodyGave = new Set<string>();
  /** Trades whose giver said it cannot reach me: my wait for that trade walks to it, once. */
  private readonly cameDown = new Set<string>();
  /** When code last closed a request of mine to each partner (wall time, lower-case names). */
  private readonly closedByCode = new Map<string, number>();
  /** Gives the agent is running now (hand-offs by trade, steps by `stepGiveKey`), from start to credit: the tick claims nothing for them, even once a stop cleared their `pending`. */
  private readonly running_ = new Set<string>();
  /** Agreed trades (oldest agreement first) that had no inventory to claim against when they were agreed: started by the next tick, from its bag. */
  private readonly startAtNextTick = new Set<string>();
  private ticksCounted = 0;
  /** The pauses of the pay-back clocks (a situation of mine, or of the partner). */
  private readonly pauses: PayBackPauses;
  /** What a situation has me busy with, as my partners are told it; null with none. */
  private busyWhy: string | null = null;
  /** Why I can take no goods now, as a partner reads it from the board; null while I can. */
  private cannotTakeWhy: string | null = null;
  /** I am away on a player's order. */
  private onOrder = false;
  private readonly running = new Set<Promise<void>>();
  private chain: Promise<unknown> = Promise.resolve();

  private readonly peer: BoardPeer;
  private readonly shown: PartnerRecord;
  /** The live state the hand-off steps and the views read: every member answers what the controller holds at the call. */
  private readonly host: HandoffHost;

  constructor(private readonly deps: TradeControllerDeps) {
    this.gives = new GiveBook(deps.now, deps.wallNow, deps.settings.payBackMinutes * MINUTE_MS);
    this.holdings = new DealHoldings({ deps, creditedTo: (partner) => creditedTo(this.host, partner, this.openWith(partner)), leftOf: (trade) => this.gives.leftOf(trade), heldWindow: () => this.heldWindow() });
    this.queue = new HandoffQueue(this.gives, deps.now, (h) => this.gifts.handOut(h));
    this.pauses = new PayBackPauses(deps.now, deps.wallNow);
    this.leftForMe = new LeftForMe({ now: deps.now, triedForMs: deps.settings.payBackMinutes * MINUTE_MS, take: deps.takeHandoff, log: deps.log });
    this.ledgers = new TradeLedgers({ gives: this.gives, find: (id) => this.find(id), recordReceived: (trade) => this.recordStep(trade, "received") });
    this.gifts = new AwaitedGifts({ deps, collects: this.ledgers.collects, find: (id) => this.find(id), waitOver: (id) => this.queue.awaitOver(id), cancelled: (trade) => this.record(trade, "cancelled") });
    this.proposals = new OwnProposals({
      self: deps.self, board: deps.board, book: deps.book, gives: this.gives, ledgers: this.ledgers, log: deps.log,
      find: (id) => this.find(id), record: (trade, ...events) => this.record(trade, ...events), startAgreed: (trade, partner, at, carried) => startAgreed(this.host, trade, partner, at, carried),
      promisedElsewhere: (trade, carried) => promisedElsewhere(this.holdings.input(trade.partner, carried, true), trade),
    });
    this.peer = boardPeerHandlers({
      self: deps.self, wallNow: deps.wallNow, log: deps.log,
      whyUnpayable: (t) => this.whyUnpayableNow(t), tellEnd: (t, why) => this.tellEnd(t, why),
      find: (id) => this.find(id), tracked: (step) => this.tracked(step), record: (t, event) => this.record(t, event), startAgreed: (t, partner) => startAgreed(this.host, t, partner, this.clocks()),
      waiting: (id) => this.queue.awaiting.has(id), comeTo: (id) => void this.cameDown.add(id), keepSpot: (id, at) => this.queue.keepSpot(id, at), holdWait: (id) => this.queue.giverComing(id),
      partnerPause: (trade, why, clockOnly) => this.pauseForPartner(trade, why, clockOnly),
      book: deps.book, journal: deps.journal, codeClosed: (partner, now) => this.codeClosed(partner, now),
      ownChest: async (from) => await deps.ownChest?.(from) ?? null, received: (t) => this.recordStep(t, "received"), toFetch: (id, chest, items) => this.leftForMe.add(id, chest, items),
    });
    this.shown = new PartnerRecord({ book: deps.book, board: deps.board, gives: this.gives, log: deps.log, find: (id) => this.find(id), givePending: (id) => this.queue.givePending(id) || this.running_.has(id) || this.running_.has(stepGiveKey(this.find(id)?.partner ?? "")), heldWindow: () => this.heldWindow(), giveIfCovered: (t, partner) => giveIfCovered(this.host, t, partner) });
    this.host = {
      outsideGiveTarget: (partner, item, due) => this.outsideGiveTarget(partner, item, due),
      deps, gives: this.gives, queue: this.queue, ledgers: this.ledgers, pauses: this.pauses, shown: this.shown, startAtNextTick: this.startAtNextTick, nobodyGave: this.nobodyGave,
      partners: () => this.partners, position: () => this.position, previous: () => this.previous, find: (id) => this.find(id), heldWindow: () => this.heldWindow(),
      carriedNow: (snapshot) => this.carriedNow(snapshot), forgetSeen: () => this.forgetSeen(), retakeReady: (trade, at) => this.retakeReady(trade, at), holds: (speaker, carried) => this.holdings.input(speaker, carried, true),
      record: (trade, ...events) => this.record(trade, ...events), recordStep: (trade, event, note) => this.recordStep(trade, event, note), tellEnd: (trade, why) => this.tellEnd(trade, why), codeClosed: (partner, now) => this.codeClosed(partner, now),
    };
    deps.board?.join(deps.self, this);
  }

  offerAccepted(tradeId: string, by: string): Promise<void> { return this.peer.offerAccepted(tradeId, by); }
  offerDeclined(tradeId: string, by: string, why: string): Promise<void> { return this.peer.offerDeclined(tradeId, by, why); }
  partnerEnded(tradeId: string, by: string, why: TradeEndWhy): Promise<void> { return this.peer.partnerEnded(tradeId, by, why); }
  receivedFor(tradeId: string): readonly ItemCount[] | null { return this.peer.receivedFor(tradeId); }
  cannotReach(tradeId: string, by: string): Promise<void> { return this.peer.cannotReach(tradeId, by); }
  askAnswered(by: string, heard: string, answer: RequestAnswer, what?: string): Promise<void> { return this.peer.askAnswered(by, heard, answer, what); }
  ownChest(from: Place): Promise<Position | null> { return this.peer.ownChest(from); }
  leftInChest(tradeId: string, by: string, at: Position, items: readonly ItemCount[]): Promise<void> { return this.peer.leftInChest(tradeId, by, at, items); }
  waitsAt(tradeId: string, by: string, at: Position): Promise<void> { return this.peer.waitsAt(tradeId, by, at); }
  onItsWay(tradeId: string, by: string): Promise<void> { return this.peer.onItsWay(tradeId, by); }
  payBackPaused(tradeId: string, by: string, why: string | null, clockOnly?: boolean): Promise<void> { return this.peer.payBackPaused!(tradeId, by, why, clockOnly); }

  /** A situation has me busy (`why`, as partners are told it), or no longer (null): the next tick pauses or resumes the clocks of the trades I paid on. */
  busyWith(why: string | null): void { this.busyWhy = why; }

  /** I am shut in and can take no goods (`why`), or can again (null): a giver reads it before its toss, and the next tick holds the clocks of the trades that bring me goods. */
  cannotTakeNow(why: string | null): void { this.cannotTakeWhy = why; }
  cannotTake(): string | null { return this.cannotTakeWhy; }

  /** I run a player's order (`on`), or no longer: the next tick holds the clocks alone of the paid trades I owe on. */
  awayOnOrder(on: boolean): void { this.onOrder = on; }

  /** Why the trade's partner can deal with no give or wait of it, as it told it (a situation, shut in); null while it can. */
  partnerBusy(tradeId: string): string | null { return this.pauses.theirReason(tradeId); }

  /** The partner paused the trade's clock (`why`), or ended its pause (null). */
  private async pauseForPartner(trade: Trade, why: string | null, clockOnly?: boolean): Promise<void> {
    const held = this.pauses.holdsFully(trade.id, "them");
    const moved = why === null ? this.pauses.end(trade, "them") : this.pauses.begin(trade, "them", why, clockOnly);
    if (why !== null) this.deps.log(`trade: ${trade.partner} ${why}; the pay-back clock of ${trade.id} waits`);
    if (held && !this.pauses.holdsFully(trade.id, "them")) {
      // The pause ended my wait, and what a give found during it says nothing of now: both are due again.
      this.queue.retakeWait(trade.id);
      this.queue.giveAgain(trade.id, this.walksTo(trade.partner));
    }
    if (moved !== null) await savePause(this.host, moved);
  }

  /** Where my give walks to for a partner it does not see: the spot its wait told, else the place of its trade lines. */
  waitSpot(tradeId: string): Position | null {
    const trade = this.find(tradeId);
    return trade === undefined ? null : this.queue.spotOf(tradeId) ?? this.deps.told?.(trade.partner) ?? null;
  }

  /** My give walks to `spot`: the one remembered when it finds nobody to take there. */
  walkingTo(tradeId: string, spot: Position): void { this.queue.walkingTo(tradeId, spot); }

  /** The ms left of the pay-back time when the giver said it walks to me, else null. */
  comingLeftMs(tradeId: string): number | null { return this.queue.isGiverComing(tradeId) ? this.payBackLeftMs(tradeId) : null; }

  /** Aborted when the trade ends, at once for one that is over. */
  closing(tradeId: string): AbortSignal {
    const trade = this.find(tradeId);
    return trade === undefined || !isOpen(trade) ? AbortSignal.abort() : this.queue.closing(tradeId);
  }

  /** Code closed one of my requests to `partner` at `now` (the board's answer): the model's own refusal or done for it is not counted for a while. */
  codeClosed(partner: string, now: number): void { this.closedByCode.set(partner.toLowerCase(), now); }

  /** Whether code closed one of my requests to `partner` at or after `since`. */
  codeClosedSince(partner: string, since: number): boolean { return (this.closedByCode.get(partner.toLowerCase()) ?? -Infinity) >= since; }

  /** An agreed trade I ended or broke: the partner bot of this brain is told, so its record ends the same trade. A proposal is answered through the board's offer instead. */
  private tellEnd(trade: Trade, why: TradeEndWhy): void {
    if (trade.state !== "proposed") this.deps.board?.tradeEnded(trade.id, this.deps.self, trade.partner, why);
  }

  /** Null when a propose or accept can become a trade, else the reason that is sent back to the chat tier once. */
  checkDecision(d: TradeDecision, speaker: string, snapshot: BotSnapshot): string | null {
    // A gift still to come, said again, makes nothing new: no check refuses it, so the line is never read as a plain order.
    if (this.gifts.saidAgain(d, speaker) !== undefined) return null;
    const agent = this.deps.anyDistance?.(speaker) === true;
    const told = (this.deps.told?.(speaker) ?? null) !== null;
    const holds = this.holdings.input(speaker, snapshot.inventory, this.answersMyOffer(d, speaker));
    return checkTradeDecision({ decision: this.termsWith(d, speaker), ...holds, snapshot, maxOpenTrades: this.deps.settings.maxOpenTrades, reach: this.deps.settings.tradeReach, agent, told });
  }

  /** Whether `d` is the speaker's yes to my standing offer, on its own terms: no new promise. */
  private answersMyOffer(d: TradeDecision, speaker: string): boolean {
    const mine = this.openWith(speaker);
    return d.action === "accept" && this.offerFromPartner(speaker) === undefined && mine?.state === "proposed" && sameDealTerms(mine, d);
  }

  /** {@link DealHoldings.freeOf}: what an offer of the speaker is shown and checked against. */
  freeOf(...of: Parameters<DealHoldings["freeOf"]>): ReturnType<DealHoldings["freeOf"]> { return this.holdings.freeOf(...of); }

  /** Why an accept of my proposal cannot be paid from the last tick's bag; null with no bag known (the next tick checks). */
  private whyUnpayableNow(trade: Trade): string | null {
    return this.previous === null ? null : whyUnpayable(this.holdings.input(trade.partner, this.previous.inventory, true), trade);
  }

  /**
   * The trade a propose or accept of the speaker's line re-states, else undefined (spec 2026-11-08-trading-p2-fixes D7b).
   * The speaker's agreed trades always count. The trade done just before the line was heard (`heardAt`) counts too, also after a refusal (its giver no longer holds the items),
   * but only with nothing open or offered by the speaker, as `onDecision` ignores a repeat: an accept of my own proposal agrees it.
   * `afterRefusal` (the checks refused the reply's trade): a trade of another partner counts too when the speaker has no trade or offer with me either way.
   * An accept of a bot's line heard after the end counts too (`isLateTalk`).
   */
  restatement(d: TradeDecision, speaker: string, o: { readonly afterRefusal: boolean; readonly heardAt?: number }): Trade | undefined {
    // A player's gift said again is `onDecision`'s: taken out of the line here, the line would read as a plain order.
    if (isGiftToMe(d) && this.deps.board?.isLocal(speaker) !== true) return undefined;
    const nothingOpen = this.openWith(speaker) === undefined && this.offerFromPartner(speaker) === undefined;
    const others = o.afterRefusal && nothingOpen && this.deps.board?.offerFrom(this.deps.self, speaker) === undefined;
    return restatedTrade(this.deps.book.trades(), d, speaker, { others, done: nothingOpen, now: this.clocks().wallNow, lateTalk: this.isLateTalk(d, speaker), ...(o.heardAt !== undefined && { heardAt: o.heardAt }) });
  }

  /**
   * Whether an accept, with no offer of the speaker open, answers late talk about a trade just done when there is one: the speaker
   * is a bot of this brain, whose new swap comes as an offer on the board, while its line ("I'm handing over the bread now!") answers
   * an older one; my model then writes the done trade again, at times with other amounts (all 16 of live t27a-t27f, 2026-12-22).
   * A gift asked for again is no late talk (spec 2026-11-07-gift-asked-for D5).
   */
  private isLateTalk(d: TradeDecision, speaker: string): boolean {
    return d.action === "accept" && d.give.length > 0 && d.get.length > 0 && this.deps.board?.isLocal(speaker) === true;
  }

  /** The proposal the partner (a bot of this brain) posted to me, still open. */
  private offerFromPartner(partner: string): BoardOffer | undefined {
    return this.deps.board?.offerFrom(partner, this.deps.self);
  }

  /** The terms a propose or accept of the speaker's line would make a trade of. */
  termsWith(d: TradeDecision, speaker: string): TradeDecision {
    return this.termsOf(d, d.action === "accept" ? this.offerFromPartner(speaker) : undefined);
  }

  /** What an accept stands for: the proposer's terms, mirrored, when a bot of this brain proposed to me; else what my model wrote. */
  private termsOf(d: TradeDecision, offer: BoardOffer | undefined): TradeDecision {
    return offer === undefined ? d : { action: "accept", give: offer.get, get: offer.give, first: flipped(offer.first) };
  }

  /**
   * The chat decision's trade: a proposal, an agreement (the give starts when I go first) or an end. Answers the id of the trade it proposed or agreed, else null.
   * `seen`: what the model read when it decided: the time of the line it answers, and the id of the speaker's offer on the board then.
   */
  onDecision(decided: TradeDecision, speaker: string, snapshot: BotSnapshot, seen?: DecisionSeen): Promise<string | null> {
    return this.exclusive(async () => {
      const at = this.clocks();
      const now = at.wallNow;
      // The inventory the next tick's gains are counted from, when no tick has been watching.
      if (this.previous === null) {
        this.previous = seenIn(snapshot);
        this.ledgers.countingFrom(snapshot.inventory);
      }
      const gift = this.gifts.saidAgain(decided, speaker);
      if (gift !== undefined) {
        this.gifts.expect(gift);
        return this.note(gift.id, `trade: ${speaker} says the gift ${gift.id} again: no new trade`);
      }
      const mine = this.gifts.calledOff(decided, speaker) ?? this.openWith(speaker);
      const local = this.deps.board?.isLocal(speaker) === true;
      const theirOffer = this.offerFromPartner(speaker);
      // Only the pick names a yes's id: a talk's reply neither accepts, ends nor counters it.
      if (theirOffer?.place !== undefined && theirOffer.id !== seen?.seenOfferId) return this.note(null, `trade: ${speaker}'s yes to my ask waits for my pick; the trade of this reply is not applied`);
      // My propose of the very swap they offer is my yes to it, also when the two crossed: the terms are the same.
      const agrees = theirOffer !== undefined && agreesToOffer(decided, theirOffer);
      const d: TradeDecision = agrees ? { ...decided, action: "accept" } : decided;
      if (agrees) this.deps.log(`trade: my proposal to ${speaker} is the swap they offer (${theirOffer.id}): taken as an accept`);
      if (d.action === "accept" && !agrees && seen !== undefined && theirOffer?.id !== seen.seenOfferId) {
        return this.note(null, `trade: ${speaker}'s offer changed since I read it (${seen.seenOfferId ?? "none"} -> ${theirOffer?.id ?? "none"}); my accept is not applied`);
      }
      const offer = d.action === "accept" ? theirOffer : undefined;
      const terms = this.termsOf(d, offer);
      const first = giverFirst(terms.give, terms.get, terms.first);
      if (first !== terms.first && (d.action === "propose" || d.action === "accept")) this.deps.log(`trade: a gift has one giver: first set to ${first}`);
      const deal = { self: this.deps.self, partner: speaker, give: terms.give, get: terms.get, first, now };
      const repeated = d.action !== "decline" && d.action !== "cancel" && mine === undefined && theirOffer === undefined ? repeatOfDone(this.deps.book.trades(), speaker, terms, now, seen?.heardAt, this.isLateTalk(d, speaker)) : undefined;
      // A player's gift said again keeps the done trade's id: the line is that trade's, no order.
      if (repeated !== undefined) return this.note(isGiftToMe(d) && !local ? repeated.id : null, `trade: a ${d.action} of ${speaker} ignored, it repeats ${repeated.id}, done ${Math.round((now - (repeated.endedAt ?? now)) / 1000)} s ago`);
      if (d.action === "propose") {
        const id = await this.proposals.propose(deal, at, mine, theirOffer, seen, this.carriedNow(snapshot));
        return isAskedGift(deal, seen, local) ? this.proposals.agreeAsked(id, speaker, at, this.carriedNow(snapshot)) : id;
      }
      if (d.action === "accept" && local && offer === undefined) {
        if (mine !== undefined) return this.note(null, `trade: an accept of ${speaker} ignored, ${mine.id} is still open and they proposed nothing to me`);
        // They offered in words only (or the offer is gone): my terms stand as a counter-offer, and their accept closes it on both sides.
        this.deps.log(`trade: no proposal from ${speaker} on the board; my terms are posted as a counter-offer`);
        return this.proposals.proposeAndPost(deal, at, this.carriedNow(snapshot), seen?.say);
      }
      if (d.action === "accept") {
        if (offer !== undefined && !sameTerms(d, terms)) this.deps.log(`trade: terms taken from ${speaker}'s offer: I give ${sideText(terms.give)}, I get ${sideText(terms.get)} (my reply said ${sideText(d.give)} for ${sideText(d.get)})`);
        const agreed = offer === undefined ? agreeTrade(mine?.state === "proposed" ? mine : null, deal) : { ...agreeTrade(null, deal), id: offer.id };
        // A trade agreed, or an offer to a player posted, since the reply was checked may have taken the items.
        const taken = promisedElsewhere(this.holdings.input(speaker, snapshot.inventory, offer === undefined && mine?.state === "proposed" && sameDealTerms(mine, terms)), agreed);
        if (taken !== null) {
          if (offer !== undefined) this.deps.board?.decline(offer.id, this.deps.self, "declined");
          return this.note(null, `trade: my accept of ${speaker} is not applied: ${taken}`);
        }
        // Before the record: saving an agreed trade takes its id off the board.
        if (offer !== undefined) this.deps.board?.accept(offer.id, this.deps.self);
        await this.record(agreed, "agreed");
        this.gifts.agreed(agreed, snapshot.droppedItems);
        await startAgreed(this.host, agreed, speaker, at, this.carriedNow(snapshot));
        await this.gifts.cap(speaker, now);
        return agreed.id;
      }
      if (theirOffer !== undefined) this.deps.board?.decline(theirOffer.id, this.deps.self, d.action === "decline" ? "declined" : "cancelled");
      if (mine !== undefined) {
        await this.record(cancelTrade(mine, now, d.action === "decline" ? "I declined" : "I cancelled"), "cancelled");
        this.tellEnd(mine, d.action === "decline" ? "declined" : "cancelled");
      }
      return null;
    });
  }

  /** Logs why a decision is not applied, and answers `answer`: no trade id, or the open trade it stays with. */
  private note<T>(answer: T, line: string): T { this.deps.log(line); return answer; }

  /** A `give_item` the partner took, outside the trade's hand-off, counts toward my side of the oldest open trade with them whose side has the item (a proposed one too; capped at what is lacking); the side covered and agreed, the trade is given. */
  gaveOutside(partner: string, item: string, count: number, counted?: () => void): Promise<void> {
    return this.exclusive(() => gaveOutside(this.host, partner, item, count).finally(counted));
  }

  wantedByTrades(partner: string, item: string, count: number): number { return wantedByTrades(this.host, partner, item, count); }
  /** The oldest trade with `partner` whose side of mine has `item` still to give, a proposed one too unless `due` (`views.ts`). */
  outsideGiveTarget(partner: string, item: string, due: boolean): Trade | undefined { return outsideGiveTarget(this.deps.book.trades(), partner, item, due); }

  /** Whether a held trade with `partner` still awaits `item` from me or from them (`giveToHeldTrades` would count the give). */
  heldAwaits(partner: string, item: string): boolean { return heldAwaits(this.deps.book.trades(), partner, item, this.heldWindow()); }

  /** How much of `item` my side still owes `partner` for something back, a late side of an ended trade too (`views.ts`). */
  owedTo(partner: string, item: string): number { return owedTo(this.host, partner, item); }

  /** The id of the open gift (nothing back) to `partner` whose side has `item`, or null: the trade a stock gift of that item is charged to. */
  giftTradeFor(partner: string, item: string): string | null {
    return this.deps.book.trades().find((t) => same(t.partner, partner) && isOpen(t) && t.get.length === 0 && t.give.some((g) => g.item === item))?.id ?? null;
  }

  /** Whether the trade asks nothing back (its `get` is empty): a gift. False for a trade not found. */
  asksNothing(tradeId: string): boolean { return this.find(tradeId)?.get.length === 0; }

  /** Saves a trade that moved by one event, adding `done` when that move finished it; an empty note takes `note`. */
  private recordStep(trade: Trade, event: EventName, note?: string): Promise<void> {
    const t = trade.note === "" && note !== undefined ? { ...trade, note } : trade;
    return this.record(t, event, ...(t.state === "done" ? (["done"] as const) : []));
  }

  /**
   * The latest inventory a tick saw; the chat `snapshot` only when no tick has watched. A chat snapshot is read before the
   * model call, 7-20 s before a decision: a payment dropped meanwhile is in the earlier ledger and in the bag, not in it.
   * With no snapshot at hand (a board accept) and no tick watching there is nothing to claim against: `[]` (review 2026-10-29 S1).
   */
  private carriedNow(snapshot?: BotSnapshot): BotSnapshot["inventory"] {
    return this.previous?.inventory ?? snapshot?.inventory ?? [];
  }

  /** A hand-off's give was partly or fully taken: what the partner took counts toward my side, so a retake gives only what is left. */
  tookInHandoff(tradeId: string, taken: readonly ItemCount[]): Promise<void> {
    return this.exclusive(() => tookInHandoff(this.host, tradeId, taken));
  }

  /** The items of my side the partner's own record shows received that I have not credited; null when the partner is no character of this brain or holds no such trade. */
  unclaimedByPartner(tradeId: string): ItemCount[] | null { return this.shown.unclaimed(tradeId); }

  /** The agent starts (true) or ends (false) running my give for the trade. */
  giveRunning(tradeId: string, on: boolean): void { if (on) this.running_.add(tradeId); else this.running_.delete(tradeId); }

  /** The giver said it cannot reach me for this trade: true once, for the wait to walk to it. */
  askedToCome(tradeId: string): boolean { return this.cameDown.delete(tradeId); }

  /** What of my side is still to give for a trade: null when it is not open or my side was given (`views.ts`). */
  leftToGive(tradeId: string): ItemCount[] | null { return leftToGive(this.host, tradeId); }

  /** What of a trade's goods is still owed me to pick up now (`owedItems`): null when there is no such trade. */
  leftToCollect(tradeId: string): ItemCount[] | null { const trade = this.find(tradeId); return trade === undefined ? null : owedItems(trade); }

  /** My side not yet given of every agreed trade, a payment held for an ended trade too (`views.ts`). */
  owed(): OwedItem[] { return owedBy(this.host); }

  /** How long a payment held for an ended trade counts, as of now. */
  private heldWindow(): HeldWindow { return heldWindow(this.deps.wallNow(), this.deps.book.scoring); }

  /** Both clocks, read together. */
  private clocks(): Clocks { return { now: this.deps.now(), wallNow: this.deps.wallNow() }; }

  /** How long my give for the trade may still run before the pay-back clock ends the trade; 0 for a trade that is not open (`views.ts`). */
  payBackLeftMs(tradeId: string): number { return payBackLeftMs(this.host, tradeId); }

  /** How a trade closed before my side was given (its state, or "gone" when the book has no such trade); null while it is open, or once my side was given (done, or a give made outside the hand-off). */
  closedAs(tradeId: string): string | null { return closedBeforeGiven(this.find(tradeId)); }

  /** A hand-off found nothing left to give or to collect: the agent ended it, so it is no longer pending (no retake clock). */
  handoffSkipped(tradeId: string): void { this.queue.pending.delete(tradeId); }

  /** Whether their payment is still to come for a trade (the wait for their side ends otherwise; `views.ts`). */
  awaits(tradeId: string): boolean { return awaitsTheirSide(this.host, tradeId); }

  /** How a trade ended when the wait for their side is over: its state and note, "gone" when the book has no such trade; null while it is open or once it is done. */
  awaitOver(tradeId: string): string | null { return endedWhileWaiting(this.find(tradeId)); }

  /** A status read, a trade open or not: its dropped items are kept for a gift said before it. */
  saw(snapshot: BotSnapshot): void { this.ledgers.collects.ground.note(snapshot, this.deps.now()); }

  /** The agent starts (true) running a collect for the trade, so what reaches the bag may be their side, or it runs no more (false: ended or set aside). */
  receiving(tradeId: string, on: boolean): void { if (on) this.ledgers.collects.receiving(tradeId); else this.ledgers.collects.handoffOver(tradeId); }

  /** A wait for their side ended: dropped (a stop, a reflex) it is taken again after a while; any other end is final. */
  awaitEnded(tradeId: string, outcome: HandoffEnd["outcome"]): void {
    this.queue.awaitOver(tradeId);
    this.cameDown.delete(tradeId);
    if (outcome !== "dropped") {
      this.ledgers.collectEnded(tradeId); // a wait that ended reads the bag once, as a collect does: what reached it unseen is credited
      return;
    }
    this.queue.awaitDropped(tradeId);
  }

  /** My doorway was dug (`carried`: the bag before): what comes back is no payment, also for a trade agreed while it still lies. */
  dugBack(items: readonly ItemCount[], carried: BotSnapshot["inventory"]): void { this.ledgers.dugBack(items, carried, this.deps.now()); }

  /** An action of mine brings items (`carried`: the bag before): they are no payment. Told what is known to have come of it. */
  takingOut(...of: Parameters<TradeLedgers["takingOut"]>): ReturnType<TradeLedgers["takingOut"]> { return this.ledgers.takingOut(...of); }

  /** A partner's line (`at`: its wall time, as the agent heard it): after agreement it starts the short watch for their payment (the collect fallback). */
  heardLine(speaker: string, at: number, distance: number | null): void {
    this.ledgers.heard(this.deps.book.trades(), speaker, { now: this.deps.now(), wallNow: at }, distance, this.deps.persona.settings.conversation.openingDistance);
  }

  /** The agent's poll tick: credits gains, runs the deadlines, takes due hand-offs. Never waits on a model. */
  tick(snapshot: BotSnapshot, ownStepYields: ReadonlySet<string>, signal: AbortSignal, ownWork = false): Promise<void> {
    return this.exclusive(async () => {
      const at = this.clocks();
      const previous = this.previous;
      this.saw(snapshot);
      this.previous = seenIn(snapshot);
      this.partners = this.previous.partners;
      this.position = snapshot.position;
      this.ledgers.noteTick(snapshot, this.deps.settings.handoffDistance, at.now);
      this.ledgers.collects.look(snapshot);
      this.allowance.read(snapshot);
      await startDeferred(this.host, previous, snapshot, at);
      const receipts = this.receiptsSince();
      if (previous !== null) {
        await creditGains({ ...creditHostOf(this.host), allowance: this.allowance, ...(receipts !== undefined && { receipts }) }, snapshot, previous, ownStepYields, at, ownWork);
        this.ticksCounted += 1; // after the gains were counted: a tick that threw before counted none
      } else this.ledgers.rebase(this.deps.book.trades(), snapshot);
      await this.proposals.agreePaid(snapshot.inventory, at);
      await creditArrived({ ...creditHostOf(this.host), allowance: this.allowance }, snapshot.inventory, ownStepYields, at);
      await syncPauses(this.host, { busyWith: this.busyWhy, cannotTake: this.cannotTakeWhy, onOrder: this.onOrder }); // after the credits: a trade paid now pauses at once
      await settleOpenTrades(this.host, at.wallNow);
      await this.shown.claimAll();
      this.ledgers.startCollects(collectViewOf(this.host), at.now, this.deps.takeHandoff, { yields: ownStepYields, work: ownWork });
      // A give, a collect or a wait goes first (a giver walks to the spot my wait told): the items lie safe.
      if (this.queue.pending.size === 0 && this.queue.awaiting.size === 0) this.leftForMe.start();
      if (!this.busy()) this.previous = null;
    });
  }

  /** This tick's receipts for the posted needs: they take from the gains of the needs awaited since the last tick. */
  private receiptsSince(): CreditHost["receipts"] {
    const { needs } = this.deps;
    if (needs === undefined) return undefined;
    const watched = this.watched;
    const awaited = needs.watch();
    this.watched = awaited.ids;
    return { items: awaited.items, care: needs.care, receive: (gains, near) => needs.receive(gains, watched, near, (taker, item) => stillOwesMe(this.deps.book.trades(), taker, item)) };
  }

  /** Whether the agent should tick: a trade is open, one broken by them may still be paid late, a hand-off is waiting, a posted need or a member's care is still to come, a member's need is mine to fetch. */
  busy(withWindow = true): boolean {
    const wallNow = this.deps.wallNow();
    const waiting = this.deps.book.trades().some((t) => isOpen(t) || (t.state === "broken" && t.brokenBy === "them" && wallNow - (t.endedAt ?? wallNow) - this.pauses.pausedMs(t) < this.deps.settings.offersForgetMinutes * MINUTE_MS && owedItems(t).length > 0));
    return waiting || (withWindow && this.ledgers.watching(this.deps.now())) || this.queue.pending.size > 0 || this.leftForMe.size > 0 || this.running.size > 0 || (this.deps.needs?.watch().ids.size ?? 0) > 0 || this.deps.needs?.careComing() === true || this.deps.needs?.taking() === true;
  }

  /** Busy for a player's window alone (no trade or hand-off): the agent may poll slowly. */
  onlyWatching(): boolean { return this.busy() && !this.busy(false); }

  /** No baseline: the next tick counts no gain. The agent's look calls it whenever no tick started on the yields it dropped. */
  forgetSeen(): void { this.previous = null; }

  /** How many ticks ran with a baseline (counting gains); a tick after `forgetSeen` does not raise it. */
  countedTicks(): number { return this.ticksCounted; }

  /** A hand-off ended: a give is counted given, or failed (items gone at once; otherwise tried once more, a not-taken one after a wait), or waits on a busy recipient, an empty place or a partner in a situation (no failure counted). When it is tried again: `retakeReady`. */
  handoffEnded(tradeId: string, outcome: Exclude<HandoffEnd["outcome"], "dropped">, detail: string): Promise<void> {
    return this.exclusive(() => handoffEnded(this.host, tradeId, outcome, detail));
  }

  /** The agent says which hand-offs are on its stack: one asked for and gone from it (a stop cleared it) is dropped. */
  reconcileHandoffs(onStack: ReadonlySet<string>): void {
    for (const id of [...this.queue.pending.keys()]) if (!onStack.has(id)) this.handoffDropped(id);
    for (const id of [...this.queue.awaiting]) if (!onStack.has(awaitKey(id))) this.awaitEnded(id, "dropped");
    const fetching = this.leftForMe.running();
    if (fetching !== null && !onStack.has(fetching)) this.leftForMe.dropped();
  }

  /** The fetch of what a partner left in my chest ended; failed, it is taken again after a while, a few times; dropped, with no try counted. */
  fetchEnded(outcome: HandoffEnd["outcome"]): void {
    if (outcome === "dropped") this.leftForMe.dropped();
    else this.leftForMe.ended(outcome === "done");
  }

  /** A hand-off was dropped (a stop, a reflex): the trade stays due and the give is taken again after a while. */
  handoffDropped(tradeId: string): void {
    this.ledgers.collects.handoffOver(tradeId);
    this.queue.dropped(tradeId);
  }

  /**
   * A give the survival reflex or a restart under the body cut (`thrownEnd`): dropped, with no try counted. Its time is marked as a failed give's, so a partner the
   * give walks to is reached at the place it waits also after a busy end. A cut collect re-arms its watch instead.
   */
  handoffCut(tradeId: string, detail: string): void {
    const collect = this.queue.pending.get(tradeId) === "collect";
    this.handoffDropped(tradeId);
    if (collect) this.ledgers.collectCut(tradeId, this.deps.now());
    else this.queue.giveFailed(tradeId);
    this.deps.log(collect ? `trade: the collect for ${tradeId} was cut (${detail}); it is tried again` : `trade: the give for ${tradeId} was cut (${detail}); it is tried again, no try counted`);
  }

  /** The gist's nudge of the score of each other member (one write with what they said they have or need). */
  onConversationEnded(partners: readonly GistPartner[]): Promise<void> {
    return this.exclusive(() => writeGist(this.deps.book, partners, this.deps.wallNow(), this.deps.settings.offersForgetMinutes, this.deps.journal));
  }

  /** The relations block of a chat request (`block-lines.ts`). */
  block(partners: readonly string[], lacks: readonly string[], snapshot?: BotSnapshot): string {
    return relationsBlockOf({ ...this.host, giveProgress: (id) => this.giveProgress(id) }, partners, lacks, snapshot);
  }

  /** Resolves when the background steps started so far are over (the agent's shutdown, the tests). */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running]);
  }

  /** Controller steps run one after the other: a tick never reads a trade another step is changing. */
  private exclusive<T>(step: () => Promise<T>): Promise<T> {
    const run = this.chain.then(step);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** A controller step the board asked for: exclusive like the rest, and counted so `settled()` and `busy()` see it. */
  private tracked(step: () => Promise<void>): Promise<void> {
    const task = this.exclusive(step);
    this.running.add(task);
    void task.finally(() => this.running.delete(task)).catch(() => undefined);
    return task;
  }

  private find(tradeId: string): Trade | undefined { return this.deps.book.trades().find((t) => t.id === tradeId); }

  /** The trade of an ask to that partner made at `since`, of those proposed from then (`tradeOfAsk`); a read, nothing is written. */
  tradeOfAskWith(partner: string, since: number): Trade | null {
    return tradeOfAsk(this.deps.book.trades(), (t) => same(t.partner, partner) && t.createdAt >= since);
  }

  /** Whether an agreed trade with `partner`, the last to end, did so at or after `wallMs` with nothing left to hand over either way (`views.ts`). */
  endedSince(partner: string, wallMs: number): boolean { return endedSince(this.host, partner, wallMs); }

  /** My open trade with the partner that something of mine rides on, if any (a player's gift still to come is none). */
  openWith(partner: string): Trade | undefined { return this.gifts.openTradeWith(partner); }

  /** Saves the trade in its partner's record (counting an end into the facts) and journals the events (`trade-writes.ts`). */
  private async record(given: Trade, ...events: EventName[]): Promise<void> {
    // An end closes its pause, told to the partner when it was mine, and keeps the time on the trade.
    if (!isOpen(given) && this.pauses.holds(given.id, "me")) this.deps.board?.payBackPaused(given.id, this.deps.self, given.partner, null);
    await recordTrade(this.host, isOpen(given) ? given : this.pauses.close(given), ...events);
    if (!isOpen(given)) this.queue.tradeClosed(given.id);
  }

  /** My give to `partner` is a meeting by walk: a character of this brain that words carry to, where only the giver walks. */
  walksTo(partner: string): boolean { return this.deps.board?.isLocal(partner) === true && this.deps.anyDistance?.(partner) === true; }

  /**
   * A failed or busy give may be taken again where the partner is: near, or, for a give that walks to it, seen, or told
   * elsewhere since the give missed it, or (after a failed try) at the place it waits.
   */
  private partnerReachable(t: Trade, at: Position | null): boolean {
    if (this.partnerNear(t, at)) return true;
    if (!this.walksTo(t.partner)) return false;
    return partnerPosition(this.partners, t.partner) !== null || this.queue.toldElsewhere(t.id) || (this.queue.lastGiveFailed(t.id) && this.waitSpot(t.id) !== null);
  }

  /** Taken again now: at once with the partner near; else a failed walk waits the retake time first, or the next one would fail the same way at once. */
  private retakeReady(t: Trade, at: Position | null): boolean {
    return this.partnerNear(t, at) || (this.partnerReachable(t, at) && !this.queue.failedLately(t.id));
  }

  /** The partner stands within opening distance of `at`. */
  private partnerNear(t: Trade, at: Position | null): boolean {
    const there = partnerPosition(this.partners, t.partner);
    return at !== null && there !== null && manhattan(at, there) <= this.deps.persona.settings.conversation.openingDistance;
  }

  /** What of my side an open trade has given and why its give waits, for the line the model reads; undefined for a trade that is not open. */
  giveProgress(tradeId: string): GiveProgress | undefined {
    const trade = this.find(tradeId);
    if (trade === undefined || !isOpen(trade)) return undefined;
    const idle = !this.queue.givePending(tradeId); // a give that runs is handed over: nothing waits
    const nearWithin = this.walksTo(trade.partner) ? null : this.deps.persona.settings.conversation.openingDistance;
    const busy = idle && this.pauses.partnerHeld(trade) ? this.pauses.theirReason(tradeId) : null;
    return { ...this.gives.progress(tradeId, idle, !this.partnerReachable(trade, this.position), nearWithin), ...(busy !== null && { busy }) };
  }
}
