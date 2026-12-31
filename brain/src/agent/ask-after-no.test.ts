// Wild trade Task 16: a bot asked by name that says no, or does not answer, and then all the others asked once without it.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentOptions } from "../agent.ts";
import type { ConversationController } from "../conversation/controller.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { type BoardPeer, TradeBoard } from "../relations/board.ts";
import type { TradeAsks } from "../relations/trading.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { FakeRuntime } from "../testing.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { clockUntil, onClock, others, say, type Scope } from "./agent-fixtures.test.ts";
import { acquaintanceNotes, failedIronObjective, HOME_DOOR, smallHomeNote, standingSmallHome, tradedFor } from "./trade-fixtures.test.ts";
import type { Work } from "./work.ts";

const OPENING = { open: true, to: ["Theo"], topic: "iron", length: "short", say: "Theo, I need iron: what do you want for it?" };
const NEXT = "get the items yourself, or ask again later";
const AT = { x: 30, y: 64, z: 0 };
const PLACE_OF_BRUNO = { x: 40, y: 64, z: 0 };

interface Setup {
  /** The bots Ayla has talked with. */
  readonly known?: readonly string[];
  readonly partner?: string;
  readonly extra?: Partial<AgentOptions>;
  /** Changes the runtime or the agent before the objective is planned. */
  readonly before?: (bot: { runtime: FakeRuntime; agent: unknown }) => void;
}

/** Ayla with a failed need for iron, Theo and Bruno bots of one brain with a board, on her objective to ask `partner` by name. */
async function asking(t: Scope, { known = ["Theo", "Bruno"], partner = "Theo", extra = {}, before }: Setup = {}) {
  const board = new TradeBoard();
  const declined: string[] = [];
  const peer = (name: string): BoardPeer => ({ offerAccepted: async () => {}, offerDeclined: async (id) => { declined.push(`${name} ${id}`); }, partnerEnded: async () => {}, receivedFor: () => null, cannotReach: async () => {}, waitsAt: async () => {}, onItsWay: async () => {}, ownChest: async () => null, leftInChest: async () => {}, askAnswered: async () => {} });
  board.join("Theo", peer("Theo"));
  board.join("Bruno", peer("Bruno"));
  const bot = await failedIronObjective(t, { tradeBoard: board, otherAgents: others("Theo", "Bruno"), ...extra }, 30, [{ username: "Bruno", position: PLACE_OF_BRUNO }]);
  bot.runtime.notes.push(...acquaintanceNotes(...known));
  before?.(bot);
  bot.planner.reply({ objective: `ask ${partner} for iron`, for: "trading" });
  bot.chat.reply({ ...OPENING, to: [partner], say: `${partner}, I need iron: what do you want for it?` });
  const inner = bot.agent as unknown as { asks: TradeAsks; relations: AgentRelations; talks: ConversationController };
  const lines = () => bot.runtime.said.filter((line) => line.startsWith("Does anyone"));
  const ends = () => bot.events.flatMap((event) => (event.kind === "objective" && event.event === "finished" && event.text.startsWith("ask ") ? [`${event.outcome}: ${event.detail}`] : []));
  return { ...bot, asks: inner.asks, relations: inner.relations, talks: inner.talks, board, declined, lines, ends };
}
type Bot = Awaited<ReturnType<typeof asking>>;

/** The named partner says no, and the talk ends. */
async function refuses(clock: FakeClock, bot: Bot, partner = "Theo"): Promise<void> {
  await clockUntil(clock, () => bot.agent.conversation?.kind === "social", 60_000);
  bot.talks.heard(partner, "no, sorry", [], "chat");
  bot.talks.end("out_of_range");
}

const askedAll = (clock: FakeClock, bot: Bot) => clockUntil(clock, () => bot.lines().length > 0 || bot.ends().length > 0, 200_000);

