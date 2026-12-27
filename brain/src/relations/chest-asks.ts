// The chest board's asks as one bot handles them (spec 2026-12-23-collab-s2a-chests D3-D5, D7, D8): as owner, what its chat
// call is told, the answer its reply gives and the reports of its chests it writes; as asker, the grant, the revoke and
// the scores an answer and a take bring, and what a player it asked says in chat (D10).
import { quotedName } from "#src/actions/chest-access/contract.ts";
import { withoutOrder } from "../answer-reply.ts";
import { hasRoom } from "../bot-data-sql.ts";
import { areasOnce, withoutWarehouseChests } from "../chest-facts.ts";
import type { HeldStock } from "../gathering/chest-stock.ts";
import type { ChatDecision, ChatInput } from "../mind.ts";
import type { ChestAccess } from "../runtime-side-calls.ts";
import type { ItemCount } from "./types.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import { bodyAway } from "../runtime-errors.ts";
import { isPlayerOwner, leftToTake, opOf, saysNone, type ChestAnswer, type ChestAsk, type ChestBoard, type ChestLoan, type ChestOp, type ChestPlace, type ChestReport, type LendNo } from "./chest-board.ts";
import { askedFor, chestWorkLines, itemsText, loanRows, neverRead, refusalBecause, whyRefused, type ChestWorkLines } from "./chest-lines.ts";
import type { LendShares } from "./lend-share.ts";
import { freeToLend, lendable, namableFor, outOnLoan, rowsOf, type Lendable, type LentItem } from "./lent-stock.ts";
import type { OwnedBox } from "#src/world/chest-owner.js";

const MINUTE_MS = 60_000;

/** A grant, a revoke or a report the body cannot take is tried again this long after. */
const RETRY_MS = 5_000;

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

/** What a loan writes: its grant or its revoke. */
type LoanAccess = Exclude<ChestAccess, { readonly operation: "report" }>;

/** A report not yet taken by the runtime, and when to try it again (0: not tried). */
interface UnsentReport {
  readonly report: ChestReport;
  readonly retryAt: number;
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

/** One chest's key: a report of it seen later replaces an unsent one. */
const reportKey = ({ dimension, position }: ChestReport): string => `${dimension} ${position.x} ${position.y} ${position.z}`;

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

/** One bot's side of the chest board, as owner and as asker. */
export class ChestAsks {
  private settling = false;
  /** The asks whose end (refused, no answer, owner left) this bot has acted on. */
  private readonly ended = new WeakSet<ChestAsk>();
  private readonly lateLogged = new WeakSet<ChestAsk>();
  /** As owner: the chests behind the counts the chat call was last shown for an ask. */
  private readonly offers = new WeakMap<ChestAsk, Offered>();
  /** The loans whose grant is written, with their {@link ChestLoan.putEnds} as read before the send. */
  private readonly written = new WeakMap<ChestLoan, number>();
  /** The loans whose grant or revoke threw: when to try again, and their {@link ChestLoan.putEnds} then. */
  private readonly retryAt = new WeakMap<ChestLoan, { readonly at: number; readonly putEnds: number }>();
  /** As owner: the reports of my chests the runtime has neither taken nor refused, by chest. */
  private readonly unsent = new Map<string, UnsentReport>();
  /** As asker: the loans whose grant rows could not be read for their line, logged already. */
  private readonly unread = new WeakSet<ChestLoan>();

  constructor(private readonly deps: ChestAsksDeps) {}

  /** As asker: what the running work lacks, by item name. */
  lacked(inventory: BotSnapshot["inventory"]): readonly string[] {
    return this.deps.lacks?.(inventory) ?? [];
  }

  /** As asker: the work prompt's chest lines, what this board's `offer` found among them (of goods, and of room). */
  lines(offer: ChestOffer | undefined, putOffer?: ChestOffer): Promise<ChestWorkLines> {
    return chestWorkLines(this.deps, offer, this.unread, putOffer);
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
    const left = (op: ChestOp): readonly ItemCount[] => {
      const loan = board.loan(self, speaker, now(), grantMinutes * MINUTE_MS, op);
      return loan === undefined ? [] : leftToTake(loan);
    };
    const [lent, room] = [left("take"), left("put")];
    const read = ask === undefined ? undefined : await this.asked(ask, snapshot);
    if (ask !== undefined && read !== undefined) this.offers.set(ask, read);
    if (read === undefined && lent.length === 0 && room.length === 0) return this.playerShown(speaker);
    return {
      facts: { ...read?.facts, ...(lent.length > 0 && { lentOpen: { list: lent } }), ...(room.length > 0 && { putOpen: { list: room } }) },
      ...(read !== undefined && { ask }),
    };
  }

