// A farm of the bot's own that it keeps no note of is taken up, never made again, and it keeps at most KNOWN_FARMS farms
// (plan 2026-12-22-level6-d-fixes-brain Task B7, review slice s11 B1).
import assert from "node:assert/strict";
import test from "node:test";
import { KNOWN_FARMS } from "../agent/agent-memory.ts";
import { Body } from "../body.ts";
import type { KnownFarm } from "../memory.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { beforeSubmit, calls } from "./farm-growth-scene.test.ts";
import { farmBox, farmPlot, type FarmSize } from "./plot.ts";

const DOOR = { x: 0, y: 64, z: 0 };
const HOE = { name: "stone_hoe", count: 1, families: ["hoe"] };
const CARRIED = [HOE, { name: "wooden_shovel", count: 1, families: ["shovel"] }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }, { name: "dirt", count: 32 }];
const AT = { x: 17, y: 63, z: 0 };
const FOUR = [AT, { x: -17, y: 63, z: 0 }, { x: 0, y: 63, z: 17 }, { x: 30, y: 63, z: 0 }];

/** view_block_drops of the two crops, as the game's loot tables answer: the block each item is planted as. */
const SOURCES = {
  wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }],
  wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }],
  carrot: [{ block: "carrots", chance: 1, planted: true, seed: "carrot" }],
};

/** The bot at its door on flat dirt, with a home plot and a farm plot on each of `farms`. */
function land(farms: readonly { x: number; y: number; z: number }[], inventory: FakeRuntime["snapshot"]["inventory"] = CARRIED): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.dropSources = SOURCES;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory };
  runtime.seedLand({ home: DOOR, farms });
  return runtime;
}

/** A planted field of `size` around `centre`: farmland under `crop`, water in the middle (`middle` else). */
function field(runtime: FakeRuntime, centre: { x: number; y: number; z: number }, size: FarmSize, { crop = "wheat", middle = "water" } = {}): void {
  const half = (size - 1) / 2;
  for (let dx = -half; dx <= half; dx += 1) for (let dz = -half; dz <= half; dz += 1) {
    const isMiddle = dx === 0 && dz === 0;
    runtime.world.set(`${centre.x + dx},${centre.y},${centre.z + dz}`, isMiddle ? middle : "farmland");
    runtime.world.set(`${centre.x + dx},${centre.y + 1},${centre.z + dz}`, isMiddle ? "air" : crop);
  }
}

const note = (centre: { x: number; y: number; z: number }, size = 5, extra: Partial<KnownFarm> = {}): KnownFarm =>
  ({ crop: "wheat_seeds", size, centre, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 }, ...extra });

async function step(runtime: FakeRuntime, farms: KnownFarm[] = [], place: { beside?: string; side?: "south" } = {}, signal = new AbortController().signal) {
  const remembered: KnownFarm[] = [];
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal, self: "self", farms, rememberFarm: (farm) => remembered.push(farm) };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", ...place }, context);
  return { result, remembered };
}

const detail = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);
/** The crop cells a step's builds dug (the leveling's air over the soil's row). */
const dugCrops = (runtime: FakeRuntime) => calls(runtime, "build_structure")
  .flatMap((call) => call.input.blocks as { x: number; y: number; z: number; block_name: string }[])
  .filter((cell) => cell.y === AT.y + 1 && cell.block_name === "air" && ["wheat", "carrots"].includes(runtime.world.get(`${cell.x},${cell.y},${cell.z}`) ?? "wheat"));
const changes = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool !== "navigate");

