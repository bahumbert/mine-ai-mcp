// The chest board: the asks a bot of this brain makes to another, or to a player, for items out of their chest, the
// answer given in time, and the loan a yes opens (spec 2026-12-23-collab-s2a-chests D4, D10). In memory only: a restart
// empties it.
// An ask is its own record, not a trade: it is kept apart from the trade board.
import type { ContainerContent } from "#src/bot-data/container-observations.js";
import { heldOf, LeftGoods, sameChest } from "./left-goods.ts";
import type { ItemCount } from "./types.ts";
import type { Position } from "../runtime-client.ts";
import { monotonicNow } from "../monotonic-clock.ts";

/** A chest a yes names: where it stands, and what it held of the asked items when the owner counted them. */
export interface ChestPlace extends Position {
  readonly blockName: string;
  readonly items: readonly ItemCount[];
  /** When the owner last saw the chest (ISO wall time); absent for one never seen. */
  readonly observedAt?: string;
}

/** What a take out of a lent chest gave: gone from it, also while the owner's record still shows it. */
export interface LentTaking extends Position {
  readonly item: string;
  readonly count: number;
  readonly borrower: string;
  /** When the chest was seen after the take (ISO wall time): a record of the chest as new as this counts it. */
  readonly at: string;
}

/**
 * Why code gave a no: the asker is no member, friend or trusted name ("stranger"), its share allows none of what lies there
 * ("limit"), the owner knows of none in its chests ("none-known"), or all of it is owed or lent ("none-free").
 */
export type LendNo = "stranger" | "limit" | "none-known" | "none-free";

/** Whether a no is for want of goods: the owner had none it could lend, which its asker does not hold against it. */
export const saysNone = (why: LendNo | undefined): boolean => why === "none-known" || why === "none-free";

/**
 * Whether `name` is a player, who lends in chat and not through the board (spec 2026-12-23-collab-s2a-chests D10): no bot
 * of the board and none the brain lists (a bot of another brain stays refused). False with no list of the brain's bots.
 */
export const isPlayerOwner = (board: Pick<ChestBoard, "isLocal">, isAgent: ((name: string) => boolean) | undefined, name: string): boolean => !board.isLocal(name) && isAgent?.(name) === false;

/** The owner's answer: yes lends the chest at the places it names, no refuses. */
export type ChestAnswer = {
  readonly lend: "yes";
  readonly places: readonly ChestPlace[];
  /** What the yes lends where that is less than asked: the rest is owed elsewhere or past the asker's share. Absent: all that was asked. */
  readonly items?: readonly ItemCount[];
  /** What the owner's chests held of each asked item, free of any deal, when it said yes. */
  readonly held?: readonly ItemCount[];
} | {
  readonly lend: "no";
  /** Set when code gave the no, an ask it may not lend for or a yes with nothing left to lend. Absent: the owner's own no. */
  readonly why?: LendNo;
};

/** What an ask and its loan are for: goods out of the owner's chest, or room in it ({@link ChestAsk.op}). */
export type ChestOp = "take" | "put";

/** The op of an ask: absent is a take. */
export const opOf = ({ op }: { readonly op?: "put" }): ChestOp => op ?? "take";

/**
 * An ask of `asker` to `owner` for items out of the owner's chest, or (`op` "put") to keep items of its own in it, with what
 * the asker said to the owner.
 */
