import assert from "node:assert/strict";
import test from "node:test";
import { tierCall } from "./model-lanes.ts";

test("tierCall maps every tier: a person's line urgent in the chat lane at 0 or 1, the bot's own chat in the chat lane, the rest shared", () => {
  assert.deepEqual(tierCall("chat", { fromAgent: false, addressed: true }), { lane: "chat", priority: 0, urgent: true });
  assert.deepEqual(tierCall("chat", { fromAgent: false, addressed: false }), { lane: "chat", priority: 1, urgent: true });
  assert.deepEqual(tierCall("chat", { fromAgent: true, addressed: true }), { lane: "chat", priority: 2 }, "another agent's line is bot chat: no urgent key");
  assert.deepEqual(tierCall("chat", { fromAgent: true, addressed: false }), { lane: "chat", priority: 2 });
  assert.deepEqual(tierCall("chat"), { lane: "chat", priority: 0 }, "no line facts: bot chat at 0, not urgent");
  assert.deepEqual(tierCall("conversation"), { lane: "chat", priority: 3 });
  assert.deepEqual(tierCall("conversation", undefined, { need: true }), { lane: "chat", priority: 1.5 }, "a trade ask goes after narration and before another agent's line");
  assert.deepEqual(tierCall("conversation", undefined, { memory: true }), { lane: "chat", priority: 2.5 }, "a talk's summary goes behind another agent's line (2) and before a conversation opening (3)");
  assert.deepEqual(tierCall("narrate"), { lane: "chat", priority: 1 }, "narration goes before bots' lines: a person waits for 'done'");
  assert.deepEqual(tierCall("sign"), { lane: "shared", priority: 3 }, "a sign is part of an action: shared");
  assert.deepEqual(tierCall("goal"), { lane: "shared", priority: 4 });
  assert.deepEqual(tierCall("work"), { lane: "shared", priority: 4 });
  assert.deepEqual(tierCall("check"), { lane: "shared", priority: 4 }, "the order check goes as work does");
});
