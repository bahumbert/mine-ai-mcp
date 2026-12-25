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
