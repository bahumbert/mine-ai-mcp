// Tests of how heard lines score relations and answer open requests: the partner's reply, a whisper, a line naming me, a nameless line, a need heard from a partner and the seek reach.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { TradeBoard } from "../relations/board.ts";
import { newRelation, withSaid } from "../relations/record.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { FakeRuntime } from "../testing.ts";
import { agentFor, clockUntil, heardOnce, noChanceTalkSettings, onClock, others, say, talkOptions, type Scope } from "./agent-fixtures.test.ts";
import { CARRY, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { bodyDownError } from "../skills/skill-fixtures.test.ts";
import { MIN, ORDER, PREFS, savedRelations, takenObjectives, tradingRuntime } from "./trade-fixtures.test.ts";

test("a line that asks for something opens a request, and the answer to it scores", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const { agent, chat } = agentFor(t, runtime);
  chat.reply(
    { spoken_to: ["Ayla"], asks: "", language: "English", say: "Theo, could you give me 5 oak_log?", route: "talk", request: "", asks_of: ["Theo"], asks_what: "5 oak_log" },
    { spoken_to: ["Ayla"], asks: "", language: "English", say: "Understood.", route: "talk", request: "", my_request: { n: 1, answer: "refused" } },
  );
  await agent.handle(say("Theo", "Ayla, what do you need?"));
  await clockUntil(clock, () => runtime.said.length === 1);
  await clockUntil(clock, () => savedRelations(runtime)[0]?.requests.length === 1);
  assert.equal(savedRelations(runtime)[0]?.requests[0]?.what, "5 oak_log");
  await agent.handle(say("Theo", "Ayla, no, sorry"));
  await clockUntil(clock, () => runtime.said.length === 2);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /Your requests to Theo:\n1\. You asked Theo for "5 oak_log" 0 min ago\./u);
  await clockUntil(clock, () => savedRelations(runtime)[0]?.ledger.length === 1);
  const theo = savedRelations(runtime)[0]!;
  assert.deepEqual([theo.requests, theo.ledger[0]?.kind, theo.score], [[], "request_refused", -3]);
}));

test("a hurt_by event read from the runtime scores the attacker", onClock(async (clock, t) => {
  const runtime = new FakeRuntime();
  const events: BrainEvent[] = [];
  agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
  runtime.hurtEvents.push({ attacker: "Steve", direct: null, lost: 3, at: Date.now() });
  await clockUntil(clock, () => events.some((e) => e.kind === "relation" && e.event === "scored" && e.scoreKind === "hurt" && e.partner === "Steve" && e.delta === -6 && e.hits === 1));
}));

const scored = (events: readonly BrainEvent[], partner: string, kind: string) =>
  events.flatMap((e) => (e.kind === "relation" && e.event === "scored" && e.partner === partner && e.scoreKind === kind ? [e.delta] : []));

test("a death and a fight end read from the runtime score the killer, then settle with them", onClock(async (clock, t) => {
  const runtime = new FakeRuntime();
  const events: BrainEvent[] = [];
  agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
  const at = Date.now();
  runtime.hurtEvents.push({ attacker: "Steve", direct: null, lost: 20, at });
  runtime.combatEvents.push({ kind: "death", at: at + 50 });
  await clockUntil(clock, () => scored(events, "Steve", "killed").length === 1);
  // The death is well before the fight's end, and the end's own window has passed: the next reads settle.
  runtime.combatEvents.push({ kind: "fight", target: "Steve", outcome: "target_died", hitsLanded: 4, at: at - 6_000 });
  await clockUntil(clock, () => scored(events, "Steve", "settled").length === 1);
  assert.deepEqual([scored(events, "Steve", "killed"), scored(events, "Steve", "settled")], [[-30], [35]]);
}));

type Situation = ReturnType<typeof setup>;

