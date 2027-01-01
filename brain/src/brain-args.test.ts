import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { chatSlotsFor, goalCallsLimit, loadAgentPersonas, otherAgentsFor, parseBrainArgs, speakerBudgetLimits } from "./brain-args.ts";
import type { Persona } from "./persona.ts";
import { testPersona } from "./testing-model.ts";

test("without --other-agent the live-run arguments parse as before and an agent's others are the in-process ones but itself", () => {
  // The argument shape of .agent/scripts/live-run/templates/start.sh.
  const { values } = parseBrainArgs([
    "--agent", "ayla.json=http://127.0.0.1:25575/mcp", "--agent", "brea.json=http://127.0.0.1:25576/mcp",
    "--chat-model", "m", "--action-model", "m", "--planner-model", "m", "--known-names", "Opus",
    "--model-slots", "3", "--start-when-free", "--start-gap", "5",
  ]);
  assert.equal(values["other-agent"], undefined);
  assert.deepEqual(values.agent, ["ayla.json=http://127.0.0.1:25575/mcp", "brea.json=http://127.0.0.1:25576/mcp"]);
  assert.equal(values["model-slots"], "3");
  assert.equal(values["start-gap"], "5");
  assert.equal(values["start-when-free"], true);
  assert.equal(values["known-names"], "Opus");
  assert.deepEqual(otherAgentsFor("Ayla", ["Ayla", "Brea"], values["other-agent"] ?? []), ["Brea"]);
  assert.deepEqual(otherAgentsFor("Ayla", ["Ayla"], []), []);
});

test("--other-agent is repeatable and its names join the agent's others", () => {
  const { values } = parseBrainArgs(["--agent", "ayla.json=http://x/mcp", "--other-agent", "Brea", "--other-agent", "Cato"]);
  assert.deepEqual(values["other-agent"], ["Brea", "Cato"]);
  assert.deepEqual(otherAgentsFor("Ayla", ["Ayla"], values["other-agent"] ?? []), ["Brea", "Cato"]);
});

test("--other-agents-file takes a path, absent by default", () => {
  assert.equal(parseBrainArgs(["--agent", "a.json=http://x/mcp"]).values["other-agents-file"], undefined);
  assert.equal(parseBrainArgs(["--other-agents-file", "run/other-agents.json"]).values["other-agents-file"], "run/other-agents.json");
});

test("an agent's own username and a repeated name are dropped, whatever their case", () => {
  assert.deepEqual(otherAgentsFor("Ayla", ["Ayla", "Brea"], ["Ayla", "ayla", "brea", "Cato", "Cato"]), ["Brea", "Cato"]);
});

test("chatSlotsFor: default, flag refused, env value logged and ignored", () => {
  const logs: string[] = [];
  const log = (line: string): void => void logs.push(line);
  assert.equal(chatSlotsFor(3, undefined, undefined, log), 1);
  assert.equal(chatSlotsFor(1, undefined, undefined, log), 0);
  assert.equal(chatSlotsFor(null, undefined, undefined, log), 0);
  assert.equal(chatSlotsFor(3, "2", undefined, log), 2);
  assert.equal(chatSlotsFor(3, "0", undefined, log), 0);
  assert.throws(() => chatSlotsFor(3, "x", undefined, log), /\[BAD_CHAT_SLOTS\] --chat-slots x: "x" is not a whole number/u, "the refusal quotes the text, never NaN");
  assert.throws(() => chatSlotsFor(3, "1e0", undefined, log), /\[BAD_CHAT_SLOTS\]/u);
  assert.throws(() => chatSlotsFor(3, "", undefined, log), /\[BAD_CHAT_SLOTS\]/u);
  assert.throws(() => chatSlotsFor(3, "3", undefined, log), /\[BAD_CHAT_SLOTS\]/u);
  assert.throws(() => chatSlotsFor(3, "-1", undefined, log), /\[BAD_CHAT_SLOTS\]/u);
  assert.throws(() => chatSlotsFor(null, "1", undefined, log), /\[BAD_CHAT_SLOTS\]/u);
  assert.deepEqual(logs, [], "nothing logged so far");
  assert.equal(chatSlotsFor(1, undefined, "1", log), 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /MODEL_CHAT_SLOTS=1 ignored/u);
  assert.equal(chatSlotsFor(null, undefined, "1", log), 0);
  assert.equal(logs.length, 2);
  assert.equal(chatSlotsFor(3, undefined, "2", log), 2);
  assert.equal(logs.length, 2, "a good env value logs nothing");
  assert.equal(chatSlotsFor(3, "2", "7", log), 2, "the flag wins over the env value");
  assert.equal(logs.length, 2);
});

