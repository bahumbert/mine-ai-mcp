// The gifts of players still to come: which trades are one, what their giver's line says of one, and their collect in place of a wait.
import type { TradeDecision } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { isAwaitedGift, isGiftToMe } from "./checks.ts";
import type { CollectFallback } from "./collects.ts";
import type { TradeControllerDeps } from "./controller-deps.ts";
import type { Handoff } from "./handoff.ts";
import { cancelTrade, isOpen, sameDealTerms } from "./trade.ts";
import { MINUTE_MS, type Trade } from "./types.ts";

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** What the gifts need of the controller. */
export interface GiftHost {
  readonly deps: Pick<TradeControllerDeps, "book" | "board" | "settings" | "now" | "takeHandoff">;
  readonly collects: CollectFallback;
  find(tradeId: string): Trade | undefined;
  /** The wait asked for that trade is over before it began. */
  waitOver(tradeId: string): void;
  cancelled(trade: Trade): Promise<void>;
}

export class AwaitedGifts {
  constructor(private readonly host: GiftHost) {}

  /** Whether the trade is a player's gift still to come. */
  has(t: Trade): boolean { return isAwaitedGift(t, (name) => this.host.deps.board?.isLocal(name) === true); }

  /** My open trade with the partner that something of mine rides on, if any (a player's gift still to come is none). */
  openTradeWith(partner: string): Trade | undefined {
    return this.host.deps.book.trades().find((t) => isOpen(t) && same(t.partner, partner) && !this.has(t));
  }

  /** The gift still to come that this line says again (same items, same counts), if any. */
  saidAgain(d: TradeDecision, speaker: string): Trade | undefined {
    if (!isGiftToMe(d)) return undefined;
    return this.from(speaker).find((t) => sameDealTerms(t, d));
  }

  /** The gift a cancel calls off: the one with an item it names; with none named and no other open trade with them, their oldest. A decline ends none. */
  calledOff(d: TradeDecision, speaker: string): Trade | undefined {
    if (d.action !== "cancel") return undefined;
    const gifts = this.from(speaker);
    const named = gifts.find((t) => d.give.length === 0 && t.get.some((g) => d.get.some((n) => n.item === g.item)));
    return named ?? (d.get.length === 0 && this.openTradeWith(speaker) === undefined ? gifts[0] : undefined);
  }

  /** A trade just agreed that is a gift is one from now, before the next tick reads the bag; what lay there long before is not it. */
  agreed(trade: Trade, dropped: BotSnapshot["droppedItems"]): void {
    if (!this.has(trade)) return;
    this.expect(trade);
    this.host.collects.lay(trade, this.host.deps.book.trades(), dropped);
  }

  /** The gift's goods are collected from now, for as long as a start is given (`startMinutes`). */
  expect(trade: Trade): void {
    const now = this.host.deps.now();
    this.host.collects.expect(trade.id, now, now + this.host.deps.settings.startMinutes * MINUTE_MS);
  }

  /** A player holds at most `maxOpenTrades` gifts still to come: a newer one replaces the oldest. */
  async cap(partner: string, now: number): Promise<void> {
    for (const t of this.from(partner).slice(0, -this.host.deps.settings.maxOpenTrades)) await this.host.cancelled(cancelTrade(t, now, "replaced by a newer gift"));
  }

  /** Hands the agent a hand-off. A player's gift is not waited for (the wait holds my work until they toss): it is collected. */
  handOut(h: Handoff): void {
    const trade = h.kind === "await" ? this.host.find(h.tradeId) : undefined;
    if (trade === undefined || !this.has(trade)) return this.host.deps.takeHandoff(h);
    this.host.waitOver(trade.id);
    this.expect(trade);
  }

  private from(partner: string): Trade[] { return this.host.deps.book.trades().filter((t) => same(t.partner, partner) && this.has(t)); }
}
