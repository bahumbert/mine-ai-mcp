// The checks a trade decision passes before it becomes a trade: ids, what I carry, limits, room for what I get.
import type { HeldStock } from "../gathering/chest-stock.ts";
import type { TradeDecision } from "../mind.ts";
import { carriedRows } from "../inventory-room.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { BoardOffer } from "./board.ts";
import { DEFAULT_STACK, stackSizeOf } from "./item-ids.ts";
import { carriedOf, type OwedItem } from "./items.ts";
import type { LentItem } from "./lent-stock.ts";
import { storedOf } from "./own-chests.ts";
import { isOpen } from "./trade.ts";
import { reachOf } from "./trading.ts";
import type { ItemCount, Trade } from "./types.ts";

/**
 * Whether a speaker counts as in reach (and how far, as `reachOf`): a bot of this brain seen at any distance does, or one
 * unseen whose told place is held (the trade is made where it stands, by a hand-off: task 3b and 8b of plan
 * 2026-12-24-wild-trade); anyone else only at most `reach` blocks away.
 */
export function reachedBy(name: string, snapshot: BotSnapshot, reach: number, agent: boolean, told: boolean): { readonly inReach: boolean; readonly away: number | null } {
  const { inReach, away } = reachOf(name, snapshot, reach);
  return { inReach: inReach || (agent && (away !== null || told)), away };
}

const MAX_SIDE_ENTRIES = 4;
const INVENTORY_SLOTS = 36;

export interface CheckInput {
  readonly decision: TradeDecision;
  readonly speaker: string;
  readonly snapshot: BotSnapshot;
  readonly trades: readonly Trade[];
  readonly maxOpenTrades: number;
  /** The speaker counts only when seen and at most this many blocks away (`relations.tradeReach`), unless it is an agent (`reachedBy`). */
  readonly reach: number;
  /** The speaker is a bot of this brain on the board, and the chat is not localized (`reachedBy`). */
  readonly agent: boolean;
  /** The speaker's place was told in its lines and is still held (task 8b): an agent counts in reach then, seen or not. */
  readonly told?: boolean;
  /** Items of my side the partner already took (a give outside a hand-off), per item: they count as carried. */
  readonly givenOutside?: ReadonlyMap<string, number>;
  /** Payments held for ended trades (`heldOwed`): kept from every partner but the one they came from, as the give itself keeps them. */
  readonly held?: readonly OwedItem[];
  /** What my unanswered offers to players name: a player pays on what was said, so a bot is not promised the same items. */
  readonly offered?: readonly OwedItem[];
  /** What my own near chests hold (`readOwnStock`): it can be promised, I fetch it before I hand over. */
  readonly stored?: readonly HeldStock[];
  /** What of those chests my loans hold back, per borrower: what they may still take, and what they took that no record shows yet. */
  readonly lent?: readonly LentItem[];
  /** What of my side of a trade is still to give (`GiveBook.leftOf`); absent: the whole side. */
  readonly leftOf?: (trade: Trade) => readonly ItemCount[] | null;
}

/**
 * What other trades I already promised and have not handed over, per item: what is still to give of each. Of the
 * speaker's own trade it is the whole side, since what they took of it counts as carried (`givenOutside`).
 */
function promisedOf(i: HoldsInput, item: string, except: string | undefined): number {
  return i.trades.filter((t) => t.id !== except && (t.state === "agreed" || t.state === "they_gave") && t.gaveAt === null)
    .flatMap((t) => (t.partner.toLowerCase() === i.speaker.toLowerCase() ? t.give : i.leftOf?.(t) ?? t.give))
    .filter((g) => g.item === item).reduce((sum, g) => sum + g.count, 0);
}

/** Of the entries of an item, those of every partner but the speaker: a count and whose they are. */
function othersOf(entries: readonly LentItem[], item: string, speaker: string): { readonly count: number; readonly partners: string } {
  const kept = entries.filter((h) => h.item === item && h.partner.toLowerCase() !== speaker.toLowerCase());
  return { count: kept.reduce((sum, h) => sum + h.count, 0), partners: [...new Set(kept.map((h) => h.partner))].join(", ") };
}

