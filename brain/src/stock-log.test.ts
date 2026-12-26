// The bot's stock: what it took from its chests and its old death piles, and what a death set aside (plan 2026-12-23-relation-score-range-a2 Task 4).
import assert from "node:assert/strict";
import test from "node:test";
import { arrivalsSince, eventsOfOrder, fromChestsSince, goneBy, madeBy, madeFromStock, stockLevels, type StockEvent } from "./stock-log.ts";

/** The levels a start and a list of events make, as a plain object for assert.deepEqual. */
const levels = (start: Record<string, number>, since: readonly StockEvent[]): Record<string, number> =>
  Object.fromEntries(stockLevels(new Map(Object.entries(start)), since));

test("a take adds to the stock of its item, and takes of one item add up", () => {
  assert.deepEqual(levels({ dirt: 4 }, [
    { kind: "taken", item: "dirt", count: 3 },
    { kind: "taken", item: "dirt", count: 2 },
    { kind: "taken", item: "oak_log", count: 5 },
  ]), { dirt: 9, oak_log: 5 });
});

test("a death empties the levels", () => {
  assert.deepEqual(levels({ dirt: 64 }, [{ kind: "died", deathAt: "death-1" }]), {});
});

test("the recovery of that death gives the start's level back and no more (start 20 dirt, died, 30 recovered: 20)", () => {
  assert.deepEqual(levels({ dirt: 20 }, [
    { kind: "died", deathAt: "death-1" },
    { kind: "recovered", item: "dirt", count: 30, deathAt: "death-1" },
  ]), { dirt: 20 });
});

test("a pile of an earlier death adds its count", () => {
  assert.deepEqual(levels({ dirt: 20 }, [
    { kind: "died", deathAt: "death-2" },
    { kind: "recovered", item: "dirt", count: 30, deathAt: "death-1" },
  ]), { dirt: 30 });
});

test("start 64 dirt, died, nothing recovered: 0", () => {
  assert.equal(levels({ dirt: 64 }, [{ kind: "died", deathAt: "death-1" }]).dirt ?? 0, 0);
});

test("the piles of one death give back its set-aside level once in all, however they come", () => {
  assert.deepEqual(levels({ dirt: 20 }, [
    { kind: "died", deathAt: "death-1" },
    { kind: "recovered", item: "dirt", count: 15, deathAt: "death-1" },
    { kind: "recovered", item: "dirt", count: 15, deathAt: "death-1" },
  ]), { dirt: 20 });
});

test("a take after a death is stock again from zero", () => {
  assert.deepEqual(levels({ dirt: 64 }, [{ kind: "died", deathAt: "death-1" }, { kind: "taken", item: "dirt", count: 10 }]), { dirt: 10 });
});

test("fromChestsSince counts takes and piles of an older death, not the pile of a death in the same list", () => {
  const since: readonly StockEvent[] = [
    { kind: "taken", item: "oak_log", count: 20 },
    { kind: "died", deathAt: "death-2" },
    { kind: "recovered", item: "oak_log", count: 7, deathAt: "death-2" },
    { kind: "recovered", item: "oak_log", count: 4, deathAt: "death-1" },
    { kind: "taken", item: "dirt", count: 9 },
  ];
  assert.equal(fromChestsSince(since, "oak_log"), 24);
  assert.equal(fromChestsSince(since, "dirt"), 9);
  assert.equal(fromChestsSince(since, "stone"), 0);
});

test("what arrives between two reads is the rise of the bag, above 0 only", () => {
  const seen = new Map([["oak_log", 10]]);
  assert.deepEqual(Object.fromEntries(arrivalsSince(seen, new Map([["oak_log", 15]]), [])), { oak_log: 5 });
  assert.deepEqual(Object.fromEntries(arrivalsSince(seen, new Map([["oak_log", 15]]), [{ kind: "taken", item: "oak_log", count: 3 }])), { oak_log: 2 }, "a take in the log is stock, not arrived");
  assert.deepEqual(Object.fromEntries(arrivalsSince(seen, new Map([["oak_log", 4]]), [])), {}, "a fall gives nothing");
});

