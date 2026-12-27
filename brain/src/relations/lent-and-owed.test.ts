// What is promised in a trade is not lent from my chests, and what I lent is not promised: one count of what is free.
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { AgentRelations } from "./agent-relations.ts";
import { TradeBoard } from "./board.ts";
import { ChestBoard, leftToTake } from "./chest-board.ts";
import { chestLines, chestReplyFields } from "./prompts.ts";
import type { ItemCount } from "./types.ts";

const iron = (count: number): ItemCount => ({ item: "iron_ingot", count });
const coal = [{ item: "coal", count: 5 }];

/** Ayla with `held` iron ingots in her chest and `carried` in her bag, Theo who may borrow them, and Dirk who trades 5 coal for them. */
async function village(held: number, carried = 0) {
  const time = { at: 1_000_000 };
  const trades = new TradeBoard();
  const loans = new ChestBoard({ requestAnswerMinutes: 2 });
  const lines: string[] = [];
  const character = (name: string, partner: string, bag: ItemCount[]) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory: bag.map(({ item, count }) => ({ name: item, count })), players: [{ username: partner, position: { x: 2, y: 64, z: 0 } }] };
    const relations = new AgentRelations({
      persona: { ...testPersona(), username: name }, mind: scriptedMind().mind, runtime, body: new Body(runtime, () => undefined), takeHandoff: () => undefined, isAgent: () => true, lacks: () => [], shortOfObjective: () => [],
      journal: () => undefined, log: (line) => lines.push(line), board: trades, chestBoard: loans, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, monotonic: () => time.at,
    });
    return { relations, runtime };
  };
  loans.join("Theo");
  const ayla = character("Ayla", "Dirk", carried > 0 ? [iron(carried)] : []);
  const dirk = character("Dirk", "Ayla", coal);
  ayla.runtime.containers = [{ x: 5, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [iron(held)] }];
  await ayla.relations.ownStock(ayla.runtime.snapshot);

  /** `asker` asks to borrow `count` iron ingots: what Ayla's chat call is shown she holds of them. */
  const asks = async (asker: string, count: number) => {
    loans.post({ owner: "Ayla", asker, items: [iron(count)], say: "Iron?", postedAt: time.at, dimension: "overworld" });
    const shown = await ayla.relations.chests!.shown(asker, ayla.runtime.snapshot);
    return { facts: shown.facts, held: shown.facts?.asked?.held, yes: () => ayla.relations.chests!.answer(asker, "yes", shown.ask) };
  };
  const theoAsks = (count: number) => asks("Theo", count);
  /** What `asker` may still take on the loan of Ayla's yes. */
  const lent = (asker = "Theo") => loans.loansTo(asker).flatMap(leftToTake);
  /** Dirk and Ayla agree to swap his 5 coal for `count` of her iron; Ayla's record of it. */
  const swap = async (count: number) => {
    await dirk.relations.trades.onDecision({ action: "propose", give: coal, get: [iron(count)], first: "me" }, "Ayla", dirk.runtime.snapshot);
    await ayla.relations.trades.onDecision({ action: "accept", give: [iron(count)], get: coal, first: "them" }, "Dirk", ayla.runtime.snapshot);
    await dirk.relations.trades.settled();
    return ayla.relations.book.trades().at(-1);
  };
  return { ayla, asks, theoAsks, lent, swap, lines, loans, time };
}

test("what a trade is promised out of my chest is neither shown as free nor lent; the rest is, never more than asked", async () => {
  for (const { promised, asks, held, lent } of [
    { promised: 10, asks: 10, held: 0, lent: [] },
    { promised: 6, asks: 10, held: 4, lent: [iron(4)] },
    { promised: 0, asks: 3, held: 10, lent: [iron(3)] },
  ]) {
    const h = await village(10);
    if (promised > 0) assert.equal((await h.swap(promised))?.state, "agreed");

    const ask = await h.theoAsks(asks);
    assert.deepEqual(ask.held, [iron(held)], `promised ${promised}`);
    ask.yes();
    assert.deepEqual(h.lent(), lent, `promised ${promised}`);
  }
});

test("with part of it owed, the owner is told the count is what is free to lend, not all its chests hold", async () => {
  const h = await village(10);
  await h.swap(6);

  const { facts } = await h.theoAsks(10);
  assert.ok(facts);
  const text = chestLines("Theo", facts);
  assert.match(text, /4 iron_ingot free to lend; the rest in your chests is owed in a trade or already lent/u);
  assert.doesNotMatch(text, /your chests hold/u);
  assert.match(text, /"lend": "yes"/u);
});

test("iron lent out of a chest is lent once, also when the bag holds as much", async () => {
  const h = await village(10, 10);
  h.loans.join("Dirk");
  (await h.theoAsks(10)).yes();

  const second = await h.asks("Dirk", 10);
  assert.deepEqual(second.held, [iron(0)]);
  second.yes();
  assert.deepEqual(h.lent("Dirk"), []);
});

test("a borrower that asks again while its loan is open is shown what the loan holds for it", async () => {
  const h = await village(10);
  (await h.theoAsks(10)).yes();

  assert.deepEqual((await h.theoAsks(10)).held, [iron(10)]);
});

test("with all of it owed, the owner is told so and cannot say yes to lend it", async () => {
  const h = await village(10);
  await h.swap(10);

  const { facts } = await h.theoAsks(10);
  assert.ok(facts);
  const text = chestLines("Theo", facts);
  assert.match(text, /all of it is owed in a trade or already lent/u);
  assert.doesNotMatch(text, /"lend": "yes"/u);
  assert.deepEqual(chestReplyFields({ chest: facts }, { lend: "yes" }), {});
  assert.deepEqual(chestReplyFields({ chest: facts }, { lend: "no" }), { lend: "no" });
});

test("a loan stopped or run out keeps nothing from a trade", async () => {
  for (const over of ["stopped", "run out"] as const) {
    const h = await village(10);
    (await h.theoAsks(10)).yes();
    if (over === "stopped") h.ayla.relations.chests!.answer("Theo", "stop", undefined);
    else h.time.at += 60 * 60_000;

    assert.equal((await h.swap(10))?.state, "agreed", over);
  }
});

test("iron lent out of a chest is not promised in a trade", async () => {
  const h = await village(10);
  (await h.theoAsks(10)).yes();

  const trade = await h.swap(10);

  assert.notEqual(trade?.state, "agreed");
  assert.equal(h.ayla.relations.trades.freeOf("Dirk", h.ayla.runtime.snapshot)("iron_ingot").free, 0);
  assert.ok(h.lines.some((line) => line.includes("10 of them lent from your chest to Theo")), h.lines.join("\n"));
});
