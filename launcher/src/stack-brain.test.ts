import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { addToBrain, removeFromBrain, stopBrain, stopIdleBrain } from "./stack-brain.ts";
import { logFile, type RunningBot, type StackState } from "./stack-state.ts";
import { createStack, type StackDeps } from "./stack.ts";
import type { RosterEvent } from "../../brain/src/roster-protocol.ts";
import { stackFixture, type StackFixture } from "./stack-test-support.ts";

// The fixture's personas: id and username, with the host port each bot gets (the fake port allocator counts up from 25575).
const BOTS: readonly [string, string][] = [
  ["ayla", "Ayla"],
  ["brea", "Brea"],
  ["zed", "Zed"],
  ["cleo", "Cleo"],
  ["dan", "Dan"],
];
const brainLog = (state: StackState): string => logFile(state, "brain");
// Read through a function: an assert on `state.brain` narrows it for the rest of a test, so a later read reports `never`.
const brainHolds = (state: StackState, id: string): boolean | undefined => state.brain?.held.has(id);

function startState(fixture: StackFixture): StackState {
  return createStack(fixture.settings, fixture.manifest, fixture.children, fixture.root, fixture.deps as StackDeps);
}

/** A bot the stack is starting: its persona file and its host port, both as `startBot` sets them. */
function startingBot(state: StackState, index: number): RunningBot {
  const [id, username] = BOTS[index]!;
  const bot: RunningBot = { id, username, hostPort: 25_575 + index, status: "starting", personaPath: join(state.root, "personas", `${id}.json`) };
  state.bots.set(id, bot);
  return bot;
}

test("one brain takes 1, 2 and 5 bots in: one spawn, its arguments without --agent, one add each with its persona file and host", async () => {
  for (const count of [1, 2, 5]) {
    const fixture = stackFixture();
    // The shared fixture has three personas; the 5-bot case adds the other two in its own folder.
    for (const [id, username] of BOTS.slice(3)) writeFileSync(join(fixture.root, "personas", `${id}.json`), JSON.stringify({ id, username }));
    const state = startState(fixture);
    const bots = BOTS.slice(0, count).map((_, index) => startingBot(state, index));
    for (const bot of bots) assert.equal(await addToBrain(state, bot), null);
    const spawns = fixture.children.spawns.filter((spawn) => spawn.name === "brain");
    assert.equal(spawns.length, 1, `${count} bots: one brain process`);
    const args = fixture.children.argsOf("brain");
    assert.ok(args.includes("--roster-stdin"));
    assert.ok(!args.includes("--agent"), "no --agent: the roster takes the bots");
    assert.equal(args[args.indexOf("--start-gap") + 1], "5");
    assert.ok(args.includes("--start-when-free"));
    assert.equal(args[args.indexOf("--model-slots") + 1], String(fixture.manifest.brainModelSlots));
    assert.equal(fixture.children.optionsOf("brain").stdin, "pipe");
    assert.deepEqual(
      fixture.children.brainCommands(),
      bots.map((bot) => ({ cmd: "add", seq: 1, id: bot.id, persona: bot.personaPath, url: `http://127.0.0.1:${bot.hostPort}/mcp` })),
      `${count} bots: one add each, the first seq of its id`,
    );
  }
});

test("an add-failed answer gives the brain's error and its log; the brain keeps running for the others", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  fixture.children.brain = (command, emit) => void queueMicrotask(() => emit({ event: "add-failed", seq: command.seq, id: command.id, error: "the persona file is not valid" }));
  assert.equal(await addToBrain(state, bot), `The brain could not take in Ayla: the persona file is not valid. See ${brainLog(state)}.`);
  assert.equal(state.brain?.child.isRunning(), true);
  assert.equal(state.brain?.held.has("ayla"), false);
});

test("no answer: the add gives up after brainAddMs and writes remove for that seq", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  fixture.children.brain = () => {};
  assert.equal(await addToBrain(state, bot), `The brain did not take Ayla in within ${fixture.manifest.waits.brainAddMs / 1_000} s. See ${brainLog(state)}.`);
  assert.equal(fixture.clock.time, fixture.manifest.waits.brainAddMs, "the wait ends at the bound on the fake clock");
  assert.deepEqual(fixture.children.brainCommands().map((command) => [command.cmd, command.seq]), [["add", 1], ["remove", 2]]);
});

