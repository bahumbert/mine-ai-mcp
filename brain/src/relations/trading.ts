// The `trading` activity's code routine: go to a partner, ask for what the bot lacks, and judge the talk by what the
// trade controller recorded (spec 2026-10-21-trading-activity-design).
import type { Activity } from "../activities.ts";
import { ANSWERED_BY } from "../caring.ts";
import { monotonicClock, pickPartner, positionOf, socialise, type SocialiseDeps } from "../conversation/socialise.ts";
import { isListed, manhattan } from "../conversation/state.ts";
import { reachedBy } from "./checks.ts";
import { namesWord } from "../llm-mind.ts";
import type { OpenFacts } from "../conversation/controller.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import type { TradeController } from "./controller.ts";
import { minutesByPurpose, RECENT_MINUTES, type ActivityTime } from "../time-spent.ts";
import { itemsNamed, stackSizeOf } from "./item-ids.ts";
import { carriedOf, freeInventory, type OwedItem, sideText } from "./items.ts";
import { NO_STOCK, ownChestWith, readOwnStock, withStored, type OwnStock } from "./own-chests.ts";
import { AGREED_STATES, mergeCounts } from "./trade.ts";
import { type ItemCount, MINUTE_MS, type Relation, type SaidItem, type Trade } from "./types.ts";

// Clocks (monotonic-clock.ts): the ask memory below (needs, refusals, misses, fast failures) is a window kept in memory and
// takes monotonic readings (`now`). What is compared with a stored wall time takes the wall time (`wallNow`): a heard
// need's `said.at`, a trade's `endedAt`/`createdAt`, a talk's `endedAt`, the `spent()` step records of `tradingShare`.

/** A need, and a partner's refusal, are forgotten after this long. */
const ASK_MEMORY_MS = 10 * MINUTE_MS;
/** Two trading objectives that fail before any ask within this long pause trading for as long. */
const FAST_FAILURE_WINDOW_MS = 5 * MINUTE_MS;
const FAST_FAILURES_TO_PAUSE = 2;
const PAUSE_MS = 5 * MINUTE_MS;
const MAX_NEEDS = 3;
const MAX_OFFER_STACKS = 5;
/** A deliberate trading opening waits this long (real time) for the model, a conversation slot or its own talk to end. */
export const OPENING_WAIT_MS = 45_000;

type Inventory = BotSnapshot["inventory"];

/** Item ids named in the text, else `needs`. */
export function wantedItems(objective: string, needs: readonly string[]): string[] {
  const found = itemsNamed(objective);
  return found.length > 0 ? found : [...needs];
}

/** The families she keeps one of: her weapons, her bow's supplies and her armour. */
const KEPT_FAMILIES: ReadonlySet<string> = new Set([...ANSWERED_BY.weapon, ...ANSWERED_BY.ranged, ...ANSWERED_BY.armour_unworn]);

/** The bag without one item of each family she keeps: what she can give away and stay armed. */
function spare(inventory: Inventory): Inventory {
  const kept = new Set<string>();
  return inventory.map((stack) => {
    const keeps = (stack.families ?? []).filter((family) => KEPT_FAMILIES.has(family) && !kept.has(family));
    if (keeps.length === 0 || stack.count === 0) return stack;
    for (const family of keeps) kept.add(family);
    return { ...stack, count: stack.count - 1 };
  });
}

/** What any offer may hold: the free bag (not what agreed or held trades keep back, `owed`) without what {@link spare} keeps. */
const givable = (inventory: Inventory, owed: readonly OwedItem[]): Inventory => spare(freeInventory(inventory, owed));

/**
 * Up to five of the items it has most of free, each named once, that are neither what the bot asks for (`wanted`) nor in a house's bill: the
 * bill's items stay in the bags for the house. The needs' counts, the bill and what is `owed` are the bot's own state,
 * the same with any partner, a player too (only the chat mod's bot, `localizedChat`, keeps no bill). Her last weapon
 * and armour of each family are in no offer.
 */
export function offerFor(inventory: Inventory, wanted: readonly string[], bill: readonly string[] = [], owed: readonly OwedItem[] = []): ItemCount[] {
  const free = givable(inventory, owed)
    .filter((stack) => stack.count > 0 && !wanted.includes(stack.name) && !bill.includes(stack.name))
    .map((stack) => ({ item: stack.name, count: stack.count }));
  return mergeCounts([], free).sort((a, b) => b.count - a.count).slice(0, MAX_OFFER_STACKS);
}

