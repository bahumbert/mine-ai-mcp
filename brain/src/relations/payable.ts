// Whether my side of a trade can still be paid, and the take-back of my offers to bots that no longer can
// (review 2026-12-24 level6-fixes s4 B1: two yeses with the same items were both agreed, and one payer got nothing).
import type { BotSnapshot } from "../runtime-client.ts";
import type { TradeBoard } from "./board.ts";
import { holdsOf, type HoldsInput, sideShortfall } from "./checks.ts";
import type { OwedItem } from "./items.ts";
import type { HandoffHost } from "./handoff-lifecycle.ts";
import { cancelTrade } from "./trade.ts";
import type { Trade } from "./types.ts";

/** What my unanswered offers to players name, kept from a deal with a bot: a player is not told when an offer is taken back. */
export function offeredToPlayers(board: TradeBoard | undefined, trades: readonly Trade[], speaker: string): OwedItem[] {
  if (board?.isLocal(speaker) !== true) return [];
  return trades.filter((t) => t.state === "proposed" && !board.isLocal(t.partner)).flatMap((t) => t.give.map((g) => ({ ...g, partner: t.partner, tradeId: t.id })));
}

/** Why my side of `trade` cannot be paid from what `holds` counts, in the trade check's words; null when it can. */
export function whyUnpayable(holds: HoldsInput, trade: Trade): string | null {
  return sideShortfall(holds, trade.give, trade, false);
}

/**
 * {@link whyUnpayable}, only when something else keeps an item of my side and what is free does not cover it: a second
 * agreement on the same items. A bag that merely shrank does not count: the give fetches what is short.
 */
export function promisedElsewhere(holds: HoldsInput, trade: Trade): string | null {
  const taken = trade.give.some(({ item, count }) => {
    const { promised, held, offered, lent, free } = holdsOf(holds, item, trade);
    return promised + held.count + offered.count + lent.count > 0 && free < count;
  });
  return taken ? whyUnpayable(holds, trade) : null;
}

/**
 * A trade of mine became agreed: each open proposal of mine to a bot of this brain that the free count no longer pays is
 * cancelled, off the board and with no score (its accept, already on its way, is answered with the end). A proposal to a
 * player stays: a player pays on what was said in chat.
 */
export async function takeBackUnpayableOffers(host: HandoffHost, carried: BotSnapshot["inventory"]): Promise<void> {
  const offers = host.deps.book.trades().filter((trade) => trade.state === "proposed" && host.deps.board?.isLocal(trade.partner) === true);
  for (const offer of offers) {
    const why = whyUnpayable(host.holds(offer.partner, carried), offer);
    if (why === null) continue;
    host.deps.log(`trade: my offer ${offer.id} to ${offer.partner} taken back: ${why}`);
    await host.record(cancelTrade(offer, host.deps.wallNow(), why), "cancelled");
  }
}
