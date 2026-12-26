// Tests of `get_items food`: the nearest food the bot knows, source by source (plan 2026-12-16-l6-food-first Task 2, spec D2).
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { SKILL_NAMES, stepKey } from "../actions.ts";
import { FailedSteps } from "../agent/failed-steps.ts";
import { hungerCause } from "../agent/hunger-watch.ts";
import { situationView } from "../agent/situation-options.ts";
import type { SituationInfo } from "../agent/situations.ts";
import { MAX_STEP_FAILURES } from "../mind.ts";
import { FOOD_SOURCE_TRIES } from "../gathering/limits.ts";
import { foodSources } from "../gathering/food-source.ts";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import type { KnownHerd } from "../memory.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { shippedFoods } from "../testing-foods.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const POINTS = minecraftData("1.21.4").foodsByName;
/** What each animal drops that is food, as the 1.21.4 loot tables give it, each dropped every time here (the rabbit's meat is a 0-1 roll in the game: **(unverified)** here, the loop reads the chance the runtime sends). */
const DROPS: Readonly<Record<string, string>> = { pig: "porkchop", cow: "beef", sheep: "mutton", rabbit: "rabbit" };
const NOT_LOADED = "[HUNT_TARGET_NOT_LOADED] No loaded animal remained.";
const FOOD_STEP = (count: number) => ({ skill: "get_items" as const, items: [{ item: "food", count }] });

type Row = readonly [number, number, number, string, string, number];

interface World {
  /** Animals in sight: name and distance. */
  readonly mobs?: readonly (readonly [string, number])[];
  /** Species with a kept place and none loaded: name and place. */
  readonly kept?: readonly (readonly [string, { x: number; z: number; distance: number }])[];
  readonly rows?: readonly Row[];
  readonly hunger?: number;
  readonly inventory?: readonly { name: string; count: number }[];
  readonly snapshot?: Partial<BotSnapshot>;
}

const whereaboutsOf = (mob: string, loaded: number): MobWhereabouts =>
  ({ mob, hostile: false, loaded, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, drops: [{ item: DROPS[mob]!, chance: 1, food: POINTS[DROPS[mob]!]!.foodPoints }] });

/** A bot at 0 64 0 with a furnace and fuel, the shipped foods, and this world; a withdraw puts what it asked in the inventory. */
function foodWorld(world: World = {}): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.food = shippedFoods();
  runtime.smelting = Object.fromEntries(Object.values(DROPS).map((raw) => [`cooked_${raw}`, [raw]]));
  runtime.mobDrops = Object.fromEntries(Object.entries(DROPS).map(([mob, item]) => [item, [{ mob, chance: 1, hostile: false, loaded: 1, biomes: ["plains"] }]]));
  const names = [...(world.mobs ?? []).map(([name]) => name), ...(world.kept ?? []).map(([name]) => name)];
  runtime.whereabouts = Object.fromEntries(names.map((name) => [name, whereaboutsOf(name, (world.mobs ?? []).some(([loaded]) => loaded === name) ? 1 : 0)]));
  runtime.queryBotData = async (sql) => (/FROM observed_claims|FROM placed_containers WHERE/u.test(sql) ? [] : world.rows ?? []);
  runtime.succeedEffects.use_container = (input) => {
    if (input.operation !== "withdraw") return;
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, count);
  };
  runtime.snapshot = {
    ...runtime.snapshot,
    food: world.hunger ?? 20,
    inventory: [{ name: "coal", count: 4 }, { name: "furnace", count: 1 }, ...(world.inventory ?? [])],
    mobs: (world.mobs ?? []).map(([name, distance]) => ({ name, kind: "animal" as const, hostile: false, count: 2, distance, position: { x: distance, y: 64, z: 0 } })),
    ...((world.kept ?? []).length === 0 ? {} : { sightings: world.kept!.map(([species, place]) => ({ species, places: [{ x: place.x, y: 64, z: place.z, distance: place.distance, minutesAgo: 3, count: 1 }] })) }),
    ...world.snapshot,
  };
  return runtime;
}

