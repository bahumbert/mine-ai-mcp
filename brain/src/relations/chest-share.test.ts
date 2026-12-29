// How much a yes lends out of my chests (plan 2026-12-26-collab-share-and-lend Task 5a): all a member or a trusted name asks
// for, a friend outside its order share, counted with what its orders take; what a loan did not give goes back when it ends.
import assert from "node:assert/strict";
import test from "node:test";
import { OrderStock } from "../agent/order-stock.ts";
import { newWork } from "../agent/work.ts";
import { Body } from "../body.ts";
import { FakeRuntime, scriptedMind, untrustingPersona } from "../testing.ts";
import { AgentRelations } from "./agent-relations.ts";
import { ChestAsks } from "./chest-asks.ts";
import { ChestBoard } from "./chest-board.ts";
import { chestLines } from "./chest-chat-lines.ts";
import type { ItemCount } from "./types.ts";

const MINUTE_MS = 60_000;
/** The grant minutes of the test persona. */
const GRANT_MS = 10 * MINUTE_MS;
const bread = (count: number): ItemCount => ({ item: "bread", count });
const dirt = (count: number): ItemCount => ({ item: "dirt", count });

interface Setup {
  readonly held?: readonly ItemCount[];
  /** How Ayla rates Theo, a stranger to her book. */
  readonly score?: number;
  readonly member?: boolean;
  readonly authority?: string[];
  readonly grantMinutes?: number;
}

/** Ayla, with `held` in her chest, whom Theo (or Dirk) asks to lend from it. */
function lender({ held = [bread(100)], score = 60, member = false, authority = [], grantMinutes = 10 }: Setup = {}) {
  const time = { at: 1_000_000 };
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Ayla");
  board.join("Theo");
  board.join("Dirk");
  const base = untrustingPersona({ authority });
  const persona = { ...base, settings: { ...base.settings, relations: { ...base.settings.relations, chestGrantMinutes: grantMinutes, temperament: { ...base.settings.relations.temperament, defaultOpinion: score } } } };
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory: [] };
  const relations = new AgentRelations({
    persona, mind: scriptedMind().mind, runtime, body: new Body(runtime, () => undefined), takeHandoff: () => undefined, isAgent: () => true, lacks: () => [], shortOfObjective: () => [],
    journal: () => undefined, log: () => undefined, chestBoard: board, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, monotonic: () => time.at,
    memberOf: (name) => member && name === "Theo",
  });
  const stock = new OrderStock(() => time.at);
  relations.keepStock(stock);
  const chestsHold = (items: readonly ItemCount[]) => {
    runtime.containers = [{ x: 5, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: items.length, items: [...items] }];
  };
  chestsHold(held);

  /** `asker` asks for `items`: what Ayla's chat call is shown of it, and her yes. */
  const askedBy = async (asker: string, ...items: ItemCount[]) => {
    board.post({ owner: "Ayla", asker, items, say: "Please?", postedAt: time.at, dimension: "overworld" });
    const shown = await relations.chests!.shown(asker, runtime.snapshot);
    return { facts: shown.facts, yes: () => relations.chests!.answer(asker, "yes", shown.ask, runtime.snapshot) };
  };
  const asks = (...items: ItemCount[]) => askedBy("Theo", ...items);
  const answer = () => board.ask("Ayla", "Theo")?.answer;
  const lent = () => board.loan("Ayla", "Theo", time.at, GRANT_MS)?.items ?? [];
  const takes = (count: number) => board.took(board.loansTo("Theo")[0]!, [bread(count)]);
  const settle = () => relations.chests!.settle();

  const facts = { persona, otherAgents: ["Theo"], areas: [], score };
  const theoOrder = () => newWork({ text: "give me bread", requester: "Theo", purpose: null });
  const give = (count: number) => ({ skill: "give_item" as const, player: "Theo", item: "bread", count });
  /** How many of the `carried` bread an order of Theo's may still take. */
  const mayOrder = (carried: number) => {
    let count = 0;
    while (count < carried && stock.refusalOf(theoOrder(), give(count + 1), [{ name: "bread", count: carried }], facts) === null) count += 1;
    return count;
  };
  /** An order of Theo's already gave him `count` of the bread Ayla carried. */
  const gave = (count: number) => {
    const order = theoOrder();
    const before = { ...runtime.snapshot, inventory: [{ name: "bread", count }] };
    stock.noteBagBeforeStep(persona, order, before);
    stock.noteStepEnd(null, persona, order, give(count), { label: "give", result: { status: "done", detail: "", taken: count }, started: 0, actions: [], phases: [], after: runtime.snapshot, stalled: null, died: null }, before, stock.mark);
  };
  return { relations, board, runtime, time, stock, chestsHold, askedBy, asks, answer, lent, takes, settle, mayOrder, gave };
}

