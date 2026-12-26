// The chat call with a trade: the relations block goes in, a trade the checks refuse is sent back once, then dropped; a reply that only re-states a trade of the book is neither.
import { targetItems, type Step } from "../actions.ts";
import type { ChatDecision, ChatInput, Mind, TradeDecision } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { TradeController } from "./controller.ts";
import { carriedOf, sideText } from "./items.ts";
import { badSwapNote, type SwapJudgement } from "./prompts.ts";
import { sameDealTerms } from "./trade.ts";
import type { Trade } from "./types.ts";

/** What the current objective lacks: its wanted items none of which is carried (names only, the model weighs how much). */
export function describeLacks(wanted: Iterable<string>, inventory: BotSnapshot["inventory"]): string[] {
  return [...wanted].filter((item) => carriedOf(inventory, item) === 0);
}

/** The wanted items carried short of their count: what giving away would only have to be got again. */
export function describeShort(wanted: ReadonlyMap<string, number>, inventory: BotSnapshot["inventory"]): string[] {
  return [...wanted].filter(([item, count]) => carriedOf(inventory, item) < count).map(([item]) => item);
}

type SwapTerms = Pick<TradeDecision, "give" | "get">;

/** How the character judges a swap for itself. */
export type SwapJudge = (terms: SwapTerms, snapshot: BotSnapshot) => Promise<SwapJudgement>;

/**
 * `names` less each mined block (`mined`: block to what breaking it gives) with a drop of it carried: that block is had. A
 * block that is among its own drops (gravel, wheat) is judged by its own name, so another drop of it stands for nothing.
 */
export function withoutMinedHad(names: Iterable<string>, mined: ReadonlyMap<string, readonly string[]>, inventory: BotSnapshot["inventory"]): string[] {
  return [...names].filter((name) => {
    const drops = mined.get(name);
    return drops === undefined || drops.includes(name) || !drops.some((drop) => carriedOf(inventory, drop) > 0);
  });
}

