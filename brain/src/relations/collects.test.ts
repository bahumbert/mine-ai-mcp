import assert from "node:assert/strict";
import test from "node:test";
import type { BotSnapshot } from "../runtime-client.ts";
import type { NearbyMob } from "../status-snapshot.ts";
import { Arrivals, COLLECT_WATCH_MS, CollectFallback, GroundGoods } from "./collects.ts";
import { owedItems, proposeTrade } from "./trade.ts";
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

const iron = (count: number) => (count > 0 ? [{ item: "iron_ingot", count }] : []);

/**
 * Ayla, owed 16 iron and holding none, takes `asked` out of her chest. `ticks`: what the bag gained at each tick, and
 * "told" where the chest's answer comes, `gave`.
 */
function takenFromChest(o: { readonly asked: number; readonly gave: number; readonly ticks: readonly (number | "told")[] }) {
  const a = new Arrivals();
  const t = trade(16);
  a.start(t, bag(0));
  const told = a.takingOut(iron(o.asked), bag(0));
  let carried = 0;
  const paid: number[] = [];
  for (const tick of o.ticks) {
    if (tick === "told") { told(iron(o.gave)); continue; }
    const left = [...a.notMine(), ...a.withoutOwn(iron(tick), bag(carried), 0)];
    a.explain(left);
    carried += tick;
    paid.push(left.reduce((sum, gain) => sum + gain.count, 0));
  }
  return { paid, unseen: a.arrived({ ...t, received: iron(paid.reduce((sum, n) => sum + n, 0)) }, bag(carried), none) };
}

for (const [how, o, paid] of [
  ["seen by a tick before the chest's answer", { asked: 5, gave: 5, ticks: [5, "told", 0] }, [0, 0]],
  ["seen by the tick after it", { asked: 5, gave: 5, ticks: ["told", 5] }, [0]],
  ["seen by the second tick after it: the first read the bag before", { asked: 5, gave: 5, ticks: ["told", 0, 5] }, [0, 0]],
  ["with the partner's 3 in the same gain", { asked: 5, gave: 5, ticks: ["told", 8] }, [3]],
  ["with the partner's 3 before them", { asked: 5, gave: 5, ticks: [3, 5, "told", 0] }, [0, 3, 0]],
  ["the chest held only 2, the partner gave 3 meanwhile", { asked: 5, gave: 2, ticks: [3, "told", 2] }, [0, 3]],
  ["the withdrawal was cut, the partner gave 3 meanwhile", { asked: 5, gave: 0, ticks: [3, "told", 0] }, [0, 3]],
  ["given on before any tick saw them: a later gain is a payment", { asked: 5, gave: 5, ticks: ["told", 0, 0, 5] }, [0, 0, 5]],
] as const satisfies readonly (readonly [string, Parameters<typeof takenFromChest>[0], readonly number[]])[]) {
  test(`what I take out of my chest is mine by count, ${how}`, () => {
    assert.deepEqual(takenFromChest(o), { paid: [...paid], unseen: [] });
  });
}

test("a tick with no baseline finds what I took out of my chest in the bag: it is waited for no longer", () => {
  const a = new Arrivals();
  const t = trade(5);
  a.start(t, bag(0));
  a.takingOut(iron(5), bag(0))(iron(5));
  a.rebase([t], bag(5));
  assert.deepEqual(a.withoutOwn(iron(5), bag(5), 0), iron(5));
});

for (const [how, counts] of [
  ["the decision that agrees it", (a, later) => { a.foundBack(bag(3)); a.start(later, bag(3)); }],
  ["its first tick", (a, later) => { a.start(later, bag(3)); a.rebase([later], bag(3)); }],
] as const satisfies readonly (readonly [string, (a: Arrivals, later: Trade) => void])[]) {
  test(`a partner's items read as my chest's, and no trade left to count them, pay nothing of a later trade, counted from ${how}`, () => {
    const a = new Arrivals();
    a.start(trade(5), bag(0));
    const told = a.takingOut(iron(5), bag(0));
    assert.deepEqual(a.withoutOwn(iron(3), bag(0), 0), []);
    told([]);
    const later = trade(5);
    counts(a, later);
    assert.deepEqual([a.notMine(), a.withoutOwn([], bag(3), 0), a.arrived(later, bag(3), none)], [[], [], []]);
  });
}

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

