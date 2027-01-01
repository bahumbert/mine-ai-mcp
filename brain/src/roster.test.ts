// The brain's roster of agents (plan 2026-12-23-launcher-one-brain Task 2a): bots are added and removed while the brain runs,
// on a fake clock. A bot's connect, persona and status reads are answered by the test, never by a real server or a sleep.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { clockUntil, onClock, type Scope } from "./agent/agent-fixtures.test.ts";
import { untilHostStarts } from "./first-contact.ts";
import { savedRelations } from "./agent/trade-fixtures.test.ts";
import { speakerBudgetLimits } from "./brain-args.ts";
import { BrainLog } from "./brain-log.ts";
import { ConversationBudget } from "./conversation/controller.ts";
import { EveryoneLines } from "./everyone-lines.ts";
import { TillFacts } from "./farming/site.ts";
import { monotonicNow } from "./monotonic-clock.ts";
import { MODEL_QUEUE_FILE, ModelQueue } from "./model-queue.ts";
import type { Persona } from "./persona.ts";
import { TradeBoard } from "./relations/board.ts";
import { ChestBoard } from "./relations/chest-board.ts";
import { BrainRoster, type RosterDeps, type RosterShared, type PreparedAgent } from "./roster.ts";
import { SpeakerBudget } from "./speaker-budget.ts";
import { FakeRuntime, scriptedMind, testPersona } from "./testing.ts";
import type { PersonaOverrides } from "./testing-model.ts";
import { VillageBoard } from "./village/board.ts";
import type { VillageFacts, VillageOffer } from "./village/offer.ts";
import type { FakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";

/** A fake runtime that counts its closes and keeps the notes it had at the last one (the talk's note is saved before close). */
class TestRuntime extends FakeRuntime {
  closed = 0;
  notesAtClose = -1;
  constructor() {
    super();
    this.durations.collect_block = 100_000;
  }
  override async close(): Promise<void> {
    this.closed += 1;
    this.notesAtClose = this.notes.length;
  }
}

type Tiers = ReturnType<typeof scriptedMind>;

interface Harness {
  readonly roster: BrainRoster;
  readonly shared: RosterShared;
  readonly lines: string[];
  /** Each runtime, by the url its bot was connected to. */
  readonly runtimes: Map<string, TestRuntime>;
  /** The scripted tiers of each mind, by persona id (a re-add replaces its id's tiers). */
  readonly tiers: Map<string, Tiers>;
  /** Persona files the test provides, by path. */
  readonly files: Map<string, PersonaOverrides>;
  /** A connect waits for its gate (by url) before it answers. */
  readonly gates: Map<string, Promise<void>>;
  /** Urls whose connect rejects. */
  readonly connectFails: Set<string>;
  /** Urls whose first status read is held (the run never reaches its next step until released). */
  readonly holdStatus: Set<string>;
  readonly holds: Map<string, { readonly started: Promise<void>; readonly release: () => void }>;
  /** Urls whose brain log refuses every write (the run's first journal line throws). */
  readonly brokenLogs: Set<string>;
  readonly shutdown: AbortController;
  /** The test's folder: the brain logs sit in `bots/<bot>/brain.jsonl` under it, the model queue file beside `bots`. */
  readonly folder: string;
}

/** A url's folder name under `bots` (the logs' layout is the test's own, so this only has to be stable). */
const slugOf = (url: string): string => url.replace(/\W+/gu, "_");

/** `disk`: every bot gets a real brain log in the folder (else only the bots in `brokenLogs` do). */
function harness(clock: FakeClock, scope: Scope, shared: Partial<RosterShared> = {}, options: { disk?: boolean; /** The first connect of each url is refused as a starting body's host refuses it. */ starting?: boolean } = {}): Harness {
  const refused = new Set<string>();
  const lines: string[] = [];
  const runtimes = new Map<string, TestRuntime>();
  const tiers = new Map<string, Tiers>();
  const files = new Map<string, PersonaOverrides>();
  const gates = new Map<string, Promise<void>>();
  const connectFails = new Set<string>();
  const holdStatus = new Set<string>();
  const holds = new Map<string, { readonly started: Promise<void>; readonly release: () => void }>();
  const brokenLogs = new Set<string>();
  const folder = mkdtempSync(join(tmpdir(), "roster-test-"));
  const shutdown = new AbortController();
  const deps: RosterDeps = {
    loadPersona: async (path: string): Promise<Persona> => {
      const overrides = files.get(path);
      if (overrides === undefined) throw new Error(`no persona file ${path}`);
      return testPersona(overrides);
    },
    openBrainLog: async (url: string): Promise<BrainLog | null> => {
      if (options.disk !== true && !brokenLogs.has(url)) return null;
      const log = new BrainLog(join(folder, "bots", slugOf(url), "brain.jsonl"));
      if (!brokenLogs.has(url)) return log;
      return Object.assign(log, { write: (): never => { throw new Error("disk full"); } });
    },
    connect: async (url: string, _name: string, _username: string, contact) => {
      await gates.get(url);
      if (options.starting === true) {
        await untilHostStarts("the connection", async () => {
          if (refused.has(url)) return;
          refused.add(url);
          throw new StreamableHTTPError(503, "Minecraft runtime is starting");
        }, contact ?? {});
      }
      if (connectFails.has(url)) throw new Error(`connection refused at ${url}`);
      const runtime = new TestRuntime();
      runtimes.set(url, runtime);
      if (holdStatus.has(url)) {
        const hold = runtime.holdNextStatus();
        holds.set(url, hold);
      }
      return runtime;
    },
    createMind: (persona: Persona) => {
      const mindTiers = scriptedMind();
      tiers.set(persona.id, mindTiers);
      return mindTiers.mind;
    },
    log: (line: string) => { lines.push(line); },
    sleep: (ms: number, signal?: AbortSignal) => clock.sleep(ms, signal),
  };
  // Every roll is scripted: an order is taken (rating 0, chance roll 0) and a chance opening is drawn at once.
  const full: RosterShared = {
    tradeBoard: new TradeBoard(),
    everyone: new EveryoneLines(),
    speakerBudget: new SpeakerBudget(speakerBudgetLimits(undefined, undefined)),
    soil: new TillFacts(),
    budget: new ConversationBudget(2),
    queue: new ModelQueue({ slots: null, file: null }),
    village: new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined }),
    stopWords: [],
    knownNames: [],
    extraOthers: [],
    otherAgentsFile: null,
    pollMs: 5,
    random: () => 0,
    obeyRandom: () => 0,
    ...shared,
  };
  const roster = new BrainRoster(deps, full, shutdown.signal);
  const harnessed: Harness = { roster, shared: full, lines, runtimes, tiers, files, gates, connectFails, holdStatus, holds, brokenLogs, shutdown, folder };
  scope.after(async () => {
    shutdown.abort();
    for (const hold of holds.values()) hold.release();
    await roster.done();
    rmSync(folder, { recursive: true, force: true });
  });
  return harnessed;
}

