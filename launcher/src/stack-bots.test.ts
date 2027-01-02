import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { RosterEvent } from "../../brain/src/roster-protocol.ts";
import { settingsPath } from "./settings.ts";
import { hostHealth, json, stackFixture, startedFixture, type StackFixture } from "./stack-test-support.ts";
import { describeStack, startBot, startStack, stopBot, type StackState } from "./stack.ts";
import { otherAgentsFile, type RunningBot } from "./stack-state.ts";
import { watchBotConnection } from "./stack-connection.ts";

for (const [label, settingsFileExists, expected] of [
  [
    "no settings file: the text says there is no file, the path and the way to get one",
    false,
    (root: string) => `There is no settings file at ${settingsPath(root)}, so there is no Minecraft server to join. Run the CraftyFolk setup again, or craftyfolk configure --server-local, then start CraftyFolk again.`,
  ],
  [
    "a settings file with no server: the text says where to set one",
    true,
    (root: string) => `There is no Minecraft server to join. Set one in ${settingsPath(root)} ("server"), then start CraftyFolk again.`,
  ],
] as const) {
  test(`startBot on a running stack with no server, ${label}`, async () => {
    const fixture = stackFixture((settings) => ({ ...settings, server: { kind: "none" } }));
    const state = await startStack(fixture.settings, fixture.manifest, fixture.children, fixture.root, { ...fixture.deps, settingsFileExists: () => settingsFileExists });
    assert.equal(state.phase, "running");
    const outcome = await startBot(state, "ayla");
    assert.deepEqual(outcome, { ok: false, reason: "not-ready", message: expected(fixture.root) });
    assert.deepEqual(fixture.children.spawns, []);
  });
}

/** A promise a test settles by hand, to hold a host's `/health` while the test acts on the stack. */
function gate(): { readonly opened: Promise<void>; open(): void } {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

const STOPPED_WHILE_STARTING = /was stopped while it was starting/;
const spawnedFor = (fixture: StackFixture, id: string): string[] => fixture.children.spawns.map((call) => call.name).filter((name) => name.endsWith(`-${id}`));
const botIds = (state: StackState): string[] => describeStack(state).bots.map((bot) => bot.id);

/** A running stack that starts no bot by itself, so each test starts the bots it needs. */
const stackWithoutBots = () => startedFixture((settings) => ({ ...settings, bots: [] }));

/** The host of the first bot (port 25575) answers `/health` only after `ready` opens. */
function holdFirstHost(fixture: StackFixture, ready: { readonly opened: Promise<void> }): void {
  fixture.network.route("GET", "http://127.0.0.1:25575/health", async () => {
    await ready.opened;
    return json({ ok: true });
  });
}

test("a bot stopped while its start waits in the queue is never launched and its start answers that it was stopped", async () => {
  const { fixture, state } = await stackWithoutBots();
  const aylaHealth = gate();
  holdFirstHost(fixture, aylaHealth);
  const ayla = startBot(state, "ayla");
  const brea = startBot(state, "brea");
  assert.equal((await stopBot(state, "brea")).ok, true);
  aylaHealth.open();
  const aylaOutcome = await ayla;
  assert.equal(aylaOutcome.ok, true, aylaOutcome.message);
  const breaOutcome = await brea;
  assert.equal(breaOutcome.ok, false);
  assert.match(breaOutcome.message, STOPPED_WHILE_STARTING);
  assert.deepEqual(spawnedFor(fixture, "brea"), []);
  assert.deepEqual(botIds(state), ["ayla"]);
});

test("a bot stopped during its host's health wait answers that it was stopped, not that the host ended, and gets no brain", async () => {
  const { fixture, state } = await stackWithoutBots();
  fixture.network.route("GET", "http://127.0.0.1:25575/health", async () => {
    await stopBot(state, "brea");
    return json({}, 503);
  });
  const outcome = await startBot(state, "brea");
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, STOPPED_WHILE_STARTING);
  assert.deepEqual(spawnedFor(fixture, "brea"), ["host-brea"]);
  assert.deepEqual(botIds(state), []);
});