test("--chat-slots takes a value, absent by default", () => {
  assert.equal(parseBrainArgs(["--agent", "a.json=http://x/mcp"]).values["chat-slots"], undefined);
  assert.equal(parseBrainArgs(["--chat-slots", "2"]).values["chat-slots"], "2");
});

test("--stop-words takes a value, absent by default", () => {
  assert.equal(parseBrainArgs(["--agent", "a.json=http://x/mcp"]).values["stop-words"], undefined);
  assert.equal(parseBrainArgs(["--stop-words", "stop,stop it"]).values["stop-words"], "stop,stop it");
});

test("--speaker-chat-per-minute and --speaker-chat-burst take a value, absent by default", () => {
  assert.equal(parseBrainArgs(["--agent", "a.json=http://x/mcp"]).values["speaker-chat-per-minute"], undefined);
  const { values } = parseBrainArgs(["--speaker-chat-per-minute", "3", "--speaker-chat-burst", "9"]);
  assert.deepEqual([values["speaker-chat-per-minute"], values["speaker-chat-burst"]], ["3", "9"]);
});

test("speakerBudgetLimits: defaults 6 a minute and 15 held, bad values refuse to start, 0 a minute turns it off", () => {
  assert.deepEqual(speakerBudgetLimits(undefined, undefined), { perMinute: 6, burst: 15 });
  assert.deepEqual(speakerBudgetLimits("0", "1"), { perMinute: 0, burst: 1 });
  assert.throws(() => speakerBudgetLimits("x", undefined), /\[BAD_START_ARG\] --speaker-chat-per-minute expects a whole number \(0 or more\), got x/u);
  assert.throws(() => speakerBudgetLimits(undefined, "0"), /\[BAD_START_ARG\] --speaker-chat-burst expects a whole number \(1 or more\), got 0/u);
  assert.throws(() => speakerBudgetLimits("-1", undefined), /got -1/u);
});

// CI checks out the public repository, which has no .agent: the script is run wherever it is present.
const BRAIN_MEM = ".agent/scripts/ops/brain-mem.ts";

test("brain-mem.ts, which loads main.ts by import, still runs the brain, whose --help documents --other-agents-file", { skip: existsSync(BRAIN_MEM) ? false : ".agent is not in this checkout (the public repository has none)" }, () => {
  const run = spawnSync(process.execPath, [BRAIN_MEM, "brain/src/main.ts", "--help"], { encoding: "utf8", env: { ...process.env, BRAIN_MEM_LOG: "/dev/null" }, timeout: 30_000 });
  assert.match(run.stdout, /Usage: bun brain\/src\/main\.ts/);
  assert.match(run.stdout, /--other-agents-file\n/u);
});

test("goalCallsLimit: unset is undefined, 1 to 120 is kept, anything else refuses to start with the reason", () => {
  assert.equal(goalCallsLimit(undefined), undefined);
  assert.equal(goalCallsLimit(""), undefined);
  assert.equal(goalCallsLimit("1"), 1);
  assert.equal(goalCallsLimit("120"), 120);
  for (const text of ["0", "121", "1.5", "x"]) {
    assert.throws(() => goalCallsLimit(text), new RegExp(`\\[BAD_START_ARG\\] --goal-calls-per-minute expects a whole number from 1 to 120, got ${text}`, "u"));
  }
});

test("--goal-calls-per-minute takes a value, absent by default", () => {
  assert.equal(parseBrainArgs(["--agent", "a.json=http://x/mcp"]).values["goal-calls-per-minute"], undefined);
  assert.equal(parseBrainArgs(["--goal-calls-per-minute", "10"]).values["goal-calls-per-minute"], "10");
});

test("loadAgentPersonas: the process cap is every agent's goal-call cap; without it each persona is the loaded one", async () => {
  const given: Persona[] = [];
  const fake = (path: string) => {
    const persona = testPersona({ username: path });
    given.push(persona);
    return Promise.resolve(persona);
  };
  const capped = await loadAgentPersonas(["a", "b"], 10, fake);
  assert.deepEqual(capped.map((persona) => persona.username), ["a", "b"]);
  for (const persona of capped) {
    assert.equal(persona.settings.goalCallsPerMinute, 10);
    assert.deepEqual(persona.settings, { ...testPersona().settings, goalCallsPerMinute: 10 });
  }
  assert.deepEqual(given.map((persona) => persona.settings.goalCallsPerMinute), [600, 600], "the loaded objects are not changed");
  const own = testPersona({ username: "c" });
  const uncapped = await loadAgentPersonas(["c"], undefined, () => Promise.resolve(own));
  assert.equal(uncapped[0], own, "no limit: the loaded persona itself");
});