const urlOf = (id: string): string => `mcp://${id}`;

/** A persona file for `id` (its username `username`, as the file says) and the add spec of that bot. */
function specFor(h: Harness, id: string, options: { username?: string; url?: string } = {}) {
  const username = options.username ?? id;
  h.files.set(`${id}.json`, { id, username, displayName: username });
  return { id, personaPath: `${id}.json`, url: options.url ?? urlOf(id) };
}

/** Prepares and starts one bot, first in its roster slot. */
async function add(h: Harness, id: string, options: { username?: string; url?: string } = {}): Promise<PreparedAgent> {
  const prepared = await h.roster.prepare(specFor(h, id, options));
  h.roster.start(prepared, null);
  return prepared;
}

/** A chat line from a player to the bot `id`, addressed to it. */
function chatTo(id: string, message: string) {
  return { username: "Steve", channel: "chat" as const, message: `${id}, ${message}`, addressed: true, distance: 2 };
}

const TALK_REPLY = (id: string) => ({ spoken_to: [id], say: "Hi.", route: "talk", request: "" });
const ORDER_REPLY = (id: string) => ({ spoken_to: [id], say: "On it.", route: "act", request: "collect 4 oak_log" });
const LONG_STEP = { step: { skill: "collect_block", block: "oak_log", count: 4 } };
/** A chat turn reaches its step after more fake time than a bare poll: the persona's chat burst and the typing take seconds. */
const ORDER_WAIT_MS = 60_000;

