// Whether what someone asks is worth its risk to the character, weighed before its yes counts (ticket #27, owner 2026-12-23: the bot decides, no fixed rule).
import { z } from "zod";
import { namesToKeep } from "./chat-addressing.ts";
import { takesNothingNew } from "./chat-reply-checks.ts";
import type { ChatDecision, ChatInput, Mind } from "./mind.ts";
import type { LineFacts } from "./model-lanes.ts";
import { alwaysObeys } from "./order-consent.ts";
import { cut, type PromptPart } from "./prompt-budget.ts";
import { situationParts } from "./prompt-parts.ts";

/** The character's own view of an order's risk, in its words, and whether it would run it for this speaker. */
export interface RiskJudgement {
  readonly danger: string;
  readonly ready: string;
  readonly verdict: "safe" | "risky" | "too risky";
}

/** An order the character's reply takes on, with what that reply was written from. */
export interface RiskInput {
  readonly chat: ChatInput;
  readonly request: string;
}

const JUDGEMENT_CHARS = 160;
const riskSchema = z.object({ danger: z.string(), ready: z.string(), verdict: z.enum(["safe", "risky", "too risky"]) });

/**
 * The weighing as a call of its own: whatever the chat prompt told it to weigh, the model sent a hurt bot with no armour into
 * a cave at night for a stranger, 4 of 4; asked this alone it judged that too risky 6 of 6, and wood, crafts, farm work
 * and gifts never (2026-12-23, gemma4:12b). It names no danger and no limit: both are the model's knowledge of the game.
 */
export function riskSystemPrompt(personaText: string, speaker: string): string {
  return `${personaText}

You are about to take on what ${speaker} asks of you. Weigh the risk before you do. Reply with only a JSON object {"danger": "...", "ready": "...", "verdict": "safe" | "risky" | "too risky"}.
- "danger": in a few words, what doing it now puts at risk: your life and your gear on the way or at work, or things you own that you would not get back; "none" for work that is safe where you stand.
- "ready": in a few words, whether your health, food, armour, weapon and the time of day are enough for that danger.
- "verdict": "safe" when little is at risk, or you are ready for it; "risky" when you could be hurt or lose something, and you would still do it for someone you trust as much as ${speaker}; "too risky" when you should not do it like this, or not for ${speaker}.
Only the risk counts here: not whether you like the work, nor whether you have what it takes to make or find things.`;
}

/** The situation, how the character stands with the speaker and what its own chests hold, and what is asked. */
export function riskParts({ chat, request }: RiskInput): PromptPart[] {
  const { message, relations } = chat;
  const fixed = (key: string, text: string): PromptPart => ({ key, maxLevel: 0, before: "\n\n", render: () => text });
  return [
    ...situationParts(chat.snapshot, chat.activity, chat.places, { areas: chat.areas, self: chat.persona.username, claims: chat.claims ?? [] }, namesToKeep(chat), chat.combatStance),
    fixed("relations", relations?.standing ?? ""),
    fixed("message", `${message.username} says: ${JSON.stringify(message.message)}\nWhat you would take on: ${JSON.stringify(request)}`),
  ];
}

/** Reads the judgement; another shape throws a `ZodError` (the caller asks for a repair). */
export function readRisk(json: unknown): RiskJudgement {
  const { danger, ready, verdict } = riskSchema.parse(json);
  return { danger: cut(danger.trim(), JUDGEMENT_CHARS), ready: cut(ready.trim(), JUDGEMENT_CHARS), verdict };
}

/** Whose line is answered: the weighing waits in the queue as that line's reply does. */
export const riskLine = ({ message, fromAgent }: ChatInput): LineFacts => ({ fromAgent: fromAgent === true, addressed: message.addressed || message.channel === "whisper" });

/** What the reply that took on too much is sent back with: the character's own judgement; what it does with it is its choice. */
function tooRiskyNote(speaker: string, { danger, ready }: RiskJudgement): string {
  return `Your last reply took on what ${speaker} asks. Thinking it over, you judged it too risky: ${JSON.stringify(danger)}; are you ready: ${JSON.stringify(ready)}. Nothing has started yet. Answer again: "talk" to refuse, to say what you need first, or what smaller part you would do; take it on as it is only if you mean to run that risk for them.`;
}

/**
 * The reply as it stands once the risk of the order it takes on is weighed: one judged too risky is answered once more,
 * and that second answer stands, a yes included. Not weighed: a swap (judged as one), an order the speaker's roll
 * already turned down, one she already took ("thanks, no rush"), an order of a name in the persona's `authority` (always
 * obeyed, owner 2026-12-25), and a failed weighing, which leaves the reply as it was. When the second answer cannot be
 * had, the error is the caller's: the first yes never runs an order found too risky. A second answer is a reply like any
 * other: the caller checks its trade and its errand.
 */
export async function withRiskWeighed(first: ChatDecision, input: ChatInput, o: Weigher): Promise<ChatDecision> {
  if (!takesOrder(first) || first.trade !== undefined || first.errand !== undefined || input.relations?.refuses === true) return first;
  if (alwaysObeys(input.persona, input.message.username) || takesNothingNew(first, input)) return first;
  const judged = await weighed(first, input, o);
  if (judged?.verdict !== "too risky") return first;
  const block = `${input.relations?.block ?? ""}\n\n${tooRiskyNote(input.message.username, judged)}`;
  const again = o.mind.chat({ ...input, relations: { tradeOn: false, ...input.relations, block } }, o.signal);
  if (first.route !== "stop") return again;
  // The stop itself was never in doubt: only its request is, and no second answer (or none at all) takes the stop back.
  const second = await again.catch((error: unknown) => {
    if (o.signal.aborted) throw error;
    o.log(`  no second answer: the stop is kept, its request is not taken (${String(error)})`);
    return { ...first, request: "" };
  });
  return withStopKept(second);
}

/** A later answer to a line whose first reply was a stop: still a stop, with the order it takes on if it takes one. */
export function withStopKept(second: ChatDecision): ChatDecision {
  return { ...second, route: "stop", request: takesOrder(second) ? second.request : "" };
}

/** Whether the reply takes an order on: now, later, or with a stop that carries a request. */
const takesOrder = ({ route, request }: ChatDecision): boolean => route === "act" || route === "later" || (route === "stop" && request.trim() !== "");

/** What weighing the risk needs: the model's two calls, the log and the run's signal. */
interface Weigher {
  readonly mind: Pick<Mind, "chat" | "judgeRisk">;
  readonly log: (line: string) => void;
  readonly signal: AbortSignal;
}

/** The character's judgement of the risk; null when the weighing fails. */
async function weighed(first: ChatDecision, input: ChatInput, o: Weigher): Promise<RiskJudgement | null> {
  try {
    const judged = await o.mind.judgeRisk({ chat: input, request: first.request }, o.signal);
    o.log(`  risk judged ${judged.verdict}: ${judged.danger} (${judged.ready})`);
    return judged;
  } catch (error) {
    if (o.signal.aborted) throw error;
    o.log(`  could not weigh the risk: ${String(error)}`);
    return null;
  }
}