const context = (runtime: FakeRuntime, signal?: AbortSignal) => ({ ...contextFor(runtime, signal === undefined ? {} : { signal }), hostileInterruptions: new HostileInterruptions(() => 0) });
const getFood = (runtime: FakeRuntime, count: number, signal?: AbortSignal) => runStep(FOOD_STEP(count), context(runtime, signal));
const calls = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
const tools = (runtime: FakeRuntime) => runtime.submitted.map((call) => call.tool);
const carried = (runtime: FakeRuntime, item: string) => runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
const detailOf = (result: { status: string; detail?: string }) => result.detail ?? "";

test("raw beef carried is cooked: no walk, no hunt", async () => {
  const runtime = foodWorld({ inventory: [{ name: "beef", count: 3 }], snapshot: { foods: [{ name: "beef", count: 3, points: 3, saturation: 1.8, cooksInto: { name: "cooked_beef", points: 8 } }] } });
  const result = await getFood(runtime, 3);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(tools(runtime), ["smelt_item"]);
  assert.match(detailOf(result), /^got 3 food \(3 cooked_beef\)/u);
  assert.equal(carried(runtime, "cooked_beef"), 3);
});

test("pigs at 19 blocks and bread in a chest 40 away: the pigs", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19]], rows: [[40, 64, 0, "chest", "bread", 12]] });
  const result = await getFood(runtime, 5);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), []);
  assert.deepEqual(calls(runtime, "collect_mob_drop").map((input) => [input.drop_name, input.count]), [["porkchop", 5]]);
  assert.match(detailOf(result), /^got 5 food \(5 cooked_porkchop\)/u);
});

test("an eat source in another's structure is no source: the pigs are hunted, Theo's chests are not walked to", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19]] });
  const theoHouse = ["Theo", "structure", 8, 62, -3, 12, 68, 3, null, null, null, "2026-12-23T10:00:00.000Z"];
  runtime.queryBotData = async (sql) => {
    if (sql.includes("FROM observed_claims")) return [theoHouse];
    if (sql.includes("FROM placed_containers")) return [];
    return [[10, 64, 0, "chest", "bread", 12], [11, 64, 0, "chest", "apple", 3], [10, 64, 1, "chest", "carrot", 4]];
  };
  const result = await runStep(FOOD_STEP(5), { ...context(runtime), self: "Tester" });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), []);
  assert.deepEqual(calls(runtime, "collect_mob_drop").map((input) => [input.drop_name, input.count]), [["porkchop", 5]]);
});

test("a chest at 10 blocks and pigs at 19: the chest, and nothing is hunted when it holds enough", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19]], rows: [[10, 64, 0, "chest", "bread", 12]] });
  const result = await getFood(runtime, 5);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), [{ operation: "withdraw", x: 10, y: 64, z: 0, items: [{ item_name: "bread", count: 5 }] }]);
  assert.deepEqual(calls(runtime, "collect_mob_drop"), []);
  assert.match(detailOf(result), /^got 5 food \(5 bread\)/u);
});

test("a chest that gives 2 of 5: nothing is gathered for bread, the next source is asked for 3", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19]], rows: [[10, 64, 0, "chest", "bread", 2]] });
  const result = await getFood(runtime, 5);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => (input.items as { item_name: string; count: number }[])[0]), [{ item_name: "bread", count: 2 }]);
  assert.deepEqual(calls(runtime, "collect_mob_drop").map((input) => [input.drop_name, input.count]), [["porkchop", 3]]);
  assert.deepEqual(calls(runtime, "collect_block"), [], "no wheat, no crafting of bread");
  assert.match(detailOf(result), /^got 5 food \(3 cooked_porkchop, 2 bread\)/u);
});

test("two chests of bread are one source: one step takes from both, no other source is tried", async () => {
  const runtime = foodWorld({ mobs: [["pig", 90]], rows: [[10, 64, 0, "chest", "bread", 3], [20, 64, 0, "barrel", "bread", 4]] });
  const result = await getFood(runtime, 7);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => [input.x, (input.items as { count: number }[])[0]!.count]), [[10, 3], [20, 4]]);
});

test("a chest asked for fewer than it holds gives only what is asked", async () => {
  const runtime = foodWorld({ rows: [[10, 64, 0, "chest", "bread", 12]] });
  const result = await getFood(runtime, 4);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => (input.items as { count: number }[])[0]!.count), [4]);
  assert.equal(carried(runtime, "bread"), 4);
});

