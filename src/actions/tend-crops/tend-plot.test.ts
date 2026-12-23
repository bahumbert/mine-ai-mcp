import assert from "node:assert/strict";
import minecraftData from "minecraft-data";
import test from "node:test";
import { parseTendCropsRequest } from "./contract.js";
import { block, PLOT_FACTS, cutAfter, cutBefore, FakeFarm } from "../../test-support/fake-farm.js";
import { DEFAULT_MINECRAFT_VERSION } from "../../server/config.js";
import blockTags from "../../world/data/block-tags/1.21.4.json" with { type: "json" };
import { isGroundCover, plotFacts } from "./farm-body.js";
import { beginTendPlot, decideCell, tendPlot } from "./tend-plot.js";

const registry = minecraftData(DEFAULT_MINECRAFT_VERSION);

test("each cell is decided from its soil and what stands on it", () => {
  const air = block("air");
  assert.equal(decideCell(block("farmland"), block("wheat", { age: 7 }), PLOT_FACTS), "harvest");
  assert.deepEqual(decideCell(block("farmland"), block("wheat", { age: 3 }), PLOT_FACTS), { skip: "growing" });
  assert.equal(decideCell(block("grass_block"), block("short_grass"), PLOT_FACTS), "clear");
  assert.equal(decideCell(block("grass_block"), block("poppy"), PLOT_FACTS), "clear");
  assert.equal(decideCell(block("dirt"), air, PLOT_FACTS), "till");
  assert.equal(decideCell(block("farmland"), air, PLOT_FACTS), "plant");
  assert.deepEqual(decideCell(block("water", {}, { liquid: true, empty: true }), air, PLOT_FACTS), { skip: "water" });
  assert.deepEqual(decideCell(block("dirt"), block("chest"), PLOT_FACTS), { skip: "occupied by chest" });
  assert.deepEqual(decideCell(block("dirt"), block("water", {}, { liquid: true, empty: true }), PLOT_FACTS), { skip: "under water" });
  assert.deepEqual(decideCell(null, air, PLOT_FACTS), { skip: "unloaded" });
});

test("corners in any order make the same plot; more than 16 a side is refused", () => {
  assert.deepEqual(parseTendCropsRequest({ x1: 4, z1: -2, x2: 0, z2: 2, y: 63 }), {
    min: { x: 0, z: -2 }, max: { x: 4, z: 2 }, y: 63, plant: null, harvest: true, till: true,
  });
  assert.throws(() => parseTendCropsRequest({ x1: 0, z1: 0, x2: 16, z2: 0, y: 63 }), /TEND_TOO_LARGE.*17 x 1/u);
});


const plot = (input: Record<string, unknown>) => parseTendCropsRequest({ x1: 0, z1: 0, x2: 1, z2: 0, y: 63, ...input });


const tagged = (tag: string): string[] => [...(blockTags.tags[tag] ?? [])];

test("a torch, a sapling and sugar cane on the soil are left and reported occupied", async () => {
  for (const placed of ["torch", "oak_sapling", "sugar_cane"]) assert.deepEqual(decideCell(block("dirt"), block(placed), PLOT_FACTS), { skip: `occupied by ${placed}` });
  const farm = new FakeFarm();
  farm.set(0, 0, "grass_block", "torch");
  farm.set(1, 0, "dirt", "oak_sapling");
  farm.set(2, 0, "dirt", "short_grass");
  const { evidence } = await tendPlot(plot({ x2: 2 }), farm, PLOT_FACTS);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("break")), ["break short_grass 2,0"]);
  assert.deepEqual(evidence.skipped, { "occupied by torch": [{ x: 0, z: 0 }], "occupied by oak_sapling": [{ x: 1, z: 0 }] });
  assert.equal(farm.read(0, 64, 0)?.name, "torch");
  assert.equal(farm.read(1, 64, 0)?.name, "oak_sapling");
});

test("every block the game calls ground cover is cleared, tall flowers included", () => {
  const liquids = new Set(["water", "lava", "bubble_column"]);
  const cover = [...new Set([...tagged("replaceable"), ...tagged("flowers")])]
    .filter((name) => !tagged("saplings").includes(name) && !liquids.has(name))
    .filter((name) => registry.blocksByName[name]?.boundingBox === "empty" && registry.blocksByName[name]?.diggable === true);
  assert.ok(cover.includes("short_grass") && cover.includes("rose_bush") && cover.includes("tall_grass") && cover.includes("snow"));
  for (const name of cover) assert.equal(decideCell(block("dirt"), block(name), PLOT_FACTS), "clear", name);
});

test("a sapling that is also in the flowers tag is not cleared", () => {
  const both = tagged("flowers").filter((name) => tagged("saplings").includes(name));
  assert.ok(both.includes("mangrove_propagule"));
  for (const name of both) assert.deepEqual(decideCell(block("dirt"), block(name), PLOT_FACTS), { skip: `occupied by ${name}` }, name);
});