test("Theo's no, then Bruno's yes: agreed with Bruno; Theo's late yes is not picked and what was open with Theo is closed", onClock(async (clock, t) => {
  const bot = await asking(t);
  await clockUntil(clock, () => bot.agent.conversation?.kind === "social", 60_000);
  const deal = { action: "propose" as const, give: [{ item: "bread", count: 2 }], get: [{ item: "iron_ingot", count: 1 }], first: "me" as const };
  await bot.relations.trades.onDecision(deal, "Theo", await bot.runtime.status());
  bot.board.post({ id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 1 }], get: [{ item: "bread", count: 9 }], first: "me", postedAt: Date.now() });
  await refuses(clock, bot);
  await askedAll(clock, bot);
  assert.deepEqual([bot.board.offersTo("Ayla"), bot.board.offerFrom("Ayla", "Theo")], [[], undefined], "closed before the ask");
  assert.equal(bot.board.askFrom("Ayla")?.except, "Theo");
  bot.board.post({ id: "Theo-Ayla-2", proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "bread", count: 1 }], first: "me", postedAt: Date.now(), place: AT });
  bot.board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "bread", count: 10 }], first: "me", postedAt: Date.now(), place: PLACE_OF_BRUNO });
  bot.chat.reply({ pick: "Bruno" });
  await clockUntil(clock, () => bot.ends().length > 0, 200_000);
  assert.deepEqual(bot.ends(), ["done: agreed with Bruno: 10 bread for 3 iron_ingot"]);
  const pick = bot.chat.requests.at(-1)!.map((turn) => turn.content).join("\n");
  assert.ok(pick.includes("Bruno: they give") && !pick.includes("Theo: they give"), pick);
  assert.ok(bot.declined.includes("Theo Theo-Ayla-2"), String(bot.declined));
  assert.equal(bot.lines().length, 1);
}));

/** Theo's offer, accepted as a talk's reply accepts it: a trade with Theo is agreed. */
async function agreeWithTheo(bot: Bot, status: BotSnapshot): Promise<void> {
  bot.board.post({ id: "Theo-Ayla-late", proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "bread", count: 1 }], first: "me", postedAt: Date.now() });
  const id = await bot.relations.trades.onDecision({ action: "accept", give: [{ item: "bread", count: 1 }], get: [{ item: "iron_ingot", count: 3 }], first: "them" }, "Theo", status, { heardAt: Date.now(), seenOfferId: "Theo-Ayla-late" });
  assert.notEqual(id, null, "the fixture agrees the trade");
}

const tradesWithBruno = (bot: Bot) => bot.relations.book.trades().filter((trade) => trade.partner === "Bruno");

const BRUNOS_YES = { id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "bread", count: 9 }], first: "me" as const };

/** Agrees the trade with Theo at the first status read whose call passed through `inside` (and not `outside`); says whether it did. */
function yesAtRead(bot: Bot, inside: string, outside?: string): () => boolean {
  const read = bot.runtime.status.bind(bot.runtime);
  let agreed = false;
  bot.runtime.status = async () => {
    const through = new Error().stack ?? "";
    if (agreed || !through.includes(inside) || (outside !== undefined && through.includes(outside))) return read();
    agreed = true;
    await agreeWithTheo(bot, await read());
    return read();
  };
  return () => agreed;
}

/** When Theo's yes comes: each gap of the second ask. It answers whether that gap was reached. */
const LATE_YES: readonly (readonly [string, number, (clock: FakeClock, bot: Bot) => Promise<() => boolean>])[] = [
  ["the read after the no", 0, async (clock, bot) => {
    const agreed = yesAtRead(bot, "afterNo", "askAnyone");
    await refuses(clock, bot);
    return agreed;
  }],
  ["the ask's own read", 0, async (clock, bot) => {
    const agreed = yesAtRead(bot, "askAnyone");
    await refuses(clock, bot);
    return agreed;
  }],
  ["the time for answers, where no pick is asked though Bruno says yes too", 1, async (clock, bot) => {
    await refuses(clock, bot);
    await clockUntil(clock, () => bot.board.askFrom("Ayla") !== undefined, 200_000);
    bot.board.post({ ...BRUNOS_YES, postedAt: Date.now(), place: PLACE_OF_BRUNO });
    await agreeWithTheo(bot, await bot.runtime.status());
    const before = bot.chat.requests.length;
    return () => bot.chat.requests.length === before && bot.declined.includes("Bruno Bruno-Ayla-1");
  }],
  ["the pick among the others, whose yes is turned down", 1, async (clock, bot) => {
    await refuses(clock, bot);
    await clockUntil(clock, () => bot.board.askFrom("Ayla") !== undefined, 200_000);
    bot.board.post({ ...BRUNOS_YES, postedAt: Date.now(), place: PLACE_OF_BRUNO });
    const before = bot.chat.requests.length;
    const release = bot.chat.hold();
    bot.chat.reply({ pick: "Bruno" });
    await clockUntil(clock, () => bot.chat.requests.length > before, 200_000);
    await agreeWithTheo(bot, await bot.runtime.status());
    release();
    return () => bot.declined.includes("Bruno Bruno-Ayla-1");
  }],
];