test("with four farms kept in mind no fifth is made, by a step with no place or with one, and they are named (s11 B1 P1)", async () => {
  for (const place of [{}, { side: "south" }, { beside: "home" }] as const) {
    const runtime = land(FOUR);
    const { result } = await step(runtime, FOUR.map((centre) => note(centre)), place);
    assert.equal(result.status, "failed", JSON.stringify(place));
    assert.match(detail(result), /^you keep 4 farms in mind: tend those: wheat_seeds farm around 17 63 0, wheat_seeds farm around -17 63 0, wheat_seeds farm around 0 63 17, wheat_seeds farm around 30 63 0; farm with "beside" one's position and no "side" to tend it$/u);
    assert.deepEqual([runtime.plotRequests, runtime.submitted], [[], []]);
  }
});

test("six farm steps from the home, with three live 5x5 farms and one note on stone, dig no wheat and keep every size (s11 B1 C1)", async () => {
  const runtime = land(FOUR);
  const live = FOUR.slice(0, 3);
  for (const centre of live) field(runtime, centre, 5);
  // The fourth farm's ground is stone: it does not count, so a new farm is made and pushes a live farm's note out.
  for (let dx = -2; dx <= 2; dx += 1) for (let dz = -2; dz <= 2; dz += 1) runtime.world.set(`${FOUR[3]!.x + dx},63,${dz}`, "stone");
  let notes = FOUR.map((centre) => note(centre));
  const sizes = new Map<string, number>();
  for (let index = 0; index < 6; index += 1) {
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: CARRIED };
    const { remembered } = await step(runtime, notes);
    for (const farm of remembered) {
      notes = [...notes.filter((known) => known.centre.x !== farm.centre.x || known.centre.z !== farm.centre.z), farm].slice(-KNOWN_FARMS);
      sizes.set(`${farm.centre.x},${farm.centre.z}`, farm.size);
    }
  }
  assert.deepEqual(dugCrops(runtime), []);
  assert.deepEqual(live.map((centre) => sizes.get(`${centre.x},${centre.z}`)), [5, 5, 5]);
});

test("the farm step after a take-up tends the noted farm and grows it", async () => {
  // 48 seeds: the fake's tend spends 8 on each 3x3 tend.
  const runtime = land([AT], [...CARRIED.filter((item) => item.name !== "wheat_seeds"), { name: "wheat_seeds", count: 48 }]);
  field(runtime, AT, 3);
  const first = await step(runtime);
  assert.equal(first.remembered.at(-1)?.size, 3);
  const next = await step(runtime, [...first.remembered]);
  assert.match(detail(next.result), /^tended your wheat_seeds farm around 17 63 0: .*; grew it to 5x5 /u);
});

test("farms that cannot be tended from here do not count: another land, another dimension, dead ground", async () => {
  const elsewhere = [{ x: 600, y: 63, z: 0 }, { x: 640, y: 63, z: 0 }, { x: 680, y: 63, z: 0 }, { x: 720, y: 63, z: 0 }];
  const rows: readonly { readonly name: string; readonly farms: KnownFarm[]; readonly set: (runtime: FakeRuntime) => void }[] = [
    { name: "another land", farms: elsewhere.map((centre) => note(centre)), set: (runtime) => void runtime.seedLand({ home: { x: 660, y: 64, z: -30 }, farms: elsewhere }) },
    { name: "another dimension", farms: FOUR.map((centre) => note(centre, 5, { dimension: "minecraft:the_nether" })), set: () => undefined },
    { name: "stone for ground", farms: FOUR.map((centre) => note(centre)), set: (runtime) => {
      for (const centre of FOUR) for (let dx = -2; dx <= 2; dx += 1) for (let dz = -2; dz <= 2; dz += 1) runtime.world.set(`${centre.x + dx},63,${centre.z + dz}`, "stone");
    } },
  ];
  for (const row of rows) {
    const runtime = land(row.name === "another land" ? [] : FOUR);
    row.set(runtime);
    const { result } = await step(runtime, row.farms, { side: "south" });
    assert.equal(result.status, "done", `${row.name}: ${detail(result)}`);
    assert.match(detail(result), /^made a 3x3 wheat_seeds farm/u, row.name);
  }
});

test("a standing 5x5 farm with no note is taken up at its size: tended, nothing leveled, dug, or asked for (s11 B1 P1b)", async () => {
  // Only the hoe: a standing farm needs none of a new farm's items (no bucket, no seed).
  const runtime = land([AT], [HOE]);
  field(runtime, AT, 5);
  runtime.tendHarvest = { harvested: 7, gained: { wheat: 7 } };
  const { result, remembered } = await step(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detail(result), /^found your wheat_seeds farm again around 17 63 0: harvested 7 ripe crops \(got 7 wheat\); now 24 planted/u);
  assert.deepEqual(calls(runtime, "build_structure"), []);
  const tend = calls(runtime, "tend_crops")[0]!.input;
  assert.deepEqual([tend.x1, tend.z1, tend.x2, tend.z2, tend.plant], [15, -2, 19, 2, undefined]);
  assert.deepEqual(remembered.map((farm) => [farm.crop, farm.size, farm.centre]), [["wheat_seeds", 5, AT]]);
  assert.equal(calls(runtime, "unprotect_region").length, 0);
  assert.equal(runtime.areas.filter((area) => area.plot === undefined).length, 1, "its built box is protected");
});