test("a bot whose stop is still killing its host when the host turns healthy gets no brain, never goes back to running and is not startable until the stop ends", async () => {
  const { fixture, state } = await stackWithoutBots();
  const hostStopBegun = gate();
  const hostStopHeld = gate();
  let firstHostStop = true;
  const stopChild = fixture.children.stop.bind(fixture.children);
  // A slow kill: the first stop of the host (the player's `stopBot`) is held, the start's own stop of it goes through.
  fixture.children.stop = async (name, options) => {
    if (name === "host-brea" && firstHostStop) {
      firstHostStop = false;
      hostStopBegun.open();
      await hostStopHeld.opened;
    }
    return stopChild(name, options);
  };
  const stopping: ReturnType<typeof stopBot>[] = [];
  fixture.network.route("GET", "http://127.0.0.1:25575/health", async () => {
    stopping.push(stopBot(state, "brea"));
    await hostStopBegun.opened;
    return json({ ok: true });
  });
  const start = startBot(state, "brea");
  const bot = state.bots.get("brea")!;
  const outcome = await start;
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, STOPPED_WHILE_STARTING);
  assert.equal(bot.status, "stopping");
  assert.deepEqual(spawnedFor(fixture, "brea"), ["host-brea"]);
  assert.deepEqual(botIds(state), ["brea"]);
  const restart = await startBot(state, "brea");
  assert.equal(restart.ok, false);
  assert.equal(restart.ok === false && restart.reason, "not-ready");
  assert.match(restart.message, /is stopping/);
  hostStopHeld.open();
  assert.equal((await stopping[0]!).ok, true);
  assert.equal(bot.status, "stopping");
  assert.deepEqual(botIds(state), []);
});

test("a bot stopped while its port is being chosen is never launched", async () => {
  const { fixture, state } = await stackWithoutBots();
  const choosingPort = gate();
  const portChosen = gate();
  const freePort = state.deps.freePort;
  state.deps.freePort = async (start, taken) => {
    choosingPort.open();
    await portChosen.opened;
    return freePort(start, taken);
  };
  const brea = startBot(state, "brea");
  await choosingPort.opened;
  assert.equal((await stopBot(state, "brea")).ok, true);
  portChosen.open();
  const outcome = await brea;
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, STOPPED_WHILE_STARTING);
  assert.deepEqual(spawnedFor(fixture, "brea"), []);
  assert.deepEqual(botIds(state), []);
});

test("a bot stopped while queued starts again during the same wait: one host, the one brain, listed in the status", async () => {
  const { fixture, state } = await stackWithoutBots();
  const aylaHealth = gate();
  holdFirstHost(fixture, aylaHealth);
  const ayla = startBot(state, "ayla");
  const firstBrea = startBot(state, "brea");
  assert.equal((await stopBot(state, "brea")).ok, true);
  const secondBrea = startBot(state, "brea");
  aylaHealth.open();
  assert.equal((await ayla).ok, true);
  assert.match((await firstBrea).message, STOPPED_WHILE_STARTING);
  const second = await secondBrea;
  assert.equal(second.ok, true, second.message);
  assert.deepEqual(spawnedFor(fixture, "brea"), ["host-brea"]);
  assert.equal(fixture.children.spawns.filter((call) => call.name === "brain").length, 1, "one brain for both starts of Brea");
  assert.deepEqual(botIds(state), ["ayla", "brea"]);
  assert.equal(state.bots.get("brea")!.status, "running");
});

// Plan 2026-11-06-installer-improvements T2, spec D3: the key reaches the brain through its environment only; it is
// visible in no process's command line (Task Manager, `ps`), and the blob in settings.json is no secret to pass on either.
test("the brain gets the clear API key in its environment and no spawned process has it, or the blob, in an argument or the host's environment", async () => {
  const { fixture } = await startedFixture((settings) => ({ ...settings, llm: { kind: "remote", baseUrl: "https://api.example.test/v1", apiKey: "sk-clear-secret", apiKeyProtected: "BLOB-BASE64", loadedKey: "sk-clear-secret", model: "m" } }));
  assert.equal(fixture.children.optionsOf("brain").env.MINE_AI_LLM_API_KEY, "sk-clear-secret");
  for (const call of fixture.children.spawns) {
    assert.equal([call.cmd, ...call.args].some((argument) => argument.includes("sk-clear-secret") || argument.includes("BLOB-BASE64")), false, `${call.name} was given the key in its command line`);
  }
  assert.equal(JSON.stringify(fixture.children.optionsOf("host-ayla").env).includes("sk-clear-secret"), false);
  assert.equal(JSON.stringify(fixture.children.optionsOf("brain").env).includes("BLOB-BASE64"), false);
  const stdin = fixture.children.stdinText.get("brain") ?? "";
  assert.ok(stdin.includes('"cmd":"add"'), "the brain was written its add");
  assert.equal(stdin.includes("sk-clear-secret") || stdin.includes("BLOB-BASE64"), false, "the key is in no line of the brain's stdin");
});

