// What is promised in a trade is not lent from my chests, and what I lent is not promised: one count of what is free.
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { AgentRelations } from "./agent-relations.ts";
import { TradeBoard } from "./board.ts";
import { ChestBoard, leftToTake } from "./chest-board.ts";
import { outOnLoan, rowsOf } from "./lent-stock.ts";
import { chestLines, chestReplyFields } from "./chest-chat-lines.ts";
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
  /** Ayla's record of her chests, one of `count` iron ingots at each `x`, as she last saw them (at `observedAt`). */
  const chestsHold = async (chests: readonly { x: number; count: number }[], observedAt?: string) => {
    ayla.runtime.containers = chests.map(({ x, count }) => ({ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [iron(count)], ...(observedAt !== undefined && { observedAt }) }));
    await ayla.relations.ownStock(ayla.runtime.snapshot);
  };
  await chestsHold([{ x: 5, count: held }]);

  /** `asker` asks to borrow `count` iron ingots, and `more` with them: what Ayla's chat call is shown she holds of them. */
  const asks = async (asker: string, count: number, ...more: ItemCount[]) => {
    loans.post({ owner: "Ayla", asker, items: [iron(count), ...more], say: "Iron?", postedAt: time.at, dimension: "overworld" });
    const shown = await ayla.relations.chests!.shown(asker, ayla.runtime.snapshot);
    return { facts: shown.facts, held: shown.facts?.asked?.held, yes: () => ayla.relations.chests!.answer(asker, "yes", shown.ask, ayla.runtime.snapshot) };
  };
  const theoAsks = (count: number) => asks("Theo", count);
  /** The iron a deal with `partner` may count: the bag and the chest, less what is promised and lent. */
  const free = (partner: string) => ayla.relations.trades.freeOf(partner, ayla.runtime.snapshot)("iron_ingot").free;
  /** What `asker` may still take on the loan of Ayla's yes. */
  const lent = (asker = "Theo") => loans.loansTo(asker).flatMap(leftToTake);
  /** Dirk and Ayla agree to swap his 5 coal for `count` of her iron; Ayla's record of it. */
  const swap = async (count: number) => {
    await dirk.relations.trades.onDecision({ action: "propose", give: coal, get: [iron(count)], first: "me" }, "Ayla", dirk.runtime.snapshot);
    await ayla.relations.trades.onDecision({ action: "accept", give: [iron(count)], get: coal, first: "them" }, "Dirk", ayla.runtime.snapshot);
    await dirk.relations.trades.settled();
    return ayla.relations.book.trades().at(-1);
  };
  return { ayla, dirk, asks, theoAsks, lent, swap, lines, loans, time, free, chestsHold };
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
    if (over === "stopped") h.ayla.relations.chests!.answer("Theo", "stop", undefined, h.ayla.runtime.snapshot);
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

test("a loan holds goods only in the chests its yes named", () => {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.post({ owner: "Ayla", asker: "Theo", items: [iron(10)], say: "Iron?", postedAt: 0, dimension: "overworld" });
  const named = { x: 5, y: 64, z: 0, blockName: "chest", items: [iron(3)] };
  board.answer("Ayla", "Theo", { lend: "yes", places: [named] }, 1);
  const rows = rowsOf([named, { ...named, x: 20, items: [iron(10)] }], { x: 0, y: 64, z: 0 });
  assert.deepEqual(outOnLoan(board.loansBy("Ayla", 1, 60_000), rows), [{ partner: "Theo", ...iron(3) }]);
});

test("loans are counted out of one record the narrowest first, the asker's own last: no chest twice, none left unheld", () => {
  const chest = (x: number) => ({ x, y: 64, z: 0, blockName: "chest", items: [iron(5)] });
  const [c1, c2, emptied] = [chest(5), chest(20), chest(40)];
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const [asker, places] of [["Theo", [c1, c2]], ["Dirk", [c1, emptied]]] as const) {
    board.post({ owner: "Ayla", asker, items: [iron(5)], say: "Iron?", postedAt: 0, dimension: "overworld" });
    board.answer("Ayla", asker, { lend: "yes", places }, 1);
  }
  const held = (chests: typeof c1[], replaced?: string) => outOnLoan(board.loansBy("Ayla", 1, 60_000), rowsOf(chests, { x: 0, y: 64, z: 0 }), [], replaced)
    .map(({ partner, count }) => `${partner} ${count}`).sort();

  // Dirk's other chest is empty, so his loan has one place to take from and is counted first.
  assert.deepEqual(held([c1, c2]), ["Dirk 5", "Theo 5"]);
  // One chest between them: the one who asks again takes from what the other leaves.
  assert.deepEqual(held([c1], "Theo"), ["Dirk 5"]);
  assert.deepEqual(held([c1], "Dirk"), ["Theo 5"]);
});

test("a later yes names a chest that still has it free, not one a borrower emptied or a loan holds whole", async () => {
  for (const out of ["lent", "taken"] as const) {
    const h = await village(10);
    h.loans.join("Dirk");
    await h.chestsHold([{ x: 5, count: 10 }, { x: 20, count: 10 }], "2026-12-25T09:00:00.000Z");
    await h.swap(10);
    (await h.theoAsks(10)).yes(); // names the farther chest
    if (out === "taken") h.loans.took(h.loans.loansTo("Theo")[0]!, [iron(10)], { position: { x: 20, y: 64, z: 0 }, at: "2026-12-25T10:00:00.000Z" });
    await h.ayla.relations.trades.onDecision({ action: "cancel", give: [], get: [], first: "them" }, "Dirk", h.ayla.runtime.snapshot);
    (await h.asks("Dirk", 10)).yes();

    const answer = h.loans.ask("Ayla", "Dirk")?.answer;
    assert.deepEqual(answer?.lend === "yes" && answer.places.map(({ x }) => x), [5], out);
  }
});

