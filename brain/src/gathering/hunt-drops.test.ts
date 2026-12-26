// Hunt refusals retain past sightings without treating them as currently loaded targets.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { FENCED } from "../agent/pen-census-fixtures.test.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { KnownHerd, KnownPen } from "../memory.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { shippedFoods } from "../testing-foods.ts";
import type { MobWhereabouts } from "./mob-source.ts";
import { cut } from "../prompt-budget.ts";
import { FAILURE_DETAIL_CHARS, STEP_DETAIL_CHARS } from "../prompt-parts.ts";
import { runStep } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { HostileInterruptions } from "./hostile-interruptions.ts";
import { assessHuntFailure, describeLastSeen, describeSources, describeWhereabouts, huntAll } from "./hunt-drops.ts";
import { newKnowledge } from "./how-to-get.ts";

const sightings = [{ x: 210, y: 64, z: -40, distance: 130, minutesAgo: 4, count: 3 }];
const failure = { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight." } as const;
const sheep = { mob: "sheep", chance: 1, hostile: false, loaded: 0, spawnData: true, biomes: ["plains", "meadow"], explored: { biome: "plains", x: 12, z: -40, distance: 140 } };
const blaze = { mob: "blaze", chance: 1, hostile: true, loaded: 0, spawnData: true, biomes: [], elsewhere: ["the_nether"], explored: null };
// The sheep of the 1.21.4 data: its 23 biomes, the three longest first (the names after them are made up).
const SHEEP_BIOMES = ["windswept_gravelly_hills", "old_growth_birch_forest", "old_growth_spruce_taiga", ...Array.from({ length: 20 }, (_, index) => `made_up_biome_${index}`)];
const far = { mob: "sheep", chance: 1, hostile: false, loaded: 0, spawnData: true, biomes: SHEEP_BIOMES, explored: { biome: "windswept_gravelly_hills", x: -12345, z: -23456, distance: 1234 } };
const NOT_LOADED = { status: "failed" as const, detail: "[HUNT_TARGET_NOT_LOADED] No loaded sheep to hunt in sight after observing white_wool 0/3." };
const NEAREST = "nearest explored windswept_gravelly_hills at -12345 -23456";

test("the hunted mob's spawn places join the failure, unless it is loaded", async () => {
  const cases = [
    { item: "white_wool", mob: "sheep", source: sheep, detail: "[HUNT_TARGET_NOT_LOADED] No loaded sheep to hunt in sight. (sheep: nearest explored plains at 12 -40, 140 blocks away; none loaded, spawns in plains, meadow; hunted sheep for white_wool; no other mob drops it)" },
    { item: "white_wool", mob: "sheep", source: { ...sheep, loaded: 1 }, detail: "[HUNT_TARGET_NOT_LOADED] No loaded sheep to hunt in sight. (hunted sheep for white_wool; no other mob drops it)" },
    { item: "blaze_rod", mob: "blaze", source: blaze, detail: "[HUNT_TARGET_NOT_LOADED] No loaded blaze to hunt in sight. (blaze: none loaded, spawns only in the_nether; hunted blaze for blaze_rod; no other mob drops it)" },
  ];
  for (const { item, mob, source, detail } of cases) {
    const runtime = new FakeRuntime();
    runtime.mobDrops = { [item]: [source] };
    const failure = { status: "failed" as const, detail: `[HUNT_TARGET_NOT_LOADED] No loaded ${mob} to hunt in sight.` };
    assert.deepEqual(await assessHuntFailure({ runtime, signal: new AbortController().signal }, item, mob, failure), { status: "failed", detail, sourceFailure: true });
  }
});

test("a refusal of the source is flagged as one, with or without the read of the other sources; any other failure is not", async () => {
  const runtime = new FakeRuntime();
  const signal = new AbortController().signal;
  for (const code of ["HUNT_TARGET_NOT_LOADED", "HUNT_NO_SHIELD", "HUNT_OUTMATCHED", "HUNT_DROP_NOT_GIVEN", "HUNT_APPROACH_STOPPED"]) {
    const refusal = { status: "failed" as const, detail: `[${code}] refused` };
    assert.equal((await assessHuntFailure({ runtime, signal }, "beef", "cow", refusal) as { sourceFailure?: true }).sourceFailure, true, code);
  }
  runtime.mobSources = async () => { throw new Error("no mob sources"); };
  const unread = await assessHuntFailure({ runtime, signal }, "beef", "cow", failure);
  assert.deepEqual(unread, { ...failure, sourceFailure: true }, "a failed read of the other sources leaves the text and still flags it");
  const attack = { status: "failed" as const, detail: "[HUNT_ATTACK_FAILED] the swing never landed" };
  assert.deepEqual(await assessHuntFailure({ runtime, signal }, "beef", "cow", attack), attack);
});

test("with spawn biomes and a kept sighting, the kept place alone joins the failure: no biome list, no explored lead", async () => {
  const source = { ...sheep, sightings };
  assert.notEqual(describeLastSeen(source), "");
  const runtime = new FakeRuntime();
  runtime.mobDrops = { white_wool: [source] };
  const result = await assessHuntFailure({ runtime, signal: new AbortController().signal }, "white_wool", "sheep", { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded sheep to hunt in sight." });
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.equal(detail, "[HUNT_TARGET_NOT_LOADED] No loaded sheep to hunt in sight. (go_to X Z walks to one: 3 sheep went out of sight 4 minutes ago at 210 -40, 130 blocks from you; hunted sheep for white_wool; no other mob drops it)");
});

test("none loaded names the hunted mob's kept places, preserving the old text without any", async () => {
  const legacyDetail = "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (hunted cow for beef; other sources: mooshroom: none loaded, spawns in mushroom_fields, none explored)";
  const cases = [
    { sightings, detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (go_to X Z walks to one: 3 cow went out of sight 4 minutes ago at 210 -40, 130 blocks from you; hunted cow for beef; other sources: mooshroom: none loaded, spawns in mushroom_fields, none explored)" },
    { sightings: undefined, detail: legacyDetail },
    { sightings: [], detail: legacyDetail },
  ];
  for (const { sightings: kept, detail } of cases) {
    const runtime = new FakeRuntime();
    runtime.mobDrops = { beef: [
      { mob: "cow", chance: 1, hostile: false, loaded: 0, sightings: kept },
      { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, biomes: ["mushroom_fields"] },
    ] };
    assert.deepEqual(await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", failure), { status: "failed", detail, sourceFailure: true });
  }
});

test("another source's kept places, every one in order, precede its spawn whereabouts", () => {
  const places = [...sightings, { x: 1300, y: 64, z: -2200, distance: 150, minutesAgo: 9, count: 1 }];
  const source = { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, sightings: places, biomes: ["mushroom_fields"], explored: null };
  assert.equal(describeSources([source], "cow"), "mooshroom: go_to X Z walks to one: 3 mooshroom went out of sight 4 minutes ago at 210 -40, 130 blocks from you; a mooshroom went out of sight 9 minutes ago at 1300 -2200, 150 blocks from you, none loaded, spawns in mushroom_fields, none explored");
});

test("two sources with one kept place each give the lead once per source", () => {
  const cowSource = { mob: "cow", chance: 1, hostile: false, loaded: 0, sightings, biomes: ["plains"], explored: null };
  const sheepSource = { mob: "sheep", chance: 1, hostile: false, loaded: 0, sightings: [{ x: 1300, y: 64, z: -2200, distance: 150, minutesAgo: 9, count: 1 }], biomes: ["plains"], explored: null };
  assert.equal(describeSources([cowSource, sheepSource], "pig"), "cow: go_to X Z walks to one: 3 cow went out of sight 4 minutes ago at 210 -40, 130 blocks from you, none loaded, spawns in plains, none explored; sheep: go_to X Z walks to one: a sheep went out of sight 9 minutes ago at 1300 -2200, 150 blocks from you, none loaded, spawns in plains, none explored");
});

test("currently loaded sources take precedence over a past sighting", async () => {
  const source = { mob: "cow", chance: 1, hostile: false, loaded: 1, sightings };
  assert.equal(describeSources([source], "mooshroom"), "cow: 1 loaded");
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [source] };
  assert.deepEqual(await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", failure), {
    status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (hunted cow for beef; no other mob drops it)", sourceFailure: true,
  });
});

test("the nearest explored biome survives the prompt cuts with no kept sighting; with one, the kept place survives them instead", async () => {
  const sighted = { ...far, sightings: [{ x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 1 }] };
  const KEPT = "go_to X Z walks to one: a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you";
  for (const [source, withSighting] of [[far, false], [sighted, true]] as const) {
    const runtime = new FakeRuntime();
    runtime.mobDrops = { white_wool: [source] };
    const result = await assessHuntFailure({ runtime, signal: new AbortController().signal }, "white_wool", "sheep", NOT_LOADED);
    const detail = result.status === "failed" ? result.detail : "";
    if (withSighting) {
      // The kept place is the lead: it survives the 300-character level; the 160 level cuts it (the prefix alone is ~95 characters).
      assert.ok(cut(detail, FAILURE_DETAIL_CHARS[1]!).includes(KEPT), detail);
      assert.doesNotMatch(detail, /nearest explored/u, detail);
    } else {
      assert.ok(cut(detail, FAILURE_DETAIL_CHARS[2]!).includes(NEAREST), detail);
      assert.ok(cut(detail, STEP_DETAIL_CHARS).includes(NEAREST), detail);
      assert.ok(cut(detail, FAILURE_DETAIL_CHARS[1]!).includes(`${NEAREST}, 1234 blocks away`), detail);
      assert.ok(cut(detail, FAILURE_DETAIL_CHARS[1]!).includes("and 20 more"), detail);
    }
  }
});

// Red on the old code: the old answer is the cow's refusal alone, with no got lead for the pig hunted after it.
test("a combined refusal keeps the got lead and the refused mob inside the failure cut", async () => {
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 1 }], porkchop: [{ mob: "pig", chance: 1, hostile: false, loaded: 1 }] };
  runtime.failNext.collect_mob_drop = { error: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight after observing beef 0/4." };
  const result = await huntAll(withHostiles(runtime), new Map([["beef", { mob: "cow", count: 4 }], ["porkchop", { mob: "pig", count: 4 }]]), "food", newKnowledge());
  const detail = result.status === "failed" ? result.detail : "";
  assert.ok(cut(detail, FAILURE_DETAIL_CHARS[2]!).includes("hunted 4 porkchop from pig;"), detail);
  assert.ok(cut(detail, FAILURE_DETAIL_CHARS[2]!).includes("cow"), detail);
});

// Plan 2026-12-21-level6-c-review-fixes Task 9 (s10 S2): a source refusal is shared by its mob, except HUNT_DROP_NOT_GIVEN, the refusal of
// one drop. Red on the old code: the DROP_NOT_GIVEN row (the old code shared every refusal by mob, so mutton was never hunted); the other rows are guards.
for (const { code, error, calls, refused } of [
  { code: "HUNT_DROP_NOT_GIVEN", error: "[HUNT_DROP_NOT_GIVEN] 2 sheep killed and none gave white_wool: a sheep always drops it, so the drops were not picked up (out of reach, despawned or taken). Look for them where the sheep died, or check the inventory is not full.", calls: ["white_wool", "mutton"], refused: ["white_wool"] },
  { code: "HUNT_TARGET_NOT_LOADED", error: "[HUNT_TARGET_NOT_LOADED] No loaded sheep to hunt in sight.", calls: ["white_wool"], refused: ["white_wool", "mutton"] },
  { code: "HUNT_NO_SHIELD", error: "[HUNT_NO_SHIELD] Refused to go on: no shield remains after the hunt began; 0 of 4 carried.", calls: ["white_wool"], refused: ["white_wool", "mutton"] },
  { code: "HUNT_OUTMATCHED", error: "[HUNT_OUTMATCHED] Refused to go on: the selected sheep leaves a melee margin of unknown, under fight_margin 1; 0 of 4 carried.", calls: ["white_wool"], refused: ["white_wool", "mutton"] },
  { code: "HUNT_APPROACH_STOPPED", error: "[HUNT_APPROACH_STOPPED] Could not complete an engagement with the selected sheep: the path was lost.", calls: ["white_wool"], refused: ["white_wool", "mutton"] },
] satisfies { code: string; error: string; calls: string[]; refused: string[] }[]) {
  test(`a ${code} refusal of white_wool from sheep: mutton from the same sheep ${calls.length === 2 ? "is still hunted" : "is refused with no second hunt"}`, async () => {
    const runtime = new FakeRuntime();
    const sheep = [{ mob: "sheep", chance: 1, hostile: false, loaded: 1 }];
    runtime.mobDrops = { mutton: sheep, white_wool: sheep };
    runtime.failNext.collect_mob_drop = { error };
    const result = await huntAll(withHostiles(runtime), new Map([["white_wool", { mob: "sheep", count: 4 }], ["mutton", { mob: "sheep", count: 4 }]]), "food", newKnowledge());
    assert.deepEqual(runtime.submitted.filter((call) => call.tool === "collect_mob_drop").map(({ input }) => input.drop_name), calls);
    assert.deepEqual(result.status === "failed" ? result.refused : null, refused);
  });
}

test("other sources stay inside the 300 cut", async () => {
  const cowBiomes = ["bamboo_jungle", "birch_forest", "cherry_grove", ...Array.from({ length: 18 }, (_, index) => `made_up_biome_${index}`)];
  const cow = { mob: "cow", chance: 1, hostile: false, loaded: 0, spawnData: true, biomes: cowBiomes, explored: { biome: "plains", x: 1158, z: -2335, distance: 140 } };
  const mooshroom = { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, spawnData: true, biomes: ["mushroom_fields"], explored: null };
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [cow, mooshroom] };
  const result = await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", failure);
  const detail = result.status === "failed" ? result.detail : "";
  assert.ok(cut(detail, FAILURE_DETAIL_CHARS[1]!).includes("other sources: mooshroom"), detail);
});

