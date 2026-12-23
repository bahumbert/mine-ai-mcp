// The chest board: the asks one bot of this brain makes to another for items out of its chest, and the answer the owner
// gives in time (spec 2026-12-23-collab-s2a-chests D4). In memory only: a restart empties it. An ask is its own record,
// not a trade: it is kept apart from the trade board.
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
  answer: ChestAnswer | null;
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

export class ChestBoard {
  private readonly names = new Set<string>();
  private readonly asks = new Map<string, ChestAsk>();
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

  /** Opens an ask of `asker` to `owner`: it waits for the owner's answer until its deadline. */
  post(ask: Omit<ChestAsk, "answer">): void {
    this.asks.set(key(ask.owner, ask.asker), { ...ask, answer: null });
  }

  /** The ask `asker` made to `owner`, answered or not; undefined when none is open. */
  ask(owner: string, asker: string): ChestAsk | undefined {
    return this.asks.get(key(owner, asker));
  }

  /** The ask of `asker` the owner can still answer: unanswered and inside its deadline. */
  pending(owner: string, asker: string, now: number): ChestAsk | undefined {
    const ask = this.asks.get(key(owner, asker));
    if (ask === undefined || ask.answer !== null || this.expired(ask, now)) return undefined;
    return ask;
  }

  /** The owner answers the ask in time; a late or second answer changes nothing and returns false. */
  answer(owner: string, asker: string, answer: ChestAnswer, now: number): boolean {
    const ask = this.pending(owner, asker, now);
    if (ask === undefined) return false;
    ask.answer = answer;
    return true;
  }

  /** What the asker reads of its ask at `now`; null when no ask of it is open. */
  state(owner: string, asker: string, now: number): ChestAskState | null {
    const ask = this.asks.get(key(owner, asker));
    if (ask === undefined) return null;
    if (ask.answer !== null) return ask.answer.lend === "yes" ? "lent" : "refused";
    return this.expired(ask, now) ? "no answer" : "waiting";
  }

  /** The ask is over for both sides: nothing is left to answer or read. */
  withdraw(owner: string, asker: string): void {
    this.asks.delete(key(owner, asker));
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
