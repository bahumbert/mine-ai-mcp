// The chest board's asks as one bot handles them (spec 2026-12-23-collab-s2a-chests D3-D5, D7, D8): as owner, what its chat
// call is told, the answer its reply gives and the reports of its chests it writes; as asker, the grant, the revoke and
// the scores an answer and a take bring, and what a player it asked says in chat (D10).
import { withoutOrder } from "../answer-reply.ts";
import { hasRoom } from "../bot-data-sql.ts";
import { areasOnce, withoutWarehouseChests } from "../chest-facts.ts";
import type { HeldStock } from "../gathering/chest-stock.ts";
import type { ChatDecision, ChatInput } from "../mind.ts";
import type { ItemCount } from "./types.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import { bodyAway } from "../runtime-errors.ts";
import { AskEnds } from "./ask-ends.ts";
import { allowedOf, isPlayerOwner, leftToTake, lessThanAsked, opOf, saysNone, type ChestAnswer, type ChestAsk, type ChestBoard, type ChestLoan, type ChestOp, type ChestPlace, type LendNo } from "./chest-board.ts";
import { askableText, askNews, chestWorkLines, closedOffer, itemsText, neverRead, whyRefused, type AskNews, type ChestWorkLines } from "./chest-lines.ts";
import { ChestReports } from "./chest-reports.ts";
import { leftLine } from "./left-line.ts";
import { LoanGrants } from "./loan-grants.ts";
import type { LendShares } from "./lend-share.ts";
import { freeToLend, lendable, namableFor, outOnLoan, rowsOf, type Lendable, type LentItem } from "./lent-stock.ts";
import type { OwnedBox } from "#src/world/chest-owner.js";

const MINUTE_MS = 60_000;

/** The owners the line of whom can be asked names at most. */
const ASKABLE_SHOWN = 3;

/** A `knownContainers` reach that takes every chest known in a dimension (the world border is 30 000 000 blocks out). */
const EVERY_CHEST = 30_000_000;

/**
 * The chest offer a goal or work call is shown (spec D6): the owner of the nearest house that is not this bot's, what it lacks (item
 * names; the needs list has no counts) and how its last ask of that owner ended, when that was within the grant's minutes
 * (a stranger's no is kept longer: {@link ChestAsksDeps.strangerMinutes}).
 */
export interface ChestOffer {
  readonly owner: string;
  /** An offer of room after a store that found none; absent: of goods. */
  readonly op?: "put";
  /** Empty for an offer of room. */
  readonly lacked: readonly string[];
  /** `why`: the code's reason of the owner's no. */
  readonly ended?: { readonly minutesAgo: number; readonly state: "refused" | "no answer" | "unread"; readonly why?: LendNo };
}

/** The distance from `at` to the nearest point of `box`; 0 inside it. */
function boxDistance(box: OwnedBox, at: Position): number {
  const gap = (value: number, low: number, high: number) => Math.max(low - value, 0, value - high);
  return Math.hypot(gap(at.x, box.min.x, box.max.x), gap(at.y, box.min.y, box.max.y), gap(at.z, box.min.z, box.max.z));
}

export interface ChestAsksDeps {
  readonly self: string;
  readonly board: ChestBoard;
  readonly runtime: Pick<BotRuntime, "knownContainers" | "chestAccess" | "queryBotData" | "readProtectedRegions">;
  readonly grantMinutes: number;
  /** The monotonic clock the board's times run on. */
  readonly now: () => number;
  /** The wall clock a grant's end is written on; `Date.now` when absent. */
  readonly wallNow?: () => number;
  readonly isOnline: (name: string) => boolean;
  /** Whether the name is a bot the brain lists: a house of any other name is a player's, who may be asked too. Absent: only bots of the board. */
  readonly isAgent?: (name: string) => boolean;
  /** What no deal of mine keeps of each item, with `rows` of my chests counted, for a deal with `asker`: the trades' own count. Absent: there are no deals. */
  readonly freeOf?: (asker: string, snapshot: BotSnapshot, rows: readonly HeldStock[]) => (item: string) => { readonly free: number };
  /** How much an asker may borrow, and my loans in its orders' tally. Absent: a yes is not cut by a share. */
  readonly shares?: LendShares;
  /** For how long after a stranger's no that owner's offer names no ask. Absent: for the grant's minutes, as any no. */
  readonly strangerMinutes?: number;
  /** Scores one event on this bot's record of `partner`. */
  readonly score: (partner: string, kind: "request_helped" | "request_refused" | "request_ignored", why: string) => Promise<void>;
  /** As owner: charges what my loan's takes lent to its asker, as stock given (asking-cost.ts): share, the trade id, the ledger's words. */
  readonly stockGiven?: (partner: string, share: number, what: string, tradeId: string, ledger: string) => void;
  readonly log: (line: string) => void;
  /** The item names the running work lacks, which the work prompt's offer is made of; none when absent. */
  readonly lacks?: (inventory: BotSnapshot["inventory"]) => readonly string[];
}

