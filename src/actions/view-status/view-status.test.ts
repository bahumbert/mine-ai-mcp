import assert from "node:assert/strict";
import test from "node:test";
import { parseViewStatusRequest, viewStatusResultSchema } from "./contract.js";
import { createViewStatusAction, formatViewStatusResult, observeLiveSituation } from "./view-status.js";
import { watchNightFacts } from "./night-facts.js";
import { hearSleepCount } from "../../test-support/fake-bot/fake-bot-sleep.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { idleActivity, registry, FEET, loaded, liveBot } from "./view-status-fixtures.test.js";
import { emitFakeTags } from "../../test-support/fake-bot/fake-bot-tags.js";
import { watchServerTags } from "../../world/server-tags.js";
import { recordFireContact } from "../../survival/perception/burn.js";
import { DEFAULT_NAVIGATION_POLICY } from "../../survival/policy/contract.js";
import { setNavigationPolicyProvider } from "../../survival/state/navigation-policy.js";
import { SurvivalPolicyState } from "../../survival/state/survival-policy.js";
import { createFakeBot, type FakeBotOptions, type FakeInventoryOptions } from "../../test-support/fake-bot/index.js";
import { breedRestOf } from "../breed-animals/breed-animals.js";
import { Vec3 } from "vec3";
import { CombatPerception } from "../../survival/perception/combat/observations.js";
import { recordEvent } from "../../bot-data/event-log.js";
import { createMobSightings } from "../../world/mob-sightings.js";
import { attachPickupTotals } from "../../world/pickup-totals.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { FoeMarks } from "../../survival/state/foe-marks.js";

test("status exposes recent death ages and preserves unknown old records", async (t) => {
  const { bot } = createFakeBot();
  const data = temporaryBotData({ botId: bot.username, closeAfter: t });
  for (const payload of [
    { dimension: "overworld", position: { x: 1.234, y: 64, z: 0 }, cause: null },
    { dimension: "overworld", position: { x: 2, y: 64, z: 0 }, cause: "fell", worldAge: 23_980 },
    { dimension: "overworld", position: { x: 3, y: 64, z: 0 }, cause: null, worldAge: 24_001 },
  ]) recordEvent(data, bot.username, { type: "player_death", observedAt: "now", summary: "died", payload });
  const situation = await observeLiveSituation(bot, data, idleActivity);
  const recent = Reflect.get(situation, "recentDeaths");
  assert.ok(Array.isArray(recent));
  assert.deepEqual(recent.map((death) => death.worldTicksAgo), [null, 20, null]);
  assert.equal("carried" in recent[2], false);
  assert.equal(Reflect.get(situation.lastDeath!, "worldTicksAgo"), null);
  assert.match(formatViewStatusResult({ status: "succeeded", situation }), /Recent deaths: 3/);
  const old = { ...situation, lastDeath: { dimension: "overworld", position: { x: 0, y: 64, z: 0 }, observedAt: "old", cause: null } };
  assert.equal(viewStatusResultSchema.safeParse({ status: "succeeded", situation: old }).success, true);
  const context = { lastAlive: null, food: 20, held: null, armour: { head: null, chest: null, legs: null, feet: null },
    carriesWeapon: false, bestMelee: null, enclosed: false, respawn: null, carried: [{ item: "bread", count: 1 }] };
  recordEvent(data, bot.username, { type: "player_death", observedAt: "new", summary: "died", payload: {
    dimension: "overworld", position: { x: 1.234, y: 64, z: 0 }, cause: null, worldAge: 24_000, context,
  } });
  const current = await observeLiveSituation(bot, data, idleActivity);
  const parsed = viewStatusResultSchema.parse({ status: "succeeded", situation: current });
  assert.equal(parsed.situation.lastDeath?.worldTicksAgo, 0);
  assert.equal(parsed.situation.recentDeaths?.[0]?.worldTicksAgo, 0);
  assert.deepEqual(parsed.situation.lastDeath?.carried, [{ item: "bread", count: 1 }]);
  assert.deepEqual(parsed.situation.recentDeaths?.[0]?.carried, [{ item: "bread", count: 1 }]);
  assert.equal(parsed.situation.recentDeaths?.[0]?.position.x, 1.23);
  assert.match(formatViewStatusResult(parsed), /Recent deaths: 4, newest 0 ticks ago/);
  for (const field of ["lastDeath", "recentDeaths"] as const) {
    for (const carried of [undefined, []] as const) {
      const { carried: _carried, ...withoutCarried } = parsed.situation.lastDeath!;
      const death = carried === undefined ? withoutCarried : { ...withoutCarried, carried };
      const changed = { ...parsed.situation, [field]: field === "lastDeath" ? death : [death] };
      assert.equal(viewStatusResultSchema.safeParse({ status: "succeeded", situation: changed }).success, true);
    }
    for (const [count, valid] of [[0, false], [-1, false], [0.5, false], [1, true]] as const) {
      const death = { ...parsed.situation.lastDeath!, carried: [{ item: "bread", count }] };
      const changed = { ...parsed.situation, [field]: field === "lastDeath" ? death : [death] };
      assert.equal(viewStatusResultSchema.safeParse({ status: "succeeded", situation: changed }).success, valid, `${field} ${count}`);
    }
  }
  const noTime = createFakeBot({ server: { timePacketYet: false } }).bot;
  Object.assign(noTime, { username: bot.username });
  assert.equal((await observeLiveSituation(noTime, data, idleActivity)).recentDeaths?.[0]?.worldTicksAgo, null);
});

test("status death records carry pileChecked once a visit checked the pile", async (t) => {
  const { bot } = createFakeBot();
  const data = temporaryBotData({ botId: bot.username, closeAfter: t });
  recordEvent(data, bot.username, { type: "player_death", observedAt: "died", summary: "died", payload: {
    dimension: "overworld", position: { x: 1, y: 64, z: 0 }, cause: null, worldAge: 24_000 } });
  recordEvent(data, bot.username, { type: "death_pile_checked", observedAt: "visit", summary: "looked", payload: {
    deathObservedAt: "died", outcome: "empty" } });
  const situation = await observeLiveSituation(bot, data, idleActivity);
  const parsed = viewStatusResultSchema.parse({ status: "succeeded", situation });
  assert.equal(parsed.situation.lastDeath?.pileChecked, true);
  assert.equal(parsed.situation.recentDeaths?.[0]?.pileChecked, true);
});