test("a 5x5 box over a 3x3 field (a stopped growth) is taken up as 3x3, its box kept", async () => {
  const runtime = land([AT]);
  field(runtime, AT, 3);
  const box = farmBox(farmPlot(AT, 5));
  await runtime.protectRegion({ min: box.min, max: box.max, label: "farm wheat_seeds", reason: "x", land: 2 });
  runtime.submitted.length = 0;
  const { remembered } = await step(runtime);
  assert.equal(remembered[0]?.size, 3);
  assert.equal(calls(runtime, "tend_crops")[0]!.input.x2, 18);
  assert.deepEqual([calls(runtime, "protect_region").length, calls(runtime, "unprotect_region").length], [0, 0]);
});

test("a farm with one row lower is measured with its lower farmland", async () => {
  const runtime = land([AT]);
  field(runtime, AT, 3);
  // One corner of the 5x5 ring one row lower: farmland at y 62 under its wheat at y 63.
  runtime.world.set("19,62,2", "farmland");
  runtime.world.set("19,63,2", "wheat");
  const { remembered } = await step(runtime);
  assert.equal(remembered[0]?.size, 5);
});

test("a plot not loaded from the home is read once the bot walked there; still not loaded, nothing is changed", async () => {
  const unload = (runtime: FakeRuntime) => {
    for (let x = 13; x <= 21; x += 1) for (let z = -4; z <= 4; z += 1) for (let y = 62; y <= 64; y += 1) runtime.world.set(`${x},${y},${z}`, "unloaded");
  };
  const loads = land([AT]);
  unload(loads);
  beforeSubmit(loads, "navigate", 1, () => {
    for (let x = 13; x <= 21; x += 1) for (let z = -4; z <= 4; z += 1) for (let y = 62; y <= 64; y += 1) loads.world.delete(`${x},${y},${z}`);
    field(loads, AT, 5);
  });
  const taken = await step(loads);
  assert.match(detail(taken.result), /^found your wheat_seeds farm again around 17 63 0/u);

  const never = land([AT]);
  unload(never);
  const areas = structuredClone(never.areas);
  const { result, remembered } = await step(never);
  assert.deepEqual(result, { status: "failed", detail: "your farm plot around 17 63 0 is not all loaded: go_to it, then farm" });
  assert.deepEqual([changes(never), remembered, never.areas], [[], [], areas]);
});

test("the crop that stands is the farm's, whatever the step names", async () => {
  const runtime = land([AT], [...CARRIED, { name: "carrot", count: 4 }]);
  field(runtime, AT, 5, { crop: "carrots" });
  const { result, remembered } = await step(runtime);
  assert.match(detail(result), /^found your carrot farm again around 17 63 0/u);
  assert.deepEqual([remembered[0]?.crop, calls(runtime, "tend_crops")[0]!.input.plant], ["carrot", "carrot"]);
});

test("a dry farm with no note is made again at its size over its farmland: no crop dug, its plot kept when the tend fails", async () => {
  for (const fails of [false, true]) {
    const runtime = land([AT]);
    field(runtime, AT, 5, { middle: "air" });
    // One ring cell not farmed, with a block over it: the leveling has a dig to do.
    runtime.world.set("19,63,2", "dirt");
    runtime.world.set("19,64,2", "dirt");
    if (fails) runtime.failures.tend_crops = "[STALLED] no progress";
    runtime.tendHarvest = { harvested: 7, gained: { wheat: 7 } };
    const { result, remembered } = await step(runtime);
    assert.equal(result.status, fails ? "failed" : "done", JSON.stringify(result));
    assert.deepEqual(dugCrops(runtime).filter((cell) => cell.x !== 19 || cell.z !== 2), []);
    assert.equal(calls(runtime, "use_bucket").filter((call) => call.input.action === "pour").length, 1);
    assert.equal(calls(runtime, "tend_crops")[0]!.input.x2, 19);
    assert.equal(runtime.areas.filter((area) => area.plot?.kind === "farm").length, 1);
    assert.equal(calls(runtime, "unprotect_region").filter((call) => call.input.region_id === 2).length, 0);
    if (!fails) {
      assert.match(detail(result), /^found your wheat_seeds farm again around 17 63 0: harvested 7 ripe crops /u);
      assert.equal(remembered[0]?.size, 5);
      continue;
    }
    // The next step takes the farm up from the plot it kept.
    delete runtime.failures.tend_crops;
    runtime.snapshot = { ...runtime.snapshot, inventory: CARRIED };
    const next = await step(runtime);
    assert.match(detail(next.result), /^found your wheat_seeds farm again around 17 63 0: /u);
    assert.equal(next.remembered[0]?.size, 5);
  }
});