test("a death sets aside only what the bag lost: each level becomes the smaller of it and what the bag holds after the respawn", () => {
  const died: StockEvent = { kind: "died", deathAt: "death-1", held: new Map([["dirt", 5], ["stone", 9]]) };
  assert.deepEqual(levels({ dirt: 20, stone: 3 }, [died]), { dirt: 5, stone: 3 });
  assert.deepEqual(levels({ dirt: 20 }, [died, { kind: "recovered", item: "dirt", count: 30, deathAt: "death-1" }]), { dirt: 20 }, "the pile gives back the 15 it held as stock, no more");
});

test("what arrived for an order is stock: a death sets it aside and its pile gives it back", () => {
  const arrived: StockEvent = { kind: "arrived", item: "oak_log", count: 5, order: {} };
  assert.deepEqual(levels({}, [arrived]), { oak_log: 5 });
  assert.equal(levels({}, [arrived, { kind: "died", deathAt: "death-1" }]).oak_log ?? 0, 0);
  assert.deepEqual(levels({}, [arrived, { kind: "died", deathAt: "death-1" }, { kind: "recovered", item: "oak_log", count: 5, deathAt: "death-1" }]), { oak_log: 5 });
});

test("an order's events are the shared ones and its own arrivals, not another order's", () => {
  const mine = {};
  const events: readonly StockEvent[] = [{ kind: "taken", item: "dirt", count: 1 }, { kind: "arrived", item: "dirt", count: 2, order: mine }, { kind: "arrived", item: "dirt", count: 4, order: {} }];
  assert.deepEqual(eventsOfOrder(events, mine), events.slice(0, 2));
});

test("arrivals around a death: before it only what the bag kept, after it only what came on top of the respawned bag", () => {
  const seen = new Map([["oak_log", 10]]);
  const lost: StockEvent = { kind: "died", deathAt: "death-1", held: new Map() };
  assert.deepEqual(Object.fromEntries(arrivalsSince(seen, new Map([["oak_log", 5]]), [lost])), { oak_log: 5 });
  const kept: StockEvent = { kind: "died", deathAt: "death-1", held: new Map([["oak_log", 13]]) };
  assert.deepEqual(Object.fromEntries(arrivalsSince(seen, new Map([["oak_log", 15]]), [kept])), { oak_log: 5 }, "3 before the death in the kept bag, 2 after it");
  assert.deepEqual(Object.fromEntries(arrivalsSince(seen, new Map([["oak_log", 15]]), [{ kind: "taken", item: "oak_log", count: 3 }, kept])), { oak_log: 2 }, "a take before the death is no arrival in a kept bag");
});

// What a craft makes from the bot's own materials is stock (plan 2026-12-23-relation-score-range-a3 Task 6).
const logs = (count: number) => (count > 0 ? [{ name: "oak_log", count }] : []);
const planks = (count: number) => (count > 0 ? [{ name: "oak_planks", count }] : []);
const sticks = (count: number) => (count > 0 ? [{ name: "stick", count }] : []);
/** The count of a kind in a bag given as a plain object. */
const bagOf = (bag: Record<string, number>) => (kind: string) => bag[kind] ?? 0;

const LOG = new Set(["oak_log"]);
const PLANKS = new Set(["oak_planks"]);
/** The levels at the order's start: 3 own logs. */
const LOG_LEVEL = new Map([["oak_log", 3]]);

test("3 own logs crafted to 12 planks: one made event of 12 with its log use; stock while the logs are below their level, not once they are back", () => {
  const made = madeBy(logs(3), planks(12), LOG);
  assert.deepEqual(made, [{ kind: "made", item: "oak_planks", count: 12, uses: [{ item: "oak_log", held: 3, used: 3 }] }]);
  assert.deepEqual(madeFromStock("oak_planks", made, LOG_LEVEL, bagOf({ oak_log: 0, oak_planks: 12 })), { count: 12, of: ["oak_log"] });
  assert.deepEqual(madeFromStock("oak_planks", made, LOG_LEVEL, bagOf({ oak_log: 3, oak_planks: 12 })), { count: 0, of: [] });
});

test("a material that is not a recipe input (a carried table set down by the craft) is no use: the made planks name only the logs", () => {
  const before = [...logs(3), { name: "crafting_table", count: 1 }];
  assert.deepEqual(madeBy(before, planks(12), LOG), [{ kind: "made", item: "oak_planks", count: 12, uses: [{ item: "oak_log", held: 3, used: 3 }] }]);
});

