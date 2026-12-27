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
import { chestLines } from "./prompts.ts";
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
}

/** Ayla, with `held` in her chest, whom Theo asks to lend from it. */
function lender({ held = [bread(100)], score = 60, member = false, authority = [] }: Setup = {}) {
  const time = { at: 1_000_000 };
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Ayla");
  board.join("Theo");
  const base = untrustingPersona({ authority });
  const persona = { ...base, settings: { ...base.settings, relations: { ...base.settings.relations, temperament: { ...base.settings.relations.temperament, defaultOpinion: score } } } };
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

  /** Theo asks for `items`: what Ayla's chat call is shown of it, and her yes. */
  const asks = async (...items: ItemCount[]) => {
    board.post({ owner: "Ayla", asker: "Theo", items, say: "Please?", postedAt: time.at, dimension: "overworld" });
    const shown = await relations.chests!.shown("Theo", runtime.snapshot);
    return { facts: shown.facts, yes: () => relations.chests!.answer("Theo", "yes", shown.ask, runtime.snapshot) };
  };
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
  return { relations, board, runtime, time, stock, chestsHold, asks, answer, lent, takes, settle, mayOrder, gave };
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
  assert.deepEqual((await asker.lines(undefined)).states, ['"Ayla" lends you 25 bread from their chests']);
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

test("with its whole share taken, a yes to a friend lends nothing and the asker reads why", async () => {
  const h = lender();
  (await h.asks(bread(100))).yes();
  h.takes(25);
  h.chestsHold([bread(75)]);
  const again = await h.asks(bread(100));

  assert.deepEqual(again.facts?.asked?.most, []);
  again.yes();

  const given = h.answer();
  assert.equal(given?.lend, "no");
  assert.equal(given?.lend === "no" && given.why, "you may not be lent more of it for now, offer them a trade for it");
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

test("a member is lent all it asks for, at any score", async () => {
  const h = lender({ member: true, score: -40 });
  const ask = await h.asks(bread(100));
  assert.equal(ask.facts?.asked?.most, undefined);
  ask.yes();

  assert.deepEqual(h.lent(), [bread(100)]);
});

test("a member or a trusted name is lent no more than the chests hold", async () => {
  for (const who of [{ member: true }, { authority: ["Theo"] }]) {
    const h = lender({ ...who, held: [bread(10)], score: 0 });
    (await h.asks(bread(100))).yes();

    assert.deepEqual(h.lent(), [bread(10)], JSON.stringify(who));
  }
});

test("with none of it known in any chest, a trusted name is granted what it asked and a friend nothing", async () => {
  const trusted = lender({ held: [dirt(5)], authority: ["Theo"] });
  (await trusted.asks(bread(3))).yes();
  assert.deepEqual(trusted.lent(), [bread(3)]);

  const friend = lender({ held: [dirt(5)] });
  (await friend.asks(bread(3))).yes();
  assert.equal(friend.answer()?.lend, "no");
  assert.deepEqual(friend.lent(), []);
});
