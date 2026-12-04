import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { formatViewBlockDropsResult, parseViewBlockDropsRequest, viewBlockDrops as readDrops } from "./index.js";
import { nearestExploredBiome } from "./explored-biome.js";
import { createMinecraftRuntime } from "../../runtime/minecraft-runtime.js";
import { mobSightingsOf } from "../../world/mob-sightings.js";

async function viewBlockDrops(bot: Parameters<typeof readDrops>[0], request: Parameters<typeof readDrops>[1], context: Parameters<typeof readDrops>[2]) {
  const data = temporaryBotData();
  try { return await readDrops(bot, request, context, data, 1.5); } finally { data.close(); }
}

/** A bot on 1.21.4's registry that reports `version` as its server's, in `dimension`, with the `loaded` mobs around it. */
function bot(version: string, dimension = "overworld", loaded: readonly string[] = []) {
  const registry = minecraftData("1.21.4");
  const entities = Object.fromEntries(loaded.map((name, index) => [index + 2, { name, entityType: registry.entitiesByName[name]!.id, position: new Vec3(index + 3, 64, 0) }]));
  const { bot } = createFakeBot({ version: "1.21.4", dimension, entities });
  bot.version = version;
  return bot;
}

test("an unloaded source says where it was last seen alive", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const cowType = minecraftData("1.21.4").entitiesByName.cow!.id;
  const h = createFakeBot({ clock, server: { startAge: 1000 }, position: new Vec3(80, 64, -40), entities: {
    2: { name: "cow", entityType: cowType, position: new Vec3(210, 64, -40) },
    3: { name: "cow", entityType: cowType, position: new Vec3(210, 64, -40) },
    4: { name: "cow", entityType: cowType, position: new Vec3(210, 64, -40) },
  } });
  const added = listenersAddedSince(h.bot);
  const options = { botData: { storage: { kind: "temporary" as const }, identity: { worldId: "sightings", scope: { kind: "bot" as const, botId: "bot" } } } };
  const runtime = await createMinecraftRuntime(h.bot, options);
  assert.ok(added("entityGone") >= 1);
  assert.ok(added("entityDead") >= 1);
  try {
    for (const id of [2, 3, 4]) h.entities.remove(id);
    await h.clock.advance(240_000);
    const result = await viewBlockDrops(h.bot, parseViewBlockDropsRequest({ items: ["beef"] }), {});
    const cow = result.drops.items[0]!.mobs.find((source) => source.mob === "cow")!;
    assert.equal(cow.loaded, 0);
    assert.deepEqual(cow.lastSeen, { x: 210, y: 64, z: -40, distance: 130, minutesAgo: 4, count: 3 });
    h.entities.spawn({ name: "cow", entityType: cowType, position: new Vec3(81, 64, -40) });
    const loaded = await viewBlockDrops(h.bot, parseViewBlockDropsRequest({ items: ["beef"] }), {});
    const again = loaded.drops.items[0]!.mobs.find((source) => source.mob === "cow")!;
    assert.equal(again.loaded, 1);
    assert.equal(again.lastSeen, undefined);
  } finally { await runtime.close(); }
  assert.equal(added("entityGone"), 0);
  assert.equal(added("entityDead"), 0);
  assert.equal(mobSightingsOf(h.bot), undefined);
  await runtime.close();
  const reopened = await createMinecraftRuntime(h.bot, options);
  try { assert.equal(mobSightingsOf(h.bot)?.lastSeen("cow", h.bot.time.age), null); } finally { await reopened.close(); }
});

test("items list the blocks an ordinary break gathers them from; blocks list everything they drop", async () => {
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["raw_iron", "wheat_seeds"], blocks: ["wheat"] }), {});
  assert.equal(result.status, "succeeded");
  assert.equal(result.drops.dataVersion, "1.21.4");
  assert.deepEqual(result.drops.items.find((entry) => entry.item === "raw_iron")?.sources.map((source) => source.block).toSorted(), ["deepslate_iron_ore", "iron_ore"]);
  const seeds = result.drops.items.find((entry) => entry.item === "wheat_seeds")!.sources;
  assert.deepEqual(seeds[0], { block: seeds[0]!.block, chance: 0.125, planted: false });
  assert.deepEqual(seeds.at(-1), { block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" });
  assert.deepEqual(result.drops.blocks, [{
    block: "wheat",
    drops: [
      { item: "wheat", chance: 1, state: { age: "7" } },
      { item: "wheat_seeds", chance: 1 },
      { item: "wheat_seeds", chance: 1, state: { age: "7" } },
    ],
  }]);
  const blocksOnly = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ blocks: ["wheat"] }), {});
  assert.equal(blocksOnly.status, "succeeded");
  assert.deepEqual(blocksOnly.drops.items, []);
  assert.deepEqual(blocksOnly.drops.blocks, result.drops.blocks);
  const text = formatViewBlockDropsResult(result);
  assert.match(text, /raw_iron: from (deepslate_iron_ore|iron_ore)/u);
  assert.match(text, /wheat: wheat when age=7; wheat_seeds; wheat_seeds when age=7/u);
  assert.match(text, /wheat \(planted crop, from wheat_seeds\)/u);
});

