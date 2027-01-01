import assert from "node:assert/strict";
import test from "node:test";
import { McpBotRuntime, type ToolClient } from "./runtime-client.ts";

const BED = { x: 1, y: 61, z: 0 };

const answering = (nearby: Readonly<Record<string, unknown>> | Error, sent: unknown[] = []): ToolClient => ({
  callTool: async (call) => {
    sent.push(call.arguments);
    if (nearby instanceof Error) throw nearby;
    return { structuredContent: { response: { format: "json", data: { result: { situation: { nearby } } } } } };
  },
  close: async () => {},
});

test("bedBlockers asks view_status about the bed and returns who blocks it", async () => {
  const sent: unknown[] = [];
  const runtime = McpBotRuntime.over(answering({ players: [], bedBlockers: [{ name: "zombie", distance: 3.2 }] }, sent), "Ayla");
  assert.deepEqual(await runtime.bedBlockers(BED), [{ name: "zombie", distance: 3.2 }]);
  assert.deepEqual((sent[0] as { bed?: unknown }).bed, BED);
});

test("bedBlockers is empty when nobody blocks, null when the answer has no such field or the read fails", async () => {
  assert.deepEqual(await McpBotRuntime.over(answering({ bedBlockers: [] }), "Ayla").bedBlockers(BED), []);
  assert.equal(await McpBotRuntime.over(answering({ players: [] }), "Ayla").bedBlockers(BED), null);
  assert.equal(await McpBotRuntime.over(answering(new Error("view_status failed")), "Ayla").bedBlockers(BED), null);
});
