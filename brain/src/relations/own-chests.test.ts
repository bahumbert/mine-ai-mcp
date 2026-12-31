// Trades that count on the bot's own chests (private ticket #27): what may be promised, what is said, and the fetch before the hand-over.
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import { privateContainers } from "../chest-facts.ts";
import type { HeldStock } from "../gathering/chest-stock.ts";
import type { TradeDecision } from "../mind.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { plotRow } from "../village/village-fixtures.test.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { checkTradeDecision } from "./checks.ts";
import { BREAD, IRON, look, onMockedClock, pair, tradeOf } from "./trade-pair-fixtures.test.ts";
import { handoffOutcome, runHandoff } from "./handoff.ts";
import { ownChestsLines, ownChestWith, readOwnStock, storedOf, withStored } from "./own-chests.ts";
import { TradeAsks, tradePlan } from "./trading.ts";
import type { ItemCount } from "./types.ts";

const chest = (x: number, items: readonly ItemCount[], over: { readonly placedBy?: string } = {}) => ({ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: items.length, items, ...over });
const row = (item: string, count: number, distance = 10): HeldStock => ({ x: distance, y: 64, z: 0, blockName: "chest", item, count, distance });

/** Ayla at 0 64 0 with Theo two blocks away; a withdraw puts what it asked in the bag, and a walk moves her. */
function atHome(containers: FakeRuntime["containers"], inventory: FakeRuntime["snapshot"]["inventory"] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.containers = containers;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory, players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, count);
  };
  return runtime;
}
const contextFor = (runtime: FakeRuntime, over: Partial<SkillContext> = {}): SkillContext => ({ runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "Ayla", ...over });
const inputs = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
const give = (count: number) => ({ kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count }] }) as const;
const due = { getBackMs: 60_000, stillDue: () => true };

test("a chest 64 blocks away is near, one 65 blocks away is far; another bot's is neither", async () => {
  const runtime = atHome([chest(64, [{ item: "oak_log", count: 5 }]), chest(65, [{ item: "coal", count: 7 }]), chest(3, [{ item: "diamond", count: 9 }], { placedBy: "Theo" })]);
  const stock = (await readOwnStock(runtime, "Ayla", runtime.snapshot))!;
  assert.deepEqual([stock.near.map((r) => r.item), stock.far.map((r) => r.item)], [["oak_log"], ["coal"]]);
});

test("a failed read of the chests is told apart from having none", async () => {
  const runtime = atHome([]);
  runtime.knownContainers = async () => { throw new Error("busy"); };
  assert.equal(await readOwnStock(runtime, "Ayla", runtime.snapshot), null);
});

test("a chest it placed in the village warehouse is no private stock: it can be neither promised nor spoken of", async () => {
  const runtime = atHome([chest(3, [{ item: "oak_log", count: 5 }]), chest(90, [{ item: "coal", count: 7 }])]);
  runtime.areas.push(plotRow(60, "warehouse", { x: 3, y: 64, z: 0 }, "Ayla", { village: true }), plotRow(61, "warehouse", { x: 90, y: 64, z: 0 }, "Ayla", { village: true }));
  assert.deepEqual(await readOwnStock(runtime, "Ayla", runtime.snapshot), { near: [], far: [] });
});

test("with the protected areas unread whole, no chest is sure to be none of a warehouse's: the read says nothing of the stock, and no chest is private", async () => {
  const runtime = atHome([chest(3, [{ item: "oak_log", count: 5 }])]);
  runtime.readProtectedRegions = async () => ({ values: [], complete: false });
  assert.equal(await readOwnStock(runtime, "Ayla", runtime.snapshot), null);
  assert.deepEqual(await privateContainers(runtime, "Ayla", runtime.snapshot.position, 64, "overworld"), []);
});

test("the lines say near chests count as carried and far ones cannot be promised", () => {
  const lines = ownChestsLines({ near: [row("oak_log", 5), row("oak_log", 4, 20)], far: [row("coal", 7, 300)] });
  assert.match(lines, /within 64 blocks hold, as you last saw them: 9 oak_log\. In a trade these count as carried/u);
  assert.match(lines, /farther away hold: 7 coal \(300 blocks away\)\. You can speak of these, but not promise them/u);
  assert.equal(ownChestsLines({ near: [], far: [] }), "");
});

