import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { settingsPath } from "./settings.ts";
import { json, stackFixture, startedFixture, type StackFixture } from "./stack-test-support.ts";
import { describeStack, startBot, startStack, stopBot, type StackState } from "./stack.ts";
import { otherAgentsFile, type RunningBot } from "./stack-state.ts";
import { watchBotConnection } from "./stack-connection.ts";

for (const [label, settingsFileExists, expected] of [
  [
    "no settings file: the text says there is no file, the path and the way to get one",
    false,
    (root: string) => `There is no settings file at ${settingsPath(root)}, so there is no Minecraft server to join. Run the Mine AI setup again, or mine-ai configure --server-local, then start Mine AI again.`,
  ],
  [
    "a settings file with no server: the text says where to set one",
    true,
    (root: string) => `There is no Minecraft server to join. Set one in ${settingsPath(root)} ("server"), then start Mine AI again.`,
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

test("a bot stopped while queued starts again during the same wait: one host, one brain, listed in the status", async () => {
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
  assert.deepEqual(spawnedFor(fixture, "brea"), ["host-brea", "brain-brea"]);
  assert.deepEqual(botIds(state), ["ayla", "brea"]);
  assert.equal(state.bots.get("brea")!.status, "running");
});

// Plan 2026-11-06-installer-improvements T2, spec D3: the key reaches the brain through its environment only; it is
// visible in no process's command line (Task Manager, `ps`), and the blob in settings.json is no secret to pass on either.
test("the brain gets the clear API key in its environment and no spawned process has it, or the blob, in an argument or the host's environment", async () => {
  const { fixture } = await startedFixture((settings) => ({ ...settings, llm: { kind: "remote", baseUrl: "https://api.example.test/v1", apiKey: "sk-clear-secret", apiKeyProtected: "BLOB-BASE64", loadedKey: "sk-clear-secret", model: "m" } }));
  assert.equal(fixture.children.optionsOf("brain-ayla").env.MINE_AI_LLM_API_KEY, "sk-clear-secret");
  for (const call of fixture.children.spawns) {
    assert.equal([call.cmd, ...call.args].some((argument) => argument.includes("sk-clear-secret") || argument.includes("BLOB-BASE64")), false, `${call.name} was given the key in its command line`);
  }
  assert.equal(JSON.stringify(fixture.children.optionsOf("host-ayla").env).includes("sk-clear-secret"), false);
  assert.equal(JSON.stringify(fixture.children.optionsOf("brain-ayla").env).includes("BLOB-BASE64"), false);
});

// Plan 2026-12-27-fix-lost-connection Task 4: the launcher says when a running bot loses its connection, is back, or does not try again.
const LOST_REASON = "Minecraft kicked MineAI: Flying is not enabled";
const LOST_LINE = `Ayla lost the server (${LOST_REASON}); trying again.`;
const BACK_LINE = "Ayla is back.";
const GAVE_UP_LINE = `Ayla lost the server (${LOST_REASON}) and does not try again: its host gave up starting it. Fix that, then: mine-ai bot start ayla`;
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
 * again, or `"ended"` once it has returned. The watch's own sleep is replaced for this test only.
 */
function watchByTurns(state: StackState, bot: RunningBot) {
  const releases: (() => void)[] = [];
  const reached: { next: (() => void) | null } = { next: null };
  state.deps.sleep = () =>
    new Promise<void>((resolve) => {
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
    assert.deepEqual(fixture.said.slice(said), [`Ayla lost the server (${LOST_REASON}) and does not try again: ${why}. Fix that, then: mine-ai bot start ayla`]);
    assert.equal(bot.status, "ended");
    assert.deepEqual(readOtherAgents(state), { usernames: [] });
    const restart = await startBot(state, "ayla");
    assert.equal(restart.ok, true, restart.message);
    assert.equal(state.bots.get("ayla")!.status, "running");
    assert.deepEqual(spawnedFor(fixture, "ayla"), ["host-ayla", "brain-ayla", "host-ayla", "brain-ayla"]);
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
  assert.deepEqual(fixture.said.slice(said), [`Ayla lost the server (${LOST_REASON}) and does not try again: the server banned it. Fix that, then: mine-ai bot start ayla`]);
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