test("an explored biome at the bot's own herd radius leads without coordinates", () => {
  const whereabouts = (distance: number) => describeWhereabouts({ ...sheep, explored: { biome: "plains", x: 12, z: -40, distance } });
  assert.equal(whereabouts(0), "explored plains within 16 blocks of you; none loaded, spawns in plains, meadow");
  assert.equal(whereabouts(16), "explored plains within 16 blocks of you; none loaded, spawns in plains, meadow");
  assert.equal(whereabouts(17), "nearest explored plains at 12 -40, 17 blocks away; none loaded, spawns in plains, meadow");
});

test("three or fewer spawn biomes are all named; more name three and count the rest", () => {
  const whereabouts = (biomes: string[]) => describeWhereabouts({ mob: "sheep", hostile: false, loaded: 0, spawnData: true, biomes, elsewhere: [], explored: null });
  assert.equal(whereabouts(["a_biome", "b_biome", "c_biome"]), "none loaded, spawns in a_biome, b_biome, c_biome, none explored");
  assert.equal(whereabouts(["a_biome", "b_biome", "c_biome", "d_biome"]), "none loaded, spawns in a_biome, b_biome, c_biome and 1 more, none explored");
});

// A refused hunt for a food names the other food animals near, in place of the spawn biomes (plan 2026-12-16-l6-food-first Task 3, spec D4).
const REFUSED_COW = { status: "failed" as const, detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight." };
const pigWhereabouts = { mob: "pig", hostile: false, loaded: 9, drops: [{ item: "porkchop", chance: 1, food: 3 }] };
const cowSource = { mob: "cow", chance: 1, hostile: false, loaded: 0, biomes: ["plains"], explored: null };
const animal = (name: string, distance: number, count = 1) => ({ name, kind: "animal" as const, hostile: false, count, distance, position: { x: distance, y: 64, z: 0 } });
const TODAY_COW = "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (cow: none loaded, spawns in plains, none explored; hunted cow for beef; no other mob drops it)";

/** A bot with 9 pigs 19 blocks away (or these mobs), the shipped foods, and cows nowhere: its hunt of a cow for `beef` was refused. */
function pigsNear(extra: { readonly mobs?: BotSnapshot["mobs"]; readonly whereabouts?: Record<string, MobWhereabouts> } = {}): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.food = shippedFoods();
  runtime.smelting = { cooked_chicken: ["chicken"], cooked_beef: ["beef"] };
  runtime.mobDrops = { beef: [cowSource], chicken: [{ mob: "chicken", chance: 1, hostile: false, loaded: 0 }], white_wool: [{ mob: "sheep", chance: 1, hostile: false, loaded: 0, biomes: ["plains"], explored: null }] };
  runtime.whereabouts = { pig: pigWhereabouts, ...extra.whereabouts };
  runtime.snapshot = { ...runtime.snapshot, mobs: extra.mobs ?? [animal("pig", 19, 9)] };
  return runtime;
}