  /** As asker: what I asked the player `speaker` and what they lend me, which their line answers (D10); nothing for a bot of the board. */
  private playerShown(speaker: string): ShownChest {
    const { board, self, now, grantMinutes } = this.deps;
    const pending = board.pending(speaker, self, now());
    const ask = pending?.player === true ? pending : undefined;
    const left = (op: ChestOp): readonly ItemCount[] => {
      const loan = board.loan(speaker, self, now(), grantMinutes * MINUTE_MS, op);
      return loan?.ask.player === true ? leftToTake(loan) : [];
    };
    const [lent, room] = [left("take"), left("put")];
    if (ask === undefined && lent.length === 0 && room.length === 0) return {};
    return {
      facts: { ...(ask !== undefined && { iAsked: { list: ask.items, ...(ask.op === "put" && { put: true as const }) } }), ...(lent.length > 0 && { lentToMe: { list: lent } }), ...(room.length > 0 && { putToMe: { list: room } }) },
      ...(ask !== undefined && { ask }),
    };
  }

  /**
   * As asker: a player's words on my ask or on what they lent me, as the reply read them (`lent`, D10): a yes lends the
   * asked counts with no chest named, a no refuses, and a stop takes back the open grant.
   */
  playerAnswered(speaker: string, lent: NonNullable<ChatDecision["lent"]>, shown: ChestAsk | undefined): void {
    const { board, self, now, log } = this.deps;
    if (lent === "stop") {
      if (board.stop(speaker, self)) log(`${speaker} took back what they lent me from their chests, and any leave to put items in them`);
      return;
    }
    if (shown === undefined || board.ask(speaker, self) !== shown) return log(`my chest ask to ${speaker} is gone: their ${lent} is not taken`);
    if (!board.answer(speaker, self, lent === "yes" ? { lend: "yes", places: [] } : { lend: "no" }, now())) return log(`my chest ask to ${speaker} had ended: their ${lent} is not taken`);
    log(`${speaker} answered my chest ask: ${lent}`);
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
    let nearest: { readonly owner: string; readonly distance: number } | undefined;
    for (const box of claims) {
      if (box.own || !this.deps.isOnline(box.owner) || !(board.isLocal(box.owner) || isPlayerOwner(board, this.deps.isAgent, box.owner))) continue;
      const distance = boxDistance(box, snapshot.position);
      if (nearest === undefined || distance < nearest.distance) nearest = { owner: box.owner, distance };
    }
    if (nearest === undefined) return undefined;
    const ended = this.endedAsk(nearest.owner, now, grantMs, op);
    return { owner: nearest.owner, ...(op === "put" && { op }), lacked: [...lacked], ...(ended === undefined ? {} : { ended }) };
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
   * lend: that no is the code's and is fixed by now, though it lands only once the reply is checked.
   */
  heard(ask: ChestAsk | undefined): void {
    // My own ask to a player, shown to my call, is not the player reading it.
    if (ask === undefined || ask.player === true) return;
    ask.heard = true;
    ask.noneToLend = saysNone(this.offers.get(ask)?.facts.barred?.why);
  }

  /** As owner: the reply's `lend`. A yes or a no answers the ask that was shown; a stop takes back the open grant. */
  answer(speaker: string, lend: NonNullable<ChatDecision["lend"]>, shown: ChestAsk | undefined, snapshot: BotSnapshot): ChestAnswer | undefined {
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
    const noneFree = this.offers.get(shown)?.facts.asked?.kept === "all";
    return this.give(speaker, shown, lend === "yes" ? this.yesTo(shown, snapshot) : { lend, ...(noneFree && { why: "none-free" as const }) });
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

  /** The yes as things stand now: counted again, never more than the owner was shown. With nothing left, a no that says why. */
  private yesTo(ask: ChestAsk, snapshot: BotSnapshot): ChestAnswer {
    const offer = this.offers.get(ask);
    if (offer === undefined) return { lend: "yes", places: [] };
    // Room is not counted against deals or a share: the chests with room are the ones shown.
    if (opOf(ask) === "put") return { lend: "yes", places: offer.stored };
    const still = this.lendableNow(ask, offer.stored, snapshot);
    const items = ask.items.map((wanted) => ({ item: wanted.item, count: Math.min(lentOf(offer.lend, wanted), lentOf(still.lend, wanted)) })).filter(({ count }) => count > 0);
    // Kept "all" as when shown: no yes is left, though a kind that lies in no chest is still counted as asked.
    // Where no bar says why, a share below the whole has some kind free, only not one the owner was shown: the share is why.
    if (still.kept === "all" || items.length === 0) return { lend: "no", why: this.barOf(ask.asker, still, offer.stored) ?? ((this.deps.shares?.shareOf(ask.asker) ?? 1) < 1 ? "limit" : "none-free") };
    const whole = ask.items.every((wanted) => items.some(({ item, count }) => item === wanted.item && count === wanted.count));
    return { lend: "yes", places: still.places, held: still.held, ...(!whole && { items }) };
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
      for (const ask of this.deps.board.asksBy(this.deps.self)) await this.settleAsk(ask);
      for (const loan of this.deps.board.loansTo(this.deps.self)) await this.settleLoan(loan);
      for (const loan of this.deps.board.takeLent(this.deps.self, this.deps.now(), this.deps.grantMinutes * MINUTE_MS)) this.chargeLent(loan);
      await this.sendReports();
    } finally {
      this.settling = false;
    }
  }

  /** As owner: the reports of my chests, each kept until the runtime has taken it or refused it (logged once, then dropped). */
  private async sendReports(): Promise<void> {
    const { board, self, now, runtime, log } = this.deps;
    for (const report of board.takeReports(self)) this.keep(report);
    for (const [chest, { report, retryAt }] of this.unsent) {
      const at = now();
      if (at < retryAt) continue;
      const what = `${report.by}'s report of my chest at ${chest}`;
      try {
        const { status, error } = await runtime.chestAccess({ operation: "report", ...report });
        if (status !== "succeeded") log(`${what} ${status}: ${error ?? "no reason given"}`);
        this.unsent.delete(chest);
      } catch (error) {
        if (retryAt === 0) log(`could not note ${what}, will try again: ${String(error)}`);
        this.unsent.set(chest, { report, retryAt: at + RETRY_MS });
      }
    }
  }

  /** Holds `report` until it is sent, unless one of its chest seen later is held: askers hand theirs over after their walk. */
  private keep(report: ChestReport): void {
    const chest = reportKey(report);
    const held = this.unsent.get(chest);
    if (held !== undefined && held.report.observedAt > report.observedAt) return;
    this.unsent.set(chest, { report, retryAt: held?.retryAt ?? 0 });
  }

  /**
   * The asker's side of one ask: a late answer is logged; a refusal, no answer in time or an owner that left is acted on
   * once, and only an owner that had read the ask is scored for its silence. The ask stays for a newer one to replace.
   */
  private async settleAsk(ask: ChestAsk): Promise<void> {
    const { board, self, now, log } = this.deps;
    const what = itemsText(ask.items);
    const asked = askedFor(ask);
    const put = opOf(ask) === "put";
    // Before the return on an ended ask: the look at the deadline runs before a late reply lands.
    if (ask.late !== undefined && !this.lateLogged.has(ask)) {
      this.lateLogged.add(ask);
      log(`${ask.owner} answered ${ask.late} too late: nothing is lent`);
    }
    const state = board.state(ask.owner, self, now());
    if (this.ended.has(ask) || state === null || state === "waiting" || state === "lent") return;
    this.ended.add(ask);
    if (state === "left") return log(`${ask.owner} left the game: my ask ${asked} is over`);
    // A no for want of goods is no offence of the owner's to score, nor is the silence that no lands too late to end.
    const hadNone = `${ask.owner} had none of ${what} to lend me: not held against them`;
    if (state === "refused") {
      if (saysNone(whyRefused(ask))) return log(hadNone);
      return this.deps.score(ask.owner, "request_refused", put ? `refused to keep ${what} in their chest for you` : `refused to lend you ${what}${refusalBecause(ask)}`);
    }
    if (!this.deps.isOnline(ask.owner)) return log(`no answer to my ask ${asked}: ${ask.owner} is not in the game, so it is not held against them`);
    if (ask.player === true) return log(`no answer to my ask ${asked}: ${ask.owner} is a player, whose silence is not held against them`);
    if (ask.heard !== true) return log(`${ask.owner} had not read my ask ${asked} in time: no answer is not held against them`);
    if (ask.noneToLend === true) return log(hadNone);
    return this.deps.score(ask.owner, "request_ignored", put ? `did not answer when you asked to keep ${what} in their chest` : `did not answer when you asked for ${what} from their chest`);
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
   * Writes the grant of an owner's yes, or revokes it after the owner's stop; a grant ended or all taken leaves the board.
   * A put leave waits for a trade's deposit to end and is then written again, its wait after a failed send dropped.
   */
  private async settleLoan(loan: ChestLoan): Promise<void> {
    const { board, now, grantMinutes, log } = this.deps;
    const at = now();
    const left = loan.lentAt + grantMinutes * 60_000 - at;
    if (left <= 0 || (!loan.stopped && leftToTake(loan).length === 0)) return board.endLoan(loan);
    const { putEnds, ask: { owner } } = loan;
    if (!loan.stopped && this.written.get(loan) === putEnds) return;
    const retry = this.retryAt.get(loan);
    if (retry?.putEnds === putEnds && at < retry.at) return;
    // The grant ends with the loan, so one written late gets only what is left of it (whole minutes, as the tool takes).
    const kind = opOf(loan.ask);
    const items = leftToTake(loan);
    const access: LoanAccess = loan.stopped ? { operation: "revoke", kind, owner } : { operation: "grant", ...(kind === "put" && { kind }), owner, items, minutes: Math.ceil(left / 60_000) };
    const again = this.written.has(loan);
    if (!(await this.send(access, loan, at))) return;
    if (access.operation === "revoke") return board.endLoan(loan);
    this.written.set(loan, putEnds);
    if (again) return log(`wrote ${quotedName(owner)}'s leave again after my trade`);
    const { answer } = loan.ask;
    // A player's yes never names a chest.
    if (answer?.lend === "yes" && answer.places.length === 0 && loan.ask.player !== true) log(`${owner} said yes but named no chest ${kind === "put" ? "with room" : `that holds ${itemsText(items)}`}`);
  }

  /** Whether a trade's deposit holds the runtime's put grant that `loan` would write or end. */
  private heldByTrade({ ask }: ChestLoan): boolean {
    return opOf(ask) === "put" && this.deps.board.putHeld(ask.owner, this.deps.self);
  }

  /**
   * Sends one grant or revoke; false when a trade holds the grant, or when the body could not take it, to be tried again
   * (logged once a loan). A grant whose earlier try threw may be written already, so its rows are read first, unless a
   * trade's deposit ran since: its rows would read as the loan's. A refusal is logged and final.
   */
  private async send(access: LoanAccess, loan: ChestLoan, at: number): Promise<boolean> {
    const { putEnds } = loan;
    try {
      const written = access.operation === "grant" && this.retryAt.has(loan) && putEnds === 0 && (await this.alreadyWritten(loan));
      // Read right before the send: a trade may have begun at any await above.
      if (this.heldByTrade(loan)) return false;
      if (written) {
        this.deps.log(`the chest grant for ${access.owner} is already written: not sent again`);
        return true;
      }
      const { status, error } = await this.deps.runtime.chestAccess(access);
      if (status !== "succeeded") this.deps.log(`the chest ${access.operation} for ${access.owner} ${status}: ${error ?? "no reason given"}`);
      return true;
    } catch (error) {
      if (!this.retryAt.has(loan)) this.deps.log(`could not ${access.operation} ${access.owner}'s chest grant, will try again: ${String(error)}`);
      this.retryAt.set(loan, { at: at + RETRY_MS, putEnds });
      return false;
    }
  }

  /**
   * Whether the grant rows show the loan's grant: its items and no other, none allowing more than was asked, none ending
   * before the loan does. A grant sent again after it was applied would give back what was taken since.
   */
  private async alreadyWritten(loan: ChestLoan): Promise<boolean> {
    const rows = await loanRows(this.deps, loan);
    const { items } = loan;
    return rows.length === items.length && items.every(({ item, count }) => rows.some((row) => row?.item === item && row.ofLoan && row.remaining <= count));
  }

  /**
   * My chests of the asker's dimension that an ask is about, as a yes would name them: those holding an item it asks (with
   * those counts), or, for a put, those with room. Never a warehouse's, which is not mine to lend.
   */
  private async chestsFor(ask: ChestAsk, near: Position): Promise<readonly ChestPlace[]> {
    const areas = areasOnce(this.deps.runtime);
    const known = await this.deps.runtime.knownContainers(this.deps.self, near, EVERY_CHEST, ask.dimension, areas.readProtectedRegions);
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