/** What a chat call is told of the asks between this bot and its speaker, and the ask it showed: only that one may be answered. */
export interface ShownChest {
  readonly facts?: NonNullable<ChatInput["chest"]>;
  readonly ask?: ChestAsk;
}

/** What the chat call was last shown of an ask (counts, or that I may not lend for it), what my chests held and what a yes would lend. */
interface Offered extends Pick<Lendable, "lend"> {
  readonly facts: Pick<NonNullable<ChatInput["chest"]>, "asked" | "barred">;
  readonly stored: readonly ChestPlace[];
}

/**
 * Why a yes would lend an asker of `share` nothing of what was `counted` out of the chests `stored`: undefined when it lends
 * some, or the share is the whole (a member's or a trusted name's ask is the model's to answer).
 */
function lendBar(share: number, outsider: boolean, counted: Lendable, stored: readonly ChestPlace[]): LendNo | undefined {
  if (share >= 1) return undefined;
  if (stored.length === 0) return "none-known";
  if (outsider) return "stranger";
  if (counted.lend?.length !== 0) return undefined;
  return counted.kept === "all" ? "none-free" : "limit";
}

/** What of an asked item a yes counted with `lend` lends; no `lend`: all that was asked. */
const lentOf = (lend: Lendable["lend"], { item, count }: ItemCount): number => (lend === undefined ? count : lend.find((entry) => entry.item === item)?.count ?? 0);

/** What the log adds to an answer: why a no is one, or that a yes names no chest. */
function answerNote(answer: ChestAnswer, ask: ChestAsk): string {
  if (answer.lend === "no") return answer.why === undefined ? "" : ` (${answer.why})`;
  return answer.places.length === 0 ? ` (no chest of mine that I know ${opOf(ask) === "put" ? "has room" : `holds ${itemsText(ask.items)}`})` : "";
}

/**
 * A reply of a call that was told it may not lend for the speaker's chest ask (`barred`) takes on no order: an "act" or
 * "later", its request and its errand are dropped (logged). Its words and its trade stand.
 */
export function barredOnly(decision: ChatDecision, barred: boolean, speaker: string, log: (line: string) => void): ChatDecision {
  const order = decision.route === "act" || decision.route === "later";
  if (!barred || (!order && decision.request === "" && decision.errand === undefined)) return decision;
  log(`I may not lend for ${speaker}'s chest ask: my reply takes on no order (${JSON.stringify(decision.request)})`);
  const { errand: _errand, ...rest } = decision;
  return { ...rest, route: order ? "talk" : decision.route, request: "" };
}

/**
 * A reply with `lend` (my answer about my chests, spec D4) or `lent` (a player's words on my ask, D10) is an answer about
 * chests, not an order: its trade, the request it would take as an order and what it asks of others (`asksOf`) are dropped
 * (logged), so the asker is not served twice and a player's yes is rolled and charged as no order. Its words are sent as any line's.
 */
export function lendOnly(decision: ChatDecision, speaker: string, log: (line: string) => void): ChatDecision {
  const answer = decision.lend === undefined && decision.lent === undefined ? null : withoutOrder(decision);
  if (answer === null) return decision;
  const answered = decision.lend === undefined ? `my chest ask to ${speaker} (lent ${decision.lent})` : `${speaker}'s chest ask (lend ${decision.lend})`;
  log(`the line answers ${answered}: its request and trade are not taken${decision.request === "" ? "" : ` (${JSON.stringify(decision.request)})`}`);
  return answer;
}

/** What is left to take or to put on `loan`; nothing without one. */
const leftOn = (loan: ChestLoan | undefined): readonly ItemCount[] => (loan === undefined ? [] : leftToTake(loan));