test("crafts from fetched logs after the own logs were used: the second craft's planks are not stock (the shortfall lends once)", () => {
  const since = [...madeBy(logs(3), planks(12), LOG), ...madeBy(logs(3), planks(12), LOG)];
  assert.deepEqual(madeFromStock("oak_planks", since, LOG_LEVEL, bagOf({ oak_log: 0, oak_planks: 24 })), { count: 12, of: ["oak_log"] });
});

test("own logs crafted, then 6 more fetched logs crafted into 24 planks: only the first 12 are stock", () => {
  const since = [...madeBy(logs(3), planks(12), LOG), ...madeBy(logs(6), planks(24), LOG)];
  assert.deepEqual(madeFromStock("oak_planks", since, LOG_LEVEL, bagOf({ oak_log: 0, oak_planks: 36 })), { count: 12, of: ["oak_log"] });
});

test("planks made from own logs, 8 made into sticks, 4 planks left: 4 planks are stock, and the sticks name the planks", () => {
  const first = madeBy(logs(3), planks(12), LOG);
  const second = madeBy(planks(12), [...planks(4), ...sticks(4)], PLANKS);
  assert.deepEqual(second, [{ kind: "made", item: "stick", count: 4, uses: [{ item: "oak_planks", held: 12, used: 8 }] }]);
  const bag = bagOf({ oak_log: 0, oak_planks: 4, stick: 4 });
  assert.deepEqual(madeFromStock("oak_planks", [...first, ...second], LOG_LEVEL, bag), { count: 4, of: ["oak_log"] });
  assert.deepEqual(madeFromStock("stick", [...first, ...second], LOG_LEVEL, bag), { count: 4, of: ["oak_planks"] });
});

test("fetched planks used first: 16 planks held, 8 used into sticks, the 12 own planks keep 8 of stock", () => {
  const first = madeBy(logs(3), planks(12), LOG);
  const second = madeBy(planks(16), [...planks(8), ...sticks(4)], PLANKS);
  assert.deepEqual(madeFromStock("oak_planks", [...first, ...second], LOG_LEVEL, bagOf({ oak_log: 0, oak_planks: 8, stick: 4 })), { count: 8, of: ["oak_log"] });
});

test("everything is own stock: 4 planks and 1 log, the log made into 4 planks, all 8 planks made into 16 sticks: the 16 sticks are stock", () => {
  const start = new Map([["oak_planks", 4], ["oak_log", 1]]);
  const events = [...madeBy([...planks(4), ...logs(1)], planks(8), LOG), ...madeBy(planks(8), sticks(16), PLANKS)];
  assert.deepEqual(madeFromStock("stick", events, start, bagOf({ stick: 16 })), { count: 16, of: ["oak_planks"] });
});

test("start 4 planks and 1 log, the log made into 4 planks, 4 planks fetched (12 held), 8 used into 16 sticks: 8 sticks are fetched and 8 are stock", () => {
  const start = new Map([["oak_planks", 4], ["oak_log", 1]]);
  const events = [...madeBy([...planks(4), ...logs(1)], planks(8), LOG), ...madeBy(planks(12), [...planks(4), ...sticks(16)], PLANKS)];
  assert.deepEqual(madeFromStock("stick", events, start, bagOf({ oak_planks: 4, stick: 16 })), { count: 8, of: ["oak_planks"] });
});

test("own logs crafted, the planks stored and the death's pile recovered: the made planks are stock again", () => {
  const events: readonly StockEvent[] = [
    ...madeBy(logs(3), planks(12), LOG),
    { kind: "died", deathAt: "death-1" },
    { kind: "recovered", item: "oak_planks", count: 12, deathAt: "death-1" },
  ];
  assert.deepEqual(madeFromStock("oak_planks", events, LOG_LEVEL, bagOf({ oak_log: 0, oak_planks: 12 })), { count: 12, of: ["oak_log"] });
});

test("made stock a death leaves in the bag stays stock (keepInventory)", () => {
  const events: readonly StockEvent[] = [...madeBy(logs(3), planks(12), LOG), { kind: "died", deathAt: "death-1", held: new Map([["oak_planks", 12]]) }];
  assert.deepEqual(madeFromStock("oak_planks", events, LOG_LEVEL, bagOf({ oak_log: 0, oak_planks: 12 })), { count: 12, of: ["oak_log"] });
});