test("bots prepared before they start count as each other's others, the trade board knows both, and each start is logged", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  const vex = await h.roster.prepare(specFor(h, "Vex"));
  const ayla = await h.roster.prepare(specFor(h, "Ayla"));
  h.roster.start(ayla, null);
  assert.deepEqual(h.roster.otherNames("Ayla"), ["Vex"], "a bot prepared but not started yet is already one of the others");
  h.roster.start(vex, 1_000);
  assert.deepEqual(h.roster.otherNames("Vex"), ["Ayla"]);
  assert.equal(h.shared.tradeBoard.isLocal("Ayla") && h.shared.tradeBoard.isLocal("Vex"), true, "both are on the trade board");
  assert.ok(h.lines.some((line) => line.includes("started Ayla (first,")), "the first start is logged as first");
  assert.ok(h.lines.some((line) => line.includes("started Vex (+1.0s after the previous")), "the next start is logged with its gap");
}));

test("a removed bot leaves the chest board: no bot can ask it, and an ask made to it is ended for its asker", onClock(async (clock, scope) => {
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  const h = harness(clock, scope, { chestBoard });
  await add(h, "Ayla");
  await add(h, "Vex");
  chestBoard.post({ owner: "Ayla", asker: "Vex", items: [{ item: "bread", count: 1 }], say: "Bread?", postedAt: monotonicNow(), dimension: "minecraft:overworld" });
  assert.equal(await clock.settle(h.roster.remove("Ayla"), 10_000), true);
  assert.equal(chestBoard.isLocal("Ayla"), false);
  assert.equal(chestBoard.pending("Ayla", "Vex", monotonicNow()), undefined);
  assert.equal(chestBoard.state("Ayla", "Vex", monotonicNow()), "left");
  await clockUntil(clock, () => h.lines.some((line) => line.includes("Ayla left the game: my ask")));
}));

test("the roster's bots share who follows whom: the one followed does not follow back (run 19)", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  await add(h, "Ayla");
  await add(h, "Vex");
  const order = (id: string, other: string) => {
    const runtime = h.runtimes.get(urlOf(id))!;
    runtime.snapshot = { ...runtime.snapshot, players: [{ username: other, position: { x: 2, y: 64, z: 0 } }] };
    h.tiers.get(id)!.chat.reply({ spoken_to: [id], say: "On it.", route: "act", request: `follow ${other}` });
    h.tiers.get(id)!.action.reply({ step: { skill: "follow_player", player: other, distance: 3 } });
    runtime.inbox.push(chatTo(id, `follow ${other}`));
  };
  order("Vex", "Ayla");
  await clockUntil(clock, () => h.tiers.get("Vex")!.action.requests.length === 1, ORDER_WAIT_MS);
  order("Ayla", "Vex");
  await clockUntil(clock, () => h.lines.some((line) => line.includes("Vex is already following you")), ORDER_WAIT_MS);
}));

test("five bots added and one removed: the removed one is on no list and its runtime is closed; the other four still answer a line", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  const ids = ["Ayla", "Vex", "Brea", "Finn", "Mira"];
  for (const id of ids) await add(h, id);
  assert.equal(await clock.settle(h.roster.remove("Mira"), 10_000), true);
  assert.equal(h.runtimes.get(urlOf("Mira"))!.closed, 1, "the removed bot's runtime is closed");
  for (const id of ids.slice(0, 4)) assert.equal(h.roster.otherNames(id).includes("Mira"), false, `${id} no longer lists Mira`);
  for (const id of ids.slice(0, 4)) {
    const runtime = h.runtimes.get(urlOf(id))!;
    h.tiers.get(id)!.chat.reply(TALK_REPLY(id));
    runtime.inbox.push(chatTo(id, "hello"));
    await clockUntil(clock, () => runtime.said.length === 1);
  }
}));