test("a hunt that fails after a chest gave something: the next source is tried", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19], ["cow", 60]], rows: [[10, 64, 0, "chest", "bread", 2]] });
  runtime.failNext.collect_mob_drop = { error: NOT_LOADED };
  const result = await getFood(runtime, 5);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "collect_mob_drop").map((input) => input.drop_name), ["porkchop", "beef"]);
  assert.match(detailOf(result), /^got 5 food \(3 cooked_beef, 2 bread\)/u);
});

test("the pigs vanish and the cows at 60 blocks are hunted", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19], ["cow", 60]] });
  runtime.failNext.collect_mob_drop = { error: NOT_LOADED };
  const result = await getFood(runtime, 2);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "collect_mob_drop").map((input) => input.drop_name), ["porkchop", "beef"]);
  assert.equal(carried(runtime, "cooked_beef"), 2);
});

test("three sources fail: a failure that says so, no fourth source, one walk back", async () => {
  const runtime = foodWorld({ mobs: [["pig", 60], ["cow", 70], ["rabbit", 80]], kept: [["sheep", { x: 50, z: 0, distance: 50 }]] });
  runtime.failures.collect_mob_drop = NOT_LOADED;
  const result = await getFood(runtime, 5);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "collect_mob_drop").map((input) => input.drop_name), ["mutton", "porkchop", "beef"]);
  assert.deepEqual(calls(runtime, "navigate").map((input) => [input.x, input.z]), [[50, 0], [0, 0]], "the walk to the kept place and the one walk back");
  assert.match(detailOf(result), /^\[HUNT_TARGET_NOT_LOADED\]/u, "nothing was got: the last source's reason leads");
});

test("a kept place only: the bot walks there and hunts", async () => {
  const runtime = foodWorld({ kept: [["sheep", { x: 120, z: 30, distance: 124 }]] });
  const result = await getFood(runtime, 2);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(tools(runtime).filter((tool) => tool !== "smelt_item"), ["navigate", "collect_mob_drop", "navigate"]);
  assert.deepEqual([calls(runtime, "navigate")[0]!.x, calls(runtime, "navigate")[0]!.z, calls(runtime, "navigate")[0]!.range], [120, 30, 1]);
  assert.equal(calls(runtime, "collect_mob_drop")[0]!.drop_name, "mutton");
  assert.match(detailOf(result), /^got 2 food \(2 cooked_mutton\)/u);
});

test("a walk to a kept place that fails is a refusal of that source: the next one is tried", async () => {
  const runtime = foodWorld({ mobs: [["pig", 300]], kept: [["sheep", { x: 50, z: 0, distance: 50 }]] });
  runtime.failNext.navigate = { error: "[NAVIGATION_FAILED] no route" };
  const result = await getFood(runtime, 2);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "collect_mob_drop").map((input) => input.drop_name), ["porkchop"]);
});

// The other animals that give no source (a fish, penned animals) are in the table of food-source.test.ts.
test("a hostile mob only: nothing known, the failure says so and no action is sent", async () => {
  const runtime = foodWorld({ snapshot: { mobs: [{ name: "zombie", kind: "hostile" as const, hostile: true, count: 3, distance: 8 }] } });
  runtime.whereabouts = { zombie: { mob: "zombie", hostile: true, loaded: 3, drops: [{ item: "rotten_flesh", chance: 1, food: 4 }] } };
  const result = await getFood(runtime, 5);
  assert.deepEqual(result, { status: "failed", detail: "no chest you know holds food and no animal that gives some is near or was seen lately: explore for one" });
  assert.deepEqual(runtime.submitted, []);
});

for (const { hunger, drop, calledTools } of [
  { hunger: 2, drop: "porkchop", calledTools: ["collect_mob_drop"] },
  { hunger: 14, drop: "cooked_porkchop", calledTools: ["collect_mob_drop", "smelt_item"] },
]) {
  test(`hunger ${hunger} under the bot's own rule: ${drop} is asked for`, async () => {
    const rule = { allow: "emergency_only" as const, hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 };
    const runtime = foodWorld({ mobs: [["pig", 19]], hunger, snapshot: { rawFood: rule } });
    const result = await getFood(runtime, 3);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(tools(runtime), calledTools);
    assert.match(detailOf(result), new RegExp(`^got 3 food \\(3 ${drop}\\)`, "u"));
  });
}

