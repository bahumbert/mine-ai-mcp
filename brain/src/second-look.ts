// The second look (spec 2026-12-27-fix-family-chat): before a chat answer goes out to a real player, the chat model reads
// what the character says and the job it takes on once more, against the children's rule. An unfit answer is written
// again once with the reason; one still unfit is held: nothing said, no job taken. A work answer's line is read the same
// way before it is said (`mayBeSaid`), and held when the check does not pass it. Logic only: `LlmMind` wires both.
// check-reads: brain/src/persona-texts/family-safe-check.txt
/// <reference path="./text-import.d.ts" />
import familyCheckText from "./persona-texts/family-safe-check.txt" with { type: "text" };
import { z } from "zod";
import { ModelUnavailable } from "./chat-model.ts";
import type { PromptPart } from "./prompt-budget.ts";
import { SendBack } from "./model-ask.ts";
import { WorkCalls } from "./agent/work-call.ts";
import type { ChatDecision, ChatInput, Mind } from "./mind.ts";
import type { Persona } from "./persona.ts";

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

/**
 * The answer as held: nothing said, no job taken; a stop stays a stop. What the player's own line says to an ask or a request
 * of this bot's (`lent`, `myRequest`, and with `theirJoin` a player's "join" to its invitation) stays: a leave taken back
 * or a yes must not be lost with the unfit words. A "join" to an asking or a vote is this bot's own word and is dropped.
 */
function held(decision: ChatDecision, theirJoin: boolean): ChatDecision {
  return {
    say: "",
    request: "",
    route: decision.route === "stop" ? "stop" : "talk",
    ...(decision.to !== undefined && { to: decision.to }),
    ...(decision.type !== undefined && { type: decision.type }),
    ...(decision.close !== undefined && { close: decision.close }),
    ...(decision.myRequest !== undefined && { myRequest: decision.myRequest }),
    ...(decision.lent !== undefined && { lent: decision.lent }),
    ...(decision.lentCounts !== undefined && { lentCounts: decision.lentCounts }),
    ...(decision.saidToAnother !== undefined && { saidToAnother: decision.saidToAnother }),
    ...(theirJoin && decision.join !== undefined && decision.saidToAnother !== true && { join: decision.join }),
    ...(decision.work !== undefined && { work: "none" }),
    secondLook: "held",
  };
}

/**
 * Whether a bot's line outside a chat answer (a work answer's `say`) may be said: the same check, on the line alone.
 * Never rejects and fails closed (an unfit line, an unread check, a model away: no, with one log line): the line is an
 * extra, so silence costs nothing. An aborted signal is a silent no.
 */
export async function mayBeSaid(
  persona: Persona,
  say: string,
  check: (parts: PromptPart[]) => Promise<Verdict>,
  signal: AbortSignal,
  log: (line: string) => void,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (!persona.settings.chatSafety) return true;
  const held = `[${persona.id}] second look: line not said:`;
  try {
    const verdict = await check(checkParts("", say, ""));
    if (signal.aborted) return false;
    if (!verdict.unfit) return true;
    log(`${held} unfit${verdict.why === "" ? "" : ` (${verdict.why})`}`);
  } catch (error) {
    const cause = error instanceof ModelUnavailable ? "the check model is away" : "the check was not read";
    if (!signal.aborted) log(`${held} ${cause} (${error instanceof Error ? error.message : String(error)})`);
  }
  return false;
}

/**
 * The checks of the lines the work loop awaits. A situation's step stops the open one, so it never waits behind it
 * (review 2026-12-31: a hit bot stood until the check answered).
 */
export class AwaitedLineChecks {
  private readonly calls = new WorkCalls();

  /** Ends the open check, if any, as a silent no. */
  stop(reason: Error): void { this.calls.stop(reason); }

  /** The line when it may be said; undefined when not, or when the check was stopped. */
  async passed(mind: Pick<Mind, "mayBeSaid">, persona: Persona, say: string, runSignal: AbortSignal): Promise<string | undefined> {
    const call = this.calls.begin();
    try {
      return (await mind.mayBeSaid(persona, say, AbortSignal.any([runSignal, call.signal]))) ? say : undefined;
    } finally { call.end(); }
  }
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
  const theirJoin = input.player?.kind === "answer";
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
        if (decision.route === "stop") return held(decision, theirJoin);
        throw error;
      }
      // After a send-back the answer was unfit: it is held, and the log says so (not that it is sent).
      if (sentBack) {
        log(stillUnfit);
        return held(decision, theirJoin);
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
    return held(decision, theirJoin);
  };
  // The model's rounds ran out after a send-back: the last answer is held, nothing said (a late failure is not a reply).
  const fallback = (error: unknown): ChatDecision | undefined => {
    const refused = /^\[LLM_(BAD_REPLY|SENT_BACK)\]/u.test(error instanceof Error ? error.message : "");
    if (!refused || signal.aborted || !sentBack || last === undefined) return undefined;
    log(stillUnfit);
    return held(last, theirJoin);
  };
  return { review, fallback };
}