/** What was already taken or put on `loan`, as the chat call is told of it; nothing when none was. */
const movedOn = (loan: ChestLoan | undefined): { readonly moved?: readonly ItemCount[] } =>
  loan === undefined || loan.taken.size === 0 ? {} : { moved: [...loan.taken].map(([item, count]) => ({ item, count })) };

/** Goods as the chat call is told of them: `back` when they are the asker's own, put there on a yes. */
const goods = (list: readonly ItemCount[], ask: ChestAsk | undefined) => ({ list, ...(ask?.back === true && { back: true as const }) });

/** One bot's side of the chest board, as owner and as asker. */
export class ChestAsks {
  private settling = false;
  /** As owner: the chests behind the counts the chat call was last shown for an ask. */
  private readonly offers = new WeakMap<ChestAsk, Offered>();
  /** As asker: the grants and revokes of the loans made to me. */
  private readonly grants: LoanGrants;
  /** As asker: how my asks end. */
  private readonly ends: AskEnds;
  /** As owner: the reports of my chests. */
  private readonly reports: ChestReports;
  /** As asker: the loans whose grant rows could not be read for their line, logged already. */
  private readonly unread = new WeakSet<ChestLoan>();

  constructor(private readonly deps: ChestAsksDeps) {
    this.grants = new LoanGrants(deps);
    this.ends = new AskEnds(deps);
    this.reports = new ChestReports(deps);
  }

  /** As asker: what the running work lacks, by item name. */
  lacked(inventory: BotSnapshot["inventory"]): readonly string[] {
    return this.deps.lacks?.(inventory) ?? [];
  }

  /** As asker: the work prompt's chest lines, what this board's `offer` found among them (of goods, and of room). */
  lines(offer: ChestOffer | undefined, putOffer?: ChestOffer): Promise<ChestWorkLines> {
    return chestWorkLines(this.deps, offer, this.unread, putOffer);
  }

  /** As asker: whether I have goods left in anyone's chest of `dimension`, so the line of them is worth a read. */
  leftAny(dimension: string): boolean {
    return this.deps.board.left.by(this.deps.self, dimension).length > 0;
  }

  /** As asker: the work prompt's line of what I can ask back ({@link leftLine}). */
  leftLine(claims: readonly OwnedBox[], dimension: string): Promise<string | undefined> {
    return leftLine(this.deps, claims, dimension);
  }

  /** As asker: the reader of my ask to `owner` that waits now ({@link askNews}), for a wait for them; none with no ask waiting. */
  awaited(owner: string): (() => Promise<AskNews>) | undefined {
    const { board, self, now } = this.deps;
    const ask = board.pending(owner, self, now());
    return ask === undefined ? undefined : () => askNews(this.deps, ask, this.unread);
  }

  /** Whether `speaker` has an ask this bot can still answer. */
  awaits(speaker: string): boolean {
    return this.deps.board.pending(this.deps.self, speaker, this.deps.now()) !== undefined;
  }

  /** As asker: whether my ask to the player `speaker` still waits, so their line is read whoever else talks (spec D10). */
  awaitsPlayer(speaker: string): boolean {
    return this.deps.board.pending(speaker, this.deps.self, this.deps.now())?.player === true;
  }

  /** As owner: the pending ask of `speaker` with what my chests hold of it (or their room), and what is left of the grants of mine open for them. */
  async shown(speaker: string, snapshot: BotSnapshot): Promise<ShownChest> {
    const { board, self, now, grantMinutes } = this.deps;
    const ask = board.pending(self, speaker, now());
    const loanOf = (op: ChestOp) => board.loan(self, speaker, now(), grantMinutes * MINUTE_MS, op);
    const taking = loanOf("take");
    const [lent, room] = [leftOn(taking), leftOn(loanOf("put"))];
    const read = ask === undefined ? undefined : await this.asked(ask, snapshot);
    if (ask !== undefined && read !== undefined) this.offers.set(ask, read);
    if (read === undefined && lent.length === 0 && room.length === 0) return this.playerShown(speaker);
    return {
      facts: { ...read?.facts, ...(lent.length > 0 && { lentOpen: goods(lent, taking?.ask) }), ...(room.length > 0 && { putOpen: { list: room } }) },
      ...(read !== undefined && { ask }),
    };
  }

