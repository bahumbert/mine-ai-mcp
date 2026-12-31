// Tests of the food sources a bot knows (plan 2026-12-16-l6-food-first Task 2): what it carries, the chests, the animals loaded and the kept places.
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import type { BotSnapshot } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { shippedFoods, stackOf } from "../testing-foods.ts";
import { canFight, HUNT_CHANCE } from "./how-to-get.ts";
import { carriesFood, foodSources } from "./food-source.ts";
import { CHEST_FETCH_RANGE } from "./limits.ts";
import type { MobWhereabouts } from "./mob-source.ts";

const POINTS = minecraftData("1.21.4").foodsByName;

/** What a mob drops, each with the food points the registry gives it (`view_block_drops` `mobs[].drops`). */
const dropsOf = (...items: readonly (string | readonly [string, number])[]): NonNullable<MobWhereabouts["drops"]> =>
  items.map((entry) => {
    const [item, chance] = typeof entry === "string" ? [entry, 1] : entry;
    return { item, chance, food: POINTS[item]?.foodPoints ?? null };
  });

const whereaboutsOf = (mob: string, drops: NonNullable<MobWhereabouts["drops"]>, extra: Partial<MobWhereabouts> = {}): MobWhereabouts =>
  ({ mob, hostile: false, loaded: 1, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, drops, ...extra });

const mobAt = (name: string, distance: number, extra: Partial<BotSnapshot["mobs"][number]> = {}): BotSnapshot["mobs"][number] =>
  ({ name, kind: "animal", hostile: false, count: 2, distance, position: { x: distance, y: 64, z: 0 }, ...extra });

const PIG = whereaboutsOf("pig", dropsOf("porkchop"));

/** A bot at 0 64 0 with the shipped foods, these mobs in sight and these chest rows (`x, y, z, block, item, count`). */
function bot(options: { mobs?: BotSnapshot["mobs"]; whereabouts?: readonly MobWhereabouts[]; rows?: readonly (readonly [number, number, number, string, string, number])[]; hunger?: number; snapshot?: Partial<BotSnapshot> } = {}): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.food = shippedFoods();
  runtime.smelting = { cooked_porkchop: ["porkchop"], cooked_beef: ["beef"], cooked_mutton: ["mutton"], cooked_chicken: ["chicken"] };
  runtime.whereabouts = Object.fromEntries((options.whereabouts ?? []).map((entry) => [entry.mob, entry]));
  runtime.queryBotData = async () => options.rows ?? [];
  runtime.snapshot = { ...runtime.snapshot, food: options.hunger ?? 20, mobs: options.mobs ?? [], ...options.snapshot };
  return runtime;
}

const sourcesOf = (runtime: FakeRuntime, signal = new AbortController().signal) => foodSources(runtime, null, runtime.snapshot, signal);
const shape = (sources: Awaited<ReturnType<typeof sourcesOf>>) => sources.map(({ kind, item, mob, distance }) => `${kind} ${item} ${mob ?? "-"} ${Math.round(distance)}`);

test("carriesFood: a stack of the food family that is not an avoided food", () => {
  assert.equal(carriesFood({ inventory: [stackOf("bread", 1)] }), true);
  assert.equal(carriesFood({ inventory: [stackOf("rotten_flesh", 3)] }), false);
  assert.equal(carriesFood({ inventory: [stackOf("oak_log", 3)] }), false);
  assert.equal(carriesFood({ inventory: [] }), false);
  assert.equal(carriesFood({ inventory: [{ name: "bread", count: 1, durability: null }] }), false, "a status that sent no families says nothing");
  assert.equal(carriesFood({ inventory: [stackOf("rotten_flesh", 3), stackOf("apple", 1)] }), true);
});

test("raw food carried is a source of its cooked form, at no distance, ahead of everything", async () => {
  const runtime = bot({ mobs: [mobAt("pig", 5)], whereabouts: [PIG], snapshot: { foods: [{ name: "beef", count: 3, points: 3, saturation: 1.8, cooksInto: { name: "cooked_beef", points: 8 } }, { name: "bread", count: 2, points: 5, saturation: 6, cooksInto: null }] } });
  const sources = await sourcesOf(runtime);
  assert.deepEqual(shape(sources), ["carried cooked_beef - 0", "animal cooked_porkchop pig 5"]);
  assert.equal(sources[0]!.held, 3);
  assert.equal(sources[0]!.at, null);
});