test("a block with no shipped tag is never cleared, and a version with no shipped tags clears nothing", () => {
  const modded = { name: "somemod_glow_flower", properties: {}, liquid: false, empty: true, breakable: true };
  assert.deepEqual(decideCell(block("dirt"), modded, PLOT_FACTS), { skip: "occupied by somemod_glow_flower" });
  assert.equal(isGroundCover("short_grass", "1.21.4"), true);
  // The shared fake builds no registry older than 1.19.4, and every version from 1.19.4 has shipped tags: 1.18.2 has none.
  assert.equal(isGroundCover("short_grass", "1.18.2"), false);
  // 1.20.1 ships its own tags and names the block `grass` (renamed `short_grass` in 1.20.3).
  assert.equal(isGroundCover("grass", "1.20.1"), true);
});

test("soil is tilled when its block state has moisture", () => {
  assert.equal(decideCell(block("farmland"), block("air"), PLOT_FACTS), "plant");
  // A modded soil is tilled by its state, not by its name.
  assert.equal(decideCell(block("somemod_soil", { moisture: 3 }), block("air"), PLOT_FACTS), "plant");
  for (const soil of ["dirt", "grass_block", "dirt_path", "coarse_dirt"]) assert.equal(decideCell(block(soil), block("air"), PLOT_FACTS), "till", soil);
});


test("ripe crops are harvested first, their drops picked up, then the cells replanted with the crop's own seed", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "farmland", "wheat", 7);
  const { evidence, stop } = await tendPlot(plot({}), farm, PLOT_FACTS);
  assert.equal(stop, null);
  assert.deepEqual(farm.calls, ["break wheat 0,0", "break wheat 1,0", "collect drops", "plant wheat_seeds 0,0", "plant wheat_seeds 1,0"]);
  assert.equal(evidence.harvested, 2);
  assert.equal(evidence.planted, 2);
  assert.deepEqual(evidence.after.crops, { "wheat age 0": 2 });
  assert.deepEqual(evidence.skipped, {});
});

test("bare soil is cleared, tilled and planted with the item asked for", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "grass_block", "short_grass");
  farm.set(1, 0, "dirt");
  farm.inventory.set("carrot", 5);
  const { evidence } = await tendPlot(plot({ plant: "carrot" }), farm, PLOT_FACTS);
  assert.deepEqual(farm.calls, ["break short_grass 0,0", "collect drops", "till 0,0", "plant carrot 0,0", "till 1,0", "plant carrot 1,0"]);
  assert.deepEqual([evidence.cleared, evidence.tilled, evidence.planted], [1, 2, 2]);
  // The soil each till worked on, so the brain learns which blocks a hoe really turns (SF2).
  assert.deepEqual(evidence.tilledSoil, { grass_block: 1, dirt: 1 });
  assert.deepEqual(evidence.after.crops, { "carrots age 0": 2 });
});

test("a mixed plot farms what it can and says why it left the rest", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "stone");
  farm.set(1, 0, "water");
  farm.set(2, 0, "dirt", "chest");
  farm.set(3, 0, "farmland", "wheat", 4);
  farm.set(4, 0, "dirt");
  farm.set(5, 0, "dirt");
  farm.unreachable.add("5,0");
  farm.inventory.set("wheat_seeds", 9);
  const { evidence, stop } = await tendPlot(plot({ x2: 5, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.equal(stop, null);
  assert.deepEqual(evidence.skipped, {
    "not tillable (stone)": [{ x: 0, z: 0 }],
    water: [{ x: 1, z: 0 }],
    "occupied by chest": [{ x: 2, z: 0 }],
    growing: [{ x: 3, z: 0 }],
    "unreachable: no route": [{ x: 5, z: 0 }],
  });
  assert.deepEqual([evidence.tilled, evidence.planted], [1, 1]);
  // Only the stone, which a hoe was used on and did not change, is untillable; the unreachable cell is not.
  assert.deepEqual(evidence.untillable, { stone: [{ x: 0, z: 0 }] });
  assert.deepEqual(evidence.after, { crops: { "wheat age 4": 1, "wheat age 0": 1 }, ripeAge: { wheat: 7 }, emptyFarmland: 0, dryFarmland: 0, water: 1, lower: 0 });
  assert.deepEqual(evidence.before, { crops: { "wheat age 4": 1 }, untilled: 3 });
});

test("running out of seeds leaves the last farmland empty, said as such", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland");
  farm.set(1, 0, "farmland");
  farm.inventory.set("wheat_seeds", 1);
  const { evidence } = await tendPlot(plot({ plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.equal(evidence.planted, 1);
  assert.deepEqual(evidence.skipped, { "no wheat_seeds left": [{ x: 1, z: 0 }] });
  assert.equal(evidence.after.emptyFarmland, 1);
});

test("with no hoe the plot is harvested and replanted, the cells needing tilling skipped as no hoe, and a hoe later tills them (G2)", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "dirt");
  farm.set(1, 0, "farmland", "wheat", 7);
  farm.hoe = false;
  farm.inventory.set("wheat_seeds", 4);
  const first = await tendPlot(plot({ plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.equal(first.refused, null);
  assert.equal(first.evidence.harvested, 1);
  assert.equal(first.evidence.planted, 1);
  assert.deepEqual(first.evidence.skipped, { "no hoe": [{ x: 0, z: 0 }] });
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("till")), []);
  // Next farm call with a hoe tills the skipped cell.
  farm.hoe = true;
  const second = await tendPlot(plot({ plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.equal(second.evidence.tilled, 1);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("till")), ["till 0,0"]);
});

test("with the plant item not carried the harvest still goes on and the plantable cells say so (G2)", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "farmland");
  const { evidence, refused } = await tendPlot(plot({ plant: "carrot" }), farm, PLOT_FACTS);
  assert.equal(refused, null);
  assert.equal(evidence.harvested, 1);
  assert.deepEqual(evidence.skipped, { "no carrot left": [{ x: 1, z: 0 }] });
  // Without tilling asked, soil is left as it is and nothing needs a hoe.
  farm.hoe = false;
  const none = await tendPlot(plot({ till: false }), farm, PLOT_FACTS);
  assert.equal(none.refused, null);
});

test("progress is reported at each phase and each cell farmed", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "dirt");
  const seen: string[] = [];
  await tendPlot(plot({}), farm, PLOT_FACTS, () => null, (progress) => seen.push(`${progress.phase} h${progress.harvested} t${progress.tilled} p${progress.planted}`));
  assert.deepEqual(seen, [
    "clearing h0 t0 p0", "clearing h1 t0 p0", "collecting drops h1 t0 p0", "planting h1 t0 p0",
    "planting h1 t0 p1", "planting h1 t1 p1",
  ]);
});

