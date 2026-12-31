// Lost-session and body-away detection of the runtime's transport errors: a host that answers 503 while its runtime starts is a body away.
import assert from "node:assert/strict";
import test from "node:test";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { RUNTIME_RESTART_WINDOW_MS } from "../../src/server/runtime-liveness.ts";
import { fakeSupervised, stateOf, whenHealthy } from "../../src/test-support/supervised-runtime.ts";
import { bodyAway, isLostSession } from "./runtime-errors.ts";
import { McpBotRuntime, type ToolClient } from "./runtime-client.ts";

test("a runtime whose Minecraft connection was lost is a lost session", () => {
  assert.equal(isLostSession(new Error("[RUNTIME_DISCONNECTED] The Minecraft connection was lost.")), true);
});

test("a call that meets a restarting runtime is a body away", async (t) => {
  const { url, fake, children } = await fakeSupervised(t, "s1-503", { restartWindowMs: RUNTIME_RESTART_WINDOW_MS, autoReady: false });
  await whenHealthy(url);
  fake.exit(1, null); // a crash with no call in flight
  while (children.length < 2) await nextTurn();
  assert.equal(await stateOf(url), "starting");
  const client: ToolClient = {
    async callTool() {
      const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
      await transport.start();
      await transport.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "view_status", arguments: {} } });
      throw new Error("unreachable");
    },
    async close() {},
  };
  const error = await McpBotRuntime.over(client, "Ayla").status().then(() => null, (thrown: unknown) => thrown);
  assert.equal(bodyAway(error), true);
});