export interface ChestAsk {
  readonly owner: string;
  readonly asker: string;
  /** Room is asked, not goods: the owner loses nothing, so nothing is counted as lent or charged. Absent: a take. */
  readonly op?: "put";
  /** The owner is a player ({@link isPlayerOwner}): it answers in chat, which the asker's own chat call reads; its silence costs it nothing. */
  readonly player?: true;
  readonly items: readonly ItemCount[];
  readonly say: string;
  readonly postedAt: number;
  /** The asker's dimension: the owner names the chests of it. */
  readonly dimension: string;
  answer: ChestAnswer | null;
  /** The owner left the brain while the ask waited: the asker is told. */
  ownerLeft?: true;
  /** The owner's chat call was shown the ask: only then does its silence count against it. */
  heard?: true;
  /** Every count asked is one the asker itself left in the owner's chests ({@link LeftGoods.covers}): it is asked back, not borrowed. */
  back?: boolean;
  /** What the owner answered after the deadline: nothing is lent by it. */
  late?: "yes" | "no";
  /** The owner had nothing it could lend (its call was told so, or was offered no yes): its silence is not scored. */
  noneToLend?: boolean;
}

/** What a yes lent (or, to a put, the room it gave): open from `lentAt` for the grant's minutes, unless the owner takes it back. */
export interface ChestLoan {
  /** The board's own number for the loan: its trade id in the owner's ledger, so a loan is charged once. */
  readonly id: number;
  readonly ask: ChestAsk;
  readonly lentAt: number;
  /** The owner said stop: the asker revokes its grant, then ends the loan. */
  stopped: boolean;
  /** What is lent, per item: what was asked, or less ({@link ChestAnswer}); a player's later word moves it ({@link ChestBoard.allow}). */
  items: readonly ItemCount[];
  /** Moves when {@link ChestBoard.allow} changes `items`, and at each take after that: the asker writes the grant again. */
  changes: number;
  /** What the asker's takes gave of it (to a put: what its deposits put in), per item. */
  readonly taken: Map<string, number>;
  /** How many times a trade of the asker's has ended with its own put grant of this owner over ({@link ChestBoard.holdPut}): the asker writes a put leave again when it moves. */
  putEnds: number;
  /** The {@link grantRevision} of the grant last written to the asker's runtime; absent before the first write. */
  written?: number;
}

/** How often the grant of `loan` has had to be written again: a trade's deposit ended, or the lender moved what it allows. */
export const grantRevision = ({ putEnds, changes }: ChestLoan): number => putEnds + changes;

/**
 * `asked` as `counts` allow it: of each kind what `counts` names, else `unnamed`'s count of it, never over the asked one;
 * a kind left with none is out. A kind named twice gets the smaller count.
 */
export function allowedOf(asked: readonly ItemCount[], counts: readonly ItemCount[], unnamed: (item: string) => number = () => 0): readonly ItemCount[] {
  const named = (item: string): number => {
    const given = counts.filter((entry) => entry.item === item).map(({ count }) => count);
    return given.length === 0 ? unnamed(item) : Math.min(...given);
  };
  return asked.map(({ item, count }) => ({ item, count: Math.min(count, named(item)) })).filter(({ count }) => count > 0);
}

/** `items` where they are less than `asked`, as an answer or a loan carries them: nothing when they are all of it. */
export function lessThanAsked(asked: readonly ItemCount[], items: readonly ItemCount[]): { readonly items?: readonly ItemCount[] } {
  const all = asked.every((wanted) => items.some(({ item, count }) => item === wanted.item && count === wanted.count));
  return all ? {} : { items };
}

/** What `loan` has not given yet: the lent counts less what its takes gave; an item all taken is left out. */
export function leftToTake({ items, taken }: ChestLoan): readonly ItemCount[] {
  return items.map(({ item, count }) => ({ item, count: count - (taken.get(item) ?? 0) })).filter(({ count }) => count > 0);
}

/** What the asker reads of its ask: still waiting, lent, refused, no answer in time, or its owner left before answering. */
export type ChestAskState = "waiting" | "no answer" | "lent" | "refused" | "left";

/** A chest as the bot that took from it saw it, for its owner's record: who saw it, where, what it held and when (ISO wall time). */
export interface ChestReport {
  readonly by: string;
  readonly dimension: string;
  readonly position: Position;
  readonly blockName: string;
  readonly slotCount: number;
  readonly contents: readonly ContainerContent[];
  readonly observedAt: string;
}

