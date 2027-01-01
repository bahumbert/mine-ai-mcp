import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { defineAction, actionResultSchema, type Action } from "../actions/index.js";
import { DEBUG_EXECUTE_JAVASCRIPT } from "../actions/debug-execute-javascript/contract.js";
import type { Worker } from "node:worker_threads";
import { recordActionRequest, type ActionRequestInput, type ActionResponseInput } from "../bot-data/action-call-log.js";
import { NOTIFICATION_HINT, notificationSummarySchema, type NotificationSummary } from "../bot-data/event-log.js";
import { SqlBotData } from "../bot-data/sql-bot-data.js";
import { ActionRunner } from "../session/action-runner.js";
import { AsyncActions } from "../session/async-actions.js";
import { commitGate, persistentBotData, tmpfsDirectory } from "../test-support/bot-data.js";
import { captureStderr } from "../test-support/stderr.js";
import { createMinecraftMcpServer } from "./mcp.js";

const inputSchema = z.strictObject({
  outcome: z.enum(["succeeded", "partial", "failed", "after_goal"]).default("succeeded"),
});

const resultSchema = actionResultSchema({ value: z.number() });

function testAction<const Name extends string>(name: Name) {
  return defineAction({
    name,
    description: "A generic action used only to prove the MCP boundary.",
    inputSchema,
    resultSchema,
    formatResult: (result) => `Value: **${result.value}**`,
    execution: { kind: "information" },
    parse: (input: unknown) => inputSchema.parse(input),
    execute: async ({ outcome }) => {
      if (outcome === "failed") throw new Error("executor stopped");
      if (outcome === "partial") return { status: "partial" as const, error: "half finished", value: 1 };
      if (outcome === "after_goal") {
        return { status: "succeeded" as const, value: 3, afterGoal: "[HUNT_UNSAFE_HANDOFF] No withdrawal route." };
      }
      return { status: "succeeded" as const, value: 2 };
    },
  });
}

const action = testAction("test_action");

const markdownStructuredContentSchema = z.strictObject({
  response: z.strictObject({ format: z.literal("markdown"), markdown: z.string() }),
});

const jsonStructuredContentSchema = z.strictObject({
  response: z.strictObject({
    format: z.literal("json"),
    data: action.outputSchema,
  }),
  notifications: notificationSummarySchema,
});

interface ConnectedClientOptions {
  readonly actions?: readonly Action[];
  readonly notificationSummary?: () => Promise<NotificationSummary>;
  readonly recordActionRequest?: (request: ActionRequestInput) => Promise<number>;
  readonly recordActionResponse?: (response: ActionResponseInput) => Promise<void>;
  readonly beforeRun?: () => void;
  /** What the client declares it supports (its experimental capabilities too). */
  readonly capabilities?: ClientCapabilities;
}

