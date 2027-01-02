// What an explore result says as data (`explored`): what it looked for, whether it found it, whether the walk went its whole way and whether the report names a place (plan 2026-12-16-l6-explore-enough Task 1).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor, facts, knowing, MobsLoadAt } from "./skill-fixtures.test.ts";

const PLAINS = facts("plains", { biome: true, biomeDimension: "overworld", biomeCategory: "plains" });

const explore = (runtime: FakeRuntime, toward: string, word?: string): Promise<SkillResult> =>
  runStep(stepSchema.parse({ skill: "explore", toward, chunks: 8, ...(word === undefined ? {} : { for: word }) }), contextFor(runtime));

/** The `explored` of a done or failed result. */
const exploredOf = (result: SkillResult) => result.status === "stopped" ? undefined : result.explored;

const sheep = { name: "sheep", hostile: false, count: 3, distance: 23, position: { x: 112, y: 64, z: -16 } };
const SHEEP_SOURCE = { mob: "sheep", chance: 1, hostile: false, spawnsInDimension: true };

test("a creature sighted on the walk is found, complete and known", async () => {
  const runtime = knowing([], new MobsLoadAt(96, [sheep]));
  runtime.notBlocks = new Set(["sheep"]);
  const result = await explore(runtime, "east", "sheep");
  assert.equal(result.status, "done");
  assert.deepEqual(exploredOf(result), { target: "sheep", label: "sheep", found: true, complete: true, known: true });
});

test("a creature already in sight is found with no walk, complete and known", async () => {
  const runtime = knowing([]);
  runtime.notBlocks = new Set(["sheep"]);
  runtime.snapshot = { ...runtime.snapshot, mobs: [{ name: "sheep", hostile: false, count: 2, distance: 9 }] };
  const result = await explore(runtime, "east", "sheep");
  assert.deepEqual(runtime.submitted, []);
  assert.deepEqual(exploredOf(result), { target: "sheep", label: "sheep", found: true, complete: true, known: true });
});

test("a creature missed after the whole walk is complete and not found; known only with a kept sighting", async () => {
  const kept = [{ x: 210, y: 64, z: -40, distance: 130, minutesAgo: 4, count: 3 }];
  // A kept place is told only while none is loaded (`describeLastSeen`): `loaded` 0 and omitted are the same side, 2 the other.
  for (const { loaded, sightings, known } of [
    { loaded: 0, sightings: undefined, known: false }, { loaded: 0, sightings: [], known: false }, { loaded: 0, sightings: kept, known: true },
    { loaded: undefined, sightings: kept, known: true }, { loaded: 2, sightings: kept, known: false },
  ]) {
    const runtime = knowing([]);
    runtime.notBlocks = new Set(["sheep"]);
    const whereabouts: MobWhereabouts = { mob: "sheep", hostile: false, ...(loaded === undefined ? {} : { loaded }), spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, ...(sightings === undefined ? {} : { sightings }) };
    runtime.whereabouts = { sheep: whereabouts };
    const result = await explore(runtime, "east", "sheep");
    assert.equal(result.status, "done");
    assert.deepEqual(exploredOf(result), { target: "sheep", label: "sheep", found: false, complete: true, known }, JSON.stringify({ loaded, sightings }));
  }
});

test("a word for an item and the creature's own name give the same target; the label is the word sent", async () => {
  const wool = knowing([facts("white_wool", { item: true })]);
  wool.mobDrops = { white_wool: [SHEEP_SOURCE] };
  const byDrop = exploredOf(await explore(wool, "east", "white_wool"));
  const sheepRuntime = knowing([]);
  sheepRuntime.notBlocks = new Set(["sheep"]);
  const byName = exploredOf(await explore(sheepRuntime, "east", "sheep"));
  assert.equal(byDrop?.target, "sheep");
  assert.equal(byDrop?.label, "white_wool");
  assert.equal(byName?.target, byDrop?.target);

  // Several creatures that drop the word make one target: names sorted and joined with `|`.
  const runtime = knowing([facts("porkchop", { item: true })]);
  runtime.mobDrops = { porkchop: [{ mob: "pig", chance: 1, hostile: false, spawnsInDimension: true }, { mob: "hoglin", chance: 1, hostile: true, spawnsInDimension: true }] };
  assert.equal(exploredOf(await explore(runtime, "east", "porkchop"))?.target, "hoglin|pig");
});

