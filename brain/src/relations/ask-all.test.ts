// Tests of the ask to anyone: the line, the board entry while it waits, silence and an abort.
import assert from "node:assert/strict";
import test from "node:test";
import type { Body } from "../body.ts";
import type { HeldStock } from "../gathering/chest-stock.ts";
import type { Position } from "../runtime-client.ts";
import { onClock } from "../agent/agent-fixtures.test.ts";
import { LlmMind } from "../llm-mind.ts";
import { ModelQueue } from "../model-queue.ts";
import { controlledModel, FakeRuntime, scriptedMind, testPersona, tick, until } from "../testing.ts";
import { AgentRelations } from "./agent-relations.ts";
import { askAnyone, askLine, closeAsked } from "./ask-all.ts";
import { type BoardAsk, type BoardPeer, TradeBoard } from "./board.ts";
import type { RelationBook } from "./book.ts";
import type { TradeController } from "./controller.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { ToldPlaces } from "./places.ts";
import { TradeAsks } from "./trading.ts";

const WANT = ["iron_ingot"];
/** How every failure of an ask to anyone ends: what the goal tier can do about it. */
const NEXT = "get the items yourself, or ask again later";
const NOBODY = { status: "failed", detail: `nobody wants to trade iron_ingot now; ${NEXT}` };
/** An asker whose tests get no yes picks nothing: its trades are never touched. */
const NO_TRADES = { owed: () => [] } as unknown as TradeController;
const NO_BOOK = {} as RelationBook;

/** A row of a chest near the bot at 3 blocks: what it holds, as `ownStock` reads it. */
const chestRow = (item: string, count: number): HeldStock => ({ x: 3, y: 64, z: 0, blockName: "chest", item, count, distance: 3 });
/** A chest at `x` holding `items`, as the runtime's `knownContainers` answers it. */
const chestAt = (x: number, items: readonly { readonly item: string; readonly count: number }[]): FakeRuntime["containers"][number] => ({ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: items.length, items });

/** Ayla's ask for iron with 10 bread carried: the board, what was said and logged, and the ask's abort. */
function asking(on: { board?: TradeBoard; asker?: Awaited<ReturnType<typeof answering>>; dealt?: () => { status: "done"; detail: string } | null; near?: HeldStock[]; gate?: () => Promise<void> } = {}) {
  const runtime = on.asker?.runtime ?? new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 10 }, { name: "cobblestone", count: 64 }] };
  const board = on.board ?? new TradeBoard();
  const asks = new TradeAsks();
  const said: { line: string; place: Position }[] = [];
  const logs: string[] = [];
  const picked: string[] = [];
  const controller = new AbortController();
  const places = on.asker?.places ?? new ToldPlaces();
  const tiers = on.asker?.tiers ?? scriptedMind();
  const ask = () => askAnyone({
    runtime, signal: controller.signal, persona: testPersona(), board, asks, want: WANT, bill: ["cobblestone"],
    stored: async () => { await on.gate?.(); return on.near ?? []; },
    mind: tiers.mind, book: on.asker?.relations.book ?? NO_BOOK, trades: on.asker?.relations.trades ?? NO_TRADES,
    told: (name, place) => places.told(name, place), picked: (partner) => picked.push(partner),
    say: async (line, place) => { said.push({ line, place }); },
    log: (line) => logs.push(line), ...(on.dealt !== undefined && { dealt: on.dealt }),
  });
  return { runtime, board, asks, said, logs, picked, places, chat: tiers.chat, controller, ask };
}

test("a deal made meanwhile ends the ask with it: before the ask is said, or at the end of the time for answers", onClock(async (clock) => {
  const deal = { status: "done" as const, detail: "agreed with Theo" };
  const early = asking({ dealt: () => deal });
  assert.deepEqual(await clock.settle(early.ask(), 100_000), deal);
  assert.deepEqual([early.said, early.board.askFrom("Ayla")], [[], undefined], "never asked");

  let made: typeof deal | null = null;
  const late = asking({ dealt: () => made });
  const asked = late.ask();
  await clock.advance(1_000);
  made = deal;
  assert.deepEqual(await clock.settle(asked, 100_000), deal, "nobody said yes, yet the ask did not fail");
  assert.deepEqual([late.said.length, late.asks.toAnyone.has(WANT, clock.now())], [1, false], "nothing stamped");
}));

test("a deal made while the chests near are read ends the ask before it is said", onClock(async (clock) => {
  const deal = { status: "done" as const, detail: "agreed with Theo" };
  let made: typeof deal | null = null;
  let reading = false;
  let open = (): void => undefined;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const late = asking({ dealt: () => made, gate: () => { reading = true; return gate; } });
  const asked = late.ask();
  await clock.advance(1_000);
  assert.equal(reading, true, "the chests are being read");
  made = deal;
  open();
  assert.deepEqual(await clock.settle(asked, 100_000), deal);
  assert.deepEqual([late.said, late.board.askFrom("Ayla")], [[], undefined], "nothing is said nor posted");
}));