test("a friend outside the village is lent its share of what the chests hold: the owner is told, the yes names what was counted, the asker is granted and told that much", async () => {
  const h = lender();
  const ask = await h.asks(bread(100));

  assert.deepEqual(ask.facts?.asked?.most, [bread(25)]);
  assert.match(chestLines("Theo", ask.facts), /your chests hold 100 bread\. You may lend at most 25 bread\./u);
  ask.yes();

  assert.deepEqual(h.lent(), [bread(25)]);
  const given = h.answer();
  assert.equal(given?.lend, "yes");
  assert.deepEqual(given?.lend === "yes" && given.held, [bread(100)]);

  const theo = new FakeRuntime();
  const asker = new ChestAsks({ self: "Theo", board: h.board, runtime: theo, grantMinutes: 10, now: () => h.time.at, wallNow: () => 0, isOnline: () => true, score: async () => undefined, log: () => undefined });
  await asker.settle();
  assert.deepEqual(theo.chestAccesses, [{ operation: "grant", owner: "Ayla", items: [bread(25)], minutes: 10 }]);
  theo.chestGrantRows = [["bread", 25, new Date(GRANT_MS).toISOString()]];
  assert.deepEqual((await asker.lines(undefined)).states, ['"Ayla" lends you 25 bread from their chests, not taken yet: get_items takes them']);
});

test("a loan the asker's cut use lowered to nothing gives its share back: nothing was taken", async () => {
  const h = lender();
  (await h.asks(bread(100))).yes();
  await h.settle();
  const loan = h.board.loansTo("Theo")[0]!;
  // As `useLentChest` leaves it: the 25 of the grant spent by a reflex cut, nothing moved.
  h.board.keepSpent(loan, new Map([["bread", 25]]), []);
  h.board.endLoan(loan);
  await h.settle();

  assert.deepEqual((await h.asks(bread(100))).facts?.asked?.most, [bread(25)]);
});

test("a second yes before any take releases the first loan and lends the same share again, counted once", async () => {
  const h = lender();
  (await h.asks(bread(100))).yes();
  (await h.asks(bread(100))).yes();

  assert.deepEqual(h.lent(), [bread(25)]);
  // 25 recorded once: of 175 carried, floor(0.25 x 200) - 25 = 25 are left to an order.
  assert.equal(h.mayOrder(175), 25);
});

test("what was taken of a loan stays counted when a new yes replaces it", async () => {
  const h = lender();
  (await h.asks(bread(100))).yes();
  h.takes(10);
  h.chestsHold([bread(90)]);
  (await h.asks(bread(100))).yes();

  assert.deepEqual(h.lent(), [bread(15)]);
});

test("with its whole share taken, a yes to a friend lends nothing and the no says why", async () => {
  const h = lender();
  (await h.asks(bread(100))).yes();
  h.takes(25);
  h.chestsHold([bread(75)]);
  const again = await h.asks(bread(100));

  assert.deepEqual(again.facts, { barred: { list: [bread(100)], why: "limit" } });
  again.yes();

  const given = h.answer();
  assert.equal(given?.lend, "no");
  assert.equal(given?.lend === "no" && given.why, "limit");
});

test("an order's take during a loan stays counted for its own window after the loan ends", async () => {
  const h = lender();
  (await h.asks(bread(100))).yes();
  h.time.at += 9 * MINUTE_MS;
  h.gave(4);
  h.time.at += MINUTE_MS;
  await h.settle();
  // The loan's own entry is 30 min old, the order's take 21 min: floor(0.25 x (96 + 4)) - 4 = 21.
  h.time.at += 20 * MINUTE_MS + 1;

  assert.equal(h.mayOrder(96), 21);
});

test("an open loan counts however old it is, also with a grant longer than the orders' window", async () => {
  const h = lender({ grantMinutes: 40 });
  (await h.asks(bread(100))).yes();
  h.time.at += 31 * MINUTE_MS;
  await h.settle();

  assert.equal(h.mayOrder(75), 0);
});

test("a take counts when it lands less than a grant's length after the loan's end, not later", async () => {
  for (const { after, left } of [{ after: 2 * GRANT_MS - 1, left: 11 }, { after: 2 * GRANT_MS, left: 18 }]) {
    const h = lender();
    (await h.asks(bread(100))).yes();
    const loan = h.board.loansTo("Theo")[0]!;
    h.time.at += after;
    await h.settle();
    h.board.took(loan, [bread(10)]);
    await h.settle();

    // Counted: floor(0.25 x (75 + 10)) - 10 = 11; else floor(0.25 x 75) = 18.
    assert.equal(h.mayOrder(75), left, `${after} ms after the yes`);
  }
});

