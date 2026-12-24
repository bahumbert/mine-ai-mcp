// The chest board: the asks one bot of this brain makes to another for items out of its chest, the answer the owner
// gives in time, and the loan a yes opens (spec 2026-12-23-collab-s2a-chests D4). In memory only: a restart empties it.
// An ask is its own record, not a trade: it is kept apart from the trade board.
import type { ItemCount } from "./types.ts";
import type { Position } from "../runtime-client.ts";

/** The owner's answer: yes lends the chest at the places it names, no refuses. */
export type ChestAnswer = { readonly lend: "yes"; readonly places: readonly Position[] } | { readonly lend: "no" };

/** An ask of `asker` to `owner` for items out of the owner's chest, with what the asker said to the owner. */
export interface ChestAsk {
  readonly owner: string;
  readonly asker: string;
  readonly items: readonly ItemCount[];
  readonly say: string;
  readonly postedAt: number;
  /** The asker's dimension: the owner names the chests of it. */
  readonly dimension: string;
  answer: ChestAnswer | null;
  /** The owner left the brain before it answered: the asker drops the ask and is told. */
  ownerLeft?: true;
}

/** What a yes lent: open from `lentAt` for the grant's minutes, unless the owner takes it back. */
export interface ChestLoan {
  readonly ask: ChestAsk;
  readonly lentAt: number;
  /** The owner said stop: the asker revokes its grant, then ends the loan. */
  stopped: boolean;
}

/** What the asker reads of its ask: still waiting, lent, refused, or no answer in time. */
export type ChestAskState = "waiting" | "no answer" | "lent" | "refused";

/** A chest the owner's sign shows, as one bot of this brain saw it: who saw it, where, and when. */
export interface ChestReport {
  readonly by: string;
  readonly dimension: string;
  readonly position: Position;
  readonly observedAt: number;
}

const MINUTE_MS = 60_000;

const key = (owner: string, asker: string): string => `${owner.toLowerCase()}\u0000${asker.toLowerCase()}`;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export class ChestBoard {
  private readonly names = new Set<string>();
  private readonly asks = new Map<string, ChestAsk>();
  private readonly loans = new Map<string, ChestLoan>();
  private readonly reports = new Map<string, ChestReport[]>();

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
   * each ask still unanswered that was made to it is marked for its asker. A yes it already gave runs on.
   */
  leave(name: string): void {
    this.names.delete(name.toLowerCase());
    for (const [at, ask] of this.asks) {
      if (same(ask.asker, name)) this.asks.delete(at);
      else if (same(ask.owner, name) && ask.answer === null) ask.ownerLeft = true;
    }
    for (const [at, loan] of this.loans) {
      if (same(loan.ask.asker, name)) this.loans.delete(at);
    }
  }

  /** Opens an ask of `asker` to `owner`: it waits for the owner's answer until its deadline. */
  post(ask: Omit<ChestAsk, "answer" | "ownerLeft">): void {
    this.asks.set(key(ask.owner, ask.asker), { ...ask, answer: null });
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

  /** The owner answers the ask in time, and a yes opens a loan; a late or second answer changes nothing and returns false. */
  answer(owner: string, asker: string, answer: ChestAnswer, now: number): boolean {
    const ask = this.pending(owner, asker, now);
    if (ask === undefined) return false;
    ask.answer = answer;
    if (answer.lend === "yes") this.loans.set(key(owner, asker), { ask, lentAt: now, stopped: false });
    return true;
  }

  /** What the asker reads of its ask at `now`; null when no ask of it is open. */
  state(owner: string, asker: string, now: number): ChestAskState | null {
    const ask = this.asks.get(key(owner, asker));
    if (ask === undefined || ask.ownerLeft === true) return null;
    if (ask.answer !== null) return ask.answer.lend === "yes" ? "lent" : "refused";
    return this.expired(ask, now) ? "no answer" : "waiting";
  }

  /** The ask is over for both sides: nothing is left to answer or read. */
  withdraw(owner: string, asker: string): void {
    this.asks.delete(key(owner, asker));
  }

  /** The loan `owner` made to `asker` that is open at `now`, its grant lasting `grantMs`; undefined when none is. */
  loan(owner: string, asker: string, now: number, grantMs: number): ChestLoan | undefined {
    const loan = this.loans.get(key(owner, asker));
    return loan === undefined || loan.stopped || now >= loan.lentAt + grantMs ? undefined : loan;
  }

  /** The loans made to `asker`, the stopped ones included: what it has to write, revoke or drop. */
  loansTo(asker: string): readonly ChestLoan[] {
    return [...this.loans.values()].filter((loan) => same(loan.ask.asker, asker));
  }

  /** The owner takes back what it lent `asker`; false when nothing was open. The yes it stopped is no longer read. */
  stop(owner: string, asker: string): boolean {
    const loan = this.loans.get(key(owner, asker));
    if (loan === undefined || loan.stopped) return false;
    loan.stopped = true;
    if (this.asks.get(key(owner, asker)) === loan.ask) this.asks.delete(key(owner, asker));
    return true;
  }

  /** The loan is over (revoked, or its minutes are up): it and its yes go, a newer loan or ask of the pair stays. */
  endLoan(loan: ChestLoan): void {
    const at = key(loan.ask.owner, loan.ask.asker);
    if (this.loans.get(at) === loan) this.loans.delete(at);
    if (this.asks.get(at) === loan.ask) this.asks.delete(at);
  }

  /** Keeps a sighting of a chest of `owner`, oldest first. */
  report(owner: string, report: ChestReport): void {
    const kept = this.reports.get(owner.toLowerCase()) ?? [];
    kept.push(report);
    this.reports.set(owner.toLowerCase(), kept);
  }

  /** The sightings kept for `owner`, oldest first. */
  reportsOf(owner: string): readonly ChestReport[] {
    return this.reports.get(owner.toLowerCase()) ?? [];
  }

  private expired(ask: ChestAsk, now: number): boolean {
    return now >= ask.postedAt + this.settings.requestAnswerMinutes * MINUTE_MS;
  }
}