test("status action forwards changing source evidence without inventory changes", async (t) => {
  const { bot } = createFakeBot({ carried: { wooden_pickaxe: 1, stick: 2 } });
  let stone = "cobblestone";
  const seen = (item: string) => ({ count: item === stone ? 10 : 0, nearest: item === stone ? 1 : null });
  const action = createViewStatusAction(bot, temporaryBotData({ botId: bot.username, closeAfter: t }), idleActivity, undefined, undefined, undefined, seen);
  for (const expected of ["cobblestone", "cobbled_deepslate"]) {
    stone = expected;
    const result = viewStatusResultSchema.parse(await action.execute({}, {}));
    assert.ok(result.situation.toolUpgrade?.ingredients.includes(expected));
  }
});

test("status reads current floored cave feet, preserving unknown and the 512-read budget", async (t) => {
  const cases: { name: string; options: FakeBotOptions; roof?: number; want: boolean | null }[] = [
    { name: "cave at negative fractional feet", options: { position: { x: -0.2, y: 64.9, z: 0.8 }, cells: { "-1,70,0": "stone" } }, want: true },
    { name: "open", options: {}, want: false },
    { name: "unloaded", options: { loadedColumns: [] }, want: null },
    { name: "last budgeted read", options: {}, roof: 575, want: true },
    { name: "budget exhausted", options: {}, roof: 576, want: null },
  ];
  for (const { name, options, roof, want } of cases) {
    await t.test(name, async (t) => {
      const { bot, world } = createFakeBot({ groundY: 63, ...options });
      if (roof !== undefined) {
        Object.assign(bot.game, { height: 1024 });
        world.setCell(new Vec3(0, roof, 0), "stone");
      }
      const data = temporaryBotData({ botId: bot.username, closeAfter: t });
      const action = createViewStatusAction(bot, data, idleActivity);
      for (let read = 0; read < 2; read++) {
        const result = viewStatusResultSchema.parse(await action.execute({}, {}));
        assert.equal(result.situation.inCave, want, name);
        const text = formatViewStatusResult(result);
        assert.ok(text.includes(`in cave: ${want === null ? "unknown" : want ? "yes" : "no"}`), name);
      }
    });
  }
});

test("status rereads a changed roof and feet without waiting for cave history", async (t) => {
  const { bot, world } = createFakeBot({ groundY: 63, cells: { "0,70,0": "stone" } });
  const action = createViewStatusAction(bot, temporaryBotData({ botId: bot.username, closeAfter: t }), idleActivity);
  assert.equal((await action.execute({}, {})).situation.inCave, true);
  world.setCell(new Vec3(0, 70, 0), "air");
  assert.equal((await action.execute({}, {})).situation.inCave, false);
  world.setCell(new Vec3(1, 70, 0), "stone");
  bot.entity.position.set(1.8, 64.9, 0.2);
  assert.equal((await action.execute({}, {})).situation.inCave, true);
});

