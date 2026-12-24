// The launcher's bots share their brain's boards (plan 2026-12-23-launcher-one-brain Task 5): the stack of `startStack`, its
// fake brain child being the real `serveRoster` and `BrainRoster`, each bot on a fake runtime and a scripted mind.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import test from "node:test";
import { clockUntil, onClock, type Scope } from "../../brain/src/agent/agent-fixtures.test.ts";
import { speakerBudgetLimits } from "../../brain/src/brain-args.ts";
import { ConversationBudget } from "../../brain/src/conversation/controller.ts";
import { EveryoneLines } from "../../brain/src/everyone-lines.ts";
import { TillFacts } from "../../brain/src/farming/site.ts";
import type { ChatInput } from "../../brain/src/mind.ts";
import { ModelQueue } from "../../brain/src/model-queue.ts";
import { TradeBoard } from "../../brain/src/relations/board.ts";
import { parseRosterEvent, rosterCommandLine, type RosterEvent } from "../../brain/src/roster-protocol.ts";
import { serveRoster } from "../../brain/src/roster-stdin.ts";
import { BrainRoster, type RosterDeps, type RosterShared } from "../../brain/src/roster.ts";
import { SpeakerBudget } from "../../brain/src/speaker-budget.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../../brain/src/testing.ts";
import { VillageBoard } from "../../brain/src/village/board.ts";
import { stopBot } from "./stack-bots.ts";
import { hostHealth, stackFixture, type StackFixture } from "./stack-test-support.ts";
import { startStack } from "./stack.ts";

/** A wait no test lets pass: it ends only when its signal aborts, so nothing here waits in real time. */
const untilAborted = (_ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));

interface Bot {
  readonly runtime: FakeRuntime;
  readonly mind: ReturnType<typeof scriptedMind>;
  /** What its chat calls were given. */
  readonly chats: ChatInput[];
}

/** The roster's dependencies in this process: each bot, by username, on a fake runtime and a scripted mind, listed in `bots` once connected. */
function scriptedDeps(bots: Map<string, Bot>): RosterDeps {
  /** A bot made with its mind, before its connect takes it into `bots`. */
  const pending = new Map<string, Bot>();
  return {
    loadPersona: async (path) => {
      const { id, username } = JSON.parse(readFileSync(path, "utf8")) as { id: string; username: string };
      return testPersona({ id, username, displayName: username });
    },
    openBrainLog: async () => null,
    connect: async (_url, _clientName, username) => {
      const bot = pending.get(username)!;
      bots.set(username, bot);
      return bot.runtime;
    },
    createMind: (persona) => {
      const mind = scriptedMind();
      const chats: ChatInput[] = [];
      const chat = mind.mind.chat.bind(mind.mind);
      mind.mind.chat = (input, signal) => {
        chats.push(input);
        return chat(input, signal);
      };
      pending.set(persona.username, { runtime: new FakeRuntime(), mind, chats });
      return mind.mind;
    },
    log: () => {},
    sleep: untilAborted,
  };
}

/** What the roster's bots share, as `main.ts` builds it, with scripted draws and no queue file. */
function sharedOn(board: TradeBoard): RosterShared {
  return {
    tradeBoard: board,
    village: new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => {} }),
    everyone: new EveryoneLines(),
    speakerBudget: new SpeakerBudget(speakerBudgetLimits(undefined, undefined)),
    soil: new TillFacts(),
    budget: new ConversationBudget(2),
    queue: new ModelQueue({ slots: null, file: null }),
    stopWords: [],
    knownNames: [],
    extraOthers: [],
    otherAgentsFile: null,
    pollMs: 5,
    random: () => 0,
    obeyRandom: () => 0,
  };
}

