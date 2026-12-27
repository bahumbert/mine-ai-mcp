// What a deal counts as mine: the bag less what is given, held or offered, plus what my own chests held when last read.
import type { HeldStock } from "../gathering/chest-stock.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { answeredWith, type HoldsInput, holdsOf, isAwaitedGift } from "./checks.ts";
import type { TradeControllerDeps } from "./controller-deps.ts";
import { heldOwed } from "./held.ts";
import { NO_STOCK, type OwnStock } from "./own-chests.ts";
import { offeredToPlayers } from "./payable.ts";
import type { OfferHold } from "./prompts.ts";
import type { HeldWindow } from "./trade.ts";

/** What the count reads of the trade controller. */
export interface HoldingsHost {
  readonly deps: Pick<TradeControllerDeps, "book" | "board" | "lentOut">;
  /** What of my side the partner already took outside a hand-off, per item. */
  creditedTo(partner: string): ReadonlyMap<string, number>;
  /** What of my side of a trade is still to give. */
  readonly leftOf: NonNullable<HoldsInput["leftOf"]>;
  /** How long a payment held for an ended trade counts, as of now. */
  heldWindow(): HeldWindow;
}

export class DealHoldings {
  /** What my own chests held at the last read that answered. */
  private stock: OwnStock = NO_STOCK;

  constructor(private readonly host: HoldingsHost) {}

  /** What my own chests hold, as just read: a deal counts it from now on. */
  note(stock: OwnStock): void { this.stock = stock; }

  noted(): OwnStock { return this.stock; }

  /**
   * The inputs `checks.ts` judges a speaker's side by: my trades, what the partner took outside a hand-off, the payments still
   * held, (for a bot) what I offered players, and my own chests (the near ones, or all of them for a `standing` offer of
   * mine, made when they were near: the give fetches it) less what I lent out of them.
   */
  input(speaker: string, inventory: BotSnapshot["inventory"], standing = false): HoldsInput {
    return this.inputWith(speaker, inventory, standing ? [...this.stock.near, ...this.stock.far] : this.stock.near);
  }

  private inputWith(speaker: string, inventory: BotSnapshot["inventory"], stored: readonly HeldStock[]): HoldsInput {
    const { board, lentOut } = this.host.deps;
    const trades = this.host.deps.book.trades();
    // Players' gifts still to come count in no one's open trades (`AwaitedGifts.cap` bounds them).
    const counted = trades.filter((t) => !isAwaitedGift(t, (name) => board?.isLocal(name) === true));
    return { speaker, snapshot: { inventory }, trades: counted, givenOutside: this.host.creditedTo(speaker), held: heldOwed(trades, this.host.heldWindow()), offered: offeredToPlayers(board, trades, speaker), stored, lent: lentOut?.(stored) ?? [], leftOf: this.host.leftOf };
  }

  /** What the decision check counts as mine, per item, for an offer of the speaker: the offer line shows it (`offerLine`), so both read one count. */
  freeOf(speaker: string, snapshot: BotSnapshot, stored: readonly HeldStock[] = this.stock.near): (item: string) => OfferHold {
    const input = this.inputWith(speaker, snapshot.inventory, stored);
    const answered = answeredWith(input.trades, speaker);
    return (item) => {
      const h = holdsOf(input, item, answered);
      return { bag: h.carried - h.given, given: h.given, stored: h.stored, free: h.free };
    };
  }
}
