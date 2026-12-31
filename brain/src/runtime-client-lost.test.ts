// A runtime whose Minecraft connection was lost answers with `[RUNTIME_DISCONNECTED]`: the session is reopened as for an exited runtime.
import assert from "node:assert/strict";
import test from "node:test";
import { stanceErrorKind } from "./combat-policy.ts";
import { McpBotRuntime, type ToolClient } from "./runtime-client.ts";

const lostText = "[RUNTIME_DISCONNECTED] The Minecraft connection was lost.";

test("a reply that says the Minecraft connection was lost reopens the session as a restarted body", async () => {
  let reopened = 0;
  const lostSession: ToolClient = {
    callTool: async () => ({ isError: true, content: [{ type: "text", text: lostText }] }),
    close: async () => {},
  };
  const runtime = McpBotRuntime.over(lostSession, "Ayla", async () => {
    reopened++;
    return { callTool: async () => ({}), close: async () => {} } satisfies ToolClient;
  });
  const message = await runtime.blockSources(["wheat"]).then(() => "", (thrown: Error) => thrown.message);
  assert.match(message, /^\[BODY_RESTARTED\]/u);
  assert.equal(reopened, 1, "the lost session is reopened once");
});

test("a stance that meets a lost Minecraft connection is sent again, as an exited runtime's is", () => {
  assert.equal(stanceErrorKind("[MCP_CALL_FAILED] [RUNTIME_DISCONNECTED] x"), "transient");
});
