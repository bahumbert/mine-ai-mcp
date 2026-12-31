/** The summary call of an ended talk: it stands in the model queue's line, and only its wait for a slot is limited (spec 2026-12-26-l7-talk-cost D2). */
import type { CompleteOptions } from "../chat-model.ts";
import type { Gist, GistInput, Mind } from "../mind.ts";

/** A talk's summary waits this long for a model slot before the fallback is written. */
const SUMMARY_SLOT_WAIT_MS = 120_000;

/**
 * Asks for the summary at once: the model queue holds the call until its turn. It is given up on when no slot was granted
 * within {@link SUMMARY_SLOT_WAIT_MS}, and at any time by a signal of `stops`. Rejects then, and when the call fails.
 */
export async function sumUp(mind: Mind, input: GistInput, stops: readonly (AbortSignal | undefined)[]): Promise<Gist> {
  const late = new AbortController();
  const limit = setTimeout(() => late.abort(new Error("no model slot came free for the talk's summary in time")), SUMMARY_SLOT_WAIT_MS);
  // Told by the model queue when the call has its slot: from then on the model client's own time limit holds.
  const queued: GistInput & Pick<CompleteOptions, "granted"> = { ...input, granted: () => clearTimeout(limit) };
  try {
    return await mind.sumUpConversation(queued, AbortSignal.any([late.signal, ...stops.filter((stop) => stop !== undefined)]));
  } finally {
    clearTimeout(limit);
  }
}