test("a walk cut by a failed leg after 40 blocks, and one stopped by water, are not complete", async () => {
  const cut = knowing([], new FakeRuntime());
  cut.notBlocks = new Set(["sheep"]);
  cut.failNext.navigate = {
    error: "[NAVIGATION_STOPPED] Pathfinder stopped: planning_stalled.",
    effect: () => { cut.snapshot = { ...cut.snapshot, position: { x: 40.5, y: 64, z: 0.5 } }; },
  };
  const failed = await explore(cut, "east", "sheep");
  assert.equal(failed.status, "failed");
  assert.deepEqual(exploredOf(failed), { target: "sheep", label: "sheep", found: false, complete: false, known: false });

  const shore = knowing([]);
  shore.snapshot = { ...shore.snapshot, position: { x: 8, y: 64, z: 8 } };
  shore.water = { "3,0": 1, "4,0": 1 };
  shore.notBlocks = new Set(["sheep"]);
  const wet = await explore(shore, "east", "sheep");
  assert.equal(wet.status, "failed");
  assert.equal(exploredOf(wet)?.complete, false);
  assert.equal(exploredOf(wet)?.found, false);
});

test("a block in reach at the end of a leg is found; one known beyond reach is known, not found; one only roofed over names no fetch", async () => {
  const near = knowing([]);
  near.world.set("80,64,2", "oak_log");
  assert.deepEqual(exploredOf(await explore(near, "east", "oak_log")), { target: "oak_log", label: "oak_log", found: true, complete: true, known: true });

  const far = knowing([]);
  far.seen = { spruce_log: { dimension: "overworld", x: -366, z: -18 } };
  assert.deepEqual(exploredOf(await explore(far, "north", "spruce_log")), { target: "spruce_log", label: "spruce_log", found: false, complete: true, known: true });

  const none = knowing([]);
  assert.deepEqual(exploredOf(await explore(none, "east", "dark_oak_log")), { target: "dark_oak_log", label: "dark_oak_log", found: false, complete: true, known: false });

  const runtime = knowing([]);
  runtime.world.set("80,60,0", "oak_log");
  runtime.situations = { "80,60,0": "roofed" };
  assert.deepEqual(exploredOf(await explore(runtime, "east", "oak_log")), { target: "oak_log", label: "oak_log", found: false, complete: true, known: false });
});

test("a biome within reach before any leg, and one reached by the walk, are found; one seen only beyond reach is known, not found; one never seen is neither", async () => {
  const within = knowing([PLAINS]);
  within.biomes = { plains: [{ x: 30, z: 0 }] };
  assert.deepEqual(exploredOf(await explore(within, "east", "plains")), { target: "plains", label: "plains", found: true, complete: true, known: true });
  assert.equal(within.submitted.filter((call) => call.tool === "navigate").length, 0);

  const walked = knowing([PLAINS]);
  walked.onBiomeRead = (from) => { if (from.x > 90) walked.biomes = { plains: [{ x: Math.round(from.x) + 40, z: 0 }] }; };
  assert.deepEqual(exploredOf(await explore(walked, "east", "plains")), { target: "plains", label: "plains", found: true, complete: true, known: true });

  const far = knowing([PLAINS]);
  far.biomes = { plains: [{ x: 200, z: 0 }] };
  far.unseenAlong = async () => 10;
  assert.deepEqual(exploredOf(await explore(far, "south", "plains")), { target: "plains", label: "plains", found: false, complete: true, known: true });

  const never = knowing([PLAINS]);
  assert.deepEqual(exploredOf(await explore(never, "east", "plains")), { target: "plains", label: "plains", found: false, complete: true, known: false });
});

test("an explore for nothing has no target and no label; a refusal before any leg carries no outcome", async () => {
  const nothing = await explore(knowing([]), "east");
  assert.deepEqual(exploredOf(nothing), { target: null, label: null, found: false, complete: true, known: false });

  const runtime = knowing([facts("village")]);
  const result = await explore(runtime, "east", "village");
  assert.equal(result.status, "failed");
  assert.equal(exploredOf(result), undefined);
  assert.deepEqual(runtime.submitted, []);
});