  /** As asker: what I asked the player `speaker` and what they lend me, which their line answers (D10); nothing for a bot of the board. */
  private playerShown(speaker: string): ShownChest {
    const { board, self, now, grantMinutes } = this.deps;
    const pending = board.pending(speaker, self, now());
    const ask = pending?.player === true ? pending : undefined;
    const loanOf = (op: ChestOp) => {
      const loan = board.loan(speaker, self, now(), grantMinutes * MINUTE_MS, op);
      return loan?.ask.player === true ? loan : undefined;
    };
    const taking = loanOf("take");
    const [lent, room] = [leftOn(taking), leftOn(loanOf("put"))];
    if (ask === undefined && lent.length === 0 && room.length === 0) return {};
    return {
      facts: { ...(ask !== undefined && { iAsked: { ...goods(ask.items, ask), ...(ask.op === "put" && { put: true as const }) } }), ...(lent.length > 0 && { lentToMe: { ...goods(lent, taking?.ask), ...movedOn(taking) } }), ...(room.length > 0 && { putToMe: { list: room, ...movedOn(loanOf("put")) } }) },
      ...(ask !== undefined && { ask }),
    };
  }

  /**
   * As asker: a player's words on my ask or on what they lent me, as the reply read them (`lent`, D10): a yes lends the
   * asked counts, or those `counts` allow of them, with no chest named; a no refuses; a stop takes back the open grant.
   * Counts of no kind of the ask shown are their last word on a leave already open ({@link ChestBoard.allow}).
   */
  playerAnswered(speaker: string, lent: NonNullable<ChatDecision["lent"]>, shown: ChestAsk | undefined, counts?: readonly ItemCount[]): void {
    const { board, self, now, log } = this.deps;
    if (lent === "stop") {
      if (board.stop(speaker, self)) log(`${speaker} took back what they lent me from their chests, and any leave to put items in them`);
      return;
    }
    if (counts !== undefined && !counts.some(({ item }) => shown?.items.some((asked) => asked.item === item) === true)) {
      if (board.allow(speaker, self, counts)) log(`${speaker} now allows ${itemsText(counts)} in all`);
      return;
    }
    if (shown === undefined || board.ask(speaker, self) !== shown) return log(`my chest ask to ${speaker} is gone: their ${lent} is not taken`);
    const items = counts === undefined ? shown.items : allowedOf(shown.items, counts);
    if (!board.answer(speaker, self, lent === "yes" ? { lend: "yes", places: [], ...lessThanAsked(shown.items, items) } : { lend: "no" }, now())) return log(`my chest ask to ${speaker} had ended: their ${lent} is not taken`);
    log(`${speaker} answered my chest ask: ${lent}${counts === undefined || lent !== "yes" ? "" : ` (${itemsText(items)})`}`);
  }

  /**
   * The chest offer of a goal or work call that lacks `lacked` (spec D6), or, with `op` "put", of a work call after a store
   * that found no room (D11): none while an ask of mine waits or a loan or put leave to me is open, none when no house of an
   * online bot of the board or player (D10) is claimed (`claims` is read by the caller, a box of mine left out).
   */
  offer(claims: readonly OwnedBox[], snapshot: BotSnapshot, lacked: readonly string[], op: ChestOp = "take"): ChestOffer | undefined {
    if (op === "take" && lacked.length === 0) return undefined;
    const { board, self, grantMinutes } = this.deps;
    const now = this.deps.now();
    const grantMs = grantMinutes * MINUTE_MS;
    if (board.asksBy(self).some((ask) => board.pending(ask.owner, self, now) !== undefined)) return undefined;
    if (board.loansTo(self).some((loan) => board.loan(loan.ask.owner, self, now, grantMs, opOf(loan.ask)) !== undefined)) return undefined;
    const [owner] = this.ownersNear(claims, snapshot.position);
    if (owner === undefined) return undefined;
    const ended = this.endedAsk(owner, now, grantMs, op);
    return { owner, ...(op === "put" && { op }), lacked: [...lacked], ...(ended === undefined ? {} : { ended }) };
  }

  /**
   * As asker: the work line of whom I can ask for goods now ({@link askableText}), the nearest first: no owner with an ask of
   * mine still waiting, nor one that lends me nothing ({@link closedOffer}); none with nobody left.
   */
  askableLine(claims: readonly OwnedBox[], snapshot: BotSnapshot): string | undefined {
    const { board, self, grantMinutes } = this.deps;
    const now = this.deps.now();
    const owners = this.ownersNear(claims, snapshot.position).filter((owner) => board.pending(owner, self, now) === undefined
      && closedOffer({ owner, lacked: [], ended: this.endedAsk(owner, now, grantMinutes * MINUTE_MS, "take") }) === undefined);
    return owners.length === 0 ? undefined : askableText(owners.slice(0, ASKABLE_SHOWN));
  }