/** Counts each of these reads the runtime answers, in the order they come. */
function countReads(runtime: FakeRuntime, names: readonly ("status" | "foods" | "mobWhereabouts" | "smeltingRecipes" | "queryBotData" | "mobSources")[]): string[] {
  const reads: string[] = [];
  for (const name of names) {
    const original = (runtime[name] as (...input: never[]) => Promise<unknown>).bind(runtime);
    (runtime as unknown as Record<string, unknown>)[name] = async (...input: never[]) => { reads.push(name); return original(...input); };
  }
  return reads;
}

const assess = (runtime: FakeRuntime, item: string, mob: string, refusal: typeof REFUSED_COW = REFUSED_COW, signal = new AbortController().signal) => assessHuntFailure({ runtime, signal }, item, mob, refusal);
const detailOf = (result: { status: string; detail?: string }) => result.detail ?? "";

test("a refused hunt for beef names the pigs near, and no list of spawn biomes", async () => {
  const result = await assess(pigsNear(), "beef", "cow");
  assert.deepEqual(result, { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (other food animals: 9 pig 19 blocks away (cooked_porkchop); hunted cow for beef; no other mob drops it)", sourceFailure: true });
});

test("with no kept sighting, the hunted mob's explored biome stays before the other food animals, with no biome list", async () => {
  const runtime = pigsNear();
  runtime.mobDrops = { beef: [{ ...cowSource, explored: { biome: "plains", x: 1158, z: -2335, distance: 140 } }] };
  assert.deepEqual(await assess(runtime, "beef", "cow"), { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (cow: nearest explored plains at 1158 -2335, 140 blocks away; none loaded; other food animals: 9 pig 19 blocks away (cooked_porkchop); hunted cow for beef; no other mob drops it)", sourceFailure: true });
});

test("with a kept place of the hunted mob, its explored biome and spawn lists go, and the other sources keep theirs", async () => {
  const runtime = pigsNear();
  const explored = { biome: "plains", x: 1158, z: -2335, distance: 140 };
  runtime.mobDrops = { beef: [
    { ...cowSource, sightings, explored },
    { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, biomes: ["mushroom_fields"], explored: null },
  ] };
  const detail = detailOf(await assess(runtime, "beef", "cow"));
  assert.equal(detail, "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (go_to X Z walks to one: 3 cow went out of sight 4 minutes ago at 210 -40, 130 blocks from you; other food animals: 9 pig 19 blocks away (cooked_porkchop); hunted cow for beef; other sources: mooshroom: none loaded)");
  assert.doesNotMatch(detail, /spawns in|explored/u);
});

test("the hunted mob's nearest kept place alone, then other food's kept place: the lead once, on the first kept place", async () => {
  const distantCow = { x: 210, y: 64, z: -40, distance: 180, minutesAgo: 9, count: 1 };
  const cowHerd = { mob: "cow", chance: 1, hostile: false, loaded: 0, sightings: [distantCow, ...sightings], biomes: ["plains"], explored: null };
  const runtime = pigsNear({ mobs: [], whereabouts: { pig: { ...pigWhereabouts, loaded: 0 } } });
  runtime.mobDrops = { beef: [cowHerd] };
  runtime.snapshot = { ...runtime.snapshot, sightings: [{ species: "pig", places: [{ x: 1020, y: 64, z: -700, distance: 90, minutesAgo: 6, count: 2 }] }] };
  assert.equal(detailOf(await assess(runtime, "beef", "cow")), "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (go_to X Z walks to one: 3 cow went out of sight 4 minutes ago at 210 -40, 130 blocks from you; other food animals: 2 pig went out of sight 6 minutes ago at 1020 -700, 90 blocks from you (cooked_porkchop); hunted cow for beef; no other mob drops it)");
  runtime.mobDrops = { beef: [{ ...cowSource }] };
  assert.equal(detailOf(await assess(runtime, "beef", "cow")), "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (other food animals: go_to X Z walks to one: 2 pig went out of sight 6 minutes ago at 1020 -700, 90 blocks from you (cooked_porkchop); hunted cow for beef; no other mob drops it)", "only the pig has a place: its clause carries the lead");
});

test("a refused hunt for wool, or for a food with no other food animals, keeps today's exact text", async () => {
  const wool = await assess(pigsNear(), "white_wool", "sheep", { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded sheep to hunt in sight." });
  assert.equal(detailOf(wool), "[HUNT_TARGET_NOT_LOADED] No loaded sheep to hunt in sight. (sheep: none loaded, spawns in plains, none explored; hunted sheep for white_wool; no other mob drops it)");
  assert.equal(detailOf(await assess(pigsNear({ mobs: [] }), "beef", "cow")), TODAY_COW);
});

test("the hunted mob itself, a hostile mob and a farther animal are not named: the two nearest other food animals are", async () => {
  const read = (mob: string, drop: string) => ({ mob, hostile: false, loaded: 1, drops: [{ item: drop, chance: 1, food: 2 }] });
  const runtime = pigsNear({
    mobs: [animal("pig", 30), animal("sheep", 10), animal("chicken", 20), animal("cow", 5), { name: "zombie", kind: "hostile" as const, hostile: true, count: 2, distance: 3 }],
    whereabouts: { sheep: read("sheep", "mutton"), chicken: read("chicken", "chicken"), cow: read("cow", "beef"), zombie: { mob: "zombie", hostile: true, loaded: 1, drops: [{ item: "rotten_flesh", chance: 1, food: 4 }] } },
  });
  const detail = detailOf(await assess(runtime, "beef", "cow"));
  assert.match(detail, /\(other food animals: 1 sheep 10 blocks away \(cooked_mutton\); 1 chicken 20 blocks away \(cooked_chicken\); hunted cow/u);
  assert.doesNotMatch(detail, /zombie|pig 30|cow 5/u);
});

test("a refused hunt names how many of the other food animals are in water, after their item (pf1)", async () => {
  const wet = await assess(pigsNear({ mobs: [{ ...animal("pig", 19, 9), inWater: 9 }] }), "beef", "cow");
  assert.equal(detailOf(wet), "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (other food animals: 9 pig 19 blocks away (cooked_porkchop; 9 in water); hunted cow for beef; no other mob drops it)");
});

test("other food animals counts only the animals outside protected areas, names the nearest of them, and drops the water count that covers the penned ones", async () => {
  const penned = { ...animal("pig", 5, 9), protected: 6, free: { distance: 19, position: { x: 19, y: 64, z: 0 } }, inWater: 4 };
  const result = await assess(pigsNear({ mobs: [penned] }), "beef", "cow");
  assert.equal(detailOf(result), "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (other food animals: 3 pig 19 blocks away (cooked_porkchop); hunted cow for beef; no other mob drops it)");
});

test("a raw food the eaters avoid, asked for, counts as a food: it smelts into one", async () => {
  const detail = detailOf(await assess(pigsNear(), "chicken", "chicken", { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded chicken to hunt in sight." }));
  assert.match(detail, /\(other food animals: 9 pig 19 blocks away \(cooked_porkchop\); hunted chicken for chicken/u);
});

test("a place kept for an animal with none loaded is named with its distance", async () => {
  const runtime = pigsNear({ mobs: [], whereabouts: { pig: { ...pigWhereabouts, loaded: 0 } } });
  runtime.snapshot = { ...runtime.snapshot, sightings: [{ species: "pig", places: [{ x: 210, y: 64, z: -40, distance: 130, minutesAgo: 4, count: 3 }] }] };
  assert.match(detailOf(await assess(runtime, "beef", "cow")), /\(other food animals: go_to X Z walks to one: 3 pig went out of sight 4 minutes ago at 210 -40, 130 blocks from you \(cooked_porkchop\); hunted cow for beef/u);
});

test("a read of the foods or the status that fails leaves today's text, still flagged", async () => {
  const noFoods = pigsNear();
  noFoods.foods = async () => { throw new Error("no foods"); };
  const noStatus = pigsNear();
  noStatus.status = async () => { throw new Error("no status"); };
  for (const runtime of [noFoods, noStatus]) {
    assert.deepEqual(await assess(runtime, "beef", "cow"), { status: "failed", detail: TODAY_COW, sourceFailure: true });
  }
});

test("an abort during the read of the food near is stopped", async () => {
  const runtime = pigsNear();
  const controller = new AbortController();
  const read = runtime.status.bind(runtime);
  runtime.status = async () => { const answer = await read(); controller.abort(); return answer; };
  assert.deepEqual(await assess(runtime, "beef", "cow", REFUSED_COW, controller.signal), { status: "stopped" });
});

test("a gathering inside the food loop reads no food near: its next source is read by the loop", async () => {
  const runtime = pigsNear();
  const reads = countReads(runtime, ["status", "foods", "mobWhereabouts", "smeltingRecipes", "queryBotData"]);
  const result = await assessHuntFailure({ runtime, signal: new AbortController().signal, foodNearText: false }, "beef", "cow", REFUSED_COW);
  assert.equal(detailOf(result), TODAY_COW);
  assert.deepEqual(reads, []);
});

/** Pigs at 19 blocks and cows at 60, a furnace and fuel: `get_items food` hunts the pigs first and the cows after. */
function pigsThenCows(): FakeRuntime {
  const runtime = pigsNear({ mobs: [animal("pig", 19, 4), animal("cow", 60, 4)], whereabouts: { pig: { ...pigWhereabouts, loaded: 4 }, cow: { mob: "cow", hostile: false, loaded: 4, drops: [{ item: "beef", chance: 1, food: 3 }] } } });
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.smelting = { cooked_porkchop: ["porkchop"], cooked_beef: ["beef"] };
  runtime.notDropped = new Set([...runtime.notDropped, "porkchop", "beef"]);
  runtime.mobDrops = { porkchop: [{ mob: "pig", chance: 1, hostile: false, loaded: 4 }], cooked_porkchop: [], beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 4 }] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "coal", count: 4 }, { name: "furnace", count: 1 }] };
  return runtime;
}

/** The first hunt of the pigs gives 2 porkchop, is refused, and no pig is left in sight: the next round plans no hunt (nothing loaded to hunt). */
function pigsVanishAfterAPart(runtime: FakeRuntime): void {
  runtime.failNext.collect_mob_drop = {
    error: "[HUNT_DROP_NOT_GIVEN] the pig dropped no porkchop",
    effect: () => {
      runtime.addItem("porkchop", 2);
      runtime.mobDrops = { ...runtime.mobDrops, porkchop: [{ mob: "pig", chance: 1, hostile: false, loaded: 0 }] };
    },
  };
}
const withHostiles = (runtime: FakeRuntime) => ({ ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) });

test("a kept place with no animal left when the bot gets there goes on to the next food source", async () => {
  const runtime = pigsThenCows();
  runtime.snapshot = { ...runtime.snapshot, mobs: [animal("cow", 60, 4)], sightings: [{ species: "pig", places: [{ x: 20, y: 64, z: 0, distance: 20, minutesAgo: 3, count: 2 }] }] };
  runtime.whereabouts = { ...runtime.whereabouts, pig: { ...pigWhereabouts, loaded: 0 } };
  runtime.mobDrops = { ...runtime.mobDrops, porkchop: [{ mob: "pig", chance: 1, hostile: false, loaded: 0 }] };
  const result = await runStep({ skill: "get_items", items: [{ item: "food", count: 3 }] }, withHostiles(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "collect_mob_drop").map((call) => call.input.mob_name), ["cow"]);
});

test("a hunt that gave a part and was then refused goes on to the next food source", async () => {
  const runtime = pigsThenCows();
  runtime.snapshot = { ...runtime.snapshot, rawFood: { allow: "always", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 } };
  pigsVanishAfterAPart(runtime);
  const result = await runStep({ skill: "get_items", items: [{ item: "food", count: 5 }] }, withHostiles(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "collect_mob_drop").map((call) => call.input.mob_name), ["pig", "cow"]);
});

test("a refused hunt inside the food loop words no other food animals: the loop reads the sources itself for its next source", async () => {
  const runtime = pigsThenCows();
  runtime.snapshot = { ...runtime.snapshot, mobs: [animal("pig", 19, 4)], rawFood: { allow: "always", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 } };
  runtime.failures.collect_mob_drop = "[HUNT_TARGET_NOT_LOADED] No loaded pig to hunt in sight.";
  const result = await runStep({ skill: "get_items", items: [{ item: "food", count: 5 }] }, withHostiles(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.doesNotMatch((result as { detail: string }).detail, /other food animals/u);
});

test("an abort right after the foods read ends the read of the food near before the status is read", async () => {
  const runtime = pigsNear();
  const controller = new AbortController();
  const read = runtime.foods.bind(runtime);
  runtime.foods = async () => { const answer = await read(); controller.abort(); return answer; };
  const reads = countReads(runtime, ["status", "mobWhereabouts"]);
  assert.deepEqual(await assess(runtime, "beef", "cow", REFUSED_COW, controller.signal), { status: "stopped" });
  assert.deepEqual(reads, []);
});

// A refused hunt of a kind the own pen holds says so, a fact only (plan 2026-12-14-animal-farm-herd e6).
const CENSUS = { seenAt: "t1", changedAt: "t1", gateOpen: false, gateMissing: 0, gone: 0 };
const penHolding = (animals: readonly { name: string; adults: number; young: number }[], dimension = "minecraft:overworld"): KnownPen => ({ ...FENCED, dimension, census: { ...CENSUS, animals } });
const PEN_OF_THREE = penHolding([{ name: "cow", adults: 3, young: 1 }]);
const withPen = (runtime: FakeRuntime, pen: KnownPen | null, signal = new AbortController().signal) => ({ runtime, signal, pen: () => pen });
const PIGS_NEAR_TEXT = "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (other food animals: 9 pig 19 blocks away (cooked_porkchop); hunted cow for beef; no other mob drops it)";

test("the answer leads with the pen", async () => {
  const result = await assessHuntFailure(withPen(pigsNear(), PEN_OF_THREE), "beef", "cow", REFUSED_COW);
  assert.deepEqual(result, { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (your pen holds 3 grown cow; other food animals: 9 pig 19 blocks away (cooked_porkchop); hunted cow for beef; no other mob drops it)", sourceFailure: true });
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [cowSource] };
  const alone = await assessHuntFailure(withPen(runtime, PEN_OF_THREE), "beef", "cow", REFUSED_COW);
  assert.equal(detailOf(alone), "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (your pen holds 3 grown cow; cow: none loaded, spawns in plains, none explored; hunted cow for beef; no other mob drops it)");
  runtime.mobSources = async () => { throw new Error("no mob sources"); };
  assert.equal(detailOf(await assessHuntFailure(withPen(runtime, PEN_OF_THREE), "beef", "cow", REFUSED_COW)), "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (your pen holds 3 grown cow)", "the read of the sources failed: the pen is still named");
});

test("a pen of one kind is named by its kind", async () => {
  const result = await assessHuntFailure(withPen(pigsNear(), { ...PEN_OF_THREE, animal: "cow" }), "beef", "cow", REFUSED_COW);
  assert.ok(detailOf(result).includes("(your cow pen holds 3 grown cow; other food animals:"), detailOf(result));
});

test("a hunt step passes its pen: the failed step's answer leads with it", async () => {
  const runtime = pigsNear();
  runtime.failNext.collect_mob_drop = { error: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight." };
  const result = await runStep({ skill: "hunt", mob: "cow", drop: "beef", count: 1 }, { ...withHostiles(runtime), pen: () => PEN_OF_THREE });
  assert.ok(detailOf(result).includes("(your pen holds 3 grown cow; other food animals:"), detailOf(result));
});

test("no pen: text unchanged", async () => {
  for (const context of [{ runtime: pigsNear(), signal: new AbortController().signal }, withPen(pigsNear(), null), withPen(pigsNear(), { ...FENCED })]) {
    assert.equal(detailOf(await assessHuntFailure(context, "beef", "cow", REFUSED_COW)), PIGS_NEAR_TEXT, "no pen, or a pen with no census");
  }
  const others = [penHolding([{ name: "sheep", adults: 2, young: 0 }]), penHolding([{ name: "cow", adults: 0, young: 2 }])];
  for (const pen of others) assert.equal(detailOf(await assessHuntFailure(withPen(pigsNear(), pen), "beef", "cow", REFUSED_COW)), PIGS_NEAR_TEXT, "a pen of sheep, or of young cows only, says nothing of a cow hunt");
});

test("another dimension: no clause", async () => {
  const runtime = pigsNear();
  const cows = (dimension: string) => penHolding([{ name: "cow", adults: 3, young: 0 }], dimension);
  assert.equal(detailOf(await assessHuntFailure(withPen(runtime, cows("minecraft:the_nether")), "beef", "cow", REFUSED_COW)), PIGS_NEAR_TEXT, "the pen is in the nether, the bot in the overworld");
  assert.ok(detailOf(await assessHuntFailure(withPen(runtime, cows("overworld")), "beef", "cow", REFUSED_COW)).includes("your pen holds 3 grown cow"), "a bare dimension name is the same dimension as its minecraft: spelling");
  runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
  assert.equal(detailOf(await assessHuntFailure(withPen(runtime, PEN_OF_THREE), "beef", "cow", REFUSED_COW)), PIGS_NEAR_TEXT, "the bot is in the nether, the pen in the overworld");
});

test("an abort during the pen's own status read stops the answer", async () => {
  const controller = new AbortController();
  const runtime = pigsNear();
  const status = runtime.status.bind(runtime);
  runtime.status = async () => { const snapshot = await status(); controller.abort(); return snapshot; };
  assert.deepEqual(await assessHuntFailure({ ...withPen(runtime, PEN_OF_THREE, controller.signal), foodNearText: false }, "beef", "cow", REFUSED_COW), { status: "stopped" });
});

test("a get_items hunt refused leads with the pen too: the gathering's context carries it", async () => {
  const runtime = pigsNear();
  runtime.failNext.collect_mob_drop = { error: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight." };
  const result = await runStep({ skill: "get_items", items: [{ item: "beef", count: 1 }] }, { ...withHostiles(runtime), pen: () => PEN_OF_THREE });
  assert.equal(result.status, "failed");
  assert.ok(detailOf(result).includes("(your pen holds 3 grown cow; "), detailOf(result));
});

test("explore answers unchanged: a pen of cows adds nothing to an explore", async () => {
  const answer = async (pen: KnownPen | null) => {
    const runtime = new FakeRuntime();
    runtime.mobDrops = { beef: [cowSource] };
    return runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: "beef" }), { ...contextFor(runtime), pen: () => pen });
  };
  assert.deepEqual(await answer(PEN_OF_THREE), await answer(null));
});

// A refused hunt of a kind the bot bred says where and when, a fact only (plan 2026-12-14-animal-breeding-a2 Task 11b).
const HERD_NOW = Date.parse("2026-12-19T12:00:00.000Z");
const bredMinutesAgo = (minutes: number): string => new Date(HERD_NOW - minutes * 60_000).toISOString();
/** A herd of cows bred 20 blocks from the bot (at 0 0), 14 minutes before {@link HERD_NOW}. */
const herdOf = (patch: Partial<KnownHerd> = {}): KnownHerd => ({ animal: "cow", x: 12, y: 64, z: -16, dimension: "minecraft:overworld", bredAt: bredMinutesAgo(14), adultsNear: 2, youngNear: 1, ...patch });
const withHerds = (runtime: FakeRuntime, herds: readonly KnownHerd[], signal = new AbortController().signal) => ({ runtime, signal, herds: () => herds });
const HERD_LEAD = "you bred cow at 12 -16, 20 blocks away, 14 min ago";
const SOURCES_UNREAD = (lead: string) => `[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (${lead})`;

/** Runs `body` with the wall clock at {@link HERD_NOW}, where a herd's age is read. */
async function atHerdNow<T>(body: () => Promise<T>): Promise<T> {
  const clock = createFakeClock({ mode: "mocked", startMs: HERD_NOW });
  using _timers = clock.install();
  return await body();
}

test("the lead shows when the source read fails", () => atHerdNow(async () => {
  const runtime = new FakeRuntime();
  runtime.mobSources = async () => { throw new Error("no mob sources"); };
  assert.equal(detailOf(await assessHuntFailure(withHerds(runtime, [herdOf()]), "beef", "cow", REFUSED_COW)), SOURCES_UNREAD(HERD_LEAD));
}));

test("the lead shows when only young are loaded", () => atHerdNow(async () => {
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [{ ...cowSource, loaded: 1 }] };
  const result = await assessHuntFailure(withHerds(runtime, [herdOf({ adultsNear: 0, youngNear: 2 })]), "beef", "cow", REFUSED_COW);
  assert.equal(detailOf(result), `[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (${HERD_LEAD}; hunted cow for beef; no other mob drops it)`);
}));

test("no herd: text unchanged", () => atHerdNow(async () => {
  const others = [herdOf({ animal: "sheep" })];
  for (const context of [{ runtime: pigsNear(), signal: new AbortController().signal }, withHerds(pigsNear(), []), withHerds(pigsNear(), others)]) {
    assert.equal(detailOf(await assessHuntFailure(context, "beef", "cow", REFUSED_COW)), PIGS_NEAR_TEXT, "no herd kept, or none of a cow");
  }
  const runtime = pigsNear();
  const reads = countReads(runtime, ["status"]);
  await assessHuntFailure({ ...withHerds(runtime, others), foodNearText: false }, "beef", "cow", REFUSED_COW);
  assert.deepEqual(reads, [], "no herd of the hunted kind: the lead reads no status");
}));

test("another dimension's herd: text unchanged", () => atHerdNow(async () => {
  const runtime = pigsNear();
  assert.equal(detailOf(await assessHuntFailure(withHerds(runtime, [herdOf({ dimension: "minecraft:the_nether" })]), "beef", "cow", REFUSED_COW)), PIGS_NEAR_TEXT, "the herd is in the nether, the bot in the overworld");
  runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
  assert.equal(detailOf(await assessHuntFailure(withHerds(runtime, [herdOf()]), "beef", "cow", REFUSED_COW)), PIGS_NEAR_TEXT, "the bot is in the nether, the herd in the overworld");
}));

test("a prefixed dimension matches", () => atHerdNow(async () => {
  const runtime = pigsNear();
  const bare = detailOf(await assessHuntFailure(withHerds(runtime, [herdOf({ dimension: "overworld" })]), "beef", "cow", REFUSED_COW));
  assert.ok(bare.includes(HERD_LEAD), "a bare herd dimension, a prefixed bot dimension");
  runtime.snapshot = { ...runtime.snapshot, dimension: "overworld" };
  const prefixed = detailOf(await assessHuntFailure(withHerds(runtime, [herdOf({ dimension: "minecraft:overworld" })]), "beef", "cow", REFUSED_COW));
  assert.ok(prefixed.includes(HERD_LEAD), "a prefixed herd dimension, a bare bot dimension");
}));

test("the nearest of two herds leads", () => atHerdNow(async () => {
  const near = herdOf({ x: 30, z: 40 });
  const far = herdOf({ x: -90, z: 120, bredAt: bredMinutesAgo(2) });
  for (const herds of [[far, near], [near, far]]) {
    assert.ok(detailOf(await assessHuntFailure(withHerds(pigsNear(), herds), "beef", "cow", REFUSED_COW)).includes("(you bred cow at 30 40, 50 blocks away, 14 min ago; "), "50 blocks beats 150, whatever the order");
  }
  // The dimension filter comes before the nearest: a nearer herd of another dimension never shadows the bot's own.
  const nether = herdOf({ dimension: "minecraft:the_nether", x: 6, z: 8 });
  assert.ok(detailOf(await assessHuntFailure(withHerds(pigsNear(), [nether, near]), "beef", "cow", REFUSED_COW)).includes("(you bred cow at 30 40, 50 blocks away, 14 min ago; "), "the nether herd 10 blocks away is not the bot's dimension");
}));

test("the lead comes before the pen's lead and other food animals", () => atHerdNow(async () => {
  const context = { ...withHerds(pigsNear(), [herdOf()]), pen: () => PEN_OF_THREE };
  assert.equal(detailOf(await assessHuntFailure(context, "beef", "cow", REFUSED_COW)), `[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight. (${HERD_LEAD}; your pen holds 3 grown cow; other food animals: 9 pig 19 blocks away (cooked_porkchop); hunted cow for beef; no other mob drops it)`);
}));

test("the age words", async () => {
  const ages: readonly [number, string][] = [[0, "just now"], [14, "14 min ago"], [119, "119 min ago"], [150, "3 h ago"]];
  await atHerdNow(async () => {
    for (const [minutes, words] of ages) {
      const runtime = new FakeRuntime();
      runtime.mobSources = async () => { throw new Error("no mob sources"); };
      assert.equal(detailOf(await assessHuntFailure(withHerds(runtime, [herdOf({ bredAt: bredMinutesAgo(minutes) })]), "beef", "cow", REFUSED_COW)), SOURCES_UNREAD(`you bred cow at 12 -16, 20 blocks away, ${words}`));
    }
  });
});

test("a cancel during the lead's status read stops the step", () => atHerdNow(async () => {
  const controller = new AbortController();
  const runtime = pigsNear();
  const status = runtime.status.bind(runtime);
  runtime.status = async () => { const snapshot = await status(); controller.abort(); return snapshot; };
  const reads = countReads(runtime, ["status"]);
  assert.deepEqual(await assessHuntFailure({ ...withHerds(runtime, [herdOf()], controller.signal), foodNearText: false }, "beef", "cow", REFUSED_COW), { status: "stopped" });
  assert.deepEqual(reads, ["status"], "the lead reads the status once");
}));

test("explore answers unchanged: a herd of cows adds nothing to an explore", () => atHerdNow(async () => {
  const answer = async (herds: readonly KnownHerd[]) => {
    const runtime = new FakeRuntime();
    runtime.mobDrops = { beef: [cowSource] };
    return runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: "beef" }), { ...contextFor(runtime), herds: () => herds });
  };
  assert.deepEqual(await answer([herdOf()]), await answer([]));
}));