test("an item that does not take at two cells is not tried again, and a harvested cell falls back to its crop's own seed", async () => {
  // Live 2026-10-03: asked to farm "wheat" (the harvest, not the seed), all 13 harvested cells stayed empty.
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "farmland", "wheat", 7);
  farm.set(2, 0, "farmland");
  farm.inventory.set("wheat", 5);
  const { evidence } = await tendPlot(plot({ x2: 2, plant: "wheat" }), farm, PLOT_FACTS);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("plant")), ["plant wheat 0,0", "plant wheat_seeds 0,0", "plant wheat 1,0", "plant wheat_seeds 1,0"]);
  assert.equal(evidence.planted, 2);
  assert.deepEqual(evidence.skipped, { "wheat cannot be planted": [{ x: 2, z: 0 }] });
});

test("drops it could not pick up are reported by name, so a harvest short of its wheat says why", async () => {
  // Live 2026-10-03: 14 ripe wheat harvested, 2 wheat gained, and nothing said what stayed on the ground.
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.collectDrops = async () => {
    farm.calls.push("collect drops");
    farm.inventory.set("wheat_seeds", 2);
    return { left: ["wheat", "wheat_seeds"] };
  };
  const { evidence } = await tendPlot(plot({ x2: 0 }), farm, PLOT_FACTS);
  assert.deepEqual(evidence.dropsLeft, ["wheat", "wheat_seeds"]);
});

test("a stop asked between cells ends the run with what was done so far", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "farmland", "wheat", 7);
  let calls = 0;
  const { evidence, stop } = await tendPlot(plot({}), farm, PLOT_FACTS, () => (++calls > 1 ? "[TEND_STALLED] stalled" : null));
  assert.equal(stop, "[TEND_STALLED] stalled");
  assert.equal(evidence.harvested, 1);
});

test("a hoe that breaks mid-plot stops the tilling under its own reason, and no soil is untillable (V1)", async () => {
  const farm = new FakeFarm();
  for (const x of [0, 1, 2, 3]) farm.set(x, 0, "dirt");
  farm.hoeLasts = 1;
  farm.inventory.set("wheat_seeds", 9);
  const { evidence, stop, refused } = await tendPlot(plot({ x2: 3, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.deepEqual([stop, refused], [null, null]);
  assert.equal(evidence.tilled, 1);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("till")), ["till 0,0"]);
  assert.deepEqual(evidence.skipped, { "no hoe left": [{ x: 1, z: 0 }, { x: 2, z: 0 }, { x: 3, z: 0 }] });
  assert.deepEqual(evidence.untillable, {});
});

test("a use that fails or times out is its own reason, never untillable (V4)", async () => {
  const farm = new FakeFarm();
  for (const x of [0, 1, 2]) farm.set(x, 0, "dirt");
  farm.useFails = "The use of stone_hoe was not confirmed within 40 ticks";
  const { evidence } = await tendPlot(plot({ x2: 2 }), farm, PLOT_FACTS);
  assert.deepEqual(evidence.untillable, {});
  assert.deepEqual(Object.keys(evidence.skipped), ["till failed: The use of stone_hoe was not confirmed within 40 ticks"]);
  assert.equal(Object.values(evidence.skipped)[0]!.length, 3);
});

test("a block the hoe was used on and did not change is untillable, by name, with its cells (V4)", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "podzol");
  farm.set(1, 0, "podzol");
  const { evidence } = await tendPlot(plot({}), farm, PLOT_FACTS);
  assert.deepEqual(evidence.untillable, { podzol: [{ x: 0, z: 0 }, { x: 1, z: 0 }] });
});