  /** The owners of `claims` that `ask_chest` takes: not this bot, in the game, a bot of the board or a player. Each once, the nearest claim first. */
  private ownersNear(claims: readonly OwnedBox[], at: Position): readonly string[] {
    const { board, isOnline, isAgent } = this.deps;
    const askable = claims.filter((box) => !box.own && isOnline(box.owner) && (board.isLocal(box.owner) || isPlayerOwner(board, isAgent, box.owner)));
    return [...new Set(askable.toSorted((a, b) => boxDistance(a, at) - boxDistance(b, at)).map((box) => box.owner))];
  }

  /** My last ask of `owner` for `op`, when it was refused or went unanswered within the grant's minutes: its state and its age in minutes. */
  private endedAsk(owner: string, now: number, grantMs: number, op: ChestOp): ChestOffer["ended"] {
    const { board, self } = this.deps;
    const ask = board.ask(owner, self);
    const state = board.state(owner, self, now);
    if (ask === undefined || opOf(ask) !== op || (state !== "refused" && state !== "no answer")) return undefined;
    const why = whyRefused(ask);
    const { strangerMinutes } = this.deps;
    const saidFor = why === "stranger" && strangerMinutes !== undefined ? strangerMinutes * MINUTE_MS : grantMs;
    if (now - ask.postedAt >= saidFor) return undefined;
    return { minutesAgo: Math.floor((now - ask.postedAt) / MINUTE_MS), state: state === "no answer" && neverRead(ask) ? "unread" : state, ...(why !== undefined && { why }) };
  }

  /**
   * As owner: the chat call that was shown `ask` was made, so my silence on it counts, unless it was told I have none to
   * lend: a no for want of goods costs the asker nothing against me, so my silence costs none either (the code's no is
   * fixed by now, though it lands only once the reply is checked; with all of it owed or lent no yes was offered).
   */
  heard(ask: ChestAsk | undefined): void {
    // My own ask to a player, shown to my call, is not the player reading it.
    if (ask === undefined || ask.player === true) return;
    ask.heard = true;
    ask.noneToLend = saysNone(this.offers.get(ask)?.facts.barred?.why) || this.allKept(ask);
  }

  /** Whether the call that was shown `ask` was told all of it is owed or lent: it was offered no yes. */
  private allKept(ask: ChestAsk): boolean {
    return this.offers.get(ask)?.facts.asked?.kept === "all";
  }

  /** As owner: the reply's `lend`. A yes (of `counts`, where it gave some) or a no answers the ask shown; a stop takes back the open grant. */
  answer(speaker: string, lend: NonNullable<ChatDecision["lend"]>, shown: ChestAsk | undefined, snapshot: BotSnapshot, counts?: readonly ItemCount[]): ChestAnswer | undefined {
    const { board, self, log } = this.deps;
    if (lend === "stop") {
      if (board.stop(self, speaker)) log(`took back what I lent ${speaker} from my chests, and any leave to put items in them`);
      this.deps.shares?.syncTally();
      return undefined;
    }
    if (shown === undefined || board.ask(self, speaker) !== shown) {
      log(`${speaker}'s chest ask is gone: my ${lend} is not taken`);
      return undefined;
    }
    // With all of it owed or lent the call was offered no yes: its no is for want of goods, not the owner's choice.
    return this.give(speaker, shown, lend === "yes" ? this.yesTo(shown, snapshot, counts) : { lend, ...(this.allKept(shown) && { why: "none-free" as const }) });
  }

  /**
   * As owner: the code's no to an ask the chat call was told it may not lend for, whose reply has no "lend" field. Only once
   * that call was made; nothing for any other ask.
   */
  answerBarred(speaker: string, shown: ChestAsk | undefined): ChestAnswer | undefined {
    if (shown?.heard !== true) return undefined;
    const why = this.offers.get(shown)?.facts.barred?.why;
    if (why === undefined) return undefined;
    if (this.deps.board.ask(this.deps.self, speaker) !== shown) {
      this.deps.log(`${speaker}'s chest ask is gone: my no is not taken`);
      return undefined;
    }
    return this.give(speaker, shown, { lend: "no", why });
  }