test("stock is summed over chests, and the nearest one is named", () => {
  const rows = [row("oak_log", 5, 30), row("oak_log", 4, 20)];
  assert.equal(storedOf(rows, "oak_log"), 9);
  assert.equal(ownChestWith({ near: rows, far: [] }, "oak_log"), "in your own chest at 20 64 0");
  assert.equal(ownChestWith({ near: rows, far: [] }, "coal"), null);
  assert.deepEqual(withStored([{ name: "coal", count: 1 }], [row("oak_log", 5)]), [{ name: "coal", count: 1 }, { name: "oak_log", count: 5 }]);
});

const propose = (count: number): TradeDecision => ({ action: "propose", give: [{ item: "oak_log", count }], get: [{ item: "iron_ingot", count: 1 }], first: "me" });
const check = (count: number, stored: readonly HeldStock[], inventory: FakeRuntime["snapshot"]["inventory"] = [{ name: "oak_log", count: 2 }]) =>
  checkTradeDecision({ decision: propose(count), speaker: "Theo", snapshot: atHome([], inventory).snapshot, trades: [], maxOpenTrades: 3, reach: 32, agent: false, stored });

test("what the bag and the near chests hold together can be promised, one more cannot", () => {
  assert.equal(check(7, [row("oak_log", 5)]), null);
  assert.match(check(8, [row("oak_log", 5)]) ?? "", /you carry 2 oak_log and have 5 in your own chests near, not 8/u);
  assert.match(check(3, []) ?? "", /you carry 2 oak_log, not 3/u);
});

test("a give from the chest needs a free slot to fetch it into", () => {
  const filled = (slots: number) => Array.from({ length: slots }, () => ({ name: "dirt", count: 64 }));
  assert.equal(check(5, [row("oak_log", 5)], filled(35)), null, "one free slot, emptied again by the give");
  assert.match(check(5, [row("oak_log", 5)], filled(36)) ?? "", /no room in your inventory to fetch what you give from your chest: it needs 1 free slots and you have 0/u);
});

test("the chat's line of an offer counts my near chests as the check does: 5 pay it with the bag, 4 do not, far ones never", () => {
  const { ayla, board } = pair();
  board.post({ id: "o1", proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 1 }], get: [{ item: "oak_log", count: 7 }], first: "me", postedAt: Date.now() });
  const snapshot = { ...ayla.runtime.snapshot, inventory: [{ name: "oak_log", count: 2 }] };
  const block = (stock: Parameters<typeof ayla.relations.chatBlock>[3]) => ayla.relations.chatBlock("Theo", [], snapshot, stock).block;
  const paid = block({ near: [row("oak_log", 5)], far: [] });
  assert.match(paid, /7 oak_log/u);
  assert.doesNotMatch(paid, /cannot pay|not enough/u);
  const short = /7 oak_log \(you carry 2 and have 4 in your own chests near, not enough\).*You cannot pay this now\./u;
  assert.match(block({ near: [row("oak_log", 4)], far: [] }), short);
  assert.match(block({ near: [row("oak_log", 4)], far: [row("oak_log", 5, 300)] }), short);
});

test("an item it has in its own chest is not traded for, and can be offered to one who needs it", () => {
  const { snapshot } = atHome([]);
  const stock = { near: [row("oak_log", 5)], far: [] };
  const plan = (heard: Parameters<typeof tradePlan>[6]) => tradePlan("trade Theo for oak logs", [], ["Theo"], new TradeAsks(), snapshot, 0, heard);
  assert.deepEqual(plan({ inReach: ["Theo"], heard: [], stock }), { failed: "already have oak_log (in your own chest at 10 64 0: get_items takes it)" });
  assert.deepEqual(plan({ inReach: ["Theo"], heard: [{ partner: "Theo", item: "oak_log", carried: 5, saidAt: 0 }], stock }), { want: [], partner: "Theo", offer: ["oak_log"] });
  assert.deepEqual(plan({ inReach: ["Theo"], heard: [] }), { want: ["oak_log"], partner: "Theo" }, "no chest: asked for as before");
});

test("a give fetches what the bag lacks from its own chest, then hands it over", async () => {
  const runtime = atHome([chest(10, [{ item: "oak_log", count: 5 }])], [{ name: "oak_log", count: 2 }]);
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), give(6), undefined, due));
  assert.equal(ended.outcome, "done", ended.detail);
  assert.deepEqual(inputs(runtime, "use_container"), [{ operation: "withdraw", x: 10, y: 64, z: 0, items: [{ item_name: "oak_log", count: 4 }] }], "only what is short");
  assert.equal(inputs(runtime, "drop_item").length, 1);
  assert.deepEqual(inputs(runtime, "collect_block"), [], "nothing gathered");
});