test("a second asker's share is of what the first one's loan leaves free", async () => {
  const h = lender();
  (await h.askedBy("Dirk", bread(100))).yes();
  (await h.asks(bread(100))).yes();

  // Dirk holds 25 of the 100, so 75 are free: floor(0.25 x 75) = 18.
  assert.deepEqual(h.lent(), [bread(18)]);
});

test("an order for the same kind during the loan counts what is lent, and a loan that ends with nothing taken gives it back", async (t) => {
  const ends: readonly { readonly how: string; readonly end: (h: ReturnType<typeof lender>) => void }[] = [
    { how: "stopped", end: (h) => h.relations.chests!.answer("Theo", "stop", undefined, h.runtime.snapshot) },
    { how: "its minutes up", end: (h) => { h.time.at += GRANT_MS; } },
    { how: "the asker gone", end: (h) => h.board.leave("Theo", h.time.at) },
    { how: "ended by the asker", end: (h) => h.board.endLoan(h.board.loansTo("Theo")[0]!) },
  ];
  for (const { how, end } of ends) {
    await t.test(how, async () => {
      const h = lender();
      (await h.asks(bread(100))).yes();
      // floor(0.25 x (75 + 25)) - 25 = 0; four more carried open one.
      assert.deepEqual([h.mayOrder(75), h.mayOrder(79)], [0, 1]);

      end(h);
      await h.settle();

      assert.equal(h.mayOrder(100), 25);
    });
  }
});

test("a take that lands after the owner's stop is counted", async () => {
  const h = lender();
  (await h.asks(bread(100))).yes();
  const loan = h.board.loansTo("Theo")[0]!;
  h.relations.chests!.answer("Theo", "stop", undefined, h.runtime.snapshot);
  h.board.took(loan, [bread(10)]);
  await h.settle();

  // floor(0.25 x (75 + 10)) - 10 = 11.
  assert.equal(h.mayOrder(75), 11);
});

test("what an order already gave comes off what a yes lends", async () => {
  const h = lender();
  h.gave(25);
  (await h.asks(bread(100))).yes();

  // floor(0.25 x (100 + 25)) - 25 = 6.
  assert.deepEqual(h.lent(), [bread(6)]);
});

test("of two kinds, one with nothing to lend is left out and the other is lent", async () => {
  const h = lender({ held: [bread(100), dirt(3)] });
  (await h.asks(bread(100), dirt(3))).yes();

  assert.deepEqual(h.lent(), [bread(25)]);
});

test("a share that gives nothing of what the chests hold lends nothing, and the owner is offered no yes", async () => {
  const h = lender({ held: [bread(3)] });
  const ask = await h.asks(bread(3));

  const line = chestLines("Theo", ask.facts);
  assert.match(line, /You may lend them none of it for now\./u);
  assert.doesNotMatch(line, /"lend": "yes"/u);
  ask.yes();

  assert.equal(h.answer()?.lend, "no");
  assert.deepEqual(h.lent(), []);
});

test("a member or a trusted name is lent what it asks up to what the chests hold, all it asks where none is known; a friend is lent nothing then", async () => {
  const rows: readonly { readonly who: Setup; readonly asked: number; readonly lend: "yes" | "no"; readonly lent: readonly ItemCount[] }[] = [
    { who: { member: true, score: -40 }, asked: 100, lend: "yes", lent: [bread(100)] },
    { who: { member: true, score: 0, held: [bread(10)] }, asked: 100, lend: "yes", lent: [bread(10)] },
    { who: { authority: ["Theo"], score: 0, held: [bread(10)] }, asked: 100, lend: "yes", lent: [bread(10)] },
    { who: { authority: ["Theo"], held: [dirt(5)] }, asked: 3, lend: "yes", lent: [bread(3)] },
    { who: { held: [dirt(5)] }, asked: 3, lend: "no", lent: [] },
  ];
  for (const { who, asked, lend, lent } of rows) {
    const h = lender(who);
    const ask = await h.asks(bread(asked));
    // The owner is told of no limit where all it asks is lent.
    if (lent[0]?.count === asked) assert.equal(ask.facts?.asked?.most, undefined, JSON.stringify(who));
    ask.yes();

    assert.deepEqual([h.answer()?.lend, h.lent()], [lend, lent], JSON.stringify(who));
  }
});
