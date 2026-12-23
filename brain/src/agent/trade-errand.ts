// The step of an order to go and trade with someone else than its speaker ("Ayla, offer Theo 8 logs for 2 iron", ticket #27): walk up, say the terms, propose them, and wait for the answer.
import { monotonicClock, positionOf } from "../conversation/socialise.ts";
import { manhattan } from "../conversation/state.ts";
import type { TradeDecision, TradeErrand } from "../mind.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { AGREED_STATES } from "../relations/trade.ts";
import { agreedDetail, tradeRoutine, type TradeRoutineDeps } from "../relations/trading.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { routineStep, type TradeWorkHost } from "./trade-work.ts";
import type { Work } from "./work.ts";

/** An order waits longer than an own goal for the model to be free for its opening line: 45 s was not enough with five bots talking (live t27w). */
const OPENING_WAIT_MS = 120_000;
/** How long an offer left open by the end of the talk is given: the yes came 30 s after it (live t27w). */
const ANSWER_WAIT_MS = 60_000;
/** How long another trade already agreed with the partner is given to be handed over before the ordered one is offered. */
const HANDOVER_WAIT_MS = 60_000;
const POLL_MS = 1_000;

/** Runs the errand of an order; its end is told to who gave the order, like any order's. */
export async function errandStep(host: TradeWorkHost, work: Work, errand: TradeErrand): Promise<void> {
  const { talks, relations } = host;
  if (talks === null || relations === null) return host.finish(work, "failed", "trading is off");
  const { partner } = errand;
  // Another swap with the partner, an older offer of theirs taken meanwhile, is not the one ordered (live t27z). My own offer of these terms, still open from before the order, is: it stands since it was made.
  const trades: TradeRoutineDeps["trades"] = { latestWith: (name) => work.proposedAt === null ? null : relations.trades.latestWith(name, work.proposedAt) };
  // The hand-off of the agreed trade set this step aside: the errand is done.
  const trade = trades.latestWith(partner, work.startedAt);
  if (trade !== null && AGREED_STATES.has(trade.state)) return host.finish(work, "done", agreedDetail(partner, trade));
  for (const { item } of errand.get) work.wanted.add(item);
  const openFacts = { activity: host.activity(), lately: [...host.memory.lately], lastFailed: host.lastFailed() };
  return routineStep(host, work, "trading", `trade with ${partner}`, { skill: "trade", partner }, (base) => runErrand(relations, work, errand, {
    ...base, partner, want: errand.get.map(({ item }) => item), terms: { give: errand.give, get: errand.get }, asks: host.asks, trades, openFacts,
  }));
}

async function runErrand(relations: AgentRelations, work: Work, errand: TradeErrand, deps: TradeRoutineDeps): Promise<SkillResult> {
  const { partner, runtime, talks, limits, context, signal } = deps;
  const { give, get, first } = errand;
  const before = await runtime.status();
  const at = positionOf(before, partner);
  if (at === null || manhattan(before.position, at) > limits.openingDistance) {
    const walked = await runStep({ skill: "go_to_player", player: partner }, context);
    if (walked.status !== "done") return walked;
  }
  const trade = { action: "propose", give, get, first } as const;
  const refused = await whyNotNow(relations, trade, deps);
  if (signal.aborted) return { status: "stopped" };
  if (refused !== null) return { status: "failed", detail: refused };
  // The order came in a talk of its own, which the partner may have been named into: theirs is a new one, opened with the terms.
  if (talks.current !== null) talks.end("taken_over", signal);
  const opened = async (snapshot: BotSnapshot): Promise<void> => {
    // Heard now: an offer of theirs that stood before is answered by the ordered terms, as by any counter-offer.
    const id = await relations.decided({ say: "", route: "talk", request: "", trade }, partner, snapshot, { heardAt: Date.now() });
    if (id !== null) work.proposedAt = relations.trades.openWith(partner)?.createdAt ?? null;
  };
  const result = await tradeRoutine({ ...deps, newTalk: true, openWaitMs: OPENING_WAIT_MS, opened });
  return result.status === "failed" ? answerAfterTalk(deps, result) : result;
}

/** Why the ordered terms cannot be proposed, else null. One trade at a time with a partner: one already agreed is given a while to be handed over. */
async function whyNotNow(relations: AgentRelations, trade: TradeDecision, { partner, runtime, signal, clock = monotonicClock }: TradeRoutineDeps): Promise<string | null> {
  const deadline = clock.now() + HANDOVER_WAIT_MS;
  for (;;) {
    const refused = await relations.whyNoTrade(trade, partner, await runtime.status());
    const open = relations.trades.openWith(partner);
    const waits = open !== undefined && AGREED_STATES.has(open.state);
    if (!waits || signal.aborted || clock.now() >= deadline) return refused;
    await clock.sleep(POLL_MS, signal);
  }
}

/** The talk is over with the offer still open: the partner has a while to answer it, the errand's end is told after that. */
async function answerAfterTalk({ partner, trades, since, signal, clock = monotonicClock }: TradeRoutineDeps, unanswered: SkillResult): Promise<SkillResult> {
  const deadline = clock.now() + ANSWER_WAIT_MS;
  for (;;) {
    if (signal.aborted) return { status: "stopped" };
    const trade = trades.latestWith(partner, since);
    if (trade !== null && AGREED_STATES.has(trade.state)) return { status: "done", detail: agreedDetail(partner, trade) };
    if (trade?.state !== "proposed" || clock.now() >= deadline) return unanswered;
    await clock.sleep(POLL_MS, signal);
  }
}