const MINUTE_MS = 60_000;

const key = (owner: string, asker: string): string => `${owner.toLowerCase()}\u0000${asker.toLowerCase()}`;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The key of the pair's loan for one op: a loan and a put leave of one pair stay side by side. */
const loanKey = (owner: string, asker: string, op: ChestOp): string => `${key(owner, asker)}\u0000${op}`;

const loanKeyOf = (ask: ChestAsk): string => loanKey(ask.owner, ask.asker, opOf(ask));

/** What `from` holds under `name`, which no longer holds it. */
function drain<T>(from: Map<string, T[]>, name: string): readonly T[] {
  const held = from.get(name) ?? [];
  from.delete(name);
  return held;
}

export class ChestBoard {
  private readonly names = new Set<string>();
  private readonly asks = new Map<string, ChestAsk>();
  private readonly loans = new Map<string, ChestLoan>();
  private readonly reports = new Map<string, ChestReport[]>();
  /** Per asker: what each of its uses moved since its last payment, kept past the loan's end ({@link takeGains}). */
  private readonly gains = new Map<string, { readonly owner: string; readonly items: readonly string[] }[]>();
  /** Per asker: the asks whose loan has given something and whose owner the asker has not scored yet. */
  private readonly helped = new Map<string, ChestAsk[]>();
  /** Per owner: what borrowers took out of its chests. Kept when a bot leaves: what is gone stays gone. */
  private readonly takings = new Map<string, LentTaking[]>();
  /** Per owner: the loans whose takes gave something, handed to the owner once they are over ({@link takeLent}). */
  private readonly lentTakes = new Map<string, ChestLoan[]>();
  /** Per pair: the asker's trade deposits that hold the owner's put grant now. */
  private readonly putHolds = new Map<string, number>();
  /** The loans a use of their asker runs on now. */
  private readonly used = new WeakSet<ChestLoan>();
  /** What askers put in others' chests and have not taken back. Kept when a bot leaves: the goods stay there. */
  readonly left = new LeftGoods();
  private nextLoanId = 1;

  constructor(private readonly settings: { readonly requestAnswerMinutes: number }) {}

  /** A character of this brain takes its place on the board. */
  join(name: string): void {
    this.names.add(name.toLowerCase());
  }

  /** Whether `name` is a character of this brain: only chests of such bots are asked for through the board. */
  isLocal(name: string): boolean {
    return this.names.has(name.toLowerCase());
  }

  /**
   * A character of this brain leaves the game: no bot can ask it, the asks it made and the loans it got are dropped, and
   * each ask it could still answer is marked for its asker. A yes it already gave runs on, and what its takes give is
   * charged when the character is back. The reports kept for it and the help it has not scored go with it.
   */
  leave(name: string, now = monotonicNow()): void {
    this.names.delete(name.toLowerCase());
    this.reports.delete(name.toLowerCase());
    this.helped.delete(name.toLowerCase());
    this.gains.delete(name.toLowerCase());
    for (const [at, ask] of this.asks) {
      if (same(ask.asker, name)) this.asks.delete(at);
      else if (same(ask.owner, name) && ask.answer === null && !this.expired(ask, now)) ask.ownerLeft = true;
    }
    for (const [at, loan] of this.loans) {
      if (same(loan.ask.asker, name)) this.loans.delete(at);
    }
  }

  /**
   * Opens an ask of `asker` to `owner`: it waits for the owner's answer until its deadline. The returned function takes
   * back a post whose whisper did not go out: the pair's earlier ask returns, unless this one was answered meanwhile.
   */
  post(ask: Omit<ChestAsk, "answer" | "ownerLeft" | "heard" | "late" | "noneToLend" | "back">): () => void {
    const at = key(ask.owner, ask.asker);
    const earlier = this.asks.get(at);
    const back = opOf(ask) === "take" && this.left.covers(ask, ask.items);
    const posted: ChestAsk = { ...ask, ...(back && { back }), answer: null };
    this.asks.set(at, posted);
    return () => {
      if (this.asks.get(at) !== posted || posted.answer !== null) return;
      if (earlier === undefined || this.yesIsOver(earlier)) this.asks.delete(at);
      else this.asks.set(at, earlier);
    };
  }