test("her own toss that somebody else takes leaves the gift beside it whole, also while she picks some of the gift up", () => {
  for (const [taken, bagThen, left] of [[lying(9), 0, 9], [lying(7), 2, 7]] as const) {
    const ground = new GroundGoods();
    ground.lay([{ item: "iron_ingot", count: 9 }], []);
    ground.see(ITEMS, lying(9), bag(5), bag(5));
    ground.see(ITEMS, lying(14), bag(5), bag(0));
    assert.equal(ground.giftLoaded("iron_ingot"), 9, "5 of the 14 are her toss");
    assert.deepEqual(ground.see(ITEMS, taken, bag(0), bag(bagThen)), []);
    assert.equal(ground.giftLoaded("iron_ingot"), left);
  }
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

/** What the tick after the cut shows: a hostile `hostile` blocks away (its place), and the nearest mob of a species. */
interface AfterCut {
  readonly now: number;
  /** Each cut's monotonic reading; absent: one, at 0. */
  readonly cuts?: readonly number[];
  readonly stands?: number;
  readonly partner?: number;
  readonly hostile?: number;
  readonly mob?: { readonly hostile: boolean; readonly distance: number };
  readonly looked?: boolean;
}

/** A collect of an agreed trade cut while the bot stood at x 0 (`looked` false: no tick saw it), then what is due `now`. */
function dueAfterCut(o: AfterCut): string[] {
  const agreed: Trade = { ...trade(5), state: "agreed", agreedAt: WALL };
  const at = (x: number) => ({ x, y: 64, z: 0 });
  const fallback = new CollectFallback();
  const sees = (x: number, mobs: NearbyMob[], hostiles: { name: string; position: ReturnType<typeof at> }[]): void => fallback.look({ position: at(x), mobs, hostiles });
  if (o.looked !== false) sees(0, [], []);
  for (const cutAt of o.cuts ?? [0]) fallback.cut(agreed.id, cutAt);
  if (o.looked !== false) sees(o.stands ?? 0, o.mob === undefined ? [] : [{ name: "seen", count: 1, ...o.mob }], o.hostile === undefined ? [] : [{ name: "skeleton", position: at((o.stands ?? 0) + o.hostile) }]);
  const view = { pending: new Map(), find: () => agreed, partners: new Map([["Theo", at(o.partner ?? 100)]]), position: at(o.stands ?? 0) };
  return [...fallback.readNow(view, o.now)];
}

test("a cut collect is due after 5 s by the spot of the cut: up to 6 blocks from it, wherever the partner is", () => {
  const id = trade(5).id;
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS - 1 }), [], "4.999 s");
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS }), [id], "5 s, partner 100 blocks off");
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS, stands: 6 }), [id], "6 blocks from the spot");
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS, stands: 7, partner: 7 }), [], "7 blocks from the spot, the partner beside");
});

test("a cut collect waits for a hostile beyond contact range, and is dropped 5 minutes after the first cut", () => {
  const id = trade(5).id;
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS, hostile: 8 }), [], "a hostile at 8");
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS, hostile: 9 }), [id], "a hostile at 9");
  assert.deepEqual(dueAfterCut({ now: 5 * 60_000 - 1 }), [id], "1 ms before 5 minutes");
  assert.deepEqual(dueAfterCut({ now: 5 * 60_000 }), [], "5 minutes: the goods are gone");
  assert.deepEqual(dueAfterCut({ now: 5 * 60_000, cuts: [0, 4 * 60_000] }), [], "a second cut does not start the 5 minutes again");
});

test("a hostile mob within contact range holds a cut collect though no hostile place is told; a harmless one does not", () => {
  const id = trade(5).id;
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS, mob: { hostile: true, distance: 8 } }), []);
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS, mob: { hostile: true, distance: 9 } }), [id]);
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS, mob: { hostile: false, distance: 2 } }), [id]);
});

test("a cut with no known position falls back to the partner rule", () => {
  const id = trade(5).id;
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS, looked: false, partner: 6 }), [id]);
  assert.deepEqual(dueAfterCut({ now: COLLECT_WATCH_MS, looked: false, partner: 7 }), []);
});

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

type Dropped = NonNullable<BotSnapshot["droppedItems"]>;
const here = { x: 0, y: 64, z: 0 };
const dirt = (count: number, distance: number): Dropped => Array.from({ length: count }, () => ({ name: "dirt", count: 1, distance }));

