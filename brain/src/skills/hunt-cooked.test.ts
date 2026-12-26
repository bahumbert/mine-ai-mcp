// A `hunt` step for a cooked item: the mob's raw drop is hunted and cooked, or the step fails before any walk (plan 2026-12-16-l6-food-first Task 3, spec D3).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import type { KnownHerd } from "../memory.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { shippedFoods } from "../testing-foods.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const cow: MobWhereabouts = { mob: "cow", hostile: false, loaded: 2, drops: [{ item: "beef", chance: 1, food: 3 }, { item: "leather", chance: 1, food: null }] };
const chicken: MobWhereabouts = { mob: "chicken", hostile: false, loaded: 1, drops: [{ item: "chicken", chance: 1, food: 2 }, { item: "feather", chance: 1, food: null }] };

/** A bot with a furnace and coal, the shipped foods, cooked beef and mutton that smelt from the raw ones, and these animals. */
function huntWorld(whereabouts: readonly MobWhereabouts[] = [cow, chicken]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.food = shippedFoods();
  runtime.smelting = { cooked_beef: ["beef"], cooked_mutton: ["mutton"] };
  runtime.mobDrops = { mutton: [{ mob: "sheep", chance: 1, hostile: false, loaded: 1 }], beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }] };
  runtime.whereabouts = Object.fromEntries(whereabouts.map((entry) => [entry.mob, entry]));
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "coal", count: 8 }, { name: "furnace", count: 1 }] };
  return runtime;
}

const context = (runtime: FakeRuntime, signal?: AbortSignal) => ({ ...contextFor(runtime, signal === undefined ? {} : { signal }), hostileInterruptions: new HostileInterruptions(() => 0) });
const hunt = (runtime: FakeRuntime, mob: string, drop: string, count: number, signal?: AbortSignal) => runStep({ skill: "hunt", mob, drop, count }, context(runtime, signal));
const calls = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
const tools = (runtime: FakeRuntime) => runtime.submitted.map((call) => call.tool);
const carried = (runtime: FakeRuntime, item: string) => runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
const detailOf = (result: { status: string; detail?: string }) => result.detail ?? "";

test("a hunt of a cow for cooked_beef hunts beef, then cooks it: 5 asked gives 5 cooked", async () => {
  const runtime = huntWorld();
  const result = await hunt(runtime, "cow", "cooked_beef", 5);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "collect_mob_drop").map((input) => [input.mob_name, input.drop_name, input.count]), [["cow", "beef", 5]]);
  assert.deepEqual(tools(runtime).filter((tool) => tool !== "navigate"), ["collect_mob_drop", "smelt_item"]);
  assert.equal(carried(runtime, "cooked_beef"), 5);
  assert.equal(carried(runtime, "beef"), 0);
  assert.match(detailOf(result), /^got 5 beef from cow; /u);
});

test("a cooking that fails fails the step and leads with the raw food carried; the next get_items cooks it without a hunt", async () => {
  const runtime = huntWorld();
  runtime.failNext.smelt_item = { error: "[SMELT_NO_FUEL] the furnace has no fuel" };
  const result = await hunt(runtime, "cow", "cooked_beef", 5);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /^5 beef carried \(hunted from cow\), not cooked: /u);
  assert.match(detailOf(result), /SMELT_NO_FUEL.*; get_items cooked_beef cooks what is carried$/u);
  assert.equal(carried(runtime, "beef"), 5);
  const before = runtime.submitted.length;
  const next = await runStep({ skill: "get_items", items: [{ item: "cooked_beef", count: 5 }] }, context(runtime));
  assert.equal(next.status, "done", JSON.stringify(next));
  assert.deepEqual(runtime.submitted.slice(before).map((call) => call.tool).filter((tool) => tool !== "navigate"), ["smelt_item"]);
  assert.equal(carried(runtime, "cooked_beef"), 5);
});