/** A material of the bot's house that trading is worth it for (`trade-worth.ts`): the count it wants to carry, and why. */
export interface HouseNeed extends ItemCount {
  readonly reason: string;
}

/** An item the bot wants from another bot: how many are still missing, and why it would rather trade for it. */
export interface TradeWant extends ItemCount {
  readonly reason: string;
}

/** A need as kept: since when (monotonic), and, while only a step hint has named it, why it is worth a trade. */
interface KeptNeed extends ItemCount {
  readonly at: number;
  readonly reason?: string;
}

/** The items the bot could not get, or a step hint named, each with the count it wants to carry, for a few minutes; and its house's. */
class Needs {
  private items: readonly KeptNeed[] = [];
  private house: readonly HouseNeed[] = [];

  /** The house's materials worth a trade, replaced at each goal draw (none with the chat mod or with nobody to name). */
  setHouse(needs: readonly HouseNeed[]): void {
    this.house = [...needs];
  }

  /**
   * What it wants from another bot, at most {@link MAX_NEEDS}: the failed needs, then the house's. A failed item the house
   * wants more of takes the larger count.
   */
  wanted(now: number, inventory: Inventory): TradeWant[] {
    const failed = this.current(now, inventory);
    const wantOf = (item: string, count: number, reason: string): TradeWant => ({ item, count: count - carriedOf(inventory, item), reason });
    const own = failed.map((item) => wantOf(item, Math.max(...[...this.items, ...this.house].filter((need) => need.item === item).map((need) => need.count)), this.hintOf(item) ?? "you could not get it"));
    const house = this.house.filter((need) => !failed.includes(need.item) && carriedOf(inventory, need.item) < need.count).map((need) => wantOf(need.item, need.count, need.reason));
    return [...own, ...house].slice(0, MAX_NEEDS);
  }

  /** Why a step hint named `item`, or undefined: it could not be got, or is not wanted. */
  hintOf(item: string): string | undefined {
    return this.items.find((need) => need.item === item)?.reason;
  }

  set(items: readonly ItemCount[], now: number): void {
    this.items = items.map(({ item, count }) => {
      const reason = this.hintOf(item);
      return { item, count, at: now, ...(reason !== undefined && { reason }) };
    });
  }

  /**
   * A hinted item is wanted, named first; a larger count already wanted of it stays, one that could not be got stays so,
   * and the other needs keep their counts and their time.
   */
  join(need: HouseNeed, now: number): void {
    const kept = this.items.find((other) => other.item === need.item);
    const untried = kept === undefined || kept.reason !== undefined;
    const joined = { item: need.item, count: Math.max(need.count, kept?.count ?? 0), at: now, ...(untried && { reason: need.reason }) };
    this.items = [joined, ...this.items.filter((other) => other !== kept)];
  }

  /** The bot sets out to get these: from here, one still missing is one it could not get. */
  tried(items: readonly string[]): void {
    this.items = this.items.map(({ item, count, at, reason }) => ({ item, count, at, ...(reason !== undefined && !items.includes(item) && { reason }) }));
  }

  /** The items still wanted: fewer carried than the count needed. */
  current(now: number, inventory: Inventory): string[] {
    this.items = this.items.filter((need) => now - need.at <= ASK_MEMORY_MS && carriedOf(inventory, need.item) < need.count);
    return this.items.slice(0, MAX_NEEDS).map((need) => need.item);
  }

  /** The same items are set now, by name (a count that changes is the same need: a failed objective that wants what is already needed brings nothing new). */
  sameAs(items: readonly ItemCount[]): boolean {
    return items.length === this.items.length && items.every((need) => this.items.some((mine) => mine.item === need.item));
  }

  drop(item: string): void {
    this.items = this.items.filter((kept) => kept.item !== item);
  }
}

/** Who refused which item, per bot and for a few minutes only. */
class Refusals {
  private readonly at = new Map<string, number>();
  /** When an ask to that partner for those items was last missed (the talk ended before the bot could ask). */
  private readonly missedAt = new Map<string, number>();

  private key = (partner: string, item: string): string => `${partner.toLowerCase()}\u0000${item}`;

  add(partner: string, items: readonly string[], now: number): void {
    for (const item of items) this.at.set(this.key(partner, item), now);
  }