test("removing a bot while its step runs cancels the step; a bot of the same id added again acts", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  await add(h, "Ayla");
  const first = h.runtimes.get(urlOf("Ayla"))!;
  h.tiers.get("Ayla")!.chat.reply(ORDER_REPLY("Ayla"));
  h.tiers.get("Ayla")!.action.reply(LONG_STEP);
  first.inbox.push(chatTo("Ayla", "collect 4 oak_log"));
  await clockUntil(clock, () => first.submitted.some((call) => call.tool === "collect_block"), ORDER_WAIT_MS);
  const removing = h.roster.remove("Ayla");
  // The add comes while the remove is still ending (the old run still holds its step): the new bot is not held back by it.
  await add(h, "Ayla", { url: "mcp://Ayla#2" });
  assert.equal(await clock.settle(removing, 20_000), true);
  assert.equal(first.cancelled.length, 1, "the step is cancelled when its bot is removed");
  assert.equal(first.closed, 1);
  assert.equal(h.shared.tradeBoard.isLocal("Ayla"), true, "the new bot keeps its place on the board");

  const second = h.runtimes.get("mcp://Ayla#2")!;
  h.tiers.get("Ayla")!.chat.reply(ORDER_REPLY("Ayla"));
  h.tiers.get("Ayla")!.action.reply(LONG_STEP);
  second.inbox.push(chatTo("Ayla", "collect 4 oak_log"));
  await clockUntil(clock, () => second.submitted.some((call) => call.tool === "collect_block"), ORDER_WAIT_MS);
  assert.equal(second.closed, 0, "the new bot is running");
}));

test("a bot removed before its connect resolves is closed when the connect does, and a new bot of its id is untouched", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  let release!: () => void;
  h.gates.set(urlOf("Ayla"), new Promise<void>((resolve) => { release = resolve; }));
  const pending = h.roster.prepare(specFor(h, "Ayla")).then(() => "prepared", (error: unknown) => String(error));
  assert.equal(await h.roster.remove("Ayla"), true);
  await add(h, "Ayla", { url: "mcp://Ayla#2" });
  release();
  assert.match(await pending, /removed before it started/u);
  assert.equal(h.runtimes.get(urlOf("Ayla"))!.closed, 1, "the runtime of the removed attempt is closed");
  assert.equal(h.runtimes.get("mcp://Ayla#2")!.closed, 0, "the new bot is untouched");
  await assert.rejects(h.roster.prepare(specFor(h, "Ayla", { url: "mcp://Ayla#3" })), /Ayla is already in the roster/u);
}));

test("a failed add leaves the other bots as they were, and a later add works", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  await add(h, "Ayla");
  await add(h, "Vex");
  await assert.rejects(h.roster.prepare({ id: "Brea", personaPath: "missing.json", url: urlOf("Brea") }), /no persona file missing\.json/u, "a persona that does not load");
  h.connectFails.add(urlOf("Finn"));
  await assert.rejects(h.roster.prepare(specFor(h, "Finn")), /connection refused/u, "a connect that rejects");
  await assert.rejects(h.roster.prepare(specFor(h, "Ayla", { url: "mcp://Ayla#dup" })), /Ayla is already in the roster/u, "a duplicate id");
  await assert.rejects(h.roster.prepare(specFor(h, "Mira", { username: "vex" })), /username vex is already in the roster/u, "a duplicate username, in another case");
  assert.deepEqual(h.roster.otherNames("Ayla"), ["Vex"]);
  assert.deepEqual(h.roster.otherNames("Vex"), ["Ayla"]);
  assert.equal(h.runtimes.get(urlOf("Ayla"))!.closed, 0, "the bots already in the roster are not closed");
  await add(h, "Brea");
  assert.equal(h.roster.otherNames("Ayla").includes("Brea"), true, "a later add works and is on the others' lists");
}));

test("a run that never ends on abort does not hold remove past its bound, the runtime is still closed, and a done() already waiting on it is released", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  h.holdStatus.add(urlOf("Ayla"));
  await add(h, "Ayla");
  const hold = h.holds.get(urlOf("Ayla"))!;
  await clock.settle(hold.started, 10_000);
  let finished = false;
  const done = h.roster.done().then(() => { finished = true; });
  const removing = h.roster.remove("Ayla");
  await clock.advance(7_900);
  assert.equal(h.runtimes.get(urlOf("Ayla"))!.closed, 0, "the runtime stays open inside the 8 s bound");
  assert.equal(finished, false, "done() still waits inside the bound");
  assert.equal(await clock.settle(removing, 1_000), true, "remove resolves at the 8 s bound");
  assert.equal(h.runtimes.get(urlOf("Ayla"))!.closed, 1);
  assert.equal(h.shared.tradeBoard.isLocal("Ayla"), false);
  await clock.settle(done, 1_000);
  assert.equal(finished, true, "the done() that waited is released by the bound");
}));