test("a use the server was not seen to answer teaches nothing, beside one it did answer, in one call (server behind)", async () => {
  const farm = new FakeFarm();
  for (const x of [0, 1, 2]) farm.set(x, 0, "dirt");
  farm.set(3, 0, "podzol");
  farm.unconfirmed = new Set(["0,0", "1,0", "2,0"]);
  const { evidence } = await tendPlot(plot({ x2: 3 }), farm, PLOT_FACTS);
  assert.deepEqual(evidence.untillable, { podzol: [{ x: 3, z: 0 }] });
  assert.equal(evidence.skipped["till not confirmed (server behind)"]?.length, 3);
});

/** Three farmland cells x 0..2 and three seeds, to plant `wheat_seeds`. */
function seededFarm(): FakeFarm {
  const farm = new FakeFarm();
  for (const x of [0, 1, 2]) farm.set(x, 0, "farmland");
  farm.inventory.set("wheat_seeds", 3);
  return farm;
}
const seedPlot = () => plot({ x2: 2, plant: "wheat_seeds" });
const plantCalls = (farm: FakeFarm) => farm.calls.filter((call) => call.startsWith("plant"));

test("a late plant is counted from the world, never skipped", async () => {
  const farm = seededFarm();
  farm.plantUnconfirmed = new Set(["0,0"]);
  const { evidence } = await tendPlot(seedPlot(), farm, PLOT_FACTS);
  assert.deepEqual(plantCalls(farm), ["plant wheat_seeds 0,0", "plant wheat_seeds 1,0", "plant wheat_seeds 2,0"]);
  assert.equal(evidence.planted, 3);
  assert.deepEqual(evidence.skipped, {});
});