test("a bot removed while the brain plays another: its remove is written before its host stops, the brain keeps running; the last bot out stops it, and a later start spawns a new one", async () => {
  const { fixture, state } = await startedFixture((settings) => ({ ...settings, bots: ["ayla", "brea"] }));
  const stopChild = fixture.children.stop.bind(fixture.children);
  let removesWrittenBeforeHostStop: number | undefined;
  fixture.children.stop = async (name, options) => {
    if (name === "host-ayla") removesWrittenBeforeHostStop = fixture.children.brainCommands().filter((command) => command.cmd === "remove" && command.id === "ayla").length;
    return stopChild(name, options);
  };
  fixture.events.length = 0;
  assert.equal((await stopBot(state, "ayla")).ok, true);
  assert.equal(removesWrittenBeforeHostStop, 1, "the remove reached the brain before the host stopped");
  assert.deepEqual(fixture.events, ["stop host-ayla"], "the brain keeps running for Brea");
  assert.ok(state.brain !== null);
  assert.equal((await stopBot(state, "brea")).ok, true);
  assert.deepEqual(fixture.events.filter((event) => event.startsWith("stop brain")), ["stop brain"], "the last bot out stops the brain");
  assert.equal(state.brain, null);
  assert.equal(state.bots.size, 0, "a stopped bot is forgotten");
  assert.equal((await startBot(state, "ayla")).ok, true);
  assert.equal(fixture.children.spawns.filter((call) => call.name === "brain").length, 2, "a later start spawns a new brain");
});

test("an add the brain fails: its host is stopped and the bot forgotten, while the other bot stays running", async () => {
  const { fixture, state } = await stackWithoutBots();
  const brainTakesIn = fixture.children.brain;
  fixture.children.brain = (command, emit) => {
    if (command.cmd === "add" && command.id === "ayla") return void queueMicrotask(() => emit({ event: "add-failed", seq: command.seq, id: command.id, error: "the persona file is not valid" }));
    return brainTakesIn(command, emit);
  };
  assert.equal((await startBot(state, "brea")).ok, true);
  const outcome = await startBot(state, "ayla");
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /could not take in Ayla: the persona file is not valid/u);
  assert.ok(fixture.events.includes("stop host-ayla"), "the host of the failed add is stopped");
  assert.deepEqual(botIds(state), ["brea"]);
  assert.equal(state.bots.get("brea")!.status, "running");
});

test("a stop while the add waits: the start says it was stopped, its host is stopped and no host is left running", async () => {
  const { fixture, state } = await stackWithoutBots();
  let addSeq = 0;
  let stopping: ReturnType<typeof stopBot> | undefined;
  fixture.children.brain = (command, emit) => {
    // The player stops the bot while its add is read: the add fails under its own seq, then the stop's remove is answered (the roster's order).
    if (command.cmd === "add") {
      addSeq = command.seq;
      return void (stopping = stopBot(state, "ayla"));
    }
    queueMicrotask(() => {
      emit({ event: "add-failed", seq: addSeq, id: command.id, error: "removed before it started" });
      emit({ event: "removed", seq: command.seq, id: command.id });
    });
  };
  const outcome = await startBot(state, "ayla");
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, STOPPED_WHILE_STARTING);
  assert.equal((await stopping!).ok, true, "the stop itself answers ok");
  assert.ok(fixture.events.indexOf("stop host-ayla") > -1, "the host is stopped");
  assert.deepEqual(botIds(state), []);
});