test("the ask's offer counts the chests near: goods held only in a chest are offered", onClock(async (clock) => {
  const { board, ask } = asking({ near: [chestRow("coal", 7)] });
  const done = ask();
  await clock.advance(1_000);
  assert.deepEqual(board.askFrom("Ayla")?.offer, [{ item: "bread", count: 10 }, { item: "coal", count: 7 }]);
  await clock.settle(done, 100_000);
}));

test("with nothing to give, the ask's line says nothing of giving", () => {
  assert.equal(askLine(["iron_ingot"], []), "Does anyone want to trade? I need iron_ingot.");
});

test("the ask is said with its place and is on the board for 90 s; with no yes it fails, leaves the board and stamps the items", onClock(async (clock) => {
  const { runtime, board, asks, said, logs, ask } = asking();
  let result: unknown;
  const done = ask().then((ended) => { result = ended; });
  await clock.advance(89_000);
  assert.equal(result, undefined, "still waiting");
  const posted = board.askFrom("ayla");
  assert.deepEqual([posted?.from, posted?.want, posted?.offer, posted?.place], ["Ayla", WANT, [{ item: "bread", count: 10 }], runtime.snapshot.position], "the bill's cobblestone is not offered");
  assert.deepEqual(said, [{ line: "Does anyone want to trade? I need iron_ingot; I can give 10 bread.", place: runtime.snapshot.position }]);
  assert.ok(logs.includes("trade: ask anyone iron_ingot"), String(logs));
  assert.equal(asks.toAnyone.has(WANT, clock.now()), false, "no stamp while it waits");
  await clock.advance(1_000);
  await done;
  assert.deepEqual(result, NOBODY);
  assert.equal(board.askFrom("Ayla"), undefined);
  assert.equal(asks.toAnyone.has(WANT, clock.now()), true);
  assert.equal(asks.toAnyone.has(["coal"], clock.now()), false, "a stamp per item set");
  assert.equal(asks.toAnyone.has(WANT, clock.now() + 10 * 60_000), true);
  assert.equal(asks.toAnyone.has(WANT, clock.now() + 10 * 60_000 + 1), false, "forgotten after 10 minutes");
  assert.equal(asks.refused.refusedAnything("Theo", clock.now()), false);
}));

test("an abort, while the status is read or mid-wait, leaves no ask on the board, no stamp and no timer; said only mid-wait", onClock(async (clock) => {
  for (const during of ["the status read", "the wait"] as const) {
    const { runtime, board, asks, said, controller, ask } = asking();
    const held = during === "the status read" ? runtime.holdNextStatus() : undefined;
    const done = ask();
    if (held !== undefined) await held.started;
    else {
      await clock.advance(20_000);
      assert.notEqual(board.askFrom("Ayla"), undefined);
    }
    controller.abort();
    held?.release();
    assert.deepEqual(await clock.settle(done, 100), { status: "stopped" }, during);
    assert.deepEqual([said.length, board.askFrom("Ayla"), asks.toAnyone.has(WANT, clock.now())], [held === undefined ? 1 : 0, undefined, false], during);
    assert.equal(clock.pendingGlobalTimers(), 0, during);
  }
}));

// Who may answer, and the yes (Task 15b): each bot reads the board's ask with its own record and bag.

const ASKED: BoardAsk = { from: "Ayla", want: WANT, offer: [{ item: "bread", count: 10 }], place: { x: 30, y: 64, z: 0 } };
const YES = { yes: true, give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "bread", count: 10 }] };
const IRON = [{ name: "iron_ingot", count: 5 }, { name: "bread", count: 1 }];

/** A board with Ayla on it (the asker, who takes proposals) and her ask open. */
function askedBoard(): TradeBoard {
  const board = new TradeBoard();
  board.join("Ayla", {} as BoardPeer);
  board.postAsk(ASKED);
  return board;
}