test("a late plant is still counted when a reflex cuts the pass after it", async () => {
  const farm = seededFarm();
  farm.plantUnconfirmed = new Set(["0,0"]);
  cutAfter(farm, "plant", 2); // cell 1 plants, then the reflex takes the body: the next attempt's `skipped` starts empty
  const run = beginTendPlot(seedPlot(), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  const { evidence } = await run.attempt(farm, never);
  assert.equal(evidence.planted, 3, "cell 0 (late), cell 1 (counted where the throw came), cell 2");
  assert.equal(evidence.skipped["plant not confirmed (server behind)"], undefined);
});

test("a seed use the server never answered, or that failed, is its own reason, teaches nothing and the next cell still plants", async () => {
  const cases = [
    { set: "plantSilent", reason: "plant not confirmed (server behind)" },
    { set: "plantFailsAt", reason: "plant failed: boom" },
  ] as const;
  for (const { set, reason } of cases) {
    const farm = seededFarm();
    farm[set] = new Set(["0,0"]);
    const { evidence } = await tendPlot(seedPlot(), farm, PLOT_FACTS);
    assert.equal(evidence.planted, 2, reason);
    assert.deepEqual(evidence.skipped, { [reason]: [{ x: 0, z: 0 }] }, reason);
  }
});

test("a planted cell between two refusals clears the record", async () => {
  const farm = new FakeFarm();
  for (const x of [0, 1, 2, 3]) farm.set(x, 0, "farmland");
  farm.inventory.set("wheat_seeds", 4);
  farm.plantRefusedAt = new Set(["0,0", "2,0"]);
  const { evidence } = await tendPlot(plot({ x2: 3, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.equal(plantCalls(farm).length, 4);
  assert.equal(evidence.planted, 2);
  assert.deepEqual(evidence.skipped, { "wheat_seeds did not take": [{ x: 0, z: 0 }, { x: 2, z: 0 }] });
});

test("a late planting between two refusals clears the record before the second refusal", async () => {
  const farm = new FakeFarm();
  for (const x of [0, 1, 2, 3]) farm.set(x, 0, "farmland");
  farm.inventory.set("wheat_seeds", 4);
  farm.plantRefusedAt = new Set(["0,0", "2,0"]);
  farm.plantUnconfirmed = new Set(["1,0"]);
  const { evidence } = await tendPlot(plot({ x2: 3, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.equal(evidence.planted, 2, "late success must clear refusal history");
  assert.deepEqual(plantCalls(farm), ["plant wheat_seeds 0,0", "plant wheat_seeds 1,0", "plant wheat_seeds 2,0", "plant wheat_seeds 3,0"]);
  assert.deepEqual(evidence.skipped, { "wheat_seeds did not take": [{ x: 0, z: 0 }, { x: 2, z: 0 }] });
});

test("a planting seen after a throw or late across a cut clears older refusals and counts once on resume", async () => {
  for (const late of [false, true]) {
    const row = late ? "late planting crossing a cut" : "planting seen when plant threw";
    const farm = new FakeFarm();
    for (const x of [0, 1, 2, 3]) farm.set(x, 0, "farmland");
    farm.inventory.set("wheat_seeds", 5);
    farm.plantRefusedAt = new Set(["0,0", "2,0"]);
    if (late) {
      farm.plantUnconfirmed = new Set(["1,0"]);
      cutBefore(farm, "reach", 3);
    } else cutAfter(farm, "plant", 2);
    const run = beginTendPlot(plot({ x2: 3, plant: "wheat_seeds" }), farm, PLOT_FACTS);
    await assert.rejects(run.attempt(farm), /HUNGER/, row);
    const { evidence } = await run.attempt(farm);
    assert.equal(evidence.planted, 1, `${row}: the planting at x=1 is counted once`);
    assert.deepEqual(plantCalls(farm), ["plant wheat_seeds 0,0", "plant wheat_seeds 1,0", "plant wheat_seeds 0,0", "plant wheat_seeds 2,0"], row);
    assert.deepEqual(evidence.skipped, {
      "wheat_seeds did not take": [{ x: 0, z: 0 }],
      growing: [{ x: 1, z: 0 }],
      "wheat_seeds cannot be planted": [{ x: 2, z: 0 }, { x: 3, z: 0 }],
    }, row);
  }
});

test("a refusal after a planting is kept", async () => {
  const farm = new FakeFarm();
  for (const x of [0, 1, 2, 3]) farm.set(x, 0, "farmland");
  farm.inventory.set("wheat_seeds", 4);
  farm.plantRefusedAt = new Set(["1,0", "2,0"]);
  const { evidence } = await tendPlot(plot({ x2: 3, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.equal(evidence.planted, 1);
  assert.deepEqual(plantCalls(farm), ["plant wheat_seeds 0,0", "plant wheat_seeds 1,0", "plant wheat_seeds 2,0"]);
  assert.deepEqual(evidence.skipped, {
    "wheat_seeds did not take": [{ x: 1, z: 0 }],
    "wheat_seeds cannot be planted": [{ x: 2, z: 0 }, { x: 3, z: 0 }],
  });
});

test("a late planting preserves refusals newer than its use across resume", async () => {
  const farm = new FakeFarm();
  for (const x of [0, 1, 2, 3]) farm.set(x, 0, "farmland");
  farm.inventory.set("wheat_seeds", 5);
  // Artificial unanswered/refused outcomes remain the N02 unmeasured stopgaps (step D review, 2026-11-16).
  farm.plantSilent.add("0,0");
  farm.plantRefusedAt = new Set(["1,0", "2,0"]);
  cutBefore(farm, "reach", 3);
  const run = beginTendPlot(plot({ x2: 3, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm), /HUNGER/);
  farm.set(0, 0, "farmland", "wheat", 0);
  farm.inventory.set("wheat_seeds", 4);
  farm.unreachable.add("1,0");
  const { evidence } = await run.attempt(farm);
  assert.equal(evidence.planted, 1, "late confirmation must keep newer refusals");
  assert.deepEqual(plantCalls(farm), ["plant wheat_seeds 0,0", "plant wheat_seeds 1,0", "plant wheat_seeds 2,0"]);
  assert.deepEqual(evidence.skipped, {
    growing: [{ x: 0, z: 0 }],
    "unreachable: no route": [{ x: 1, z: 0 }],
    "wheat_seeds cannot be planted": [{ x: 2, z: 0 }, { x: 3, z: 0 }],
  });
});

test("a seed refused at two cells in a row is not tried again", async () => {
  const farm = new FakeFarm();
  for (const x of [0, 1, 2, 3]) farm.set(x, 0, "farmland");
  farm.inventory.set("wheat_seeds", 4);
  farm.plantRefusedAt = new Set(["0,0", "1,0"]);
  const { evidence } = await tendPlot(plot({ x2: 3, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.deepEqual(plantCalls(farm), ["plant wheat_seeds 0,0", "plant wheat_seeds 1,0"]);
  assert.deepEqual(evidence.skipped, {
    "wheat_seeds did not take": [{ x: 0, z: 0 }],
    "wheat_seeds cannot be planted": [{ x: 1, z: 0 }, { x: 2, z: 0 }, { x: 3, z: 0 }],
  });
});

test("an item switched off on a plot that needs tilling still reports every cell it leaves", async () => {
  const farm = new FakeFarm();
  for (const x of [0, 1, 2, 3]) farm.set(x, 0, "dirt");
  farm.inventory.set("wheat", 5);
  const { evidence } = await tendPlot(plot({ x2: 3, plant: "wheat" }), farm, PLOT_FACTS);
  assert.deepEqual(plantCalls(farm), ["plant wheat 0,0", "plant wheat 1,0"]);
  assert.deepEqual([evidence.tilled, evidence.planted], [4, 0]);
  assert.deepEqual(evidence.skipped, {
    "wheat did not take": [{ x: 0, z: 0 }],
    "wheat cannot be planted": [{ x: 1, z: 0 }, { x: 2, z: 0 }, { x: 3, z: 0 }],
  });
  assert.equal(evidence.after.emptyFarmland, 4);
});

// The plan's variant cut with `cutAfter(farm, "plant", 1)` throws before the refusal is recorded, so a counter instead of a set would pass it: the cut is on the walk to the next cell.
test("a cell refused in a cut attempt and again in the resumed one counts as one place, not two", async () => {
  const farm = seededFarm();
  farm.plantRefusedAt = new Set(["0,0"]);
  cutBefore(farm, "reach", 2);
  const run = beginTendPlot(seedPlot(), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  const { evidence } = await run.attempt(farm, never);
  assert.equal(evidence.planted, 2);
  assert.deepEqual(evidence.skipped, { "wheat_seeds did not take": [{ x: 0, z: 0 }] });
});

// Reflex continuity (spec 2026-10-18, R2): a reflex that takes the body mid-tend hands it back; the next attempt
// re-reads the plot and does only what is left, and the evidence covers the whole request.
const never = () => null;

test("a tend cut while fetching the drops goes on from there: no crop broken twice, the harvested seed replants", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "farmland", "wheat", 7);
  cutBefore(farm, "collectDrops");
  const run = beginTendPlot(plot({}), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  const { evidence, stop } = await run.attempt(farm, never);
  assert.equal(stop, null);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("break")), ["break wheat 0,0", "break wheat 1,0"]);
  assert.deepEqual([evidence.harvested, evidence.planted], [2, 2]);
  assert.deepEqual(evidence.gained, { wheat: 2, wheat_seeds: 2 }, "the drops of the first attempt are collected by the second");
  assert.deepEqual(evidence.after.crops, { "wheat age 0": 2 });
});

test("a crop broken just before the reflex's abort threw is counted as harvested and its seed is the one replanted", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "farmland", "wheat", 7);
  cutAfter(farm, "breakBlock", 1);
  const run = beginTendPlot(plot({}), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  const { evidence } = await run.attempt(farm, never);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("break")), ["break wheat 0,0", "break wheat 1,0"]);
  assert.deepEqual([evidence.harvested, evidence.planted], [2, 2]);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("plant")), ["plant wheat_seeds 0,0", "plant wheat_seeds 1,0"]);
});

test("a seed planted just before the abort threw is counted once and the cell is not planted again", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland");
  farm.set(1, 0, "farmland");
  farm.inventory.set("wheat_seeds", 5);
  cutAfter(farm, "plant", 1);
  const run = beginTendPlot(plot({ plant: "wheat_seeds" }), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  const { evidence } = await run.attempt(farm, never);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("plant")), ["plant wheat_seeds 0,0", "plant wheat_seeds 1,0"]);
  assert.equal(evidence.planted, 2);
  assert.deepEqual(evidence.gained, { wheat_seeds: -2 });
});

test("soil tilled just before the abort threw is counted once, by its block, and is not tilled again", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "dirt");
  farm.set(1, 0, "grass_block");
  farm.inventory.set("wheat_seeds", 5);
  cutAfter(farm, "till", 1);
  const run = beginTendPlot(plot({ plant: "wheat_seeds" }), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  const { evidence } = await run.attempt(farm, never);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("till")), ["till 0,0", "till 1,0"]);
  assert.deepEqual([evidence.tilled, evidence.planted], [2, 2]);
  assert.deepEqual(evidence.tilledSoil, { dirt: 1, grass_block: 1 });
});

test("a crop another bot harvested between the attempts is not counted as ours, and its cell is replanted", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "farmland", "wheat", 7);
  farm.inventory.set("wheat_seeds", 5);
  cutAfter(farm, "breakBlock", 1);
  const run = beginTendPlot(plot({ plant: "wheat_seeds" }), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  farm.set(1, 0, "farmland");
  const { evidence } = await run.attempt(farm, never);
  assert.equal(evidence.harvested, 1);
  assert.equal(evidence.planted, 2);
});

test("cells skipped in a cut attempt are reported once by the attempt that finishes", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "podzol");
  farm.set(1, 0, "farmland", "wheat", 7);
  cutBefore(farm, "collectDrops");
  const run = beginTendPlot(plot({}), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never));
  const { evidence } = await run.attempt(farm, never);
  assert.deepEqual(evidence.skipped, { "not tillable (podzol)": [{ x: 0, z: 0 }] });
  assert.deepEqual(evidence.untillable, { podzol: [{ x: 0, z: 0 }] });
});

