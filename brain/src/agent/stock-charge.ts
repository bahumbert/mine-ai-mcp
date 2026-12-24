// Charges the stock a step gives away to the character it was given to: once per give, at its share of what was held before.
import type { Step } from "../actions.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { stockShare } from "../relations/asking-cost.ts";
import { sideText } from "../relations/items.ts";
import { letGo } from "../order-consent.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { StockEvent } from "../stock-log.ts";
import { gainedIn, type StepRun, type Work } from "./work.ts";

/**
 * A stock gift or drop of this order costs its receiver once (spec section 9): the share of the stock it let go, charged to
 * the requester (to the player a give names, with no requester). What the order fetched for it, what a trade owes and a
 * payment held for a trade cost nothing. After a death or an unread bag only what the recipient took counts.
 * `before` is the length of `stock` when the step started: a death clears the levels (stock-log.ts), so the gain of a
 * step that died is read from the stock as it stood then.
 */
export function chargeStock(relations: AgentRelations, work: Work, step: Step, run: StepRun, snapshot: BotSnapshot, stock: readonly StockEvent[], before: number): void {
  const { requester, handoff } = work.objective;
  if (work.stockCharged || handoff !== undefined || (step.skill !== "give_item" && step.skill !== "drop_item")) return;
  const receiver = requester ?? (step.skill === "give_item" ? step.player : null);
  if (receiver === null) return;
  const { after, result } = run;
  const dead = run.died !== null || after === null || after.lastDeath?.observedAt !== snapshot.lastDeath?.observedAt;
  const gained = requester === null ? () => 0 : gainedIn(work, snapshot.inventory, dead ? stock.slice(0, before) : stock);
  let gone: readonly { readonly item: string; readonly count: number }[];
  if (dead || after === null) {
    gone = step.skill === "give_item" && result.status === "done" ? [{ item: step.item, count: (result.taken ?? 0) - gained(step.item) }] : [];
  } else {
    gone = letGo(step, snapshot.inventory, after.inventory, gained);
  }
  // A give to the partner an agreed trade owes pays for it up to what the trade still lacks; a drop pays for nothing.
  const charged = gone.flatMap((g) => {
    const owed = step.skill === "give_item" && step.player === receiver ? relations.trades.owedTo(receiver, g.item) : 0;
    const count = g.count - Math.min(g.count, owed);
    return count > 0 ? [{ item: g.item, count }] : [];
  });
  if (charged.length === 0) return;
  const share = Math.max(...charged.map((g) => stockShare(snapshot.inventory, gained, g.item, g.count)));
  const tradeId = charged.map((g) => relations.trades.giftTradeFor(receiver, g.item)).find((id) => id !== null) ?? undefined;
  const to = step.skill === "give_item" && step.player !== receiver ? ` to ${step.player}` : "";
  work.stockCost += relations.stockGiven(receiver, share, `${sideText(charged)}${to}`, tradeId);
  work.stockCharged = true;
}