test("a bot's stop does not cut off the remove of another bot that is still stopping: the brain stops only with the last bot's stop", async () => {
  const { fixture, state } = await startedFixture((settings) => ({ ...settings, bots: ["ayla", "brea"] }));
  const answer = fixture.children.brain;
  let answerAyla = (): void => {};
  fixture.children.brain = (command, emit) => {
    if (command.cmd === "remove" && command.id === "ayla") {
      answerAyla = () => emit({ event: "removed", seq: command.seq, id: "ayla" });
      return;
    }
    answer(command, emit);
  };
  const ayla = stopBot(state, "ayla");
  assert.equal((await stopBot(state, "brea")).ok, true);
  assert.ok(!fixture.events.includes("stop brain"), "Ayla is still taken out of the brain: the brain keeps playing");
  answerAyla();
  assert.equal((await ayla).ok, true);
  assert.ok(fixture.events.includes("stop brain"), "the last bot out stops the brain");
});

/** Holds the brain's kill until `release`; `asked` settles once the kill was asked for. */
function holdBrainStop(fixture: StackFixture): { readonly asked: Promise<void>; release(): void } {
  const asked = gate();
  const killed = gate();
  const stopChild = fixture.children.stop.bind(fixture.children);
  fixture.children.stop = async (name, options) => {
    if (name === "brain") {
      asked.open();
      await killed.opened;
    }
    return stopChild(name, options);
  };
  return { asked: asked.opened, release: killed.open };
}

/** Every microtask now queued, and the ones they queue, has run: a start that only waits on promises is at its wait. */
const promiseChainsDrained = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

test("a bot stopped while its add waits for a killed brain: the new brain gets no add for it, and it starts again", async () => {
  const { fixture, state } = await startedFixture();
  const brain = holdBrainStop(fixture);
  const healthy = gate();
  fixture.network.route("GET", "http://127.0.0.1:25575/health", () => {
    healthy.open();
    return json({ ok: true });
  });
  const aylaStop = stopBot(state, "ayla");
  await brain.asked;
  const brea = startBot(state, "brea");
  await healthy.opened;
  await promiseChainsDrained(); // Brea's start now waits for the killed brain's exit
  const zed = startBot(state, "zed"); // queued behind Brea: a bot is starting, so the stack keeps a brain
  assert.equal((await stopBot(state, "brea")).ok, true);
  brain.release();
  assert.equal((await aylaStop).ok, true);
  const outcome = await brea;
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, STOPPED_WHILE_STARTING);
  assert.equal((await zed).ok, true);
  assert.deepEqual(fixture.children.brainCommands().filter((command) => command.id === "brea"), [], "no add is written for a stopped bot");
  assert.equal((await startBot(state, "brea")).ok, true);
  assert.deepEqual([state.bots.get("brea")!.status, state.bots.get("zed")!.status], ["running", "running"]);
});

test("two starts of an ended bot at once, while its brain is still being killed: the second is running with one host and one add, the first says it is starting", async () => {
  const { fixture, state } = await startedFixture();
  const brain = holdBrainStop(fixture);
  fixture.children.crash("host-ayla", 1);
  await brain.asked; // the last host ended: the idle brain is being killed
  const spawned = fixture.children.spawns.length;
  const added = fixture.children.brainCommands().filter((command) => command.cmd === "add").length;
  const first = startBot(state, "ayla");
  await promiseChainsDrained(); // the first start's stop of the ended bot now waits for the brain's exit
  const second = startBot(state, "ayla");
  brain.release();
  assert.deepEqual(await Promise.all([first, second]), [
    { ok: false, reason: "already-running", message: "Ayla is already starting." },
    { ok: true, message: "Ayla is running (host port 25575)." },
  ]);
  assert.deepEqual(fixture.children.spawns.slice(spawned).map((call) => call.name), ["host-ayla", "brain"]);
  assert.equal(fixture.children.brainCommands().filter((command) => command.cmd === "add").length, added + 1);
});