/** A bot of that board that may answer: it carries `inventory` 30 blocks from Ayla and, unless `knows` is false, has talked with her. */
async function answering(board: TradeBoard, name: string, inventory: { name: string; count: number }[], o: { knows?: boolean; lacks?: string[]; open?: boolean; onTrade?: () => void; near?: { username: string; position: Position | null }[]; mind?: LlmMind; logs?: string[]; chests?: FakeRuntime["containers"] } = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory, position: { x: 0, y: 64, z: 0 }, players: o.near ?? [{ username: "Ayla", position: { x: 30, y: 64, z: 0 } }] };
  runtime.containers = o.chests ?? [];
  const tiers = scriptedMind();
  const places = new ToldPlaces();
  const said: { line: string; place: Position }[] = [];
  const logs: string[] = o.logs ?? [];
  const scores: string[] = [];
  const relations = new AgentRelations({
    persona: testPersona({ id: name, username: name }), mind: o.mind ?? tiers.mind, runtime, body: { act: async () => ({ status: "succeeded" }) } as unknown as Body,
    takeHandoff: () => undefined, isAgent: (other) => other !== name, lacks: () => o.lacks ?? [], shortOfObjective: () => o.lacks ?? [], log: (line) => logs.push(line),
    journal: (event) => { if (event.kind === "relation") scores.push(event.event); else o.onTrade?.(); },
    hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, board,
    told: (other) => places.of(other), tellPlace: (other, at) => places.told(other, at), say: async (line, place) => { said.push({ line, place }); },
  });
  if (o.knows ?? true) await relations.book.update("Ayla", (r) => ({ ...r, talkedAt: Date.now() }));
  const controller = new AbortController();
  const answer = () => relations.answerAsks(controller.signal, () => o.open ?? true);
  const trade = () => relations.book.get("Ayla")?.trades.at(-1);
  const prompt = () => tiers.chat.requests[0]?.map((turn) => turn.content).join("\n") ?? "";
  return { relations, runtime, tiers, chat: tiers.chat, places, said, logs, scores, answer, trade, prompt };
}

test("only a bot that knows the asker, trades, and holds a wanted item or lacks an offered one makes a model call", async () => {
  const board = askedBoard();
  const holder = await answering(board, "Theo", IRON);
  const stranger = await answering(board, "Bruno", IRON, { knows: false });
  const neither = await answering(board, "Vex", [{ name: "bread", count: 1 }]);
  const lacksOffer = await answering(board, "Finn", [{ name: "cobblestone", count: 1 }]);
  const closed = await answering(board, "Mira", IRON, { open: false });
  const bots = [holder, stranger, neither, lacksOffer, closed];
  holder.chat.reply({ yes: false });
  lacksOffer.chat.reply({ yes: false });
  await Promise.all(bots.map((bot) => bot.answer()));
  assert.deepEqual(bots.map((bot) => bot.chat.requests.length), [1, 0, 0, 1, 0]);
});

test("a yes is a proposal to the asker on the board with its place, said aloud naming nobody; each side's place is told", async () => {
  const board = askedBoard();
  const theo = await answering(board, "Theo", IRON);
  theo.chat.reply(YES);
  await theo.answer();
  const offer = board.offerFrom("Theo", "Ayla");
  assert.deepEqual([offer?.give, offer?.get, offer?.first, offer?.place], [YES.give, YES.get, "me", theo.runtime.snapshot.position]);
  assert.deepEqual(theo.said, [{ line: "I can: 3 iron_ingot for 10 bread.", place: theo.runtime.snapshot.position }]);
  assert.deepEqual(theo.places.of("Ayla"), ASKED.place);
  assert.equal(theo.trade()?.state, "proposed");
  assert.ok(theo.logs.includes("trade: yes to Ayla"), theo.logs.join("\n"));
  for (const part of ["Answer yes only if you want this trade", "Ayla asks everyone: I need iron_ingot; I can give 10 bread.", "Ayla is 30 blocks away.", "Inventory: 5 iron_ingot, 1 bread", "You and Ayla:"]) {
    assert.ok(theo.prompt().includes(part), `${part}\n${theo.prompt()}`);
  }
  assert.doesNotMatch(theo.prompt(), /lacks:/u);
  await theo.answer();
  assert.equal(theo.chat.requests.length, 1, "an ask is answered once");
});

test("a wanted item the running objective is short of is not held for the ask: no call unless an offered item is lacked", async () => {
  const carriesOffer = await answering(askedBoard(), "Theo", IRON, { lacks: ["iron_ingot"] });
  await carriesOffer.answer();
  assert.equal(carriesOffer.chat.requests.length, 0, "it has bread, and its iron is its own");
  const theo = await answering(askedBoard(), "Theo", [{ name: "iron_ingot", count: 5 }], { lacks: ["iron_ingot"] });
  theo.chat.reply({ yes: false });
  await theo.answer();
  assert.ok(theo.prompt().includes("Your current objective lacks: iron_ingot."), theo.prompt());
});

/** Theo, who knows Ayla, owes `count` of his iron to Bruno. */
async function owing(board: TradeBoard, inventory: { name: string; count: number }[], count: number) {
  const theo = await answering(board, "Theo", inventory);
  const deal = { action: "accept" as const, give: [{ item: "iron_ingot", count }], get: [{ item: "coal", count: 1 }], first: "them" as const };
  await theo.relations.trades.onDecision(deal, "Bruno", { ...theo.runtime.snapshot, players: [{ username: "Bruno", position: { x: 1, y: 64, z: 0 } }] });
  return theo;
}

