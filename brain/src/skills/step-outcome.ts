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

/** The "after it:" clause of a succeeded result: `; after it: <afterGoal>`, or "" when the result says nothing after the goal. */
export function afterGoalClause(result: ActOutcome["result"]): string {
  const after = afterGoalOf(result);
  return after === null ? "" : `; after it: ${after}`;
}

/** The "part done:" wording of a counted part of a goal: `part done: <detail>`. */
export function partDoneDetail(detail: string): string {
  return `part done: ${detail}`;
}

/** The action settled with a result the step can read: it reached its goal (`succeeded`) or a counted part of it (`partial`). */
export function answered(outcome: ActOutcome): boolean {
  return outcome.status === "succeeded" || outcome.status === "partial";
}

/** What a walk refused while a mob in sight holds the bot in cover carries (`src/survival/state/cover-obligation.ts`); it ends `failed`, inside `[NAVIGATION_STOPPED]`. */
const COVER_ROUTE_REFUSED = "[COVER_ROUTE_REFUSED]";

/** What a resumed deposit under a put grant carries after a reflex cut it (`src/actions/use-container/contract.ts` `putCut`). */
export const PUT_CUT = "[CONTAINER_PUT_CUT]";

/**
 * The survival reflex had the body: the action was refused, or cancelled, or its route out of cover was refused, or its
 * deposit was cut and the resumed attempt refused. The action did not fail by its own fault. A caller reads its own stop
 * first: that cancel is the agent's.
 */
export function bodyTaken(outcome: ActOutcome): boolean {
  return outcome.status === "refused" || outcome.status === "cancelled" || [COVER_ROUTE_REFUSED, PUT_CUT].some((code) => outcome.error?.includes(code) === true);
}

/**
 * The step result of one settled action: `doneDetail` (a fixed text, or a function of the action's result) and `extra` parts for a
 * succeeded answer, then `after it: <afterGoal>`; `part done: <error>` and the parts for a partial one (done, `partly`); the error
 * and the parts for the rest (failed). The caller decides first whether a stop hides the answer: `answered`.
 */
export function stepOf(tool: ForegroundTool, outcome: ActOutcome, doneDetail: string | ((result: unknown) => string), extra?: (result: unknown) => readonly string[]): SkillResult {
  const parts = extra?.(outcome.result) ?? [];
  if (outcome.status === "succeeded") {
    const done = typeof doneDetail === "function" ? doneDetail(outcome.result) : doneDetail;
    const after = afterGoalClause(outcome.result).replace(/^; /, "");
    return { status: "done", detail: [done, ...parts, after].filter((part) => part !== "").join("; ") };
  }
  if (outcome.status === "partial") return { status: "done", partly: true, detail: [partDoneDetail(outcome.error ?? `${tool} partial`), ...parts].join("; ") };
  return { status: "failed", detail: [outcome.error ?? `${tool} ${outcome.status}`, ...parts].join("; ") };
}