/** The inputs that say what I hold of an item for a deal with the speaker: the check's own, and the offer line's. */
export type HoldsInput = Pick<CheckInput, "speaker" | "trades" | "givenOutside" | "held" | "offered" | "stored" | "lent" | "leftOf"> & { readonly snapshot: Pick<BotSnapshot, "inventory"> };

/** My open trade with the speaker when it is a proposal I made that they have not answered: an accept or a propose replaces it. */
export function answeredWith(trades: readonly Trade[], speaker: string): Trade | undefined {
  const mine = trades.filter(isOpen).find((t) => t.partner.toLowerCase() === speaker.toLowerCase());
  return mine?.state === "proposed" ? mine : undefined;
}

/**
 * What I hold of one item for a deal with the speaker. `free` is what I may hand over now: carried, plus what the partner
 * took outside a hand-off and what my own near chests hold (`stored`), less what other trades promised, held payments,
 * what I offered a player and what I lent out of those chests; the one count of the decision check, of the offer line
 * (`offerLine`) and of what a chest ask may be lent, so they never disagree. `carried` includes `given`: what the partner
 * took outside a hand-off.
 */
export function holdsOf(i: HoldsInput, item: string, answered: Trade | undefined): { readonly carried: number; readonly given: number; readonly stored: number; readonly promised: number; readonly held: { readonly count: number; readonly partners: string }; readonly offered: { readonly count: number; readonly partners: string }; readonly lent: { readonly count: number; readonly partners: string }; readonly free: number } {
  const given = i.givenOutside?.get(item) ?? 0;
  const carried = carriedOf(i.snapshot.inventory, item) + given;
  const stored = storedOf(i.stored ?? [], item);
  const promised = promisedOf(i, item, answered?.id);
  const held = othersOf(i.held ?? [], item, i.speaker);
  const offered = othersOf(i.offered ?? [], item, i.speaker);
  const lent = othersOf(i.lent ?? [], item, "");
  return { carried, given, stored, promised, held, offered, lent, free: carried + stored - promised - held.count - offered.count - lent.count };
}

/** Why `give` is more than what is free for the speaker, in the words the model reads; null when every item of it is free. */
export function sideShortfall(i: HoldsInput, give: readonly ItemCount[], answered: Trade | undefined, accepting: boolean): string | null {
  for (const { item, count } of give) {
    const { carried, stored, promised, held, offered, lent, free } = holdsOf(i, item, answered);
    if (free < count) {
      // An accept cannot change the offer's terms, so the model is told what it may propose instead (a counter-offer).
      const hint = accepting && free > 0 ? `: you may propose ${free} instead` : "";
      const promisedPart = promised > 0 ? `, ${promised} of them promised in other trades` : "";
      const heldPart = held.count > 0 ? `, ${held.count} of them ${held.partners} handed over for a trade that ended, not given back` : "";
      const storedPart = stored > 0 ? ` and have ${stored} in your own chests near` : "";
      const offeredPart = offered.count > 0 ? `, ${offered.count} of them offered to ${offered.partners} and not answered yet` : "";
      const lentPart = lent.count > 0 ? `, ${lent.count} of them lent from your chest to ${lent.partners}` : "";
      return `you carry ${carried} ${item}${storedPart}${promisedPart}${heldPart}${offeredPart}${lentPart}, not ${count}${hint}`;
    }
  }
  return null;
}

/** New slots that `count` more of an item takes, after the room left on its carried stacks. */
function slotsFor(inventory: BotSnapshot["inventory"], { item, count }: ItemCount): number {
  const stack = stackSizeOf(item) ?? DEFAULT_STACK;
  const space = inventory.filter((s) => s.name === item).reduce((sum, s) => sum + Math.max(0, stack - s.count), 0);
  return Math.ceil(Math.max(0, count - space) / stack);
}