test("an asked bot answers from its free bag: owed iron makes no call, and what is left is all the model reads", async () => {
  const all = await owing(askedBoard(), IRON, 5);
  await all.answer();
  assert.equal(all.chat.requests.length, 0, "all five are Bruno's");
  const some = await owing(askedBoard(), IRON, 2);
  some.chat.reply({ yes: false });
  await some.answer();
  assert.ok(some.prompt().includes("Inventory: 3 iron_ingot, 1 bread"), some.prompt());
});

test("an ask is answered from the bag and the chests near: a wanted item held only in a chest is asked for, and its yes is posted", async () => {
  const board = askedBoard();
  // Bread for the offer, so only the chest's iron can make the call (the offer's lack would make it alone).
  const theo = await answering(board, "Theo", [{ name: "bread", count: 1 }], { chests: [chestAt(3, [{ item: "iron_ingot", count: 5 }])] });
  theo.chat.reply(YES);
  await theo.answer();
  assert.deepEqual([theo.chat.requests.length, board.offerFrom("Theo", "Ayla")?.give], [1, YES.give], "base: 0 requests");
  assert.ok(theo.prompt().includes("In your own chests near: 5 iron_ingot."), theo.prompt());
});

test("an ask with no wanted item in the bag or the chests, and no offered item missing, is not asked: bread in a chest counts as carried", async () => {
  const theo = await answering(askedBoard(), "Theo", [], { chests: [chestAt(3, [{ item: "bread", count: 1 }])] });
  await theo.answer();
  assert.equal(theo.chat.requests.length, 0, "base: 1 request, for the offer's bread it lacks in its bag");
});

test("a chest item that an agreed trade owes is not free for an ask: a yes that gives it is dropped as the trade checks say", async () => {
  const board = askedBoard();
  const theo = await answering(board, "Theo", [{ name: "iron_ingot", count: 2 }, { name: "bread", count: 1 }], { chests: [chestAt(3, [{ item: "iron_ingot", count: 5 }])] });
  await theo.relations.ownStock(theo.runtime.snapshot);
  const owed = { action: "accept" as const, give: [{ item: "iron_ingot", count: 5 }], get: [{ item: "coal", count: 1 }], first: "them" as const };
  await theo.relations.trades.onDecision(owed, "Bruno", { ...theo.runtime.snapshot, players: [{ username: "Bruno", position: { x: 1, y: 64, z: 0 } }] });
  theo.chat.reply({ ...YES, give: [{ item: "iron_ingot", count: 3 }] });
  await theo.answer();
  // Five owed to Bruno: the bag's 2 and 3 of the chest's 5 are his, so 2 chest iron are free (wanted, so asked). Base: 0 requests.
  assert.equal(theo.chat.requests.length, 1, "the 2 free chest iron are wanted: asked");
  assert.ok(theo.prompt().includes("In your own chests near: 2 iron_ingot."), theo.prompt());
  assert.equal(board.offerFrom("Theo", "Ayla"), undefined);
  assert.ok(theo.logs.includes("trade: yes to Ayla dropped: you carry 2 iron_ingot and have 5 in your own chests near, 5 of them promised in other trades, not 3"), theo.logs.join("\n"));
});

test("with all of a chest's iron owed to another trade nothing is free for the ask: not asked", async () => {
  const theo = await answering(askedBoard(), "Theo", [{ name: "iron_ingot", count: 2 }, { name: "bread", count: 1 }], { chests: [chestAt(3, [{ item: "iron_ingot", count: 5 }])] });
  await theo.relations.ownStock(theo.runtime.snapshot);
  const owed = { action: "accept" as const, give: [{ item: "iron_ingot", count: 7 }], get: [{ item: "coal", count: 1 }], first: "them" as const };
  await theo.relations.trades.onDecision(owed, "Bruno", { ...theo.runtime.snapshot, players: [{ username: "Bruno", position: { x: 1, y: 64, z: 0 } }] });
  await theo.answer();
  assert.equal(theo.chat.requests.length, 0, "7 owed, 2 carried and 5 in chests: none is free");
});

test("an answer to an ask that is over does not take the bot chat slot, and is no failed answer", async () => {
  const queue = new ModelQueue({ slots: 3, chatSlots: 1, file: null });
  const server = controlledModel();
  const tiers = scriptedMind();
  const mind = new LlmMind({ chat: queue.track(server.model, "theo"), action: tiers.action, planner: tiers.planner });
  void queue.track(server.model, "ada").complete([], new AbortController().signal, { lane: "chat", priority: 2 });
  const board = askedBoard();
  const logs: string[] = [];
  const theo = await answering(board, "Theo", IRON, { mind, logs });
  const answered = theo.answer();
  await until(() => queue.waiting() === 1);
  board.withdrawAsk("Ayla");
  await answered;
  server.settle(0);
  for (let i = 0; i < 5; i += 1) await tick();
  assert.equal(server.calls(), 1, "the ask is over: no model call is made for it");
  assert.deepEqual(logs.filter((line) => line.startsWith("could not answer")), []);
});