/** The stack's brain child, run in this process: the launcher's command lines go to the real roster server, its events back. */
function brainInProcess(fixture: StackFixture, scope: Scope) {
  const board = new TradeBoard();
  const bots = new Map<string, Bot>();
  const shutdown = new AbortController();
  const roster = new BrainRoster(scriptedDeps(bots), sharedOn(board), shutdown.signal);

  /** The commands the brain has not answered yet; `answered` resolves once there is none. */
  const unanswered = new Set<string>();
  let waiting: (() => void)[] = [];
  let emit: (event: RosterEvent) => void = () => {};
  const input = new PassThrough();
  const served = serveRoster({
    roster,
    input,
    write: (line) => {
      const event = parseRosterEvent(line)!;
      emit(event);
      unanswered.delete(`${event.id} ${event.seq}`);
      if (unanswered.size > 0) return;
      for (const wake of waiting) wake();
      waiting = [];
    },
    stop: () => shutdown.abort(),
    gapMs: 0,
    whenFree: async () => {},
    signal: new AbortController().signal,
    log: () => {},
    now: () => fixture.clock.time,
    sleep: untilAborted,
  });
  fixture.children.brain = (command, toLauncher) => {
    emit = toLauncher;
    unanswered.add(`${command.id} ${command.seq}`);
    input.write(`${rosterCommandLine(command)}\n`);
  };
  scope.after(async () => {
    input.end();
    await served;
    await roster.done();
  });
  return {
    board,
    bots,
    answered: (): Promise<void> => (unanswered.size === 0 ? Promise.resolve() : new Promise((resolve) => void waiting.push(resolve))),
  };
}

test("two bots of the stack share their brain's trade board: a proposal reaches the other's chat call, and stopping a bot takes it off the board", onClock(async (clock, scope) => {
  const fixture = stackFixture((settings) => ({ ...settings, bots: ["ayla", "brea"] }));
  hostHealth(fixture, 25_575);
  hostHealth(fixture, 25_576);
  const brain = brainInProcess(fixture, scope);
  // The launcher's clock costs no real time, so before each of its polls the brain's answers are awaited: the command
  // first reaches the fake child's stdin (a stream), then its event is a state, never a count of polls.
  const sleep = async (ms: number): Promise<void> => {
    await new Promise<void>((resolve) => void setImmediate(resolve));
    await brain.answered();
    await fixture.clock.sleep(ms);
  };
  const state = await clock.settle(startStack(fixture.settings, fixture.manifest, fixture.children, fixture.root, { ...fixture.deps, sleep }), 10_000);
  assert.deepEqual([...state.bots.values()].map((bot) => [bot.id, bot.status]), [["ayla", "running"], ["brea", "running"]]);

  const ayla = brain.bots.get("Ayla")!;
  const brea = brain.bots.get("Brea")!;
  const near = (name: string) => ({ username: name, position: { x: 2, y: 64, z: 0 } });
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, inventory: [{ name: "bread", count: 4 }], players: [near("Brea")] };
  brea.runtime.snapshot = { ...brea.runtime.snapshot, inventory: [{ name: "iron_ingot", count: 1 }], players: [near("Ayla")] };
  ayla.mind.chat.reply({ say: "sure", route: "talk", request: "", spoken_to: ["Brea"], trade: { action: "propose", give: [{ item: "bread", count: 4 }], get: [{ item: "iron_ingot", count: 1 }], first: "me" } });
  ayla.runtime.inbox.push({ username: "Brea", channel: "chat", message: "Ayla, I have iron to trade", addressed: true, distance: 2 });
  await clockUntil(clock, () => brain.board.offerFrom("Ayla", "Brea") !== undefined, 60_000);
  const offer = brain.board.offerFrom("Ayla", "Brea")!;

  brea.mind.chat.reply({ say: "let me think", route: "talk", request: "", spoken_to: ["Ayla"] });
  brea.runtime.inbox.push({ username: "Ayla", channel: "chat", message: "Brea, I can give bread for iron", addressed: true, distance: 2 });
  await clockUntil(clock, () => brea.chats.length > 0, 60_000);
  assert.equal(brea.chats[0]!.relations?.seenOfferId, offer.id, "the other bot's chat call is shown the proposal");

  assert.equal((await clock.settle(stopBot(state, "brea"), 10_000)).ok, true);
  assert.equal(brain.board.offerFrom("Ayla", "Brea"), undefined, "the offer to the stopped bot is gone");
  assert.equal(brain.board.isLocal("Brea"), false);
  assert.equal(brain.board.isLocal("Ayla"), true, "the other bot stays on the board");
}));
