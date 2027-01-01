// Wild trade Task 14b: the trade a step hint offered, asked as a step of the fetch.
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { ConversationController } from "../conversation/controller.ts";
import type { Preferences } from "../persona.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { type BoardPeer, TradeBoard } from "../relations/board.ts";
import type { Trade } from "../relations/types.ts";
import { wild } from "../test-support/drop-fixtures.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, say, talkOptions, type Scope } from "./agent-fixtures.test.ts";
import type { FailedSteps } from "./failed-steps.ts";
import { readAsk } from "./fetch-trade.ts";
import { pushAbove } from "./stack.ts";
import { ACCEPT, acquaintanceNotes, tradingRuntime } from "./trade-fixtures.test.ts";
import type { TradeWorkHost } from "./trade-work.ts";
import { newWork, type Work } from "./work.ts";

const HATER: Preferences = { loves: [], likes: [], dislikes: [], hates: ["woodcutting"] };
const BIRCH = { step: { skill: "get_items", items: [{ item: "birch_log", count: 3 }] } };
const TAKE = { step: { skill: "trade", player: "Theo" } };
const WALK = { step: { skill: "go_to_player", player: "Theo" } };
const LATER = { give_up: "enough for now" };
const OPENING = { open: true, to: ["Theo"], topic: "wood", length: "short", say: "Theo, want to trade birch logs for bread?" };
const ACCEPT_BIRCH = { ...ACCEPT, trade: { action: "accept", give: [{ item: "bread", count: 2 }], get: [{ item: "birch_log", count: 3 }], first: "me" } };
const GIST = { gist: "Talked about wood." };
const NOBODY = "Theo did not answer; get it yourself, or another way";
const REFUSED = "Theo did not trade birch_log; get it yourself, or another way";
const ASKED_FROM_HERE = "asked Theo from where you stand; send go_to_player again to walk to them. ";

/**
 * Ayla, who hates cutting wood, on her own objective to get birch logs, with Theo, a bot she has talked with, 30 blocks
 * away: her first answer is the fetch, which cannot get birch logs, so the hint is named after it, then `answers` in turn. Her chat model has the ask's
 * opening only: a test scripts what comes after. `next` answers the work call after the hint, held until called.
 */
const hinted = (clock: FakeClock, t: Scope, ...answers: object[]) => hintedWith(clock, t, {}, ...answers);

/** {@link hinted} with a trade board to ask on and, in `others`, more bots of this brain she has talked with. */
async function hintedWith(clock: FakeClock, t: Scope, { board, more = [] }: { board?: TradeBoard; more?: readonly string[] }, ...answers: object[]) {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.dropSources = { birch_log: [wild("birch_log")] };
  runtime.blockTags = { birch_log: ["logs"] };
  runtime.failures.collect_block = "[NAVIGATION_FAILED] no way to the birch logs";
  runtime.snapshot = { ...runtime.snapshot, lastDeath: null, footing: { onGround: true, inWater: false, inLava: false }, vehicle: null, players: ["Theo", ...more].map((username, i) => ({ username, position: { x: 30 + i, y: 64, z: 0 } })) };
  runtime.notes = acquaintanceNotes("Theo", ...more);
  const logs: string[] = [];
  const events: BrainEvent[] = [];
  const built = agentFor(t, runtime, { goal: "Gather wood.", preferences: HATER, settings: noChanceTalkSettings() },
    talkOptions({ otherAgents: others("Theo", ...more), random: () => 0, log: (line) => logs.push(line), journal: (event) => events.push(event), ...(board !== undefined && { tradeBoard: board }) }));
  built.planner.reply({ objective: "get 3 birch_log" });
  built.action.reply(BIRCH, ...answers);
  built.chat.reply(OPENING);
  const first = built.action.hold();
  const next = built.action.hold();
  first();
  const inner = built.agent as unknown as { stack: Work[]; failedSteps: FailedSteps; relations: AgentRelations; talks: ConversationController };
  const asked = () => events.flatMap((event) => (event.kind === "step" && (event.input as { skill?: string }).skill === "trade" ? [event] : []));
  /** The work call `n` (from 1), as sent: once it has been made. */
  const call = async (n: number): Promise<string> => {
    await clockUntil(clock, () => built.action.requests.length >= n, 400_000);
    return built.action.requests[n - 1]![1]!.content;
  };
  const talking = () => clockUntil(clock, () => built.agent.conversation?.kind === "social", 60_000);
  return { ...built, runtime, logs, events, asked, call, talking, next, stack: inner.stack, failedSteps: inner.failedSteps, relations: inner.relations, talks: inner.talks };
}