test("a no says nothing, and terms the trade checks refuse are dropped with nothing said", async () => {
  const cases = [
    { reply: { yes: false }, dropped: undefined },
    { reply: { ...YES, give: [{ item: "iron_ingot", count: 9 }] }, dropped: "trade: yes to Ayla dropped: you carry 5 iron_ingot, not 9" },
    { reply: { yes: true, give: [], get: [] }, dropped: "trade: yes to Ayla dropped: it names no item" },
  ];
  for (const { reply, dropped } of cases) {
    const board = askedBoard();
    const theo = await answering(board, "Theo", IRON);
    theo.chat.reply(reply);
    await theo.answer();
    assert.deepEqual([theo.said, board.offerFrom("Theo", "Ayla"), theo.trade()], [[], undefined, undefined], JSON.stringify(reply));
    if (dropped !== undefined) assert.ok(theo.logs.includes(dropped), theo.logs.join("\n"));
  }
});

test("a yes that comes after the ask is over is ignored, and one that crosses its end while it is written is taken back", async () => {
  const board = askedBoard();
  const late = await answering(board, "Theo", IRON);
  late.chat.reply(YES);
  const release = late.chat.hold();
  const answered = late.answer();
  await until(() => late.chat.requests.length === 1);
  board.withdrawAsk("Ayla");
  release();
  await answered;
  assert.deepEqual([late.said, board.offerFrom("Theo", "Ayla"), late.trade()], [[], undefined, undefined]);

  const crossed = askedBoard();
  const theo = await answering(crossed, "Theo", IRON, { onTrade: () => crossed.withdrawAsk("Ayla") });
  theo.chat.reply(YES);
  await theo.answer();
  await theo.relations.trades.settled();
  assert.deepEqual([theo.said, crossed.offerFrom("Theo", "Ayla"), theo.trade()?.state], [[], undefined, "cancelled"]);
});

test("the answerer chooses who gives first, and may give nothing", async () => {
  const cases = [
    { reply: { ...YES, first: "them" }, first: "them", line: "I can: 3 iron_ingot for 10 bread." },
    { reply: { yes: true, give: [], get: [{ item: "bread", count: 2 }] }, first: "them", line: "I can: nothing for 2 bread." },
  ];
  for (const { reply, first, line } of cases) {
    const board = askedBoard();
    const theo = await answering(board, "Theo", IRON);
    theo.chat.reply(reply);
    await theo.answer();
    assert.deepEqual([board.offerFrom("Theo", "Ayla")?.first, theo.said.map((said) => said.line)], [first, [line]]);
  }
});

test("a bot with a trade or an offer already open with the asker is not asked", async () => {
  for (const open of ["mine", "theirs"] as const) {
    const board = askedBoard();
    const theo = await answering(board, "Theo", IRON);
    if (open === "mine") await theo.relations.trades.onDecision({ action: "propose", give: [{ item: "iron_ingot", count: 1 }], get: [{ item: "bread", count: 1 }], first: "me" }, "Ayla", theo.runtime.snapshot);
    else board.post({ id: "Ayla-Theo-1", proposer: "Ayla", partner: "Theo", give: [{ item: "bread", count: 1 }], get: [{ item: "iron_ingot", count: 1 }], first: "me", postedAt: 1 });
    await theo.answer();
    assert.equal(theo.chat.requests.length, 0, open);
  }
});

test("a proposal made to the asker while the answer was thought about stands: the yes is dropped", async () => {
  const board = askedBoard();
  const theo = await answering(board, "Theo", IRON);
  theo.chat.reply(YES);
  const release = theo.chat.hold();
  const answered = theo.answer();
  await until(() => theo.chat.requests.length === 1);
  await theo.relations.trades.onDecision({ action: "propose", give: [{ item: "iron_ingot", count: 1 }], get: [{ item: "bread", count: 1 }], first: "me" }, "Ayla", theo.runtime.snapshot);
  release();
  await answered;
  assert.deepEqual([board.offerFrom("Theo", "Ayla")?.give, theo.said], [[{ item: "iron_ingot", count: 1 }], []]);
});

test("an ask that leaves one bot out makes no model call for it", async () => {
  const board = askedBoard();
  board.postAsk({ ...ASKED, except: "theo" });
  const theo = await answering(board, "Theo", IRON);
  theo.chat.reply(YES);
  await theo.answer();
  assert.deepEqual([theo.chat.requests.length, board.offerFrom("Theo", "Ayla")], [0, undefined]);
});