test("pigs 19 blocks away and bread in a chest 40 away: the pigs lead; a chest at 10 leads them", async () => {
  const near = bot({ mobs: [mobAt("pig", 19)], whereabouts: [PIG], rows: [[40, 64, 0, "chest", "bread", 12]] });
  assert.deepEqual(shape(await sourcesOf(near)), ["animal cooked_porkchop pig 19", "stored bread - 40"]);
  const closer = bot({ mobs: [mobAt("pig", 19)], whereabouts: [PIG], rows: [[10, 64, 0, "chest", "bread", 12]] });
  assert.deepEqual(shape(await sourcesOf(closer)), ["stored bread - 10", "animal cooked_porkchop pig 19"]);
});

test("a pig source takes the place and distance of the free pig, not the protected one's; a species with none free is no source", async () => {
  const pigs = { protected: 1, free: { distance: 30, position: { x: 30, y: 64, z: 0 } } };
  const mixed = bot({ mobs: [mobAt("pig", 19, { count: 2, ...pigs })], whereabouts: [PIG] });
  const [source] = await sourcesOf(mixed);
  assert.deepEqual(shape([source!]), ["animal cooked_porkchop pig 30"]);
  assert.deepEqual(source?.at, { x: 30, y: 64, z: 0 });
  const penned = bot({ mobs: [mobAt("pig", 19, { count: 2, protected: 2 })], whereabouts: [PIG] });
  assert.deepEqual(await sourcesOf(penned), []);
});

test("pigs loaded but all protected do not hide the kept place of free pigs", async () => {
  const runtime = bot({
    mobs: [mobAt("pig", 8, { count: 2, protected: 2 })],
    whereabouts: [whereaboutsOf("pig", dropsOf("porkchop"), { loaded: 0 })],
    snapshot: { sightings: [{ species: "pig", places: [{ x: 60, y: 64, z: 0, distance: 60, minutesAgo: 1, count: 2 }] }] },
  });
  assert.deepEqual(shape(await sourcesOf(runtime)), ["sighting cooked_porkchop pig 60"]);
});

test("two chests of bread are one source: the nearest place, what both hold", async () => {
  const runtime = bot({ rows: [[30, 64, 0, "chest", "bread", 4], [10, 70, 5, "barrel", "bread", 12], [20, 64, 0, "chest", "apple", 3]] });
  const sources = await sourcesOf(runtime);
  assert.deepEqual(shape(sources), ["stored bread - 11", "stored apple - 20"]);
  assert.deepEqual([sources[0]!.held, sources[0]!.at, sources[1]!.held], [16, { x: 10, y: 70, z: 5 }, 3]);
});

test("a chest holding what is no food, or farther than the chest range, is no source", async () => {
  const runtime = bot({ rows: [[1500, 64, 0, "chest", "bread", 12]] });
  assert.deepEqual(await sourcesOf(runtime), []);
  const read: string[] = [];
  runtime.queryBotData = async (sql) => { read.push(sql); return []; };
  await sourcesOf(runtime);
  assert.equal(read.length, 1);
  assert.doesNotMatch(read[0]!, /rotten_flesh|spider_eye|pufferfish/u, "the avoided foods are not asked for");
  assert.match(read[0]!, /'bread'/u, "the foods of the registry are");
});

for (const { why, mob, whereabouts } of [
  { why: "a hostile mob", mob: mobAt("zombie", 10, { kind: "hostile", hostile: true }), whereabouts: whereaboutsOf("zombie", dropsOf("rotten_flesh"), { hostile: true }) },
  { why: "a fish", mob: mobAt("salmon", 6, { kind: "water_creature" }), whereabouts: whereaboutsOf("salmon", dropsOf("salmon")) },
  { why: "penned animals (none loaded that the bot may hunt)", mob: mobAt("pig", 8), whereabouts: whereaboutsOf("pig", dropsOf("porkchop"), { loaded: 0 }) },
  { why: "an animal that outmatches the bot", mob: mobAt("pig", 8), whereabouts: whereaboutsOf("pig", dropsOf("porkchop"), { fight: { margin: 0.4, fightMargin: 0.5, estimate: "species" } }) },
  { why: "an animal with no margin priced", mob: mobAt("pig", 8), whereabouts: whereaboutsOf("pig", dropsOf("porkchop"), { fight: { margin: null, fightMargin: 0.5, estimate: "species" } }) },
  { why: "an animal that drops nothing to eat", mob: mobAt("pig", 8), whereabouts: whereaboutsOf("pig", dropsOf("leather")) },
  { why: "an animal whose food is a rare drop", mob: mobAt("pig", 8), whereabouts: whereaboutsOf("pig", dropsOf(["porkchop", 0.4])) },
  { why: "an animal the runtime knows nothing of", mob: mobAt("pig", 8), whereabouts: undefined },
] as const) {
  test(`${why}: no source`, async () => {
    const runtime = bot({ mobs: [mob], whereabouts: whereabouts === undefined ? [] : [whereabouts] });
    assert.deepEqual(await sourcesOf(runtime), []);
  });
}

