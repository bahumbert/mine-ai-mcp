// The refused-bed scene reads how each `sleep` action ended, not what the first reply to its call said.
import test from "node:test";
import assert from "node:assert/strict";
import { sleepAnswers } from "./bed-retry.ts";

const call = (name: string, data: object) => ({ request: { name }, response: { content: [], structuredContent: { response: { format: "json", data } } } });
const settled = (action: string, result: object) => ({ state: "settled", wakeReason: "settled", actionId: "a1", output: { action, result } });

test("a sleep still running when its call returns ends with what the later wait reports", () => {
  // A slow sleep answers `pending` with no text, and `wait_for_action` brings its end (`runtime-foreground.ts`).
  const running = call("sleep", { state: "pending", wakeReason: "timeout", actionId: "a1" });
  assert.deepEqual(sleepAnswers([running]), []);
  const refused = call("wait_for_action", settled("sleep", { status: "failed", error: "[BED_HOSTILES_NEARBY] zombie" }));
  assert.deepEqual(sleepAnswers([running, refused]), ["[BED_HOSTILES_NEARBY] zombie"]);
});

test("a settled sleep is read from its own call, other actions and a thrown call are not sleeps", () => {
  const slept = call("sleep", settled("sleep", { status: "succeeded" }));
  const walked = call("navigate", settled("navigate", { status: "succeeded" }));
  assert.deepEqual(sleepAnswers([walked, { request: { name: "sleep" }, error: new Error("lost") }, slept]), ["succeeded"]);
});