test("removing an id that is not in the roster answers false and closes nothing", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  await add(h, "Ayla");
  assert.equal(await clock.settle(h.roster.remove("nobody"), 1_000), false);
  assert.equal(h.runtimes.get(urlOf("Ayla"))!.closed, 0);
}));

test("a bot added while its body still starts is waited for, however long this brain has run", onClock(async (clock, scope) => {
  const h = harness(clock, scope, {}, { starting: true });
  await clock.advance(10 * 60_000);
  const prepared = await clock.settle(h.roster.prepare(specFor(h, "Ayla")), 10_000);
  assert.equal(prepared.username, "Ayla");
}));

test("a bot removed after its prepare and before its start is closed, and its start throws", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  const prepared = await h.roster.prepare(specFor(h, "Ayla"));
  assert.equal(await clock.settle(h.roster.remove("Ayla"), 1_000), true);
  assert.equal(h.runtimes.get(urlOf("Ayla"))!.closed, 1, "its connected runtime is closed");
  assert.throws(() => h.roster.start(prepared, null), /Ayla was removed before it started/u);
}));

test("a runtime whose close rejects is logged, and the remove still answers true", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  await add(h, "Ayla");
  h.runtimes.get(urlOf("Ayla"))!.close = async () => { throw new Error("socket gone"); };
  assert.equal(await clock.settle(h.roster.remove("Ayla"), 1_000), true);
  assert.ok(h.lines.some((line) => line.includes("[Ayla] close failed: Error: socket gone")), "the failed close is logged");
}));

test("a board that throws while a bot leaves is logged: the other boards are still left, the runtime is closed and the remove answers true", onClock(async (clock, scope) => {
  const broken = new TradeBoard();
  broken.leave = () => { throw new Error("a peer broke"); };
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  const h = harness(clock, scope, { tradeBoard: broken, chestBoard });
  await add(h, "Ayla");
  assert.equal(await clock.settle(h.roster.remove("Ayla"), 10_000), true);
  assert.equal(chestBoard.isLocal("Ayla"), false, "the board after the broken one was left");
  assert.equal(h.runtimes.get(urlOf("Ayla"))!.closed, 1);
  assert.ok(h.lines.includes("[Ayla] leaving the trade board failed: Error: a peer broke"), h.lines.join("\n"));
  const logged = h.lines.length;
  await clock.advance(10_000);
  assert.equal(clock.pendingGlobalTimers(), 0);
  assert.equal(h.lines.length, logged);
  await add(h, "Ayla");
  assert.equal(chestBoard.isLocal("Ayla"), true, "the same bot is added again");
}));

test("a removed bot's lines to everyone are forgotten, the others' are kept", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  await add(h, "Ayla");
  await add(h, "Vex");
  h.shared.everyone.heard("Steve", "sups", "Ayla", 1);
  h.shared.everyone.heard("Steve", "sups", "Vex", 5);
  assert.equal(await clock.settle(h.roster.remove("Ayla"), 1_000), true);
  assert.equal(h.shared.everyone.claim("Steve", "sups", "Vex"), true, "the line is still open to the bot that is left");
}));

test("a bot is given the roster's names: a line that a player addressed to another bot of the roster is not read as its own", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  await add(h, "Ayla");
  await add(h, "Vex");
  const ayla = h.tiers.get("Ayla")!;
  ayla.chat.reply({ spoken_to: ["Vex"], say: "", route: "talk", request: "" });
  h.runtimes.get(urlOf("Ayla"))!.inbox.push(chatTo("Vex", "hello"));
  await clock.advance(2_000);
  ayla.chat.reply({ spoken_to: [], say: "", route: "talk", request: "" });
  h.runtimes.get(urlOf("Ayla"))!.inbox.push({ username: "Steve", channel: "chat" as const, message: "thanks, no rush", addressed: false, distance: 2 });
  await clockUntil(clock, () => h.lines.some((line) => line.includes("ignored: Steve was talking to Vex")), ORDER_WAIT_MS);
}));

