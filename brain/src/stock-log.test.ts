// The bot's stock: what it took from its chests and its old death piles, and what a death set aside (plan 2026-12-23-relation-score-range-a2 Task 4).
import assert from "node:assert/strict";
import test from "node:test";
import { arrivalsSince, fromChestsSince, madeBy, madeFromStock, shortfallLevels, stockLevels, type StockEvent } from "./stock-log.ts";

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

// What a craft makes from the bot's own materials is stock (plan 2026-12-23-relation-score-range-a3 Task 6).
const logs = (count: number) => (count > 0 ? [{ name: "oak_log", count }] : []);
const planks = (count: number) => (count > 0 ? [{ name: "oak_planks", count }] : []);
const sticks = (count: number) => (count > 0 ? [{ name: "stick", count }] : []);
/** The level of a kind as the start and the takes give it. */
const levelOf = (levelsMap: ReadonlyMap<string, number>) => (kind: string) => levelsMap.get(kind) ?? 0;
/** The count of a kind in a bag given as a plain object. */
const bagOf = (bag: Record<string, number>) => (kind: string) => bag[kind] ?? 0;

const LOG = new Set(["oak_log"]);
const PLANKS = new Set(["oak_planks"]);
const LOG_LEVEL = levelOf(new Map([["oak_log", 3]]));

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
  const level = levelOf(shortfallLevels(start, events));
  assert.deepEqual(madeFromStock("stick", events, level, bagOf({ stick: 16 })), { count: 16, of: ["oak_planks"] });
});

test("start 4 planks and 1 log, the log made into 4 planks, 4 planks fetched (12 held), 8 used into 16 sticks: 8 sticks are fetched and 8 are stock", () => {
  const start = new Map([["oak_planks", 4], ["oak_log", 1]]);
  const events = [...madeBy([...planks(4), ...logs(1)], planks(8), LOG), ...madeBy(planks(12), [...planks(4), ...sticks(16)], PLANKS)];
  const level = levelOf(shortfallLevels(start, events));
  assert.deepEqual(madeFromStock("stick", events, level, bagOf({ oak_planks: 4, stick: 16 })), { count: 8, of: ["oak_planks"] });
});

test("own logs crafted, the planks stored and the death's pile recovered: the made planks are stock again", () => {
  const events: readonly StockEvent[] = [
    ...madeBy(logs(3), planks(12), LOG),
    { kind: "died", deathAt: "death-1" },
    { kind: "recovered", item: "oak_planks", count: 12, deathAt: "death-1" },
  ];
  const level = levelOf(shortfallLevels(new Map([["oak_log", 3]]), events));
  assert.deepEqual(madeFromStock("oak_planks", events, level, bagOf({ oak_log: 0, oak_planks: 12 })), { count: 12, of: ["oak_log"] });
});

test("logs taken from a chest and crafted are stock: the level holds the take", () => {
  const since: readonly StockEvent[] = [{ kind: "taken", item: "oak_log", count: 3 }, ...madeBy(logs(3), planks(12), LOG)];
  const level = levelOf(stockLevels(new Map(), since));
  assert.deepEqual(madeFromStock("oak_planks", since, level, bagOf({ oak_log: 0, oak_planks: 12 })), { count: 12, of: ["oak_log"] });
});

test("a before and after with no rise make no made event", () => {
  assert.deepEqual(madeBy(logs(3), logs(2), LOG), []);
  assert.deepEqual(madeBy(logs(3), [], LOG), []);
  assert.deepEqual(madeBy([], [], LOG), []);
});
