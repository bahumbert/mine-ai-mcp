// How one action's answer becomes a step (plan 2026-12-20-goal-met-reads-done Task 5): succeeded is done (with what came after the
// goal), partial is part done (a counted part of the goal), anything else is failed. A skill reads the answer here before it reads
// its own stop: a step whose action answered is never read as stopped because the agent set it aside after the answer.
import { z } from "zod";
import type { ActOutcome } from "../body.ts";
import type { ForegroundTool } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";

const afterGoalSchema = z.object({ afterGoal: z.string() });

/** What stopped or failed after the goal was met (`afterGoal` of a succeeded result, `src/actions/action.ts`), or null when the result says nothing. */
export function afterGoalOf(result: ActOutcome["result"]): string | null {
  const parsed = afterGoalSchema.safeParse(result);
  return parsed.success ? parsed.data.afterGoal : null;
}

/** The action settled with a result the step can read: it reached its goal (`succeeded`) or a counted part of it (`partial`). */
export function answered(outcome: ActOutcome): boolean {
  return outcome.status === "succeeded" || outcome.status === "partial";
}

/**
 * The step result of one settled action: `doneDetail` (a fixed text, or a function of the action's result) and `extra` parts for a
 * succeeded answer, then `after it: <afterGoal>`; `part done: <error>` and the parts for a partial one (done, `partly`); the error
 * and the parts for the rest (failed). The caller decides first whether a stop hides the answer: `answered`.
 */
export function stepOf(tool: ForegroundTool, outcome: ActOutcome, doneDetail: string | ((result: unknown) => string), extra?: (result: unknown) => readonly string[]): SkillResult {
  const parts = extra?.(outcome.result) ?? [];
  if (outcome.status === "succeeded") {
    const after = afterGoalOf(outcome.result);
    const done = typeof doneDetail === "function" ? doneDetail(outcome.result) : doneDetail;
    return { status: "done", detail: [done, ...parts, after === null ? null : `after it: ${after}`].filter((part) => part !== null && part !== "").join("; ") };
  }
  if (outcome.status === "partial") return { status: "done", partly: true, detail: [`part done: ${outcome.error ?? `${tool} partial`}`, ...parts].join("; ") };
  return { status: "failed", detail: [outcome.error ?? `${tool} ${outcome.status}`, ...parts].join("; ") };
}
