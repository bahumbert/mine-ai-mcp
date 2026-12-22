// Reads a bare `{ done }` or `{ give_up }` written inside a work reply's "step", shared by the brain and the benches.
import { z } from "zod";

/**
 * A "step" that is a bare answer, not a step: exactly `{ done }` or `{ give_up }` with only that text (bench 2026-12-19
 * for done; bench 2026-12-22, gemma4:12b, 3 of 20 answers for give_up). Null for any other shape. The benches read
 * replies with this too, so they count what production does.
 */
export function bareStepAnswer(step: unknown): { kind: "done" | "give_up"; text: string } | null {
  const done = z.strictObject({ done: z.string() }).safeParse(step);
  if (done.success) return { kind: "done", text: done.data.done };
  const giveUp = z.strictObject({ give_up: z.string() }).safeParse(step);
  if (giveUp.success) return { kind: "give_up", text: giveUp.data.give_up };
  return null;
}