/** Waits for a work call whose situation text matches `text`. */
const sent = (clock: FakeClock, bot: Awaited<ReturnType<typeof hinted>>, text: RegExp, maxMs = 400_000) =>
  clockUntil(clock, () => bot.action.requests.some((turns) => text.test(turns[1]!.content)), maxMs);

const walks = (bot: Awaited<ReturnType<typeof hinted>>) => bot.runtime.submitted.filter(({ tool }) => tool === "navigate").length;
const collects = (bot: Awaited<ReturnType<typeof hinted>>) => bot.runtime.submitted.filter(({ tool }) => tool === "collect_block").length;

test("trade after the hint asks the named bot for the item with an offer, in place of the walk, and the objective stays", onClock(async (clock, t) => {
  const bot = await hinted(clock, t, TAKE, LATER);
  bot.next();
  await bot.talking();
  const work = bot.stack[0]!;
  assert.equal(work.objective.text, "get 3 birch_log");
  assert.equal(work.running?.step.skill, "get_items", "what stops a step finds the hinted fetch running");
  assert.equal(walks(bot), 0);
  assert.match(JSON.stringify(bot.chat.requests[0]), /birch_log[^\n]*bread|bread[^\n]*birch_log/u);
  const next = await bot.call(3);
  assert.ok(next.includes(`talk with Theo to trade -> failed: ${NOBODY}`), next);
  assert.ok(bot.logs.includes("trade: step taken birch_log"));
  assert.equal(collects(bot), 1, "the fetch ran once and fell short");
  const [row, ...more] = bot.asked();
  assert.deepEqual(more, [], "recorded once");
  assert.deepEqual([row!.step, row!.input, row!.activity, row!.objective], ["talk with Theo to trade", { skill: "trade", partner: "Theo" }, "trading", "get 3 birch_log"]);
  assert.ok(bot.failedSteps.earlier(await bot.runtime.status()).every((entry) => !entry.detail.includes("trading may get")), "the remembered fetch failure has no hint");
  assert.deepEqual(work.failing, { skill: "get_items", count: 1 });
  assert.equal(work.taken, 2, "one step of the objective's count");
  const { times } = (bot.agent as unknown as { memory: { times: { purpose: string }[] } }).memory;
  assert.equal(times.filter((time) => time.purpose === "trading").length, 1, "the ask's time is counted once");
}));

