import assert from "node:assert/strict";
import test from "node:test";
import type { BotSnapshot } from "../runtime-client.ts";
import { Arrivals, COLLECT_WATCH_MS, CollectFallback, GroundGoods } from "./collects.ts";
import { proposeTrade } from "./trade.ts";
import type { Trade } from "./types.ts";

const bag = (iron: number): BotSnapshot["inventory"] => (iron > 0 ? [{ name: "iron_ingot", count: iron }] : []);
const trade = (get = 16): Trade => proposeTrade({ self: "Ayla", partner: "Theo", give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: get }], first: "them", now: 0 });
const none: ReadonlySet<string> = new Set();

test("items that came after the agreement are unattributed up to what is owed", () => {
  const a = new Arrivals();
  const t = trade(16);
  a.start(t, bag(2));
  assert.deepEqual(a.arrived(t, bag(10), none), [{ item: "iron_ingot", count: 8 }]);
  assert.deepEqual(a.arrived(t, bag(40), none), [{ item: "iron_ingot", count: 16 }], "capped at what is owed");
});

test("a credit made after the agreement is not credited again (16 owed, 8 credited, 8 walked over)", () => {
  const a = new Arrivals();
  const t = trade(16);
  a.start(t, bag(0));
  a.explain([{ item: "iron_ingot", count: 8 }]);
  const left = { ...t, received: [{ item: "iron_ingot", count: 8 }] };
  assert.deepEqual(a.arrived(left, bag(8), none), [], "the bag only gained what was credited");
  assert.deepEqual(a.arrived(left, bag(16), none), [{ item: "iron_ingot", count: 8 }]);
});

test("items eaten or crafted after the agreement: carried below the baseline credits nothing", () => {
  const a = new Arrivals();
  const t = trade(5);
  a.start(t, bag(3));
  assert.deepEqual(a.arrived(t, bag(1), none), []);
  assert.deepEqual(a.arrived(t, bag(3), none), [], "what came back up to the baseline is not new");
});

test("the item from my own step is not credited", () => {
  const a = new Arrivals();
  const t = trade(5);
  a.start(t, bag(0));
  assert.deepEqual(a.arrived(t, bag(5), new Set(["iron_ingot"])), []);
});

test("no baseline (a restart, an agreement with no inventory seen, a forgotten trade): nothing is credited", () => {
  const a = new Arrivals();
  assert.deepEqual(a.arrived(trade(5), bag(5), none), []);
  const t = trade(5);
  a.start(t, bag(0));
  a.forget(t.id);
  assert.deepEqual(a.arrived(t, bag(5), none), []);
});

test("a rebase takes the baseline again from the bag: the gap's gains are no arrival", () => {
  const a = new Arrivals();
  const t = trade(5);
  a.start(t, bag(0));
  a.rebase([t], bag(5));
  assert.deepEqual(a.arrived(t, bag(5), none), []);
  assert.deepEqual(a.arrived(t, bag(7), none), [{ item: "iron_ingot", count: 2 }]);
});

test("a credit to another trade is explained for every baseline taken before it", () => {
  const a = new Arrivals();
  const older = trade(5);
  const newer = { ...trade(5), id: "other" };
  a.start(older, bag(0));
  a.start(newer, bag(0));
  a.explain([{ item: "iron_ingot", count: 5 }]);
  assert.deepEqual(a.arrived(newer, bag(5), none), [], "those 5 were credited to the older trade");
});

/** A gift from Theo still owed, and the view of him two blocks away (or `theoAt`), with the looks taken at each `start`. */
function giftLooks() {
  const owed: Trade = { ...trade(5), give: [], state: "agreed", agreedAt: 0 };
  const pending = new Map<string, "give" | "collect">();
  const view = { pending, find: () => owed, partners: new Map([["Theo", { x: 2, y: 64, z: 0 }]]), position: { x: 0, y: 64, z: 0 } };
  const fallback = new CollectFallback();
  /** Runs a tick's start every second from `from` to `to` (ms); each collect ends before the next second. */
  const run = (from: number, to: number): number[] => {
    const at: number[] = [];
    for (let now = from; now <= to; now += 1_000) fallback.start(view, now, () => { at.push(now); pending.clear(); });
    return at;
  };
  return { owed, view, pending, fallback, run };
}

test("an awaited gift is collected at once, then 15, 30 and 60 s after the collect before, until its time is up; said again it starts over, until forgotten", () => {
  // The time is up after the last turn's reading: a turn on it is taken, one past it is not.
  for (const [until, looks] of [[180_000, [0, 15_000, 45_000, 105_000]], [105_000, [0, 15_000, 45_000, 105_000]], [104_999, [0, 15_000, 45_000]]] as const) {
    const { owed, fallback, run } = giftLooks();
    fallback.expect(owed.id, 0, until);
    assert.deepEqual(run(0, 200_000), looks, `until ${until}`);
    fallback.expect(owed.id, 300_000, 480_000);
    assert.deepEqual(run(300_000, 316_000), [300_000, 315_000]);
    fallback.forget(owed.id);
    assert.deepEqual(run(317_000, 480_000), []);
  }
});