  /** Puts `answer` on the board and in the tally, unless the ask's time is up. Returns the answer taken, else undefined. */
  private give(speaker: string, ask: ChestAsk, answer: ChestAnswer): ChestAnswer | undefined {
    const { board, self, now, log } = this.deps;
    if (!board.answer(self, speaker, answer, now())) {
      log(`${speaker}'s chest ask had ended: my ${answer.lend} is not taken`);
      return undefined;
    }
    this.deps.shares?.syncTally();
    log(`answered ${speaker}'s chest ask: ${answer.lend}${answerNote(answer, ask)}`);
    return answer;
  }

  /**
   * The yes as things stand now: the asked counts or those the reply's `counts` allow of them, counted again, never more
   * than the owner was shown. With nothing left, a no that says why.
   */
  private yesTo(ask: ChestAsk, snapshot: BotSnapshot, counts: readonly ItemCount[] | undefined): ChestAnswer {
    const offer = this.offers.get(ask);
    const named = counts === undefined ? ask.items : allowedOf(ask.items, counts);
    if (offer === undefined) return { lend: "yes", places: [], ...lessThanAsked(ask.items, named) };
    // Room is not counted against deals or a share: the chests with room are the ones shown.
    // Their own goods back are counted against neither: a yes names where they were put.
    if (opOf(ask) === "put" || ask.back === true) return { lend: "yes", places: offer.stored, ...lessThanAsked(ask.items, named) };
    const still = this.lendableNow(ask, offer.stored, snapshot);
    const items = named.map((wanted) => ({ item: wanted.item, count: Math.min(wanted.count, lentOf(offer.lend, wanted), lentOf(still.lend, wanted)) })).filter(({ count }) => count > 0);
    // Kept "all" as when shown: no yes is left, though a kind that lies in no chest is still counted as asked.
    // Where no bar says why, a share below the whole has some kind free, only not one the owner was shown: the share is why.
    if (still.kept === "all" || items.length === 0) return { lend: "no", why: this.barOf(ask.asker, still, offer.stored) ?? ((this.deps.shares?.shareOf(ask.asker) ?? 1) < 1 ? "limit" : "none-free") };
    return { lend: "yes", places: still.places, held: still.held, ...lessThanAsked(ask.items, items) };
  }

  /** What of `ask` can be lent out of the chests `stored` now: what no deal keeps and no other's loan holds. */
  private lendableNow(ask: ChestAsk, stored: readonly ChestPlace[], snapshot: BotSnapshot): Lendable {
    const rows = rowsOf(stored, snapshot.position);
    const free = this.deps.freeOf?.(ask.asker, snapshot, rows) ?? (() => ({ free: Infinity }));
    const loans = this.outOnLoan(rows, ask.asker);
    const namable = namableFor(ask.asker, stored, rows, this.openLoans(), this.deps.board.takenFrom(this.deps.self));
    return lendable(ask.items, stored, (item) => freeToLend(item, ask.asker, rows, loans, free(item).free), namable, this.deps.shares?.syncedLimit(ask.asker));
  }

  /** {@link lendBar} for `asker`; none without shares. */
  private barOf(asker: string, counted: Lendable, stored: readonly ChestPlace[]): LendNo | undefined {
    const { shares } = this.deps;
    return shares === undefined ? undefined : lendBar(shares.shareOf(asker), shares.outsider(asker), counted, stored);
  }

  private openLoans(): readonly ChestLoan[] {
    const { board, self, now, grantMinutes } = this.deps;
    return board.loansBy(self, now(), grantMinutes * MINUTE_MS);
  }

  /** What of `rows` is out on my loans ({@link outOnLoan}): no deal counts it, nor another loan. */
  outOnLoan(rows: readonly HeldStock[], replaced?: string): readonly LentItem[] {
    return outOnLoan(this.openLoans(), rows, this.deps.board.takenFrom(this.deps.self), replaced);
  }