  /** The bot never got to ask: the first miss is noted, a second within the memory time is a refusal (a partner who always ends the talk first cannot loop the bot). */
  missed(partner: string, items: readonly string[], now: number): void {
    const key = this.key(partner, [...items].sort().join(","));
    if (now - (this.missedAt.get(key) ?? -Infinity) <= ASK_MEMORY_MS) this.add(partner, items, now);
    else this.missedAt.set(key, now);
  }

  /** That partner refused any item lately. */
  refusedAnything(partner: string, now: number): boolean {
    const prefix = this.key(partner, "");
    return [...this.at].some(([key, at]) => key.startsWith(prefix) && now - at <= ASK_MEMORY_MS);
  }

  /** Every item of the ask was refused by that partner lately. */
  isRefused(partner: string, items: readonly string[], now: number): boolean {
    return items.length > 0 && items.every((item) => now - (this.at.get(this.key(partner, item)) ?? -Infinity) <= ASK_MEMORY_MS);
  }
}

/** The items an ask to anyone got no yes for, each for a few minutes. */
class UnansweredAsks {
  private readonly at = new Map<string, number>();

  add(items: readonly string[], now: number): void {
    for (const item of items) this.at.set(item, now);
  }

  /** The items not asked in vain lately: those left to ask anyone for. */
  unasked(items: readonly string[], now: number): string[] {
    return items.filter((item) => now - (this.at.get(item) ?? -Infinity) > ASK_MEMORY_MS);
  }

  /** Every one of the items was asked in vain lately. */
  has(items: readonly string[], now: number): boolean {
    return this.unasked(items, now).length === 0;
  }
}

/** One bot's trade asks: what it needs, who said no and what nobody wanted to trade. In memory only, never shared between bots. */
export class TradeAsks {
  readonly needs = new Needs();
  readonly refused = new Refusals();
  readonly toAnyone = new UnansweredAsks();
  /** When the trading objectives that failed before any ask failed, within the window only. */
  private fastFailures: number[] = [];
  private pausedUntil = -Infinity;

  /**
   * An own objective failed: the items it was out to get, with the count each wanted to carry (`wanted`: item -> count),
   * that the bot carries fewer of, are what it could trade for; a different need ends the pause.
   */
  failed(wanted: ReadonlyMap<string, number>, inventory: Inventory, now: number): void {
    const missing = [...wanted].filter(([item]) => stackSizeOf(item) !== null).map(([item, count]) => ({ item, count })).filter((need) => carriedOf(inventory, need.item) < need.count);
    if (missing.length === 0) return;
    if (!this.needs.sameAs(missing)) this.resume();
    this.needs.set(missing, now);
  }

  /** An item a step hint named joins the needs, beside those still open; a new one ends the pause. */
  hinted(need: HouseNeed, inventory: Inventory, now: number): void {
    if (!this.needs.current(now, inventory).includes(need.item)) this.resume();
    this.needs.join(need, now);
  }

  /** A trading objective ended failed before any talk ("already carry", "nothing to trade for", "no one to trade with"): two within a few minutes pause trading. */
  failedFast(now: number): void {
    this.fastFailures = [...this.fastFailures.filter((at) => now - at <= FAST_FAILURE_WINDOW_MS), now];
    if (this.fastFailures.length >= FAST_FAILURES_TO_PAUSE) this.pausedUntil = now + PAUSE_MS;
  }

  /** Trading is not drawn: its objectives keep failing before any ask. */
  paused(now: number): boolean {
    return now < this.pausedUntil;
  }

  /** Ends the pause and forgets the fast failures: a new need, a trade proposed to the bot, a trading objective that reached the talk. */
  resume(): void {
    this.fastFailures = [];
    this.pausedUntil = -Infinity;
  }

  /** Removes a need that every one of the given partners refused. */
  dropRefused(partners: readonly string[], now: number): void {
    if (partners.length === 0) return;
    for (const item of this.needs.current(now, [])) {
      if (partners.every((partner) => this.refused.isRefused(partner, [item], now))) this.needs.drop(item);
    }
  }
}

/** Below this share of the window trading is forced into the draw while a need is set (spec pass line 40 %: forcing stops well before it). */
export const FORCED_SHARE = 0.25;
/** At or above this share of the window trading is not drawn at all. */
export const MAX_SHARE = 0.4;
/** Neither limit applies before the window is this long: one early trade is not 100 %. */
export const MIN_SHARE_WINDOW_MINUTES = 10;