// What the report says of the biomes its walk saw for the first time (plan 2026-12-16-l6-explore-enough Task 7, spec D7).
const textOf = (result: SkillResult): string => ("detail" in result ? result.detail : "");

test("the report names the biomes the walk saw for the first time, after the walk's place and before the unseen land", async () => {
  const runtime = knowing([]);
  runtime.biomes = { plains: [{ x: 30, z: 0 }] };
  runtime.succeedEffects.navigate = () => { runtime.biomes = { ...runtime.biomes, river: [{ x: 70, z: 0 }], dark_forest: [{ x: 60, z: 0 }] }; };
  const result = await explore(runtime, "east");
  assert.equal(result.status, "done");
  assert.match(textOf(result), /; new here: dark_forest, river; unseen land: /u);
});

test("a walk that saw no biome for the first time has no new-here clause", async () => {
  const runtime = knowing([]);
  runtime.biomes = { plains: [{ x: 30, z: 0 }] };
  const result = await explore(runtime, "east");
  assert.equal(result.status, "done");
  assert.doesNotMatch(textOf(result), /new here/u);
});

test("the new-here clause names five biomes at most, in name order", async () => {
  const runtime = knowing([]);
  runtime.biomes = { plains: [{ x: 30, z: 0 }] };
  runtime.succeedEffects.navigate = () => {
    runtime.biomes = { ...runtime.biomes, badlands: [{ x: 40, z: 0 }], birch_forest: [{ x: 41, z: 0 }], cherry_grove: [{ x: 42, z: 0 }], desert: [{ x: 43, z: 0 }], dripstone_caves: [{ x: 44, z: 0 }], flower_forest: [{ x: 45, z: 0 }] };
  };
  assert.match(textOf(await explore(runtime, "east")), /; new here: badlands, birch_forest, cherry_grove, desert, dripstone_caves; unseen land: /u);
});

test("no new-here clause when a biome read fails, before the walk or after it", async () => {
  const bothFail = knowing([]);
  bothFail.failReads = true;
  bothFail.succeedEffects.navigate = () => { bothFail.biomes = { dark_forest: [{ x: 60, z: 0 }] }; };
  const both = await explore(bothFail, "east");
  assert.equal(both.status, "done");
  assert.doesNotMatch(textOf(both), /new here/u);

  // Read before the walk, failing after it: a read that failed names nothing new (the same walk with both reads working names dark_forest).
  const afterFails = knowing([]);
  afterFails.biomes = { plains: [{ x: 30, z: 0 }] };
  afterFails.succeedEffects.navigate = () => { afterFails.failReads = true; afterFails.biomes = { plains: [{ x: 30, z: 0 }], dark_forest: [{ x: 60, z: 0 }] }; };
  const after = await explore(afterFails, "east");
  assert.equal(after.status, "done");
  assert.doesNotMatch(textOf(after), /new here/u);
});

// A kept sighting is told before the first walk of an explore (plan 2026-12-16-l6-explore-enough Task 6, spec D5).
const place = (x: number, z: number, distance: number, minutesAgo = 3, count = 1) => ({ x, y: 64, z, distance, minutesAgo, count });
const whereaboutsOf = (mob: string, sightings: readonly ReturnType<typeof place>[]): MobWhereabouts =>
  ({ mob, hostile: false, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, sightings: [...sightings] });
const toldOf = (result: SkillResult): true | undefined => result.status === "done" ? result.told : undefined;
const navigations = (runtime: FakeRuntime): number => runtime.submitted.filter((call) => call.tool === "navigate").length;
const exploreTold = (runtime: FakeRuntime, told: Set<string>, word: string): Promise<SkillResult> =>
  runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: word }), contextFor(runtime, { toldPlaces: told }));

/** A fake that knows sheep and keeps these sightings of them. */
function sheepKept(sightings: readonly ReturnType<typeof place>[]): FakeRuntime {
  const runtime = knowing([]);
  runtime.notBlocks = new Set(["sheep"]);
  runtime.whereabouts = { sheep: whereaboutsOf("sheep", sightings) };
  return runtime;
}