for (const [moment, asked, come] of LATE_YES) {
  test(`Theo's yes during ${moment}: that deal is the step's, and it is the only one`, onClock(async (clock, t) => {
    const bot = await asking(t);
    const reached = await come(clock, bot);
    await clockUntil(clock, () => bot.ends().length > 0, 200_000);
    assert.ok(reached(), "the moment was reached");
    assert.deepEqual([bot.ends(), tradesWithBruno(bot), bot.board.askFrom("Ayla")], [["done: agreed with Theo: 1 bread for 3 iron_ingot"], [], undefined]);
    assert.equal(bot.lines().length, asked, "asked anyone only when the yes came after the ask was out");
  }));
}

test("a model that does not answer the pick after Theo's no leaves Theo's no said, with what to do next", onClock(async (clock, t) => {
  const bot = await asking(t);
  await refuses(clock, bot);
  await clockUntil(clock, () => bot.board.askFrom("Ayla") !== undefined, 200_000);
  bot.board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "bread", count: 9 }], first: "me", postedAt: Date.now(), place: PLACE_OF_BRUNO });
  bot.chat.unavailable();
  await clockUntil(clock, () => bot.ends().length > 0, 200_000);
  assert.deepEqual(bot.ends(), [`failed: Theo did not trade iron_ingot; could not pick among the trades offered for iron_ingot; ${NEXT}`]);
  assert.ok(bot.declined.includes("Bruno Bruno-Ayla-1"), String(bot.declined));
}));

test("Theo's no or silence and nobody else: it fails naming both; a no is a refusal, one silence stays a miss", onClock(async (clock, t) => {
  for (const [said, end, refused] of [["no", "did not trade iron_ingot", true], ["nothing", "did not answer", false]] as const) {
    const bot = await asking(t);
    if (said === "no") await refuses(clock, bot);
    bot.planner.reply({ objective: "gather wood" });
    await clockUntil(clock, () => bot.planner.requests.length >= 3, 600_000);
    assert.deepEqual(bot.ends(), [`failed: Theo ${end}; nobody else wants to trade iron_ingot now; ${NEXT}`]);
    assert.equal(bot.lines().length, 1, said);
    assert.deepEqual([bot.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), bot.asks.toAnyone.has(["iron_ingot"], monotonicNow())], [refused, true], said);
    // The next goal line after a no offers neither Theo nor anyone.
    if (said === "no") assert.match(JSON.stringify(bot.planner.requests[2]), /trade for 3 iron_ingot \(you could not get it\)[^:]*: ask Bruno \([^)]*\); you could give/u);
  }
}));

test("no second ask with nobody else to ask, items nobody wanted lately, trading closed, a player or the chat mod", onClock(async (clock, t) => {
  const cases: readonly (readonly [string, Setup])[] = [
    ["no other acquaintance", { known: ["Theo"] }],
    ["Bruno refused the iron lately", { before: ({ agent }) => { (agent as { asks: TradeAsks }).asks.refused.add("Bruno", ["iron_ingot"], monotonicNow()); } }],
    ["nobody wanted iron lately", { before: ({ agent }) => { (agent as { asks: TradeAsks }).asks.toAnyone.add(["iron_ingot"], monotonicNow()); } }],
    ["trading has had its share", {}],
    ["a player", { partner: "Steve", before: ({ runtime, agent }) => {
      runtime.snapshot = { ...runtime.snapshot, players: [...runtime.snapshot.players, { username: "Steve", position: { x: 3, y: 64, z: 0 } }] };
      (agent as { lastHeard: Map<string, number> }).lastHeard.set("steve", monotonicNow());
    } }],
    ["the chat mod", { extra: { localizedChat: { range: 64 } } }],
  ];
  for (const [name, setup] of cases) {
    const bot = await asking(t, setup);
    const partner = setup.partner ?? "Theo";
    await clockUntil(clock, () => bot.agent.conversation?.kind === "social", 60_000);
    if (name === "trading has had its share") tradedFor(bot.agent, 30, 16);
    await refuses(clock, bot, partner);
    await askedAll(clock, bot);
    await clockUntil(clock, () => bot.ends().length > 0, 200_000);
    assert.deepEqual([bot.ends(), bot.lines()], [[`failed: ${partner} did not trade iron_ingot`], []], name);
  }
}));