test("a stop during the walk or the tend keeps no note and releases nothing; the next step takes the farm up", async () => {
  for (const tool of ["navigate", "tend_crops"] as const) {
    const runtime = land([AT]);
    field(runtime, AT, 5);
    const controller = new AbortController();
    // The runtime cancels the call the stop found: an answered tend would be the step's result.
    runtime.failNext[tool] = { error: "cancelled by caller", status: "failed", effect: () => controller.abort() };
    const stopped = await step(runtime, [], {}, controller.signal);
    assert.deepEqual([stopped.result, stopped.remembered], [{ status: "stopped" }, []], tool);
    assert.equal(calls(runtime, "unprotect_region").length, 0, tool);
    if (tool === "navigate") assert.deepEqual(changes(runtime), []);
    const next = await step(runtime);
    assert.equal(next.remembered[0]?.size, 5, tool);
  }
});

test("a stop while the crop is looked up makes and tends nothing, watered or dry", async () => {
  for (const middle of ["water", "air"]) {
    const runtime = land([AT]);
    field(runtime, AT, 5, { middle });
    const controller = new AbortController();
    const drops = runtime.blockDrops.bind(runtime);
    runtime.blockDrops = (blocks) => {
      controller.abort();
      return drops(blocks);
    };
    const { result } = await step(runtime, [], {}, controller.signal);
    assert.deepEqual([result, changes(runtime)], [{ status: "stopped" }, []], middle);
  }
});

test("a stop while a plot with no farmland is read reserves, protects and releases nothing", async () => {
  const runtime = land([AT]);
  const controller = new AbortController();
  const read = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = (min, max) => {
    // The take-up's read of the plot: 9 x 9 around its middle, from one under its soil.
    if (min.x === AT.x - 4 && max.x === AT.x + 4 && min.y === AT.y - 1) controller.abort();
    return read(min, max);
  };
  const { result } = await step(runtime, [], {}, controller.signal);
  assert.deepEqual([result, changes(runtime), runtime.plotRequests], [{ status: "stopped" }, [], []]);
});

test("a walk that fails says where the farm is and changes nothing", async () => {
  const runtime = land([AT]);
  field(runtime, AT, 5);
  runtime.failNext.navigate = { error: "[NO_PATH] no route", status: "failed" };
  const { result } = await step(runtime);
  assert.deepEqual(result, { status: "failed", detail: "could not reach your farm plot around 17 63 0: [NO_PATH] no route" });
  assert.deepEqual(changes(runtime), []);
});

test("a noted farm with no plot is walked to and tended at 48 blocks from its middle, its land out of reach, and refused at 48.5 (boundary of HOME_LIGHT_RANGE; plan 2026-12-22-level6-leftovers-brain Task 9)", async () => {
  const centre = { x: 30, y: 63, z: 0 };
  for (const [x, status, acts] of [[78, "done", 1], [78.5, "failed", 0]] as const) {
    const runtime = land([]);
    runtime.snapshot = { ...runtime.snapshot, position: { x, y: 64, z: 0 } };
    field(runtime, centre, 5);
    const { result } = await step(runtime, [note(centre)], { beside: "30 63 0" });
    assert.equal(result.status, status, `${x}: ${detail(result)}`);
    assert.deepEqual([calls(runtime, "navigate").length, calls(runtime, "tend_crops").length], [acts, acts], String(x));
    if (status === "failed") assert.match(detail(result), /^your land is \d+ blocks away \(/u);
  }
});
