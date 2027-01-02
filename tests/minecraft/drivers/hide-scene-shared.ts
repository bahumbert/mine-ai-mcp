// Helpers the hide scenes share: the hide's result and outcome inside a survival receipt, and the hide policy set and read back.
// The scenes' drivers are hide-shaft.ts and hide-ring-carried.ts; this file has no `run`.
import assert from "node:assert/strict";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioContext } from "../scenario.ts";

/** The hide's own result, wherever the outcome receipt keeps it (the receipt's evidence is a tree of facts). */
export function findHideResult(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  if ("enclosed" in value && "capped" in value && "dug" in value) return value as Record<string, unknown>;
  for (const child of Object.values(value)) {
    const found = findHideResult(child);
    if (found) return found;
  }
  return undefined;
}

/** The hostile-reflex outcome, the first that ends the hide. */
export function outcomeOf(events: readonly SurvivalReceipt[]): SurvivalReceipt | undefined {
  return events.find(event => event.source === "hostile_reflex" && event.kind === "outcome");
}

/** The hide policy is set to `when_exposed` and read back from the server's stored state. */
export async function armHidePolicy(context: ScenarioContext, reason: string): Promise<void> {
  const before = await context.call("view_status", {});
  assert.ok(before.survivalPolicy?.revision, "policy revision unavailable");
  const policy = await context.call("set_survival_policy", { operation: "set", expected_revision: before.survivalPolicy.revision,
    changes: { combat: { hide: "when_exposed" } }, lifetime: { kind: "session" }, reason });
  assert.equal(policy.result.status, "succeeded", policy.summary);
  assert.equal((await context.call("view_status", {})).survivalPolicy?.effective.combat.hide, "when_exposed", "hide policy not stored");
}
