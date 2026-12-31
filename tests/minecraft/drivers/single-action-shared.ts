import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";

const requestSchema = z.strictObject({
  action: z.string().trim().min(1),
  input: z.record(z.string(), z.unknown()),
  expect: z.strictObject({
    // "settled": any result the action itself returned (succeeded, partial or failed); the world goals judge the outcome.
    status: z.enum(["succeeded", "partial", "failed", "settled"]),
    errorContains: z.string().min(1).optional(),
    interruptionContains: z.string().min(1).optional(),
    // The text a met goal carries after it (`afterGoal` of a succeeded result): only a succeeded result has one.
    afterGoalContains: z.string().min(1).optional(),
  }).default({ status: "succeeded" }),
});

/**
 * One action and its expected result belong in YAML, including deliberate
 * refusals. Mine Labs separately checks the declared world goals. Expecting
 * failure must never turn a runtime failure or cancellation into a passing test.
 * The shared body of `single-action.ts`'s `run`, for drivers that run one action and add checks around it.
 */
export async function runSingleAction(context: ScenarioContext): Promise<ClientCompletion> {
  const { action, input, expect } = requestSchema.parse(context.scenario.params);
  const output = await context.call(action, arenaActionInput(input, context.arena));
  const { result } = output;
  if (("kind" in result && result.kind === "runtime_failure") || result.status === "cancelled") {
    return { status: "failed", detail: output.summary };
  }
  const error = result.status === "succeeded" ? "" : result.error;
  const afterGoal = result.status === "succeeded" ? (result.afterGoal ?? "") : "";
  const interruption = expect.interruptionContains;
  const matches = (expect.status === "settled" || result.status === expect.status) &&
    (expect.errorContains === undefined || error.includes(expect.errorContains)) &&
    (expect.afterGoalContains === undefined || afterGoal.includes(expect.afterGoalContains)) &&
    (interruption === undefined ||
      output.interruptions?.some((reason) => reason.includes(interruption)) === true);
  const expected = [
    `Expected ${expect.status}`,
    expect.errorContains && `error containing ${JSON.stringify(expect.errorContains)}`,
    expect.afterGoalContains && `afterGoal containing ${JSON.stringify(expect.afterGoalContains)}`,
    interruption && `interruption containing ${JSON.stringify(interruption)}`,
  ].filter(Boolean).join(" with ");
  return {
    status: matches ? "succeeded" : "failed",
    detail: matches ? output.summary : `${expected}; ${output.summary}`,
  };
}