/**
 * The carried rows a give of `count` empties whole: its item's rows are taken from the largest down, and a row the give only
 * part-empties frees no slot (a give of 10 out of a row of 32 frees none).
 */
function slotsEmptiedBy(inventory: BotSnapshot["inventory"], item: string, count: number): number {
  let left = count;
  let emptied = 0;
  for (const { count: rowCount } of carriedRows(inventory).filter((stack) => stack.name === item).sort((a, b) => b.count - a.count)) {
    if (rowCount > left) break;
    left -= rowCount;
    emptied += 1;
  }
  return emptied;
}

/** Slots the inventory needs for what I fetch from my chests to give, then for what I get, against the free ones (plus those the give empties). */
function whatIsWrongWithRoom(i: CheckInput): string | null {
  const { inventory } = i.snapshot;
  const toFetch = i.decision.give.map(({ item, count }) => ({ item, count: Math.max(0, count - carriedOf(inventory, item) - (i.givenOutside?.get(item) ?? 0)) }));
  const fetchSlots = toFetch.reduce((sum, entry) => sum + slotsFor(inventory, entry), 0);
  const empty = INVENTORY_SLOTS - carriedRows(inventory).length;
  if (fetchSlots > empty) return `there is no room in your inventory to fetch what you give from your chest: it needs ${fetchSlots} free slots and you have ${empty}`;
  let freed = 0;
  for (const { item, count } of i.decision.give) freed += slotsEmptiedBy(inventory, item, count - (i.givenOutside?.get(item) ?? 0));
  const needed = i.decision.get.reduce((sum, entry) => sum + slotsFor(inventory, entry), 0);
  const free = empty + freed;
  return needed > free ? `there is no room in your inventory for what you get: it needs ${needed} free slots and you have ${free}` : null;
}

const unknownItem = (side: readonly ItemCount[]): string | undefined => side.find((e) => stackSizeOf(e.item) === null)?.item;

/** Null when a propose or accept can become a trade, else the reason, written for the model that sent it. */
export function checkTradeDecision(i: CheckInput): string | null {
  const { decision: d } = i;
  if (d.action === "decline" || d.action === "cancel") return null;
  const { inReach, away } = reachedBy(i.speaker, i.snapshot, i.reach, i.agent, i.told === true);
  if (!inReach) return `${i.speaker} is too far away to trade with (${away === null ? "out of sight" : `${away} blocks away`}): no trade from here; say they can come to you`;
  if (d.give.length > MAX_SIDE_ENTRIES || d.get.length > MAX_SIDE_ENTRIES) return `a side has at most ${MAX_SIDE_ENTRIES} entries`;
  const badId = unknownItem(d.give) ?? unknownItem(d.get);
  if (badId !== undefined) return `"${badId}" is not a Minecraft item id`;
  const open = i.trades.filter(isOpen);
  const mine = open.find((t) => t.partner.toLowerCase() === i.speaker.toLowerCase());
  // My own proposal to them is answered by an accept, and replaced by a propose; any later state blocks both.
  const answered = answeredWith(i.trades, i.speaker);
  if (mine !== undefined && answered === undefined) return `you already have a trade open with ${i.speaker} (${mine.state}): finish or cancel it first`;
  if (open.length - (answered === undefined ? 0 : 1) >= i.maxOpenTrades) return `you already have ${open.length} trades open, the most at once`;
  return sideShortfall(i, d.give, answered, d.action === "accept") ?? whatIsWrongWithRoom(i);
}

export interface ProposalState {
  readonly speaker: string;
  /** My open trade with them. */
  readonly mine: Trade | undefined;
  /** The id of my offer to them on the board; read for a bot partner only (a player has no board). */
  readonly ownOfferId: string | undefined;
  readonly local: boolean;
  readonly theirOffer: BoardOffer | undefined;
  /** When the line I answer was heard; absent when the caller does not know. */
  readonly heardAt: number | undefined;
  /** The id of their offer the model read, if any: an offer it read is answered, however late its post was stamped. */
  readonly seenOfferId: string | undefined;
}