test("an animal with no fight estimate, or a margin that reaches the fight margin, is offered; the shared fight test says the same", async () => {
  const fits = whereaboutsOf("pig", dropsOf("porkchop"), { fight: { margin: 0.5, fightMargin: 0.5, estimate: "species" } });
  assert.deepEqual(shape(await sourcesOf(bot({ mobs: [mobAt("pig", 8)], whereabouts: [fits] }))), ["animal cooked_porkchop pig 8"]);
  assert.deepEqual(shape(await sourcesOf(bot({ mobs: [mobAt("pig", 8)], whereabouts: [PIG] }))), ["animal cooked_porkchop pig 8"]);
  assert.deepEqual([canFight({}), canFight(fits), canFight({ fight: { margin: 0.49, fightMargin: 0.5, estimate: "species" } }), canFight({ fight: { margin: null, fightMargin: 0.5, estimate: "species" } })], [true, true, false, false]);
});

test("a chest exactly at the chest range is a source, one block farther is not", async () => {
  assert.deepEqual(shape(await sourcesOf(bot({ rows: [[CHEST_FETCH_RANGE, 64, 0, "chest", "bread", 12]] }))), [`stored bread - ${CHEST_FETCH_RANGE}`]);
  assert.deepEqual(await sourcesOf(bot({ rows: [[CHEST_FETCH_RANGE + 1, 64, 0, "chest", "bread", 12]] })), []);
});

test("a drop given exactly half the time is a source, a drop given a little less is not", async () => {
  const mobs = [mobAt("cow", 9)];
  assert.deepEqual(shape(await sourcesOf(bot({ mobs, whereabouts: [whereaboutsOf("cow", dropsOf(["beef", HUNT_CHANCE]))] }))), ["animal cooked_beef cow 9"]);
  assert.deepEqual(await sourcesOf(bot({ mobs, whereabouts: [whereaboutsOf("cow", dropsOf(["beef", HUNT_CHANCE - 0.01]))] })), []);
});

test("the animal's item is its food drop with the most points of those it gives at least half the time", async () => {
  const cow = whereaboutsOf("cow", dropsOf("beef", "apple", ["bread", 0.1]));
  assert.deepEqual(shape(await sourcesOf(bot({ mobs: [mobAt("cow", 9)], whereabouts: [cow] }))), ["animal apple cow 9"]);
});

for (const { hunger, rule, item, why } of [
  { hunger: 2, rule: { allow: "emergency_only", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 }, item: "porkchop", why: "hunger 2 and the rule lets it eat raw now" },
  { hunger: 14, rule: { allow: "emergency_only", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 }, item: "cooked_porkchop", why: "hunger 14: not yet" },
  { hunger: 6, rule: { allow: "emergency_only", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 }, item: "porkchop", why: "hunger at the rule's bar" },
  { hunger: 7, rule: { allow: "emergency_only", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 }, item: "cooked_porkchop", why: "hunger just over the rule's bar" },
  { hunger: 14, rule: { allow: "always", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 }, item: "porkchop", why: "raw always allowed" },
  { hunger: 2, rule: { allow: "never", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 }, item: "cooked_porkchop", why: "raw never allowed" },
  { hunger: 2, rule: undefined, item: "cooked_porkchop", why: "a runtime that sent no rule" },
] as const) {
  test(`raw or cooked by the bot's own rule: ${why}`, async () => {
    const runtime = bot({ mobs: [mobAt("pig", 8)], whereabouts: [PIG], hunger, snapshot: rule === undefined ? {} : { rawFood: rule } });
    assert.deepEqual((await sourcesOf(runtime)).map((source) => source.item), [item]);
  });
}

test("the same rule lets a hurt bot eat raw food while its hunger is under the regeneration bar", async () => {
  const rule = { allow: "emergency_only", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 } as const;
  const hurt = bot({ mobs: [mobAt("pig", 8)], whereabouts: [PIG], hunger: 14, snapshot: { rawFood: rule, health: 9 } });
  assert.deepEqual((await sourcesOf(hurt)).map((source) => source.item), ["porkchop"]);
  const fed = bot({ mobs: [mobAt("pig", 8)], whereabouts: [PIG], hunger: 18, snapshot: { rawFood: rule, health: 9 } });
  assert.deepEqual((await sourcesOf(fed)).map((source) => source.item), ["cooked_porkchop"]);
});