test("closing what stood open with a bot turns its offer down and takes mine back, no score moved; an agreed trade stands", async () => {
  const board = new TradeBoard();
  const ayla = await answering(board, "Ayla", [{ name: "bread", count: 10 }], { knows: false, near: THEY });
  const theo = await answering(board, "Theo", IRON);
  const declined: string[] = [];
  board.join("Bruno", { offerDeclined: async (id: string) => { declined.push(id); } } as unknown as BoardPeer);
  const snapshot = await ayla.runtime.status();
  const deal = { action: "propose" as const, give: [{ item: "bread", count: 2 }], get: [{ item: "iron_ingot", count: 1 }], first: "me" as const };
  const mine = (await ayla.relations.trades.onDecision(deal, "Theo", snapshot))!;
  board.post({ id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "bread", count: 10 }], first: "me", postedAt: Date.now() });
  await closeAsked({ board, trades: ayla.relations.trades }, "Ayla", "Theo", snapshot);
  assert.deepEqual([board.offersTo("Ayla"), board.offerFrom("Ayla", "Theo"), ayla.relations.book.trades().map((trade) => [trade.id, trade.state])], [[], undefined, [[mine, "cancelled"]]]);
  await ayla.relations.book.update("Bruno", (record) => ({ ...record, trades: [{ ...ayla.relations.book.trades()[0]!, id: "agreed-1", partner: "Bruno", state: "agreed" as const, agreedAt: Date.now() }] }));
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "coal", count: 1 }], get: [{ item: "bread", count: 1 }], first: "me", postedAt: Date.now() });
  await closeAsked({ board, trades: ayla.relations.trades }, "Ayla", "Bruno", snapshot);
  await ayla.relations.trades.settled();
  assert.deepEqual([ayla.relations.book.trades().find((trade) => trade.partner === "Bruno")?.state, declined, ayla.scores, theo.scores], ["agreed", ["Bruno-Ayla-1"], [], []]);
});

test("an ask that ends takes every yes to it off the board: the proposals are cancelled and no score moves", onClock(async (clock) => {
  const { board, controller, ask } = asking();
  board.join("Ayla", {} as BoardPeer);
  const done = ask();
  await clock.advance(1_000);
  const theo = await answering(board, "Theo", IRON);
  theo.chat.reply(YES);
  await clock.settle(theo.answer(), 100);
  assert.deepEqual(board.offersTo("Ayla").map((offer) => offer.proposer), ["Theo"]);
  controller.abort();
  await clock.settle(done, 100);
  await theo.relations.trades.settled();
  assert.deepEqual([board.offersTo("Ayla"), theo.trade()?.state, theo.scores], [[], "cancelled", []]);
}));

// Two deals on the same items (review 2026-12-24 level6-fixes s4 B1).

/** Theo with 5 iron has said yes to Ayla's ask and to Bruno's, each giving all 5 for what the asker offers. */
async function yesToTwo() {
  const board = new TradeBoard();
  const near = ["Ayla", "Bruno", "Theo"].map((username, x) => ({ username, position: { x: x + 1, y: 64, z: 0 } }));
  const ayla = await answering(board, "Ayla", [{ name: "bread", count: 10 }], { knows: false, near });
  const bruno = await answering(board, "Bruno", [{ name: "coal", count: 10 }], { knows: false, near });
  const theo = await answering(board, "Theo", [{ name: "iron_ingot", count: 5 }], { near });
  await theo.relations.book.update("Bruno", (r) => ({ ...r, talkedAt: Date.now() }));
  board.postAsk({ from: "Ayla", want: WANT, offer: [{ item: "bread", count: 10 }], place: near[0]!.position });
  board.postAsk({ from: "Bruno", want: WANT, offer: [{ item: "coal", count: 10 }], place: near[1]!.position });
  const give = [{ item: "iron_ingot", count: 5 }];
  theo.chat.reply({ yes: true, give, get: [{ item: "bread", count: 10 }], first: "them" }, { yes: true, give, get: [{ item: "coal", count: 10 }], first: "them" });
  await theo.answer();
  /** `asker` takes Theo's yes, as its pick does. */
  const accept = async (asker: typeof ayla, name: string) => {
    const yes = board.offerFrom("Theo", name)!;
    await asker.relations.trades.onDecision({ action: "accept", give: [...yes.get], get: [...yes.give], first: "me" }, "Theo", asker.runtime.snapshot, { heardAt: Date.now(), seenOfferId: yes.id });
  };
  return { board, ayla, bruno, theo, accept };
}

test("a yes to two asks with the same items: the first deal taken is agreed, the other yes is taken back", async () => {
  const { board, theo, ayla, accept } = await yesToTwo();
  await accept(ayla, "Ayla");
  await theo.relations.trades.settled();
  assert.deepEqual(theo.relations.book.trades().map((t) => [t.partner, t.state]).sort(), [["Ayla", "agreed"], ["Bruno", "cancelled"]]);
  assert.equal(board.offerFrom("Theo", "Bruno"), undefined, "Bruno's pick finds no yes to pay for");
  assert.deepEqual([theo.scores, theo.relations.trades.owed().map((o) => [o.partner, o.count])], [[], [["Ayla", 5]]]);
});