/**
 * Null when a propose goes on (replacing my open proposal to them; a counter-offer when their offer stood when the line
 * was heard), else the log line saying why it is dropped: a trade past `proposed`, a proposal they already answered
 * (their accept leaves the board before my record follows), or their offer posted later (the two crossed: the older stands).
 */
export function whyProposalDropped(s: ProposalState): string | null {
  if (s.mine !== undefined && s.mine.state !== "proposed") return `trade: a proposal to ${s.speaker} ignored, ${s.mine.id} is still open`;
  if (s.mine !== undefined && s.local && s.ownOfferId !== s.mine.id) return `trade: a proposal to ${s.speaker} ignored, they already answered ${s.mine.id}`;
  const counter = s.theirOffer !== undefined && s.heardAt !== undefined && (s.theirOffer.postedAt <= s.heardAt || s.theirOffer.id === s.seenOfferId);
  return s.theirOffer !== undefined && !counter ? `trade: my proposal to ${s.speaker} dropped, their older proposal to me stands` : null;
}

/** What a replaced proposal's partner took outside the hand-off, less the earlier-ledger gives that return to the ledger when it ends: the replacing proposal starts with it. */
export function givesCarriedOver(taken: ReadonlyMap<string, number> | undefined, backToLedger: readonly ItemCount[] | undefined): [string, number][] {
  const back = new Map((backToLedger ?? []).map((e) => [e.item, e.count]));
  return [...taken ?? []].map(([item, count]): [string, number] => [item, count - (back.get(item) ?? 0)]).filter(([, count]) => count > 0);
}

/** What the model read when it decided on a line: when that line was heard, and the id of the speaker's offer on the board then. */
export interface DecisionSeen {
  readonly heardAt: number;
  readonly seenOfferId?: string;
  /** The line was routed act or later: the model took the speaker's request, which a gift to them answers. */
  readonly asked?: boolean;
  /** The line the model spoke with the decision: the terms are compared with its words (a log only). */
  readonly say?: string;
}

/**
 * A player's gift agreed and still to come: nothing of mine rides on it, so it holds back no order and no new trade of
 * theirs, and it is collected, never waited for. A bot of this brain hands over by itself (the board's trade).
 */
export function isAwaitedGift(t: Trade, local: (name: string) => boolean): boolean {
  return t.state === "agreed" && t.give.length === 0 && !local(t.partner);
}

/** A propose or accept whose terms give nothing and get something: a gift to me. */
export function isGiftToMe(d: TradeDecision): boolean {
  return (d.action === "accept" || d.action === "propose") && d.give.length === 0 && d.get.length > 0;
}

/** A gift asked for (spec 2026-11-07-gift-asked-for D1): the terms give and ask nothing back, the line was taken as a request, and the partner is no bot of this brain (those keep the board path). */
export function isAskedGift(deal: Pick<Trade, "give" | "get">, seen: DecisionSeen | undefined, local: boolean): boolean {
  return seen?.asked === true && !local && deal.give.length > 0 && deal.get.length === 0;
}

/** The terms' items the spoken line names with another number (`16 glass_pane` in the words, 1 in the terms), as log lines; empty when the words agree with the terms. */
export function termsDifferFromWords(say: string | undefined, terms: readonly ItemCount[]): string[] {
  if (say === undefined) return [];
  return terms.flatMap(({ item, count }) => {
    const spelled = item.replaceAll("_", "[_ ]");
    const named = [...say.matchAll(new RegExp(String.raw`(?<![\w.])(\d+)\s*(?:x\s*)?${spelled}s?(?![a-z_])`, "giu"))].map((m) => Number(m[1]));
    return named.filter((n) => n !== count).map((n) => `trade: terms differ from the words: ${item} ${count} in terms, ${n} in the line`);
  });
}
