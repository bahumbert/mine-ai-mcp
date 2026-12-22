// The step of an order to go and trade with someone else than its speaker ("Ayla, offer Theo 8 logs for 2 iron", ticket #27): walk up, say the terms, propose them, and wait for the answer.
import { monotonicClock, positionOf } from "../conversation/socialise.ts";
import { manhattan } from "../conversation/state.ts";
import type { TradeErrand } from "../mind.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { AGREED_STATES } from "../relations/trade.ts";
import { agreedDetail, tradeRoutine, type TradeRoutineDeps } from "../relations/trading.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { routineStep, type TradeWorkHost } from "./trade-work.ts";
import type { Work } from "./work.ts";

/** An order waits longer than an own goal for the model to be free for its opening line: 45 s was not enough with five bots talking (live t27w). */
const OPENING_WAIT_MS = 120_000;
/** How long an offer left open by the end of the talk is given: the yes came 30 s after it (live t27w). */
const ANSWER_WAIT_MS = 60_000;
const ANSWER_POLL_MS = 1_000;

/** Runs the errand of an order; its end is told to who gave the order, like any order's. */
export async function errandStep(host: TradeWorkHost, work: Work, errand: TradeErrand): Promise<void> {
  const { talks, relations } = host;
  if (talks === null || relations === null) return host.finish(work, "failed", "trading is off");
  const { partner } = errand;
  // The hand-off of the agreed trade set this step aside: the errand is done.
  const trade = relations.trades.latestWith(partner, work.startedAt);
  if (trade !== null && AGREED_STATES.has(trade.state)) return host.finish(work, "done", agreedDetail(partner, trade));
  for (const { item } of errand.get) work.wanted.add(item);
  const openFacts = { activity: host.activity(), lately: [...host.memory.lately], lastFailed: host.lastFailed() };
  return routineStep(host, work, "trading", `trade with ${partner}`, { skill: "trade", partner }, (base) => runErrand(relations, errand, {
    ...base, partner, want: errand.get.map(({ item }) => item), terms: { give: errand.give, get: errand.get }, asks: host.asks, trades: relations.trades, openFacts,
  }));
}

async function runErrand(relations: AgentRelations, errand: TradeErrand, deps: TradeRoutineDeps): Promise<SkillResult> {
  const { partner, runtime, talks, limits, context, signal } = deps;
  const { give, get, first } = errand;
  const before = await runtime.status();
  const at = positionOf(before, partner);
  if (at === null || manhattan(before.position, at) > limits.openingDistance) {
    const walked = await runStep({ skill: "go_to_player", player: partner }, context);
    if (walked.status !== "done") return walked;
  }
  const trade = { action: "propose", give, get, first } as const;
  const refused = await relations.whyNoTrade(trade, partner, await runtime.status());
  if (refused !== null) return { status: "failed", detail: refused };
  // The order came in a talk of its own, which the partner may have been named into: theirs is a new one, opened with the terms.
  if (talks.current !== null) talks.end("taken_over", signal);
  const result = await tradeRoutine({ ...deps, newTalk: true, openWaitMs: OPENING_WAIT_MS, opened: async (snapshot) => void await relations.decided({ say: "", route: "talk", request: "", trade }, partner, snapshot) });
  return result.status === "failed" ? answerAfterTalk(deps, result) : result;
}

/** The talk is over with the offer still open: the partner has a while to answer it, the errand's end is told after that. */
async function answerAfterTalk({ partner, trades, since, signal, clock = monotonicClock }: TradeRoutineDeps, unanswered: SkillResult): Promise<SkillResult> {
  const deadline = clock.now() + ANSWER_WAIT_MS;
  for (;;) {
    if (signal.aborted) return { status: "stopped" };
    const trade = trades.latestWith(partner, since);
    if (trade !== null && AGREED_STATES.has(trade.state)) return { status: "done", detail: agreedDetail(partner, trade) };
    if (trade?.state !== "proposed" || clock.now() >= deadline) return unanswered;
    await clock.sleep(ANSWER_POLL_MS, signal);
  }
}
