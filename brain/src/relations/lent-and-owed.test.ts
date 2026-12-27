// What is promised in a trade is not lent from my chests, and what I lent is not promised: one count of what is free.
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { AgentRelations } from "./agent-relations.ts";
import { TradeBoard } from "./board.ts";
import { ChestBoard, leftToTake } from "./chest-board.ts";
import type { ItemCount } from "./types.ts";

const iron = (count: number): ItemCount => ({ item: "iron_ingot", count });
const coal = [{ item: "coal", count: 5 }];

/** Ayla with `held` iron ingots in her chest, Theo who may borrow them, and Dirk who trades 5 coal for them. */
async function village(held: number) {
  const trades = new TradeBoard();
  const loans = new ChestBoard({ requestAnswerMinutes: 2 });
  const lines: string[] = [];
  const character = (name: string, partner: string, bag: ItemCount[]) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory: bag.map(({ item, count }) => ({ name: item, count })), players: [{ username: partner, position: { x: 2, y: 64, z: 0 } }] };
    const relations = new AgentRelations({
      persona: { ...testPersona(), username: name }, mind: scriptedMind().mind, runtime, body: new Body(runtime, () => undefined), takeHandoff: () => undefined, isAgent: () => true, lacks: () => [], shortOfObjective: () => [],
      journal: () => undefined, log: (line) => lines.push(line), board: trades, chestBoard: loans, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, monotonic: () => 1_000_000,
    });
    return { relations, runtime };
  };
  loans.join("Theo");
  const ayla = character("Ayla", "Dirk", []);
  const dirk = character("Dirk", "Ayla", coal);
  ayla.runtime.containers = [{ x: 5, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [iron(held)] }];
  await ayla.relations.ownStock(ayla.runtime.snapshot);

  /** Theo asks to borrow `count` iron ingots: what Ayla's chat call is shown she holds of them. */
  const theoAsks = async (count: number) => {
    loans.post({ owner: "Ayla", asker: "Theo", items: [iron(count)], say: "Iron?", postedAt: 1_000_000, dimension: "overworld" });
    const shown = await ayla.relations.chests!.shown("Theo", ayla.runtime.snapshot);
    return { held: shown.facts?.asked?.held, yes: () => ayla.relations.chests!.answer("Theo", "yes", shown.ask) };
  };
  /** What Theo may still take on the loan of Ayla's yes. */
  const lent = () => loans.loansTo("Theo").flatMap(leftToTake);
  /** Dirk and Ayla agree to swap his 5 coal for `count` of her iron; Ayla's record of it. */
  const swap = async (count: number) => {
    await dirk.relations.trades.onDecision({ action: "propose", give: coal, get: [iron(count)], first: "me" }, "Ayla", dirk.runtime.snapshot);
    await ayla.relations.trades.onDecision({ action: "accept", give: [iron(count)], get: coal, first: "them" }, "Dirk", ayla.runtime.snapshot);
    await dirk.relations.trades.settled();
    return ayla.relations.book.trades().at(-1);
  };
  return { ayla, theoAsks, lent, swap, lines };
}

test("iron promised in a trade is neither shown as held nor lent", async () => {
  const h = await village(10);
  assert.equal((await h.swap(10))?.state, "agreed");

  const ask = await h.theoAsks(10);
  assert.deepEqual(ask.held, [iron(0)]);
  ask.yes();
  assert.deepEqual(h.lent(), []);
});

test("of a chest that holds more than is promised, only the rest is lent", async () => {
  const h = await village(10);
  await h.swap(6);

  const ask = await h.theoAsks(10);
  assert.deepEqual(ask.held, [iron(4)]);
  ask.yes();
  assert.deepEqual(h.lent(), [iron(4)]);
});

test("with nothing promised, a yes lends what was asked", async () => {
  const h = await village(10);
  const ask = await h.theoAsks(3);
  assert.deepEqual(ask.held, [iron(10)]);
  ask.yes();
  assert.deepEqual(h.lent(), [iron(3)]);
});

test("iron lent out of a chest is not promised in a trade", async () => {
  const h = await village(10);
  (await h.theoAsks(10)).yes();

  const trade = await h.swap(10);

  assert.notEqual(trade?.state, "agreed");
  assert.equal(h.ayla.relations.trades.freeOf("Dirk", h.ayla.runtime.snapshot)("iron_ingot").free, 0);
  assert.ok(h.lines.some((line) => line.includes("10 of them lent from your chest to Theo")), h.lines.join("\n"));
});