export interface TradingShare {
  /** Trading minutes over the window, 0 to 1. */
  readonly share: number;
  readonly windowMinutes: number;
}

/**
 * The share of the agent's wall-clock time since it started (at most the last hour) that went to trading steps. Steps
 * cover only part of the run (model calls between them are no step), so the share is taken against the clock, not
 * against step time. A step that began before the window counts its part inside; records from before `startedAt` (a
 * restart) fall outside it.
 */
export function tradingShare(times: readonly ActivityTime[], now: number, startedAt: number): TradingShare {
  const windowMinutes = Math.min(RECENT_MINUTES, Math.max(0, now - startedAt) / MINUTE_MS);
  if (windowMinutes <= 0) return { share: 0, windowMinutes: 0 };
  const minutes = minutesByPurpose(times, now - windowMinutes * MINUTE_MS).find((total) => total.activity === "trading")?.minutes ?? 0;
  return { share: Math.min(1, minutes / windowMinutes), windowMinutes };
}

const limitApplies = (share: TradingShare | undefined): share is TradingShare => share !== undefined && share.windowMinutes >= MIN_SHARE_WINDOW_MINUTES;

/** What a partner said it needs, that the bot carries: an item it could offer. */
export interface HeardNeed {
  readonly partner: string;
  readonly item: string;
  /** How many the bot carries now. */
  readonly carried: number;
  readonly saidAt: number;
}

/** A trade done with the partner gave that item after it was said: the need is met. */
const metSince = (record: Relation, said: SaidItem): boolean => record.trades.some((trade) => trade.state === "done" && (trade.endedAt ?? trade.createdAt) >= said.at && trade.give.some((side) => side.item === said.item));

/**
 * What partners said they need (their relation records) and the bot carries, newest first. The record ages said items
 * only on the next gist write, so the window is applied here. `only.asks` leaves out an offer the partner refused
 * lately; `only.partners` (omitted: every record) the records of anyone not in that list. `clocks.wallNow` ages a said
 * item (a wall time of the record), `clocks.now` (monotonic) the refusals; the two are never compared.
 */
export function heardNeeds(relations: readonly Relation[], inventory: Inventory, clocks: { readonly now: number; readonly wallNow: number }, forgetMinutes: number, only: { readonly asks?: TradeAsks; readonly partners?: readonly string[]; readonly owed?: readonly OwedItem[] } = {}): HeardNeed[] {
  const wanted = only.partners?.map((partner) => partner.toLowerCase());
  const free = givable(inventory, only.owed ?? []);
  return relations
    .filter((record) => wanted === undefined || wanted.includes(record.partner.toLowerCase()))
    .flatMap((record) => record.saidNeeds
      .filter((said) => clocks.wallNow - said.at <= forgetMinutes * MINUTE_MS && carriedOf(free, said.item) >= 1 && !metSince(record, said) && only.asks?.refused.isRefused(record.partner, [said.item], clocks.now) !== true)
      .map((said) => ({ partner: record.partner, item: said.item, carried: carriedOf(inventory, said.item), saidAt: said.at })))
    .sort((a, b) => b.saidAt - a.saidAt);
}

/** The two activities drawn, with trading as the second when there is something to trade for (an own need, or `heardCount` needs heard from partners in reach), it can be done and it has not had its share of the time yet. */
export function withTrading(drawn: readonly Activity[], available: readonly Activity[], needs: readonly string[], share?: TradingShare, heardCount = 0): Activity[] {
  if ((needs.length === 0 && heardCount === 0) || !available.includes("trading") || drawn[0] === "trading" || (limitApplies(share) && share.share >= FORCED_SHARE)) return [...drawn];
  return drawn[0] === undefined ? ["trading"] : [drawn[0], "trading"];
}

/** Whether the partner is seen and at most `reach` blocks away (Manhattan), and how far in whole blocks, rounded up (null = not seen, so out of reach). */
export function reachOf(name: string, snapshot: BotSnapshot, reach: number): { readonly inReach: boolean; readonly away: number | null } {
  const position = positionOf(snapshot, name);
  if (position === null) return { inReach: false, away: null };
  // Positions are fractional: the model reads "42 blocks away", and a whole reach compares the same rounded up.
  const away = Math.ceil(manhattan(snapshot.position, position));
  return { inReach: away <= reach, away };
}