for (const bag of [0, 3, 5]) {
  test(`5 of the 9 I have are promised to another and the bag holds ${bag}: a give of the other 4 fetches the rest from my chest, and is made`, async () => {
    const runtime = atHome([chest(10, [{ item: "oak_log", count: 9 - bag }])], bag === 0 ? [] : [{ name: "oak_log", count: bag }]);
    const owed = () => [{ partner: "Bruno", tradeId: "b", item: "oak_log", count: 5 }, { partner: "Theo", tradeId: "t", item: "oak_log", count: 4 }];
    const ended = handoffOutcome(await runHandoff(contextFor(runtime, { owed }), give(4), undefined, due));
    assert.equal(ended.outcome, "done", ended.detail);
    assert.deepEqual(inputs(runtime, "use_container").map((call) => call.items), [[{ item_name: "oak_log", count: 9 - bag }]]);
    assert.deepEqual(inputs(runtime, "collect_block"), [], "nothing gathered");
  });
}

test("a partner out of sight at the chest: it walks back to where it stood", async () => {
  const runtime = atHome([chest(60, [{ item: "oak_log", count: 5 }])]);
  const taken = runtime.succeedEffects.use_container!;
  const players = runtime.snapshot.players;
  runtime.succeedEffects.use_container = (input) => { taken(input); runtime.snapshot = { ...runtime.snapshot, position: { x: 60, y: 64, z: 0 }, players: [] }; };
  runtime.succeedEffects.navigate = () => { runtime.snapshot = { ...runtime.snapshot, players }; };
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), give(5), undefined, due));
  assert.equal(ended.outcome, "done", ended.detail);
  assert.match(JSON.stringify(inputs(runtime, "navigate")[0]), /"x":0,"y":64,"z":0/u);
});

test("another bot's chest and a chest too far are never opened for a give", async () => {
  for (const container of [chest(10, [{ item: "oak_log", count: 5 }], { placedBy: "Theo" }), chest(65, [{ item: "oak_log", count: 5 }])]) {
    const runtime = atHome([container]);
    runtime.failures.collect_block = "[NOT_FOUND] no oak_log within reach";
    const ended = handoffOutcome(await runHandoff(contextFor(runtime), give(5), undefined, due));
    assert.equal(ended.outcome, "items_gone");
    assert.deepEqual(inputs(runtime, "use_container"), []);
    assert.deepEqual(inputs(runtime, "drop_item"), []);
  }
});

test("a chest that turns out empty: the rest is fetched as before, and nothing is handed over when that fails too", async () => {
  const runtime = atHome([chest(10, [{ item: "oak_log", count: 5 }])]);
  runtime.failNext.use_container = { error: "[CONTAINER_TRANSFER_FAILED] Could not withdraw: the chest holds none now" };
  runtime.failures.collect_block = "[NOT_FOUND] no oak_log within reach";
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), give(5), undefined, due));
  assert.equal(ended.outcome, "items_gone");
  assert.ok(inputs(runtime, "collect_block").length > 0, "gathering was tried for the rest");
  assert.deepEqual(inputs(runtime, "drop_item"), []);
});

test("a stop during the chest walk ends the give with nothing handed over", async () => {
  const runtime = atHome([chest(10, [{ item: "oak_log", count: 5 }])]);
  const stop = new AbortController();
  runtime.succeedEffects.use_container = () => stop.abort();
  const result = await runHandoff(contextFor(runtime, { signal: stop.signal }), give(5), undefined, due);
  assert.equal(handoffOutcome(result).outcome, "dropped");
  assert.deepEqual(inputs(runtime, "drop_item"), []);
});

test("a get-back whose chest stop ends in a spent hold: no walk back and no gathering of the rest, the give is dropped as cut (no try counted) with the hold's words", async () => {
  const runtime = atHome([chest(10, [{ item: "oak_log", count: 5 }])]);
  runtime.failNext.use_container = { error: "[HOSTILE_CONTACT] hide response for pillager#121315 at 2722,72,-330 (25.6 blocks). [HOSTILE_SETTLED] hide ended with hidden at health 7: Hidden, but health is still 7: the 90-second hold ran out; the threat still prevents leaving cover." };
  runtime.snapshot = { ...runtime.snapshot, players: [] };
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), give(5), undefined, due));
  assert.equal(ended.outcome, "dropped", ended.detail);
  assert.equal(ended.cut, true, "the hold had the body: no failed try is counted");
  assert.match(ended.detail, /the threat still prevents leaving cover/u, "the hand-over's failure says what the hold said");
  assert.equal(inputs(runtime, "use_container").length, 1, "the held chest is walked to once");
  assert.deepEqual(inputs(runtime, "navigate"), [], "no walk back under the shooter");
  assert.deepEqual(inputs(runtime, "collect_block"), [], "the rest is not gathered into the same hold");
  assert.deepEqual(inputs(runtime, "drop_item"), []);
  // The bot stands at its chest after the hold: its next action finishes from there.
  const next = await runStep({ skill: "go_to", x: 0, z: 0 }, contextFor(runtime));
  assert.equal(next.status, "done", JSON.stringify(next));
});