test("an explore for a creature with a kept sighting names the place and does not walk; sent again, it walks its own way", async () => {
  const runtime = sheepKept([place(1158, -2335, 128)]);
  const read = runtime.mobWhereabouts.bind(runtime);
  let reads = 0;
  runtime.mobWhereabouts = async (mobs) => { reads += 1; return read(mobs); };
  const told = new Set<string>();
  const first = await exploreTold(runtime, told, "sheep");
  assert.equal(reads, 1, "the whereabouts are read once");
  assert.equal(first.status, "done");
  assert.equal(textOf(first), "not walked: a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you: go_to 1158 -2335 first; this explore sent again walks its own way");
  assert.equal(toldOf(first), true);
  assert.equal(exploredOf(first), undefined, "an answer is no walk: it has no outcome");
  assert.equal(navigations(runtime), 0);
  assert.deepEqual([...told], ["sheep"], "the answer marks the creature, not the place");

  const second = await exploreTold(runtime, told, "sheep");
  assert.equal(toldOf(second), undefined);
  assert.ok(navigations(runtime) > 0, "the same explore walks");
  assert.doesNotMatch(textOf(second), /not walked/u);
  assert.equal(exploredOf(second)?.target, "sheep");
});

test("a kept place across deep water is told with the boat it needs when none is carried", async () => {
  // The chunks the line to the place crosses after the start's are mostly water (waterShareAlong averages the known ones).
  const runtime = sheepKept([place(1158, -2335, 128)]);
  runtime.water = { "0,-1": 0.9, "0,-2": 0.9 };
  const first = await exploreTold(runtime, new Set<string>(), "sheep");
  assert.equal(textOf(first), "not walked: a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you: go_to 1158 -2335 (deep water on the way needs a boat: get_items oak_boat) first; this explore sent again walks its own way");
  assert.equal(toldOf(first), true);
});

test("a boat read that fails leaves the kept place told, not an error that loses it", async () => {
  const runtime = sheepKept([place(1158, -2335, 128)]);
  runtime.water = { "0,-1": 0.9, "0,-2": 0.9 };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 3 }] };
  const read = runtime.blockKinds.bind(runtime);
  runtime.blockKinds = async (names) => { if (names.includes("oak_log")) throw new Error("no block kinds"); return read(names); };
  const told = new Set<string>();
  const first = await exploreTold(runtime, told, "sheep");
  assert.equal(first.status, "done");
  assert.match(textOf(first), /^not walked: a sheep .*: go_to 1158 -2335 first; this explore sent again walks its own way$/u);
  assert.deepEqual([...told], ["sheep"]);
});

test("four kept sheep places are named in one answer, and a new herd place seen later does not refuse the explore again", async () => {
  const runtime = sheepKept([place(1158, -2335, 128), place(400, 40, 180, 9), place(-20, 5, 60, 2), place(30, 0, 30, 1)]);
  const told = new Set<string>();
  const first = await exploreTold(runtime, told, "sheep");
  assert.equal(toldOf(first), true);
  assert.match(textOf(first), /^not walked: go_to 30 0 first, or this explore sent again walks its own way; known places: a sheep went out of sight 1 minute ago at 30 0, 30 blocks from you; a sheep went out of sight 2 minutes ago at -20 5, 60 blocks from you; a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you; a sheep went out of sight 9 minutes ago at 400 40, 180 blocks from you$/u);
  assert.equal(navigations(runtime), 0);
  runtime.whereabouts = { sheep: whereaboutsOf("sheep", [place(700, 10, 190, 4), place(1158, -2335, 128), place(400, 40, 180, 9), place(-20, 5, 60, 2), place(30, 0, 30, 1)]) };
  const second = await exploreTold(runtime, told, "sheep");
  assert.equal(toldOf(second), undefined);
  assert.doesNotMatch(textOf(second), /not walked/u);
  assert.ok(navigations(runtime) > 0, "the same explore walks");
});