/** Which partners are reached at any distance (`AgentRelations.reachesAnyDistance`), and which are acquaintances. */
export interface FarBots {
  anyDistance(name: string): boolean;
  knows(name: string): boolean;
  /** The bot's place was told in its line and held (task 8b): it is reached at any distance with that place. */
  told(name: string): boolean;
}

/**
 * The partners that can be asked now, in order (the caller leaves itself out of `partners`): those in reach
 * ({@link reachedBy}: seen within `reach`, one of `bots` reached at any distance wherever it is seen), and such a bot out
 * of view that is an acquaintance listed online (asked from where the bot stands), or a bot whose place it told
 * (`bots.told`: the place it said it is, reached from where Ayla stands).
 */
export function partnersInReach(partners: readonly string[], snapshot: BotSnapshot, reach: number, bots?: FarBots): string[] {
  return partners.filter((partner) => {
    const anyDistance = bots?.anyDistance(partner) === true;
    return reachedBy(partner, snapshot, reach, anyDistance, bots?.told(partner) === true).inReach || (anyDistance && isListed(snapshot, partner) && bots.knows(partner));
  });
}

/** The partners that did not refuse any trade lately. */
export function tradingPartners(partners: readonly string[], asks: TradeAsks, now: number): string[] {
  return partners.filter((partner) => !asks.refused.refusedAnything(partner, now));
}

/**
 * The goal tier's activities without `trading` while no partner is within reach, every partner in reach refused lately
 * (it would only fail "no one to trade with"), its objectives keep failing before any ask, or trading has taken
 * {@link MAX_SHARE} of the time. `inReach` (omitted: every partner) is {@link partnersInReach} of `partners`.
 */
export function withoutRefusedTrading(available: readonly Activity[], partners: readonly string[], asks: TradeAsks, now: number, share?: TradingShare, inReach: readonly string[] = partners): Activity[] {
  const hopeless = asks.paused(now) || (partners.length > 0 && tradingPartners(inReach, asks, now).length === 0) || (limitApplies(share) && share.share >= MAX_SHARE);
  return hopeless ? available.filter((activity) => activity !== "trading") : [...available];
}