/** Ayla, her bag empty, offered Theo the 5 bread that lie in her near chest (with 8 torches) for 5 iron. */
async function offeredFromChest(clock: FakeClock) {
  const t = pair({ view: 1_000 });
  t.ayla.runtime.snapshot = { ...t.ayla.runtime.snapshot, inventory: [] };
  t.ayla.runtime.containers = [chest(10, [...BREAD, { item: "torch", count: 8 }])];
  await t.ayla.relations.ownStock(t.ayla.runtime.snapshot);
  await look(t.ayla);
  await t.ayla.relations.trades.onDecision({ action: "propose", give: BREAD, get: IRON, first: "me" }, "Theo", t.ayla.runtime.snapshot);
  const theoAccepts = async (): Promise<string[]> => {
    await t.theo.relations.trades.onDecision({ action: "accept", give: IRON, get: BREAD, first: "them" }, "Ayla", t.theo.runtime.snapshot);
    await t.ayla.relations.trades.settled();
    await t.theo.relations.trades.settled();
    return [tradeOf(t.ayla).state, tradeOf(t.theo).state];
  };
  /** The agent's poll, and its tick over. */
  const poll = async (): Promise<void> => {
    t.ayla.relations.look(new Set(), new Set(), new AbortController().signal);
    await clock.advance(1);
    await t.ayla.relations.trades.settled();
  };
  return { ...t, theoAccepts, poll };
}

const ACCEPT_MY_OFFER: TradeDecision = { action: "accept", give: BREAD, get: IRON, first: "me" };

test("my standing offer stays payable once I walked beyond the near reach of its chest; a new promise does not count that chest", onMockedClock(async (clock) => {
  const t = await offeredFromChest(clock);
  t.move(t.ayla, 110);
  await t.ayla.relations.ownStock(t.ayla.runtime.snapshot);
  assert.equal(await t.ayla.relations.whyNoTrade(ACCEPT_MY_OFFER, "Theo", t.ayla.runtime.snapshot), null, "a yes to my own offer");
  assert.match(await t.ayla.relations.whyNoTrade({ action: "propose", give: [{ item: "torch", count: 8 }], get: IRON, first: "me" }, "Theo", t.ayla.runtime.snapshot) ?? "", /you carry 0 torch, not 8/u);
  assert.deepEqual(await t.theoAccepts(), ["agreed", "agreed"]);
}));

test("a chest read that fails leaves my stock as I last read it: my standing offer is accepted", onMockedClock(async (clock) => {
  const t = await offeredFromChest(clock);
  t.ayla.runtime.knownContainers = async () => { throw new Error("database is locked"); };
  assert.deepEqual((await t.ayla.relations.ownStock(t.ayla.runtime.snapshot)).near.map((stored) => stored.item), ["bread", "torch"]);
  assert.deepEqual(await t.theoAccepts(), ["agreed", "agreed"]);
}));

test("a read of the protected areas that fails leaves my stock as I last read it: my standing offer is accepted", onMockedClock(async (clock) => {
  const t = await offeredFromChest(clock);
  t.ayla.runtime.readProtectedRegions = async () => { throw new Error("database is locked"); };
  assert.deepEqual((await t.ayla.relations.ownStock(t.ayla.runtime.snapshot)).near.map((stored) => stored.item), ["bread", "torch"]);
  assert.deepEqual(await t.theoAccepts(), ["agreed", "agreed"]);
}));

test("a chest emptied since my offer is read again by the poll: the accept is not agreed", onMockedClock(async (clock) => {
  const t = await offeredFromChest(clock);
  t.ayla.runtime.containers = [chest(10, [])];
  await t.poll();
  assert.deepEqual(await t.theoAccepts(), ["cancelled", "cancelled"]);
  assert.match(tradeOf(t.ayla).note, /you carry 0 bread, not 5/u);
}));
