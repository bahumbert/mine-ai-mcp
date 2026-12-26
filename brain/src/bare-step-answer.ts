// Reads what a work reply wrote inside its "step": a bare `{ done }` or `{ give_up }`, and a line (`say`); shared by the brain and the benches.
import { z } from "zod";
import { stepSchema } from "./actions.ts";

/**
 * The line a model put inside its "step" (bench 2026-12-24, gemma4:12b: a deciding hit's answer carried it there in 11
 * of 13 unwarned fights, and the strict step schema refused the whole reply). A plain object with a string `say` gives
 * that object without the key and the line, a blank one too; any other input comes back unchanged, with no `say`. A skill
 * whose own schema takes `say` (words it sends itself) keeps it.
 */
export function splitNestedSay(step: unknown): { readonly step: unknown; readonly say?: string } {
  if (typeof step !== "object" || step === null || Array.isArray(step) || !("say" in step) || typeof step.say !== "string") return { step };
  if ("skill" in step && stepSchema.options.some((option) => "say" in option.shape && option.shape.skill.value === step.skill)) return { step };
  const { say, ...rest } = step;
  return { step: rest, say };
}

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