test("nothing left of what the chests hold is a no, also when another kind asked lies in no chest", async () => {
  const h = await village(10);
  const ask = await h.asks("Theo", 10, { item: "bread", count: 5 });
  await h.swap(10);
  ask.yes();

  assert.equal(h.loans.ask("Ayla", "Theo")?.answer?.lend, "no");
  assert.deepEqual(h.lent(), []);
});

test("what is promised or lent after the owner was shown the ask is not lent: the yes lends the smaller count", async () => {
  const h = await village(10);
  const ask = await h.theoAsks(10);
  assert.deepEqual(ask.held, [iron(10)]);
  await h.swap(6);
  ask.yes();
  assert.deepEqual(h.lent(), [iron(4)]);

  // The other way round: what frees up meanwhile is not lent either, the owner said yes to what it was shown.
  const later = await village(10);
  later.loans.join("Dirk");
  (await later.asks("Dirk", 6)).yes();
  const shownLess = await later.theoAsks(10);
  assert.deepEqual(shownLess.held, [iron(4)]);
  later.ayla.relations.chests!.answer("Dirk", "stop", undefined, later.ayla.runtime.snapshot);
  shownLess.yes();
  assert.deepEqual(later.lent(), [iron(4)]);
});

test("a yes with nothing left to lend is a no that says why: the asker reads it on its work line, logs that it does not hold it against the owner and writes no ledger line", async () => {
  const h = await village(10);
  h.loans.join("Dirk");
  const first = await h.theoAsks(10);
  const second = await h.asks("Dirk", 10);
  first.yes();
  second.yes();
  assert.deepEqual(h.lent("Dirk"), []);
  assert.deepEqual(h.loans.ask("Ayla", "Dirk")?.answer, { lend: "no", why: "none-free" });
  assert.ok(h.lines.some((line) => line.includes("answered Dirk's chest ask: no (none-free)")), h.lines.join("\n"));
  await h.dirk.relations.chests!.settle();
  assert.deepEqual((await h.dirk.relations.chests!.lines(undefined)).states, [`"Ayla" refused to lend you 10 iron_ingot: none of it is free any more: it is owed in a trade, lent or already taken`]);
  assert.ok(h.lines.some((line) => line.includes("Ayla had none of 10 iron_ingot to lend me: not held against them")), h.lines.join("\n"));
  // plan 2026-12-26-collab-share-and-lend Task 6a: a none-free no costs the asker nothing, so the book gets no line
  assert.deepEqual(h.dirk.relations.book.get("Ayla")?.ledger ?? [], []);
});

test("the loans of one chest together never hold more than it has: a chest its owner took from keeps no carried item back", async () => {
  const h = await village(10, 10);
  h.loans.join("Dirk");
  (await h.theoAsks(6)).yes();
  (await h.asks("Dirk", 4)).yes();
  await h.chestsHold([{ x: 5, count: 6 }]);
  assert.equal(h.free("Mara"), 10);
});

test("what a borrower took counts as gone until the chest's record is newer than that taking", async () => {
  const h = await village(10);
  (await h.theoAsks(10)).yes();
  const [loan] = h.loans.loansTo("Theo");
  h.loans.took(loan!, [iron(4)], { position: { x: 5, y: 64, z: 0 }, at: "2026-12-25T10:00:00.000Z" });
  assert.equal(h.free("Dirk"), 0, "4 gone, 6 still lent");
  assert.deepEqual((await h.theoAsks(10)).held, [iron(6)], "the borrower is not shown what it already has");

  h.ayla.relations.chests!.answer("Theo", "stop", undefined, h.ayla.runtime.snapshot);
  await h.chestsHold([{ x: 5, count: 10 }], "2026-12-25T09:59:59.000Z");
  assert.equal(h.free("Dirk"), 6, "the record is older than the taking");
  await h.chestsHold([{ x: 5, count: 6 }], "2026-12-25T10:00:00.000Z");
  assert.equal(h.free("Dirk"), 6, "the record of that taking counts it");
});

test("with nothing free of anything asked, no yes is offered, also when one kind of it lies in no chest", async () => {
  const h = await village(10);
  await h.swap(10);
  const { facts } = await h.asks("Theo", 10, { item: "bread", count: 5 });
  assert.ok(facts);
  assert.doesNotMatch(chestLines("Theo", facts), /"lend": "yes"/u);
  assert.deepEqual(chestReplyFields({ chest: facts }, { lend: "yes" }), {});
});

test("with a part kept for a deal, a yes names the farther chest first and leaves the nearer one for the deal", async () => {
  const h = await village(10);
  await h.chestsHold([{ x: 5, count: 10 }, { x: 20, count: 10 }]);
  await h.swap(10);
  (await h.theoAsks(5)).yes();
  const answer = h.loans.ask("Ayla", "Theo")?.answer;
  assert.deepEqual(answer?.lend === "yes" && answer.places.map(({ x }) => x), [20]);
});

test("what was already given of a trade holds nothing back, for the chest ask and for every partner", async () => {
  const h = await village(10, 10);
  await h.swap(10);
  await h.ayla.relations.trades.gaveOutside("Dirk", "iron_ingot", 6);
  await h.ayla.relations.trades.settled();
  h.ayla.runtime.snapshot = { ...h.ayla.runtime.snapshot, inventory: [{ name: "iron_ingot", count: 4 }] };

  assert.deepEqual((await h.theoAsks(10)).held, [iron(10)]);
  assert.equal(h.free("Dirk"), 10, "for Dirk itself the count is the same");
});