/** How one `fight_player` step of hers on Bob goes, and what his hit of 7 health costs her view of him after it. */
interface HerFight {
  /** What the runtime does with the fight. */
  readonly arrange: (h: Situation, clock: ReturnType<typeof createFakeClock>) => void;
  /** Set when the step is stopped, once this tool is sent. */
  readonly stopAt?: "fight_player" | "navigate";
  /** The hits landed that the stopped fight's `fight_ended` reports, read with his hit. */
  readonly ended?: number;
  /** Half (-7) when her first strike stands, full (-14) when it is taken back. */
  readonly cost: -7 | -14;
}

const evidence = (hitsLanded: number) => (h: Situation) => {
  h.runtime.fightEvidence = { target: "Bob", outcome: "target_lost", met: null, hitsLanded, hitsTaken: 0, swings: 3, targetDistance: null, targetHealth: 11, health: 15, marked: true, reason: "the fight ended" };
};
const running = (h: Situation) => { h.runtime.durations.fight_player = 100_000; };

const HER_FIGHTS: Readonly<Record<string, HerFight>> = {
  "that landed hits keeps the first strike": { arrange: evidence(2), cost: -7 },
  "with no hit landed takes it back": { arrange: evidence(0), cost: -14 },
  "the runtime refuses takes it back": { arrange: (h) => { h.runtime.failNext.fight_player = { error: "[FIGHT_TARGET_NOT_LOADED] Bob is not loaded near you." }; }, cost: -14 },
  "stopped on the walk up, before any swing, takes it back": {
    arrange: (h) => {
      h.runtime.snapshot = { ...h.runtime.snapshot, players: [{ username: "Bob", position: { ...h.runtime.snapshot.position, x: h.runtime.snapshot.position.x + 20 } }] };
      h.runtime.failNext.fight_player = { error: "[FIGHT_TARGET_FAR] Bob is 20.0 blocks away: go to them first (go_to_player)." };
    },
    stopAt: "navigate", cost: -14,
  },
  "stopped while it runs keeps it until its fight_ended is read": { arrange: running, stopAt: "fight_player", cost: -7 },
  "stopped while it runs, ending with no hit, takes it back": { arrange: running, stopAt: "fight_player", ended: 0, cost: -14 },
  "a body that is down throws out of takes it back": {
    arrange: (h) => {
      const submit = h.runtime.submit.bind(h.runtime);
      h.runtime.submit = async (tool, input) => {
        if (tool !== "fight_player") return submit(tool, input);
        h.runtime.submitted.push({ tool, input });
        throw bodyDownError();
      };
    },
    cost: -14,
  },
  "that throws as it is stopped, before any fight, takes it back": {
    arrange: (h, clock) => {
      const submit = h.runtime.submit.bind(h.runtime);
      h.runtime.submit = async (tool, input) => {
        if (tool !== "fight_player") return submit(tool, input);
        h.runtime.submitted.push({ tool, input });
        await clock.sleep(500);
        throw new Error("runtime down");
      };
    },
    stopAt: "fight_player", cost: -14,
  },
};

async function bobsHitAfter(fight: HerFight): Promise<number | undefined> {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  fight.arrange(h, clock);
  ordinary(h);
  h.action.reply({ step: { skill: "fight_player", player: "Bob" } }, CARRY, CARRY);
  const sent = (tool: string) => h.runtime.submitted.some((call) => call.tool === tool);
  try {
    await h.start();
    await reaches(clock, () => sent(fight.stopAt ?? "fight_player"));
    if (fight.stopAt !== undefined) (h.agent as unknown as { stopAll(): void }).stopAll();
    // The step's end is past (its claim kept or taken back) once the fake clock has run on.
    await clock.advance(1_000);
    if (fight.ended !== undefined) h.runtime.combatEvents.push({ kind: "fight", target: "Bob", outcome: "interrupted", hitsLanded: fight.ended, at: Date.now() });
    h.runtime.combatEvents.push({ kind: "hurt", hurt: { attacker: "Bob", direct: null, kind: "player_attack", near: [], lost: 7, at: Date.now() } });
    await reaches(clock, () => scored(h.events, "Bob", "hurt").length === 1);
    return scored(h.events, "Bob", "hurt")[0];
  } finally { await h.stop(); }
}

