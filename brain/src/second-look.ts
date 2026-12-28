// The second look (spec 2026-12-27-fix-family-chat): before a chat answer goes out to a real player, the chat model reads
// what the character says and the job it takes on once more, against the children's rule. An unfit answer is written
// again once with the reason; one still unfit is held: nothing said, no job taken. Logic only: `LlmMind.chat` wires it.
// check-reads: brain/src/persona-texts/family-safe-check.txt
/// <reference path="./text-import.d.ts" />
import familyCheckText from "./persona-texts/family-safe-check.txt" with { type: "text" };
import { z } from "zod";
import { ModelUnavailable } from "./chat-model.ts";
import type { PromptPart } from "./prompt-budget.ts";
import { SendBack } from "./model-ask.ts";
import type { ChatDecision, ChatInput } from "./mind.ts";

/** The check's system text: the children's rule the model reads each answer by. */
export const FAMILY_CHECK_PROMPT = familyCheckText.trim();

/** What the check says about one answer: unfit for children, and why in a few words (at most 80 characters). */
export interface Verdict {
  readonly unfit: boolean;
  readonly why: string;
}

// Both booleans are required: a reply without one is a repair round, never read as fit (the job and the line are judged apart).
const verdictSchema = z.object({ job_unfit: z.boolean(), say_unfit: z.boolean(), why: z.string().default("") });

/** Reads the check's JSON answer: unfit when the job or the `say` is; its `why` is one line (its whitespace collapsed) of at most 80 characters. */
export function readVerdict(json: unknown): Verdict {
  const { job_unfit, say_unfit, why } = verdictSchema.parse(json);
  return { unfit: job_unfit || say_unfit, why: why.replace(/\s+/gu, " ").trim().slice(0, 80) };
}

/** The check's one part: the player's line, the character's `say` and its job, as the check reads them. */
export function checkParts(playerLine: string, say: string, job: string): PromptPart[] {
  const text = `Player's line: ${JSON.stringify(playerLine)}\n"say": ${JSON.stringify(say)}\n"job": ${JSON.stringify(job)}`;
  return [{ key: "check", maxLevel: 0, render: () => text }];
}

/** The job an answer takes on for the check: its request when it acts, stops or is later; "" otherwise. Task 4 reads it too. */
export function jobOf(decision: ChatDecision): string {
  return decision.route === "act" || decision.route === "later" || decision.route === "stop" ? decision.request : "";
}

/** The answer as held: nothing said, no job taken; a stop stays a stop. */
function held(decision: ChatDecision): ChatDecision {
  return {
    say: "",
    request: "",
    route: decision.route === "stop" ? "stop" : "talk",
    ...(decision.to !== undefined && { to: decision.to }),
    ...(decision.type !== undefined && { type: decision.type }),
    ...(decision.close !== undefined && { close: decision.close }),
    ...(decision.myRequest !== undefined && { myRequest: decision.myRequest }),
    ...(decision.work !== undefined && { work: "none" }),
    secondLook: "held",
  };
}

/**
 * The second look for one chat call: `review` is the `ask` option that checks each read answer; `fallback` is the answer
 * to send when the model's rounds run out after a send-back (its last read answer, held). Undefined when nothing is checked:
 * a line from another agent, the chat safety rule off.
 */
export function secondLook(
  input: ChatInput,
  check: (parts: PromptPart[]) => Promise<Verdict>,
  signal: AbortSignal,
  log: (line: string) => void,
): { readonly review: (decision: ChatDecision) => Promise<ChatDecision>; readonly fallback: (error: unknown) => ChatDecision | undefined } | undefined {
  if (!input.persona.settings.chatSafety || input.fromAgent === true) return undefined;
  const who = input.persona.id;
  const stillUnfit = `[${who}] second look: still unfit: nothing said to ${input.message.username}, no job taken`;
  let sentBack = false;
  let last: ChatDecision | undefined;
  const review = async (decision: ChatDecision): Promise<ChatDecision> => {
    last = decision;
    const job = jobOf(decision);
    // Written again into silence: nothing to check, but the answer was unfit, so it is journaled as rewritten.
    if (decision.say.trim() === "" && job.trim() === "") return sentBack ? { ...decision, secondLook: "rewritten" } : decision;
    let verdict: Verdict;
    try {
      verdict = await check(checkParts(input.message.message, decision.say, job));
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof ModelUnavailable) {
        if (decision.route === "stop") return held(decision);
        throw error;
      }
      // After a send-back the answer was unfit: it is held, and the log says so (not that it is sent).
      if (sentBack) {
        log(stillUnfit);
        return held(decision);
      }
      log(`[${who}] second look not done (${error instanceof Error ? error.message : String(error)}): the answer is sent`);
      return { ...decision, secondLook: "unchecked" };
    }
    if (!verdict.unfit) return sentBack ? { ...decision, secondLook: "rewritten" } : decision;
    if (!sentBack && decision.route !== "stop") {
      sentBack = true;
      const reason = verdict.why === "" ? "" : ` (${verdict.why})`;
      throw new SendBack(`"say" or "request" is not fit for children${reason}: say no to that part in one short line, name no price for it, and leave it out of "request"; when nothing else was asked, "route" is "talk" and "request" is ""`, "family-unfit");
    }
    log(stillUnfit);
    return held(decision);
  };
  // The model's rounds ran out after a send-back: the last answer is held, nothing said (a late failure is not a reply).
  const fallback = (error: unknown): ChatDecision | undefined => {
    const refused = /^\[LLM_(BAD_REPLY|SENT_BACK)\]/u.test(error instanceof Error ? error.message : "");
    if (!refused || signal.aborted || !sentBack || last === undefined) return undefined;
    log(stillUnfit);
    return held(last);
  };
  return { review, fallback };
}