test("an ask never said leaves the hint and offers the walk again; the next trade asks", onClock(async (clock, t) => {
  const bot = await hinted(clock, t, WALK, TAKE, LATER);
  await bot.call(2);
  (bot.chat as unknown as { replies: unknown[] }).replies.length = 0;
  bot.chat.reply({ open: false }, OPENING);
  bot.next();
  const next = await bot.call(3);
  assert.match(next, /talk with Theo to trade -> failed: did not walk to Theo; send go_to_player again to walk to them\. [^\n"]*; get it yourself, or another way/u);
  assert.doesNotMatch(next, /asked Theo from where you stand/u);
  await clockUntil(clock, () => bot.asked().length === 2, 400_000);
}));

test("an order that comes while the ask reads its status: nothing is said, and the hint stays", onClock(async (clock, t) => {
  const bot = await hinted(clock, t, TAKE, { done: "did the favour" }, LATER);
  await bot.call(2);
  const work = bot.stack[0]!;
  const push = bot.logs.push.bind(bot.logs);
  bot.logs.push = (...lines: string[]) => {
    if (lines.includes("trade: step taken birch_log")) pushAbove(bot.stack, newWork({ text: "a favour", requester: "Steve", purpose: null }));
    return push(...lines);
  };
  bot.next();
  await sent(clock, bot, /a favour/u);
  assert.deepEqual(bot.asked(), []);
  assert.ok(!bot.logs.includes("trading: talk with Theo to trade"), "no talk was opened");
  assert.equal(work.hint?.item, "birch_log");
}));

const DEAL = { give: [{ item: "bread", count: 2 }], get: [{ item: "birch_log", count: 3 }], createdAt: 5, agreedAt: 5, note: "" };
const hintFor = (item: string) => ({ item, names: ["Theo"], step: BIRCH.step as never, next: false });

/** Reads again an ask to Theo recorded as `outcome`, with `hint` now open and these trades in the book. */
function readAgain(outcome: "done" | "interrupted", hint: Work["hint"], trades: { tradeOfAskWith(partner: string): object | null }) {
  const work = newWork({ text: "get logs", requester: null, purpose: null });
  const record = { step: "talk with Theo to trade", skill: "trade" as const, outcome, detail: "as it was" };
  work.steps.push(record);
  work.asked = { partner: "Theo", since: 0, sinceMonotonic: 0, record, hint: hintFor("birch_log") };
  work.hint = hint;
  readAsk({ relations: { trades } } as unknown as TradeWorkHost, work);
  return { work, record };
}

test("an earlier ask read again leaves a newer hint alone", () => {
  const agreed = { partner: "Theo", state: "agreed", ...DEAL };
  const newer = hintFor("spruce_log");
  const { work } = readAgain("done", newer, { tradeOfAskWith: () => agreed });
  assert.equal(work.hint, newer);
});

test("a later deal with another bot is not the ask's result", () => {
  const bob = { partner: "Bob", state: "done", ...DEAL };
  const { work, record } = readAgain("interrupted", null, { tradeOfAskWith: (partner) => (partner === "Bob" ? bob : null) });
  assert.deepEqual(work.steps, [record]);
});

test("two asks that got nothing leave a later walk to that bot free", onClock(async (clock, t) => {
  const oak = { step: { skill: "get_items", items: [{ item: "oak_log", count: 3 }] } };
  const bot = await hinted(clock, t, WALK, oak, WALK, WALK, LATER);
  bot.runtime.dropSources = { ...bot.runtime.dropSources, oak_log: [wild("oak_log")] };
  bot.chat.reply(OPENING);
  bot.next();
  await clockUntil(clock, () => walks(bot) > 0, 900_000);
  assert.deepEqual(bot.asked().map((ask) => ask.outcome), ["failed", "failed"]);
  assert.deepEqual(bot.logs.filter((line) => line.startsWith("trade: step taken")), ["trade: step taken birch_log", "trade: step taken oak_log"]);
}));

test("a refusal is said as one, and the walk after it runs", onClock(async (clock, t) => {
  const bot = await hinted(clock, t, TAKE, BIRCH, WALK, LATER);
  bot.chat.reply({ spoken_to: ["Ayla"], say: "Oh, all right.", route: "talk" }, GIST);
  bot.next();
  await bot.talking();
  bot.talks.heard("Theo", "no, sorry", [], "chat");
  bot.talks.end("out_of_range");
  const next = await bot.call(3);
  assert.ok(next.includes(`talk with Theo to trade -> failed: ${REFUSED}`), next);
  const remembered = bot.failedSteps.earlier(await bot.runtime.status());
  assert.deepEqual(remembered.map(({ detail }) => detail), ["[NAVIGATION_FAILED] no way to the birch logs"], "the fetch's own failure, without the hint");
  await clockUntil(clock, () => walks(bot) > 0, 400_000);
}));

test("an ask left unanswered while a vote holds its partner's lines says that fact in the step", onClock(async (clock, t) => {
  const bot = await hinted(clock, t, TAKE, LATER);
  bot.next();
  await bot.talking();
  bot.talks.silentByVote = () => "Theo has not answered yet";
  bot.talks.end("out_of_range");
  const next = await bot.call(3);
  assert.match(next, /talk with Theo to trade -> failed: [^"\\]*Theo has not answered yet; get it yourself, or another way/u);
}));

test("with the vote open before the fetch falls short, the partner it holds is not named: another is, and nobody is waited for", onClock(async (clock, t) => {
  for (const more of [[], ["Bruno"]]) {
    const bot = await hintedWith(clock, t, { more }, LATER);
    bot.talks.silentByVote = (partner) => (partner === "Theo" ? "Theo has not answered yet" : null);
    const after = await bot.call(2);
    const hint = after.split("\n").find((line) => line.includes("trading may get")) ?? "";
    assert.deepEqual([hint.includes("Bruno"), hint.includes("Theo")], [more.length > 0, false], `${more.join()}: ${after}`);
    bot.next();
    await clockUntil(clock, () => bot.events.some((event) => event.kind === "objective" && event.event === "finished"), 60_000);
    assert.equal(bot.chat.requests.length, 0, "no talk is opened");
  }
}));

/** A board with Theo and Bruno on it, who only hear what they are told. */
function boardOfTwo(): TradeBoard {
  const board = new TradeBoard();
  const listening: BoardPeer = { offerAccepted: async () => {}, offerDeclined: async () => {}, partnerEnded: async () => {}, receivedFor: () => null, cannotReach: async () => {}, waitsAt: async () => {}, onItsWay: async () => {}, ownChest: async () => null, leftInChest: async () => {}, askAnswered: async () => {} };
  board.join("Theo", listening);
  board.join("Bruno", listening);
  return board;
}

test("Theo's no to a hinted ask asks anyone else: Bruno's yes is the step's deal, or nobody's is said once", onClock(async (clock, t) => {
  for (const yes of [true, false]) {
    const board = boardOfTwo();
    const bot = await hintedWith(clock, t, { board, more: ["Bruno"] }, TAKE, BIRCH, LATER);
    bot.chat.reply({ spoken_to: ["Ayla"], say: "Oh, all right.", route: "talk" }, GIST);
    bot.next();
    await bot.talking();
    bot.talks.heard("Theo", "no, sorry", [], "chat");
    bot.talks.end("out_of_range");
    await clockUntil(clock, () => board.askFrom("Ayla") !== undefined, 120_000);
    if (yes) {
      board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "birch_log", count: 3 }], get: [{ item: "bread", count: 2 }], first: "me", postedAt: Date.now(), place: { x: 31, y: 64, z: 0 } });
      bot.chat.reply({ pick: "Bruno" });
    }
    await clockUntil(clock, () => bot.asked().length > 0, 200_000);
    const [row] = bot.asked();
    assert.deepEqual([row!.outcome, row!.detail], yes
      ? ["done", "agreed with Bruno: 2 bread for 3 birch_log"]
      : ["failed", "Theo did not trade birch_log; nobody else wants to trade birch_log now; get it yourself, or another way"], `yes: ${yes}`);
  }
}));