test("each life has its own shortfall: after a death that lost 40 logs, planks made from logs fetched since are not stock", () => {
  const events: readonly StockEvent[] = [{ kind: "died", deathAt: "death-1", held: new Map() }, ...madeBy(logs(3), planks(12), LOG)];
  assert.deepEqual(madeFromStock("oak_planks", events, new Map([["oak_log", 40]]), bagOf({ oak_log: 0, oak_planks: 12 })), { count: 0, of: [] });
});

test("own logs crafted before a death stay what they were made from, and a take after it lends its own shortfall", () => {
  const events: readonly StockEvent[] = [...madeBy(logs(3), planks(12), LOG), { kind: "died", deathAt: "death-1", held: new Map([["oak_planks", 12]]) }, { kind: "taken", item: "oak_log", count: 5 }, ...madeBy([...logs(5), ...planks(12)], planks(32), LOG)];
  assert.deepEqual(madeFromStock("oak_planks", events, LOG_LEVEL, bagOf({ oak_log: 0, oak_planks: 32 })), { count: 32, of: ["oak_log"] });
});

test("logs taken from a chest and crafted are stock: the level holds the take", () => {
  const since: readonly StockEvent[] = [{ kind: "taken", item: "oak_log", count: 3 }, ...madeBy(logs(3), planks(12), LOG)];
  assert.deepEqual(madeFromStock("oak_planks", since, new Map(), bagOf({ oak_log: 0, oak_planks: 12 })), { count: 12, of: ["oak_log"] });
});

// A craft is judged on the levels and the bag of its own time (plan 2026-12-23-relation-score-range-a6 Task 27).
const arrivedLogs = (count: number): StockEvent => ({ kind: "arrived", item: "oak_log", count, order: {} });
/** `held`: the logs in the bag when the claim was written. */
const claimedLogs = (count: number, held: number): StockEvent => ({ kind: "claimed", item: "oak_log", count, held, order: {} });
/** 10 logs made into 40 planks. */
const CRAFTED_TEN = madeBy(logs(10), planks(40), LOG);
const OWN_TEN = { oak_log: 10 };
const PLANKS_MADE = { item: "oak_planks", expected: { count: 40, of: ["oak_log"] } };
const PLANKS_FETCHED = { item: "oak_planks", expected: { count: 0, of: [] } };