export interface RefusedTrade {
  readonly mind: Pick<Mind, "chat">;
  /** The chat input the first reply answered, with the relations block it was given. */
  readonly input: ChatInput;
  /** The first reply, whose trade is not accepted until the checks pass. */
  readonly first: ChatDecision;
  readonly trades: TradeController;
  readonly speaker: string;
  /** When the line answered was heard (wall time): a trade done after it is no restatement of a line that came later. */
  readonly heardAt?: number;
  /** What the chat call started from: the checks fall back to it when a fresh read fails. */
  readonly snapshot: BotSnapshot;
  /** The world as it is now: a model call takes seconds, so each check reads it again. */
  readonly fresh: () => Promise<BotSnapshot>;
  /** Reads my own chests again before a check, which counts what was last read; absent: no read. */
  readonly readStock?: (snapshot: BotSnapshot) => Promise<unknown>;
  /** How the character judges a swap it is about to agree to; absent: no swap is judged. */
  readonly judge?: SwapJudge;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

/** A checked reply and the snapshot its last check read. */
export interface CheckedTrade {
  readonly decision: ChatDecision;
  readonly snapshot: BotSnapshot;
}

/** The world a check reads: a fresh snapshot, else the earlier one (one line logged), unless the run is aborted. */
async function worldNow(o: RefusedTrade, earlier: BotSnapshot): Promise<BotSnapshot> {
  try {
    return await o.fresh();
  } catch (error) {
    if (o.signal.aborted) throw error;
    o.log(`  trade check on the chat snapshot: ${String(error)}`);
    return earlier;
  }
}

/** The log line of a reply whose propose or accept re-states a trade of the book: it is no trade part (spec 2026-11-08-trading-p2-fixes D7). */
export function restatedLine(t: Trade, d: TradeDecision): string {
  return `  trade: the reply's ${d.action} restates ${t.id} (${t.state}) with ${t.partner}; no new trade, nothing sent back`;
}

/** The reply without its trade: the rest of the line stands. */
export function withoutTrade(decision: ChatDecision): ChatDecision {
  const { trade: _removed, ...rest } = decision;
  return rest;
}

/** The reply without the trade that only repeats `t`: the line keeps which one, so its order does not hand the items over again. */
export function withoutRepeat(decision: ChatDecision, t: Trade): ChatDecision {
  return { ...withoutTrade(decision), tradeRestated: { id: t.id, partner: t.partner, state: t.state } };
}

/**
 * A reply with a trade: the checks (ids, what is carried, limits, room) run on the world as it is after the model call; a
 * trade they refuse goes back once with the reason, as the conversations' opening rule does; refused again, the line
 * stands and the trade is dropped. A reply that only re-states a trade of the book (D7) is neither sent back nor dropped:
 * it loses its trade and the line stands, marked with the trade it repeats.
 */
export async function resendRefusedTrade(o: RefusedTrade): Promise<CheckedTrade> {
  if (o.first.trade === undefined) return { decision: o.first, snapshot: o.snapshot };
  const world = await worldNow(o, o.snapshot);
  await o.readStock?.(world);
  const reason = o.trades.checkDecision(o.first.trade, o.speaker, world);
  if (reason === null) {
    const bad = await badSwap(o, o.first.trade, world);
    return bad === null ? { decision: o.first, snapshot: world } : answerAgain(o, world, bad, o.trades.termsWith(o.first.trade, o.speaker));
  }
  if (o.first.tradeFromGiftQuestion === true) {
    // The line was right and only the trade came from the question after it: nothing to answer again.
    o.log(`  gift question's trade refused: ${reason}; dropped`);
    return { decision: withoutTrade(o.first), snapshot: world };
  }
  const restated = o.trades.restatement(o.first.trade, o.speaker, { afterRefusal: true, ...(o.heardAt !== undefined && { heardAt: o.heardAt }) });
  if (restated !== undefined) {
    o.log(restatedLine(restated, o.first.trade));
    return { decision: withoutRepeat(o.first, restated), snapshot: world };
  }
  o.log(`  trade refused: ${reason}; sent back once`);
  return answerAgain(o, world, `The trade in your last reply was refused: ${reason}. Answer again; leave "trade" out or change it so it can be made.`);
}

/**
 * Why the swap of the first reply goes back though it can be made: the character judges it bad for itself (ticket #27: 6
 * diamonds for 2 dirt were taken). Null when it does not, for a gift (nothing to weigh), for a trade already made or
 * proposed with the speaker (its own word), and when the judging fails.
 */
async function badSwap(o: RefusedTrade, trade: TradeDecision, world: BotSnapshot): Promise<string | null> {
  const terms = o.trades.termsWith(trade, o.speaker);
  const swaps = (trade.action === "accept" || trade.action === "propose") && terms.give.length > 0 && terms.get.length > 0;
  if (o.judge === undefined || !swaps) return null;
  const mine = o.trades.openWith(o.speaker);
  if (mine !== undefined && sameDealTerms(mine, terms)) return null;
  if (o.trades.restatement(trade, o.speaker, { afterRefusal: false, ...(o.heardAt !== undefined && { heardAt: o.heardAt }) }) !== undefined) return null;
  const judged = await judgedSwap({ ...trade, give: terms.give, get: terms.get }, world, { judge: o.judge, log: o.log, signal: o.signal });
  return judged?.verdict === "bad" ? badSwapNote(terms, judged) : null;
}

/** The character's judgement of a swap, logged; null when the judging fails. */
export async function judgedSwap(terms: SwapTerms, world: BotSnapshot, o: { readonly judge: SwapJudge; readonly log: (line: string) => void; readonly signal: AbortSignal }): Promise<SwapJudgement | null> {
  try {
    const judged = await o.judge(terms, world);
    o.log(`  swap judged ${judged.verdict}: ${sideText(terms.give)} (${judged.handOver}) for ${sideText(terms.get)} (${judged.receive})`);
    return judged;
  } catch (error) {
    if (o.signal.aborted) throw error;
    o.log(`  could not judge the swap: ${String(error)}`);
    return null;
  }
}

/**
 * The line answered once more, told why its trade came back. `judged`: the terms already judged bad; taken again they
 * stand, the character knows and wants it. Other terms are judged in turn (live model: "some bread instead?" kept the 6
 * diamonds for 1 bread), and bad ones make no trade: the line stands, nothing is sent back twice.
 */
async function answerAgain(o: RefusedTrade, world: BotSnapshot, why: string, judged?: TradeDecision): Promise<CheckedTrade> {
  const block = `${o.input.relations?.block ?? ""}\n\n${why}`;
  // A swap that came back is open nowhere: without the mark, the goods offered for it could be taken as a gift by the re-answer.
  const swapped = (o.first.trade?.give.length ?? 0) > 0;
  const second = await o.mind.chat({ ...o.input, relations: { ...o.input.relations, block, tradeOn: true, ...(swapped && { swapOpen: true }) } }, o.signal);
  if (second.trade === undefined) return { decision: { ...second, tradeDropped: true }, snapshot: world };
  // The re-answer that leaves the trade out still came after a refused one: its order is no plain line.
  const later = await worldNow(o, world);
  await o.readStock?.(later);
  const again = o.trades.checkDecision(second.trade, o.speaker, later);
  if (again === null) {
    const insists = judged !== undefined && sameDealTerms(judged, o.trades.termsWith(second.trade, o.speaker));
    if (insists || await badSwap(o, second.trade, later) === null) return { decision: second, snapshot: later };
    o.log("  the new terms are bad for me too: no trade made of them");
    return { decision: { ...withoutTrade(second), tradeDropped: true }, snapshot: later };
  }
  // A re-answer that re-states a trade is dropped without the refusal text; the first reply's trade still came to nothing.
  const restatedAgain = o.trades.restatement(second.trade, o.speaker, { afterRefusal: true, ...(o.heardAt !== undefined && { heardAt: o.heardAt }) });
  o.log(restatedAgain === undefined ? `  trade refused again: ${again}; dropped` : `  trade refused again: the re-answer's ${second.trade.action} restates ${restatedAgain.id} (${restatedAgain.state}) with ${restatedAgain.partner}; dropped`);
  const bare = restatedAgain === undefined ? withoutTrade(second) : withoutRepeat(second, restatedAgain);
  return { decision: { ...bare, tradeDropped: true }, snapshot: later };
}

/** The items a running step is out to get (or the block it mines): its gains are its own work, never a partner's payment. */
export function itemsYieldedBy(step: Step): ReadonlySet<string> {
  return new Set([...targetItems(step).map((target) => target.item), ...(step.skill === "collect_block" ? [step.block] : [])]);
}