test("a tend that already finished answers a second attempt with the same evidence and acts on nothing", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "farmland");
  farm.inventory.set("wheat_seeds", 3);
  const run = beginTendPlot(plot({ plant: "wheat_seeds" }), farm, PLOT_FACTS);
  const first = await run.attempt(farm, never);
  const callsAfterFirst = farm.calls.length;
  const again = await run.attempt(farm, never);
  assert.equal(farm.calls.length, callsAfterFirst, "no gesture on the second attempt");
  assert.deepEqual({ ...again.evidence, skipped: {} }, { ...first.evidence, skipped: {} }, "the whole request totals, not zero");
  assert.deepEqual(Object.keys(again.evidence.skipped), ["growing"], "the crops it planted are growing, which a farm should be");
});

// Ripe age and the plot before the tend (spec 2026-11-07 p4-08b, section 4): what the brain needs to say when a crop can be ripe.
// The real plot facts, on the shared fake's registry: the loot tables and the registry's age states answer, not a test table.
const realFacts = (farm: FakeFarm) => plotFacts(farm.harness.bot);

test("after reports the ripe age of each crop standing: the loot table's age, else the last age", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 3);
  farm.set(1, 0, "farmland", "beetroots", 1);
  farm.set(2, 0, "farmland", "nether_wart", 1);
  const { evidence } = await tendPlot(plot({ x2: 2 }), farm, realFacts(farm));
  assert.deepEqual(evidence.after.ripeAge, { wheat: 7, beetroots: 3, nether_wart: 3 });
  assert.deepEqual(evidence.after.crops, { "wheat age 3": 1, "beetroots age 1": 1, "nether_wart age 1": 1 });
});

