// One model call of the mind, with its repair rounds for a reply that is not the JSON asked for and its send-backs for a
// well-formed reply a content check refuses.
import { z } from "zod";
import type { ModelCall } from "./brain-log.ts";
import type { ChatModel, ChatTurn } from "./chat-model.ts";
import { extractJsonObject } from "./model-reply-checks.ts";
import { elapsedSince, monotonicNow } from "./monotonic-clock.ts";

const REPAIR_ROUNDS = 2;
const SEND_BACK_ROUNDS = 4;

/**
 * A content check refusing a well-formed reply: it goes back with its message, outside the format budget. `reason` is the check's stable id, kept in the call's record and never shown to the model.
 * `key` is what `LlmMind`'s `sendBackOnce` gives it once by, per objective (default: the reason). A `SendBack` thrown
 * directly, without `sendBackOnce`, is not deduplicated.
 */
export class SendBack extends Error {
  constructor(message: string, readonly reason: string, readonly key: string = reason) { super(message); }
}

/**
 * One model call, plus up to {@link REPAIR_ROUNDS} repair rounds when the answer is not the JSON we asked for, and up to
 * {@link SEND_BACK_ROUNDS} more when a content check sends it back ({@link SendBack}): the checks do not eat the format budget (C21).
 * `learn` hears the counts of the first reply only (a repair round's count is not a sample), whether `report` is set or not.
 */
export async function ask<T>(
  model: ChatModel, system: string, request: string, signal: AbortSignal, read: (json: unknown, attempt: number) => T,
  options: { report?: (call: Omit<ModelCall, "tier" | "budget">) => void; learn?: (promptTokens: number | null, contextTokens: number | null) => void; badReplyFallback?: T },
): Promise<T> {
  const turns: ChatTurn[] = [{ role: "system", content: system }, { role: "user", content: request }];
  const replies: string[] = [];
  const started = monotonicNow();
  let promptTokens: number | null = null;
  let contextTokens: number | null = null;
  let replyTokens = 0;
  let replyTokensKnown = true;
  let problem = "";
  let formatFailures = 0;
  let sendBacks = 0;
  const reasons: string[] = [];
  let waitMs: number | null = null;
  const done = (outcome: { result: unknown } | { error: string }) => options.report?.({
    model: model.name, ms: elapsedSince(started), turns: [...turns], replies, promptTokens, contextTokens, replyTokens: replyTokensKnown ? replyTokens : null,
    ...(waitMs === null ? {} : { waitMs }), ...(formatFailures + sendBacks === 0 ? {} : { rounds: { repairs: formatFailures, sendBacks, reasons: [...reasons] } }), ...outcome,
  });
  for (;;) {
    let text: string;
    try {
      const reply = await model.complete(turns, signal);
      if (typeof reply.waitMs === "number") waitMs = (waitMs ?? 0) + reply.waitMs;
      if (typeof reply.replyTokens === "number") replyTokens += reply.replyTokens;
      else replyTokensKnown = false;
      if (replies.length === 0) options.learn?.(reply.promptTokens, reply.contextTokens ?? null);
      text = reply.text;
      if (reply.promptTokens !== null) promptTokens = Math.max(promptTokens ?? 0, reply.promptTokens);
      contextTokens = reply.contextTokens ?? contextTokens;
    } catch (error) {
      // A call held for a slot and then aborted tells how long it was held (`track`).
      const held = typeof error === "object" && error !== null && "waitMs" in error ? error.waitMs : undefined;
      if (typeof held === "number") waitMs = (waitMs ?? 0) + held;
      done({ error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    replies.push(text);
    try {
      const result = read(JSON.parse(extractJsonObject(text)), replies.length);
      done({ result });
      return result;
    } catch (error) {
      if (options.badReplyFallback !== undefined && replies.length >= 2) {
        done({ result: options.badReplyFallback });
        return options.badReplyFallback;
      }
      problem = error instanceof z.ZodError ? z.prettifyError(error) : error instanceof Error ? error.message : String(error);
      if (error instanceof SendBack) { sendBacks += 1; reasons.push(error.reason); }
      else formatFailures += 1;
      if (formatFailures > REPAIR_ROUNDS || sendBacks > SEND_BACK_ROUNDS) {
        const failure = `[${formatFailures > REPAIR_ROUNDS ? "LLM_BAD_REPLY" : "LLM_SENT_BACK"}] ${model.name}: ${problem}`;
        done({ error: failure });
        throw new Error(failure);
      }
      turns.push({ role: "assistant", content: text }, { role: "user", content: `That was not valid (${problem}). Reply with only the corrected JSON object.` });
    }
  }
}
