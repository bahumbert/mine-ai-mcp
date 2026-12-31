// Which lane of the model queue, which priority and which urgency each model call gets, and when slots can be held back for bot chat (spec 2026-12-23-chat-lane D1; replaces 2026-11-18 D1, D2).
import type { MindTier } from "./brain-log.ts";
import type { ModelLane } from "./chat-model.ts";
import type { ChatInput } from "./mind.ts";

/** What the chat tier knows about the line it answers, which decides how soon the answer is wanted. */
export interface LineFacts {
  /** The speaker is another agent of the project, not a person. */
  readonly fromAgent: boolean;
  /** The line is to this bot: it names her, or it is a whisper. */
  readonly addressed: boolean;
}

/** The facts of the line a chat request answers: its reply and every judging that goes with it wait in the queue alike. */
export const lineFactsOf = ({ message, fromAgent }: Pick<ChatInput, "message" | "fromAgent">): LineFacts => ({ fromAgent: fromAgent === true, addressed: message.addressed || message.channel === "whisper" });

/**
 * Why `chatSlots` (the most slots bot chat may hold at once) cannot be used, or null when it can: a whole number from 0,
 * below the slots, and 0 when the slots are unknown (a slot count is needed to cap part of them).
 */
export function chatSlotsRefusal(slots: number | null, chatSlots: number): string | null {
  if (!Number.isInteger(chatSlots) || chatSlots < 0) return `${chatSlots} is not a whole number from 0`;
  if (chatSlots === 0) return null;
  if (slots === null) return `${chatSlots} bot chat slots cannot be capped when the model slots are unknown (set --model-slots)`;
  if (chatSlots >= slots) return `${chatSlots} bot chat slots leave no slot for the other calls (${slots} model slots); use fewer than ${slots}`;
  return null;
}

/** The lane, the order and whether a call is urgent (a person's line) of a model call. */
export interface CallPlace {
  readonly lane: ModelLane;
  /** Lower goes first when a slot frees (spec 2026-11-18 D2). */
  readonly priority: number;
  /** Present only when true: a person's line, which takes any idle slot (spec 2026-12-23-chat-lane D2). */
  readonly urgent?: boolean;
}

/**
 * The lane, the order and the urgency of a model call (spec 2026-12-23-chat-lane D1; lower priority goes first). A
 * person's line to the bot is urgent at 0, to everyone at 1 (every bot in range asks): it takes any idle slot. The bot's
 * own chat shares the bot chat cap: 1 narration (a person waits for "done"), 1.5 a conversation opening the bot needs (a
 * trade ask: its work waits for it), 2 another agent's line, 2.5 an ended talk's summary (`memory`: behind the other
 * agents' lines, so their replies do not wait behind it; spec 2026-12-26-l7-talk-cost D2, plan 2026-12-27-l7-live-findings
 * T2), 3 a conversation opening (read at leisure). A sign is part of an action (3), goals, work and the order check the
 * bots' own pace (4).
 */
export function tierCall(tier: MindTier, line?: LineFacts, talk?: { readonly need?: boolean; readonly memory?: true }): CallPlace {
  switch (tier) {
    case "chat":
      if (line === undefined) return { lane: "chat", priority: 0 };
      if (line.fromAgent) return { lane: "chat", priority: 2 };
      return { lane: "chat", priority: line.addressed ? 0 : 1, urgent: true };
    case "narrate":
      return { lane: "chat", priority: 1 };
    case "conversation":
      if (talk?.memory === true) return { lane: "chat", priority: 2.5 };
      return { lane: "chat", priority: talk?.need === true ? 1.5 : 3 };
    case "sign":
      return { lane: "shared", priority: 3 };
    case "goal":
    case "work":
    case "check":
      return { lane: "shared", priority: 4 };
  }
}