test("a walk chosen, Theo's no and Bruno's yes: the deal names Bruno and offers no walk", onClock(async (clock, t) => {
  const board = boardOfTwo();
  const bot = await hintedWith(clock, t, { board, more: ["Bruno"] }, WALK, BIRCH, LATER);
  bot.chat.reply({ spoken_to: ["Ayla"], say: "Oh, all right.", route: "talk" }, GIST);
  bot.next();
  await bot.talking();
  bot.talks.heard("Theo", "no, sorry", [], "chat");
  bot.talks.end("out_of_range");
  await clockUntil(clock, () => board.askFrom("Ayla") !== undefined, 120_000);
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "birch_log", count: 3 }], get: [{ item: "bread", count: 2 }], first: "me", postedAt: Date.now(), place: { x: 31, y: 64, z: 0 } });
  bot.chat.reply({ pick: "Bruno" });
  await clockUntil(clock, () => bot.asked().length > 0, 200_000);
  const [row] = bot.asked();
  assert.deepEqual([row!.outcome, row!.detail], ["done", "agreed with Bruno: 2 bread for 3 birch_log"]);
}));

test("after an ask the hint is used up: a second trade is refused, a fetch runs with no new hint, a walk walks", onClock(async (clock, t) => {
  const bot = await hinted(clock, t, TAKE, TAKE, BIRCH, WALK, LATER);
  bot.next();
  await bot.talking();
  await clockUntil(clock, () => walks(bot) > 0 && collects(bot) > 0, 400_000);
  assert.equal(bot.asked().length, 1);
  assert.equal(bot.logs.filter((line) => line.startsWith("trade: step hint ")).length, 1);
  assert.ok(bot.action.requests.some((turns) => turns.some(({ content }) => content.startsWith("That was not valid (step: "))), "the second trade was refused");
}));