async function connectedClient(t: TestContext, options: ConnectedClientOptions = {}): Promise<Client> {
  const runner = new ActionRunner();
  const run: typeof runner.run = (definition, input, signal) => {
    options.beforeRun?.();
    return runner.run(definition, input, signal);
  };
  const server = createMinecraftMcpServer(
    {
      actions: options.actions ?? [action],
      run,
      notificationSummary: options.notificationSummary ?? (async () => ({ unreadCount: 0 })),
      recordActionRequest: options.recordActionRequest ?? (async () => 1),
      recordActionResponse: options.recordActionResponse ?? (async () => undefined),
    },
    "TestBot",
  );
  const client = new Client({ name: "test", version: "1" }, { capabilities: options.capabilities ?? {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

test("chest_access is refused to a client without the chest-grants capability, and served to one with it", async (t) => {
  const chest = testAction("chest_access");
  const requests: string[] = [];
  const recordActionRequest = async (request: ActionRequestInput) => {
    requests.push(request.actionName);
    return 1;
  };
  const rationale = { rationale: "Read the chest grant the owner gave." };

  const without = await connectedClient(t, { actions: [chest], recordActionRequest });
  const refused = await without.callTool({ name: "chest_access", arguments: rationale });

  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.content), /mine-ai\/chest-grants/);
  assert.deepEqual(requests, [], "a refused call is not recorded as a request");

  const withIt = await connectedClient(t, {
    actions: [chest],
    recordActionRequest,
    capabilities: { experimental: { "mine-ai/chest-grants": {} } },
  });
  const served = await withIt.callTool({ name: "chest_access", arguments: rationale });

  assert.notEqual(served.isError, true);
  assert.deepEqual(requests, ["chest_access"]);
});

test("publishes usage instructions, naming the debug action only where it is published", async (t) => {
  const ordinary = (await connectedClient(t)).getInstructions() ?? "";

  assert.match(ordinary, /controls and inspects Minecraft bot TestBot/);
  assert.match(ordinary, /Prefer the default Markdown response format for regular usage/);
  assert.doesNotMatch(ordinary, /debug_execute_javascript/);

  const withDebug =
    (await connectedClient(t, { actions: [action, testAction(DEBUG_EXECUTE_JAVASCRIPT)] })).getInstructions() ?? "";

  assert.match(withDebug, /Use debug_execute_javascript only when the standard actions cannot accomplish the task/);
  assert.match(withDebug, /explain in its rationale why debug access is required/);
});

test("the reply waits for the response row", async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let written = false;
  let entered!: () => void;
  const writeEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const client = await connectedClient(t, {
    recordActionResponse: () => {
      entered();
      return held.then(() => {
        written = true;
      });
    },
  });
  let settled = false;
  const call = client.callTool({
    name: action.name,
    arguments: { rationale: "Hold the reply until its response row is written." },
  }).then(() => {
    settled = true;
  });

  await writeEntered;
  // The write is held: one macrotask flushes every pending promise step, so an early reply would have gone out by now.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "the reply went out before its response row was written");
  release();
  await call;
  assert.equal(written, true);
});

test("a notification read that fails after the action leaves its reply standing and logs one line", async (t) => {
  const stderr = captureStderr(t);
  let runs = 0;
  const client = await connectedClient(t, {
    beforeRun: () => { runs += 1; },
    notificationSummary: async () => { throw new Error("bot-data worker lost: exit code 1"); },
  });
  const reply = await client.callTool({ name: action.name, arguments: { rationale: "Keep the reply of a run action." } });

  assert.notEqual(reply.isError, true, "an action that ran is not answered as a failed call");
  assert.match(JSON.stringify(reply.content), /Value: \*\*2\*\*/);
  assert.equal(runs, 1);
  assert.equal(stderr.length, 1);
  assert.match(stderr[0] ?? "", /^\[mine-ai-mcp\] Notifications not read after the call: bot-data worker lost/);
});

test("a response row that fails to write leaves the reply standing and logs one line", async (t) => {
  const stderr = captureStderr(t);
  const client = await connectedClient(t, {
    recordActionResponse: async () => {
      throw new Error("store closed");
    },
  });
  const reply = await client.callTool({
    name: action.name,
    arguments: { rationale: "Keep the reply when its row fails." },
  });

  assert.notEqual(reply.isError, true, "a failed row must not turn the observed result into an error");
  assert.match(JSON.stringify(reply.content), /Value: \*\*2\*\*/);
  assert.equal(stderr.length, 1);
  assert.match(stderr[0] ?? "", /^\[mine-ai-mcp\] Could not record response for request 1 \(test_action\): /);
});

test("records the request before execution and its exact MCP response afterward", async (t) => {
  const requests: ActionRequestInput[] = [];
  const responses: ActionResponseInput[] = [];
  const client = await connectedClient(t, {
    recordActionRequest: async (request) => {
      requests.push(request);
      return 17;
    },
    recordActionResponse: async (response) => {
      responses.push(response);
    },
    beforeRun: () => {
      assert.equal(requests.length, 1);
      assert.equal(responses.length, 0);
    },
  });
  const returned = await client.callTool({
    name: action.name,
    arguments: {
      rationale: "Keep the model's reason with this action.",
      outcome: "partial",
    },
  });

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.ok(request);
  assert.equal(request.actionName, action.name);
  assert.equal(request.rationale, "Keep the model's reason with this action.");
  assert.deepEqual(request.request, {
    outcome: "partial",
    rationale: "Keep the model's reason with this action.",
    response_format: "markdown",
  });
  assert.equal(responses.length, 1);
  const response = responses[0];
  assert.ok(response);
  assert.equal(response.requestId, 17);
  assert.equal(response.status, "partial");
  assert.ok(response.durationMs >= 0);
  assert.ok(Date.parse(response.respondedAt) >= Date.parse(request.requestedAt));
  // The log keeps the reply the client saw plus the action's structured result.
  assert.deepEqual(response.response, {
    ...returned,
    result: { status: "partial", error: "half finished", value: 1 },
    interruptions: [],
  });
});

test("publishes both response representations without duplicating action data", async (t) => {
  const client = await connectedClient(t);
  const listed = await client.listTools();

  assert.equal(listed.tools.length, 1);
  assert.equal(listed.tools[0]?.name, action.name);
  assert.equal(listed.tools[0]?.annotations?.readOnlyHint, true);
  assert.deepEqual(listed.tools[0]?.inputSchema?.required, ["rationale"]);
  assert.deepEqual(Object.keys(listed.tools[0]?.inputSchema?.properties ?? {}).sort(), [
    "outcome",
    "rationale",
    "response_format",
  ]);
  const responseFormatProperty = z
    .object({ default: z.literal("markdown") })
    .parse(listed.tools[0]?.inputSchema?.properties?.response_format);
  assert.equal(responseFormatProperty.default, "markdown");
  assert.deepEqual(listed.tools[0]?.outputSchema?.required, ["response"]);
  assert.deepEqual(Object.keys(listed.tools[0]?.outputSchema?.properties ?? {}).sort(), ["notifications", "response"]);

  const missingRationale = await client.callTool({ name: action.name, arguments: {} });
  assert.equal(missingRationale.isError, true);
  const invalidFormat = await client.callTool({
    name: action.name,
    arguments: { rationale: "Try an unsupported representation.", response_format: "yaml" },
  });
  assert.equal(invalidFormat.isError, true);

  const called = await client.callTool({
    name: action.name,
    arguments: { rationale: "Prove that the generic MCP action can run." },
  });
  assert.equal(called.isError, false);
  const content = z.array(z.object({ type: z.literal("text"), text: z.string() })).parse(called.content);
  // The text travels in both places: a client that renders structuredContent
  // whenever it is present showed an empty envelope for every markdown call.
  assert.deepEqual(markdownStructuredContentSchema.parse(called.structuredContent), {
    response: { format: "markdown", markdown: content[0]?.text },
  });
  assert.match(content[0]?.text ?? "", /## `test_action`/);
  assert.match(content[0]?.text ?? "", /Value: \*\*2\*\*/);
  assert.doesNotMatch(content[0]?.text ?? "", /"value":2/);

  const json = await client.callTool({
    name: action.name,
    arguments: { rationale: "Request machine-readable evidence.", response_format: "json" },
  });
  const output = jsonStructuredContentSchema.parse(json.structuredContent).response.data;
  assert.deepEqual(json.content, []);
  assert.equal(output.action, action.name);
  assert.ok(output.durationMs >= 0);
  assert.deepEqual(output.result, { status: "succeeded", value: 2 });
});

/**
 * A caller that asked for JSON still has to be told why an action stopped.
 *
 * MCP clients render an error from `content`. JSON responses used to leave it
 * empty, so every failure reached the caller as a bare "Unknown error" with the
 * reason stranded in `structuredContent`. Observed on 2026-09-04: a portal
 * build that placed seven obsidian, dug two wrong blocks and reported exactly
 * which cell it was short arrived as two useless words.
 */
test("keeps partial evidence usable and reports a total stop as an MCP error in both formats", async (t) => {
  const client = await connectedClient(t);

  const partial = await client.callTool({
    name: action.name,
    arguments: { rationale: "Exercise the partial-result envelope.", outcome: "partial" },
  });
  assert.equal(partial.isError, false);
  assert.equal(markdownStructuredContentSchema.parse(partial.structuredContent).response.format, "markdown");
  assert.match(JSON.stringify(partial.content), /Value: \*\*1\*\*/);

  const failedMarkdown = await client.callTool({
    name: action.name,
    arguments: { rationale: "Exercise readable runtime failure translation.", outcome: "failed" },
  });
  assert.equal(failedMarkdown.isError, true);
  assert.match(
    markdownStructuredContentSchema.parse(failedMarkdown.structuredContent).response.markdown,
    /executor stopped/,
  );
  assert.match(JSON.stringify(failedMarkdown.content), /Runtime failure.*executor stopped/);

  const failed = await client.callTool({
    name: action.name,
    arguments: {
      rationale: "Exercise total executor failure translation.",
      response_format: "json",
      outcome: "failed",
    },
  });
  assert.equal(failed.isError, true);
  assert.deepEqual(jsonStructuredContentSchema.parse(failed.structuredContent).response.data.result, {
    kind: "runtime_failure",
    status: "failed",
    error: "executor stopped",
  });
  // A JSON caller is spared duplicated evidence, but never the reason it stopped.
  assert.deepEqual(failed.content, [{ type: "text", text: "test_action failed: executor stopped" }]);
});

test("adds unread notification awareness to both MCP response formats", async (t) => {
  const notifications = {
    unreadCount: 2,
    recentPreview: ["Alex: hello", "Sam: bring wood"],
    hint: NOTIFICATION_HINT,
  } satisfies NotificationSummary;
  const client = await connectedClient(t, { notificationSummary: async () => notifications });

  const markdown = await client.callTool({
    name: action.name,
    arguments: { rationale: "Check the readable notification notice." },
  });
  assert.match(
    markdownStructuredContentSchema.parse(markdown.structuredContent).response.markdown,
    /2 unread notifications/,
  );
  assert.match(JSON.stringify(markdown.content), /2 unread notifications/);
  assert.match(JSON.stringify(markdown.content), /Alex: hello/);
  assert.match(JSON.stringify(markdown.content), /read_recent_events/);

  const json = await client.callTool({
    name: action.name,
    arguments: { rationale: "Check structured notification awareness.", response_format: "json" },
  });
  assert.deepEqual(json.content, []);
  assert.deepEqual(jsonStructuredContentSchema.parse(json.structuredContent).notifications, notifications);
});

/** A worker store that loses the next request row it is given with its thread; a second loss stops the store. */
async function requestLosingStore(t: TestContext) {
  captureStderr(t);
  const gate = commitGate();
  const workers: Worker[] = [];
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: storage.root },
    identity: { worldId: "w", scope: { kind: "shared" } },
    commitHold: gate.commitHold,
    onWorker: (worker) => workers.push(worker),
  });
  storage.alsoClose(() => void data.close());
  return (request: ActionRequestInput): Promise<number> => {
    gate.arm();
    const row = recordActionRequest(data, "TestBot", request);
    void gate.killHeld(workers.at(-1)!);
    return row;
  };
}