test("a bad goal-call cap, start gap or start-when-free refuses to start before any persona file loads", () => {
  const agent = ["--agent", "missing.json=http://127.0.0.1:1/mcp"];
  const base = { ...process.env, MINE_AI_GOAL_CALLS_PER_MINUTE: undefined, MODEL_SLOTS: undefined };
  const cases: [string[], Record<string, string>, RegExp][] = [
    [["--goal-calls-per-minute", "0"], {}, /\[BAD_START_ARG\] --goal-calls-per-minute expects a whole number from 1 to 120, got 0/u],
    [[], { MINE_AI_GOAL_CALLS_PER_MINUTE: "0" }, /\[BAD_START_ARG\] --goal-calls-per-minute/u],
    [["--start-gap", "x"], {}, /\[BAD_START_ARG\] --start-gap expects seconds \(0 or more\), got x/u],
    [["--start-when-free"], {}, /\[BAD_START_ARG\] --start-when-free needs --model-slots/u],
  ];
  for (const [args, env, refusal] of cases) {
    const run = spawnSync(process.execPath, ["brain/src/main.ts", ...args, ...agent], { encoding: "utf8", env: { ...base, ...env }, timeout: 30_000 });
    assert.notEqual(run.status, 0, `${args.join(" ")} must refuse`);
    assert.match(run.stderr, refusal);
    assert.doesNotMatch(run.stderr, /ENOENT/u);
  }
});

test("the goal-call flag wins over the env value and is logged before the files load", () => {
  const run = spawnSync(process.execPath, ["brain/src/main.ts", "--goal-calls-per-minute", "10", "--agent", "missing.json=http://127.0.0.1:1/mcp"], {
    encoding: "utf8",
    env: { ...process.env, MINE_AI_GOAL_CALLS_PER_MINUTE: "0" },
    timeout: 30_000,
  });
  assert.match(run.stderr, /ENOENT/u);
  assert.match(run.stdout, /goal calls per minute: 10/u);
});

// The stub never answers /mcp: the connect waits out the MCP SDK's 60 s request timeout, far past the bound below.
// The planted old order (handlers before the prepares) was still alive at the bound (red: "outlived SIGTERM by 15000 ms").
// limit: 1.6 s measured (the whole test, 3 runs at 0.9-1.6 s wall on 2026-12-24); the 15 s bound and 60 s timeout are wide.
test("a SIGTERM while a bot is still connecting ends the brain at once, as it did before the roster", { timeout: 60_000 }, async () => {
  const BOUND_MS = 15_000;
  let sawMcpRequest: () => void = () => {};
  const mcpRequest = new Promise<void>((resolve) => { sawMcpRequest = () => resolve(); });
  // The stub answers /health and never answers /mcp.
  const stub = createServer((request, response) => {
    if (request.url === "/health") return void response.end("{}");
    sawMcpRequest();
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const { port } = stub.address() as AddressInfo;
  // The tracked packaged character: personas/ is private and absent from a public checkout.
  const brain = spawn(process.execPath, ["brain/src/main.ts", "--agent", `packaging/personas/ayla.json=http://127.0.0.1:${port}/mcp`], {
    env: { ...process.env, MINE_AI_LLM_BASE_URL: "http://127.0.0.1:1/v1", MINE_AI_LLM_MODEL: "dummy" },
    stdio: "ignore",
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    brain.once("exit", (code, signal) => resolve({ code, signal }));
  });
  try {
    await Promise.race([mcpRequest, exit.then(() => { throw new Error("the brain exited before its bot connected"); })]);
    brain.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stillRunning = new Promise<"still running">((resolve) => { timer = setTimeout(() => resolve("still running"), BOUND_MS); });
    const outcome = await Promise.race([exit, stillRunning]);
    clearTimeout(timer);
    if (outcome === "still running") assert.fail(`the brain outlived SIGTERM by ${BOUND_MS} ms while its bot connected`);
    assert.equal(outcome.signal, "SIGTERM", "the brain ended by the signal, not by an error exit");
  } finally {
    brain.kill("SIGKILL");
    stub.closeAllConnections();
    stub.close();
  }
});

test("--roster-stdin is a flag, and with --agent it refuses to start before any persona file loads", () => {
  assert.equal(parseBrainArgs(["--roster-stdin"]).values["roster-stdin"], true);
  const run = spawnSync(process.execPath, ["brain/src/main.ts", "--roster-stdin", "--agent", "missing.json=http://127.0.0.1:1/mcp"], { encoding: "utf8", timeout: 30_000 });
  assert.notEqual(run.status, 0, "--roster-stdin with --agent must refuse");
  assert.match(run.stderr, /\[BAD_START_ARG\] --roster-stdin takes no --agent/u);
  assert.doesNotMatch(run.stderr, /ENOENT/u);
});