test("no crop standing gives an empty ripeAge", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland");
  farm.set(1, 0, "farmland", "short_grass");
  const { evidence } = await tendPlot(plot({ till: false }), farm, realFacts(farm));
  assert.deepEqual(evidence.after.ripeAge, {});
  assert.deepEqual(evidence.before, { crops: {}, untilled: 0 });
});

test("before holds the crops read at the start: two ripe wheat harvested and replanted", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "farmland", "wheat", 7);
  const { evidence } = await tendPlot(plot({}), farm, realFacts(farm));
  assert.deepEqual(evidence.before, { crops: { "wheat age 7 ripe": 2 }, untilled: 0 });
  assert.deepEqual(evidence.after.crops, { "wheat age 0": 2 });
});

test("a resumed attempt keeps the first before, read before the harvest of the cut attempt", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  farm.set(1, 0, "farmland", "wheat", 7);
  cutBefore(farm, "collectDrops");
  const run = beginTendPlot(plot({}), farm, realFacts(farm));
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  const { evidence } = await run.attempt(farm, never);
  assert.deepEqual(evidence.before, { crops: { "wheat age 7 ripe": 2 }, untilled: 0 }, "the second attempt found the plot already harvested");
  assert.deepEqual(evidence.after.crops, { "wheat age 0": 2 });
});

test("a plot with an unloaded cell reads its crops from the loaded ones", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "farmland", "wheat", 7);
  const { evidence } = await tendPlot(plot({ x2: 1, harvest: false }), farm, realFacts(farm));
  assert.deepEqual(evidence.before, { crops: { "wheat age 7 ripe": 1 }, untilled: 0 });
});

test("the hoe broken before the request began stays 'no hoe', not 'no hoe left', across the attempts", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "dirt");
  farm.set(1, 0, "farmland", "wheat", 7);
  farm.hoe = false;
  cutBefore(farm, "collectDrops");
  const run = beginTendPlot(plot({}), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never));
  const { evidence } = await run.attempt(farm, never);
  assert.deepEqual(evidence.skipped, { "no hoe": [{ x: 0, z: 0 }] });
});

// Each column at its own soil row (amendment a2 D2, plan 2026-12-21-land-plots-w2-a2 Task F2): a cell open at the water's
// row over soil one row under it is farmed at that row; the water's row and its side cells stay at the water's row.
test("the water cell is kept on the request when named, and absent when not", () => {
  assert.deepEqual(plot({ water: { x: 0, z: 0 } }).water, { x: 0, z: 0 });
  assert.equal("water" in plot({}), false);
});

