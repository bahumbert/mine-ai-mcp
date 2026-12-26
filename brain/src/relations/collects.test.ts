import assert from "node:assert/strict";
import test from "node:test";
import type { BotSnapshot } from "../runtime-client.ts";
import type { NearbyMob } from "../status-snapshot.ts";
import { Arrivals, COLLECT_WATCH_MS, CollectFallback } from "./collects.ts";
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
    const left = a.withoutOwn(iron(tick), bag(carried), 0);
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
    assert.deepEqual([a.withoutOwn([], bag(3), 0), a.arrived(later, bag(3), none)], [[], []]);
  });
}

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
