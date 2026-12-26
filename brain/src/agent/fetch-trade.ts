// The trade a step hint offered, asked as a step of the fetch (spec 2026-12-24-wild-trade, amendment a2): the model chose it,
// the trade routine says it, and the objective goes on.
import { isListed } from "../conversation/state.ts";
import type { StepRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { AGREED_STATES, overWords } from "../relations/trade.ts";
import { agreedDetail, DECLINED, type TurnedDown } from "../relations/trading.ts";
import type { Trade } from "../relations/types.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { offerBill, runRoutine, tradeAsk, type RoutineEnd, type RoutineRun, type SecondAsk, type TradeWorkHost } from "./trade-work.ts";
import { carriedOf, SET_ASIDE, trimSteps, type MadeAsk, type Work } from "./work.ts";

/** How the words of an ask that got nothing end. */
const ANOTHER_WAY = "get it yourself, or another way";

/** What became of the trade made since an ask began; `final`: nothing more can happen to it. */
interface MadeTrade {
  readonly outcome: "done" | "failed";
  readonly detail: string;
  readonly final: boolean;
}

/** The trade made with the asked partner since `ask` began; null with none. Another bot's deal is none of this ask's. */
const madeSince = (host: TradeWorkHost, ask: Pick<MadeAsk, "partner" | "since">): MadeTrade | null =>
  madeTrade(host.relations?.trades.tradeOfAskWith(ask.partner, ask.since) ?? null);

/** What became of a trade that was agreed: it stands or is done, or came to nothing, with its own reason; null for one never agreed. */
export function madeTrade(last: Trade | null): MadeTrade | null {
  if (last === null || last.agreedAt === null) return null;
  if (AGREED_STATES.has(last.state)) return { outcome: "done", detail: agreedDetail(last.partner, last), final: last.state === "done" };
  const why = last.note.endsWith(".") ? last.note : `${last.note}.`;
  return { outcome: "failed", detail: `${agreedDetail(last.partner, last)}. ${why} ${overWords(last.state)}`, final: true };
}

/**
 * Before the next step of `work`: the trade of its last ask may have been agreed or come to nothing since the step ended
 * (the hand-off ran above it), and the step's record says it. An agreed one uses the hint up.
 */
export function readAsk(host: TradeWorkHost, work: Work): void {
  const { asked } = work;
  if (asked === null) return;
  const made = madeSince(host, asked);
  if (made === null) return;
  const at = work.steps.indexOf(asked.record);
  const record: StepRecord = { ...asked.record, outcome: made.outcome, detail: made.detail };
  if (at >= 0) work.steps[at] = record;
  if (work.hint === asked.hint) work.hint = null;
  work.asked = made.final ? null : { ...asked, record };
}

/** What the ask is run with: the routine, or the words at once when the partner has left the game. */
function routineOf(host: TradeWorkHost, partner: string, item: string, snapshot: BotSnapshot, second: SecondAsk): RoutineRun {
  if (!isListed(snapshot, partner)) {
    return async () => {
      host.asks.refused.missed(partner, [item], monotonicNow());
      return { status: "failed", detail: `${partner} is not in the game` };
    };
  }
  const wanted = host.asks.needs.wanted(monotonicNow(), snapshot.inventory).map((want) => want.item);
  return tradeAsk(host, partner, [item], [...offerBill(host), ...wanted], second);
}

/** Whether the ask got to its partner: a line of it was said, an answer was waited for, or its trade was turned down. */
function reached(host: TradeWorkHost, ask: Pick<MadeAsk, "partner" | "since" | "sinceMonotonic">, result: SkillResult): boolean {
  if (result.status === "failed" && result.reason === "did_not_come") return true;
  const state = host.relations?.trades.tradeOfAskWith(ask.partner, ask.since)?.state;
  return host.talks!.askedSince(ask.partner, ask.sinceMonotonic) || (state !== undefined && DECLINED.has(state));
}

/**
 * The hinted trade, chosen after the fetch fell short (its own run is recorded first, with the hint's words): `choice.player` is
 * asked from where it stands, in place of the fetch sent again. One record of the objective says
 * what came of it; no failed step is remembered and the objective is not ended. Agreed, refused and no answer use the
 * hint up; an ask stopped on the way, or never said, leaves it.
 */
export async function fetchTradeStep(host: TradeWorkHost, work: Work, choice: { readonly player: string; readonly walk: boolean; readonly thought: string }): Promise<void> {
  const { hint } = work;
  if (hint === null || host.talks === null) return;
  const { player: partner } = choice;
  host.options.log(`trade: step taken ${hint.item}`);
  const snapshot = await host.options.runtime.status();
  // Something came while it was read (an order, a night, a stop) and found nothing of the ask to end: nothing is said.
  if (host.stack.at(-1) !== work || host.runSignal().aborted) return;
  const gone = !isListed(snapshot, partner);
  const walkAgain = (did: string): string => (choice.walk ? `${did}; send go_to_player again to walk to them. ` : "");
  const ask = { partner, hint, since: Date.now(), sinceMonotonic: monotonicNow() };
  // Said before an end with no deal only: a deal's hand-off walks by itself, and its words name the bot that agreed.
  const lead = walkAgain(`asked ${partner} from where you stand`);
  const label = `trade with ${partner}`;
  const routine = { activity: "trading" as const, label, input: { skill: "trade", partner }, thought: choice.thought, running: hint.step, since: ask.since, sinceMonotonic: ask.sinceMonotonic };
  // After a no, anyone else is asked: the bot picked then, whose deal is this ask's too. This step's words say what to do next.
  let picked: string | null = null;
  let no: TurnedDown | null = null;
  const second: SecondAsk = { picked: (other) => { picked = other; }, turnedDown: (theirNo) => { no = theirNo; }, next: "" };
  let made: MadeTrade | null = null;
  let usedUp = false;
  const worded = (result: SkillResult): RoutineEnd => {
    const theirs = picked === null ? null : madeSince(host, { ...ask, partner: picked });
    if (theirs !== null) ask.partner = picked!;
    made = theirs ?? madeSince(host, ask);
    if (made !== null) {
      usedUp = true;
      return { outcome: made.outcome, detail: made.detail };
    }
    // A stop after the named bot's no, while anyone else is asked: that no stands.
    const answer = result.status === "stopped" ? (no ?? result) : result;
    if (answer.status === "stopped") return { outcome: "interrupted", detail: SET_ASIDE };
    const said = !gone && reached(host, ask, answer);
    usedUp = gone || said;
    // A partner who left is not walked to; an ask never said (a model busy, an error) claims none.
    const before = gone ? "" : said ? lead : walkAgain(`did not walk to ${partner}`);
    return { outcome: "failed", detail: `${before}${answer.status === "failed" ? answer.detail : ""}; ${ANOTHER_WAY}` };
  };
  const end = await runRoutine(host, work, routine, routineOf(host, partner, hint.item, snapshot, second), worded);
  const record: StepRecord = { step: label, skill: "trade", ...end };
  work.steps.push(record);
  work.carried.push(await host.options.runtime.status().then(carriedOf, () => null));
  trimSteps(work);
  if (usedUp) work.hint = null;
  // Still to be read: a stopped ask may yet be agreed, and an agreed trade may yet come to nothing.
  const open = end.outcome === "interrupted" || (made as MadeTrade | null)?.final === false;
  work.asked = open ? { ...ask, record } : null;
}