test("an inventory full during the hunt ends the step: no other source is tried", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19], ["cow", 60]] });
  runtime.failNext.collect_mob_drop = { error: "[INVENTORY_FULL] All 36 inventory slots are occupied" };
  const result = await getFood(runtime, 5);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(calls(runtime, "collect_mob_drop").length, 1);
  assert.match(detailOf(result), /INVENTORY_FULL/u);
  assert.equal((result as { sourceFailure?: true }).sourceFailure, undefined);
});

test("a refused get_items hunt leads with the herd", async () => {
  const now = Date.parse("2026-12-19T12:00:00.000Z");
  const clock = createFakeClock({ mode: "mocked", startMs: now });
  using _timers = clock.install();
  const herd: KnownHerd = { animal: "cow", x: 12, y: 64, z: -16, dimension: "minecraft:overworld", bredAt: new Date(now - 14 * 60_000).toISOString(), adultsNear: 2, youngNear: 1 };
  const runtime = foodWorld({ mobs: [["cow", 60]] });
  runtime.failNext.collect_mob_drop = { error: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained." };
  // The plain item step, not the food step: its gathering context is `{ ...context }`, so the herds reach the hunt's refusal.
  const result = await runStep({ skill: "get_items", items: [{ item: "beef", count: 2 }] }, { ...context(runtime), herds: () => [herd] });
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /\(you bred cow at 12 -16, 20 blocks away, 14 min ago; /u);
});

test("an abort before the second source stops the step; what the first gave stays carried", async () => {
  const controller = new AbortController();
  const runtime = foodWorld({ mobs: [["pig", 19]], rows: [[10, 64, 0, "chest", "bread", 2]] });
  const withdraw = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => { withdraw(input); controller.abort(); };
  const result = await getFood(runtime, 5, controller.signal);
  assert.deepEqual(result, { status: "stopped" });
  assert.equal(carried(runtime, "bread"), 2);
  assert.deepEqual(calls(runtime, "collect_mob_drop"), []);
});

test("a failed read of the foods fails saying so, and the next ask reads again", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19]] });
  runtime.failReads = true;
  const failed = await getFood(runtime, 2);
  assert.equal(failed.status, "failed");
  assert.match(detailOf(failed), /could not read which items are food/u);
  assert.deepEqual(runtime.submitted, []);
  runtime.failReads = false;
  const result = await getFood(runtime, 2);
  assert.equal(result.status, "done", JSON.stringify(result));
});

test("a named food keeps today's calls: the foods and the animals are never read", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19]] });
  let foodReads = 0;
  let animalReads = 0;
  const foods = runtime.foods;
  runtime.foods = async () => { foodReads += 1; return foods(); };
  const whereabouts = runtime.mobWhereabouts.bind(runtime);
  runtime.mobWhereabouts = async (mobs) => { animalReads += 1; return whereabouts(mobs); };
  const result = await runStep({ skill: "get_items", items: [{ item: "cooked_porkchop", count: 2 }] }, context(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual([foodReads, animalReads], [0, 0]);
  assert.deepEqual(tools(runtime), ["collect_mob_drop", "smelt_item"]);
});

test("food beside other items: the others are fetched first, food after, one detail", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19]] });
  const result = await runStep({ skill: "get_items", items: [{ item: "food", count: 2 }, { item: "oak_log", count: 3 }] }, context(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(tools(runtime).slice(0, 1), ["collect_block"]);
  assert.deepEqual(calls(runtime, "collect_mob_drop").length, 1);
  assert.match(detailOf(result), /got 3 oak_log/u);
  assert.match(detailOf(result), /got 2 food \(2 cooked_porkchop\)/u);
});

test("nothing known: the step fails, an explore runs after it, and the failed food step sent again counts as the same step", async () => {
  const runtime = foodWorld();
  const failed = await getFood(runtime, 5);
  assert.equal(failed.status, "failed");
  assert.equal((await runStep({ skill: "explore", toward: "east", chunks: 8 }, context(runtime))).status, "done", "the next step runs from the state the failure left");
  const failures = new FailedSteps();
  const objective = { text: "get food", requester: "Bob", purpose: null };
  for (const count of [5, 2]) failures.remember(objective, "get_items food", stepKey(FOOD_STEP(count)), detailOf(failed), null, null, { inWindow: null });
  const earlier = failures.earlier(runtime.snapshot).find((failure) => failure.key === stepKey(FOOD_STEP(9)));
  assert.ok(earlier !== undefined && earlier.count >= MAX_STEP_FAILURES && !earlier.changed, "refused as any step failed twice with nothing changed, whatever the count");
  assert.equal(failures.earlier(runtime.snapshot).some((failure) => failure.key === stepKey({ skill: "get_items", items: [{ item: "bread", count: 5 }] })), false);
});