  /** The ask `asker` made to `owner`, answered or not; undefined when none is open. */
  ask(owner: string, asker: string): ChestAsk | undefined {
    return this.asks.get(key(owner, asker));
  }

  /** The asks `asker` made, answered or not. */
  asksBy(asker: string): readonly ChestAsk[] {
    return [...this.asks.values()].filter((ask) => same(ask.asker, asker));
  }

  /** The ask of `asker` the owner can still answer: unanswered, inside its deadline, the owner still in the brain. */
  pending(owner: string, asker: string, now: number): ChestAsk | undefined {
    const ask = this.asks.get(key(owner, asker));
    if (ask === undefined || ask.answer !== null || ask.ownerLeft === true || this.expired(ask, now)) return undefined;
    return ask;
  }

  /** The owner answers the ask in time, and a yes opens a loan; a late or second answer lends nothing and returns false, a late one staying on the ask for its asker. */
  answer(owner: string, asker: string, answer: ChestAnswer, now: number): boolean {
    const ask = this.pending(owner, asker, now);
    if (ask === undefined) {
      const over = this.asks.get(key(owner, asker));
      if (over !== undefined && over.answer === null && this.expired(over, now)) {
        over.late = answer.lend;
        if (answer.lend === "no" && saysNone(answer.why)) over.noneToLend = true;
      }
      return false;
    }
    ask.answer = answer;
    if (answer.lend === "yes") this.loans.set(loanKeyOf(ask), { id: this.nextLoanId++, ask, lentAt: now, stopped: false, items: answer.items ?? ask.items, taken: new Map(), putEnds: 0, changes: 0 });
    return true;
  }

  /**
   * A trade of `asker`'s takes the put grant of `owner` for its own deposit: the runtime keeps one row for the pair, so
   * the leave of an ask is neither written nor revoked until the returned release, after the trade's revoke.
   */
  holdPut(owner: string, asker: string): () => void {
    const at = key(owner, asker);
    this.putHolds.set(at, (this.putHolds.get(at) ?? 0) + 1);
    return () => {
      const rest = (this.putHolds.get(at) ?? 1) - 1;
      if (rest === 0) this.putHolds.delete(at);
      else this.putHolds.set(at, rest);
      const leave = this.loans.get(loanKey(owner, asker, "put"));
      if (leave !== undefined) leave.putEnds += 1;
    };
  }

  /** Whether a trade's deposit holds the put grant of `owner` to `asker` now. */
  putHeld(owner: string, asker: string): boolean {
    return this.putHolds.has(key(owner, asker));
  }

  /** What the asker reads of its ask at `now`; null when no ask of it is open. */
  state(owner: string, asker: string, now: number): ChestAskState | null {
    const ask = this.asks.get(key(owner, asker));
    if (ask === undefined) return null;
    if (ask.ownerLeft === true) return "left";
    if (ask.answer !== null) return ask.answer.lend === "yes" ? "lent" : "refused";
    return this.expired(ask, now) ? "no answer" : "waiting";
  }

  /** The loan `owner` made to `asker` that is open at `now`, its grant lasting `grantMs`; undefined when none is. `op` "put": the put leave instead. */
  loan(owner: string, asker: string, now: number, grantMs: number, op: ChestOp = "take"): ChestLoan | undefined {
    const loan = this.loans.get(loanKey(owner, asker, op));
    return loan === undefined || loan.stopped || now >= loan.lentAt + grantMs ? undefined : loan;
  }