test("a planted source names the item the crop is planted from, a wild one names none", async () => {
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["wheat", "wheat_seeds", "carrot", "beetroot"] }), {});
  const sources = (item: string) => result.drops.items.find((entry) => entry.item === item)!.sources;
  assert.deepEqual(sources("wheat").filter((source) => source.planted).map(({ block, seed }) => ({ block, seed })), [{ block: "wheat", seed: "wheat_seeds" }]);
  assert.ok(sources("wheat_seeds").filter((source) => !source.planted).every((source) => !("seed" in source)));
  assert.equal(sources("carrot").find((source) => source.block === "carrots")?.seed, "carrot");
  assert.equal(sources("beetroot").find((source) => source.block === "beetroots")?.seed, "beetroot_seeds");
});

test("items also list the mobs that drop them, hostile ones marked", async () => {
  // Live 2026-10-04: with block loot tables only, a bed's wool was planned from string, never from sheep.
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["white_wool", "beef", "string"] }), {});
  const mobs = (item: string) => result.drops.items.find((entry) => entry.item === item)!.mobs;
  assert.deepEqual(mobs("white_wool").map(({ mob, chance, hostile, spawnsInDimension, loaded }) => ({ mob, chance, hostile, spawnsInDimension, loaded })), [{ mob: "sheep", chance: 1, hostile: false, spawnsInDimension: true, loaded: 0 }]);
  assert.ok(mobs("beef").some((source) => source.mob === "cow" && !source.hostile));
  assert.ok(mobs("string").some((source) => source.mob === "spider" && source.hostile));
  assert.match(formatViewBlockDropsResult(result), /white_wool: from white_wool; hunted from sheep/u);
});

test("mob sources are ordered by loaded, then spawning in the bot's dimension, with hostile from the hunt category", async () => {
  const request = parseViewBlockDropsRequest({ items: ["porkchop"] });
  const mobs = async (dimension: string, loaded: readonly string[] = []) =>
    (await viewBlockDrops(bot("1.21.4", dimension, loaded), request, {})).drops.items[0]!.mobs;
  assert.equal((await mobs("overworld"))[0]!.mob, "pig");
  assert.equal((await mobs("the_nether"))[0]!.mob, "hoglin");
  assert.equal((await mobs("overworld", ["hoglin", "hoglin"]))[0]!.mob, "hoglin");
  assert.equal((await mobs("overworld", ["hoglin", "hoglin"]))[0]!.loaded, 2);
  const hoglin = (await mobs("overworld")).find((source) => source.mob === "hoglin")!;
  assert.deepEqual({ hostile: hoglin.hostile, spawnsInDimension: hoglin.spawnsInDimension }, { hostile: true, spawnsInDimension: false });
});

test("at least one item or block is asked; unknown names and versions without data are reported", async () => {
  assert.throws(() => parseViewBlockDropsRequest({}), /items or blocks/u);
  const unknown = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["moon_rock"], blocks: ["stone", "moon_block"] }), {});
  assert.equal(unknown.status, "failed");
  assert.match(unknown.error ?? "", /^\[UNKNOWN_DROP_NAMES\] .*moon_rock, moon_block/u);
  assert.deepEqual(unknown.drops.blocks.map(({ block }) => block), ["stone"]);

  const older = await viewBlockDrops(bot("1.20.1"), parseViewBlockDropsRequest({ items: ["raw_iron"] }), {});
  assert.equal(older.status, "failed");
  assert.match(older.error ?? "", /^\[DROP_DATA_UNAVAILABLE\]/u);
});

test("the text names the loaded count and a source that does not spawn in this dimension", async () => {
  const result = await viewBlockDrops(bot("1.21.4", "overworld", ["hoglin"]), parseViewBlockDropsRequest({ items: ["porkchop"] }), {});
  assert.match(formatViewBlockDropsResult(result), /hunted from hoglin \(hostile\) \(1 loaded\); margin unknown, pig/u);
  const quiet = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["porkchop"] }), {});
  assert.match(formatViewBlockDropsResult(quiet), /hoglin \(hostile\) \(none loaded; spawns only in the_nether\); margin unknown/u);
});