/** `start`: the levels at the order's start; `held`: the bag now; `item`: what is asked what of it was made of own stock. */
const AT_ITS_OWN_TIME: readonly { readonly name: string; readonly start: Record<string, number>; readonly events: readonly StockEvent[]; readonly held: Record<string, number>; readonly item: string; readonly expected: { readonly count: number; readonly of: readonly string[] } }[] = [
  { name: "own logs crafted, then 5 arrive and 15 are claimed: the planks stay own stock", start: OWN_TEN,
    events: [...CRAFTED_TEN, arrivedLogs(5), claimedLogs(15, 5)], held: { oak_log: 5, oak_planks: 40 }, ...PLANKS_MADE },
  { name: "a claim and a death after a craft are both given back to the level the craft saw", start: OWN_TEN,
    events: [...CRAFTED_TEN, arrivedLogs(5), claimedLogs(5, 5), { kind: "died", deathAt: "death-1", held: new Map([["oak_planks", 40]]) }], held: { oak_planks: 40 }, ...PLANKS_MADE },
  { name: "what a claim took of a level lent to a craft is spent with it: a later craft draws its own shortfall", start: { oak_planks: 4 },
    events: [
      ...madeBy(planks(4), sticks(8), PLANKS),
      { kind: "arrived", item: "oak_planks", count: 4, order: {} },
      { kind: "claimed", item: "oak_planks", count: 8, held: 4, order: {} },
      { kind: "taken", item: "oak_planks", count: 4 },
      ...madeBy(planks(8), [{ name: "chest", count: 1 }], PLANKS),
    ], held: { chest: 1, stick: 8 }, item: "chest", expected: { count: 1, of: ["oak_planks"] } },
  // Fetched logs made into planks, then more logs come from a chest or a pile, and what arrived has left the bag again.
  { name: "a take after a craft of fetched logs leaves its planks fetched", start: {},
    events: [...CRAFTED_TEN, { kind: "taken", item: "oak_log", count: 10 }, arrivedLogs(5)], held: { oak_log: 10, oak_planks: 40 }, ...PLANKS_FETCHED },
  { name: "an older death's pile after a craft of fetched logs leaves its planks fetched", start: {},
    events: [...CRAFTED_TEN, { kind: "recovered", item: "oak_log", count: 10, deathAt: "death-0" }, arrivedLogs(5)], held: { oak_log: 10, oak_planks: 40 }, ...PLANKS_FETCHED },
  { name: "the pile of the death before a craft of fetched logs, recovered after it, leaves its planks fetched", start: OWN_TEN,
    events: [{ kind: "died", deathAt: "death-1" }, ...CRAFTED_TEN, { kind: "recovered", item: "oak_log", count: 10, deathAt: "death-1" }, arrivedLogs(5)], held: { oak_log: 10, oak_planks: 40 }, ...PLANKS_FETCHED },
  { name: "a claim gives a craft back only what it took off the level: planks of fetched logs stay fetched", start: {},
    events: [...CRAFTED_TEN, claimedLogs(10, 0)], held: { oak_planks: 40 }, ...PLANKS_FETCHED },
  // Plan 2026-12-23-relation-score-range-a7 Task 28: a craft before a claim is judged on the bag the claim saw.
  { name: "logs fetched after a claim do not stand in for the own logs a craft before it used", start: OWN_TEN,
    events: [...CRAFTED_TEN, arrivedLogs(5), claimedLogs(15, 5)], held: { oak_log: 15, oak_planks: 40 }, ...PLANKS_MADE },
  { name: "what left the bag after a claim is not in the count the craft is judged on", start: OWN_TEN,
    events: [...CRAFTED_TEN, arrivedLogs(5), claimedLogs(15, 15), { kind: "gone", item: "oak_log", count: 15 }], held: { oak_planks: 40 }, ...PLANKS_MADE },
  { name: "logs the claim saw back in the bag leave the planks made before it free, the later craft of claimed logs too", start: { oak_log: 15 },
    events: [...madeBy(logs(15), [...logs(12), ...planks(12)], LOG), arrivedLogs(5), claimedLogs(8, 22), ...madeBy([...logs(22), ...planks(12)], [...logs(15), ...planks(40)], LOG)],
    held: { oak_log: 15, oak_planks: 40 }, ...PLANKS_FETCHED },
  { name: "an older death's pile between a craft and the claim is off the bag the craft saw", start: OWN_TEN,
    events: [...CRAFTED_TEN, { kind: "recovered", item: "oak_log", count: 10, deathAt: "death-0" }, claimedLogs(5, 10)], held: { oak_log: 10, oak_planks: 40 }, ...PLANKS_MADE },
  { name: "a death and its own pile between a craft and the claim put nothing in the bag the craft did not hold", start: OWN_TEN,
    events: [...CRAFTED_TEN, { kind: "died", deathAt: "death-1", held: new Map([["oak_planks", 40]]) }, { kind: "recovered", item: "oak_log", count: 10, deathAt: "death-1" }, claimedLogs(5, 10)],
    held: { oak_log: 10, oak_planks: 40 }, ...PLANKS_FETCHED },
];
for (const { name, start, events, held, item, expected } of AT_ITS_OWN_TIME) {
  test(name, () => {
    assert.deepEqual(madeFromStock(item, events, new Map(Object.entries(start)), bagOf(held)), expected);
  });
}

test("what a step let go is each fall of the bag beyond what its crafts took, one craft's two outputs counted once", () => {
  assert.deepEqual(goneBy(logs(10), logs(4), []), [{ kind: "gone", item: "oak_log", count: 6 }]);
  assert.deepEqual(goneBy(logs(3), logs(5), []), [], "a rise is no loss");
  const crafted = madeBy(logs(10), [...logs(6), ...planks(12), ...sticks(4)], LOG);
  assert.equal(crafted.length, 2);
  assert.deepEqual(goneBy(logs(10), [...logs(1), ...planks(12), ...sticks(4)], crafted), [{ kind: "gone", item: "oak_log", count: 5 }]);
});

test("a before and after with no rise make no made event", () => {
  assert.deepEqual(madeBy(logs(3), logs(2), LOG), []);
  assert.deepEqual(madeBy(logs(3), [], LOG), []);
  assert.deepEqual(madeBy([], [], LOG), []);
});