/** A context that records every `heading` call (a walk's target, then null when it ends). */
function recordingContext(runtime: FakeRuntime, signal: AbortSignal) {
  const headings: ({ readonly x: number; readonly z: number } | null)[] = [];
  return { headings, context: { ...context(runtime, signal), heading: (target: { readonly x: number; readonly z: number } | null) => { headings.push(target); } } };
}

test("an abort during the walk to a kept place stops the step, clears the heading and hunts nothing", async () => {
  const controller = new AbortController();
  const runtime = foodWorld({ kept: [["sheep", { x: 50, z: 0, distance: 50 }]] });
  runtime.succeedEffects.navigate = () => controller.abort();
  const { headings, context: recording } = recordingContext(runtime, controller.signal);
  assert.deepEqual(await runStep(FOOD_STEP(2), recording), { status: "stopped" });
  assert.deepEqual(calls(runtime, "collect_mob_drop"), []);
  assert.equal(calls(runtime, "navigate").length, 1, "no walk back after a stop");
  assert.equal(headings.at(-1), null);
});

// Plan 2026-12-20-goal-met-reads-done Task 5: the walk back answered before the stop, so the food got is the step's answer (it read stopped before); Task 6b words the stopped walk back.
test("an abort during the one walk back leaves the step done and keeps what the chest gave", async () => {
  const controller = new AbortController();
  const runtime = foodWorld({ rows: [[40, 64, 0, "chest", "bread", 4]] });
  const withdraw = runtime.succeedEffects.use_container!;
  // `use_container` walks to its chest itself: the bot stands there after it, so the only `navigate` is the walk back.
  runtime.succeedEffects.use_container = (input) => { withdraw(input); runtime.snapshot = { ...runtime.snapshot, position: { x: 40, y: 64, z: 0 } }; };
  runtime.succeedEffects.navigate = () => controller.abort();
  const { headings, context: recording } = recordingContext(runtime, controller.signal);
  assert.deepEqual(await runStep(FOOD_STEP(2), recording), { status: "done", detail: "got 2 food (2 bread)" });
  assert.equal(calls(runtime, "navigate").length, 1, "the walk back, never sent twice");
  assert.equal(carried(runtime, "bread"), 2);
  assert.equal(headings.at(-1), null);
});

// Walk back stopped after a chest gave `held` bread (plan 2026-12-20-goal-met-reads-done Task 6b (c)): all 4 got and alive reads done, and the
// next get_items finishes with no walk; 4 got then a death (inventory cleared) reads stopped; 2 of 4 reads failed with the gain, as with no stop.
for (const [held, death, expected] of [[4, false, "done"], [4, true, "stopped"], [2, false, "failed"]] as const) test(`a food walk back stopped after a chest gave ${held} bread, ${death ? "with a death" : "alive"}: ${expected}`, async () => {
  const controller = new AbortController();
  const runtime = foodWorld({ rows: [[40, 64, 0, "chest", "bread", held]] });
  const withdraw = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => { withdraw(input); runtime.snapshot = { ...runtime.snapshot, position: { x: 40, y: 64, z: 0 } }; };
  runtime.failNext.navigate = { status: "failed", error: "Stopped on the way back.", effect: () => {
    if (death) runtime.snapshot = { ...runtime.snapshot, inventory: [] };
    controller.abort();
  } };
  const result = await getFood(runtime, 4, controller.signal);
  assert.equal(result.status, expected, JSON.stringify(result));
  if (expected === "done") assert.equal(detailOf(result), "got 4 food (4 bread); the walk back was stopped: go_to back to where the fetch began");
  if (expected === "stopped") assert.deepEqual(result, { status: "stopped" });
  if (expected === "failed") assert.match(detailOf(result), /^got 2 of 4 food \(2 bread\)/u);
  assert.equal(calls(runtime, "navigate").length, 1, "the walk back was sent once, then stopped");
  assert.equal(carried(runtime, "bread"), death ? 0 : held);
  if (expected === "done") {
    // The next action from that end state finishes: the bread is carried, so the same get_items walks nowhere and gets nothing.
    assert.deepEqual(await runStep({ skill: "get_items", items: [{ item: "bread", count: 0 }] }, contextFor(runtime)), { status: "done", detail: "got 0 bread, now carrying 4 bread (had everything)" });
    assert.equal(calls(runtime, "navigate").length, 1, "no second walk");
  }
});