test("frontier lookup chooses the nearest matching biome, resolving ties and ignoring other dimensions", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const b = bot("1.21.4"); b.entity.position = new Vec3(15, 64, 8);
  const request = parseViewBlockDropsRequest({ items: ["beef"] });
  const explored = async () => (await readDrops(b, request, {}, data, 1.5)).drops.items[0]!.mobs.find((source) => source.mob === "mooshroom")!.explored;
  assert.equal(await explored(), null);
  data.transaction((db) => {
    db.prepare("INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction) VALUES ('the_nether|0|0', 'the_nether', 0, 0, 'a', 'b', 0)").run();
    db.prepare("INSERT INTO frontier_chunk_biomes (chunk_key, biome, sample_count) VALUES ('the_nether|0|0', 'mushroom_fields', 1)").run();
  });
  assert.equal(await explored(), null);
  data.transaction((db) => {
    const chunk = db.prepare("INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction) VALUES (?, ?, ?, 0, 'a', 'b', 0)");
    const biome = db.prepare("INSERT INTO frontier_chunk_biomes (chunk_key, biome, sample_count) VALUES (?, ?, 1)");
    for (const [key, dimension, x] of [["overworld|-1|0", "overworld", -1], ["overworld|1|0", "overworld", 1]] as const) {
      chunk.run(key, dimension, x); biome.run(key, "mushroom_fields");
    }
    biome.run("overworld|1|0", "forest");
  });
  assert.deepEqual(nearestExploredBiome(data, "overworld", ["mushroom_fields"], { x: 15, z: 8 }), { biome: "mushroom_fields", x: 24, z: 8, distance: 9 });
  assert.deepEqual(nearestExploredBiome(data, "overworld", ["mushroom_fields", "forest"], { x: 15, z: 8 }), { biome: "forest", x: 24, z: 8, distance: 9 });
  assert.deepEqual(nearestExploredBiome(data, "overworld", ["mushroom_fields", "forest"], { x: 8, z: 8 }), { biome: "mushroom_fields", x: -8, z: 8, distance: 16 });
  assert.equal(nearestExploredBiome(data, "the_end", ["mushroom_fields"], { x: 15, z: 8 }), null);
  const result = await readDrops(b, request, {}, data, 1.5);
  assert.deepEqual(result.drops.items[0]!.mobs.find((source) => source.mob === "mooshroom")!.explored, { biome: "mushroom_fields", x: 24, z: 8, distance: 9 });
  assert.match(formatViewBlockDropsResult(result), /nearest explored mushroom_fields 9 blocks away at 24 8/u);
});

test("loaded counts use valid registry types, and combat text distinguishes priced, unknown and unpriced melee", async () => {
  const b = bot("1.21.4", "overworld", ["hoglin", "hoglin", "pig"]);
  b.entities[2]!.isValid = false;
  b.entities[4]!.name = "hoglin";
  const result = await viewBlockDrops(b, parseViewBlockDropsRequest({ items: ["porkchop", "cod", "gunpowder", "beef"] }), {});
  const hoglin = result.drops.items[0]!.mobs.find((source) => source.mob === "hoglin")!;
  assert.equal(hoglin.loaded, 1);
  assert.deepEqual(hoglin.elsewhere, ["the_nether"]);
  assert.equal(result.drops.items[0]!.mobs.find((source) => source.mob === "pig")!.loaded, 1);
  const cod = result.drops.items[1]!.mobs;
  const mooshroom = result.drops.items[3]!.mobs.find((source) => source.mob === "mooshroom")!;
  assert.deepEqual(mooshroom.biomes, ["mushroom_fields"]);
  assert.equal(mooshroom.spawnData, true);
  assert.equal(mooshroom.explored, null);
  assert.equal(mooshroom.fight, undefined);
  const guardian = cod.find((source) => source.mob === "guardian")!;
  assert.equal(Number(guardian.fight?.margin?.toFixed(2)), 0.22);
  assert.equal(guardian.fight?.fightMargin, 1.5);
  assert.equal(guardian.fight?.estimate, "species");
  assert.equal(Number(cod.find((source) => source.mob === "dolphin")!.fight!.margin!.toFixed(2)), 1.33);
  const text = formatViewBlockDropsResult(result);
  assert.match(text, /margin 1\.33 \(fight_margin 1\.5\)/u);
  assert.match(text, /margin unknown/u);
  assert.match(text, /creeper \(hostile\).*melee margin not priced/u);
});

test("formatting names each whereabouts and margin form", async () => {
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["beef"] }), {});
  const source = result.drops.items[0]!.mobs[0]!;
  const format = (mob: typeof source) => formatViewBlockDropsResult({ ...result, drops: { ...result.drops,
    items: [{ item: "beef", sources: [], mobs: [mob] }] } });
  const base = { ...source, loaded: 0, spawnData: true, biomes: [], elsewhere: [], explored: null, hostile: false };
  assert.match(format({ ...base, biomes: ["plains"] }), /\(none loaded; spawns in plains, none explored\)/u);
  assert.match(format(base), /no biome spawner lists it: it may spawn only in structures/u);
  assert.match(format({ ...base, spawnData: false }), /no spawn data for this version/u);
  for (const margin of [1.49, 1.5, 1.51]) {
    assert.ok(format({ ...base, fight: { margin, fightMargin: 1.5, estimate: "species" } }).includes(`margin ${margin.toFixed(2)} (fight_margin 1.5)`));
  }
});

test("an unknown item that is a mob is answered with its drops", async () => {
  const unknown = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["cow", "raw_beef"] }), {});
  assert.equal(unknown.status, "failed");
  assert.match(unknown.error ?? "", /cow is a mob, not an item: it drops beef, leather \(get_items beef hunts it\), raw_beef \(closest: beef, cooked_beef\)/u);
});