test("both yeses taken at once: the second asker is told its deal is over before it pays", async () => {
  const { theo, ayla, bruno, accept } = await yesToTwo();
  await Promise.all([accept(ayla, "Ayla"), accept(bruno, "Bruno")]);
  for (let pass = 0; pass < 2; pass += 1) for (const bot of [theo, ayla, bruno]) await bot.relations.trades.settled();
  const states = [ayla, bruno].map((asker) => asker.relations.book.trades().map((t) => [t.state, t.note]));
  assert.deepEqual(states, [[["agreed", ""]], [["cancelled", "Theo cancelled"]]]);
  assert.deepEqual([ayla.scores, bruno.scores, theo.scores], [[], [], []]);
});

// The asker's pick (Task 15c): after 90 s, one call over the yeses.

const THEY = [{ username: "Theo", position: { x: 30, y: 64, z: 0 } }, { username: "Bruno", position: { x: 20, y: 64, z: 0 } }];

/** Ayla asking with her own relations, and Theo and Bruno, both acquaintances of hers holding iron. */
async function askedByAll(clock: FakeClock) {
  const board = new TradeBoard();
  const ayla = await answering(board, "Ayla", [], { knows: false, near: THEY });
  const asker = asking({ board, asker: ayla });
  const theo = await answering(board, "Theo", IRON);
  const bruno = await answering(board, "Bruno", IRON);
  const result = asker.ask();
  await clock.advance(1_000);
  /** `bot` says yes, giving `count` iron for 10 bread. */
  const yes = async (bot: Awaited<ReturnType<typeof answering>>, count = 3) => {
    bot.chat.reply({ ...YES, give: [{ item: "iron_ingot", count }] });
    await clock.settle(bot.answer(), 100);
  };
  const states = () => [theo.trade()?.state, bruno.trade()?.state];
  const agreed = () => ayla.relations.book.trades().filter((trade) => trade.state === "agreed");
  return { board, ayla, asker, theo, bruno, result, yes, states, agreed };
}

test("two yeses: one call picks, one trade is agreed with the other's cancelled and no score moved", onClock(async (clock) => {
  const { board, asker, theo, bruno, result, yes, states, agreed } = await askedByAll(clock);
  await yes(theo);
  await clock.advance(5_000);
  await yes(bruno, 4);
  asker.chat.reply({ pick: "Theo" });
  await clock.advance(84_000);
  assert.deepEqual(await clock.settle(result, 100), { status: "done", detail: "agreed with Theo: 10 bread for 3 iron_ingot" });
  await clock.settle(Promise.all([theo.relations.trades.settled(), bruno.relations.trades.settled()]), 100);
  assert.equal(asker.chat.requests.length, 1);
  const prompt = asker.chat.requests[0]!.map((turn) => turn.content).join("\n");
  for (const part of ["You asked for: iron_ingot.", "Theo: they give 3 iron_ingot, you give 10 bread (you carry 10), they first","Bruno: they give 4 iron_ingot", "You have not dealt with Theo before", "Theo is 30 blocks away.", "Bruno is 20 blocks away."]) {
    assert.ok(prompt.includes(part), `${part}\n${prompt}`);
  }
  assert.doesNotMatch(prompt, /"trade"/u);
  assert.deepEqual([asker.picked, agreed().map((trade) => trade.partner), states()], [["Theo"], ["Theo"], ["agreed", "cancelled"]]);
  assert.deepEqual([board.offersTo("Ayla"), theo.scores, bruno.scores], [[], [], []]);
}));

test("no offer picked, or a picked one I cannot pay: none is agreed, every yes is taken back, and the items are stamped", onClock(async (clock) => {
  const cases = [
    { pick: "", get: 10, detail: `took none of the trades offered for iron_ingot; ${NEXT}` },
    // No word of a counter-offer: the goal tier cannot make one.
    { pick: "Theo", get: 11, detail: `could not take Theo's trade: you carry 10 bread, not 11; ${NEXT}` },
  ];
  for (const { pick, get, detail } of cases) {
    const { board, asker, theo, result, agreed } = await askedByAll(clock);
    theo.chat.reply({ ...YES, get: [{ item: "bread", count: get }] });
    await clock.settle(theo.answer(), 100);
    asker.chat.reply({ pick });
    await clock.advance(89_000);
    assert.deepEqual(await clock.settle(result, 100), { status: "failed", detail }, pick);
    await clock.settle(theo.relations.trades.settled(), 100);
    assert.deepEqual([agreed(), board.offersTo("Ayla"), theo.trade()?.state, asker.picked], [[], [], "cancelled", []], pick);
    assert.equal(asker.asks.toAnyone.has(WANT, clock.now()), true, pick);
  }
}));