test("an abort during the read of the foods or of the sources stops the step before any action", async () => {
  const readingFoods = new AbortController();
  const first = foodWorld({ mobs: [["pig", 19]] });
  const foods = first.foods;
  first.foods = async () => { readingFoods.abort(); return foods(); };
  assert.deepEqual(await getFood(first, 5, readingFoods.signal), { status: "stopped" });
  assert.deepEqual(first.submitted, []);
  const readingSources = new AbortController();
  const second = foodWorld({ mobs: [["pig", 19]] });
  const whereabouts = second.mobWhereabouts.bind(second);
  second.mobWhereabouts = async (mobs) => { readingSources.abort(); return whereabouts(mobs); };
  assert.deepEqual(await getFood(second, 5, readingSources.signal), { status: "stopped" });
  assert.deepEqual(second.submitted, []);
});

test("three sources that each gave part and a fourth known: the failure says the tries ran out, never that no source is known", async () => {
  const runtime = foodWorld({ rows: [[10, 64, 0, "chest", "bread", 2], [20, 64, 0, "chest", "cooked_beef", 2], [30, 64, 0, "chest", "apple", 2], [40, 64, 0, "chest", "cooked_mutton", 2]] });
  const result = await getFood(runtime, 20);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(calls(runtime, "use_container").length, FOOD_SOURCE_TRIES);
  assert.match(detailOf(result), /^got 6 of 20 food \(.*\); stopped after 3 food sources: ask again for the rest/u);
  assert.doesNotMatch(detailOf(result), /no other food source is known/u);
});

test("a chest whose withdraw fails is refused as a source: the next one is tried", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19]], rows: [[10, 64, 0, "chest", "bread", 12]] });
  runtime.failNext.use_container = { error: "[CONTAINER_TRANSFER_FAILED] the chest holds none now" };
  const result = await getFood(runtime, 2);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(calls(runtime, "use_container").length, 1);
  assert.deepEqual(calls(runtime, "collect_mob_drop").map((input) => input.drop_name), ["porkchop"]);
  assert.match(detailOf(result), /^got 2 food \(2 cooked_porkchop\)/u);
});