test("a cell open at the water's row over soil one row under it is tilled and planted there", async () => {
  const farm = new FakeFarm();
  farm.setLower(0, 0, "dirt");
  farm.inventory.set("wheat_seeds", 1);
  const { evidence } = await tendPlot(plot({ x2: 0, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.deepEqual(farm.calls, ["till 0,0", "plant wheat_seeds 0,0"]);
  assert.equal(farm.read(0, 62, 0)?.name, "farmland");
  assert.equal(farm.read(0, 63, 0)?.name, "wheat");
  assert.deepEqual([evidence.tilled, evidence.planted], [1, 1]);
  assert.deepEqual(evidence.skipped, {});
});

test("a ripe crop one row under the water's row is harvested, its drops picked up, and the cell replanted with its seed", async () => {
  const farm = new FakeFarm();
  farm.setLower(0, 0, "farmland", "wheat", 7);
  const { evidence } = await tendPlot(plot({ x2: 0 }), farm, PLOT_FACTS);
  assert.deepEqual(farm.calls, ["break wheat 0,0", "collect drops", "plant wheat_seeds 0,0"]);
  assert.equal(farm.read(0, 63, 0)?.name, "wheat");
  assert.deepEqual([evidence.harvested, evidence.planted], [1, 1]);
  assert.deepEqual(evidence.dropsLeft, []);
});

test("a lower dirt cell trampled back to dirt is tilled again", async () => {
  const farm = new FakeFarm();
  farm.setLower(0, 0, "dirt");
  await tendPlot(plot({ x2: 0 }), farm, PLOT_FACTS);
  assert.equal(farm.read(0, 62, 0)?.name, "farmland");
  farm.setLower(0, 0, "dirt");
  farm.inventory.set("wheat_seeds", 1);
  const { evidence } = await tendPlot(plot({ x2: 0, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("till")), ["till 0,0", "till 0,0"]);
  assert.equal(farm.read(0, 63, 0)?.name, "wheat");
  assert.equal(evidence.planted, 1);
});

test("air at the water's row over stone one row under it is not soil: left as not tillable (air)", async () => {
  const farm = new FakeFarm();
  farm.setLower(0, 0, "stone");
  farm.inventory.set("wheat_seeds", 1);
  const { evidence } = await tendPlot(plot({ x2: 0, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.deepEqual(evidence.skipped, { "not tillable (air)": [{ x: 0, z: 0 }] });
  assert.equal(farm.read(0, 62, 0)?.name, "stone");
  assert.equal(farm.carried("wheat_seeds"), 1);
});

test("the water's side cell keeps its soil at the water's row: air there over dirt one row under is judged at the water's row", async () => {
  const farm = new FakeFarm();
  farm.set(0, 0, "water");
  farm.setLower(1, 0, "dirt");
  const { evidence } = await tendPlot(plot({ x2: 1, water: { x: 0, z: 0 } }), farm, PLOT_FACTS);
  assert.deepEqual(evidence.skipped, { water: [{ x: 0, z: 0 }], "not tillable (air)": [{ x: 1, z: 0 }] });
  assert.equal(farm.read(1, 62, 0)?.name, "dirt");
});

test("after counts the farmland one row under the water's row as lower", async () => {
  const farm = new FakeFarm();
  farm.setLower(0, 0, "farmland");
  farm.setLower(1, 0, "farmland", "wheat", 3);
  farm.set(2, 0, "farmland");
  const { evidence } = await tendPlot(plot({ x2: 2, till: false }), farm, PLOT_FACTS);
  assert.equal(evidence.after.lower, 2);
  assert.equal(evidence.after.emptyFarmland, 2);
});

test("before counts the soil not yet tilled, a lower cell included, and no farmland or stone", async () => {
  const farm = new FakeFarm();
  farm.setLower(0, 0, "dirt");
  farm.set(1, 0, "farmland");
  farm.set(2, 0, "stone");
  const { evidence } = await tendPlot(plot({ x2: 2, till: false }), farm, PLOT_FACTS);
  assert.equal(evidence.before.untilled, 1);
});

test("a resumed tend reads the lower rows again: a lower cell tilled before the cut is planted by the next attempt", async () => {
  const farm = new FakeFarm();
  farm.setLower(0, 0, "dirt");
  farm.setLower(1, 0, "dirt");
  farm.inventory.set("wheat_seeds", 2);
  cutAfter(farm, "till", 1);
  const run = beginTendPlot(plot({ x2: 1, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  const { evidence } = await run.attempt(farm, never);
  assert.deepEqual(farm.calls.filter((call) => call.startsWith("till")), ["till 0,0", "till 1,0"]);
  assert.deepEqual(plantCalls(farm), ["plant wheat_seeds 0,0", "plant wheat_seeds 1,0"]);
  assert.equal(evidence.planted, 2);
});

test("a crop one row under the water's row is counted before and after the tend", async () => {
  const farm = new FakeFarm();
  farm.setLower(0, 0, "farmland", "wheat", 3);
  const { evidence } = await tendPlot(plot({ x2: 0 }), farm, PLOT_FACTS);
  assert.deepEqual(evidence.before.crops, { "wheat age 3": 1 });
  assert.deepEqual(evidence.after.crops, { "wheat age 3": 1 });
  assert.deepEqual(evidence.after.ripeAge, { wheat: 7 });
});

test("an unconfirmed planting on a lower cell counts once its crop stands", async () => {
  const farm = new FakeFarm();
  farm.setLower(0, 0, "farmland");
  farm.inventory.set("wheat_seeds", 1);
  farm.plantUnconfirmed.add("0,0");
  const { evidence } = await tendPlot(plot({ x2: 0, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  assert.equal(evidence.planted, 1);
  assert.deepEqual(evidence.skipped, {});
});

test("a cut right after the till, then after the planting, of a lower cell still counts each", async () => {
  const farm = new FakeFarm();
  farm.setLower(0, 0, "dirt");
  farm.inventory.set("wheat_seeds", 1);
  cutAfter(farm, "till", 1);
  cutAfter(farm, "plant", 1);
  const run = beginTendPlot(plot({ x2: 0, plant: "wheat_seeds" }), farm, PLOT_FACTS);
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  await assert.rejects(run.attempt(farm, never), /HUNGER/);
  const { evidence } = await run.attempt(farm, never);
  assert.deepEqual([evidence.tilled, evidence.planted], [1, 1]);
});