test("a walk to the named bot right after the hint is the ask; the walk sent again runs", onClock(async (clock, t) => {
  const bot = await hinted(clock, t, WALK, WALK, LATER);
  bot.next();
  await bot.talking();
  assert.equal(walks(bot), 0);
  const next = await bot.call(3);
  assert.ok(next.includes(`talk with Theo to trade -> failed: ${ASKED_FROM_HERE}${NOBODY}`), next);
  await clockUntil(clock, () => walks(bot) > 0, 400_000);
  assert.equal(bot.asked().length, 1);
}));

test("a walk to the named bot one step later is a walk", onClock(async (clock, t) => {
  const bot = await hinted(clock, t, BIRCH, WALK, LATER);
  bot.next();
  await clockUntil(clock, () => walks(bot) > 0, 400_000);
  assert.deepEqual(bot.asked(), []);
}));

test("something put above the objective ends the reading of a walk, not the hint", () => {
  const work = newWork({ text: "get logs", requester: null, purpose: null });
  work.hint = { item: "birch_log", names: ["Theo"], step: BIRCH.step as never, next: true };
  pushAbove([work], newWork({ text: "a favour", requester: "Steve", purpose: null }));
  assert.equal(work.hint?.next, false);
});

test("a talk with that bot ten minutes before the ask, and a deal with it before, count for nothing", onClock(async (clock, t) => {
  const bot = await hinted(clock, t, TAKE, LATER);
  await bot.call(2);
  const at = Date.now();
  const before: Trade = { id: "Ayla-Theo-old", partner: "Theo", give: [{ item: "bread", count: 1 }], get: [{ item: "apple", count: 1 }], first: "me", state: "done", createdAt: at, agreedAt: at, receivedAt: at, gaveAt: at, received: [{ item: "apple", count: 1 }], endedAt: at, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [] };
  await bot.relations.book.update("Theo", (record) => ({ ...record, trades: [...record.trades, before] }));
  // A talk about something else, since the objective began and before the ask.
  bot.chat.requests.length = 0;
  (bot.chat as unknown as { replies: unknown[] }).replies.length = 0;
  bot.chat.reply({ spoken_to: ["Ayla"], say: "No thanks.", route: "talk" }, GIST);
  await bot.agent.handle(say("Theo", "Ayla, want an apple?"));
  await clockUntil(clock, () => bot.talks.current !== null);
  bot.talks.end("out_of_range", new AbortController().signal);
  await clockUntil(clock, () => bot.talks.lastTalk("Theo") !== null);
  await clock.advance(10 * 60_000);
  bot.chat.reply(OPENING);
  bot.next();
  await bot.talking();
  const next = await bot.call(3);
  assert.ok(next.includes(`talk with Theo to trade -> failed: ${NOBODY}`), next);
}));

test("an agreed trade: the hand-over runs first, the objective resumes on agreed and is not asked again", onClock(async (clock, t) => {
  // The answer a hand-over overtakes is dropped, so the fetch is scripted again.
  const bot = await hinted(clock, t, TAKE, BIRCH, BIRCH, LATER);
  bot.chat.reply(ACCEPT_BIRCH, GIST, GIST);
  bot.next();
  await bot.talking();
  await bot.agent.handle(say("Theo", "Ayla, 3 birch_log for your 2 bread?"));
  await clockUntil(clock, () => bot.runtime.submitted.some((entry) => entry.tool === "drop_item"), 120_000);
  await clock.advance(100);
  bot.runtime.snapshot = { ...bot.runtime.snapshot, inventory: [...bot.runtime.snapshot.inventory, { name: "birch_log", count: 3 }] };
  (bot.agent as unknown as { talks: { end(reason: string): void } }).talks.end("out_of_range");
  const resumed = await bot.call(3);
  assert.match(resumed, /talk with Theo to trade -> done: agreed with Theo: 2 bread for 3 birch_log/u);
  // The fetch that fell short before the hint is a failed step: the told carried answer is off, so this fetch walks
  // (the existing rule of `toldItems`, step-runner.ts: a failed step switches the told carried answer off; a cost, see wild-trade.md).
  await clockUntil(clock, () => collects(bot) > 1, 400_000);
  assert.equal(bot.asked().length, 1);
}));