test("with no step of hers running, a gain starts the waits of an awaited gift over", () => {
  const { owed, view, fallback, run } = giftLooks();
  fallback.expect(owed.id, 0, 180_000);
  assert.deepEqual(run(0, 0), [0]);
  view.find = () => ({ ...owed, received: [{ item: "iron_ingot", count: 2 }] });
  assert.deepEqual(run(1_000, 70_000), [15_000, 30_000, 60_000]);
});

test("a line of the giver's starts a pick-up of their gift each time, during its turns and after them", () => {
  const { owed, fallback, run } = giftLooks();
  fallback.expect(owed.id, 0, 180_000);
  run(0, 1_000);
  fallback.heard([owed], "Theo", { now: 2_000, wallNow: 2_000 });
  assert.deepEqual(run(3_000, 10_000), [7_000]);
  run(11_000, 200_000);
  fallback.heard([owed], "Theo", { now: 300_000, wallNow: 300_000 });
  assert.deepEqual(run(301_000, 320_000), [305_000]);
});

test("what arrived unseen pays a trade I give something in before an older gift of the same item", () => {
  const a = new Arrivals();
  const gift: Trade = { ...trade(5), id: "gift", give: [], state: "agreed", agreedAt: 0 };
  const swap: Trade = { ...trade(5), id: "swap", state: "agreed", agreedAt: 1 };
  for (const t of [gift, swap]) a.start(t, bag(0));
  const paid = a.credits([gift, swap], { inventory: bag(5), ownStepYields: none, wallNow: 2, wanted: () => true });
  assert.deepEqual(paid.map((p) => p.trade.id), ["swap"]);
});

test("an awaited gift is collected only with its giver near and with no collect of it running", () => {
  const { owed, view, pending, fallback, run } = giftLooks();
  view.partners.set("Theo", { x: 40, y: 64, z: 0 });
  fallback.expect(owed.id, 0, 180_000);
  assert.deepEqual(run(0, 20_000), [], "too far to have left anything here");
  view.partners.set("Theo", { x: 2, y: 64, z: 0 });
  pending.set(owed.id, "collect");
  fallback.start(view, 21_000, () => assert.fail("one collect of a trade at a time"));
  pending.clear();
  assert.deepEqual(run(22_000, 40_000), [22_000, 37_000]);
});

test("a gift is not collected while her own step is out to get its item, and is as soon as that step is over", () => {
  const { owed, view, pending, fallback, run } = giftLooks();
  fallback.expect(owed.id, 0, 180_000);
  fallback.start(view, 0, () => assert.fail("her step gets iron now"), new Set(["iron_ingot"]));
  assert.equal(pending.size, 0);
  assert.deepEqual(run(1_000, 1_000), [1_000]);
});

const lying = (count: number, distance = 1) => [{ name: "iron_ingot", count, distance }];
const ITEMS: ReadonlySet<string> = new Set(["iron_ingot"]);

test("goods on the ground may be a gift once listed two ticks in a row: a drop taken at once is never counted", () => {
  const ground = new GroundGoods();
  ground.lay([{ item: "iron_ingot", count: 5 }], []);
  const after = (dropped: ReturnType<typeof lying>) => { ground.see(ITEMS, dropped, bag(0), bag(0)); return ground.giftLying("iron_ingot"); };
  assert.deepEqual([after(lying(5)), after([]), after(lying(5)), after(lying(5))], [0, 0, 0, 5]);
});

test("what lay there at the agreement and what her bag lost onto the ground are hers, and are what she picks up first", () => {
  const ground = new GroundGoods();
  ground.lay([{ item: "iron_ingot", count: 9 }], lying(2));
  ground.see(ITEMS, lying(5), bag(3), bag(0));
  ground.see(ITEMS, lying(5), bag(0), bag(0));
  assert.equal(ground.giftLying("iron_ingot"), 0, "2 lay there and 3 are her drop");
  ground.see(ITEMS, lying(9), bag(0), bag(0));
  ground.see(ITEMS, lying(9), bag(0), bag(0));
  assert.equal(ground.giftLying("iron_ingot"), 4);
  assert.deepEqual(ground.see(ITEMS, [], bag(0), bag(9)), [{ item: "iron_ingot", count: 5 }]);
  assert.deepEqual(ground.see(ITEMS, [], bag(9), bag(14)), [], "hers are all back: what comes now is not hers");
});