  /**
   * As asker: scores a first take, a no or a silence once, and writes or revokes the grants of the owners' answers. As
   * owner: writes the reports of its chests. One run at a time.
   */
  async settle(): Promise<void> {
    this.deps.shares?.syncTally();
    if (this.settling) return;
    this.settling = true;
    try {
      // Before any end check: a loan taken from and then over is still a help.
      for (const ask of this.deps.board.takeHelped(this.deps.self)) {
        const why = opOf(ask) === "put" ? `let you put ${itemsText(ask.items)} in their chest when you asked` : `lent you from their chest when you asked for ${itemsText(ask.items)}`;
        await this.deps.score(ask.owner, "request_helped", why);
      }
      for (const ask of this.deps.board.asksBy(this.deps.self)) await this.ends.settle(ask);
      for (const loan of this.deps.board.loansTo(this.deps.self)) await this.grants.settle(loan);
      for (const loan of this.deps.board.takeLent(this.deps.self, this.deps.now(), this.deps.grantMinutes * MINUTE_MS)) this.chargeLent(loan);
      await this.reports.send();
    } finally {
      this.settling = false;
    }
  }

  /**
   * As owner: a loan that is over charges its asker as stock given, by the largest share of the held stock its takes gave
   * (a kind with none held counts as all of it; the score caps it at 1). Nothing taken, nothing charged.
   */
  private chargeLent(loan: ChestLoan): void {
    const taken = [...loan.taken].filter(([, count]) => count > 0).map(([item, count]) => ({ item, count }));
    if (taken.length === 0) return;
    const { answer } = loan.ask;
    const held = answer?.lend === "yes" ? answer.held ?? [] : [];
    const share = Math.max(...taken.map(({ item, count }) => {
      const of = held.find((stock) => stock.item === item)?.count ?? 0;
      return of > 0 ? count / of : 1;
    }));
    const what = itemsText(taken);
    this.deps.stockGiven?.(loan.ask.asker, share, what, `chest-loan:${loan.id}`, `you lent ${what}`);
  }

  /**
   * My chests of the asker's dimension that an ask is about, as a yes would name them: those holding an item it asks (with
   * those counts), or, for a put, those with room. Never a warehouse's, which is not mine to lend.
   */
  private async chestsFor(ask: ChestAsk, near: Position): Promise<readonly ChestPlace[]> {
    const areas = areasOnce(this.deps.runtime);
    const known = await this.deps.runtime.knownContainers(this.deps.self, near, EVERY_CHEST, ask.dimension, areas.readProtectedRegions);
    this.deps.board.left.seen(ask, known);
    const put = opOf(ask) === "put";
    const wanted = (item: string): boolean => !put && ask.items.some((entry) => entry.item === item);
    return (await withoutWarehouseChests(areas, known, ask.dimension))
      .filter((chest) => (put ? hasRoom(chest) : chest.items?.some(({ item }) => wanted(item)) === true))
      .map(({ x, y, z, blockName, items = [], observedAt }) => ({ x, y, z, blockName, items: items.filter(({ item }) => wanted(item)), ...(observedAt !== undefined && { observedAt }) }));
  }

  /**
   * The ask as the chat call shows it, with what my chests hold of each item (or that I may not lend for it, {@link lendBar}),
   * and the chests those counts come from (a yes names them); undefined when they cannot be read. A body that is away is
   * thrown, so the line waits for it.
   */
  private async asked(ask: ChestAsk, snapshot: BotSnapshot): Promise<Offered | undefined> {
    try {
      const stored = await this.chestsFor(ask, snapshot.position);
      // Room is not goods: no share and no deal bounds it, so a put is never barred.
      if (opOf(ask) === "put") return { facts: { asked: { list: ask.items, held: [], rooms: stored.length } }, stored };
      // What was left there may be less than when the ask was posted: my chests were just read. Their own goods pass no share, deal or bar.
      ask.back = this.deps.board.left.covers(ask, ask.items);
      if (ask.back) return { facts: { asked: { list: ask.items, held: [], back: true } }, stored: this.deps.board.left.places(ask, ask.items) };
      const counted = this.lendableNow(ask, stored, snapshot);
      const barred = this.barOf(ask.asker, counted, stored);
      const most = counted.limited === true && counted.kept !== "all" ? counted.lend : undefined;
      const facts: Offered["facts"] = barred !== undefined
        ? { barred: { list: ask.items, why: barred } }
        : { asked: { list: ask.items, held: counted.held, ...(counted.kept !== undefined && { kept: counted.kept }), ...(most !== undefined && { most }) } };
      return { facts, stored, lend: counted.lend };
    } catch (error) {
      if (bodyAway(error)) throw error;
      this.deps.log(`could not read my chests for ${ask.asker}'s ask, so it is not shown: ${String(error)}`);
      return undefined;
    }
  }
}