// The end of an agreed trade is said as the hand-over says it (Task 9), after the reason.
const NOTHING = /talk with Theo to trade -> failed: agreed with Theo: 2 bread for 3 birch_log\. Theo is not where they said\. The trade is over \(cancelled\): nothing more to do for it\.(?!;)/u;

/** The ask agreed with Theo to give first, so Ayla's hand-over is a wait; `end` cancels that trade as a hand-over does. */
async function waitingFor(clock: FakeClock, t: Scope, ...answers: object[]) {
  const bot = await hinted(clock, t, TAKE, ...answers);
  bot.chat.reply({ ...ACCEPT_BIRCH, trade: { ...ACCEPT_BIRCH.trade, first: "them" } }, GIST, GIST, GIST);
  bot.next();
  await bot.talking();
  await bot.agent.handle(say("Theo", "Ayla, 3 birch_log for your 2 bread?"));
  await clockUntil(clock, () => bot.stack.length > 1, 120_000);
  bot.talks.end("out_of_range", new AbortController().signal);
  const end = () => bot.relations.book.update("Theo", (record) => ({ ...record, trades: record.trades.map((trade) => ({ ...trade, state: "cancelled" as const, endedAt: Date.now(), note: "Theo is not where they said" })) }));
  return { ...bot, end };
}

test("an agreed trade that comes to nothing under its hand-over is said so, and the fetch runs", onClock(async (clock, t) => {
  const bot = await waitingFor(clock, t, BIRCH, BIRCH, LATER);
  await bot.end();
  await sent(clock, bot, NOTHING);
  await clockUntil(clock, () => collects(bot) > 0, 400_000);
  assert.equal(bot.asked().length, 1);
}));

test("an agreed trade that comes to nothing after the objective resumed rewrites its step", onClock(async (clock, t) => {
  const bot = await waitingFor(clock, t, BIRCH);
  const held = bot.action.hold();
  const after = bot.action.hold();
  held();
  await clockUntil(clock, () => collects(bot) > 0, 400_000);
  await sent(clock, bot, /talk with Theo to trade -> done: agreed with Theo/u);
  await bot.end();
  bot.action.reply({ step: { skill: "get_items", items: [{ item: "birch_log", count: 6 }] } }, LATER);
  after();
  await sent(clock, bot, NOTHING);
}));

test("a partner gone from the game before the ask: the words at once, no talk and no walk offered", onClock(async (clock, t) => {
  const bot = await hinted(clock, t, WALK, LATER);
  await bot.call(2);
  bot.runtime.snapshot = { ...bot.runtime.snapshot, players: [] };
  bot.chat.requests.length = 0;
  bot.next();
  const next = await bot.call(3);
  assert.ok(next.includes("talk with Theo to trade -> failed: Theo is not in the game; get it yourself, or another way"), next);
  assert.deepEqual(bot.chat.requests, []);
}));

type Bot = Awaited<ReturnType<typeof hinted>>;
type Situations = { situations: { raise(info: object, snapshot: object): void } };
const raise = (bot: Bot, info: object) => (bot.agent as unknown as Situations).situations.raise({ raisedAt: 0, ...info }, bot.runtime.snapshot);
const HIT = { kind: "hit", cause: "Bob hit you", hit: { attacker: "Bob", direct: null, kind: "player_attack", near: [], relation: null } };

