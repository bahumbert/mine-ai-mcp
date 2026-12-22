// Tests of the told answer of a get_items whose every item is carried already (plan 2026-12-22-get-what-is-missing Task 1): told once per item and objective, walks otherwise.
import assert from "node:assert/strict";
import test from "node:test";
import type { BotSnapshot } from "../runtime-client.ts";
import { carried } from "../gathering/stacks.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { shippedFoods } from "../testing-foods.ts";
import { contextFor } from "./skill-fixtures.test.ts";

type Stack = BotSnapshot["inventory"][number];
const get = (items: { item: string; count: number }[]) => ({ skill: "get_items" as const, items });
const ask = (item: string, count: number) => get([{ item, count }]);
const KEY = "get_items:oak_log";

/** A bot at 0 64 0 holding `inventory`, its simulated inventory on so a collect adds what it gives. */
function runtimeWith(inventory: readonly Stack[]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [...inventory] };
  return runtime;
}

/** Whether the answer is the told one: done, told, and nothing sent to the runtime. */
function assertTold(result: { readonly status: string; readonly told?: true; readonly detail?: string }, runtime: FakeRuntime): void {
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(result.told, true, JSON.stringify(result));
  assert.deepEqual(runtime.submitted, [], "a told answer sends nothing");
}

/** The detail of a done answer (the tests of a told answer read it after `assertTold`). */
const detailOf = (result: { readonly status: string; readonly detail?: string }): string | undefined => result.status === "done" ? result.detail : undefined;
const toldOf = (result: { readonly status: string; readonly told?: true }): boolean => result.status === "done" && result.told === true;

/** A walk: no told mark, and the runtime was sent calls (rows that care about the key assert it themselves). */
function assertWalks(result: { readonly status: string; readonly told?: true }, runtime: FakeRuntime): void {
  assert.notEqual(result.told, true, JSON.stringify(result));
  assert.notEqual(runtime.submitted.length, 0, "a walk sends its calls");
}

test("20 oak_log carried for 16 asked: told, the detail names the carried count and the count after, the set gains the item and keeps an explore key", async () => {
  const runtime = runtimeWith([{ name: "oak_log", count: 20 }]);
  const toldItems = new Set(["mob:1:2"]);
  const result = await runStep(ask("oak_log", 16), contextFor(runtime, { toldItems }));
  assertTold(result, runtime);
  assert.equal(detailOf(result), "not fetched, you already carry 20 oak_log, which is all this step asked for: go on with your next step. Only if you need more than that, this get_items sent again brings you to 36 oak_log");
  assert.deepEqual([...toldItems].sort(), [KEY, "mob:1:2"]);
});