for (const [name, fight] of Object.entries(HER_FIGHTS)) {
  test(`her fight step ${name}: his hit then costs ${fight.cost}`, async () => {
    assert.equal(await bobsHitAfter(fight), fight.cost);
  });
}

const ASK_THEO = { spoken_to: ["Theo"], asks: "", language: "English", say: "Theo, can you spare 4 coal?", route: "talk", request: "", asks_of: ["Theo"], asks_what: "4 coal" };

/** The ask goes out, held or not: Theo then has a record to speak against. */
function agentAsking(t: Scope, runtime: FakeRuntime) {
  const made = agentFor(t, runtime);
  const relations = (made.agent as unknown as { relations: AgentRelations }).relations;
  made.chat.reply(ASK_THEO);
  return { ...made, relations };
}
const theoRequests = (relations: AgentRelations) => relations.book.get("Theo")?.requests ?? [];

test("a heard line reaches the relations: the partner's marks the request, the bot's own echo marks nothing", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const { agent, relations } = agentAsking(t, runtime);
  await agent.handle(say("Theo", "Ayla, do you have coal?"));
  await clockUntil(clock, () => theoRequests(relations).length === 1);
  const at = theoRequests(relations)[0]!.at;
  await clock.advance(5);
  runtime.inbox.push({ username: "Ayla", channel: "chat", message: "Theo, can you spare 4 coal?", addressed: false });
  await clock.advance(30);
  assert.equal(theoRequests(relations)[0]?.heard, false, "its own line is never a member's");
  runtime.inbox.push({ username: "Theo", channel: "chat", message: "Ayla, I got no coal on me.", addressed: true });
  await clockUntil(clock, () => theoRequests(relations)[0]?.heard === true);
  assert.equal(theoRequests(relations)[0]?.at, at);
}));

test("a line said while the ask is still being typed does not count, and the request opens once it is said", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const say0 = runtime.say.bind(runtime);
  runtime.say = async (...args) => { await held; return say0(...args); };
  const { agent, relations } = agentAsking(t, runtime);
  relations.book.load([newRelation("Theo", Date.now(), 0)]);
  await agent.handle(say("Theo", "Ayla, do you have coal?"));
  runtime.inbox.push({ username: "Theo", channel: "chat", message: "hello?", addressed: false });
  await clock.advance(40);
  assert.deepEqual(theoRequests(relations), [], "not asked yet: nobody has heard the ask");
  release();
  await clockUntil(clock, () => theoRequests(relations).length === 1);
  assert.equal(theoRequests(relations)[0]?.heard, false);
}));

test("a failed say opens no request", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.say = async () => { throw new Error("socket closed"); };
  const { agent, relations } = agentAsking(t, runtime);
  await agent.handle(say("Theo", "Ayla, do you have coal?"));
  await clock.advance(40);
  assert.deepEqual(theoRequests(relations), []);
}));

// Only a line spoken to her answers her request (owner 2026-10-29: Lena's ask to the Tester was not answered by his line to Ayla).
const fromTheo = (message: string, extra: { channel?: "chat" | "whisper"; addressed?: boolean } = {}) => ({ ...say("Theo", message, false), ...extra });
const readTo = (to: string[], route = "talk") => ({ spoken_to: to, asks: "", language: "English", say: "ok", route, request: "" });
const theoHeard = (relations: AgentRelations) => theoRequests(relations)[0]?.heard;

/** Ayla has asked Theo for coal and the request is open; the chat tier's next replies are the ones of the test. */
async function askedTheoForCoal(clock: FakeClock, t: Scope) {
  const runtime = tradingRuntime();
  const made = agentAsking(t, runtime);
  await made.agent.handle(say("Theo", "Ayla, do you have coal?"));
  await clockUntil(clock, () => theoRequests(made.relations).length === 1);
  return { ...made, runtime };
}