// A hunt for what the mob never drops fails before any action; the last sentence names the mobs that give the item or what smelts into it.
for (const { name, mob, drop, sources, detail } of [
  { name: "a cooked item of another mob names the mob of its raw food", mob: "chicken", drop: "cooked_mutton", sources: undefined,
    detail: "[HUNT_NOT_ITS_DROP] chicken never drops cooked_mutton: it drops chicken, feather. mutton comes from sheep" },
  { name: "the last sentence is left out when no mob is known for the item", mob: "chicken", drop: "cooked_mutton", sources: {},
    detail: "[HUNT_NOT_ITS_DROP] chicken never drops cooked_mutton: it drops chicken, feather" },
  { name: "an item with no smelting names the mobs that drop it itself", mob: "cow", drop: "blaze_rod", sources: { blaze_rod: [{ mob: "blaze", chance: 1, hostile: true, loaded: 0 }] },
    detail: "[HUNT_NOT_ITS_DROP] cow never drops blaze_rod: it drops beef, leather. blaze_rod comes from blaze" },
]) {
  test(`a hunt of ${mob} for ${drop} fails before any action: ${name}`, async () => {
    const runtime = huntWorld();
    if (sources !== undefined) runtime.mobDrops = sources;
    assert.deepEqual(await hunt(runtime, mob, drop, 2), { status: "failed", detail });
    assert.deepEqual(runtime.submitted, []);
  });
}

test("after a hunt that is not the mob's drop, the hunt of the mob that gives it runs", async () => {
  const runtime = huntWorld();
  await hunt(runtime, "chicken", "cooked_mutton", 2);
  const sheep = await hunt(runtime, "sheep", "mutton", 2);
  assert.equal(sheep.status, "done", JSON.stringify(sheep));
  assert.deepEqual(calls(runtime, "collect_mob_drop").map((input) => [input.mob_name, input.drop_name, input.count]), [["sheep", "mutton", 2]]);
});

// Each read the step waits for ends it when the signal fires during it: nothing is sent after (T13).
for (const { read, mob, drop } of [
  { read: "mobWhereabouts", mob: "cow", drop: "cooked_beef" },
  { read: "smeltingRecipes", mob: "cow", drop: "cooked_beef" },
  { read: "mobSources", mob: "chicken", drop: "cooked_mutton" },
] as const) {
  test(`a hunt of ${mob} for ${drop} aborted during the ${read} read is stopped and sends nothing`, async () => {
    const runtime = huntWorld();
    const controller = new AbortController();
    const original = (runtime[read] as (...input: never[]) => Promise<unknown>).bind(runtime);
    (runtime as unknown as Record<string, unknown>)[read] = async (...input: never[]) => { const answer = await original(...input); controller.abort(); return answer; };
    assert.deepEqual(await hunt(runtime, mob, drop, 2, controller.signal), { status: "stopped" });
    assert.deepEqual(runtime.submitted, []);
  });
}

test("a mob that drops the asked item is hunted as today: no smelt, the same call", async () => {
  const runtime = huntWorld();
  const result = await hunt(runtime, "cow", "beef", 3);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(result, { status: "done", detail: "got 3 beef from cow" });
  assert.deepEqual(tools(runtime), ["collect_mob_drop"]);
});

test("a drops read that fails, lists no mob or no drops leaves the hunt as today: the runtime judges the drop", async () => {
  const unread = huntWorld();
  unread.failReads = true;
  assert.equal((await hunt(unread, "cow", "cooked_beef", 1)).status, "done");
  assert.deepEqual(calls(unread, "collect_mob_drop").map((input) => input.drop_name), ["cooked_beef"]);
  const unlisted = huntWorld([]);
  await hunt(unlisted, "cow", "cooked_beef", 1);
  assert.deepEqual(calls(unlisted, "collect_mob_drop").map((input) => input.drop_name), ["cooked_beef"]);
  const noDrops = huntWorld([{ mob: "cow", hostile: false, loaded: 2 }]);
  await hunt(noDrops, "cow", "cooked_beef", 1);
  assert.deepEqual(calls(noDrops, "collect_mob_drop").map((input) => input.drop_name), ["cooked_beef"]);
});

