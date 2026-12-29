// The chat tier's user message as parts, in the order the model reads them; `llm-mind.ts` fits them into the budget.
import { describeConversation, namesToKeep } from "./chat-addressing.ts";
import { speakerOrdersNote, unreadLinesNote } from "./chat-limit-notes.ts";
import { conversationBlock } from "./conversation/prompts.ts";
import type { LocalizedChat } from "./llm-mind.ts";
import type { ChatInput } from "./mind.ts";
import { feelings } from "./persona-feelings.ts";
import type { PromptPart } from "./prompt-budget.ts";
import { historyPart, situationParts } from "./prompt-parts.ts";
import { chestLines } from "./relations/chest-chat-lines.ts";
import { requestsBlock } from "./relations/prompts.ts";
import { needLine, playerBlock, villageFactsLine, villageOfferBlock, voteBlock } from "./village/prompts.ts";

/**
 * How far a heard line came from, when the server said so; past the talk range it says so too (owner 2026-10-18:
 * a fact, so she can weigh that a plain answer will not reach the speaker; live, she rarely shouted without it).
 */
function heardFrom(distance: number | undefined, farAway: boolean, localizedChat: LocalizedChat | undefined): string {
  if (distance === undefined) return farAway ? ` from far away${localizedChat === undefined ? "" : " (beyond your talk range)"}` : "";
  const beyond = localizedChat !== undefined && distance > localizedChat.range ? " (beyond your talk range)" : "";
  return ` from ${Math.round(distance)} blocks away${beyond}`;
}

/**
 * The chat tier's user message as parts: the situation, what she is doing, the chat so far, what the history shows about
 * the message, the conversation, relations and request blocks, the notes on the speaker, and the message itself (never
 * shrunk).
 */
export function chatParts(input: ChatInput, canWait: boolean, localizedChat?: LocalizedChat): PromptPart[] {
  const { message } = input;
  const channel = message.channel === "whisper" ? "whispers to you" : message.addressed ? "says in chat, naming you" : "says in chat";
  const fixed = (key: string, text: string): PromptPart => ({ key, maxLevel: 0, render: () => text });
  return [
    ...situationParts(input.snapshot, input.activity, input.places, { areas: input.areas, self: input.persona.username, claims: input.claims ?? [] }, namesToKeep(input), input.combatStance),
    // Her pen's census, so a question about her animals is answered from it (plan 2026-12-20-ranching-r1-fixes R6).
    { key: "pen", maxLevel: 0, render: () => input.pen === undefined ? "" : `Your pen: ${input.pen}` },
    // Live 2026-10-03, farming on her own goal: "I'll build it right after this harvest!" while taking the order on at
    // once. The reply is written from what she knows: that it stops now.
    { key: "taking-on", maxLevel: 0, render: () => canWait || input.activity === "idle" ? "" : "What you are doing now is your own: taking a request on (act) stops it at once: you start right away, gladly or not, and never finish it first." },
    historyPart(input.history),
    // What the history shows about this message, as facts the model weighs when it reads who the line is for (spec
    // 2026-10-09-chat-handling, B): they were corrections sent back after the reply.
    { key: "conversation", maxLevel: 0, render: () => describeConversation(input) },
    fixed("this-conversation", input.conversation === undefined ? "" : conversationBlock(input.conversation)),
    fixed("relations", input.relations === undefined ? "" : input.relations.block),
    fixed("requests", input.relations?.requests === undefined ? "" : requestsBlock(message.username, input.relations.requests)),
    // The speaker's chest ask and open grant (spec 2026-12-23-collab-s2a-chests D4): the lines that name the "lend" answer.
    fixed("lending", chestLines(message.username, input.chest, input.relations?.refuses === true)),
    // Living together (spec D5): the agreement's facts, then the open offer with its feeling line right under it, by the message.
    fixed("village-facts", villageFactsLine(input.village)),
    // The feelings sit with the line too: in the system prompt alone they were lost under a long situation (ticket 10).
    fixed("feelings", input.persona.preferences === undefined ? "" : `How you feel about work: ${feelings(input.persona)}. Your line may show it about the work asked, even when you take it on.`),
    fixed("unread-lines", input.unreadLines === undefined || input.unreadLines <= 0 ? "" : unreadLinesNote(input.unreadLines, message.username)),
    fixed("speaker-orders", input.speakerOrders === undefined ? "" : speakerOrdersNote(input.speakerOrders, message.username)),
    fixed("village-offer", villageOfferBlock(input.village, input.vote)),
    // The speaker's village vote, where the open offer it replaces would be (spec 2026-12-23-collab-s4-votes D3).
    fixed("vote", voteBlock(input.vote)),
    // A player speaker who is no member: what they may ask here, or where they stand (spec 2026-12-29-players-in-villages D4).
    fixed("player-join", playerBlock(input.player)),
    // A member's need, by the message as the open offer is (spec 2026-12-23-collab-s2b-needs D5).
    fixed("need", needLine(input.need, input.relations?.refuses === true)),
    // The language rule sits with the line too: in the system prompt alone, French lines got English answers (live
    // 2026-10-07).
    { key: "message", maxLevel: 0, render: () => `New message: ${message.username} ${channel}${heardFrom(message.distance, input.heardFarAway === true, localizedChat)}: ${JSON.stringify(message.message)}\n("say" is written in this message's language, the one you name in "language".)` },
  ];
}