  /** The loans `owner` made that are open at `now`, their grants lasting `grantMs`: of goods, or (`op` "put") of room. */
  loansBy(owner: string, now: number, grantMs: number, op: ChestOp = "take"): readonly ChestLoan[] {
    return [...this.loans.values()].filter((loan) => same(loan.ask.owner, owner) && opOf(loan.ask) === op && !loan.stopped && now < loan.lentAt + grantMs);
  }

  /** The loans made to `asker` of goods and of room, the stopped ones included: what it has to write, revoke or drop. */
  loansTo(asker: string): readonly ChestLoan[] {
    return [...this.loans.values()].filter((loan) => same(loan.ask.asker, asker));
  }

  /** The owner takes back what it lent `asker`, its put leave too; false when nothing was open. A yes it stopped is no longer read. */
  stop(owner: string, asker: string): boolean {
    const open = this.unstopped(owner, asker);
    for (const loan of open) this.takeBack(loan);
    return open.length > 0;
  }

  /**
   * The owner's last word on how much its open leaves to `asker` allow: of each kind `counts` names, that many in all, what
   * was taken included and never over the asked one; a kind not named stands. A leave with nothing more to take or put is
   * taken back as by {@link stop}. Whether any leave moved.
   */
  allow(owner: string, asker: string, counts: readonly ItemCount[]): boolean {
    let moved = false;
    for (const loan of this.unstopped(owner, asker)) {
      const standing = new Map(loan.items.map(({ item, count }) => [item, count]));
      const items = allowedOf(loan.ask.items, counts, (item) => standing.get(item) ?? 0);
      if (items.length === loan.items.length && items.every(({ item, count }) => standing.get(item) === count)) continue;
      loan.items = items;
      loan.changes += 1;
      if (leftToTake(loan).length === 0) this.takeBack(loan);
      moved = true;
    }
    return moved;
  }

  /** The pair's loan and put leave that the owner has not taken back. */
  private unstopped(owner: string, asker: string): readonly ChestLoan[] {
    return (["take", "put"] as const).flatMap((op) => this.loans.get(loanKey(owner, asker, op)) ?? []).filter((loan) => !loan.stopped);
  }

  /** The owner took `loan` back: the asker revokes its grant; its yes is no longer read. */
  private takeBack(loan: ChestLoan): void {
    loan.stopped = true;
    const at = key(loan.ask.owner, loan.ask.asker);
    if (this.asks.get(at) === loan.ask) this.asks.delete(at);
  }

  /** The loan is over (revoked, or its minutes are up): it and its yes go, a newer loan or ask of the pair stays. */
  endLoan(loan: ChestLoan): void {
    const at = loanKeyOf(loan.ask);
    if (this.loans.get(at) === loan) this.loans.delete(at);
    const asked = key(loan.ask.owner, loan.ask.asker);
    if (this.asks.get(asked) === loan.ask) this.asks.delete(asked);
  }

  /** What borrowers took out of `owner`'s chests. */
  takenFrom(owner: string): readonly LentTaking[] {
    return this.takings.get(owner.toLowerCase()) ?? [];
  }

