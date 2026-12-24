// The two costs of asking (spec 2026-12-23-relation-score-range section 9): an order the character followed, and a stock gift it made. Each is a score event of its partner; the number returned is the change it makes.
import { carried, type Stacks } from "../gathering/stacks.ts";
import { isTrusted } from "../order-consent.ts";
import type { Persona } from "../persona.ts";
import type { RelationBook } from "./book.ts";
import { newRelation } from "./record.ts";
import { drifted, newScoredRows, withScoreEvent } from "./score.ts";
import type { Relation, RelationEvent, Scoring, ScoreInput } from "./types.ts";

export interface AskingCostDeps {
  readonly book: RelationBook;
  readonly persona: Persona;
  /** Takes one journal row of the score change a cost made. */
  readonly journal: (row: RelationEvent) => void;
  readonly clock: { now(): number };
  /** Logs a failed write of a cost; optional, a test may leave it out. */
  readonly log?: (line: string) => void;
  /** The trade ids a stock gift already charged: one gift is charged once, however many of its hand-overs follow. */
  readonly chargedTrades: Set<string>;
}

/** The score change `input` makes to `r` at `now`, as the score the character shows: 0 when it makes no write. */
export function chargeOf(r: Relation, input: ScoreInput, now: number, s: Scoring): number {
  const next = withScoreEvent(r, input, now, s);
  return next === r ? 0 : Math.round(next.score - drifted(r, now, s.temperament).score) || 0;
}

/** Per book, the record each queued cost will leave, by partner (lowercase, as the book keys): a cost taken before the last write lands is charged on it. */
const queued = new WeakMap<RelationBook, Map<string, Relation>>();

/**
 * Charges one cost to `partner`: the number is the score change it makes on the record the book will hold once its queued
 * writes land, and the write and its journal rows follow through the book's queue (asynchronous, as every book update is).
 * A partner the character trusts (its authority or its trusted list) is never charged: 0, no write, no row. A cost that
 * cannot be scored (a stock share not finite) is 0 too, with no write.
 */
function charge(deps: AskingCostDeps, partner: string, input: ScoreInput): number {
  if (isTrusted(deps.persona, partner)) return 0;
  const now = deps.clock.now();
  const s = deps.book.scoring;
  const key = partner.toLowerCase();
  const ahead = queued.get(deps.book) ?? new Map<string, Relation>();
  queued.set(deps.book, ahead);
  const prev = ahead.get(key) ?? deps.book.get(partner) ?? newRelation(partner, now, s.temperament.defaultOpinion);
  const next = withScoreEvent(prev, input, now, s);
  if (next === prev) return 0;
  const number = chargeOf(prev, input, now, s);
  ahead.set(key, next);
  let rows: RelationEvent[] = [];
  void deps.book
    .update(partner, (r) => {
      const written = withScoreEvent(r, input, now, s);
      rows = newScoredRows(r, written);
      return written;
    })
    .then(() => {
      for (const row of rows) deps.journal(row);
    })
    .catch((error: unknown) => deps.log?.(`could not note a cost of asking from ${partner}: ${String(error)}`))
    .finally(() => {
      if (ahead.get(key) === next) ahead.delete(key);
    });
  return number;
}

/** The character followed an order from `speaker`: the cost of that order (-2 by default, repeats fade it). */
export function orderTaken(deps: AskingCostDeps, speaker: string): number {
  return charge(deps, speaker, { kind: "order_followed", why: "they gave you an order" });
}

/**
 * The share of the stock a gift of `count` of `item` takes (0..1): the gift's part of what the character held of it before,
 * with what it fetched for the gift (`gained`) left out of that stock. When no held stock is left (the gift is all fetched
 * goods, or none was held), the share is the whole gift (1): callers charge only the goods the bag held before.
 */
export function stockShare(before: Stacks, gained: (item: string) => number, item: string, count: number): number {
  return count / Math.max(count, carried(before, item) - Math.max(0, gained(item)));
}

/**
 * The character gave stock to `partner`: the cost by `share` of the stock it gave (0..1), `what` named in the journal.
 * A gift with a `tradeId` is charged once: a second charge of the same trade returns 0 and writes nothing.
 */
export function stockGiven(deps: AskingCostDeps, partner: string, share: number, what: string, tradeId?: string): number {
  if (tradeId !== undefined) {
    if (deps.chargedTrades.has(tradeId)) return 0;
    deps.chargedTrades.add(tradeId);
  }
  return charge(deps, partner, { kind: "stock_given", share, why: `you gave ${what}`, ...(tradeId !== undefined && { tradeId }) });
}