test("a whisper from the asked partner answers", onClock(async (clock, t) => {
  const { runtime, relations, chat } = await askedTheoForCoal(clock, t);
  chat.reply(readTo(["Vex"], "ignore"));
  runtime.inbox.push(fromTheo("no coal", { channel: "whisper" }));
  await clockUntil(clock, () => theoHeard(relations) === true);
}));

test("a line naming me answers", onClock(async (clock, t) => {
  const { runtime, relations, chat } = await askedTheoForCoal(clock, t);
  chat.reply(readTo(["Vex"], "ignore"));
  runtime.inbox.push(fromTheo("Ayla, no coal", { addressed: true }));
  await clockUntil(clock, () => theoHeard(relations) === true);
}));

test("a line from my conversation partner naming nobody answers", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const made = agentFor(t, runtime, {}, talkOptions());
  const relations = (made.agent as unknown as { relations: AgentRelations }).relations;
  made.chat.reply(ASK_THEO, readTo(["Vex"], "ignore"));
  await made.agent.handle(say("Theo", "Ayla, do you have coal?"));
  await clockUntil(clock, () => theoRequests(relations).length === 1);
  assert.equal(made.agent.conversation?.members.includes("Theo"), true);
  runtime.inbox.push(fromTheo("I got no coal on me."));
  await clockUntil(clock, () => theoHeard(relations) === true);
}));

test("a line naming another character does not answer", onClock(async (clock, t) => {
  const { runtime, relations, chat } = await askedTheoForCoal(clock, t);
  chat.reply(readTo(["Vex"], "ignore"));
  runtime.inbox.push(fromTheo("Vex, do you have coal?"));
  await clockUntil(clock, () => chat.requests.length === 2);
  await clock.advance(60);
  assert.equal(theoHeard(relations), false);
}));

test("a line the chat tier reads as to me answers, stamped at its read time", onClock(async (clock, t) => {
  const { runtime, relations, chat } = await askedTheoForCoal(clock, t);
  const release = chat.hold();
  chat.reply(readTo(["Ayla"]));
  runtime.inbox.push(fromTheo("got some coal?"));
  await clockUntil(clock, () => chat.requests.length === 2);
  await clock.advance(10);
  relations.asked(["Theo"], "2 iron_ingot", null, runtime.snapshot);
  await clockUntil(clock, () => theoRequests(relations).length === 2);
  release();
  await clockUntil(clock, () => theoRequests(relations)[0]?.heard === true);
  await clock.advance(30);
  assert.deepEqual(theoRequests(relations).map((q) => q.heard), [true, false], "the ask sent while the model thought is not answered by a line read before it");
}));

test("a line the chat tier reads as nameless answers, one read as to everyone alone does not", onClock(async (clock, t) => {
  const { runtime, relations, chat } = await askedTheoForCoal(clock, t);
  chat.reply(readTo(["everyone"]));
  runtime.inbox.push(fromTheo("hello all"));
  await clockUntil(clock, () => chat.requests.length === 2);
  await clock.advance(60);
  assert.equal(theoHeard(relations), false, "to everyone alone");
  chat.reply(readTo([]));
  runtime.inbox.push(fromTheo("got coal?"));
  await clockUntil(clock, () => theoHeard(relations) === true);
}));

test("a reading that answers my request closes it by that answer, even when read as to another", onClock(async (clock, t) => {
  const { runtime, relations, chat } = await askedTheoForCoal(clock, t);
  chat.reply({ ...readTo(["Vex"], "ignore"), my_request: { n: 1, answer: "refused" } });
  runtime.inbox.push(fromTheo("Vex, tell her I refuse"));
  await clockUntil(clock, () => (relations.book.get("Theo")?.ledger.length ?? 0) === 1);
  assert.equal(relations.book.get("Theo")?.ledger[0]?.kind, "request_refused");
  assert.equal(theoRequests(relations).length, 0, "the answered request is closed, not left to expire unheard");
}));

