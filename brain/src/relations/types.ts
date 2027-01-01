// Shapes of the relations and trading feature (no logic): a relationship record per partner and the trades in it.
import type { Persona } from "../persona.ts";
import type { Position } from "../runtime-client.ts";

export interface ItemCount {
  readonly item: string;
  readonly count: number;
}

export type TradeState = "proposed" | "agreed" | "i_gave" | "they_gave" | "done" | "broken" | "cancelled";

export interface Trade {
  /** `${self}-${partner}-${agreedOrProposedAt}`. */
  readonly id: string;
  readonly partner: string;
  /** My side, as I understood the deal. */
  readonly give: readonly ItemCount[];
  /** Their side, as I understood it; [] = a gift from me. */
  readonly get: readonly ItemCount[];
  readonly first: "me" | "them";
  readonly state: TradeState;
  readonly createdAt: number;
  readonly agreedAt: number | null;
  /** When their payment last came in (null before any; an old note has none): the clock of the deadline for my give. */
  readonly receivedAt: number | null;
  /** When my side was handed over. */
  readonly gaveAt: number | null;
  /** Credited so far from the partner. */
  readonly received: readonly ItemCount[];
  readonly endedAt: number | null;
  /** "me": my give failed (iFailedToPay); "them": they did not pay in time. */
  readonly brokenBy: "me" | "them" | null;
  /** Paid in full after the deadline (keptLate). */
  readonly late: boolean;
  /** Why it ended, for the model ("they paid 3 of 5 iron_ingot"). */
  readonly note: string;
  /** Their payment I gave back after the trade ended without my side given. */
  readonly handedBack: readonly ItemCount[];
  /** What of my side I had handed over when the trade ended (or since, late), while `gaveAt` is null. */
  readonly gaveSome: readonly ItemCount[];
  /** How long its pay-back clock has waited for a situation of either side (`pay-back-pause.ts`); absent: never. */
  readonly pausedMs?: number;
  /** When the pause running now began, null or absent with none. */
  readonly pausedSince?: number | null;
}

export interface RelationFacts {
  readonly tradesDone: number;
  readonly promisesKept: number;
  readonly keptLate: number;
  readonly promisesBroken: number;
  readonly iFailedToPay: number;
  readonly giftsGiven: number;
  readonly giftsReceived: number;
}

export interface SaidItem {
  readonly item: string;
  readonly count: number | null;
  readonly at: number;
}

/** Every kind of event that moves a score: the type, the stored ledger's schema and the tests read this one list. */
export const SCORE_KINDS = ["trade_done", "kept_late", "promise_broken", "gift_received", "request_helped", "request_refused", "request_ignored", "hurt", "killed", "settled", "nudge", "earlier", "order_followed", "stock_given"] as const;
export type ScoreKind = (typeof SCORE_KINDS)[number];

/** One thing that moved a score; `delta` is what was actually applied (clamping included). */
export interface ScoreEvent {
  readonly kind: ScoreKind;
  readonly delta: number;
  readonly why: string;
  readonly at: number;
  /** The trade a `promise_broken`, `kept_late` or `stock_given` belongs to, when it has one. */
  readonly tradeId?: string;
}

/** What I asked of a partner and have no answer to yet. */
export interface OpenRequest {
  readonly what: string;
  readonly at: number;
  /** The partner was within hearing when I asked. */
  readonly inRange: boolean;
  readonly agreed: boolean;
  /** A line from the partner was heard after the ask: it is answered, so silence is never scored (the model still may say agreed / refused / done). */
  readonly heard: boolean;
  /** Code answered it (the other bot of this brain said so on the board): the model's own answer to it is not counted. */
  readonly byCode?: true;
  /** The other bot's agreement opened it: my own ask of that line was not noted (yet), and merges into it once, taking this mark off. */
  readonly byAnswer?: true;
  /** My line that asked (`byAnswer`: the text the other bot heard it in), white space made single: the other bot's answer is matched to its request by it. An old note has none. */
  readonly line?: string;
}

export type Temperament = Persona["settings"]["relations"]["temperament"];
export type ScoreSettings = Persona["settings"]["relations"]["score"];

/** What turns an event into a score change: the amounts and this character's temperament. */
export interface Scoring {
  readonly score: ScoreSettings;
  readonly temperament: Temperament;
  /** How long a payment held for an ended trade is shown and kept from automatic work (the persona's offers-forget time). */
  readonly heldMinutes: number;
}

/** An event to score; `nudge` is the model's value for kind "nudge". */
export interface ScoreInput {
  readonly kind: ScoreKind;
  readonly why: string;
  readonly nudge?: number;
  readonly tradeId?: string;
  /** For `stock_given`: the share of the kind's stock that left, 0..1 (a missing or non-finite one scores nothing). */
  readonly share?: number;
}