/** What can come during an ask: how it comes, and whether the objective is still there after. */
const INTERRUPTS: readonly (readonly [string, (bot: Bot) => void | Promise<void>, object, boolean])[] = [
  ["a night", (bot) => raise(bot, { kind: "night", cause: "Night has just fallen" }), { step: { skill: "go_to", x: 5, z: 5 } }, true],
  ["a hit", (bot) => raise(bot, HIT), { step: { skill: "go_to", x: 5, z: 5 } }, true],
  ["an order", (bot) => bot.agent.handle(say("Steve", "Ayla, collect 5 dirt")), { done: "got the dirt" }, true],
  ["a stop", (bot) => bot.agent.handle(say("Steve", "Ayla stop")), { done: "stopped" }, false],
];
const ORDER_READ = { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true };
const STOP_READ = { spoken_to: ["Ayla"], say: "Fine.", route: "stop", request: "" };

/** The chat tier's reading of the line that interrupts, queued after the ask's own opening. */
function readLine(bot: Bot, name: string): void {
  if (name === "an order") bot.chat.reply(ORDER_READ, GIST);
  if (name === "a stop") bot.chat.reply(STOP_READ, GIST);
}

for (const [name, come, answer, stays] of INTERRUPTS) {
  test(`${name} during the ask of a fetch ends it at once and leaves the hint`, onClock(async (clock, t) => {
    const bot = await hinted(clock, t, TAKE, answer, LATER);
    readLine(bot, name);
    bot.next();
    await bot.talking();
    const work = bot.stack[0]!;
    const started = clock.now();
    await come(bot);
    await clockUntil(clock, () => bot.asked().length === 1, 20_000);
    assert.equal(bot.asked()[0]!.outcome, "interrupted");
    assert.ok(clock.now() - started < 20_000, "at once, not after the opening's wait");
    assert.equal(work.hint?.item, "birch_log", "the hint is still there");
    if (!stays) return assert.equal(bot.stack.includes(work), false);
    // The objective resumes once what came is over: a work call of its own reads the stopped ask.
    bot.action.reply({ done: "done with that" }, LATER);
    await clockUntil(clock, () => bot.action.requests.some((turns) => /Objective \(your own goal\): "get 3 birch_log"[^]*talk with Theo to trade -> interrupted: set aside/u.test(turns[1]!.content)), 60_000);
  }));

  test(`${name} during the ask of a trading objective ends it at once`, onClock(async (clock, t) => {
    const bot = await hinted(clock, t, { give_up: "Theo can get them" }, answer, LATER);
    bot.planner.reply({ objective: "trade Theo for birch logs", for: "trading" });
    readLine(bot, name);
    bot.next();
    await clockUntil(clock, () => bot.stack[0]?.objective.purpose === "trading" && bot.agent.conversation?.kind === "social", 200_000);
    const work = bot.stack[0]!;
    const started = clock.now();
    await come(bot);
    await clockUntil(clock, () => bot.asked().length === 1, 20_000);
    assert.equal(bot.asked()[0]!.outcome, "interrupted");
    assert.ok(clock.now() - started < 20_000);
    if (!stays) return assert.equal(bot.stack.includes(work), false);
    // It stays and asks again once what came is over.
    await clockUntil(clock, () => bot.logs.filter((line) => line === "trading: talk with Theo to trade").length === 2, 400_000);
  }));

  test(`${name} during the ask to anyone after Theo's no: the no stands and the hint is used up`, onClock(async (clock, t) => {
    const board = boardOfTwo();
    const bot = await hintedWith(clock, t, { board, more: ["Bruno"] }, TAKE, answer, LATER);
    bot.chat.reply({ spoken_to: ["Ayla"], say: "Oh, all right.", route: "talk" }, GIST);
    readLine(bot, name);
    bot.next();
    await bot.talking();
    bot.talks.heard("Theo", "no, sorry", [], "chat");
    bot.talks.end("out_of_range");
    await clockUntil(clock, () => board.askFrom("Ayla") !== undefined, 120_000);
    const work = bot.stack[0]!;
    await come(bot);
    await clockUntil(clock, () => bot.asked().length > 0, 20_000);
    assert.deepEqual([bot.asked()[0]!.outcome, bot.asked()[0]!.detail], ["failed", REFUSED]);
    assert.equal(work.hint, null);
    assert.equal(board.askFrom("Ayla"), undefined, "off the board");
  }));
}
