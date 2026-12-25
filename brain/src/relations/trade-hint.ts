// The facts of the goal's trade hint (spec 2026-12-24-wild-trade F4): what a bot wants from another bot, the acquaintances
// it could ask and what it knows of each, and what it could give. It states facts; the model chooses.
import { isListed } from "../conversation/state.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { OwedItem } from "./items.ts";
import { acquaintance, bandWords, saidList } from "./record.ts";
import { band, drifted } from "./score.ts";
import { offerFor, reachOf, type TradeAsks, type TradeWant } from "./trading.ts";
import { type ItemCount, MINUTE_MS, type Relation, type Scoring } from "./types.ts";

const ASKED_SHOWN = 3;
/** The newest things an acquaintance said it has that the hint repeats: the line is read at every goal call. */
const SAID_SHOWN = 3;

/** An acquaintance the hint names. `away` is null while out of view; `has` is empty when it said nothing lately. */
export interface AskedBot {
  readonly name: string;
  readonly opinion: string;
  readonly away: number | null;
  readonly talkedMinutes: number;
  /** The item ids of every thing it said it has within the window, before the cut to the shown three. */
  readonly said: readonly string[];
  readonly has: string;
}

export interface TradeHint {
  readonly wants: readonly TradeWant[];
  readonly ask: readonly AskedBot[];
  readonly offer: readonly ItemCount[];
}

/** The acquaintances that are bots of this brain (`isBot`: never with the chat mod) and listed online. */
export function acquaintancesOnline(records: readonly Relation[], snapshot: BotSnapshot, isBot: (name: string) => boolean): Relation[] {
  return records.filter((record) => acquaintance(record) && isBot(record.partner) && isListed(snapshot, record.partner));
}

/** The order acquaintances are named in: it shows an opinion, and no score decides who may be asked. */
function bestOpinionThenLatestTalk(a: { readonly record: Relation; readonly score: number }, b: { readonly record: Relation; readonly score: number }): number {
  return b.score - a.score || (b.record.talkedAt ?? 0) - (a.record.talkedAt ?? 0);
}

export interface TradeHintInput {
  readonly records: readonly Relation[];
  readonly snapshot: BotSnapshot;
  readonly wants: readonly TradeWant[];
  readonly asks: TradeAsks;
  readonly isBot: (name: string) => boolean;
  /** Monotonic, for the refusals. */
  readonly now: number;
  /** Wall time, for the records' times. */
  readonly wallNow: number;
  readonly scoring: Scoring;
  /** How long a thing an acquaintance said it has is still repeated. */
  readonly forgetMinutes: number;
  /** A house under construction's bill: never offered. */
  readonly bill: readonly string[];
  /** What agreed or held trades keep back: never offered again. */
  readonly owed: readonly OwedItem[];
}

/**
 * The hint's facts, or undefined with nothing wanted or nobody to ask. Up to three acquaintances who have not refused all
 * of it lately, the best opinion first, then the latest talk.
 */
export function tradeHint(input: TradeHintInput): TradeHint | undefined {
  const { snapshot, wants, asks, scoring, wallNow } = input;
  if (wants.length === 0) return undefined;
  const items = wants.map((want) => want.item);
  const asked = acquaintancesOnline(input.records, snapshot, input.isBot)
    .filter((record) => !asks.refused.isRefused(record.partner, items, input.now))
    .map((record) => ({ record, score: Math.round(drifted(record, wallNow, scoring.temperament).score) }))
    .sort(bestOpinionThenLatestTalk)
    .slice(0, ASKED_SHOWN);
  if (asked.length === 0) return undefined;
  return { wants, ask: asked.map(({ record, score }) => askedBot(record, score, input)), offer: offerFor(snapshot.inventory, items, input.bill, input.owed) };
}

/** What the hint says of one acquaintance. */
function askedBot(record: Relation, score: number, { snapshot, wallNow, scoring, forgetMinutes }: TradeHintInput): AskedBot {
  const name = snapshot.players.find((player) => player.username.toLowerCase() === record.partner.toLowerCase())?.username ?? record.partner;
  const said = record.saidHas.filter((entry) => wallNow - entry.at <= forgetMinutes * MINUTE_MS).sort((a, b) => b.at - a.at);
  return {
    name,
    opinion: bandWords(band(score, scoring.score.bands), name),
    away: reachOf(name, snapshot, 0).away,
    talkedMinutes: Math.max(0, Math.floor((wallNow - (record.talkedAt ?? wallNow)) / MINUTE_MS)),
    said: said.map((entry) => entry.item),
    has: saidList(said.slice(0, SAID_SHOWN)),
  };
}