test("sightings lists the mob species with places and none loaded, never a dropped item, arrow or player", async (t) => {
  const h = createFakeBot();
  const sightings = createMobSightings(h.bot);
  const registry = h.bot.registry.entitiesByName;
  const gone = (name: string, x: number) => {
    const item = name === "item" ? { name: "dirt", count: 1 } : undefined;
    const entity = h.entities.spawn({ name, entityType: registry[name]!.id, position: new Vec3(x, 64, 0), item });
    h.entities.remove(entity.id);
  };
  gone("cow", 100.5);
  gone("sheep", 105.5);
  gone("pig", 110.5);
  h.entities.spawn({ name: "pig", entityType: registry.pig!.id, position: new Vec3(120.5, 64, 0) });
  gone("item", 40.5);
  gone("arrow", 60.5);
  gone("player", 80.5);
  try {
    const situation = await observeLiveSituation(h.bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
    assert.deepEqual(situation.sightings, [
      { species: "cow", places: [{ x: 100, y: 64, z: 0, distance: 100, minutesAgo: 0, count: 1 }] },
      { species: "sheep", places: [{ x: 105, y: 64, z: 0, distance: 105, minutesAgo: 0, count: 1 }] },
    ]);
    assert.match(formatViewStatusResult({ status: "succeeded", situation }), /^- Out of sight \(go_to X Z walks to one\): a cow went out of sight 0 minutes ago at 100 0, 100 blocks from you; a sheep went out of sight 0 minutes ago at 105 0, 105 blocks from you$/mu);
    const empty = await observeLiveSituation(createFakeBot().bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
    assert.equal("sightings" in empty, false);
    assert.doesNotMatch(formatViewStatusResult({ status: "succeeded", situation: empty }), /Out of sight/u);
  } finally { sightings.dispose(); }
});

test("a water creature and a dolphin are kept in the memory and not listed", async (t) => {
  const h = createFakeBot();
  const sightings = createMobSightings(h.bot);
  const registry = h.bot.registry.entitiesByName;
  const gone = (name: string, x: number) => {
    const entity = h.entities.spawn({ name, entityType: registry[name]!.id, position: new Vec3(x, 64, 0) });
    h.entities.remove(entity.id);
  };
  gone("cow", 100.5);
  gone("cod", 105.5);
  gone("dolphin", 110.5);
  try {
    const situation = await observeLiveSituation(h.bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
    assert.deepEqual(situation.sightings, [
      { species: "cow", places: [{ x: 100, y: 64, z: 0, distance: 100, minutesAgo: 0, count: 1 }] },
    ]);
    const text = formatViewStatusResult({ status: "succeeded", situation });
    assert.match(text, /a cow went out of sight/u);
    assert.doesNotMatch(text, /\b(cod|dolphin)\b/u);
    assert.equal(viewStatusResultSchema.safeParse({ status: "succeeded", situation }).success, true);
  } finally { sightings.dispose(); }
});

// The hunt takes no penned animal (`isQuarry`), so a species whose only loaded animals stand in a protected region has none to
// hunt here: its kept place stays on the status as the lead (review 2026-12-14 S1).
test("sightings keeps a place while the only loaded animals of the species are protected, and hides it once a quarry is loaded", async (t) => {
  const h = createFakeBot();
  const sightings = createMobSightings(h.bot);
  const cow = h.bot.registry.entitiesByName.cow!.id;
  const out = h.entities.spawn({ name: "cow", entityType: cow, position: new Vec3(100.5, 64, 0) });
  h.entities.remove(out.id);
  setProtectedRegionsProvider(h.bot, () => [{ regionId: 1, dimension: h.bot.game.dimension, owner: h.bot.username, label: "pen", min: { x: 4, y: 60, z: -2 }, max: { x: 6, y: 70, z: 2 } }]);
  h.entities.spawn({ name: "cow", entityType: cow, position: new Vec3(5.5, 64, 0) });
  try {
    const species = async () => (await observeLiveSituation(h.bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity)).sightings?.map((entry) => entry.species);
    assert.deepEqual(await species(), ["cow"], "the penned cow is no quarry");
    h.entities.spawn({ name: "cow", entityType: cow, position: new Vec3(8.5, 64, 0) });
    assert.equal(await species(), undefined, "a cow outside the region is quarry");
  } finally { sightings.dispose(); }
});

test("status names unknown melee cost instead of pricing a hoglin harmless", async (t) => {
  const { bot } = createFakeBot({ entities: { 2: { name: "hoglin", position: new Vec3(2.5, 64, 0.5) } } });
  const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  assert.equal(Reflect.get(situation.nearby.hostiles[0]!.threat, "unknownMelee"), true);
  assert.equal(situation.nearby.fight!.margin, null);
  assert.match(formatViewStatusResult({ status: "succeeded", situation }), /unknown melee.*hoglin.*keep away, or hunt_mob it to fight anyway/i);
  assert.doesNotMatch(formatViewStatusResult({ status: "succeeded", situation }), /no damaging contact is priced/);
});

test("status uses observed hit damage and does not price a distant hostile", async (t) => {
  const { bot, combat } = createFakeBot({ entities: { 2: { name: "zombie", position: new Vec3(4.5, 64, 0.5) } } });
  using perception = new CombatPerception(bot, new FoeMarks());
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  combat.hurtBot(4, 2);
  const context = { perception, resolvedIds: perception.resolvedIds, attackerIds: perception.attackerIds, foes: perception.foes };
  const situation = await observeLiveSituation(bot, data, idleActivity, () => null, () => 1.5, context);
  assert.equal(situation.nearby.hostiles[0]!.threat.damagePerHit, 4);
  bot.entities[2]!.position = new Vec3(12.5, 64, 0.5);
  const distant = await observeLiveSituation(bot, data, idleActivity);
  assert.doesNotMatch(formatViewStatusResult({ status: "succeeded", situation: distant }), /clearing damaging contacts/);
});

test("status assesses nearby hostiles and reports the fight estimate", async (t) => {
  const { bot } = createFakeBot({ entities: { 2: { name: "zombie", position: new Vec3(4.5, 64, 0.5) } } });
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const situation = await observeLiveSituation(bot, data, idleActivity);
  assert.deepEqual(situation.nearby.hostiles[0]!.threat, { damagePerHit: 3, hitsToKillYou: 7, yourHitsToKill: 22, explodes: false, unknownMelee: false });
  assert.ok(Math.abs(situation.nearby.fight!.margin! - 0.606) < 0.001);
  assert.equal(situation.nearby.fight!.fightMargin, 1.5);
  assert.equal(situation.nearby.fight!.weapon, null);
  assert.equal((await observeLiveSituation(bot, data, idleActivity, () => null, () => 2)).nearby.fight!.fightMargin, 2);
  assert.match(formatViewStatusResult({ status: "succeeded", situation }), /zombie x1: you need 22 hits each \(bare hands\), clearing damaging contacts in contact range or observed attacking costs ~33 of 20 health; margin 0\.6 < 1\.5/);
  bot.entities[2]!.position = new Vec3(40, 64, 0.5);
  assert.equal((await observeLiveSituation(bot, data, idleActivity)).nearby.fight, null);
  const creeper = createFakeBot({ entities: { 3: { name: "creeper", position: new Vec3(4.5, 64, 0.5) } } }).bot;
  const threat = (await observeLiveSituation(creeper, data, idleActivity)).nearby.hostiles[0]!.threat;
  assert.equal(threat.explodes, true);
  assert.equal(threat.damagePerHit, null);
});

test("status exposes open-sky policy and the planned or reached exit, with a null default", async (t) => {
  const bot = liveBot();
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  assert.deepEqual((await observeLiveSituation(bot, data, idleActivity)).navigation, { reportOpenSky: false, coverExit: null });
  setNavigationPolicyProvider(bot, () => ({ ...DEFAULT_NAVIGATION_POLICY, report_open_sky: true }));
  const coverExit = { at: { x: 4, y: 64, z: 0 }, plannedAt: "2026-11-09T00:00:00.000Z", reached: true };
  const situation = await observeLiveSituation(bot, data, idleActivity, () => coverExit);
  assert.deepEqual(viewStatusResultSchema.parse({ status: "succeeded", situation }).situation.navigation, { reportOpenSky: true, coverExit });
});

test("status reports the burn estimate only while burning", async (t) => {
  const bot = liveBot();
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const index = bot.registry.entitiesByName.player!.metadataKeys!.indexOf("shared_flags");
  Reflect.set(bot.entity.metadata, index, 1);
  recordFireContact(bot, "lava", bot.time.age);
  assert.deepEqual((await observeLiveSituation(bot, data, idleActivity)).vitals.burn, { ticks: 300, hp: 15 });
  Reflect.set(bot.entity.metadata, index, 0);
  assert.equal((await observeLiveSituation(bot, data, idleActivity)).vitals.burn, null);
});
test("reports the observed clock without predicting daylight outside the Overworld", async (t) => {
  // Servers may supply a custom dimension beyond Mineflayer's built-in union.
  for (const dimension of ["the_nether", "the_end", "custom_dimension"]) {
    // The time of day is the server's (`bot.time` is re-read from it), so the scene starts at 11934.
    const bot = liveBot({ timeOfDay: 11934 });
    Object.assign(bot.game, { dimension });
    bot.isSleeping = false;
    const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
    const result = viewStatusResultSchema.parse({ status: "succeeded", situation });
    assert.equal(result.situation.dimension, dimension, dimension);
    assert.deepEqual(
      result.situation.clock,
      {
        timeOfDay: 11934,
        worldAge: 24000,
        phase: null,
        ticksUntilChange: null,
        minutesUntilChange: null,
        sleeping: false,
        raining: false,
      },
      dimension,
    );
    const markdown = formatViewStatusResult(result);
    assert.match(markdown, /World clock 11934/, dimension);
    assert.match(
      markdown,
      dimension === "custom_dimension"
        ? /daylight cycle unknown for this dimension/
        : /no daylight cycle in this dimension/,
      dimension,
    );
    assert.doesNotMatch(markdown, /night falls|day breaks|\(day\)|\(night\)/, dimension);
  }
});

test("reports vitals, the clock, position, inventory, and loaded neighbours from the live bot", async (t) => {
  assert.deepEqual(parseViewStatusRequest(undefined), {});
  assert.deepEqual(parseViewStatusRequest({}), {});
  assert.throws(() => parseViewStatusRequest({ radius: 8 }), "the range is the action's, not the caller's");

  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const situation = await observeLiveSituation(liveBot(), data, idleActivity);

  assert.equal(situation.botId, "TestBot");
  assert.deepEqual(situation.vitals, { health: 18.1, food: 12, saturation: 0.4, airSupplyTicks: null, burning: null, burn: null, armour: null, armourToughness: null });
  assert.deepEqual(situation.clock, {
    timeOfDay: 13826,
    worldAge: 24000,
    phase: "night",
    ticksUntilChange: 9633,
    minutesUntilChange: 8,
    sleeping: true,
    raining: false,
  });
  assert.deepEqual(situation.position, {
    x: -9.5,
    y: 99,
    z: 18.68,
    chunkX: -1,
    chunkZ: 1,
    headingDegrees: 270,
    onGround: true,
    inWater: false,
    // Mineflayer's physics writes the body's lava test onto the entity every tick (prismarine-physics
    // `PlayerState.apply`, index.js:859), so a live bot reports false here; no contract check covers it yet.
    inLava: false,
  });
  // Vanilla tools and armour carry their durability from the item data (prismarine-item reads `maxDurability` from
  // the registry, `durabilityUsed` 0 on a fresh stack); no contract check covers it yet.
  assert.deepEqual(situation.inventory, {
    usedSlots: 3,
    freeSlots: 33,
    stacks: [
      { slot: 5, location: "head", name: "diamond_helmet", count: 1, held: false, durability: { remaining: 363, maximum: 363 }, families: ["helmet"] },
      { slot: 9, location: "main", name: "cobblestone", count: 64, held: false, durability: null, families: [] },
      { slot: 10, location: "main", name: "cobblestone", count: 12, held: false, durability: null, families: [] },
      { slot: 36, location: "hotbar", name: "stone_pickaxe", count: 1, held: true, durability: { remaining: 131, maximum: 131 }, families: ["pickaxe"] },
      { slot: 45, location: "off-hand", name: "shield", count: 1, held: false, durability: { remaining: 336, maximum: 336 }, families: ["shield"] },
    ],
    foods: [],
    rawFood: { allow: "emergency_only", hungerAtMost: 6, healthBelow: 18, regenerationHunger: 18 },
  });
  // Players, the bot's own entity, and dropped items are in no mob category, and
  // the loaded-mob summary reaches entities the bounded threat list cannot: the
  // slime sixty blocks off is loaded but outside the sixteen-block hostile range.
  assert.deepEqual(situation.nearby, {
    rangeBlocks: 16,
    players: [
      { username: "Faraway", distance: null, position: null },
      { username: "Scout", distance: 5.3, position: { x: -12, y: 99, z: 14 } },
    ],
    hostiles: [{ name: "zombie", distance: 5, position: { x: -4.5, y: 99, z: 18.68 }, threat: { damagePerHit: 3, hitsToKillYou: 7, yourHitsToKill: 7, explodes: false, unknownMelee: false } }],
    fight: { effectiveHealth: 18.08, fightMargin: 1.5, healthLostToClear: 17.5, margin: 18.08 / 17.5,
      source: { measured: true, version: "1.21.4" }, ticksToClear: 7 * (20 / 1.2), ticksToDie: 18.08 / (3 / 20), weapon: "stone_pickaxe" },
    mobs: [
      {
        name: "cow",
        age: "adult",
        kind: "animal",
        hostile: false,
        count: 2,
        nearest: { entityId: 4, distance: 1.6, position: { x: -8, y: 99, z: 18 } },
      },
      {
        name: "zombie",
        age: "adult",
        kind: "hostile",
        hostile: true,
        count: 1,
        nearest: { entityId: 1, distance: 5, position: { x: -4.5, y: 99, z: 18.68 } },
      },
      {
        name: "bat",
        age: "not_applicable",
        kind: "ambient",
        hostile: false,
        count: 1,
        nearest: { entityId: 6, distance: 6, position: { x: -9.5, y: 105, z: 18.68 } },
      },
      {
        name: "villager",
        age: "adult",
        kind: "passive",
        hostile: false,
        count: 1,
        nearest: { entityId: 7, distance: 6, position: { x: -15.5, y: 99, z: 18.68 } },
      },
      {
        name: "cod",
        age: "not_applicable",
        kind: "water_creature",
        hostile: false,
        count: 1,
        nearest: { entityId: 8, distance: 10, position: { x: -9.5, y: 99, z: 8.68 } },
      },
      {
        name: "rabbit",
        age: "adult",
        kind: "animal",
        hostile: false,
        count: 1,
        nearest: { entityId: 9, distance: 39.5, position: { x: 30, y: 99, z: 18.68 } },
      },
      {
        name: "slime",
        age: "not_applicable",
        kind: "mob",
        hostile: true,
        count: 1,
        nearest: { entityId: 10, distance: 60, position: { x: -9.5, y: 99, z: 78.68 } },
      },
    ],
    droppedItems: [
      { name: "coal", count: 3, distance: 2, position: { x: -9.5, y: 99, z: 20.68 } },
      { name: "dirt", count: 1, distance: 49.5, position: { x: 40, y: 99, z: 20.68 } },
    ],
  });
});

test("refreshes the queryable status and inventory rows in the same read", async (t) => {
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  await observeLiveSituation(liveBot(), data, idleActivity);

  assert.deepEqual(
    data.read(
      "SELECT bot_id, game_mode, time_of_day, is_sleeping, is_raining, on_ground, in_water, saturation FROM bot_status",
    ),
    [
      {
        bot_id: "TestBot",
        game_mode: "survival",
        time_of_day: 13826,
        is_sleeping: 1,
        is_raining: 0,
        on_ground: 1,
        in_water: 0,
        saturation: 0.4,
      },
    ],
  );
  assert.deepEqual(data.read("SELECT slot, location, item_name, count, held FROM bot_inventory ORDER BY slot"), [
    { slot: 5, location: "head", item_name: "diamond_helmet", count: 1, held: 0 },
    { slot: 9, location: "main", item_name: "cobblestone", count: 64, held: 0 },
    { slot: 10, location: "main", item_name: "cobblestone", count: 12, held: 0 },
    { slot: 36, location: "hotbar", item_name: "stone_pickaxe", count: 1, held: 1 },
    { slot: 45, location: "off-hand", item_name: "shield", count: 1, held: 0 },
  ]);
  // Fresh vanilla stacks: their whole durability from the item data, as in the inventory report above.
  assert.deepEqual(data.read("SELECT class, rank > 0 AS ranked, item_name, durability_left FROM bot_tools WHERE item_name IS NOT NULL OR class = 'shovel' ORDER BY class"), [
    { class: "helmet", ranked: 1, item_name: "diamond_helmet", durability_left: 363 },
    { class: "pickaxe", ranked: 1, item_name: "stone_pickaxe", durability_left: 131 },
    { class: "shield", ranked: 1, item_name: "shield", durability_left: 336 },
    { class: "shovel", ranked: 0, item_name: null, durability_left: null },
  ], "a carried item has a rank above 0, a class with none carried has 0");
});

test("renders one compact Markdown situation report", async (t) => {
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const action = createViewStatusAction(liveBot(), data, idleActivity);
  assert.equal(action.execution.kind, "information");
  assert.equal(action.annotations?.readOnlyHint, true);

  const result = await action.execute(action.parse({}), {});
  const markdown = formatViewStatusResult(result);

  assert.match(markdown, /Health 18\.1\/20, hunger 12\/20, saturation 0\.4/);
  assert.match(markdown, /Time of day 13826 \(night\); day breaks in 9633 ticks \(~8 min\)/);
  assert.match(markdown, /Sleeping: yes; raining: no/);
  assert.match(markdown, /`-9\.5, 99, 18\.68`, chunk `-1, 1`, heading 270°/);
  assert.match(markdown, /### Inventory \(3 of 36 slots used, 33 free\)/);
  assert.match(markdown, /- Held: stone_pickaxe x1/);
  assert.match(markdown, /- Worn: head diamond_helmet, off-hand shield/);
  assert.match(markdown, /- cobblestone x76 \(slots 9, 10\)/);
  assert.match(markdown, /\n- pickaxe: stone_pickaxe \(slot 36, 131\/131 durability\)\n/, "the best tools line prints the item name");
  assert.match(markdown, /\n- shovel: none\n/);
  assert.doesNotMatch(markdown, /pickaxe: stone \(/, "no material label read from the name");
  assert.match(markdown, /- Players: Faraway \(online, not loaded nearby\); Scout 5\.3 blocks away at `-12, 99, 14`/);
  assert.match(markdown, /- Hostiles: zombie 5 blocks away/);
  assert.match(markdown, /- Loaded mobs \(every loaded chunk, any distance\):\n/);
  assert.match(markdown, /\n {2}- cow \(animal, adult\) x2, nearest #4 1\.6 at `-8, 99, 18`\n/);
  assert.match(markdown, /\n {2}- rabbit \(animal, adult\) x1, nearest #9 39\.5 at `30, 99, 18\.68`\n/);
  assert.match(markdown, /bat \(ambient\) x1/);
  assert.doesNotMatch(markdown, /not_applicable/);
  assert.match(markdown, /- Dropped items \(every loaded chunk, nearest 16\): coal x3 2 blocks away/);
  assert.match(markdown, /Refreshed `main\.bot_status` and `main\.bot_inventory`/);
});

test("public status reports own air, burning, lava, per-slot durability and live takeover ownership", async (t) => {
  const bot = liveBot();
  const metadata: unknown[] = [];
  const keys = registry.entitiesByName.player!.metadataKeys!;
  metadata[keys.indexOf("air_supply")] = -2;
  metadata[keys.indexOf("shared_flags")] = 1;
  Object.assign(bot.entity, { metadata, isInLava: true });
  // This value can come from another entity in older Mineflayer. It must not be used.
  bot.oxygenLevel = 20;
  Object.assign(bot.inventory.slots[5]!, { maxDurability: 363, durabilityUsed: 362 });
  Object.assign(bot.inventory.slots[45]!, { maxDurability: 336, durabilityUsed: 336 });
  const activeAction = { action: "hostile_reflex", startedAt: "2026-09-06T00:00:00.000Z" };
  let activity: ReturnType<typeof idleActivity> | { owner: "takeover"; activeAction: typeof activeAction } =
    idleActivity();
  const action = createViewStatusAction(
    bot,
    temporaryBotData({ botId: "TestBot", closeAfter: t }),
    () => activity,
  );
  assert.equal((await action.execute({}, {})).situation.activity.owner, "idle");
  activity = { owner: "takeover", activeAction };
  const result = viewStatusResultSchema.parse(await action.execute({}, {}));
  assert.equal(result.situation.vitals.airSupplyTicks, -2);
  assert.equal(result.situation.vitals.burning, true);
  assert.equal(result.situation.position.inLava, true);
  assert.deepEqual(result.situation.activity, activity);
  assert.deepEqual(result.situation.inventory.stacks.find((item) => item.slot === 5)?.durability, {
    remaining: 1,
    maximum: 363,
  });
  assert.deepEqual(result.situation.inventory.stacks.find((item) => item.slot === 45)?.durability, {
    remaining: 0,
    maximum: 336,
  });
  const rendered = formatViewStatusResult(result);
  assert.match(rendered, /Air supply: -2 ticks; burning: yes; in lava: yes/);
  assert.match(rendered, /Physical owner: takeover; action: hostile_reflex since 2026-09-06T00:00:00.000Z/);
  assert.match(rendered, /diamond_helmet \(slot 5, head\) 1\/363 remaining/);
  assert.match(rendered, /shield \(slot 45, off-hand\) 0\/336 remaining/);
});

test("missing own metadata remains unknown even with a full oxygenLevel; observed zero and false remain facts", async (t) => {
  const bot = liveBot();
  bot.oxygenLevel = 20;
  // The entity as Mineflayer's login leaves it (`entities.js:100-112`), before the first physics tick writes its lava
  // test (prismarine-physics `PlayerState.apply`): no `isInLava` yet.
  Reflect.deleteProperty(bot.entity, "isInLava");
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const unknown = await observeLiveSituation(bot, data, idleActivity);
  assert.equal(unknown.vitals.airSupplyTicks, null);
  assert.equal(unknown.vitals.burning, null);
  assert.equal(unknown.position.inLava, null);
  assert.match(
    formatViewStatusResult({ status: "succeeded", situation: unknown }),
    /Air supply: unknown; burning: unknown; in lava: unknown/,
  );
  const metadata: unknown[] = [];
  const keys = registry.entitiesByName.player!.metadataKeys!;
  metadata[keys.indexOf("air_supply")] = 0;
  metadata[keys.indexOf("shared_flags")] = 0;
  Object.assign(bot.entity, { metadata, isInLava: false });
  const observed = await observeLiveSituation(bot, data, idleActivity);
  assert.equal(observed.vitals.airSupplyTicks, 0);
  assert.equal(observed.vitals.burning, false);
  assert.equal(observed.position.inLava, false);
});

test("species-age groups expose a farther adult without losing the nearest baby or species total", async (t) => {
  const bot = liveBot({
    entities: {
      2942: loaded("piglin", FEET.offset(1, 0, 0)),
      2941: loaded("piglin", FEET.offset(3, 0, 0)),
      2943: loaded("piglin", FEET.offset(4, 0, 0)),
      2944: loaded("piglin", FEET.offset(5, 0, 0)),
    },
  });
  const babyKey = registry.entitiesByName.piglin!.metadataKeys!.indexOf("baby");
  const pigs = [bot.entities[2942]!, bot.entities[2941]!, bot.entities[2943]!, bot.entities[2944]!];
  Object.assign(pigs[0]!.metadata, { [babyKey]: true });
  Object.assign(pigs[2]!.metadata, { [babyKey]: false });
  Object.assign(pigs[3]!.metadata, { [babyKey]: "unsupported" });
  const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  const groups = situation.nearby.mobs.filter((mob) => mob.name === "piglin");
  assert.deepEqual(
    groups.map(({ age, count, nearest }) => ({ age, count, id: nearest.entityId })),
    [
      { age: "baby", count: 1, id: 2942 },
      { age: "adult", count: 2, id: 2941 },
      { age: "unknown", count: 1, id: 2944 },
    ],
  );
  assert.equal(
    groups.reduce((total, group) => total + group.count, 0),
    4,
  );
  const result = { status: "succeeded" as const, situation };
  viewStatusResultSchema.parse(result);
  assert.match(formatViewStatusResult(result), /piglin \(hostile, age unknown\) x1/);
  assert.match(formatViewStatusResult(result), /piglin \(hostile, adult\) x2, nearest #2941/);
});

// `breedable` on a grown, not hostile animal group: 2 or more of its food carried and 2 or more grown ones free to breed within
// BREED_RANGE (a parent a done breed fed rests in `breedRestOf` until its rest ends).
const SEEDS: NonNullable<FakeInventoryOptions["slots"]> = { 36: { name: "stone_pickaxe" }, 9: { name: "wheat_seeds", count: 2 } };

test("breedable names the food, its count and the grown ones in range when 2 food and 2 free adults stand", async (t) => {
  const bot = liveBot({
    carried: SEEDS,
    entities: {
      201: loaded("chicken", FEET.offset(5, 0, 0)),
      202: loaded("chicken", FEET.offset(8, 0, 0)),
      203: loaded("chicken", FEET.offset(10, 0, 0)),
    },
  });
  const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  assert.deepEqual(
    situation.nearby.mobs.filter((mob) => mob.name === "chicken"),
    [
      {
        name: "chicken",
        kind: "animal",
        hostile: false,
        age: "adult",
        count: 3,
        nearest: { entityId: 201, distance: 5, position: { x: -4.5, y: 99, z: 18.68 } },
        breedable: { food: "wheat_seeds", carried: 2, adults: 3 },
      },
    ],
  );
});

test("breedable is absent with one food carried", async (t) => {
  const bot = liveBot({
    carried: { 36: { name: "stone_pickaxe" }, 9: { name: "wheat_seeds", count: 1 } },
    entities: { 201: loaded("chicken", FEET.offset(5, 0, 0)), 202: loaded("chicken", FEET.offset(8, 0, 0)) },
  });
  const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  const chicken = situation.nearby.mobs.find((mob) => mob.name === "chicken");
  assert.ok(chicken);
  assert.equal(chicken.count, 2);
  assert.equal(Object.hasOwn(chicken, "breedable"), false);
});

test("breedable is absent when only one grown one stands within BREED_RANGE: the other two are 20 blocks away", async (t) => {
  const bot = liveBot({
    carried: SEEDS,
    entities: {
      201: loaded("chicken", FEET.offset(5, 0, 0)),
      202: loaded("chicken", FEET.offset(20, 0, 0)),
      203: loaded("chicken", FEET.offset(20, 0, 2)),
    },
  });
  const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  const chicken = situation.nearby.mobs.find((mob) => mob.name === "chicken");
  assert.ok(chicken);
  assert.equal(chicken.count, 3);
  assert.equal(Object.hasOwn(chicken, "breedable"), false);
});

test("breedable is set on the grown group only: the young group of the same kind has none", async (t) => {
  const bot = liveBot({
    carried: SEEDS,
    entities: {
      201: loaded("chicken", FEET.offset(5, 0, 0)),
      202: loaded("chicken", FEET.offset(8, 0, 0)),
      203: loaded("chicken", FEET.offset(6, 0, 0), { baby: true }),
      204: loaded("chicken", FEET.offset(7, 0, 0), { baby: true }),
      205: loaded("chicken", FEET.offset(9, 0, 0), { baby: true }),
    },
  });
  const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  assert.deepEqual(
    situation.nearby.mobs
      .filter((mob) => mob.name === "chicken")
      .map(({ age, count, breedable }) => ({ age, count, breedable: breedable ?? null })),
    [
      { age: "adult", count: 2, breedable: { food: "wheat_seeds", carried: 2, adults: 2 } },
      { age: "baby", count: 3, breedable: null },
    ],
  );
});

test("breedable is never set on a hostile animal kind: a hoglin is registry animal and hostile, with its food carried", async (t) => {
  const bot = liveBot({
    carried: { 36: { name: "stone_pickaxe" }, 9: { name: "crimson_fungus", count: 2 } },
    entities: { 201: loaded("hoglin", FEET.offset(5, 0, 0)), 202: loaded("hoglin", FEET.offset(8, 0, 0)) },
  });
  const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  const hoglin = situation.nearby.mobs.find((mob) => mob.name === "hoglin");
  assert.ok(hoglin);
  assert.deepEqual({ kind: hoglin.kind, hostile: hoglin.hostile, age: hoglin.age, count: hoglin.count }, { kind: "animal", hostile: true, age: "adult", count: 2 });
  assert.equal(Object.hasOwn(hoglin, "breedable"), false);
});

test("breedable counts only the grown ones not resting after a breed: two rested parents leave one free", async (t) => {
  const bot = liveBot({
    carried: SEEDS,
    entities: {
      201: loaded("chicken", FEET.offset(5, 0, 0)),
      202: loaded("chicken", FEET.offset(8, 0, 0)),
      203: loaded("chicken", FEET.offset(10, 0, 0)),
    },
  });
  // The breed action keeps its parents' rest in `breedRestOf`, keyed by uuid; the fake gives entities none, so the two parents get one here.
  Reflect.set(bot.entities[201]!, "uuid", "00000000-0000-4000-8000-0000000000c1");
  Reflect.set(bot.entities[202]!, "uuid", "00000000-0000-4000-8000-0000000000c2");
  const rest = breedRestOf(bot) as Map<string, number>;
  rest.set("00000000-0000-4000-8000-0000000000c1", bot.time.age + 6000);
  rest.set("00000000-0000-4000-8000-0000000000c2", bot.time.age + 6000);
  const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  const chicken = situation.nearby.mobs.find((mob) => mob.name === "chicken");
  assert.ok(chicken);
  assert.equal(chicken.count, 3);
  assert.equal(Object.hasOwn(chicken, "breedable"), false);
});

test("breedable counts an adult at exactly BREED_RANGE (16 blocks) and not one at 17", async (t) => {
  const bot = liveBot({
    carried: SEEDS,
    entities: {
      201: loaded("chicken", FEET.offset(5, 0, 0)),
      202: loaded("chicken", FEET.offset(16, 0, 0)),
      203: loaded("chicken", FEET.offset(17, 0, 0)),
    },
  });
  const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  const chicken = situation.nearby.mobs.find((mob) => mob.name === "chicken");
  assert.ok(chicken);
  assert.equal(chicken.count, 3);
  assert.deepEqual(chicken.breedable, { food: "wheat_seeds", carried: 2, adults: 2 });
});

test("breedable frees a parent whose rest ends at this world age and keeps one still resting one tick later", async (t) => {
  const bot = liveBot({
    carried: SEEDS,
    entities: {
      201: loaded("chicken", FEET.offset(5, 0, 0)),
      202: loaded("chicken", FEET.offset(8, 0, 0)),
      203: loaded("chicken", FEET.offset(10, 0, 0)),
    },
  });
  // The fake gives entities no uuid: each parent gets one here, as the breed action keys its rest by uuid.
  Reflect.set(bot.entities[201]!, "uuid", "00000000-0000-4000-8000-0000000000d1");
  Reflect.set(bot.entities[202]!, "uuid", "00000000-0000-4000-8000-0000000000d2");
  const rest = breedRestOf(bot) as Map<string, number>;
  rest.set("00000000-0000-4000-8000-0000000000d1", bot.time.age);
  rest.set("00000000-0000-4000-8000-0000000000d2", bot.time.age + 1);
  const situation = await observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  const chicken = situation.nearby.mobs.find((mob) => mob.name === "chicken");
  assert.ok(chicken);
  assert.equal(chicken.count, 3);
  assert.deepEqual(chicken.breedable, { food: "wheat_seeds", carried: 2, adults: 2 });
});

test("status lists the players the brain marked to fight, sorted; no marks, no line", async (t) => {
  const { bot } = createFakeBot({});
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const unmarked = await observeLiveSituation(bot, data, idleActivity);
  assert.deepEqual(unmarked.foes, []);
  assert.doesNotMatch(formatViewStatusResult({ status: "succeeded", situation: unmarked }), /Fighting \(marked\)/);

  const foes = new FoeMarks();
  foes.mark("Steve");
  foes.mark("Kevin");
  const context = { resolvedIds: new Set<number>(), attackerIds: new Set<number>(), foes };
  const marked = await observeLiveSituation(bot, data, idleActivity, () => null, () => 1.5, context);
  assert.deepEqual(marked.foes, ["Kevin", "Steve"]);
  assert.match(formatViewStatusResult({ status: "succeeded", situation: marked }), /- Fighting \(marked\): Kevin, Steve/);
});

test("a carried diamond_sword reports families [sword]; item_families names shipped tags before a tags packet, the server after", async (t) => {
  const bot = liveBot({ carried: { 36: { name: "diamond_sword" }, 9: { name: "bread", count: 3 } } });
  watchServerTags(bot);
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });

  const before = await observeLiveSituation(bot, data, idleActivity);
  assert.deepEqual(before.inventory.stacks.find((stack) => stack.name === "diamond_sword")?.families, ["sword"]);
  assert.deepEqual(before.inventory.stacks.find((stack) => stack.name === "bread")?.families, ["food"]);
  assert.deepEqual(before.item_families, { source: "shipped", version: bot.version, overrides: ["minecraft"] });
  assert.deepEqual(data.read("SELECT item_families_json FROM bot_status"), [{ item_families_json: JSON.stringify(before.item_families) }]);
  assert.deepEqual(data.read("SELECT families FROM bot_inventory WHERE item_name = 'diamond_sword'"), [{ families: '["sword"]' }]);
  const markdown = formatViewStatusResult(viewStatusResultSchema.parse({ status: "succeeded", situation: before }));
  assert.match(markdown, /Item families: shipped tags \(1\.21\.4\) \+ override minecraft/);

  // A real server never sends an empty packet: one group with one measured tag (`fake-bot-tags.ts`).
  emitFakeTags(bot, [{ tagType: "minecraft:item", tags: [{ tagName: "minecraft:swords", entries: [bot.registry.itemsByName.diamond_sword!.id] }] }]);
  assert.equal((await observeLiveSituation(bot, data, idleActivity)).item_families.source, "server");
});

test("the night line says the night ends only if nobody sleeps, and the clock carries the sleepers the server needs", async (t) => {
  const bot = liveBot();
  const watch = watchNightFacts(bot);
  t.after(() => watch.dispose());
  hearSleepCount(bot, 1, 2);
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const situation = await observeLiveSituation(bot, data, idleActivity);
  assert.equal(situation.clock.sleepersNeeded, 2);
  assert.equal(situation.clock.lastNightsMinutes, undefined, "no night was seen end, so none is listed");
  assert.match(formatViewStatusResult({ status: "succeeded", situation }), /day breaks in 9633 ticks \(~8 min\) if nobody sleeps/);
});

test("a carried raw food names its cooked form", async (t) => {
  const bot = liveBot({ carried: { 9: { name: "beef", count: 3 }, 10: { name: "bread", count: 2 } } });
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const foods = (await observeLiveSituation(bot, data, idleActivity)).inventory.foods;
  // Most filling first: bread (5 points) before beef (3).
  assert.deepEqual(foods, [
    { name: "bread", count: 2, points: 5, saturation: 6, cooksInto: null },
    { name: "beef", count: 3, points: 3, saturation: 1.8, cooksInto: { name: "cooked_beef", points: 8 } },
  ]);
  const text = formatViewStatusResult(viewStatusResultSchema.parse({ status: "succeeded", situation: await observeLiveSituation(bot, data, idleActivity) }));
  assert.match(text, /beef x3 \(3 hunger points, 1\.8 saturation each; cooks into cooked_beef, 8\)/);
  // Guard: the literals above follow the registry; a data change fails here, not silently.
  assert.equal(bot.registry.foodsByName.beef?.foodPoints, 3);
  assert.equal(bot.registry.foodsByName.cooked_beef?.foodPoints, 8);
});

test("the raw-food rule follows policy edits and reset", async (t) => {
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const never = liveBot({ carried: { 9: { name: "beef", count: 3 } } });
  const policy = new SurvivalPolicyState(never);
  await policy.edit({ operation: "set", expected_revision: policy.snapshot().revision,
    changes: { food: { raw: { allow: "never" } } }, lifetime: { kind: "session" }, reason: "test" });
  assert.deepEqual((await observeLiveSituation(never, data, idleActivity)).inventory.rawFood, {
    allow: "never",
    hungerAtMost: 6,
    healthBelow: 18,
    regenerationHunger: 18,
  });
  await policy.reset("test reset");
  assert.equal((await observeLiveSituation(never, data, idleActivity)).inventory.rawFood.allow, "emergency_only");
});

test("hostilesNow counts around each death", async (t) => {
  const { bot } = createFakeBot({
    position: { x: 0.5, y: 64, z: 0.5 },
    groundY: 63,
    loadedColumns: [[0, 0], [7, 0]],
    entities: {
      2: { name: "zombie", position: { x: 115.5, y: 64, z: 0.5 } },
      3: { name: "zombie", position: { x: 8.5, y: 64, z: 0.5 } },
    },
  });
  const data = temporaryBotData({ botId: bot.username, closeAfter: t });
  const payload = (x: number) => ({ dimension: "overworld", position: { x, y: 64, z: 0.5 }, cause: null, worldAge: 24_000 });
  recordEvent(data, bot.username, { type: "player_death", observedAt: "unloaded", summary: "died", payload: payload(400.5) });
  recordEvent(data, bot.username, { type: "player_death", observedAt: "near", summary: "died", payload: payload(120.5) });
  const situation = await observeLiveSituation(bot, data, idleActivity);
  const parsed = viewStatusResultSchema.parse({ status: "succeeded", situation });
  assert.deepEqual(parsed.situation.lastDeath?.hostilesNow, [{ name: "zombie", count: 1, nearest: 5 }]);
  assert.equal(parsed.situation.recentDeaths?.[1]?.hostilesNow, null);
  const withoutFacts = { ...parsed.situation, lastDeath: { ...parsed.situation.lastDeath!, hostilesNow: undefined, place: undefined } };
  assert.equal(viewStatusResultSchema.safeParse({ status: "succeeded", situation: withoutFacts }).success, true);
});

test("a death's place and hostilesNow parse when present and bad values are refused", async (t) => {
  const { bot } = createFakeBot();
  const data = temporaryBotData({ botId: bot.username, closeAfter: t });
  const context = { lastAlive: null, food: 20, held: null, armour: { head: null, chest: null, legs: null, feet: null },
    carriesWeapon: false, bestMelee: null, enclosed: false, respawn: null,
    place: { inCave: null, surfaceY: 59, hostiles: [{ name: "zombie", count: 2, nearest: 3 }] } };
  recordEvent(data, bot.username, { type: "player_death", observedAt: "died", summary: "died", payload: {
    dimension: "overworld", position: { x: 1, y: 31, z: 0 }, cause: null, worldAge: 24_000, context } });
  const parsed = viewStatusResultSchema.parse({ status: "succeeded", situation: await observeLiveSituation(bot, data, idleActivity) });
  assert.deepEqual(parsed.situation.lastDeath?.place, context.place);
  const badCount = { ...parsed.situation.lastDeath!, place: { inCave: true, surfaceY: 59, hostiles: [{ name: "zombie", count: 0, nearest: 3 }] } };
  assert.equal(viewStatusResultSchema.safeParse({ status: "succeeded", situation: { ...parsed.situation, lastDeath: badCount } }).success, false);
});

test("a player in spectator mode is left out of the nearby players, and listed again in survival", async (t) => {
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  // Camera stands two blocks from the bot. Only its game mode says it watches and is no body.
  const bot = liveBot({ entities: { 13: loaded("player", new Vec3(-7.5, 99, 18.68)) } });
  bot.players.Camera = { ...bot.players.Scout!, username: "Camera", gamemode: 3, entity: bot.entities[13]! };

  // Measured (plan 2026-12-22-spectators-ignored Task 1): a spectator's entity is unset at once, its mode stays 3.
  Object.assign(bot.players.Camera, { entity: null });
  const unseen = await observeLiveSituation(bot, data, idleActivity);
  assert.deepEqual(unseen.nearby.players.map((player) => player.username), ["Faraway", "Scout"]);

  // Unmeasured: a spectator whose entity stays loaded. Waits for Task 6's measure on Paper (same plan).
  bot.players.Camera.entity = bot.entities[13]!;
  const spectating = await observeLiveSituation(bot, data, idleActivity);
  assert.deepEqual(spectating.nearby.players.map((player) => player.username), ["Faraway", "Scout"]);

  bot.players.Camera.gamemode = 0;
  const surviving = await observeLiveSituation(bot, data, idleActivity);
  assert.deepEqual(surviving.nearby.players[0], { username: "Camera", distance: 2, position: { x: -7.5, y: 99, z: 18.68 } });
  assert.deepEqual(surviving.nearby.players.map((player) => player.username), ["Camera", "Faraway", "Scout"]);
});

test("status reports the bot's pickup totals of its connection, and none with no observer", async (t) => {
  const { bot, entities } = createFakeBot();
  const data = temporaryBotData({ botId: bot.username, closeAfter: t });
  assert.equal("pickedUp" in (await observeLiveSituation(bot, data, idleActivity)), false);
  const totals = attachPickupTotals(bot);
  const drop = entities.spawn({ name: "item", position: { x: 2.5, y: 64, z: 0.5 }, item: { name: "cobblestone", count: 3 } });
  entities.takenBy(bot.entity, drop, 3);
  const situation = await observeLiveSituation(bot, data, idleActivity);
  assert.deepEqual(situation.pickedUp, { session: totals.read().session, complete: true, items: { cobblestone: 3 } });
  assert.equal(viewStatusResultSchema.safeParse({ status: "succeeded", situation }).success, true);
  totals.dispose();
});
