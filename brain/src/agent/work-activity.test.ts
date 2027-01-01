// Tests of the activity line the chat shows ("Currently doing"): whose the top objective is, a village errand's poster included.
import assert from "node:assert/strict";
import test from "node:test";
import type { Objective } from "../mind.ts";
import { activityText } from "./work.ts";

const objectiveOf = (overrides: Partial<Objective>): Objective => ({ text: "fetch logs", requester: null, purpose: "woodcutting", ...overrides });
const stackOf = (...objectives: Objective[]) => objectives.map((objective) => ({ objective, situation: null }));

test("a village errand is said as its poster's, not as the bot's own goal", () => {
  const errand = objectiveOf({ needErrand: { needId: "n1", poster: "Theo", items: [{ item: "spruce_log", count: 64 }] } });
  assert.equal(activityText(stackOf(errand)), '"fetch logs" (for Theo)');
});