test("goods that came with nothing gone from the ground are not her own, whatever of hers still lies there", () => {
  const ground = new GroundGoods();
  ground.lay([{ item: "iron_ingot", count: 9 }], lying(2));
  assert.deepEqual(ground.see(ITEMS, lying(2), bag(0), bag(4)), []);
});

test("a stack of hers lying far off does not come off a gift picked up near", () => {
  const ground = new GroundGoods();
  ground.lay([{ item: "iron_ingot", count: 9 }], lying(5, 20));
  ground.see(ITEMS, [...lying(5, 20), ...lying(9)], bag(0), bag(0));
  assert.deepEqual(ground.see(ITEMS, lying(5, 20), bag(0), bag(9)), []);
});

type Read = readonly [at: number, dropped: ReturnType<typeof lying>, carried?: number];

/** Status reads, then a gift agreed: how many of `then`, listed two ticks in a row, may be it. */
function agreedAfter(reads: readonly Read[], then = 7) {
  const ground = new GroundGoods();
  for (const [at, dropped, carried = 0] of reads) ground.note({ droppedItems: dropped, inventory: bag(carried) }, at);
  ground.lay([{ item: "iron_ingot", count: 20 }], lying(then));
  const carried = bag(reads.at(-1)?.[2] ?? 0);
  ground.see(ITEMS, lying(then), carried, carried);
  ground.see(ITEMS, lying(then), carried, carried);
  return ground.giftLying("iron_ingot");
}

test("a gift's baseline is the oldest list kept, else what lies as it is read", () => {
  assert.deepEqual([
    agreedAfter([[1_000, []], [3_000, lying(7)]]),
    agreedAfter([[1_000, lying(7)], [3_000, lying(7)]]),
    agreedAfter([[1_000, lying(3)], [1_500, []], [3_000, lying(7)]]),
    agreedAfter([[3_000, lying(3)]]),
    agreedAfter([]),
  ], [7, 0, 7, 4, 0]);
});

test("the lists kept are bounded in time and count, and one that may lack some is not kept", () => {
  const full = Array.from({ length: 16 }, () => ({ name: "dirt", count: 1, distance: 3 }));
  const many: Read[] = Array.from({ length: 200 }, (_, at) => [at, at === 0 ? lying(7) : []]);
  assert.deepEqual([
    agreedAfter([[0, []], [70_000, lying(7)]]),
    agreedAfter([[1_000, lying(7)], [2_000, full]]),
    agreedAfter(many),
  ], [0, 0, 7]);
});

test("her drop and her own pick-up between the baseline and the agreement stay hers", () => {
  assert.deepEqual([
    agreedAfter([[1_000, [], 3], [3_000, lying(3), 0]], 12),
    agreedAfter([[1_000, lying(5), 0], [3_000, [], 5]], 5),
  ], [9, 5]);
});

test("a gain counts as a collect's while it runs and for two ticks after it", () => {
  const fallback = new CollectFallback();
  const view = { pending: new Map(), find: () => undefined, partners: new Map(), position: null };
  fallback.receiving("t");
  const tick = () => { const takes = fallback.takes("t"); fallback.readNow(view, 0); return takes; };
  assert.deepEqual([tick(), tick()], [true, true]);
  fallback.collectEnded("t");
  assert.deepEqual([tick(), tick(), tick()], [true, true, false]);
});

// The two clocks (monotonic-clock.ts header): the line's wall time is tested against the stored agreement, the watch runs on the monotonic reading.
const WALL = 1_700_000_000_000;

test("the collect watch runs 5 s from the monotonic reading of a line whose wall time is not before the agreement; an earlier line starts none", () => {
  const agreed: Trade = { ...trade(5), state: "agreed", agreedAt: WALL };
  const view = { pending: new Map(), find: () => agreed, partners: new Map([["Theo", { x: 1, y: 64, z: 0 }]]), position: { x: 0, y: 64, z: 0 } };
  const after = new CollectFallback();
  after.heard([agreed], "Theo", { now: 10_000, wallNow: WALL + 1_000 });
  assert.deepEqual([...after.readNow(view, 10_000 + COLLECT_WATCH_MS - 1)], [], "4.999 s after the line");
  assert.deepEqual([...after.readNow(view, 10_000 + COLLECT_WATCH_MS)], [agreed.id], "5 s after the line, however far the wall time is from the reading");
  const before = new CollectFallback();
  before.heard([agreed], "Theo", { now: 10_000, wallNow: WALL - 1 });
  assert.deepEqual([...before.readNow(view, 10_000 + 60_000)], [], "a line stamped before the agreement starts no watch");
});
