// The gift question: one short call after a talk reply with no trade, asking whether a gift was taken. The chat prompt says
// nothing of gifts, since each sentence added to it moved how other lines are read (plan
// 2026-12-23-relation-score-range-a7 Task 41).
import type { ModelCall } from "../brain-log.ts";
import type { ChatModel } from "../chat-model.ts";
import type { ChatDecision, ChatInput, TradeDecision } from "../mind.ts";
import type { PromptPart } from "../prompt-budget.ts";
import { sideText } from "./items.ts";
import { giftQuestion, parseGift } from "./prompts.ts";

/**
 * Whether the question follows this reply: a talk for her that carries no trade, from no other agent (a bot's gift is an
 * offer on the board) and with no swap open (goods handed over then are its payment).
 */
function asksAboutGift(input: ChatInput, decision: ChatDecision): boolean {
  const { relations, persona } = input;
  if (relations?.tradeOn !== true || relations.swapOpen === true || input.fromAgent === true) return false;
  // A player's yes to my chest ask (`lent`) is items in their chest, not a gift they toss.
  if (decision.route !== "talk" || decision.say.trim() === "" || decision.trade !== undefined || decision.lent !== undefined) return false;
  return decision.to?.some((name) => name.toLowerCase() === persona.username.toLowerCase()) === true;
}

export interface GiftCall {
  /** The chat call's user message as sent: repeated before the question, so the server's cached prompt is reused. */
  readonly sent: string;
  /** One model call on the chat call's model, system prompt and lane, with no repair round. */
  readonly ask: (parts: readonly PromptPart[], read: (json: unknown) => TradeDecision | null) => Promise<TradeDecision | null>;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

/** `decision` with the gift the question finds. Any answer but a gift in bounds, and any failure but an abort, leaves the reply as it was. */
export async function withGiftAsked(input: ChatInput, decision: ChatDecision, call: GiftCall): Promise<ChatDecision> {
  if (!asksAboutGift(input, decision)) return decision;
  const question = giftQuestion(input.message.username, decision.say, input.persona.username);
  const parts: PromptPart[] = [{ key: "chat-call", maxLevel: 0, render: () => call.sent }, { key: "gift-question", maxLevel: 0, render: () => question }];
  try {
    const gift = await call.ask(parts, parseGift);
    return gift === null ? decision : { ...decision, trade: gift, tradeFromGiftQuestion: true };
  } catch (error) {
    if (call.signal.aborted) throw error;
    call.log(`[${input.persona.id}] gift question failed, the reply stands: ${error instanceof Error ? error.message : String(error)}`);
    return decision;
  }
}

/** What the question's record says it found. */
export const giftWords = (gift: TradeDecision | null): string => gift === null ? "no gift" : `gift: ${sideText(gift.get)}`;

/** `model` for one reply only: the repair round a reply that is no JSON would draw fails here and never reaches it. */
export function answeringOnce(model: ChatModel): ChatModel {
  let asked = false;
  return {
    name: model.name,
    complete: async (turns, signal, options) => {
      if (asked) throw new Error("the reply is not JSON; no repair round");
      asked = true;
      return model.complete(turns, signal, options);
    },
  };
}

type CallRecord = Omit<ModelCall, "tier" | "budget">;

/**
 * The record of a call asked for one reply: the repair turn `ask` wrote after it was never sent. Its result is written as
 * words, which the monitor shows as they are (an object on the chat tier is read there as a reply with a route).
 */
export function asOneRound<T>({ turns, rounds: _unsent, ...call }: CallRecord, recordAs: (result: T) => string): CallRecord {
  return { ...call, turns: turns.slice(0, 2), ...("result" in call && { result: recordAs(call.result as T) }) };
}
