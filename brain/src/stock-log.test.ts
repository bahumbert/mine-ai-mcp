// The bot's stock: what it took from its chests and its old death piles, and what a death set aside (plan 2026-12-23-relation-score-range-a2 Task 4).
import assert from "node:assert/strict";
import test from "node:test";
import { fromChestsSince, stockLevels, type StockEvent } from "./stock-log.ts";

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
