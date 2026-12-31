// What several counts of my own goods say of one gain: each item is mine once, whatever read it first; and a player's gift whose pick-up was cut.
import assert from "node:assert/strict";
import test from "node:test";
import type { BotSnapshot } from "../runtime-client.ts";
import { Arrivals, COLLECT_WATCH_MS, CollectFallback } from "./collects.ts";
import type { Handoff } from "./handoff.ts";
import { proposeTrade } from "./trade.ts";
import type { Trade } from "./types.ts";

const bag = (bread: number): BotSnapshot["inventory"] => (bread > 0 ? [{ name: "bread", count: bread }] : []);
const bread = (count: number) => (count > 0 ? [{ item: "bread", count }] : []);
const owed: Trade = proposeTrade({ self: "Ayla", partner: "Theo", give: [{ item: "apple", count: 2 }], get: bread(20), first: "them", now: 0 });

/** Ayla, owed 20 bread and holding none: `gain` is a tick's gain, of which the ground showed `again` as hers; it answers how many may be a payment. */
function owedBread() {
  const arrivals = new Arrivals();
  arrivals.start(owed, bag(0));
  let carried = 0;
  const gain = (count: number, again = 0): number => {
    const left = [...arrivals.notMine(), ...arrivals.withoutOwn(bread(count), bag(carried), 0, { again: bread(again) })];
    arrivals.explain(left);
    carried += count;
    return left.reduce((sum, g) => sum + g.count, 0);
  };
  const unseen = (paid: number) => arrivals.arrived({ ...owed, received: bread(paid) }, bag(carried), new Set());
  return { arrivals, gain, unseen };
}

test("what my dug doorway gave back and the ground showed as mine are the same goods: the partner's beside them are a payment", () => {
  const { arrivals, gain, unseen } = owedBread();
  arrivals.dugBack(bread(2), bag(0), 0);
  assert.equal(gain(5, 2), 3);
  assert.equal(gain(2), 2, "the doorway's are waited for no longer");
  assert.deepEqual(unseen(5), []);
});

test("my goods picked up again beside what I take out of my chest are both mine", () => {
  const { arrivals, gain, unseen } = owedBread();
  arrivals.takingOut(bread(4), bag(0))(bread(4));
  assert.equal(gain(9, 3), 2);
  assert.deepEqual(unseen(2), []);
});

/** A gather: nobody knows yet how many it brings. */
const gathers = (arrivals: Arrivals, carried: number) => arrivals.takingOut([{ item: "bread", count: Infinity }], bag(carried));

test("what a chest gives and what a gather brings right after it are each counted once: more than both is a payment, also one made between them", () => {
  const { arrivals, gain, unseen } = owedBread();
  arrivals.takingOut(bread(5), bag(0))(bread(5));
  assert.equal(gain(5), 0, "the chest's 5");
  assert.equal(gain(2), 2, "on the way to the gather: the partner's 2");
  const told = gathers(arrivals, 7);
  assert.equal(gain(6), 0, "3 gathered and the partner's 3");
  told(bread(3));
  assert.equal(gain(0), 3, "the gather brought 3: the rest is the partner's");
  assert.deepEqual(unseen(5), []);
});

test("a partner's goods first read as my chest's are a payment, also when the give went on to gather the same item", () => {
  const { arrivals, gain, unseen } = owedBread();
  const told = arrivals.takingOut(bread(8), bag(0));
  assert.equal(gain(2), 0, "at the chest: read as its own until it answers");
  told([]);
  const gathered = gathers(arrivals, 2);
  assert.equal(gain(0), 2, "the chest gave none: they are the partner's");
  assert.equal(gain(8), 0, "the 8 gathered");
  gathered(bread(8));
  assert.equal(gain(0), 0);
  assert.deepEqual(unseen(2), []);
});