  /**
   * A take of `loan` gave `gave` (to a put leave: a deposit put it in): counted on the loan, one stopped, ended or replaced
   * meanwhile too. The loan's first gain queues it for its asker to score the help. `from`: the chest it came out of and when
   * it was seen after. A put leave is never charged to its asker and takes nothing out of the owner's chest. A player
   * reads neither takings nor lent takes (D10): neither is kept for one.
   */
  took(loan: ChestLoan, gave: readonly ItemCount[], from?: { readonly position: Position; readonly at: string }): void {
    const first = loan.taken.size === 0;
    for (const { item, count } of gave) if (count > 0) loan.taken.set(item, (loan.taken.get(item) ?? 0) + count);
    const gained = gave.filter(({ count }) => count > 0).map(({ item }) => item);
    if (gained.length > 0) {
      const asker = loan.ask.asker.toLowerCase();
      this.gains.set(asker, [...(this.gains.get(asker) ?? []), { owner: loan.ask.owner, items: gained }]);
    }
    // A grant written for a moved leave while this take ran did not count it: it is written again.
    if (loan.changes > 0) loan.changes += 1;
    if (from !== undefined && opOf(loan.ask) === "take") this.left.took(loan.ask, from.position, gave);
    const booked = opOf(loan.ask) === "take" && loan.ask.player !== true;
    if (from !== undefined && booked) this.noteTaking(loan.ask, gave, from);
    // Their own goods back are no help to them and nothing lent.
    if (loan.ask.back === true || !first || loan.taken.size === 0) return;
    const asker = loan.ask.asker.toLowerCase();
    this.helped.set(asker, [...(this.helped.get(asker) ?? []), loan.ask]);
    if (!booked) return;
    const owner = loan.ask.owner.toLowerCase();
    this.lentTakes.set(owner, [...(this.lentTakes.get(owner) ?? []), loan]);
  }

  /** A use of `loan` begins: its grant is not written until the returned release, so what the use reserves stays seen. */
  holdUse(loan: ChestLoan): () => void {
    this.used.add(loan);
    return () => void this.used.delete(loan);
  }

  /** Whether a use of `loan` runs now ({@link holdUse}). */
  inUse(loan: ChestLoan): boolean {
    return this.used.has(loan);
  }

  /**
   * A use of `loan` that moved `moved` (not yet counted, {@link took}) left `spent` of each item gone from its grant with
   * nothing seen to move: the loan lends that much less, whatever moved it meanwhile, never under what was taken and moved.
   * No new write is asked for, the grant holds that already.
   */
  keepSpent(loan: ChestLoan, spent: ReadonlyMap<string, number>, moved: readonly ItemCount[]): void {
    loan.items = loan.items.map(({ item, count }) => {
      const known = Math.min(count, (loan.taken.get(item) ?? 0) + heldOf(moved, item));
      return { item, count: Math.max(known, count - Math.max(0, spent.get(item) ?? 0)) };
    }).filter(({ count }) => count > 0);
  }

  /**
   * What the asker's stop found at `chest`, a chest the yes of `loan` named: `contents`, what it held after the stop, or
   * null for a chest that is gone. The chest keeps no more of a lent item than it held and is dropped once it holds none
   * or is gone; the goods lent are then no more than what was taken and what the chests named still hold, so no fetch
   * walks there again (review 2026-12-28). A put leave only drops a chest that is gone ({@link noRoom}): what it holds
   * says nothing of room, its free slots do.
   */
  found(loan: ChestLoan, chest: Position, contents: readonly ItemCount[] | null): void {
    // A gone chest holds nothing of mine either, whether or not the yes named it (a player's names none).
    if (contents === null) this.left.gone(loan.ask, chest);
    if (opOf(loan.ask) === "put") return contents === null ? this.noRoom(loan, chest) : undefined;
    const answer = loan.ask.answer;
    if (answer?.lend !== "yes" || !answer.places.some((place) => sameChest(place, chest))) return;
    const places = answer.places.flatMap((place) => {
      if (!sameChest(place, chest)) return [place];
      const held = place.items.map(({ item, count }) => ({ item, count: Math.min(count, heldOf(contents ?? [], item)) })).filter(({ count }) => count > 0);
      return held.length > 0 ? [{ ...place, items: held }] : [];
    });
    loan.ask.answer = { ...answer, places };
    const named = places.flatMap((place) => place.items);
    const items = loan.items.map(({ item, count }) => ({ item, count: Math.min(count, (loan.taken.get(item) ?? 0) + heldOf(named, item)) })).filter(({ count }) => count > 0);
    if (items.length === loan.items.length && items.every(({ count }, at) => count === loan.items[at]!.count)) return;
    loan.items = items;
    loan.changes += 1;
  }