test("a late add-failed or stopped of an older seq neither fails the newer add nor ends its bot", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  fixture.children.brain = () => {};
  await addToBrain(state, bot); // seq 1 gives up (seq 2 is its remove)
  let emitLate: ((event: RosterEvent) => void) | undefined;
  fixture.children.brain = (command, emit) => {
    if (command.cmd !== "add") return;
    emitLate = emit;
    // The newer answer comes first, then the older seq's late answers: both must be ignored.
    emit({ event: "added", seq: command.seq, id: "ayla" });
    emit({ event: "add-failed", seq: 1, id: "ayla", error: "a late answer" });
  };
  assert.equal(await addToBrain(state, bot), null);
  assert.equal(state.brain?.held.has("ayla"), true);
  assert.equal(fixture.children.spawns.filter((spawn) => spawn.name === "brain").length, 1, "the same brain takes the newer add");
  bot.status = "running";
  emitLate!({ event: "stopped", seq: 1, id: "ayla", error: "an old run" });
  assert.equal(bot.status, "running");
  assert.ok(!fixture.said.some((line) => line.includes("stopped playing")));
});

test("a line of a stopped brain is ignored: its stopped event says nothing and marks no bot ended", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  let answerLate: ((event: Parameters<Parameters<typeof fixture.children.brain>[1]>[0]) => void) | undefined;
  fixture.children.brain = (command, emit) => {
    answerLate = emit;
    queueMicrotask(() => emit({ event: "added", seq: command.seq, id: command.id }));
  };
  assert.equal(await addToBrain(state, bot), null);
  bot.status = "running";
  await stopBrain(state);
  answerLate!({ event: "stopped", seq: 1, id: "ayla", error: "model failed" });
  assert.equal(bot.status, "running");
  assert.ok(!fixture.said.some((line) => line.includes("stopped playing")));
});

test("remove takes a character out and drops it from held; a remove never answered returns after BRAIN_REMOVE_TIMEOUT_MS (10 s)", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  assert.equal(await addToBrain(state, bot), null);
  await removeFromBrain(state, bot);
  assert.equal(state.brain?.held.has("ayla"), false);
  assert.deepEqual(fixture.children.brainCommands().at(-1), { cmd: "remove", seq: 2, id: "ayla" });
  assert.equal(await addToBrain(state, bot), null);
  const before = fixture.clock.time;
  fixture.children.brain = () => {};
  await removeFromBrain(state, bot);
  assert.equal(fixture.clock.time - before, 10_000);
});

test("stopIdleBrain keeps the brain while a bot runs; with none left it stops the brain, and a later add waits for its exit", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  assert.equal(await addToBrain(state, bot), null);
  bot.status = "running";
  await stopIdleBrain(state);
  assert.ok(state.brain !== null, "a bot still runs: the brain stays");
  bot.status = "ended";
  // The old child's stop completes only when released, so the add must wait for it.
  const stop = fixture.children.stop.bind(fixture.children);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  fixture.children.stop = async (name, options) => {
    const result = await stop(name, options);
    if (name === "brain") {
      await gate;
      fixture.events.push("brain exited");
    }
    return result;
  };
  const idle = stopIdleBrain(state);
  assert.equal(state.brain, null);
  const other = startingBot(state, 1);
  const adding = addToBrain(state, other);
  release();
  await idle;
  assert.equal(await adding, null);
  const spawnAt = fixture.events.lastIndexOf("spawn brain");
  assert.ok(fixture.events.indexOf("brain exited") < spawnAt, "the new brain starts after the old one exited");
});

test("a brain that ends by itself while an add waits: the add says so, the brain is forgotten and the exit is counted", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  fixture.children.brain = () => fixture.children.crash("brain", 1);
  assert.equal(await addToBrain(state, bot), `The brain ended before it took Ayla in. See ${brainLog(state)}.`);
  assert.equal(state.brain, null);
  assert.equal(state.brainExits.length, 1);
});

test("a stop asked while an add waits gives the stopped line with no remove; no add starts after a stop; a bot with no persona file is refused without a brain", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  // The stop comes while the add is written, so the brain was spawned and the add waits for its answer.
  fixture.children.brain = () => {
    state.phase = "stopping";
  };
  assert.equal(await addToBrain(state, bot), "Ayla was stopped while it was starting.");
  assert.deepEqual(fixture.children.brainCommands().map((command) => command.cmd), ["add"]);
  const commandsBefore = fixture.children.brainCommands().length;
  state.phase = "stopping";
  assert.equal(await addToBrain(state, bot), "Ayla was stopped while it was starting.");
  assert.equal(fixture.children.brainCommands().length, commandsBefore, "no add is written after a stop");
  state.phase = "running";
  delete bot.personaPath;
  assert.equal(await addToBrain(state, bot), "The brain could not take in Ayla: its persona file is not known.");
  assert.equal(fixture.children.brainCommands().length, commandsBefore, "no add is written for a bot with no persona file");
});

