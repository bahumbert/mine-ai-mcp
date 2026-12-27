// A reply that answers something (a chest ask, a need, a village offer) is no order as well: what that takes off it.
import type { ChatDecision } from "./mind.ts";

/**
 * `decision` without the order it carries: its request, its trade and what it asks of others (`asksOf`) are dropped, and an
 * order's route (`order`: whether its route is one) reads as talk. Null when it carries none of these: it stands as it is.
 */
export function withoutOrder(decision: ChatDecision, order: boolean = decision.route === "act" || decision.route === "later"): ChatDecision | null {
  if (!order && decision.trade === undefined && decision.errand === undefined && decision.asksOf === undefined && decision.request === "") return null;
  const { trade: _trade, errand: _errand, asksOf: _asksOf, asksWhat: _asksWhat, ...rest } = decision;
  return { ...rest, route: order ? "talk" : decision.route, request: "" };
}