test("done() waits for every started run, and resolves once the shutdown has ended them", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  await add(h, "Ayla");
  await add(h, "Vex");
  let finished = false;
  const done = h.roster.done().then(() => { finished = true; });
  await clock.advance(100);
  assert.equal(finished, false, "the runs are still going");
  h.shutdown.abort();
  await clock.settle(done, 10_000);
  assert.equal(finished, true);
}));

test("a run that ends by itself with an error is told to the roster once; a removed bot's end is not", onClock(async (clock, scope) => {
  const h = harness(clock, scope, {});
  h.brokenLogs.add(urlOf("Ayla"));
  const stops: string[] = [];
  h.roster.onStopped = (id, error) => { stops.push(`${id}: ${error}`); };
  await add(h, "Ayla");
  await clockUntil(clock, () => stops.length === 1, ORDER_WAIT_MS);
  assert.match(stops[0]!, /^Ayla: .*disk full/u, "the stop names the bot and its error");
  await add(h, "Vex");
  assert.equal(await clock.settle(h.roster.remove("Vex"), 1_000), true);
  assert.equal(stops.length, 1, "a removed bot's run ends with no stop");
}));

test("a removed bot holding a conversation gives its budget back, and its talk is saved before its runtime closes", onClock(async (clock, scope) => {
  // A chance draw of 0 opens a talk under the persona's sociability: only a talk the bot opens itself holds a budget slot.
  const h = harness(clock, scope, { budget: new ConversationBudget(1) });
  await add(h, "Ayla");
  await add(h, "Vex");
  const runtime = h.runtimes.get(urlOf("Ayla"))!;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: { x: 2, y: 64, z: 0 } }] };
  h.tiers.get("Ayla")!.chat.reply({ open: true, to: ["Vex"], topic: "a minute", length: "short", say: "Vex, got a minute?" });
  await clockUntil(clock, () => h.shared.budget.active === 1, ORDER_WAIT_MS);
  const notesBefore = runtime.notes.length;
  assert.equal(await clock.settle(h.roster.remove("Ayla"), 10_000), true);
  assert.equal(h.shared.budget.active, 0, "the budget is given back");
  assert.equal(runtime.notesAtClose, notesBefore + 1, "the talk's note is saved before the runtime closes");
}));

const villageFacts: VillageFacts = { signedHome: true, members: 0, pending: false, member: false, partnerIsBest: true, plots: 0, home: "real" };
/** A move from `proposer` to `partner`, posted now on the monotonic clock the village board reads (so it does not lapse). */
const villageMove = (proposer: string, partner: string): VillageOffer => ({ id: `${proposer}>${partner}`, proposer, partner, mover: "proposer", postedAt: monotonicNow(), proposerFacts: villageFacts });

test("a removed bot's open village move ends and it leaves the village board; a bot added again joins it, whatever the case of its name", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  await add(h, "Ayla");
  await add(h, "Vex");
  assert.equal(h.shared.village.propose(villageMove("Ayla", "Vex")), "posted");
  assert.equal(await clock.settle(h.roster.remove("Ayla"), 10_000), true);
  assert.equal(h.shared.village.offerBetween("Ayla", "Vex"), null, "the removed bot's move is ended");
  assert.equal(h.shared.village.isLocal("Ayla"), false, "the removed bot is off the village board");
  assert.equal(h.shared.village.isLocal("Vex"), true, "the bot that stays is still on it");
  await add(h, "Ayla", { url: "mcp://Ayla#2", username: "AYLA" });
  assert.equal(h.shared.village.isLocal("ayla"), true, "the bot added again joins the village board, in any case of its name");
}));

test("a done() waiting on two runs is released by the bound of the one removed, and still waits for the other", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  h.holdStatus.add(urlOf("Ayla"));
  await add(h, "Ayla");
  await add(h, "Vex");
  await clock.settle(h.holds.get(urlOf("Ayla"))!.started, 10_000);
  let finished = false;
  const done = h.roster.done().then(() => { finished = true; });
  const removing = h.roster.remove("Ayla");
  await clock.advance(8_000);
  assert.equal(await clock.settle(removing, 1_000), true, "remove resolves at the 8 s bound");
  await clock.advance(100);
  assert.equal(finished, false, "Vex's run is still going, so done() still waits");
  h.shutdown.abort();
  await clock.settle(done, 10_000);
  assert.equal(finished, true, "done() resolves once Vex's run has ended");
}));