/** A fallback over one agreed trade of Theo's, 1 block from me. `tick` runs a tick as the controller does: the look, the bag read, then the starts. */
function heldOver(agreed: Trade, find: () => Trade = () => agreed) {
  const view = { pending: new Map<string, "give" | "collect">(), find, partners: new Map([["Theo", { x: 1, y: 64, z: 0 }]]), position: here };
  const fallback = new CollectFallback();
  const taken: unknown[] = [];
  const tick = (now: number, dropped: Dropped): string[] => {
    fallback.look({ position: here, mobs: [], hostiles: [], droppedItems: dropped });
    const read = [...fallback.readNow(view, now)];
    fallback.start(view, now, (h) => { taken.push(h); });
    return read;
  };
  return { fallback, taken, tick };
}

test("a watch that runs out with no owed goods lying reads the bag once, then holds; a line of the partner or a payment decides again", () => {
  const owing: Trade = { ...trade(5), state: "agreed", agreedAt: WALL };
  const { fallback, tick, taken } = heldOver(owing);
  fallback.heard([owing], "Theo", { now: 0, wallNow: WALL });
  assert.deepEqual([4_999, 5_000, 6_000, 9_000].map((now) => tick(now, []).length), [0, 1, 0, 0], "read at the run-out, then held");
  fallback.heard([owing], "Theo", { now: 9_000, wallNow: WALL + 9_000 });
  assert.deepEqual([13_999, 14_000, 15_000].map((now) => tick(now, []).length), [0, 1, 0], "one read 5 s after the line");
  fallback.paid(owing.id, false);
  assert.deepEqual([20_000, 25_000].map((now) => tick(now, []).length), [0, 0], "paid: no watch, no read");
  fallback.heard([owing], "Theo", { now: 26_000, wallNow: WALL + 26_000 });
  assert.deepEqual([30_999, 31_000, 32_000].map((now) => tick(now, []).length), [0, 1, 0], "a line after a payment watches again");
  assert.deepEqual(taken, [], "nothing lay, so nothing was collected");
});

test("a status listing goods of a complete list: none within 6 blocks holds the collect; a list cut short (16 entries, all within 6) does not", () => {
  const owing: Trade = { ...trade(5), state: "agreed", agreedAt: WALL };
  const cases: [string, Dropped, number][] = [
    ["15 other items within 3 blocks: complete, no iron", dirt(15, 3), 0],
    ["16 other items all within 6 blocks: cut short, the collect comes as before", dirt(16, 3), 1],
    ["16 entries, the farthest 20 blocks off, no iron: complete", [...dirt(15, 3), { name: "dirt", count: 1, distance: 20 }], 0],
    ["iron 7 blocks off: out of the radius, the list complete", [{ name: "iron_ingot", count: 5, distance: 7 }], 0],
    ["iron exactly 6 blocks off: within the radius", [{ name: "iron_ingot", count: 5, distance: 6 }], 1],
    ["16 entries, the farthest exactly 6 blocks off: not beyond the radius, so may be cut short", [...dirt(15, 3), { name: "dirt", count: 1, distance: 6 }], 1],
  ];
  for (const [how, dropped, collects] of cases) {
    const { fallback, tick, taken } = heldOver(owing);
    fallback.heard([owing], "Theo", { now: 0, wallNow: WALL });
    tick(COLLECT_WATCH_MS, dropped);
    assert.equal(taken.length, collects, how);
  }
});

test("owed goods partly on the ground: held until 10 s after the watch ran out; all of them lying takes the collect at once", () => {
  const owing: Trade = { ...trade(5), get: [{ item: "iron_ingot", count: 5 }, { item: "bread", count: 1 }], state: "agreed", agreedAt: WALL };
  const bread: Dropped = [{ name: "bread", count: 1, distance: 2 }];
  const both: Dropped = [...bread, { name: "iron_ingot", count: 5, distance: 2 }];
  const cases: [string, (now: number) => Dropped, number][] = [
    ["the iron never listed: the collect comes 10 s after the run-out", () => bread, 3 * COLLECT_WATCH_MS],
    ["the iron listed 4 s after the run-out: at once", (now) => (now >= 9_000 ? both : bread), 9_000],
    ["all listed at the run-out", () => both, COLLECT_WATCH_MS],
  ];
  for (const [how, lyingAt, when] of cases) {
    const { fallback, tick, taken } = heldOver(owing);
    fallback.heard([owing], "Theo", { now: 0, wallNow: WALL });
    let takenAt: number | null = null;
    for (let now = 1_000; now <= 16_000; now += 1_000) {
      tick(now, lyingAt(now));
      if (taken.length > 0 && takenAt === null) takenAt = now;
    }
    assert.equal(takenAt, when, how);
    assert.deepEqual(taken, [{ kind: "collect", tradeId: owing.id, items: owedItems(owing) }], how);
  }
});

