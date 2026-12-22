import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { defineAction, actionResultSchema } from "../actions/action.js";
import { ActionRunner } from "../session/action-runner.js";
import { AsyncActions } from "../session/async-actions.js";
import type { SurvivalStatus } from "../survival/evidence/contract.js";
import { DEFAULT_SURVIVAL_POLICY } from "../survival/policy/contract.js";
import { createFakeClock, flush } from "../test-support/fake-bot/index.js";
import { closeIdleClientSessions, createMinecraftMcpHttpApplication } from "./http.js";
import { createMinecraftMcpServer } from "./mcp.js";

// The project compiles without Bun's types: the one call used here is declared as used.
const { Bun } = globalThis as unknown as { Bun: { gc(synchronous: boolean): void } };

/** A server with the single `observe` tool, for the session cases that run no action. */
function observeServer(): McpServer {
  const server = new McpServer({ name: "http-contract-test", version: "1" });
  server.registerTool("observe", { description: "Observe a shared runtime" }, async () => ({
    content: [{ type: "text", text: "runtime available" }],
  }));
  return server;
}

async function host(
  t: TestContext,
  health = () => ({ connected: true }),
  clientIdleTimeoutMs?: number,
  buildServer: () => McpServer = observeServer,
) {
  // Every server the host builds, weakly: a test counts how many the collector has not freed.
  const made: WeakRef<object>[] = [];
  const application = createMinecraftMcpHttpApplication({
    health,
    clientIdleTimeoutMs,
    createServer: () => {
      const server = buildServer();
      made.push(new WeakRef(server));
      return server;
    },
  });
  const listener = createServer(application.app);
  t.after(async () => {
    await application.close();
    const closed = new Promise<void>((resolve, reject) => {
      listener.close((error) => error ? reject(error) : resolve());
    });
    listener.closeAllConnections();
    await closed;
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  return { application, made, url: `http://127.0.0.1:${address.port}` };
}

/** Servers not yet collected; the stack scan is conservative (160 counts: at most 2 of 10 freed ones survive, kept
 * servers read 10), so cases assert below 5 (2026-12-22). */
async function alive(made: WeakRef<object>[]): Promise<number> {
  for (let pass = 0; pass < 3; pass += 1) {
    await flush();
    Bun.gc(true);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return made.filter((ref) => ref.deref() !== undefined).length;
}

/** Connects `count` clients one after another; each keeps its own session on the host. */
async function openSessions(url: string, count: number) {
  const sessions: { client: Client; transport: StreamableHTTPClientTransport }[] = [];
  for (let index = 0; index < count; index += 1) {
    const client = new Client({ name: `session-${index}`, version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
    await client.connect(transport);
    sessions.push({ client, transport });
  }
  return sessions;
}

test("independent HTTP clients can disconnect without closing another client's runtime access", async (t) => {
  const { application, url } = await host(t);
  const first = new Client({ name: "first", version: "1" });
  const second = new Client({ name: "second", version: "1" });
  const firstTransport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
  const secondTransport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
  try {
    await first.connect(firstTransport);
    await second.connect(secondTransport);
    assert.equal(application.clientSessionCount, 2);
    assert.deepEqual((await first.listTools()).tools.map((tool) => tool.name), ["observe"]);
    await firstTransport.terminateSession();
    assert.equal(application.clientSessionCount, 1);
    const result = await second.callTool({ name: "observe", arguments: {} });
    assert.deepEqual(result.content, [{ type: "text", text: "runtime available" }]);
    await application.close();
    assert.equal(application.clientSessionCount, 0);
    assert.equal((await fetch(`${url}/mcp`, {
      headers: { "mcp-session-id": secondTransport.sessionId! },
    })).status, 404);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test("HTTP boundary rejects foreign origins and invalid sessions and reports disconnected health", async (t) => {
  let connected = false;
  const { url } = await host(t, () => ({ connected }));
  assert.equal((await fetch(`${url}/health`)).status, 503);
  connected = true;
  assert.equal((await fetch(`${url}/health`)).status, 200);
  assert.equal((await fetch(`${url}/health`, {
    headers: { origin: "https://example.com" },
  })).status, 403);
  assert.equal((await fetch(`${url}/health`, {
    headers: { origin: "http://localhost:1234" },
  })).status, 200);
  for (const method of ["GET", "POST", "DELETE"]) {
    assert.equal((await fetch(`${url}/mcp`, { method })).status, 400);
    assert.equal((await fetch(`${url}/mcp`, {
      method,
      headers: { "mcp-session-id": "unknown" },
    })).status, 404);
  }
});

test("an expiring client session whose close rejects does not reject the reaper", async () => {
  const log: string[] = [];
  const sessions = new Map([
    ["rejects", { lastActiveAt: 0, server: { connect: async () => {}, close: async () => { throw new Error("close refused"); } } }],
    ["throws", { lastActiveAt: 0, server: { connect: async () => {}, close: () => { throw new Error("close threw"); } } }],
    ["fresh", { lastActiveAt: 1_000, server: { connect: async () => {}, close: async () => {} } }],
  ]);
  assert.doesNotThrow(() => closeIdleClientSessions(sessions, 500, (message) => log.push(message)));
  await flush();
  assert.deepEqual([...sessions.keys()], ["fresh"], "both expired sessions left the map, the fresh one stayed");
  assert.deepEqual(
    log.filter((line) => /close (refused|threw)/.test(line)).length,
    2,
    `each failed close is logged once: ${log.join(" | ")}`,
  );
});

// WSL steps its wall clock: the idle reaper's cutoff and each session's last activity are both monotonic readings, so a
// step reaps a live session (forward) or keeps a dead one (back) only if one of them reads `Date.now()`.
for (const [direction, stepMs, survives] of [["forward", 600_000, true], ["back", -600_000, false]] as const) {
  test(`a client session idle for ${survives ? "under" : "over"} its timeout is ${survives ? "kept" : "reaped"} across a wall clock step ${direction}`, async (t) => {
    const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
    using _installed = clock.install();
    const { application, url } = await host(t, undefined, 60_000);
    const client = new Client({ name: "idle", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
    // A request after connect, and the client's own follow-ups drained: the session's last activity is before the step.
    await client.listTools();
    await flush();
    assert.equal(application.clientSessionCount, 1);
    clock.stepWallClock(stepMs);
    // The reaper ticks every 60 s: at 60 s the session has been idle exactly the timeout, at 120 s twice it.
    await clock.advance(survives ? 60_000 : 120_000, 1000);
    assert.equal(application.clientSessionCount, survives ? 1 : 0);
    await client.close().catch(() => undefined);
  });
}

test("a DELETE frees the server", async (t) => {
  const { application, url, made } = await host(t);
  for (const { client, transport } of await openSessions(url, 10)) {
    await transport.terminateSession();
    await client.close();
  }
  assert.equal(application.clientSessionCount, 0);
  assert.ok(await alive(made) < 5, "terminated sessions keep no server");
});

test("idle expiry frees the server of a client that only closed", async (t) => {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _installed = clock.install();
  const { application, url, made } = await host(t, undefined, 60_000);
  for (const { client } of await openSessions(url, 10)) await client.close();
  assert.equal(application.clientSessionCount, 10, "closed clients stay until they expire");
  await clock.advance(120_000, 1000);
  assert.equal(application.clientSessionCount, 0);
  assert.ok(await alive(made) < 5, "expired sessions keep no server");
});

test("a refused initialize keeps no server", async (t) => {
  const { application, url, made } = await host(t);
  for (let index = 0; index < 10; index += 1) {
    const response = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: index,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: `refused-${index}`, version: "1" } },
      }),
    });
    await response.text();
    assert.equal(response.status, 406);
  }
  assert.equal(made.length, 10, "each refused initialize built a server, so the count below means something");
  assert.equal(application.clientSessionCount, 0);
  assert.ok(await alive(made) < 5, "a refused initialize keeps no server");
});

test("shutdown frees every server", async (t) => {
  const { application, url, made } = await host(t);
  for (const { client } of await openSessions(url, 10)) await client.close();
  assert.equal(application.clientSessionCount, 10, "closed clients stay until shutdown");
  await application.close();
  assert.equal(application.clientSessionCount, 0);
  assert.ok(await alive(made) < 5, "shutdown keeps no server");
});

/** A promise with its resolver: a test resolves it when the state it names is reached. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/**
 * A runtime whose one action runs until `release`. `started` gives the run's signal; `waiting` gives the signal of the
 * first request that is inside its wait for that action (its abort listener is registered).
 */
function heldActionRuntime() {
  const started = deferred<AbortSignal>();
  const waiting = deferred<AbortSignal>();
  const held = deferred<void>();
  const runner = new ActionRunner();
  const action = defineAction({
    name: "test_foreground", description: "Test work", inputSchema: z.object({}),
    resultSchema: actionResultSchema({ collected: z.number() }), formatResult: (result) => `Collected ${result.collected}`,
    execution: { kind: "task" }, parse: () => ({}),
    execute: async (_request, context) => {
      started.resolve(context.signal!);
      await held.promise;
      return { status: "succeeded", collected: 3 };
    },
  });
  const service = new AsyncActions(runner, runner.run);
  const wait = service.wait.bind(service);
  // `wait` registers its abort listener before it first yields: the request is inside its wait on return (2026-12-22).
  service.wait = (actionId, timeoutMs, signal) => {
    const outcome = wait(actionId, timeoutMs, signal);
    waiting.resolve(signal!);
    return outcome;
  };
  const survival: SurvivalStatus = {
    summary: "responding", request: runner.request(),
    owner: { current: "hostile_reflex", reserved: action.name, connected: true, transfer: null },
    dangers: [], response: null,
    decisions: [], budgets: [], answered: [], observations: { missing: [], stale: [] },
    policy: { revision: "test", defaults: DEFAULT_SURVIVAL_POLICY, effective: DEFAULT_SURVIVAL_POLICY,
      overrides: [], encounter: null, response: null, settling: false, lastChange: "Default", constraint: null },
    vitals: { health: 20, food: 20, air: 300, inWater: false },
    runtime: { liveness: "observed_in_process", observedAt: 2, physicsObservedAt: 2 },
  };
  const runtime = { actions: [action], run: runner.run, asyncActions: service,
    status: () => ({ survival }),
    notificationSummary: async () => ({ unreadCount: 0, recentPreview: [], hint: "" }),
    recordActionRequest: async () => 1,
    recordActionResponse: async () => {},
  };
  return { runtime, action, service, started: started.promise, waiting: waiting.promise, release: () => held.resolve() };
}

test("a DELETE during a submission's wait leaves the submitted work running", async (t) => {
  const { runtime, action, service, started, waiting, release } = heldActionRuntime();
  t.after(release);
  const { application, url } = await host(t, undefined, undefined, () => createMinecraftMcpServer(runtime, "TestBot"));
  const first = new Client({ name: "submitter", version: "1" });
  const firstTransport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
  await first.connect(firstTransport);
  const submission = { submission_id: "one", rationale: "Collect test items", response_format: "json" };
  // Not awaited: the DELETE has to arrive while this call waits; the client's close rejects it (2026-12-22).
  const call = first.callTool({ name: action.name, arguments: { ...submission, wait_timeout_ms: 10_000 } })
    .catch(() => undefined);
  const [signal, waitSignal] = await Promise.all([started, waiting]);
  await firstTransport.terminateSession();
  await first.close();
  await call;
  assert.equal(application.clientSessionCount, 0, "the submitting session is gone");
  assert.equal(waitSignal.aborted, true, "the DELETE reached the waiting submission");
  assert.equal(signal.aborted, false, "the DELETE left the running action's signal alone");
  // A second session takes the answered handle and leaves too: its DELETE has no request in flight (2026-12-22).
  const holder = new Client({ name: "handle-holder", version: "1" });
  const holderTransport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
  await holder.connect(holderTransport);
  const handle = await holder.callTool({ name: action.name, arguments: submission });
  const actionId = (handle.structuredContent as { response: { data: { actionId: string } } }).response.data.actionId;
  await holderTransport.terminateSession();
  await holder.close();
  assert.equal(signal.aborted, false, "a DELETE after the answered handle left the work running");
  release();
  await service.settled();
  const second = new Client({ name: "reader", version: "1" });
  await second.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  const waited = await second.callTool({
    name: "wait_for_action",
    arguments: { action_id: actionId, timeout_ms: 1000, rationale: "Read result", response_format: "json" },
  });
  const data = (waited.structuredContent as { response: { data: { state: string; output: { result: { collected: number } } } } }).response.data;
  assert.equal(data.state, "settled");
  assert.equal(data.output.result.collected, 3);
  await second.close();
});