test("a village move and a line to everyone that a run posts under a removed name while its remove waits are taken off at the bound", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  h.holdStatus.add(urlOf("Ayla"));
  await add(h, "Ayla");
  await add(h, "Vex");
  await clock.settle(h.holds.get(urlOf("Ayla"))!.started, 10_000);
  const removing = h.roster.remove("Ayla");
  await clock.advance(7_900);
  // The run still going posts a move and two lines under its name, as a late run would, before the bound passes.
  assert.equal(h.shared.village.propose(villageMove("Ayla", "Vex")), "posted");
  h.shared.everyone.heard("Steve", "sups", "Ayla", 1);
  h.shared.everyone.heard("Steve", "sups", "Vex", 5);
  await clock.advance(100);
  assert.equal(await clock.settle(removing, 1_000), true);
  assert.equal(h.shared.village.offerBetween("Ayla", "Vex"), null, "the move posted during the wait is ended at the bound");
  assert.equal(h.shared.village.isLocal("Ayla"), false, "the name is off the village board");
  assert.equal(h.shared.everyone.claim("Steve", "sups", "Vex"), true, "the removed bot's line is forgotten, so the bot left claims the line");
}));

test("a bot added under another case of a removed name while its remove waits keeps its place on the village board and its move", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  h.holdStatus.add(urlOf("Ayla"));
  await add(h, "Ayla");
  await add(h, "Vex");
  await clock.settle(h.holds.get(urlOf("Ayla"))!.started, 10_000);
  const removing = h.roster.remove("Ayla");
  await add(h, "Ayla", { url: "mcp://Ayla#2", username: "AYLA" });
  assert.equal(h.shared.village.propose(villageMove("AYLA", "Vex")), "posted");
  await clock.advance(8_000);
  assert.equal(await clock.settle(removing, 1_000), true);
  assert.equal(h.shared.village.isLocal("AYLA"), true, "the bot added under the name keeps its place on the village board");
  assert.notEqual(h.shared.village.offerBetween("AYLA", "Vex"), null, "its move is not ended by the old remove's bound");
}));

test("a bot added under the name of a run that outlives its remove's bound acts, and the old run does not hold it back", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  h.holdStatus.add(urlOf("Ayla"));
  await add(h, "Ayla");
  await clock.settle(h.holds.get(urlOf("Ayla"))!.started, 10_000);
  const removing = h.roster.remove("Ayla");
  await clock.advance(8_000);
  assert.equal(await clock.settle(removing, 1_000), true, "remove resolves at the 8 s bound");
  await add(h, "Ayla", { url: "mcp://Ayla#2" });
  h.holds.get(urlOf("Ayla"))!.release();
  const second = h.runtimes.get("mcp://Ayla#2")!;
  h.tiers.get("Ayla")!.chat.reply(ORDER_REPLY("Ayla"));
  h.tiers.get("Ayla")!.action.reply(LONG_STEP);
  second.inbox.push(chatTo("Ayla", "collect 4 oak_log"));
  await clockUntil(clock, () => second.submitted.some((call) => call.tool === "collect_block"), ORDER_WAIT_MS);
  assert.equal(h.shared.tradeBoard.isLocal("Ayla"), true, "the new bot is on the trade board");
  assert.equal(h.shared.village.isLocal("Ayla"), true, "the new bot is on the village board");
}));

test("a bot's start writes the model queue file in the server folder and its persona line to its own brain log", onClock(async (clock, scope) => {
  const h = harness(clock, scope, {}, { disk: true });
  await add(h, "Ayla");
  const queueFile = join(h.folder, MODEL_QUEUE_FILE);
  const brainLog = join(h.folder, "bots", slugOf(urlOf("Ayla")), "brain.jsonl");
  await clockUntil(clock, () => existsSync(queueFile) && existsSync(brainLog) && readFileSync(brainLog, "utf8").includes('"kind":"persona"'), ORDER_WAIT_MS);
  assert.equal(readFileSync(brainLog, "utf8").split("\n").filter((line) => line.includes('"kind":"persona"')).length, 1, "one persona line");
}));