test("a yes that comes after the 90 s, while the asker picks, is ignored", onClock(async (clock) => {
  const { asker, theo, bruno, result, yes } = await askedByAll(clock);
  await yes(theo);
  bruno.chat.reply(YES);
  const late = bruno.chat.hold();
  const answered = bruno.answer();
  asker.chat.reply({ pick: "Theo" });
  const pick = asker.chat.hold();
  await clock.advance(89_000);
  assert.equal(asker.chat.requests.length, 1, "picking");
  late();
  await clock.settle(answered, 100);
  assert.equal(bruno.trade(), undefined);
  pick();
  await clock.settle(result, 100);
  assert.doesNotMatch(asker.chat.requests[0]!.map((turn) => turn.content).join("\n"), /Bruno/u);
}));

test("a yes is answered by the pick alone: a talk with its bot shows no offer, and a talk's reply leaves it", onClock(async (clock) => {
  const { board, ayla, asker, theo, result, yes, agreed } = await askedByAll(clock);
  await yes(theo);
  const shown = ayla.relations.chatBlock("Theo", [], ayla.runtime.snapshot);
  assert.doesNotMatch(shown.block, /has offered you a trade/u);
  assert.equal(shown.seenOfferId, undefined);
  const terms = { give: [{ item: "bread", count: 10 }], get: [{ item: "iron_ingot", count: 3 }], first: "them" as const };
  for (const action of ["accept", "decline", "cancel", "propose"] as const) {
    assert.equal(await clock.settle(ayla.relations.trades.onDecision({ action, ...terms }, "Theo", ayla.runtime.snapshot, { heardAt: Date.now() }), 100), null, action);
  }
  assert.deepEqual([board.offerFrom("Theo", "Ayla")?.proposer, ayla.relations.book.trades()], ["Theo", []]);
  asker.chat.reply({ pick: "Theo" });
  await clock.advance(89_000);
  assert.equal((await clock.settle(result, 100)).status, "done");
  assert.deepEqual(agreed().map((trade) => trade.partner), ["Theo"]);
}));

test("a picked bot that took its yes back: nothing is agreed", onClock(async (clock) => {
  const { board, asker, theo, result, yes, agreed } = await askedByAll(clock);
  await yes(theo);
  asker.chat.reply({ pick: "Theo" });
  const pick = asker.chat.hold();
  await clock.advance(89_000);
  board.withdraw(board.offerFrom("Theo", "Ayla")!.id);
  pick();
  assert.deepEqual(await clock.settle(result, 100), { status: "failed", detail: `took none of the trades offered for iron_ingot; ${NEXT}` });
  assert.deepEqual(agreed(), []);
}));

test("the picked name is read in any case; a name that offered nothing is sent back, and a second one picks none", async () => {
  const offers = [{ name: "Theo", line: "they give 3 iron_ingot, you give 10 bread", opinion: "You have not dealt with Theo before", where: "Theo is 30 blocks away." }];
  const cases = [
    { replies: [{ pick: "theo" }], pick: "Theo", requests: 1 },
    { replies: [{ pick: "Vex" }, { pick: "Vex" }], pick: "", requests: 2 },
  ];
  for (const { replies, pick, requests } of cases) {
    const tiers = scriptedMind();
    tiers.chat.reply(...replies);
    const answer = await tiers.mind.pickOffer({ persona: testPersona(), want: WANT, offers }, new AbortController().signal);
    assert.deepEqual([answer, tiers.chat.requests.length], [{ pick }, requests], JSON.stringify(replies));
    if (requests === 2) assert.match(JSON.stringify(tiers.chat.requests[1]), /pick one of Theo, or \\"\\" for none/u);
  }
});

test("an order during the pick: nothing is accepted", onClock(async (clock) => {
  const { board, asker, theo, result, yes, agreed } = await askedByAll(clock);
  await yes(theo);
  asker.chat.reply({ pick: "Theo" });
  const pick = asker.chat.hold();
  await clock.advance(89_000);
  asker.controller.abort();
  pick();
  assert.deepEqual(await clock.settle(result, 100), { status: "stopped" });
  await clock.settle(theo.relations.trades.settled(), 100);
  assert.deepEqual([agreed(), board.offersTo("Ayla"), theo.trade()?.state], [[], [], "cancelled"]);
}));

test("a yes from a bot out of view, then a 38 s pick: the deal is agreed, with its place", onClock(async (clock) => {
  const { asker, ayla, theo, result, yes, agreed } = await askedByAll(clock);
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, players: [{ username: "Theo", position: null }] };
  await clock.advance(19_000);
  await yes(theo);
  asker.chat.reply({ pick: "Theo" });
  const pick = asker.chat.hold();
  await clock.advance(70_000);
  await clock.advance(38_000);
  pick();
  assert.equal((await clock.settle(result, 100)).status, "done");
  assert.deepEqual([agreed().map((trade) => trade.partner), asker.places.of("Theo")], [["Theo"], theo.runtime.snapshot.position]);
}));