test("a raw drop that is an avoided food is asked for cooked, its cooked form read from the smelting data", async () => {
  const chicken = whereaboutsOf("chicken", dropsOf("chicken", "feather"));
  const runtime = bot({ mobs: [mobAt("chicken", 7)], whereabouts: [chicken], hunger: 2, snapshot: { rawFood: { allow: "always", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 } } });
  assert.deepEqual((await sourcesOf(runtime)).map((source) => source.item), ["cooked_chicken"]);
  runtime.smelting = {};
  assert.deepEqual(await sourcesOf(runtime), [], "no cooked form known: nothing to ask for");
});

test("a kept place of an animal species, none loaded, is a source at its nearest place; a hostile one is not", async () => {
  const sheep = whereaboutsOf("sheep", dropsOf("mutton", "white_wool"), { loaded: 0 });
  const spider = whereaboutsOf("spider", dropsOf("spider_eye"), { loaded: 0, hostile: true });
  const places = [{ x: 400, y: 64, z: 0, distance: 400, minutesAgo: 9, count: 3 }, { x: 120, y: 66, z: 30, distance: 124, minutesAgo: 4, count: 1 }];
  const runtime = bot({ whereabouts: [sheep, spider], snapshot: { sightings: [{ species: "sheep", places }, { species: "spider", places }] } });
  const sources = await sourcesOf(runtime);
  assert.deepEqual(shape(sources), ["sighting cooked_mutton sheep 124"]);
  assert.deepEqual(sources[0]!.at, { x: 120, y: 66, z: 30 });
});

test("a kept place under a cave roof (caveDepth 20) is a source only after the surface place, even when nearer", async () => {
  const sheep = whereaboutsOf("sheep", dropsOf("mutton", "white_wool"), { loaded: 0 });
  const places = [{ x: 60, y: 44, z: 0, distance: 60, minutesAgo: 2, count: 2, caveDepth: 20 }, { x: 120, y: 64, z: 30, distance: 124, minutesAgo: 4, count: 1 }];
  const runtime = bot({ whereabouts: [sheep], snapshot: { sightings: [{ species: "sheep", places }] } });
  const sources = await sourcesOf(runtime);
  assert.deepEqual(shape(sources), ["sighting cooked_mutton sheep 124"]);
  assert.deepEqual(sources[0]!.at, { x: 120, y: 64, z: 30 });
});

test("a species whose only kept place is under a cave roof is still a source there", async () => {
  const sheep = whereaboutsOf("sheep", dropsOf("mutton"), { loaded: 0 });
  const places = [{ x: 60, y: 44, z: 0, distance: 60, minutesAgo: 2, count: 2, caveDepth: 20 }];
  const runtime = bot({ whereabouts: [sheep], snapshot: { sightings: [{ species: "sheep", places }] } });
  assert.deepEqual(shape(await sourcesOf(runtime)), ["sighting cooked_mutton sheep 60"]);
});

test("a species with animals loaded is offered as an animal, not as a kept place", async () => {
  const sheep = whereaboutsOf("sheep", dropsOf("mutton"));
  const runtime = bot({ mobs: [mobAt("sheep", 30)], whereabouts: [sheep], snapshot: { sightings: [{ species: "sheep", places: [{ x: 1, y: 64, z: 1, distance: 2, minutesAgo: 1, count: 1 }] }] } });
  assert.deepEqual(shape(await sourcesOf(runtime)), ["animal cooked_mutton sheep 30"]);
});

test("a failed part gives none of its kind: the others still answer", async () => {
  const runtime = bot({ mobs: [mobAt("pig", 19)], whereabouts: [PIG], rows: [[10, 64, 0, "chest", "bread", 12]] });
  runtime.mobWhereabouts = async () => { throw new Error("no whereabouts"); };
  assert.deepEqual(shape(await sourcesOf(runtime)), ["stored bread - 10"]);
  const noChests = bot({ mobs: [mobAt("pig", 19)], whereabouts: [PIG] });
  noChests.queryBotData = async () => { throw new Error("bot data is down"); };
  assert.deepEqual(shape(await sourcesOf(noChests)), ["animal cooked_porkchop pig 19"]);
});

test("a failed read of the foods rejects, and the next call reads again", async () => {
  const runtime = bot({ mobs: [mobAt("pig", 19)], whereabouts: [PIG] });
  runtime.failReads = true;
  await assert.rejects(sourcesOf(runtime), /no foods/u);
  runtime.failReads = false;
  assert.deepEqual(shape(await sourcesOf(runtime)), ["animal cooked_porkchop pig 19"]);
});

test("an aborted read gives no source", async () => {
  const controller = new AbortController();
  const runtime = bot({ mobs: [mobAt("pig", 19)], whereabouts: [PIG] });
  const read = runtime.mobWhereabouts.bind(runtime);
  runtime.mobWhereabouts = async (mobs) => { controller.abort(); return read(mobs); };
  assert.deepEqual(await sourcesOf(runtime, controller.signal), []);
});