type Situations = { situations: { raise(info: object, snapshot: object): void } };
const raise = (bot: Bot, info: object): void => (bot.agent as unknown as Situations).situations.raise({ raisedAt: 0, ...info }, bot.runtime.snapshot);

/** What comes while the others are asked, and the work tier's answer to it. */
const INTERRUPTS: readonly (readonly [string, (bot: Bot) => void | Promise<void>, object])[] = [
  ["an order", (bot) => bot.agent.handle(say("Steve", "Ayla, collect 5 dirt")), { done: "got the dirt" }],
  ["a night", (bot) => raise(bot, { kind: "night", cause: "Night has just fallen" }), { step: { skill: "go_to", x: 5, z: 5 } }],
  ["a hit", (bot) => raise(bot, { kind: "hit", cause: "Bob hit you", hit: { attacker: "Bob", direct: null, kind: "player_attack", near: [], relation: null } }), { step: { skill: "go_to", x: 5, z: 5 } }],
];

for (const [name, come, answer] of INTERRUPTS) {
  test(`${name} during the second ask ends it at once, and the objective asks Bruno by name after it`, onClock(async (clock, t) => {
    // A step stops only where the body rests.
    const bot = await asking(t, { before: ({ runtime }) => { runtime.snapshot = { ...runtime.snapshot, footing: { onGround: true, inWater: false, inLava: false }, vehicle: null }; } });
    bot.chat.reply({ gist: "Theo said no." });
    if (name === "an order") bot.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { gist: "An order came." }, { say: "Got it." });
    bot.chat.reply({ ...OPENING, to: ["Bruno"], say: "Bruno, do you have iron?" });
    await refuses(clock, bot);
    await clockUntil(clock, () => bot.board.askFrom("Ayla") !== undefined, 200_000);
    const work = (bot.agent as unknown as { stack: Work[] }).stack[0]!;
    assert.equal(work.running?.words, "ask anyone to trade");
    bot.action.reply(answer, { done: "done with that" });
    await come(bot);
    await clockUntil(clock, () => bot.board.askFrom("Ayla") === undefined, 20_000);
    assert.deepEqual([bot.ends(), bot.asks.toAnyone.has(["iron_ingot"], monotonicNow())], [[], false]);
    await clockUntil(clock, () => work.askedPartner === "Bruno", 400_000);
    assert.equal(bot.lines().length, 1, "asked anyone once");
  }));
}

test("a night cuts Bruno's ask after Theo's no: the objective is not failed for Theo, and asks Bruno again", onClock(async (clock, t) => {
  const bot = await asking(t, { before: ({ runtime }) => { runtime.snapshot = { ...runtime.snapshot, footing: { onGround: true, inWater: false, inLava: false }, vehicle: null }; } });
  bot.chat.reply({ gist: "Theo said no." }, { ...OPENING, to: ["Bruno"], say: "Bruno, do you have iron?" });
  await refuses(clock, bot);
  await clockUntil(clock, () => bot.board.askFrom("Ayla") !== undefined, 200_000);
  const work = (bot.agent as unknown as { stack: Work[] }).stack[0]!;
  // The first night cuts the ask to Bruno: the objective asks Bruno again after it, and a second night cuts that ask too.
  bot.action.reply({ step: { skill: "go_to", x: 5, z: 5 } }, { done: "done with that" });
  raise(bot, { kind: "night", cause: "Night has just fallen" });
  await clockUntil(clock, () => bot.board.askFrom("Ayla") === undefined, 20_000);
  bot.chat.reply({ ...OPENING, to: ["Bruno"], say: "Bruno, do you have iron?" });
  const askedBruno = () => bot.runtime.submitted.some((call) => call.tool === "send_message" && String(call.input.message).startsWith("Bruno, do you have iron?"));
  await clockUntil(clock, askedBruno, 400_000);
  assert.equal(work.askedPartner, "Bruno");
  bot.action.reply({ step: { skill: "go_to", x: 5, z: 5 } }, { done: "done with that" });
  raise(bot, { kind: "night", cause: "Night has just fallen" });
  await clockUntil(clock, () => bot.board.askFrom("Ayla") === undefined, 20_000);
  assert.deepEqual(bot.ends(), [], "the objective is not failed");
}));