for (const [label, answer] of [
  ["is taken", "added"],
  ["fails", "add-failed"],
  ["is never answered", null],
] as const) {
  test(`an add that ${label} with its host already dead: the start fails with a line that names the host's end, not the brain`, async () => {
    const { fixture, state } = await stackWithoutBots();
    fixture.children.brain = (command, emit) => {
      const { seq, id } = command;
      if (command.cmd === "remove") return void queueMicrotask(() => emit({ event: "removed", seq, id }));
      fixture.children.crash("host-ayla", 1);
      if (answer === null) return;
      queueMicrotask(() => emit(answer === "added" ? { event: answer, seq, id } : { event: answer, seq, id, error: "no connection to the host" }));
    };
    const outcome = await startBot(state, "ayla");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.message, `The host of Ayla ended (code 1) while the brain took it in. See ${join(fixture.root, "logs", "host-ayla.log")}.`);
    assert.deepEqual(botIds(state), []);
  });
}

test("the last running bot stopped while another start then fails at its host: the idle brain is stopped", async () => {
  const { fixture, state } = await startedFixture();
  const ready = gate();
  fixture.network.route("GET", "http://127.0.0.1:25576/health", async () => {
    await ready.opened;
    return json({}, 503);
  });
  const brea = startBot(state, "brea");
  assert.equal((await stopBot(state, "ayla")).ok, true);
  fixture.children.crash("host-brea", 1);
  ready.open();
  assert.equal((await brea).ok, false);
  assert.equal(state.brain, null, "no bot plays: the idle brain is stopped");
});

test("a bot the brain stopped by itself starts again: its old host is stopped first, and a new brain takes it in", async () => {
  const { fixture, state } = await stackWithoutBots();
  let emitStopped: ((event: RosterEvent) => void) | undefined;
  let addSeq = 0;
  const answer = fixture.children.brain;
  fixture.children.brain = (command, emit) => {
    emitStopped = emit;
    if (command.cmd === "add") addSeq = command.seq;
    answer(command, emit);
  };
  assert.equal((await startBot(state, "ayla")).ok, true);
  // The brain's own stop line for the add that took Ayla in (its seq is the add's, as the roster writes it).
  emitStopped!({ event: "stopped", seq: addSeq, id: "ayla", error: "model failed" });
  assert.equal(state.bots.get("ayla")!.status, "ended");
  fixture.events.length = 0;
  assert.equal((await startBot(state, "ayla")).ok, true);
  assert.ok(fixture.events.indexOf("stop host-ayla") < fixture.events.indexOf("spawn host-ayla"), "the old host is stopped before the new one starts");
  assert.equal(fixture.children.spawns.filter((call) => call.name === "brain").length, 2, "the start spawns a new brain");
});