test("a call whose request row is lost with the store says the action was not started", async (t) => {
  let runs = 0;
  const client = await connectedClient(t, { recordActionRequest: await requestLosingStore(t), beforeRun: () => { runs += 1; } });
  const restarting = await client.callTool({ name: action.name, arguments: { rationale: "Lose the request row." } });
  assert.equal(restarting.isError, true);
  assert.deepEqual(restarting.content, [{ type: "text", text:
    "bot-data worker lost: exit code 1. The store is restarting: test_action was not started; call it again." }]);
  const stopped = await client.callTool({ name: action.name, arguments: { rationale: "Stop the store." } });
  assert.deepEqual(stopped.content, [{ type: "text", text:
    "bot-data store stopped: second death: exit code 1. test_action was not started: nothing can be saved or read until this bot is restarted." }]);
  assert.equal(runs, 0);
});

test("a foreground call whose request row is lost says the action was not started", async (t) => {
  let runs = 0;
  const runner = new ActionRunner();
  const task = defineAction({
    name: "test_task", description: "Test work", inputSchema: z.object({}), resultSchema: actionResultSchema({ run: z.number() }),
    formatResult: () => "ok", execution: { kind: "task" }, parse: () => ({}),
    execute: async () => ({ status: "succeeded", run: ++runs }),
  });
  const server = createMinecraftMcpServer({
    actions: [task], run: runner.run, asyncActions: new AsyncActions(runner, runner.run),
    notificationSummary: async () => ({ unreadCount: 0 }),
    recordActionRequest: await requestLosingStore(t), recordActionResponse: async () => undefined,
  }, "TestBot");
  const client = new Client({ name: "lost-request", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const reply = await client.callTool({ name: task.name, arguments: { submission_id: "s", rationale: "Lose the request row." } });
  assert.equal(reply.isError, true);
  assert.deepEqual(reply.content, [{ type: "text", text:
    "bot-data worker lost: exit code 1. The store is restarting: test_task was not started; call it again." }]);
  assert.equal(runs, 0);
});

test("prints afterGoal after the status line of a succeeded answer, and only then", async (t) => {
  const client = await connectedClient(t, { actions: [action] });
  const answered = await client.callTool({
    name: action.name,
    arguments: { outcome: "after_goal", rationale: "Exercise the afterGoal line." },
  });
  const text = JSON.stringify(answered.content);
  assert.match(text, /\*\*Status:\*\* succeeded/);
  assert.match(text, /\*\*After the goal:\*\* \[HUNT_UNSAFE_HANDOFF\] No withdrawal route\./);
  const plain = await client.callTool({ name: action.name, arguments: { rationale: "Exercise the plain answer." } });
  assert.doesNotMatch(JSON.stringify(plain.content), /After the goal/);
});