test("two creatures that drop the word: one answer names the kept place of each, the nearest first, and marks both", async () => {
  const runtime = knowing([facts("leather", { item: true })]);
  runtime.mobDrops = { leather: [{ mob: "cow", chance: 1, hostile: false, spawnsInDimension: true }, { mob: "horse", chance: 1, hostile: false, spawnsInDimension: true }] };
  runtime.whereabouts = { cow: whereaboutsOf("cow", [place(300, 0, 90)]), horse: whereaboutsOf("horse", [place(-60, 10, 40, 5, 2)]) };
  const told = new Set<string>();
  const first = await exploreTold(runtime, told, "leather");
  assert.equal(textOf(first), "not walked: go_to -60 10 first, or this explore sent again walks its own way; known places: 2 horse went out of sight 5 minutes ago at -60 10, 40 blocks from you; a cow went out of sight 3 minutes ago at 300 0, 90 blocks from you");
  assert.deepEqual([...told].sort(), ["cow", "horse"]);
  assert.equal(toldOf(await exploreTold(runtime, told, "leather")), undefined, "the second send walks");
});

test("a creature with no kept place is marked with the others, and one told creature does not silence an untold one", async () => {
  const runtime = knowing([facts("leather", { item: true })]);
  runtime.mobDrops = { leather: [{ mob: "cow", chance: 1, hostile: false, spawnsInDimension: true }, { mob: "horse", chance: 1, hostile: false, spawnsInDimension: true }] };
  runtime.whereabouts = { cow: whereaboutsOf("cow", [place(100, 0, 100)]), horse: whereaboutsOf("horse", []) };
  const told = new Set<string>();
  assert.equal(toldOf(await exploreTold(runtime, told, "leather")), true);
  assert.deepEqual([...told].sort(), ["cow", "horse"]);
  runtime.whereabouts = { cow: whereaboutsOf("cow", [place(100, 0, 100)]), horse: whereaboutsOf("horse", [place(-60, 10, 60)]) };
  assert.equal(toldOf(await exploreTold(runtime, told, "leather")), undefined, "a herd seen later does not refuse the explore again");
  assert.equal(toldOf(await exploreTold(runtime, new Set(["cow"]), "leather")), true, "an untold creature is still told");
});

test("a deep-water place keeps its boat note right after it in a several-place answer", async () => {
  const runtime = sheepKept([place(1158, -2335, 128), place(400, 40, 180, 9)]);
  runtime.water = { "0,-1": 0.9, "0,-2": 0.9 };
  const text = textOf(await exploreTold(runtime, new Set<string>(), "sheep"));
  assert.match(text, /^not walked: go_to 1158 -2335 first, or this explore sent again walks its own way; known places: a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you \(deep water on the way needs a boat: get_items oak_boat\); a sheep went out of sight 9 minutes ago at 400 40, 180 blocks from you$/u);
});

test("with no kept sighting, a context with no told set, a failed read or a species loaded, the explore walks as today", async () => {
  const none = sheepKept([]);
  assert.equal(toldOf(await exploreTold(none, new Set<string>(), "sheep")), undefined);
  assert.ok(navigations(none) > 0);

  const noSet = sheepKept([place(1158, -2335, 128)]);
  assert.equal(toldOf(await explore(noSet, "east", "sheep")), undefined);
  assert.ok(navigations(noSet) > 0, "a context with no told set never tells");

  const failing = sheepKept([place(1158, -2335, 128)]);
  failing.failReads = true;
  const told = new Set<string>();
  assert.equal(toldOf(await exploreTold(failing, told, "sheep")), undefined);
  assert.equal(told.size, 0, "a failed read tells and keeps nothing");

  const loaded = sheepKept([place(1158, -2335, 128)]);
  loaded.whereabouts = { sheep: { ...whereaboutsOf("sheep", [place(1158, -2335, 128)]), loaded: 2 } };
  assert.equal(toldOf(await exploreTold(loaded, new Set<string>(), "sheep")), undefined, "a species loaded in the world has no place to go to");
});

test("a creature already in sight is found, not told a kept place; a block is never told one", async () => {
  const inSight = sheepKept([place(1158, -2335, 128)]);
  inSight.snapshot = { ...inSight.snapshot, mobs: [{ name: "sheep", hostile: false, count: 2, distance: 9 }] };
  const told = new Set<string>();
  const found = await exploreTold(inSight, told, "sheep");
  assert.match(textOf(found), /^sheep already in sight/u);
  assert.equal(toldOf(found), undefined);
  assert.equal(told.size, 0);

  const wood = knowing([]);
  wood.world.set("80,64,2", "oak_log");
  assert.equal(toldOf(await exploreTold(wood, told, "oak_log")), undefined);
});