test("a night spent shut in my small home during the second ask: the ask ends, the doorway is shut, and in the morning the objective asks Bruno", onClock(async (clock, t) => {
  const bot = await asking(t, { before: ({ runtime }) => {
    runtime.notes.push(smallHomeNote());
    standingSmallHome(runtime);
    runtime.simulateInventory = true;
    runtime.snapshot = { ...runtime.snapshot, footing: { onGround: true, inWater: false, inLava: false }, vehicle: null,
      position: { x: 0.5, y: 64, z: HOME_DOOR.z + 1.5 }, inventory: [...runtime.snapshot.inventory, { name: "cobblestone", count: 2 }] };
  } });
  bot.chat.reply({ gist: "Theo said no." }, { ...OPENING, to: ["Bruno"], say: "Bruno, do you have iron?" });
  await refuses(clock, bot);
  await clockUntil(clock, () => bot.board.askFrom("Ayla") !== undefined, 200_000);
  const work = (bot.agent as unknown as { stack: Work[] }).stack[0]!;
  bot.action.reply({ step: { skill: "dig_shelter", home: true } }, { done: "the night is over" });
  bot.runtime.snapshot = { ...bot.runtime.snapshot, clock: { phase: "night", minutesUntilChange: 5, timeOfDay: 13_000 } };
  raise(bot, { kind: "night", cause: "Night has just fallen" });
  const shut = () => bot.runtime.submitted.filter((call) => call.tool === "raw_action" && call.input.operation === "place").length;
  await clockUntil(clock, () => shut() === 2, 60_000);
  assert.equal(bot.board.askFrom("Ayla"), undefined, "the ask to anyone is over");
  bot.runtime.snapshot = { ...bot.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 10, timeOfDay: 1_000 } };
  await clockUntil(clock, () => work.askedPartner === "Bruno", 600_000);
  assert.equal(bot.lines().length, 1, "asked anyone once");
}));

test("an order that comes between the two asks: one ask only, and the order runs", onClock(async (clock, t) => {
  const bot = await asking(t);
  const read = bot.runtime.status.bind(bot.runtime);
  let held = false;
  bot.runtime.status = async () => {
    // The first status read of the second ask: the order comes while it is out.
    if (held || !(new Error().stack ?? "").includes("afterNo")) return read();
    held = true;
    const answer = bot.runtime.holdNextStatus();
    const snapshot = read();
    await answer.started;
    await bot.agent.handle(say("Steve", "Ayla, collect 5 dirt"));
    answer.release();
    return snapshot;
  };
  // Theo's talk is summed up first; then the order is heard.
  bot.chat.reply({ gist: "Theo said no." }, { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { gist: "An order came." });
  // The two calls of the failed get, then the order's, held so the objective set aside has not run again.
  bot.action.hold()();
  bot.action.hold()();
  const answer = bot.action.hold();
  bot.action.reply({ done: "got the dirt" });
  await refuses(clock, bot);
  await clockUntil(clock, () => bot.action.requests.length >= 3, 200_000);
  assert.ok(held, "the second ask read the status");
  assert.match(bot.action.requests[2]?.[1]?.content ?? "", /Objective \(asked by Steve\): "collect 5 dirt"/u);
  assert.deepEqual([bot.lines(), bot.board.askFrom("Ayla"), bot.ends()], [[], undefined, []]);
  assert.equal(bot.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), true);
  answer();
}));