test("a line while partly held does not restart the 10 s: the collect comes 10 s from when the bread first lay", () => {
  const owing: Trade = { ...trade(5), get: [{ item: "iron_ingot", count: 5 }, { item: "bread", count: 1 }], state: "agreed", agreedAt: WALL };
  const bread: Dropped = [{ name: "bread", count: 1, distance: 2 }];
  const { fallback, tick, taken } = heldOver(owing);
  fallback.heard([owing], "Theo", { now: 0, wallNow: WALL });
  let takenAt: number | null = null;
  for (let now = 1_000; now <= 16_000; now += 1_000) {
    if (now === 8_000) fallback.heard([owing], "Theo", { now, wallNow: WALL + now });
    tick(now, bread);
    if (taken.length > 0 && takenAt === null) takenAt = now;
  }
  assert.equal(takenAt, 15_000, "from the first tick the bread lay (5 s run-out + 10 s), not from the line at 8 s");
});

test("a bot's gift to me is held like a swap: nothing of it lying holds the collect, its goods lying take it", () => {
  const gift: Trade = { ...trade(5), give: [], state: "agreed", agreedAt: WALL };
  const { fallback, tick, taken } = heldOver(gift);
  fallback.heard([gift], "Theo", { now: 0, wallNow: WALL });
  tick(COLLECT_WATCH_MS, []);
  assert.equal(taken.length, 0, "held: no iron lies");
  tick(6_000, [{ name: "iron_ingot", count: 5, distance: 2 }]);
  assert.equal(taken.length, 1, "the iron lies: the collect comes");
});

test("a cut collect is never held: its goods not listed nearby, the cut pick-up still runs at its watch", () => {
  const owing: Trade = { ...trade(5), state: "agreed", agreedAt: WALL };
  const { fallback, tick, taken } = heldOver(owing);
  fallback.heard([owing], "Theo", { now: 0, wallNow: WALL });
  fallback.cut(owing.id, 0);
  tick(COLLECT_WATCH_MS, []);
  assert.equal(taken.length, 1, "a cut collect is not held for goods");
});

test("a player's gift is never held: with only its bread lying it is collected at once, not held 10 s for the iron", () => {
  const gift: Trade = { ...trade(5), give: [], get: [{ item: "iron_ingot", count: 5 }, { item: "bread", count: 1 }], state: "agreed", agreedAt: WALL };
  const bread: Dropped = [{ name: "bread", count: 1, distance: 2 }];
  const { fallback, tick, taken } = heldOver(gift);
  fallback.expect(gift.id, 0, 600_000);
  tick(1_000, bread);
  assert.equal(taken.length, 1, "the gift's bread lies: the collect comes now");
});

test("a trade that ends while its collect is held leaves nothing: a later line of the partner or a tick takes no collect and reads no bag for it", () => {
  const owing: Trade = { ...trade(5), state: "agreed", agreedAt: WALL };
  const ended: Trade = { ...owing, state: "cancelled", endedAt: WALL + 1_000 };
  let book: Trade = owing;
  const { fallback, tick, taken } = heldOver(owing, () => book);
  fallback.heard([owing], "Theo", { now: 0, wallNow: WALL });
  assert.equal(tick(COLLECT_WATCH_MS, []).length, 1, "the watch runs out: one bag read, then held");
  fallback.forget(owing.id);
  book = ended;
  fallback.heard([ended], "Theo", { now: 9_000, wallNow: WALL + 9_000 });
  assert.deepEqual([9_000, 14_000, 20_000].map((now) => tick(now, []).length), [0, 0, 0], "no bag read for the ended trade");
  assert.deepEqual(taken, [], "no collect for the ended trade");
});