// Plan 2026-12-20-goal-met-reads-done Task 5 (h): the hunt answered succeeded, then the stop came: the step is done (it read stopped before), nothing is cooked after the stop.
test("a hunt aborted after the raw drop was gained is done, not cooked: the raw food stays carried and no smelt is sent", async () => {
  const runtime = huntWorld();
  const controller = new AbortController();
  runtime.succeedEffects.collect_mob_drop = () => controller.abort();
  const result = await hunt(runtime, "cow", "cooked_beef", 5, controller.signal);
  assert.deepEqual(result, { status: "done", detail: "got 5 beef from cow; not cooked: stopped" });
  assert.deepEqual(tools(runtime), ["collect_mob_drop"]);
  assert.equal(carried(runtime, "beef"), 5);
});

test("a hunt for a cooked item stopped before the hunt answered is stopped", async () => {
  const runtime = huntWorld();
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await hunt(runtime, "cow", "cooked_beef", 5, controller.signal), { status: "stopped" });
  assert.deepEqual(tools(runtime), []);
});

// (e) and (f): a part-done hunt (1 of 3, the target no longer loaded) is done partly with the source leads, and is never cooked.
const notLoaded = "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight.";
const oneOfThree = () => ({ status: "partial" as const, error: notLoaded, result: { status: "partial", error: notLoaded } });

// The asked drop itself, and a raw drop hunted for a cooked item (never cooked: no get_items, no smelt).
for (const drop of ["beef", "cooked_beef"]) test(`a part-done hunt for ${drop} is done partly with the source leads appended, and cooks nothing`, async () => {
  const runtime = huntWorld();
  runtime.failNext.collect_mob_drop = oneOfThree();
  const result = await hunt(runtime, "cow", drop, 3);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal("partly" in result && result.partly, true);
  assert.match(detailOf(result), /^part done: \[HUNT_TARGET_NOT_LOADED\] No loaded cow to hunt in sight\. \(.*hunted cow for beef/u);
  assert.deepEqual(tools(runtime).filter((tool) => tool !== "navigate"), ["collect_mob_drop"]);
});

test("a part-done hunt whose source read is stopped keeps the part done answer", async () => {
  const runtime = huntWorld();
  const controller = new AbortController();
  runtime.failNext.collect_mob_drop = oneOfThree();
  const original = runtime.mobSources.bind(runtime);
  runtime.mobSources = async (...input) => { const answer = await original(...input); controller.abort(); return answer; };
  const result = await hunt(runtime, "cow", "beef", 3, controller.signal);
  assert.deepEqual(result, { status: "done", partly: true, detail: `part done: ${notLoaded}` });
});

test("a refused hunt of the raw drop fails with the refusal as today, and nothing is cooked", async () => {
  const runtime = huntWorld();
  runtime.failNext.collect_mob_drop = { error: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight." };
  const result = await hunt(runtime, "cow", "cooked_beef", 5);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /^\[HUNT_TARGET_NOT_LOADED\] No loaded cow to hunt in sight\./u);
  assert.deepEqual(tools(runtime).filter((tool) => tool !== "navigate"), ["collect_mob_drop"]);
});

test("a cooked hunt's refusal leads with the herd", async () => {
  const now = Date.parse("2026-12-19T12:00:00.000Z");
  const clock = createFakeClock({ mode: "mocked", startMs: now });
  using _timers = clock.install();
  const herd: KnownHerd = { animal: "cow", x: 12, y: 64, z: -16, dimension: "minecraft:overworld", bredAt: new Date(now - 14 * 60_000).toISOString(), adultsNear: 2, youngNear: 1 };
  const runtime = huntWorld();
  runtime.failNext.collect_mob_drop = { error: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight." };
  const result = await runStep({ skill: "hunt", mob: "cow", drop: "cooked_beef", count: 5 }, { ...context(runtime), herds: () => [herd] });
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /^\[HUNT_TARGET_NOT_LOADED\] No loaded cow to hunt in sight\. \(you bred cow at 12 -16, 20 blocks away, 14 min ago; /u);
});
