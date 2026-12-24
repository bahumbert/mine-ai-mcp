// What an ended trade does to the partner's score: the event it makes, and the record change that stores the end and scores it as one.
import type { RelationBook } from "./book.ts";
import { sideText } from "./items.ts";
import { stackSizeOf } from "./item-ids.ts";
import { heldWindow, withEndedTrade } from "./record.ts";
import { newScoredRows, withScoreEvent } from "./score.ts";
import type { Relation, RelationEvent, ScoreInput, Scoring, Trade } from "./types.ts";

/** What the partner gave that no trade took, per item kind (the earlier ledger's read). */
export type KeptCount = (item: string) => number;
const noKept: KeptCount = () => 0;

/** "2 of 3 bread": what of their side has not come in. */
function owedText(t: Trade): string {
  return t.get.map((w) => ({ item: w.item, count: w.count, left: w.count - (t.received.find((r) => r.item === w.item)?.count ?? 0) }))
    .filter((w) => w.left > 0).map((w) => `${w.left} of ${w.count} ${w.item}`).join(", ");
}

/**
 * A kind of gear the status lists as one the bot has no use for one more of (gear-rank `outclassedHeld`): `asGood` counts the pieces
 * as good as it, the piece itself included; null from an older runtime that lists names only.
 */
export interface OutclassedKind {
  readonly item: string;
  readonly betterHeld: boolean;
  readonly asGood: number | null;
}

/**
 * A gift of `total` pieces of a listed kind (all the giver handed over, the surplus kept included) is no use when a better one is
 * held, or when the pieces held as good, less those `total`, are two or more.
 */
function noUseForMore(kind: OutclassedKind, total: number): boolean {
  return kind.asGood === null || kind.betterHeld || kind.asGood - total >= 2;
}

/**
 * Why a done gift to me does not score, or null when it does (spec section 8): a stackable kind needs a full stack of what the trade
 * received plus what the partner gave that no trade took; a tool, weapon or armour piece is no use when `outclassed` lists its kind
 * with no use for one more (`noUseForMore`); any other kind counts. One kind that counts is enough.
 */
export function uncountedGift(trade: Trade, outclassed: readonly OutclassedKind[], kept: KeptCount): string | null {
  if (trade.give.length > 0 || trade.get.length === 0) return null;
  const parts: string[] = [];
  for (const { item } of trade.get) {
    const received = trade.received.find((r) => r.item === item)?.count ?? 0;
    const total = received + kept(item);
    const size = stackSizeOf(item);
    if (size !== null && size > 1) {
      if (total >= size) return null;
      parts.push(`${total} ${item} is not a full stack of ${size}`);
    } else {
      const kind = outclassed.find((k) => k.item === item);
      if (kind === undefined || !noUseForMore(kind, total)) return null;
      parts.push(`no use for one more ${item}`);
    }
  }
  return `not scored: ${parts.join(", ")}`;
}

function doneScore(before: Trade | undefined, trade: Trade, outclassed: readonly OutclassedKind[], kept: KeptCount): ScoreInput | null {
  if (trade.get.length === 0) return null;
  if (trade.give.length === 0) return uncountedGift(trade, outclassed, kept) === null ? { kind: "gift_received", why: `gave you ${sideText(trade.get)}` } : null;
  const paid = `paid ${sideText(trade.get)} for your ${sideText(trade.give)}`;
  if (trade.late && before?.state === "broken" && before.brokenBy === "them") return { kind: "kept_late", why: `${paid}, late`, tradeId: trade.id };
  return { kind: "trade_done", why: paid };
}

/** The event an end state makes, given the entry the record already held for the trade; null when it makes none or was seen before (same state, same side to blame). */
export function tradeEndScore(before: Trade | undefined, trade: Trade, outclassed: readonly OutclassedKind[] = [], kept: KeptCount = noKept): ScoreInput | null {
  if (before !== undefined && before.state === trade.state && before.brokenBy === trade.brokenBy) return null;
  if (trade.state === "done") return doneScore(before, trade, outclassed, kept);
  if (trade.state === "broken" && trade.brokenBy === "them") return { kind: "promise_broken", why: `did not pay ${owedText(trade)}`, tradeId: trade.id };
  return null;
}

/** Stores the ended trade (counting its facts) and scores it, from the entry the record held: one pure change for one `book.update`. */
export function withTradeEnd(r: Relation, trade: Trade, now: number, s: Scoring, outclassed: readonly OutclassedKind[] = [], kept: KeptCount = noKept): Relation {
  const input = tradeEndScore(r.trades.find((t) => t.id === trade.id), trade, outclassed, kept);
  const ended = withEndedTrade(r, trade, heldWindow(now, s));
  return input === null ? ended : withScoreEvent(ended, input, now, s);
}

/** Saves the ended trade and its score in one write; the journal rows of the score events that write added (none when the trade scored nothing or its end was seen before). */
export async function scoreEndedTrade(book: RelationBook, trade: Trade, now: number, outclassed: readonly OutclassedKind[] = [], kept: KeptCount = noKept): Promise<RelationEvent[]> {
  let rows: RelationEvent[] = [];
  await book.update(trade.partner, (r) => {
    const next = withTradeEnd(r, trade, now, book.scoring, outclassed, kept);
    rows = newScoredRows(r, next);
    return next;
  });
  return rows;
}