test("a superseded reply's to: me still answers", onClock(async (clock, t) => {
  const { agent, runtime, relations, chat } = await askedTheoForCoal(clock, t);
  await clock.advance(5);
  const message = fromTheo("got some coal?");
  const release = chat.hold();
  // The newer line is decided first (it is not held) and takes the first scripted reply.
  chat.reply(readTo(["Vex"], "ignore"), readTo(["Ayla"]));
  const handling = agent.handle(message, heardOnce(message));
  await clockUntil(clock, () => chat.requests.length === 2);
  runtime.inbox.push(fromTheo("Vex, never mind"));
  await clockUntil(clock, () => chat.requests.length === 3);
  release();
  await clock.settle(handling, 10_000);
  assert.equal(theoHeard(relations), true);
}));

test("a chat tier failure on the partner's line marks it heard (nothing is scored)", onClock(async (clock, t) => {
  const { runtime, relations, chat } = await askedTheoForCoal(clock, t);
  assert.equal(chat.requests.length, 1);
  runtime.inbox.push(fromTheo("got some coal?"));
  await clockUntil(clock, () => theoHeard(relations) === true);
}));

test("a line from another agent outside her conversation marks nothing", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const { agent, chat } = agentFor(t, runtime, {}, { otherAgents: others("Theo") });
  const relations = (agent as unknown as { relations: AgentRelations }).relations;
  relations.book.load([newRelation("Theo", Date.now(), 0)]);
  relations.asked(["Theo"], "4 coal", null, runtime.snapshot);
  await clockUntil(clock, () => theoRequests(relations).length === 1);
  await clock.advance(5);
  runtime.inbox.push(fromTheo("got some coal?"));
  await clock.advance(80);
  assert.deepEqual([chat.requests.length, theoHeard(relations)], [0, false]);
}));

test("a nameless line the chat tier leaves alone (route ignore) does not answer", onClock(async (clock, t) => {
  const { runtime, relations, chat } = await askedTheoForCoal(clock, t);
  chat.reply(readTo([], "ignore"));
  runtime.inbox.push(fromTheo("hello all"));
  await clockUntil(clock, () => chat.requests.length === 2);
  await clock.advance(60);
  assert.equal(theoHeard(relations), false);
}));

test("a nameless line soon after its speaker named another character does not answer", onClock(async (clock, t) => {
  const { runtime, relations, chat } = await askedTheoForCoal(clock, t);
  chat.reply(readTo(["Vex"], "ignore"), readTo([]));
  runtime.inbox.push(fromTheo("Vex, do you have coal?"));
  await clockUntil(clock, () => chat.requests.length === 2);
  runtime.inbox.push(fromTheo("ok then"));
  await clockUntil(clock, () => chat.requests.length === 3);
  await clock.advance(60);
  assert.equal(theoHeard(relations), false);
}));

// An ask the model did not mark (plan 2026-12-23-relation-score-range-a7 Task 31): the doer's agreement opens the request.
const BREAD_LINE = "Theo, could you give me 5 bread?";
const BREAD_WORDS = "give Ayla 5 bread";
// The place makes the code write "where you stand" into Theo's own order: Ayla must not read it about herself.
const BREAD_ORDER = { spoken_to: ["Theo"], say: "On it.", route: "act", request: BREAD_WORDS, place: "you" };
const BREAD_STEPS = [{ step: { skill: "give_item", player: "Ayla", item: "bread", count: 5 } }, { done: "Ayla has the bread" }] as const;

/** Ayla and Theo on one board, each with 10 bread and the other two blocks away. */
function askerAndDoer(t: Scope) {
  const board = new TradeBoard();
  const bot = (name: string, peer: string) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 10 }], players: [peer, "Steve"].map((username) => ({ username, position: { x: 2, y: 64, z: 0 } })) };
    const made = agentFor(t, runtime, { id: name.toLowerCase(), username: name }, talkOptions({ tradeBoard: board, otherAgents: others(peer) }));
    return { ...made, runtime, relations: (made.agent as unknown as { relations: AgentRelations }).relations };
  };
  return { ayla: bot("Ayla", "Theo"), theo: bot("Theo", "Ayla") };
}
type BoardBot = ReturnType<typeof askerAndDoer>["ayla"];