  /** A put leave's `chest` can take nothing, gone or full: the yes names it no more, and a leave left with no chest is closed. */
  noRoom(loan: ChestLoan, chest: Position): void {
    const answer = loan.ask.answer;
    if (answer?.lend !== "yes" || !answer.places.some((place) => sameChest(place, chest))) return;
    const places = answer.places.filter((place) => !sameChest(place, chest));
    loan.ask.answer = { ...answer, places };
    if (places.length === 0) this.closeLeave(loan);
  }

  /** No chest is left to put into on this leave: it allows no more than was put, so the next settle revokes it. */
  closeLeave(loan: ChestLoan): void {
    loan.items = loan.items.map(({ item, count }) => ({ item, count: Math.min(count, loan.taken.get(item) ?? 0) })).filter(({ count }) => count > 0);
    loan.changes += 1;
  }

  /**
   * The loans of `owner` whose takes gave something and that are over at `now` (stopped, past their grant's `grantMs`, all
   * taken, ended or replaced), each handed once; the others stay queued until they are over.
   */
  takeLent(owner: string, now: number, grantMs: number): readonly ChestLoan[] {
    const at = owner.toLowerCase();
    const queued = this.lentTakes.get(at) ?? [];
    const over = queued.filter((loan) => this.lentOver(loan, now, grantMs));
    if (over.length === 0) return over;
    const kept = queued.filter((loan) => !over.includes(loan));
    if (kept.length === 0) this.lentTakes.delete(at);
    else this.lentTakes.set(at, kept);
    return over;
  }

  /** What `asker`'s uses moved at others' chests since the last call, by owner; each use is handed once. */
  takeGains(asker: string): readonly { readonly owner: string; readonly items: readonly string[] }[] {
    return drain(this.gains, asker.toLowerCase());
  }

  /** The asks of `asker` whose loan first gave something since the last call; each is handed once. */
  takeHelped(asker: string): readonly ChestAsk[] {
    return drain(this.helped, asker.toLowerCase());
  }

  /** Keeps a sighting of a chest of `owner`, oldest first. */
  report(owner: string, report: ChestReport): void {
    const kept = this.reports.get(owner.toLowerCase()) ?? [];
    kept.push(report);
    this.reports.set(owner.toLowerCase(), kept);
  }

  /** The sightings kept for `owner`, oldest first; each is handed once. */
  takeReports(owner: string): readonly ChestReport[] {
    return drain(this.reports, owner.toLowerCase());
  }

  private noteTaking(ask: ChestAsk, gave: readonly ItemCount[], { position, at }: { readonly position: Position; readonly at: string }): void {
    const owner = ask.owner.toLowerCase();
    const { x, y, z } = position;
    const taken = gave.filter(({ count }) => count > 0).map(({ item, count }) => ({ x, y, z, item, count, borrower: ask.asker, at }));
    this.takings.set(owner, [...(this.takings.get(owner) ?? []), ...taken]);
  }

  /** Whether the ask's yes lends nothing any more: its loan was taken back, or ended. */
  private yesIsOver(ask: ChestAsk): boolean {
    if (ask.answer?.lend !== "yes") return false;
    const loan = this.loans.get(loanKeyOf(ask));
    return loan?.ask !== ask || loan.stopped;
  }

  /** Whether a loan is over at `now`: stopped, past its grant, all taken, or no longer the pair's loan (ended or replaced). */
  private lentOver(loan: ChestLoan, now: number, grantMs: number): boolean {
    return loan.stopped || now >= loan.lentAt + grantMs || leftToTake(loan).length === 0 || this.loans.get(loanKeyOf(loan.ask)) !== loan;
  }

  private expired(ask: ChestAsk, now: number): boolean {
    return now >= ask.postedAt + this.settings.requestAnswerMinutes * MINUTE_MS;
  }
}