/**
 * Words for a score in prompts. The friend band also sets the trust checks of `order-consent.ts` (`orderShare`,
 * `isFriend`), the offer filter (`village/offer.ts`) and the board's check before a move (`village/board.ts`, which
 * answers "not best friend" in the partner's place: a Rule #0 exception the owner reviews, spec
 * 2026-12-23-collab-s1-move-in "For the owner's review").
 */
export type Band = "enemy" | "dislike" | "neutral" | "like" | "friend";

/** Wall clock times (ms) of the scored events that halve on a repeat, newest last; only those inside the repeat window count. */
export interface Repeats {
  readonly trade_done: readonly number[];
  readonly gift_received: readonly number[];
  readonly order_followed: readonly number[];
  readonly stock_given: readonly number[];
  readonly request_helped: readonly number[];
}

export interface Relation {
  readonly partner: string;
  /** -100..100, with fractions (drift is exact); shown rounded. One way: my opinion of them. */
  readonly score: number;
  /** Wall clock ms of the last drift applied to `score`. */
  readonly scoredAt: number;
  /** The latest events that moved the score, newest last. */
  readonly ledger: readonly ScoreEvent[];
  /** What I asked of them and have no answer to yet (at most 3). */
  readonly requests: readonly OpenRequest[];
  /** Wall clock ms of their last hit on me; null before any. */
  readonly lastHurt: number | null;
  /** The score points their hits and kills took from them that are not settled yet. */
  readonly grudge: number;
  /** Wall clock ms of their latest hits, oldest first, pruned to the count window when written. */
  readonly hitTimes: readonly number[];
  /** Wall clock ms I last struck them first; null when I have not. */
  readonly struckAt: number | null;
  /** The times of the repeatable events (a trade, a gift, a help, the two costs of asking) of this partner, pruned to the repeat window when written. */
  readonly repeats: Repeats;
  readonly facts: RelationFacts;
  /** Open trades plus the last 3 ended ones. */
  readonly trades: readonly Trade[];
  readonly saidHas: readonly SaidItem[];
  readonly saidNeeds: readonly SaidItem[];
  readonly lastDealt: number;
  /** Wall ms the last talk with them ended, in which each side said a line; null before any. Ask `acquaintance` (record.ts), not this. */
  readonly talkedAt: number | null;
}

/** What of my side is already given, and why a due give waits (null: it is not waiting). */
export interface GiveProgress {
  readonly given: readonly ItemCount[];
  readonly waits: "partner_away" | "retake" | null;
  /** The opening distance a failed give waits for (`persona.settings.conversation.openingDistance`); null: the give walks to them, so seeing them is enough. */
  readonly nearWithin: number | null;
  /** The situation that holds my give back, as the partner told it (`is sheltering until day`). */
  readonly busy?: string;
}

/** Trade times are set in minutes. */
export const MINUTE_MS = 60_000;

/**
 * The two clocks of the trade ledgers, read together (monotonic-clock.ts header): `now` is monotonic and times the
 * windows and waits (never leaves the process); `wallNow` is wall time and goes into a trade, the book and the score,
 * or is compared with such a time. The two are never compared with each other.
 */
export interface Clocks {
  readonly now: number;
  readonly wallNow: number;
}

export interface TradeSettings {
  readonly payBackMinutes: number;
  readonly startMinutes: number;
  readonly handoffDistance: number;
  readonly offersForgetMinutes: number;
  readonly maxOpenTrades: number;
  /** A partner counts for trading only when seen and at most this many blocks away (Manhattan). */
  readonly tradeReach: number;
}

/** Journal row for a trade's step (read by the monitor). */
export interface TradeEvent {
  readonly kind: "trade";
  readonly event: "proposed" | "agreed" | "gave" | "received" | "done" | "broken" | "cancelled";
  readonly partner: string;
  readonly tradeId: string;
  readonly give: readonly ItemCount[];
  readonly get: readonly ItemCount[];
  readonly first: "me" | "them";
  readonly note: string;
  /** The partner's place as its lines told it, when it was held at the event (task 8b; the monitor reads it). */
  readonly place?: Position;
}

/** Journal row for an event that moved a score (read by the monitor). */
export interface RelationEvent {
  readonly kind: "relation";
  readonly event: "scored";
  readonly partner: string;
  readonly scoreKind: ScoreKind;
  readonly delta: number;
  readonly score: number;
  readonly why: string;
  /** For a hit or a kill: how many of theirs lie inside the count window. */
  readonly hits?: number;
  /** For a hit, a kill or a settled grudge: the unsettled points after it. */
  readonly grudge?: number;
}