test("a host that ends by itself: its remove is written, the bot is ended and the others keep running; its start again works", async () => {
  const { fixture, state } = await startedFixture((settings) => ({ ...settings, bots: ["ayla", "brea"] }));
  fixture.children.crash("host-ayla", 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(state.bots.get("ayla")!.status, "ended");
  assert.equal(state.bots.get("brea")!.status, "running");
  assert.deepEqual(fixture.children.brainCommands().at(-1), { cmd: "remove", seq: 2, id: "ayla" });
  assert.equal((await startBot(state, "ayla")).ok, true);
  // The start first stops the ended bot: its remove is seq 3, then its add is seq 4.
  assert.deepEqual(fixture.children.brainCommands().at(-1), { cmd: "add", seq: 4, id: "ayla", persona: join(fixture.root, "personas", "ayla.json"), url: "http://127.0.0.1:25575/mcp" });
  assert.equal(fixture.children.spawns.filter((call) => call.name === "brain").length, 1, "the same brain takes it in again");
});

test("a host that a signal killed is named by the signal, not by an empty exit code", async () => {
  const fixture = stackFixture((settings) => ({ ...settings, bots: ["ayla"] }));
  hostHealth(fixture, 25_575);
  const spawn = fixture.children.spawn.bind(fixture.children);
  let kill!: () => void;
  fixture.children.spawn = (name, cmd, args, options) => {
    const child = spawn(name, cmd, args, options);
    if (name !== "host-ayla") return child;
    return { ...child, exited: new Promise((resolve) => (kill = () => resolve({ code: null, signal: "SIGKILL" }))) };
  };
  await startStack(fixture.settings, fixture.manifest, fixture.children, fixture.root, fixture.deps);
  kill();
  await new Promise<void>((resolve) => void setImmediate(resolve));
  assert.equal(
    fixture.said.find((line) => line.startsWith("The host of Ayla ended")),
    `The host of Ayla ended (signal SIGKILL); Ayla is no longer playing. See ${join(fixture.root, "logs", "host-ayla.log")}. Start it again with: craftyfolk bot start ayla`,
  );
});

test("the other-agents file holds the bots of the stack before each add reaches the brain", async () => {
  const { fixture, state } = await stackWithoutBots();
  const file = join(fixture.root, "run", "other-agents.json");
  const listedAtAdd: string[][] = [];
  const brainTakesIn = fixture.children.brain;
  fixture.children.brain = (command, emit) => {
    if (command.cmd === "add") listedAtAdd.push((JSON.parse(readFileSync(file, "utf8")) as { usernames: string[] }).usernames);
    return brainTakesIn(command, emit);
  };
  assert.equal((await startBot(state, "ayla")).ok, true);
  assert.equal((await startBot(state, "brea")).ok, true);
  assert.deepEqual(listedAtAdd, [["Ayla"], ["Ayla", "Brea"]]);
});

test("an idle brain that fails to stop does not fail the bot's stop: the stop answers ok and says the brain's failure on its own line", async () => {
  const { fixture, state } = await startedFixture();
  const stopChild = fixture.children.stop.bind(fixture.children);
  fixture.children.stop = async (name, options) => {
    if (name === "brain") throw new Error("brain would not end");
    return stopChild(name, options);
  };
  assert.deepEqual(await stopBot(state, "ayla"), { ok: true, message: "Ayla stopped." });
  assert.ok(fixture.said.some((line) => line.includes("brain") && line.includes("brain would not end")), fixture.said.join("\n"));
});

// Plan 2026-12-27-fix-lost-connection Task 4: the launcher says when a running bot loses its connection, is back, or does not try again.
const LOST_REASON = "Minecraft kicked MineAI: Flying is not enabled";
const LOST_LINE = `Ayla lost the server (${LOST_REASON}); trying again.`;
const BACK_LINE = "Ayla is back.";
const GAVE_UP_LINE = `Ayla lost the server (${LOST_REASON}) and does not try again: its host gave up starting it. Fix that, then: craftyfolk bot start ayla`;
const HOST_DIAGNOSTICS = "http://127.0.0.1:25575/diagnostics/runtime";

/** One host answer of `GET /diagnostics/runtime` (`runtime-supervisor-requests.ts`): an outage with these fields, else ready. */
const outageOf = (fields: { final?: string | null; retrying?: boolean; reason?: string; attempt?: number }) => ({
  state: "failed",
  outage: { reason: LOST_REASON, final: null, attempt: 1, retrying: true, ...fields },
});
const READY = { state: "ready", outage: null };

/** Answers the host's diagnostics one request after the other; `"refused"` is a refused connection. A request past the list is a refusal. */
function diagnosticsAnswers(fixture: StackFixture, answers: (object | "refused")[]): void {
  fixture.network.route("GET", HOST_DIAGNOSTICS, () => {
    const next = answers.shift();
    return next === undefined || next === "refused" ? Promise.reject(new TypeError("refused")) : json(next);
  });
}

const diagnosticsRequests = (fixture: StackFixture): number => fixture.network.requests.filter((request) => request.url === HOST_DIAGNOSTICS).length;

/** The other-agents file the brains read (`stack-state.ts` `otherAgentsFile`). */
const readOtherAgents = (state: StackState): unknown => JSON.parse(readFileSync(otherAgentsFile(state), "utf8"));

/**
 * Runs a bot's connection watch by hand: each `turn()` releases its wait, then reports `"waiting"` once the watch waits
 * again, or `"ended"` once it has returned. The watch's own sleep (5 s) is replaced for this test only: the stack's other
 * waits (a brain's answer to a stop or a start) go on as the fixture sleeps.
 */
function watchByTurns(state: StackState, bot: RunningBot) {
  const releases: (() => void)[] = [];
  const reached: { next: (() => void) | null } = { next: null };
  const sleepOfStack = state.deps.sleep;
  state.deps.sleep = (ms) =>
    ms !== 5_000
      ? sleepOfStack(ms)
      : new Promise<void>((resolve) => {
          releases.push(resolve);
          reached.next?.();
        });
  const ended = watchBotConnection(state, bot).then(() => "ended" as const);
  return {
    async turn(): Promise<"waiting" | "ended"> {
      const waiting = new Promise<"waiting">((resolve) => (reached.next = () => resolve("waiting")));
      releases.shift()?.();
      return Promise.race([waiting, ended]);
    },
  };
}

/** A started Ayla on port 25575 (its own watch is not running: the stack fixture supplies a no-op). */
async function runningAyla() {
  const { fixture, state } = await stackWithoutBots();
  const started = await startBot(state, "ayla");
  assert.equal(started.ok, true, started.message);
  const bot = state.bots.get("ayla")!;
  return { fixture, state, bot, said: fixture.said.length };
}

test("a lost connection is said once over three turns of outage, and the bot being back is said once after it", async () => {
  const { fixture, state, bot, said } = await runningAyla();
  diagnosticsAnswers(fixture, [outageOf({ attempt: 1 }), outageOf({ attempt: 2 }), outageOf({ attempt: 3 }), READY, READY]);
  const watch = watchByTurns(state, bot);
  await watch.turn();
  await watch.turn();
  await watch.turn();
  assert.deepEqual(fixture.said.slice(said), [LOST_LINE]);
  assert.equal(bot.status, "running");
  await watch.turn();
  await watch.turn();
  assert.deepEqual(fixture.said.slice(said), [LOST_LINE, BACK_LINE]);
});

test("an NBT kick reason reads as its words in the lost line", async () => {
  const { fixture, state, bot, said } = await runningAyla();
  const nbtReason = JSON.stringify({ type: "compound", value: { text: { type: "string", value: "Flying is not enabled" } } });
  diagnosticsAnswers(fixture, [outageOf({ reason: nbtReason })]);
  await watchByTurns(state, bot).turn();
  assert.deepEqual(fixture.said.slice(said), ["Ayla lost the server (Flying is not enabled); trying again."]);
});

const GIVE_UPS = [
  ["name_in_use", "another player is on the server with that name"],
  ["banned", "the server banned it"],
  ["not_whitelisted", "it is not on the server's whitelist"],
  [null, "its host gave up starting it"],
] as const;

for (const [final, why] of GIVE_UPS) {
  test(`a lost connection that does not try again (${final ?? "host gave up"}) says why, ends the bot, and "bot start" starts it`, async () => {
    const { fixture, state, bot, said } = await runningAyla();
    assert.deepEqual(readOtherAgents(state), { usernames: ["Ayla"] });
    diagnosticsAnswers(fixture, [outageOf({ final, retrying: false })]);
    const watch = watchByTurns(state, bot);
    assert.equal(await watch.turn(), "ended");
    assert.deepEqual(fixture.said.slice(said), [`Ayla lost the server (${LOST_REASON}) and does not try again: ${why}. Fix that, then: craftyfolk bot start ayla`]);
    assert.equal(bot.status, "ended");
    assert.deepEqual(readOtherAgents(state), { usernames: [] });
    // The one brain gets the bot's remove, and stops: no bot plays in it.
    assert.equal(fixture.children.brainCommands().at(-1)?.cmd, "remove");
    assert.equal(state.brain, null);
    const restart = await startBot(state, "ayla");
    assert.equal(restart.ok, true, restart.message);
    assert.equal(state.bots.get("ayla")!.status, "running");
    assert.deepEqual(spawnedFor(fixture, "ayla"), ["host-ayla", "host-ayla"]);
    assert.equal(fixture.children.spawns.filter((call) => call.name === "brain").length, 2, "a new brain takes it in");
  });
}

/** Each way a bot's watch must end at once: the stop happens while the watch waits, and the watch then says nothing. */
const ENDED_WITHOUT_A_LINE: [string, (state: StackState, bot: RunningBot) => Promise<unknown> | void][] = [
  ["stopped", async (state) => assert.equal((await stopBot(state, "ayla")).ok, true)],
  ["no longer in the stack", (state, bot) => void state.bots.delete(bot.id)],
  ["with status stopping", (_state, bot) => void (bot.status = "stopping")],
  ["while its stack is stopping", (state) => void (state.phase = "stopping")],
];

for (const [label, stop] of ENDED_WITHOUT_A_LINE) {
  test(`a bot ${label} ends its watch with no line and asks its host nothing`, async () => {
    const { fixture, state, bot, said } = await runningAyla();
    diagnosticsAnswers(fixture, [outageOf({})]);
    const watch = watchByTurns(state, bot);
    await stop(state, bot);
    assert.equal(await watch.turn(), "ended");
    assert.deepEqual(fixture.said.slice(said), []);
    assert.equal(diagnosticsRequests(fixture), 0);
  });
}

test("a bot stopped while its host answers gets no line and keeps its stopping status", async () => {
  const { fixture, state, bot, said } = await runningAyla();
  fixture.network.route("GET", HOST_DIAGNOSTICS, () => {
    bot.status = "stopping";
    return json(outageOf({}));
  });
  const watch = watchByTurns(state, bot);
  assert.equal(await watch.turn(), "waiting");
  assert.deepEqual(fixture.said.slice(said), []);
  assert.equal(await watch.turn(), "ended");
  assert.deepEqual(fixture.said.slice(said), []);
  assert.equal(bot.status, "stopping");
});

test("a lost connection the host then gives up on is said as given up, after its lost line", async () => {
  const { fixture, state, bot, said } = await runningAyla();
  diagnosticsAnswers(fixture, [outageOf({}), outageOf({ retrying: false })]);
  const watch = watchByTurns(state, bot);
  assert.equal(await watch.turn(), "waiting");
  assert.equal(await watch.turn(), "ended");
  assert.deepEqual(fixture.said.slice(said), [LOST_LINE, GAVE_UP_LINE]);
  assert.equal(bot.status, "ended");
});

test("a refusal the host still retries on is said at once, as its final line", async () => {
  const { fixture, state, bot, said } = await runningAyla();
  diagnosticsAnswers(fixture, [outageOf({ final: "banned" })]);
  assert.equal(await watchByTurns(state, bot).turn(), "ended");
  assert.deepEqual(fixture.said.slice(said), [`Ayla lost the server (${LOST_REASON}) and does not try again: the server banned it. Fix that, then: craftyfolk bot start ayla`]);
  assert.equal(bot.status, "ended");
});

test("a host that is starting again is not yet back", async () => {
  const { fixture, state, bot, said } = await runningAyla();
  diagnosticsAnswers(fixture, [outageOf({}), { state: "starting", outage: null }, READY]);
  const watch = watchByTurns(state, bot);
  assert.equal(await watch.turn(), "waiting");
  assert.equal(await watch.turn(), "waiting");
  assert.deepEqual(fixture.said.slice(said), [LOST_LINE]);
  assert.equal(await watch.turn(), "waiting");
  assert.deepEqual(fixture.said.slice(said), [LOST_LINE, BACK_LINE]);
});

test("a started bot is watched by the real watch, which first waits 5 s", async () => {
  const { state } = await stackWithoutBots();
  delete state.deps.watchBotConnection;
  const sleepOfStack = state.deps.sleep;
  const waits: number[] = [];
  state.deps.sleep = (ms) => {
    waits.push(ms);
    return ms === 5_000 ? new Promise<void>(() => {}) : sleepOfStack(ms);
  };
  assert.equal((await startBot(state, "ayla")).ok, true);
  assert.equal(waits.includes(5_000), true);
});

test("a diagnostics request that is refused says nothing, and the next answer is read as usual", async () => {
  const { fixture, state, bot, said } = await runningAyla();
  diagnosticsAnswers(fixture, ["refused", "refused", outageOf({})]);
  const watch = watchByTurns(state, bot);
  await watch.turn();
  await watch.turn();
  assert.deepEqual(fixture.said.slice(said), []);
  assert.equal(bot.status, "running");
  await watch.turn();
  assert.deepEqual(fixture.said.slice(said), [LOST_LINE]);
  assert.equal(diagnosticsRequests(fixture), 3);
});