/** A player asks Ayla what she needs and she says `BREAD_LINE`; `marks` is what her model marked of it. */
async function aylaSaysBreadLine(ayla: BoardBot, marks: object) {
  ayla.chat.reply({ spoken_to: ["Steve"], asks: "", language: "English", say: BREAD_LINE, route: "talk", request: "", ...marks });
  await ayla.agent.handle(say("Steve", "Ayla, what do you need?"));
}

/** Theo reads her line as an order, takes it, and will give her the bread once the action tier answers. */
async function theoTakesBreadOrder(theo: BoardBot) {
  theo.chat.reply(BREAD_ORDER, { say: "There." });
  theo.action.reply(...BREAD_STEPS);
  const left = () => { theo.runtime.snapshot = { ...theo.runtime.snapshot, inventory: [{ name: "bread", count: 5 }] }; };
  theo.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: true, collectedCount: 5, settled: true }, effect: left });
  const line = say("Ayla", BREAD_LINE);
  await theo.agent.handle(line, heardOnce(line));
}

const theoLedger = (relations: AgentRelations) => relations.book.get("Theo")?.ledger.map((e) => e.kind) ?? [];
const openAsks = (relations: AgentRelations) => theoRequests(relations).map((q) => [q.what, q.agreed, q.byAnswer === true]);

test("an ask her model did not mark, agreed and done by the other bot, scores once with a doer she had no record of", onClock(async (clock, t) => {
  const { ayla, theo } = askerAndDoer(t);
  await aylaSaysBreadLine(ayla, {});
  await clockUntil(clock, () => ayla.runtime.said.length === 1);
  assert.equal(ayla.relations.book.get("Theo"), null, "nothing was marked, so no request and no record");
  const release = theo.action.hold();
  await theoTakesBreadOrder(theo);
  await clockUntil(clock, () => theoRequests(ayla.relations).length === 1);
  assert.deepEqual(openAsks(ayla.relations), [[BREAD_WORDS, true, true]]);
  release();
  await clockUntil(clock, () => theoLedger(ayla.relations).length > 0);
  await clock.advance(100);
  assert.deepEqual([theoRequests(ayla.relations), theoLedger(ayla.relations), ayla.relations.book.get("Theo")?.score], [[], ["request_helped"], 6]);
}));

test("a marked ask the other bot agrees to before her own say has ended is one request, and scores once", onClock(async (clock, t) => {
  const { ayla, theo } = askerAndDoer(t);
  let sent = () => {};
  const held = new Promise<void>((resolve) => { sent = resolve; });
  const say0 = ayla.runtime.say.bind(ayla.runtime);
  ayla.runtime.say = async (...args) => { await held; return say0(...args); };
  await aylaSaysBreadLine(ayla, { asks_of: ["Theo"], asks_what: "5 bread" });
  const release = theo.action.hold();
  await theoTakesBreadOrder(theo);
  await clockUntil(clock, () => theoRequests(ayla.relations).length === 1);
  assert.deepEqual(openAsks(ayla.relations), [[BREAD_WORDS, true, true]], "the agreement came first");
  sent();
  await clockUntil(clock, () => theoRequests(ayla.relations)[0]?.what === "5 bread");
  assert.deepEqual(openAsks(ayla.relations), [["5 bread", true, false]]);
  release();
  await clockUntil(clock, () => theoLedger(ayla.relations).length > 0);
  await clock.advance(100);
  assert.deepEqual([theoRequests(ayla.relations), theoLedger(ayla.relations), ayla.relations.book.get("Theo")?.score], [[], ["request_helped"], 6]);
}));