/** The goal tier's trade-needs fact: what is needed, the partners not yet refused for it, and what can be offered (not the house's `bill`). */
export function tradeNeedsFacts(needs: readonly string[], partners: readonly string[], asks: TradeAsks, inventory: Inventory, now: number, bill: readonly string[] = [], owed: readonly OwedItem[] = []): { items: string[]; partners: string[]; offer: ItemCount[] } {
  return { items: [...needs], partners: partners.filter((partner) => !asks.refused.isRefused(partner, needs, now)), offer: offerFor(inventory, needs, bill, owed) };
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The partners in reach, the needs partners said, a house under construction's bill, and what trades keep back. */
export interface TradeReach {
  readonly inReach: readonly string[];
  readonly heard: readonly HeardNeed[];
  readonly bill?: readonly string[];
  readonly owed?: readonly OwedItem[];
  /** Its own chests, whose items are its own too. */
  readonly stock?: OwnStock;
  /** The partners this objective already asked and was turned down by: the objective's second ask goes on to the others. */
  readonly turnedDown?: readonly string[];
}

/**
 * An offer of what a partner in reach said it needs: to the partner the objective names, else to the newest heard need's
 * partner; null when none applies. An item in the house's `bill` is kept for the house, unless the objective names it.
 */
function offerPlan(objective: string, partners: readonly string[], asks: TradeAsks, snapshot: BotSnapshot, now: number, { inReach, heard, bill = [], owed = [] }: TradeReach): { readonly want: never[]; readonly partner: string; readonly offer: string[] } | { readonly failed: string } | null {
  const asked = wantedItems(objective, []);
  const offers = heard.filter((need) => carriedOf(givable(snapshot.inventory, owed), need.item) >= 1 && !asks.refused.isRefused(need.partner, [need.item], now) && (!bill.includes(need.item) || asked.includes(need.item)));
  const named = partners.find((partner) => namesWord(objective, partner));
  const pick = named === undefined ? offers.find((need) => inReach.some((partner) => sameName(partner, need.partner))) : offers.find((need) => sameName(need.partner, named));
  if (pick === undefined) return null;
  if (named !== undefined && !inReach.includes(named)) return { failed: `${named} is too far away to trade with` };
  return { want: [], partner: inReach.find((partner) => sameName(partner, pick.partner)) ?? pick.partner, offer: [pick.item] };
}

/** The items an objective names to ask for: those still short of their need, and those it carries none of. An item it carries is what it offers. */
function askedFor(mentioned: readonly string[], needs: readonly string[], inventory: Inventory): string[] {
  return mentioned.filter((item) => needs.includes(item) || carriedOf(inventory, item) === 0);
}

/** The items an objective names when it carries every one of them and nothing is needed: there is nothing to ask for. Empty otherwise. */
export function carriedNames(objective: string, needs: readonly string[], inventory: Inventory): string[] {
  const mentioned = wantedItems(objective, []);
  return needs.length === 0 && mentioned.length > 0 && askedFor(mentioned, needs, inventory).length === 0 ? mentioned : [];
}

/** What a trading objective asks anyone for: the items it names to ask for, else all it wants (`Needs.wanted`); empty with neither. */
export function anyoneWant(objective: string, wanted: readonly string[], inventory: Inventory): string[] {
  const named = askedFor(wantedItems(objective, []), wanted, inventory);
  return named.length > 0 ? named : [...wanted];
}

/**
 * What a trading objective sets out to do: the items it asks for and the partner to ask (with nothing to ask for and a
 * partner's `heard` need the bot carries: the item to offer that partner), or why it cannot. `reach` is the partners in
 * reach (omitted: every partner) or a {@link TradeReach}. Only `inReach` partners are asked; an objective naming one who
 * is not fails, whoever else is near. An objective naming partners asks only those: when each refused the wanted items
 * the plan fails naming them, and no other partner is picked.
 */
export function tradePlan(objective: string, needs: readonly string[], partners: readonly string[], asks: TradeAsks, snapshot: BotSnapshot, now: number, reach: readonly string[] | TradeReach = partners): { readonly want: string[]; readonly partner: string; readonly offer?: string[] } | { readonly failed: string } {
  const around: TradeReach = Array.isArray(reach) ? { inReach: reach as readonly string[], heard: [] } : reach as TradeReach;
  const { inReach, stock = NO_STOCK } = around;
  const mentioned = wantedItems(objective, []);
  // An item the objective names that it carries, or has in its own chest, is what it offers, not what it asks for; a need
  // still short of its count is asked for even when carried.
  const inChest = mentioned.filter((item) => !needs.includes(item) && carriedOf(snapshot.inventory, item) === 0 && ownChestWith(stock, item) !== null);
  const named = askedFor(mentioned, needs, snapshot.inventory).filter((item) => !inChest.includes(item));
  // Nothing to ask for: a partner who said it needs what the bot has near is offered it (even when the objective names that item).
  if (needs.length === 0 && named.length === 0) {
    const offer = offerPlan(objective, partners, asks, { ...snapshot, inventory: withStored(snapshot.inventory, stock.near) }, now, around);
    if (offer !== null) return offer;
  }
  // Every item it names is already its own: that is the offer, and it asks for the needs.
  if (mentioned.length > 0 && named.length === 0 && needs.length === 0) {
    const held = inChest.map((item) => `${item} (${ownChestWith(stock, item)}: get_items takes it)`);
    return { failed: held.length > 0 ? `already have ${held.join(", ")}` : `already carry ${mentioned.join(", ")}` };
  }
  const want = named.length > 0 ? named : [...needs];
  if (want.length === 0) return { failed: "nothing to trade for" };
  const tooFar = partners.find((partner) => namesWord(objective, partner) && !inReach.includes(partner));
  if (tooFar !== undefined) return { failed: `${tooFar} is too far away to trade with` };
  if (partners.length > 0 && inReach.length === 0) return { failed: `no one within reach to trade ${want.join(", ")} with` };
  // A partner the objective names is the only one asked: when each of them refused, the plan fails and says so, it does not ask another.
  // One the objective already asked and was turned down by is not held: its second ask goes on to the others.
  const namedPartners = inReach.filter((partner) => namesWord(objective, partner) && !(around.turnedDown ?? []).includes(partner));
  if (namedPartners.length > 0) {
    const eligibleNamed = namedPartners.filter((partner) => !asks.refused.isRefused(partner, want, now));
    if (eligibleNamed.length === 0) return { failed: `${namedPartners.join(" and ")} did not trade ${want.join(", ")} lately; ask someone else, or get the items yourself` };
  }
  const eligible = (namedPartners.length > 0 ? namedPartners : inReach).filter((partner) => !asks.refused.isRefused(partner, want, now));
  const partner = eligible.length === 0 ? null : pickPartner(objective, eligible, snapshot);
  return partner === null ? { failed: `no one to trade ${want.join(", ")} with` } : { want, partner };
}

/** {@link TradeReach} with what it wants once its house's materials are counted (`Needs.wanted`), and who is a bot of this brain. */
export interface HouseReach extends TradeReach {
  readonly wanted: readonly string[];
  readonly isBot: (name: string) => boolean;
}

/**
 * {@link tradePlan} with the house's materials beside the failed needs, for a bot of this brain only. A player gets the
 * plain plan, and so does an offer, unless the objective names a house material the offer would not hand over.
 */
export function houseTradePlan(objective: string, needs: readonly string[], partners: readonly string[], asks: TradeAsks, snapshot: BotSnapshot, now: number, reach: HouseReach): ReturnType<typeof tradePlan> {
  const { wanted, isBot } = reach;
  const plain = tradePlan(objective, needs, partners, asks, snapshot, now, reach);
  const house = wanted.filter((item) => !needs.includes(item));
  // An objective that names a player is a player's trade, whatever it asks for.
  if (house.length === 0 || partners.some((partner) => namesWord(objective, partner) && !isBot(partner))) return plain;
  if (!("failed" in plain)) {
    const { offer } = plain;
    if (offer === undefined ? !isBot(plain.partner) : wantedItems(objective, []).every((item) => !house.includes(item) || offer.includes(item))) return plain;
  }
  const inReach = reach.inReach.filter(isBot);
  if (inReach.length === 0) return plain;
  const asked = tradePlan(objective, wanted, partners, asks, snapshot, now, { ...reach, inReach, heard: [] });
  return "failed" in asked && !("failed" in plain) ? plain : asked;
}

export interface TradeRoutineDeps extends Omit<SocialiseDeps, "openFacts"> {
  /** The objective's start as a monotonic reading (`since` is its wall time): the ask stamps of the conversation controller are monotonic. */
  readonly sinceMonotonic: number;
  /** Wall milliseconds (default `Date.now`): the start of the second talk, compared with a talk's wall `endedAt`. `clock.now` stays monotonic. */
  readonly wallNow?: () => number;
  readonly want: readonly string[];
  /** With no `want`: the items a partner said it needs, offered instead of the bag. */
  readonly offer?: readonly string[];
  /** The items the offer leaves out (`offerFor`): a house under construction's bill, and the needs still open. */
  readonly bill?: readonly string[];
  /** The exact swap it was sent to propose, told to the lines it says. */
  readonly terms?: Pick<Trade, "give" | "get">;
  readonly asks: TradeAsks;
  readonly trades: Pick<TradeController, "tradeOfAskWith" | "owed">;
  readonly openFacts: Omit<OpenFacts, "snapshot" | "intent">;
  /** After the partner said no or did not answer: what comes of asking others. Absent: the partner's end stands. */
  readonly afterNo?: (no: TurnedDown) => Promise<SkillResult>;
}

/** The end of an ask its partner turned down or did not answer. */
export type TurnedDown = Extract<SkillResult, { readonly status: "failed" }>;

/** One ask's end; `no` is that end again when the partner turned it down or did not answer. */
interface Asked {
  readonly result: SkillResult;
  readonly no?: TurnedDown;
}

/** A trade the partner turned down or let fall apart: a no, whether or not the ask was heard by the code. */
export const DECLINED = new Set(["cancelled", "broken"]);

/** What a trading objective reports when a trade was agreed: who with and the terms. */
export const agreedDetail = (partner: string, trade: Pick<Trade, "give" | "get">): string => `agreed with ${partner}: ${sideText(trade.give)} for ${sideText(trade.get)}`;

/**
 * The `trading` routine: talks like `socialise` with the intent to trade, then reads the trade controller. A trade
 * with the partner proposed since the routine's start and agreed (or further) is done. The partner refused these
 * items for a few minutes when the ask was said (or a trade was declined). A talk that ended before the ask, a silent
 * bot's too, is tried once more; then it only counts as a refusal the second time within those minutes
 * ({@link Refusals.missed}); a
 * talk that never took place counts as neither, except a partner who did not come or, one words carry to, never
 * answered (a miss too). After a no or no answer, `afterNo` has the last word.
 */
export async function tradeRoutine(deps: TradeRoutineDeps): Promise<SkillResult> {
  const { result, no } = await askPartner(deps);
  return no !== undefined && deps.afterNo !== undefined ? deps.afterNo(no) : result;
}

const ended = (result: SkillResult): Asked => ({ result });
const turnedDown = (no: TurnedDown): Asked => ({ result: no, no });

/** The ask to one partner; the carried intent is released when it is over. */
async function askPartner(deps: TradeRoutineDeps): Promise<Asked> {
  const { runtime, signal, partner, asks, trades, talks, since, sinceMonotonic } = deps;
  // A declined or missed offer is kept under the offered item: the ask memory is keyed by items.
  const want = deps.want.length > 0 ? deps.want : deps.offer ?? [];
  const now = (): number => (deps.clock ?? monotonicClock).now();
  const wallNow = (): number => (deps.wallNow ?? Date.now)();
  const snapshot = await runtime.status();
  const { self } = deps.context;
  const { near } = (self === undefined ? null : await readOwnStock(runtime, self, snapshot)) ?? NO_STOCK;
  const tradable = withStored(snapshot.inventory, near);
  const owed = trades.owed();
  const offer = deps.want.length === 0 && deps.offer !== undefined
    // What was promised since the offer was planned is left out, the whole stack too.
    ? deps.offer.map((item) => ({ item, count: carriedOf(givable(tradable, owed), item) })).filter((side) => side.count > 0)
    : offerFor(tradable, want, deps.bill ?? [], owed);
  const intent: OpenFacts["intent"] = { kind: "trade", want: deps.want, offer, ...(deps.terms !== undefined && { terms: deps.terms }) };
  // The intent reaches a line whichever way the talk starts: in the opening, or in her reply to a talk already open.
  talks.carryIntent(partner, intent);
  try {
    // Why the latest talk that failed did: what an ask never said reports.
    let failure = "";
    const talk = async (from: number): Promise<SkillResult> => {
      const result = await socialise({ ...deps, since: from, openWaitMs: deps.openWaitMs ?? OPENING_WAIT_MS, openFacts: { ...deps.openFacts, intent } });
      if (result.status === "failed") failure = result.detail;
      return result;
    };
    // No talk took place (the reason says so): no refusal is recorded then. A partner who did not come or answer is a miss like one who never let the bot ask; a model with nothing to say is neither.
    const noTalk = (talked: TurnedDown): Asked => {
      if (talked.reason !== "did_not_come") return ended(talked);
      asks.refused.missed(partner, want, now());
      return turnedDown(talked);
    };
    const unfinished = (talked: SkillResult): Asked | null => {
      if (talked.status === "stopped" || signal.aborted) return ended({ status: "stopped" });
      if (talked.status === "failed" && (talked.reason === "no_talk" || talked.reason === "did_not_come")) return noTalk(talked);
      return null;
    };
    const first = await talk(since);
    // A bot that did not answer a talk the ask was never said in (one already on) has not been asked: once more.
    const unasked = first.status === "failed" && first.reason === "did_not_come" && talks.wordsCarryTo(partner) && !talks.askedSince(partner, sinceMonotonic);
    let over = unasked && !signal.aborted ? null : unfinished(first);
    if (over !== null) return over;
    asks.resume();
    let trade = trades.tradeOfAskWith(partner, since);
    if (!(trade !== null && AGREED_STATES.has(trade.state)) && !talks.askedSince(partner, sinceMonotonic)) {
      // The talk was already open (or over) and nothing asked: once more, so a fresh opening carries the ask.
      // One past now: a talk that ended in this very millisecond is the one before, not this one.
      over = unfinished(await talk(wallNow() + 1));
      if (over !== null) return over;
      trade = trades.tradeOfAskWith(partner, since);
    }
    if (trade !== null && AGREED_STATES.has(trade.state)) {
      return ended({ status: "done", detail: agreedDetail(partner, trade) });
    }
    if (talks.askedSince(partner, sinceMonotonic) || (trade !== null && DECLINED.has(trade.state))) {
      asks.refused.add(partner, want, now());
      return turnedDown({ status: "failed", detail: `${partner} did not trade ${want.join(", ")}` });
    }
    asks.refused.missed(partner, want, now());
    return ended({ status: "failed", detail: `did not get to ask ${partner}${failure === "" ? "" : `: ${failure}`}` });
  } finally {
    talks.releaseIntent();
  }
}