test("an item already told walks at a smaller count too: done, 28 carried", async () => {
  const runtime = runtimeWith([{ name: "oak_log", count: 20 }]);
  const result = await runStep(ask("oak_log", 8), contextFor(runtime, { toldItems: new Set([KEY]) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.notEqual(result.told, true);
  assert.equal(carried(runtime.snapshot.inventory, "oak_log"), 28);
});

test("15 oak_log carried for 16 asked: walks, 31 carried", async () => {
  const runtime = runtimeWith([{ name: "oak_log", count: 15 }]);
  const toldItems = new Set<string>();
  const result = await runStep(ask("oak_log", 16), contextFor(runtime, { toldItems }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.notEqual(result.told, true);
  assert.equal(carried(runtime.snapshot.inventory, "oak_log"), 31);
  assert.equal(toldItems.has(KEY), false);
});

test("10 and 6 oak_log in two stacks count as 16: told", async () => {
  const runtime = runtimeWith([{ name: "oak_log", count: 10 }, { name: "oak_log", count: 6 }]);
  const result = await runStep(ask("oak_log", 16), contextFor(runtime, { toldItems: new Set<string>() }));
  assertTold(result, runtime);
  assert.equal(detailOf(result), "not fetched, you already carry 16 oak_log, which is all this step asked for: go on with your next step. Only if you need more than that, this get_items sent again brings you to 32 oak_log");
});

test("the same item listed twice adds its counts: 10 and 10 oak_log against 16 carried walks", async () => {
  const runtime = runtimeWith([{ name: "oak_log", count: 16 }]);
  const toldItems = new Set<string>();
  const result = await runStep(get([{ item: "oak_log", count: 10 }, { item: "oak_log", count: 10 }]), contextFor(runtime, { toldItems }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assertWalks(result, runtime);
  assert.equal(toldItems.has(KEY), false);
});

test("20 oak_log carried and 2 dirt asked beside 16 oak_log: walks, 36 oak_log and 2 dirt", async () => {
  const runtime = runtimeWith([{ name: "oak_log", count: 20 }]);
  const result = await runStep(get([{ item: "oak_log", count: 16 }, { item: "dirt", count: 2 }]), contextFor(runtime, { toldItems: new Set<string>() }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.notEqual(result.told, true);
  assert.equal(carried(runtime.snapshot.inventory, "oak_log"), 36);
  assert.equal(carried(runtime.snapshot.inventory, "dirt"), 2);
});

test("20 oak_log and 5 dirt with oak_log told before: told, both items named in the asked order", async () => {
  const runtime = runtimeWith([{ name: "oak_log", count: 20 }, { name: "dirt", count: 5 }]);
  const toldItems = new Set([KEY]);
  const result = await runStep(get([{ item: "oak_log", count: 16 }, { item: "dirt", count: 2 }]), contextFor(runtime, { toldItems }));
  assertTold(result, runtime);
  assert.equal(detailOf(result), "not fetched, you already carry 20 oak_log, 5 dirt, which is all this step asked for: go on with your next step. Only if you need more than that, this get_items sent again brings you to 36 oak_log, 7 dirt");
  assert.equal(toldItems.has("get_items:dirt"), true);
});

test("10 bread asked as food for 5: walks and fails with no chest holding food known", async () => {
  const runtime = runtimeWith([{ name: "bread", count: 10 }]);
  runtime.food = shippedFoods();
  const toldItems = new Set<string>();
  const result = await runStep(ask("food", 5), contextFor(runtime, { toldItems }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(toldOf(result), false);
  assert.match(result.detail, /no chest you know holds food/u);
  assert.equal(toldItems.size, 0);
});

test("10 bread and 20 oak_log asked as 16 oak_log and 5 food: the logs are walked for, then the food fails", async () => {
  const runtime = runtimeWith([{ name: "bread", count: 10 }, { name: "oak_log", count: 20 }]);
  runtime.food = shippedFoods();
  const toldItems = new Set<string>();
  const result = await runStep(get([{ item: "oak_log", count: 16 }, { item: "food", count: 5 }]), contextFor(runtime, { toldItems }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(toldOf(result), false);
  assert.match(result.detail, /no chest you know holds food/u);
  assert.equal(carried(runtime.snapshot.inventory, "oak_log"), 36, "the logs were gathered before the food");
  assert.equal(toldItems.has(KEY), false);
});

test("iron_helmet worn and nothing carried: walks (this proves the check only: the fake collects a helmet)", async () => {
  const runtime = runtimeWith([]);
  runtime.snapshot = { ...runtime.snapshot, armour: { worn: [{ slot: "head", item: "iron_helmet" }, { slot: "torso", item: null }, { slot: "legs", item: null }, { slot: "feet", item: null }], carried: [] } };
  const result = await runStep(ask("iron_helmet", 1), contextFor(runtime, { toldItems: new Set<string>() }));
  assertWalks(result, runtime);
});

/** The wear bound: at most 16 uses or 10 % left is nearly worn (walks); one use more is not (told). Each side of both maxima. */
const WEAR_BOUNDS: [item: string, remaining: number, maximum: number, told: boolean][] = [
  ["iron_pickaxe", 25, 250, false],
  ["iron_pickaxe", 26, 250, true],
  ["wooden_pickaxe", 16, 59, false],
  ["wooden_pickaxe", 17, 59, true],
];
for (const [item, remaining, maximum, told] of WEAR_BOUNDS) {
  test(`${item} with ${remaining} of ${maximum} uses left is ${told ? "not worn: told" : "nearly worn: walks"}`, async () => {
    const runtime = runtimeWith([{ name: item, count: 1, durability: { remaining, maximum } }]);
    const toldItems = new Set<string>();
    const result = await runStep(ask(item, 1), contextFor(runtime, { toldItems }));
    if (told) {
      assertTold(result, runtime);
      assert.equal(detailOf(result), `not fetched, you already carry 1 ${item}, which is all this step asked for: go on with your next step. Only if you need more than that, this get_items sent again brings you to 2 ${item}`);
    } else {
      assertWalks(result, runtime);
    }
    assert.equal(toldItems.has(`get_items:${item}`), told);
  });
}

test("two iron_pickaxe, one worn with 5 uses and one with 200 of 250: told, the detail counts both and the one that is not worn", async () => {
  const runtime = runtimeWith([
    { name: "iron_pickaxe", count: 1, durability: { remaining: 5, maximum: 250 } },
    { name: "iron_pickaxe", count: 1, durability: { remaining: 200, maximum: 250 } },
  ]);
  const result = await runStep(ask("iron_pickaxe", 1), contextFor(runtime, { toldItems: new Set<string>() }));
  assertTold(result, runtime);
  assert.equal(detailOf(result), "not fetched, you already carry 2 iron_pickaxe, which is all this step asked for: go on with your next step. Only if you need more than that, this get_items sent again brings you to 3 iron_pickaxe");
});

test("20 oak_log carried with no toldItems in the context: walks, done", async () => {
  const runtime = runtimeWith([{ name: "oak_log", count: 20 }]);
  const result = await runStep(ask("oak_log", 16), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.notEqual(result.told, true);
  assert.equal(carried(runtime.snapshot.inventory, "oak_log"), 36);
});

test("20 oak_log carried, the signal aborted during the status read: stopped, no key", async () => {
  const abort = new AbortController();
  class AbortOnStatus extends FakeRuntime {
    override async status() {
      abort.abort();
      return super.status();
    }
  }
  const runtime = new AbortOnStatus();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 20 }] };
  const toldItems = new Set<string>();
  const result = await runStep(ask("oak_log", 16), contextFor(runtime, { toldItems, signal: abort.signal }));
  assert.equal(result.status, "stopped", JSON.stringify(result));
  assert.equal(toldItems.has(KEY), false);
});