/** Ayla (10 bread) with Theo `theoX` blocks away who said, a minute ago, that he needs bread; trading is the only activity she can draw. Theo is another of our bots, or with `player` a player heard lately. */
function heardBreadNeed(t: Scope, theoX: number, talkRange?: number, player = false) {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: theoX, y: 64, z: 0 } }] };
  runtime.durations.navigate = 5;
  const events: BrainEvent[] = [];
  const built = agentFor(t, runtime, { goal: "Forge an iron kit.", settings: noChanceTalkSettings() }, talkOptions({ journal: (event) => events.push(event), otherAgents: player ? others() : others("Theo"), random: () => 0, ...(talkRange !== undefined && { localizedChat: { range: talkRange } }) }));
  if (player) (built.agent as unknown as { lastHeard: Map<string, number> }).lastHeard.set("theo", monotonicNow());
  const relations = (built.agent as unknown as { relations: AgentRelations }).relations;
  relations.book.load([withSaid(newRelation("Theo", Date.now(), 0), [], [{ item: "bread", count: 3 }], Date.now() - MIN)]);
  return { runtime, events, relations, ...built };
}

test("an objective drawn from a heard need opens a talk with that partner", onClock(async (clock, t) => {
  const { planner, chat, agent } = heardBreadNeed(t, 30);
  planner.reply({ objective: "offer Theo some bread", for: "trading" });
  chat.reply({ open: true, to: ["Theo"], topic: "bread", length: "short", say: "Theo, I heard you need bread: want some?" });
  await clockUntil(clock, () => planner.requests.length >= 1);
  assert.match(JSON.stringify(planner.requests[0]), /Theo said 1 min ago they need bread; you have 10: you could offer it for something you want/u);
  await clockUntil(clock, () => agent.conversation?.kind === "social");
  assert.match(JSON.stringify(chat.requests[0]), /offer them your bread: they said they need it/u);
}));

test("a partner 50 blocks away keeps trading in the draw and is planned when talk carries 64", onClock(async (clock, t) => {
  const { planner, chat, agent } = heardBreadNeed(t, 50, 64);
  planner.reply({ objective: "offer Theo some bread", for: "trading" });
  chat.reply({ open: true, to: ["Theo"], topic: "bread", length: "short", say: "Theo, want some bread?" });
  await clockUntil(clock, () => planner.requests.length >= 1);
  assert.match(JSON.stringify(planner.requests[0]), /you could offer it for something you want/u, "in the draw at 50 blocks (seek reach 64)");
  await clockUntil(clock, () => agent.conversation?.kind === "social");
}));

test("the seek reach never passes the talk range: without Localized Chat (staying distance 32) a player 50 blocks away is not drawn", onClock(async (clock, t) => {
  const { planner } = heardBreadNeed(t, 50, undefined, true);
  planner.reply({ objective: "gather wood" });
  await clockUntil(clock, () => planner.requests.length >= 1);
  assert.doesNotMatch(JSON.stringify(planner.requests[0]), /you could offer it for something you want/u);
}));

test("a partner beyond the seek reach is not drawn", onClock(async (clock, t) => {
  const { planner } = heardBreadNeed(t, 70, 64);
  planner.reply({ objective: "gather wood" });
  await clockUntil(clock, () => planner.requests.length >= 1);
  assert.doesNotMatch(JSON.stringify(planner.requests[0]), /you could offer it for something you want/u);
}));

test("an order to trade from an agent 50 blocks away in view of a localized chat is still refused: the agreement reach stays 32 though the seek reach is 64", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: { x: 50, y: 64, z: 0 } }, { username: "Theo", position: { x: 200, y: 64, z: 0 } }] };
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  const { agent, chat } = agentFor(t, runtime, { preferences: PREFS, settings: noChanceTalkSettings() }, talkOptions({ journal: (event) => events.push(event), log: (line) => logs.push(line), localizedChat: { range: 32 } }));
  chat.reply(ORDER, ORDER); // trading with no terms goes back once
  await agent.handle(say("Vex", "Ayla, come to me and trade iron"));
  await clock.advance(50);
  assert.deepEqual(takenObjectives(events), []);
  assert.ok(logs.some((line) => line.includes("Vex is too far away to trade with")), logs.join("\n"));
}));