// What a stop or a host's end leaves is refused; a `running` bot is one a restarted brain takes in again.
for (const [status, refused] of [["starting", false], ["running", false], ["stopping", true], ["ended", true]] as const) {
  test(`an add of a ${status} bot ${refused ? "writes nothing" : "is written"}`, async () => {
    const fixture = stackFixture();
    const state = startState(fixture);
    const bot = startingBot(state, 0);
    bot.status = status;
    assert.equal(await addToBrain(state, bot), refused ? "Ayla was stopped while it was starting." : null);
    assert.equal(fixture.children.brainCommands().length, refused ? 0 : 1);
  });
}

test("a bot stopped while its add waits: the add ends at once with its stopped line, not after brainAddMs", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  let addSeq = 0;
  let removing: Promise<void> | undefined;
  fixture.children.brain = (command, emit) => {
    if (command.cmd === "add") {
      addSeq = command.seq;
      queueMicrotask(() => {
        bot.status = "stopping";
        removing = removeFromBrain(state, bot);
      });
      return;
    }
    // As the roster does: the cancelled add fails under its own seq, then the remove is answered.
    queueMicrotask(() => {
      emit({ event: "add-failed", seq: addSeq, id: command.id, error: "removed before it started" });
      emit({ event: "removed", seq: command.seq, id: command.id });
    });
  };
  assert.equal(await addToBrain(state, bot), "Ayla was stopped while it was starting.");
  await removing;
  assert.ok(fixture.clock.time < fixture.manifest.waits.brainAddMs, "the add did not wait for its bound");
  assert.deepEqual(fixture.children.brainCommands().map((command) => command.cmd), ["add", "remove"]);
});

test("added then stopped before the add reads its answer: the add fails with the brain's error, and the brain gets remove", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  fixture.children.brain = (command, emit) =>
    queueMicrotask(() => {
      if (command.cmd !== "add") return emit({ event: "removed", seq: command.seq, id: command.id });
      emit({ event: "added", seq: command.seq, id: command.id });
      emit({ event: "stopped", seq: command.seq, id: command.id, error: "run ended" });
    });
  assert.equal(await addToBrain(state, bot), `The brain stopped Ayla while it was starting (run ended). See ${brainLog(state)}.`);
  assert.equal(fixture.children.brainCommands().at(-1)?.cmd, "remove");
  assert.equal(state.brain?.held.has("ayla"), false);
});

test("two removes of one bot at once both end at the brain's answer, not after the 10 s bound", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  assert.equal(await addToBrain(state, bot), null);
  const before = fixture.clock.time;
  await Promise.all([removeFromBrain(state, bot), removeFromBrain(state, bot)]);
  assert.ok(fixture.clock.time - before < 10_000, `took ${fixture.clock.time - before} ms`);
});

test("a brain stop that rejects does not block the next start", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  assert.equal(await addToBrain(state, bot), null);
  const stop = fixture.children.stop.bind(fixture.children);
  fixture.children.stop = async (name, options) => {
    await stop(name, options);
    throw new Error("stop failed");
  };
  await assert.rejects(stopBrain(state), /stop failed/);
  fixture.children.stop = stop;
  assert.equal(await addToBrain(state, startingBot(state, 1)), null);
});

test("stopBrain ends the brain at once, with no graceful stdin end first (spec D2: the world is saved as quickly as today)", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  assert.equal(await addToBrain(state, startingBot(state, 0)), null);
  await stopBrain(state);
  assert.equal(fixture.children.stopOptions.get("brain")?.graceful, undefined);
});

