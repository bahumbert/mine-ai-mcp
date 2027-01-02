// The step of a trade's hand-off objective: the routine in relations/handoff.ts, run as the agent's running step.
import type { Step } from "../actions.ts";
import { withMaterialsKept } from "../gathering/materials-kept.ts";
import { describeHandoff, type Handoff } from "../relations/handoff.ts";
import { carriedOf, heldKinds } from "../relations/items.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { underSituation, waitBelowOrdinary } from "./stack.ts";
import { type TradeWorkHost, WAITING_FOR_ANYONE, walkContext } from "./trade-work.ts";
import { wayOutLine } from "./way-out.ts";
import type { Work } from "./work.ts";

/** What a situation finds a hand-off doing, for how it stops it: a give's walk to its partner, else standing. Its words are the hand-off's own. */
const handoffStandIn = (h: Handoff): Step => (h.kind === "give" ? { skill: "go_to_player", player: h.partner } : WAITING_FOR_ANYONE);

/**
 * Whether the bot is in its hole with a mob at the way out: the hand-off then does not walk it out, and the next step is
 * the model's (its prompts carry the same way-out line). The hand-off waits below the ordinary work; with none, it leaves
 * the stack as a cut one, no try counted, and the trade asks for it again.
 */
async function leftForMobAtWayOut(host: TradeWorkHost, work: Work, h: Handoff, status: BotSnapshot): Promise<boolean> {
  const line = await wayOutLine(host.options.runtime, host.memory, status, null);
  if (line === undefined || !host.stack.includes(work)) return false;
  if (waitBelowOrdinary(host.stack, work)) return true;
  const { trades } = host.relations!;
  if (h.kind === "await") trades.awaitEnded(h.tradeId, "dropped");
  else if (h.kind === "fetch") trades.fetchEnded("dropped");
  else trades.handoffCut(h.tradeId, "a mob waits at my way out");
  return true;
}

/**
 * The step of a hand-off objective: the routine in relations/handoff.ts, run as a running step, so a night or a hit stops
 * it as any step. Set aside below a situation it is taken up again after it; dropped otherwise, the trade stays due.
 */
export async function handoffStep(host: TradeWorkHost, work: Work, h: Handoff): Promise<void> {
  const { runtime } = host.options;
  const controller = new AbortController();
  work.step = controller;
  work.running = { step: handoffStandIn(h), controller, words: describeHandoff(h) };
  host.own.startOwnWork();
  host.journalState(describeHandoff(h));
  let end = { outcome: "dropped", detail: "" };
  try {
    // The walk to the partner places no scaffold block a trade owes all of, the handed-over kind included.
    // Nor what the give must first fetch (from its chest, or made): all of it is owed once it is in the bag.
    const status = await runtime.status();
    if (await leftForMobAtWayOut(host, work, h, status)) return;
    const { inventory } = status;
    const short = h.kind === "give" ? h.items.filter(({ item, count }) => carriedOf(inventory, item) < count).map(({ item }) => item) : [];
    const held = [...new Set([...heldKinds(host.relations!.trades.owed(), inventory), ...short])];
    const context = walkContext(host, AbortSignal.any([controller.signal, host.runSignal()]));
    end = await withMaterialsKept(runtime, held, () => host.relations!.runHandoff(h, context, { finishing: host.runSignal(), keptBelow: () => underSituation(host.stack, work) }));
  } finally {
    work.step = null;
    work.running = null;
    host.journalState(null);
    host.own.endOwnWork();
  }
  if (end.outcome !== "dropped") host.finish(work, end.outcome === "done" ? "done" : "failed", end.detail);
  // A wait that a give or a collect set aside stays below it and resumes, as a hand-off under a situation does; any other dropped one leaves the stack.
  else if (host.stack.includes(work) && !underSituation(host.stack, work) && !(h.kind === "await" && host.stack.at(-1) !== work)) host.stack.splice(host.stack.indexOf(work), 1);
}