/** The hungry menu of this world, read as the decision host reads it (its `foodSources`, `situationView`). */
async function hungryMenuOf(runtime: FakeRuntime) {
  const foods = await foodSources(runtime, null, runtime.snapshot, new AbortController().signal);
  const info: SituationInfo = { kind: "hungry", cause: hungerCause({ food: 4 }), raisedAt: 0, food: 4 };
  return situationView({ info, snapshot: runtime.snapshot, places: [], objective: null, ordinary: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", deaths: { total: 0, atNight: 0 }, night: false, timeOfDay: 6_000, foods }).options;
}

test("the hungry menu's sighting form runs", async () => {
  const runtime = foodWorld({ hunger: 4, kept: [["cow", { x: 120, z: 30, distance: 124 }]] });
  const option = (await hungryMenuOf(runtime)).find(({ label }) => label.startsWith("hunt the nearest food animal"));
  assert.ok(option !== undefined, "the menu offers the kept place");
  const result = await runStep(JSON.parse(option.form), context(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(tools(runtime).filter((tool) => tool !== "smelt_item"), ["navigate", "collect_mob_drop", "navigate"]);
  assert.deepEqual([calls(runtime, "navigate")[0]!.x, calls(runtime, "navigate")[0]!.z, calls(runtime, "navigate")[0]!.range], [120, 30, 1]);
  assert.equal(calls(runtime, "collect_mob_drop")[0]!.drop_name, "beef");
  assert.ok(carried(runtime, "cooked_beef") >= 1, "the cooked form is asked: the world has no raw-food rule");
});

test("the walk to the kept place ends with the animal gone: the walk back runs, the step fails, and the next step runs", async () => {
  const runtime = foodWorld({ hunger: 4, kept: [["cow", { x: 120, z: 30, distance: 124 }]] });
  runtime.failures.collect_mob_drop = NOT_LOADED;
  const option = (await hungryMenuOf(runtime)).find(({ label }) => label.startsWith("hunt the nearest food animal"));
  assert.ok(option !== undefined, "the menu offers the kept place");
  const result = await runStep(JSON.parse(option.form), context(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /^\[HUNT_TARGET_NOT_LOADED\]/u);
  assert.deepEqual(calls(runtime, "navigate").map((call) => [call.x, call.z]), [[120, 30], [0, 0]], "the bot walked to the kept place, found the animal gone, and walked back to its start before the next step");
  assert.equal((await runStep({ skill: "explore", toward: "east", chunks: 8 }, context(runtime))).status, "done", "the next step runs from the state the failure left");
});

/** Every `navigate` moves the bot to `to` and then fails (plan 2026-12-25-vg1-work Task 6, B2 and B1). */
function navigatesThenFails(runtime: FakeRuntime, to: { readonly x: number; readonly y: number; readonly z: number }): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (name, input) => {
    if (name !== "navigate") return submit(name, input);
    runtime.submitted.push({ tool: name, input });
    runtime.snapshot = { ...runtime.snapshot, position: to };
    return { state: "settled", actionId: "walk", status: "failed", error: "[NAVIGATION_DEEP_WATER] The walk ran into deep water." };
  };
}

test("a walk to a kept place that fails far from the start: the failure names the way back", async () => {
  const runtime = foodWorld({ kept: [["sheep", { x: 50, z: 0, distance: 50 }]] });
  navigatesThenFails(runtime, { x: -120, y: 64, z: 0 });
  const result = await getFood(runtime, 2);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /^could not walk to where the sheep was last seen: /u);
  assert.ok(detailOf(result).endsWith(`; you are 120 blocks west from where you started fetching: {"skill":"go_to","x":0,"y":64,"z":0} walks back`), detailOf(result));
});

test("a chest's food fetch whose walk back fails far from the start: the failure names the way back", async () => {
  const runtime = foodWorld({ rows: [[40, 64, 0, "chest", "bread", 2]] });
  const withdraw = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => { withdraw(input); runtime.snapshot = { ...runtime.snapshot, position: { x: 40, y: 64, z: 0 } }; };
  navigatesThenFails(runtime, { x: 30, y: 64, z: 0 });
  const result = await getFood(runtime, 4);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /; could not walk back: /u);
  assert.ok(detailOf(result).endsWith(`; you are 30 blocks east from where you started fetching: {"skill":"go_to","x":0,"y":64,"z":0} walks back`), detailOf(result));
});

// RF4b #2 (review r4 #3): a food fetch that began in water and stayed on dry land names the start as in water, not as a way back.
test("a food fetch begun in water that gives less and stays on dry land says where it started is in water, and no walk back", async () => {
  const runtime = foodWorld({ rows: [[40, 64, 0, "chest", "bread", 2]] });
  runtime.waterCells.add("0,64,0");
  const withdraw = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => { withdraw(input); runtime.snapshot = { ...runtime.snapshot, position: { x: 40, y: 64, z: 0 } }; };
  const result = await getFood(runtime, 4);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.ok(detailOf(result).endsWith("; stayed on dry land: where the fetch started is in water"), detailOf(result));
  assert.doesNotMatch(detailOf(result), /walks back/u);
});

// RF4b #2 (review r4 #3), the source's failure that is not a refusal (no `sourceFailure`): it reaches `withFoodLead`.
test("a food hunt begun in water that fails far on dry land says where it started is in water, and no walk back", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19]] });
  runtime.waterCells.add("0,64,0");
  runtime.failNext.collect_mob_drop = { error: "[INVENTORY_FULL] All 36 inventory slots are occupied", effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 40, y: 64, z: 0 } }; } };
  const result = await getFood(runtime, 2);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.ok(detailOf(result).endsWith("; stayed on dry land: where the fetch started is in water"), detailOf(result));
  assert.doesNotMatch(detailOf(result), /walks back/u);
});

test("a failed food fetch with the bot back at its start says nothing of where it started", async () => {
  const runtime = foodWorld({ mobs: [["pig", 19]] });
  runtime.failures.collect_mob_drop = NOT_LOADED;
  const result = await getFood(runtime, 2);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.doesNotMatch(detailOf(result), /from where you started fetching/u);
});