test("next action after a brain that ends during an add: the next add spawns a second brain, which takes the bot in", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  fixture.children.brain = () => fixture.children.crash("brain", 1);
  assert.equal(await addToBrain(state, bot), `The brain ended before it took Ayla in. See ${brainLog(state)}.`);
  assert.equal(state.brain === null, true, "the ended brain is forgotten");
  fixture.children.brain = (command, emit) => void queueMicrotask(() => emit({ event: "added", seq: command.seq, id: command.id }));
  assert.equal(await addToBrain(state, bot), null);
  assert.equal(fixture.children.spawns.filter((spawn) => spawn.name === "brain").length, 2, "the next add spawns a second brain");
  assert.equal(state.brain?.child.isRunning(), true, "the second brain runs");
  assert.equal(state.brain?.held.has("ayla"), true, "the second brain holds the bot");
  assert.equal(bot.status, "starting", "the add leaves the bot's state to its caller");
  assert.equal(state.brainExits.length, 1, "the crash is counted once");
});

test("next action after a bot ended by its stopped line, the last one running: its remove is written, the idle brain is stopped, and a start again spawns a brain that holds it", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  let emitOf: ((event: RosterEvent) => void) | undefined;
  fixture.children.brain = (command, emit) => {
    emitOf = emit;
    queueMicrotask(() => emit({ event: command.cmd === "add" ? "added" : "removed", seq: command.seq, id: command.id }));
  };
  assert.equal(await addToBrain(state, bot), null);
  bot.status = "running";
  emitOf!({ event: "stopped", seq: 1, id: "ayla", error: "model failed" });
  assert.equal(bot.status, "ended");
  assert.deepEqual(fixture.children.brainCommands().at(-1), { cmd: "remove", seq: 2, id: "ayla" });
  assert.equal(state.brain, null, "no bot runs: the idle brain is stopped as after a remove");
  assert.ok(fixture.events.includes("stop brain"));
  // The bot is started again: a new brain is spawned, its seqs start again, and it holds the bot.
  bot.status = "starting";
  assert.equal(await addToBrain(state, bot), null);
  assert.equal(fixture.children.spawns.filter((spawn) => spawn.name === "brain").length, 2, "the start spawns a new brain");
  assert.deepEqual(fixture.children.brainCommands().slice(-1), [{ cmd: "add", seq: 1, id: "ayla", persona: bot.personaPath, url: `http://127.0.0.1:${bot.hostPort}/mcp` }]);
  assert.equal(brainHolds(state, "ayla"), true, "the new brain holds the bot");
  assert.deepEqual(fixture.said, [`The brain stopped playing Ayla (model failed). See ${brainLog(state)}. Start it again with: mine-ai bot start ayla`], "only the stopped line was said");
});

test("a stopped line of one of two running bots keeps the brain", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const ayla = startingBot(state, 0);
  const brea = startingBot(state, 1);
  let emitOf: ((event: RosterEvent) => void) | undefined;
  fixture.children.brain = (command, emit) => {
    emitOf = emit;
    queueMicrotask(() => emit({ event: command.cmd === "add" ? "added" : "removed", seq: command.seq, id: command.id }));
  };
  assert.equal(await addToBrain(state, ayla), null);
  assert.equal(await addToBrain(state, brea), null);
  ayla.status = "running";
  brea.status = "running";
  emitOf!({ event: "stopped", seq: 1, id: "ayla", error: "model failed" });
  assert.equal(ayla.status, "ended");
  assert.ok(state.brain !== null, "Brea still runs: the brain stays");
  assert.ok(!fixture.events.includes("stop brain"));
});

test("next action after stopBrain while an add waits: the add ends inside its bound with the brain's exit, and the next start spawns a brain", async () => {
  const fixture = stackFixture();
  const state = startState(fixture);
  const bot = startingBot(state, 0);
  let written!: () => void;
  const sent = new Promise<void>((resolve) => (written = resolve));
  fixture.children.brain = () => written(); // the add is read and not answered
  const adding = addToBrain(state, bot);
  await sent;
  await stopBrain(state);
  assert.equal(await adding, `The brain ended before it took Ayla in. See ${brainLog(state)}.`);
  assert.ok(fixture.clock.time < fixture.manifest.waits.brainAddMs, `the add ended at ${fixture.clock.time} ms, inside its bound`);
  assert.equal(state.brainExits.length, 0, "a stop is not counted as a crash");
  fixture.children.brain = (command, emit) => void queueMicrotask(() => emit({ event: "added", seq: command.seq, id: command.id }));
  assert.equal(await addToBrain(state, startingBot(state, 1)), null);
  assert.equal(fixture.children.spawns.filter((spawn) => spawn.name === "brain").length, 2, "the next start spawns a brain");
});