test("goods no action of mine brought come back with who stood near me when each came in, whoever is near by then", () => {
  const arrivals = new Arrivals();
  const told = gathers(arrivals, 0);
  arrivals.withoutOwn(bread(2), bag(0), 0, { near: new Set(["bruno"]) });
  arrivals.withoutOwn([], bag(2), 0, { near: new Set(["zed"]) });
  arrivals.withoutOwn(bread(3), bag(2), 0, { near: new Set(["theo"]) });
  assert.deepEqual([arrivals.mayPay("bread", "Theo"), arrivals.mayPay("bread", "Zed"), arrivals.mayPay("apple", "Theo")], [true, false, false]);
  told(bread(1));
  assert.equal(arrivals.mayPay("bread", "Theo"), false, "answered: the next tick credits it");
  assert.deepEqual(arrivals.notMine(), [{ item: "bread", count: 4, near: new Set(["bruno", "theo"]), likely: new Set(), unread: false }]);
  assert.deepEqual(arrivals.notMine(), []);
});

test("what the bag gained that no tick has read is told apart as the action answers, and the tick that reads it counts none of it again", () => {
  for (const spentFirst of [false, true]) {
    const { arrivals, gain, unseen } = owedBread();
    const told = gathers(arrivals, 0);
    assert.equal(gain(5), 0, "the partner's 5");
    told(bread(3), bag(8));
    assert.equal(gain(spentFirst ? 0 : 3), 5, "her 3 gathered last are hers");
    assert.equal(gain(0), 0);
    assert.deepEqual(unseen(5), []);
  }
});

test("a chest's goods no tick has read yet are no part of what the gather after it brought", () => {
  const { arrivals, gain } = owedBread();
  arrivals.takingOut(bread(5), bag(0))(bread(5), bag(5));
  gathers(arrivals, 0)(bread(3), bag(8));
  assert.equal(gain(8), 0);
});

/** Theo, a player, said he gives 5 bread; `lying` of it lie `distance` blocks from Ayla, who was driven to x 5 by the cut of her collect at x 0. */
function cutGift(lying: number, distance: number, o: { readonly saysAgain?: number } = {}) {
  const gift: Trade = { ...owed, give: [], get: bread(5), state: "agreed", agreedAt: 0 };
  const fallback = new CollectFallback();
  const at = (x: number) => ({ x, y: 64, z: 0 });
  const pending = new Map<string, "give" | "collect">();
  const taken: { readonly at: number; readonly spot: number | undefined }[] = [];
  const tick = (now: number, x: number, ground: number, away: number): void => {
    const droppedItems = ground > 0 ? [{ name: "bread", count: ground, distance: away }] : [];
    const seen = { position: at(x), mobs: [], hostiles: [], droppedItems, inventory: [] } as unknown as BotSnapshot;
    fallback.look(seen);
    fallback.seeGround([gift], [], seen);
    const view = { pending, find: () => gift, partners: new Map([["Theo", at(40)]]), position: at(x) };
    fallback.start(view, now, (h: Handoff) => { taken.push({ at: now, spot: h.kind === "collect" ? h.spot?.x : undefined }); });
  };
  fallback.expect(gift.id, 0, 180_000);
  fallback.lay(gift, [gift], []);
  fallback.receiving(gift.id);
  tick(0, 0, 0, 0);
  fallback.cut(gift.id, 1_000);
  fallback.handoffOver(gift.id);
  for (let now = 2_000; now <= 20_000; now += 1_000) {
    if (now === o.saysAgain) fallback.heard([gift], "Theo", { now, wallNow: now });
    tick(now, 5, lying, distance);
  }
  return taken;
}

test("a player's gift whose pick-up the reflex cut is collected again where it was cut, 5 s later, from as far as she was driven off", () => {
  assert.deepEqual(cutGift(5, 9), [{ at: 1_000 + COLLECT_WATCH_MS, spot: 0 }], "9 blocks off, the giver 40 blocks away");
  assert.deepEqual(cutGift(0, 0), [], "with none of it lying anywhere there is nothing to go back for");
});