test("a chat trade proposed to a bot of the roster is posted on the trade board with its terms; the partner's chat accept takes it off and both records are agreed", onClock(async (clock, scope) => {
  const h = harness(clock, scope);
  await add(h, "Ayla");
  await add(h, "Vex");
  const ayla = h.runtimes.get(urlOf("Ayla"))!;
  const vex = h.runtimes.get(urlOf("Vex"))!;
  const near = (name: string) => ({ username: name, position: { x: 2, y: 64, z: 0 } });
  ayla.snapshot = { ...ayla.snapshot, inventory: [{ name: "bread", count: 4 }], players: [near("Vex")] };
  vex.snapshot = { ...vex.snapshot, inventory: [{ name: "iron_ingot", count: 1 }], players: [near("Ayla")] };
  h.tiers.get("Ayla")!.chat.reply({ say: "sure", route: "talk", request: "", spoken_to: ["Vex"], trade: { action: "propose", give: [{ item: "bread", count: 4 }], get: [{ item: "iron_ingot", count: 1 }], first: "me" } });
  ayla.inbox.push({ username: "Vex", channel: "chat", message: "Ayla, I have iron to trade", addressed: true, distance: 2 });
  await clockUntil(clock, () => h.shared.tradeBoard.offerFrom("Ayla", "Vex") !== undefined, ORDER_WAIT_MS);
  const offer = h.shared.tradeBoard.offerFrom("Ayla", "Vex")!;
  assert.deepEqual(offer.give, [{ item: "bread", count: 4 }]);
  assert.deepEqual(offer.get, [{ item: "iron_ingot", count: 1 }]);

  // The partner's chat turn reads the line that proposed it, and its reply accepts the offer on the board.
  h.tiers.get("Vex")!.chat.reply({ spoken_to: ["Ayla"], say: "Deal.", route: "talk", request: "", trade: { action: "accept", give: [{ item: "iron_ingot", count: 1 }], get: [{ item: "bread", count: 4 }], first: "them" } });
  vex.inbox.push({ username: "Ayla", channel: "chat", message: "Vex, I can give bread for iron", addressed: true, distance: 2 });
  await clockUntil(clock, () => JSON.stringify(h.tiers.get("Vex")!.chat.requests).includes("I can give bread for iron"), ORDER_WAIT_MS);
  // The accept leaves the board, and both records hold the agreement. (The hand-over that follows fails in the fake: its toss names no spot, so the trade is cancelled after it.)
  await clockUntil(clock, () => h.shared.tradeBoard.offerFrom("Ayla", "Vex") === undefined, ORDER_WAIT_MS);
  await clockUntil(clock, () => savedRelations(vex)[0]?.trades[0]?.agreedAt !== undefined, ORDER_WAIT_MS);
  await clockUntil(clock, () => savedRelations(ayla)[0]?.trades[0]?.agreedAt !== undefined, ORDER_WAIT_MS);
}));

test("a bot of a roster with a chest board gives that board to its Agent: an ask_chest to another bot of the roster gets past the board's name check", onClock(async (clock, scope) => {
  const h = harness(clock, scope, { chestBoard: new ChestBoard({ requestAnswerMinutes: 5 }) });
  await add(h, "Ayla");
  await add(h, "Vex");
  const ayla = h.runtimes.get(urlOf("Ayla"))!;
  h.tiers.get("Ayla")!.chat.reply({ ...ORDER_REPLY("Ayla"), request: "ask Vex for 2 bread" });
  h.tiers.get("Ayla")!.action.reply({ step: { skill: "ask_chest", owner: "Vex", op: "take", items: [{ item: "bread", count: 2 }], say: "a little bread?" } });
  ayla.inbox.push(chatTo("Ayla", "ask Vex for 2 bread"));
  // Vex is a bot of this brain, so the Agent's ask_chest passes "not a bot you can ask" and stops at the claim check.
  await clockUntil(clock, () => JSON.stringify(h.tiers.get("Ayla")!.action.requests).includes("claims no chest you know of"), ORDER_WAIT_MS);
}));
