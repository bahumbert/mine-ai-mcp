// The style override a driver sets before its routes: no digging straight down.
import type { ClientCompletion } from "mine-labs/client";
import type { ScenarioContext } from "../scenario.ts";

/** Set the style override run 15's personas carried (`navigation.dig_straight_down` false); the failure is a driver detail. */
export async function forbidDigStraightDown(context: ScenarioContext): Promise<ClientCompletion | undefined> {
  const status = await context.call("view_status", {});
  const revision = status.survivalPolicy?.revision;
  if (!revision) return { status: "failed", detail: `view_status gave no survivalPolicy revision: ${status.summary}` };
  const set = await context.call("set_survival_policy", {
    operation: "set", expected_revision: revision, changes: { navigation: { dig_straight_down: false } },
    lifetime: { kind: "session" }, reason: "I never dig straight down: I go down by staircase",
  });
  return set.result.status === "succeeded" ? undefined : { status: "failed", detail: set.summary };
}
