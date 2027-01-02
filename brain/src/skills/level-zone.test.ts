// Tests of the level_area, protect_area and release_area skills.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import { planLevelFor } from "./level-zone.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { LEVEL_BLOCK_BUDGET } from "../building/terrain.ts";
import { levelZone } from "./level-zone.ts";
import { contextFor, describeCall, HOUSE_RECIPES, builds, refusedBuild } from "./skill-fixtures.test.ts";

test("level_area explains when the player is online but out of sight", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: null }] };
  const result = await runStep(stepSchema.parse({ skill: "level_area", around: "Tom" }), contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "cannot see Tom to level the ground around them: Tom is online but too far away for you to know where they are: go_to a place you know, or say so" });
});

test("level_area inside an order names the asker as the one who hears the give-up reason (plan 2026-12-10-order-completion T5b)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: null }] };
  const result = await runStep(stepSchema.parse({ skill: "level_area", around: "Tom" }), contextFor(runtime, { requester: "Steve" }));
  assert.deepEqual(result, { status: "failed", detail: "cannot see Tom to level the ground around them: Tom is online but too far away for you to know where they are: go_to a place you know, or give the order up saying why: Steve hears your reason" });
});

// The other protect_area tests are in protect-area.test.ts: the step makes a home plot for a player (plan 2026-12-21-land-plots-w2 Task 7).
test("protect_area inside an order names the asker as the one who hears the give-up reason (plan 2026-12-10-order-completion T5b)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: null }] };
  const result = await runStep(stepSchema.parse({ skill: "protect_area", player: "Tom", label: "x" }), contextFor(runtime, { requester: "Steve" }));
  assert.deepEqual(result, { status: "failed", detail: "cannot see Tom to protect the area around them: Tom is online but too far away for you to know where they are: go_to a place you know, or give the order up saying why: Steve hears your reason" });
  assert.deepEqual(runtime.areas, [], "nothing is protected");
});

test("level_area flattens the zone between two marker blocks at their level, keeping the markers", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "dirt", count: 4 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  runtime.world.set("4,64,3", "grass_block");
  runtime.world.set("4,65,3", "grass_block");
  runtime.world.set("5,63,4", "air");
  const context = contextFor(runtime, { areas: [] });
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), context);
  assert.deepEqual(result, { status: "done", detail: "leveled 5x4 (x 2..6, z 2..5) at y 64: dug 2, filled 1" });
  const cells = builds(runtime).flatMap((call) => call.blocks);
  assert.deepEqual(cells, [
    { x: 4, y: 65, z: 3, block_name: "air" },
    { x: 4, y: 64, z: 3, block_name: "air" },
    // The hole last, with what the dig brought.
    { x: 5, y: 63, z: 4, block_name: "dirt" },
  ]);
  // Set aside while she works, given back after.
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "protect_region" || call.tool === "unprotect_region").map((call) => call.tool), ["protect_region", "unprotect_region"]);
  assert.deepEqual(context.areas, []);
});

test("level_area that fails while filling the holes counts its batches on from the dig: leveling stopped at N/M", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "dirt", count: 4 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  runtime.world.set("4,64,3", "grass_block");
  runtime.world.set("4,65,3", "grass_block");
  runtime.world.set("5,63,4", "air");
  const submit = runtime.submit.bind(runtime);
  // The two dig batches go through; the first fill batch (the hole) is refused for a reason that is no refusal of a cell.
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && builds(runtime).length === 2) runtime.failNext.build_structure = { error: "[BUILD_STOPPED] The build stopped: no progress in two passes." };
    return submit(tool, input, ...rest);
  };
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [] }));
  assert.equal(builds(runtime).length, 3);
  assert.deepEqual(result, { status: "failed", detail: "leveling stopped at 3/3: [BUILD_STOPPED] The build stopped: no progress in two passes." });
});

/** The zone between the markers of the test above (x 2..6, z 2..5 at y 64) and a shovel to level it. */
function markedZone(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "dirt", count: 4 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  runtime.world.set("4,64,3", "grass_block");
  return runtime;
}

/** Tom's sign claim over the zone's east part (spec 2026-11-25-sign-claims D6). */
const tomsClaim = { owner: "Tom", kind: "structure", pending: false, dimension: "minecraft:overworld", min: { x: 5, y: 60, z: 4 }, max: { x: 9, y: 70, z: 8 }, sign: { x: 4, y: 65, z: 4 }, lines: ["Tom", "keep out", "", ""] } as const;

test("a level zone over a claim is refused with the claim named, before anything is set aside or dug (plan 2026-11-25-sign-claims T7b)", async () => {
  const runtime = markedZone();
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [], claims: [tomsClaim] }));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /overlaps a place claimed by a sign \("Tom", sign at 4 65 4\)/u);
  assert.match(detail, /"ignore_claims":true/u);
  assert.deepEqual(runtime.submitted.map((call) => call.tool), []);
});

test("a level zone over a protected area and a claim names both and never offers ignore_claims, which would not lift the area", async () => {
  const runtime = markedZone();
  runtime.areas = [{ regionId: 5, label: "Steve's garden", owner: "Steve", min: { x: 1, y: 60, z: 1 }, max: { x: 3, y: 72, z: 3 } }];
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { claims: [tomsClaim] }));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /overlaps protected area #5 "Steve's garden" \(owned by Steve\) and .*claimed by a sign \("Tom", sign at 4 65 4\): choose another zone clear of them/u);
  assert.doesNotMatch(detail, /ignore_claims/u);
  assert.deepEqual(runtime.submitted.map((call) => call.tool), []);
});

test("a zone over her own house and a sign claim keeps today's words: the claim is still named (plan 2026-12-28-fix-shared-homes T6)", async () => {
  const runtime = markedZone();
  runtime.areas = [{ regionId: 4, label: "your house", owner: "Ayla", min: { x: 1, y: 60, z: 1 }, max: { x: 3, y: 72, z: 3 } }];
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { claims: [tomsClaim], self: "Ayla" }));
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /claimed by a sign \("Tom", sign at 4 65 4\): choose another zone clear of them/u);
  assert.doesNotMatch(detail, /stays as it is/u);
});

/** Ayla's house over the zone's west part, as another bot's `peerRegions` answers it (plan 2026-11-25-sign-claims-a3 T14). */
const aylasHouse: ProtectedArea = { regionId: -1, holder: "Ayla", owner: "Ayla", label: "small rustic house", min: { x: 1, y: 60, z: 1 }, max: { x: 3, y: 72, z: 3 } };

test("a zone overlapping another bot's area is refused naming it, with no ignore_claims, even with its id (-1) passed as ownRegions", async () => {
  const runtime = markedZone();
  runtime.peers = [aylasHouse];
  const result = await levelZone(contextFor(runtime, { self: "Bruno" }), { minX: 2, maxX: 6, minZ: 2, maxZ: 5 }, 64, "the zone", {}, [], [-1]);
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /^the zone overlaps protected area "small rustic house" of another bot \(held by Ayla, owner Ayla\): choose another zone clear of it/u);
  assert.doesNotMatch(detail, /ignore_claims/u);
  assert.deepEqual(runtime.submitted.map((call) => call.tool), [], "nothing set aside, nothing dug");
});

test("a claim beside the zone, a block past its edge, does not refuse it", async () => {
  const runtime = markedZone();
  const beside = { ...tomsClaim, min: { x: 7, y: 60, z: 4 } };
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [], claims: [beside] }));
  assert.equal(result.status, "done", JSON.stringify(result));
});

test("ignore_claims: true levels a zone over a claim", async () => {
  const runtime = markedZone();
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block", ignore_claims: true }), contextFor(runtime, { areas: [], claims: [tomsClaim] }));
  assert.deepEqual(result, { status: "done", detail: "leveled 5x4 (x 2..6, z 2..5) at y 64: dug 1, filled 0" });
});

test("a tool worn out while leveling is made again and the batch done again, not the end of the job", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, wooden_shovel: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "oak_planks", count: 8 }, { name: "crafting_table", count: 1 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  runtime.world.set("4,64,3", "grass_block");
  runtime.failNext.build_structure = { error: "[TOOL_TIER_LOST] wooden_shovel was lost at 4,64,3; family: shovel; no shovel remains.", effect: () => runtime.addItem("wooden_shovel", -1) };
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(result, { status: "done", detail: "leveled 5x4 (x 2..6, z 2..5) at y 64: dug 1, filled 0" });
  // The tool refetch is a means fetch (plan 2026-11-14 Task 5): the shovel is crafted at once, the planks it took made again after.
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "build_structure" || call.tool === "craft_item").map(describeCall), ["build_structure", "craft wooden_shovel at table", "craft oak_planks at table", "build_structure"]);
});

test("a shovel carried under another name is found by its family: none is made for the digging", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, wooden_shovel: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "mythril_digger", count: 1, families: ["shovel"] }, { name: "oak_planks", count: 8 }, { name: "crafting_table", count: 1 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  runtime.world.set("4,64,3", "grass_block");
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [] }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "craft_item").map(describeCall), []);
});

test("a shovel that breaks with no digging left in the level is not made again, the filling goes on", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, wooden_shovel: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "oak_planks", count: 8 }, { name: "crafting_table", count: 1 }, { name: "dirt", count: 4 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  runtime.world.set("4,64,3", "grass_block");
  runtime.world.set("5,63,4", "air");
  const submit = runtime.submit.bind(runtime);
  // The shovel goes with the last batch (the hole), after every block to dig is dug.
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && builds(runtime).length === 1) {
      runtime.failNext.build_structure = { error: "[TOOL_TIER_LOST] wooden_shovel was lost at 5,64,4; family: shovel; no shovel remains.", effect: () => runtime.addItem("wooden_shovel", -1) };
    }
    return submit(tool, input, ...rest);
  };
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [] }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "build_structure" || call.tool === "craft_item").map(describeCall), ["build_structure", "build_structure", "build_structure"]);
});

test("a tool lost in a layer that succeeded is made again before the next layer", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, wooden_shovel: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "oak_planks", count: 8 }, { name: "crafting_table", count: 1 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  // Two dig layers: the first is above the level (dug first), the second is at it.
  runtime.world.set("4,65,3", "grass_block");
  runtime.world.set("4,64,3", "grass_block");
  // The first layer succeeds, its answer says the shovel wore out after the goal.
  runtime.succeedNext.build_structure = { result: { afterGoal: "[TOOL_TIER_LOST] wooden_shovel was lost at 4,65,3; family: shovel; no shovel remains." }, effect: () => runtime.addItem("wooden_shovel", -1) };
  const toolsLost = new Set<string>();
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [], toolsLost }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const calls = runtime.submitted.filter((call) => call.tool === "build_structure" || call.tool === "craft_item").map(describeCall);
  // The layer above is built once, its shovel is made again, then the layer at the level is built: no layer is built twice.
  assert.deepEqual(calls, ["build_structure", "craft wooden_shovel at table", "craft oak_planks at table", "build_structure"], calls.join(" | "));
  assert.deepEqual([...toolsLost], [], "a remade class is not left lost");
});

test("a tool lost after the last layer's goal, with no digging after it, is not made again", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, wooden_shovel: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "oak_planks", count: 8 }, { name: "crafting_table", count: 1 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  runtime.world.set("4,64,3", "grass_block");
  runtime.succeedNext.build_structure = { result: { afterGoal: "[TOOL_TIER_LOST] wooden_shovel was lost at 4,64,3; family: shovel; no shovel remains." }, effect: () => runtime.addItem("wooden_shovel", -1) };
  const toolsLost = new Set<string>();
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [], toolsLost }));
  assert.deepEqual(result, { status: "done", detail: "leveled 5x4 (x 2..6, z 2..5) at y 64: dug 1, filled 0" });
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "build_structure" || call.tool === "craft_item").map(describeCall), ["build_structure"]);
  assert.deepEqual([...toolsLost], ["shovel"], "the class with no digging after it is noted as lost");
});

test("a tool lost after a layer's goal whose remake fails ends the leveling with both texts", async () => {
  const runtime = new FakeRuntime();
  // The shovel has its recipe, but no planks or sticks are carried and no log is in reach: the remake fails.
  runtime.recipes = { ...HOUSE_RECIPES, wooden_shovel: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] } };
  runtime.failures.collect_block = "[NO_LOADED_MATCHING_TARGETS] Observed 0 loaded oak_log blocks.";
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "crafting_table", count: 1 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  runtime.world.set("4,65,3", "grass_block");
  runtime.world.set("4,64,3", "grass_block");
  runtime.succeedNext.build_structure = { result: { afterGoal: "[TOOL_TIER_LOST] wooden_shovel was lost at 4,65,3; family: shovel; no shovel remains." }, effect: () => runtime.addItem("wooden_shovel", -1) };
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [] }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.ok(result.detail.startsWith("leveling stopped at 1/2: [TOOL_TIER_LOST] wooden_shovel was lost at 4,65,3; family: shovel; no shovel remains.; "), result.detail);
  assert.ok(result.detail.includes("making a new wooden_shovel failed"), result.detail);
});

test("a seventh tool loss, in the last layer's answer with no digging after it, ends done", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, wooden_shovel: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "oak_planks", count: 40 }, { name: "crafting_table", count: 1 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  // Seven dig layers, one grass cell each: y 70 (first) down to y 64 (last).
  for (let y = 64; y <= 70; y += 1) runtime.world.set(`4,${y},3`, "grass_block");
  // Six losses on the first layer's attempts (each counted, each shovel made again), then that layer goes through.
  const lose = (left: number): void => {
    runtime.failNext.build_structure = { error: "[TOOL_TIER_LOST] wooden_shovel was lost at 4,70,3; family: shovel; no shovel remains.", status: "partial", effect: () => { runtime.addItem("wooden_shovel", -1); if (left > 1) lose(left - 1); } };
  };
  lose(6);
  // Seven layers succeed in turn (y 70 down to 64); the last one (y 64) is the seventh loss, in its answer's afterGoal:
  // nothing is dug after it, so it is not made again.
  const pass = (left: number): void => {
    runtime.succeedNext.build_structure = left > 1
      ? { result: {}, effect: () => pass(left - 1) }
      : { result: { afterGoal: "[TOOL_TIER_LOST] wooden_shovel was lost at 4,64,3; family: shovel; no shovel remains." }, effect: () => runtime.addItem("wooden_shovel", -1) };
  };
  pass(7);
  const toolsLost = new Set<string>();
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [], toolsLost }));
  assert.equal(result.status, "done", JSON.stringify(result));
  // Six failed attempts on the first layer, then seven answers: 13 builds, so the seventh loss was read from the last one.
  assert.equal(builds(runtime).length, 13);
  assert.equal(runtime.succeedNext.build_structure, undefined, "every queued success was used");
  assert.deepEqual([...toolsLost], ["shovel"], "the last loss had no digging after it: noted, not made again");
});

test("a tool lost in a layer and a stop during its remake ends stopped, with the layer not built again", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, wooden_shovel: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "oak_planks", count: 8 }, { name: "crafting_table", count: 1 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  runtime.world.set("4,65,3", "grass_block");
  runtime.world.set("4,64,3", "grass_block");
  runtime.succeedNext.build_structure = { result: { afterGoal: "[TOOL_TIER_LOST] wooden_shovel was lost at 4,65,3; family: shovel; no shovel remains." }, effect: () => runtime.addItem("wooden_shovel", -1) };
  const stop = new AbortController();
  runtime.succeedNext.craft_item = { result: {}, effect: () => stop.abort() };
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [], signal: stop.signal }));
  assert.deepEqual(result, { status: "stopped" });
  assert.equal(builds(runtime).length, 1, "the layer at the level is not reached");
});

test("the dirt a level's holes lack is fetched with its purpose on each progress line, a string purpose kept whole", async () => {
  const runtime = new FakeRuntime();
  // Two grass cells dug give two dirt; three holes need three: the fill fetches the one missing (a string purpose, T5 guard).
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "wooden_shovel", count: 1 }] };
  runtime.simulateInventory = true;
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  runtime.world.set("4,64,3", "grass_block");
  runtime.world.set("4,65,3", "grass_block");
  for (const y of [63, 62, 61]) runtime.world.set(`5,${y},4`, "air");
  const progress: string[] = [];
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [], progress: (text) => progress.push(text) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const leveling = progress.find((text) => text.startsWith("leveling "))!;
  const what = leveling.slice("leveling ".length, leveling.indexOf(": "));
  const fetchLines = progress.slice(progress.indexOf(leveling) + 1).filter((text) => !text.startsWith("filling the "));
  assert.ok(fetchLines.length > 0, progress.join(" | "));
  for (const text of fetchLines) assert.ok(text.endsWith(` for filling the holes of ${what}`), `${text} | expected the holes of ${what}`);
});

/** What a level with no fill named puts in `holes` one-deep holes, carrying these, with `reserved` of them kept for a build. */
async function fillOfHoles(holes: number, carried: Record<string, number>, reserved: { item: string; count: number }[] = []): Promise<string[]> {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: Object.entries(carried).map(([name, count]) => ({ name, count })) };
  runtime.simulateInventory = true; // The dirt a hole lacks is fetched.
  for (let hole = 0; hole < holes; hole += 1) runtime.world.set(`${3 + hole},63,4`, "air");
  const result = await levelZone(contextFor(runtime, { areas: [] }), { minX: 2, maxX: 6, minZ: 2, maxZ: 5 }, 64, "the zone", { below: 1 }, reserved);
  assert.equal(result.status, "done", JSON.stringify(result));
  return builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
}

test("with no block named, the fill is the stone carried most when its spare covers every hole and outnumbers the dirt, else dirt", async () => {
  const cases: readonly { holes: number; carried: Record<string, number>; kept?: number; fill: string }[] = [
    { holes: 1, carried: { cobbled_deepslate: 20, dirt: 4 }, fill: "cobbled_deepslate" },
    { holes: 1, carried: { cobblestone: 6, blackstone: 5, dirt: 4 }, fill: "cobblestone" },
    { holes: 3, carried: { cobbled_deepslate: 3, dirt: 1 }, fill: "cobbled_deepslate" },
    { holes: 3, carried: { cobbled_deepslate: 2, dirt: 1 }, fill: "dirt" },
    { holes: 1, carried: { cobbled_deepslate: 4, dirt: 20 }, fill: "dirt" },
    { holes: 1, carried: { cobbled_deepslate: 4, dirt: 4 }, fill: "dirt" },
    { holes: 1, carried: { cobbled_deepslate: 20, dirt: 4 }, kept: 20, fill: "dirt" },
  ];
  for (const { holes, carried, kept, fill } of cases) {
    const reserved = kept === undefined ? [] : [{ item: "cobbled_deepslate", count: kept }];
    assert.deepEqual(await fillOfHoles(holes, carried, reserved), Array<string>(holes).fill(fill), `${holes} holes with ${JSON.stringify(carried)}, ${kept ?? 0} kept`);
  }
});

test("level_area lays a one-block floor over a hole, of the block asked for", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "cobblestone", count: 4 }, { name: "dirt", count: 9 }] };
  runtime.world.set("2,64,2", "gold_block");
  runtime.world.set("6,64,5", "gold_block");
  for (const y of [63, 62, 61]) runtime.world.set(`5,${y},4`, "air");
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block", fill: "cobblestone" }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(result, { status: "done", detail: "leveled 5x4 (x 2..6, z 2..5) at y 64: dug 0, filled 1" });
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks), [{ x: 5, y: 63, z: 4, block_name: "cobblestone" }]);
});

test("level_area says where markers out of range are, so the next step can walk there", async () => {
  const runtime = new FakeRuntime();
  runtime.world.set("100,64,0", "gold_block");
  runtime.world.set("104,64,3", "gold_block");
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(result, { status: "failed", detail: "found no gold_block within 91 blocks: the zone needs two corners; the nearest farther ones are at x=100 y=64 z=0 and x=104 y=64 z=3: go near them first" });
});

test("level_area around a player uses their level; it refuses a zone it cannot make out", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }], players: [{ username: "Tom", position: { x: 10.4, y: 64, z: -3.6 } }] };
  runtime.world.set("12,64,-2", "dirt");
  const result = await runStep(stepSchema.parse({ skill: "level_area", around: "tom", radius: 2 }), contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "leveled 5x5 (x 8..12, z -6..-2) at y 64: dug 1, filled 0" });

  const alone = new FakeRuntime();
  assert.deepEqual(await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(alone)), { status: "failed", detail: "found no gold_block within 91 blocks: the zone needs two corners" });
  assert.deepEqual(await runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 64, z2: 3, y: 64 }), contextFor(alone)), { status: "failed", detail: "the zone is 65 by 4: at most 64 by 64 at a time" });
  assert.deepEqual(await runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 4, z2: 3 }), contextFor(alone)), { status: "failed", detail: "level_area with corners needs the walking level y" });
  assert.deepEqual(await runStep(stepSchema.parse({ skill: "level_area" }), contextFor(alone)), { status: "failed", detail: "level_area needs markers, a player to level around, or x1, z1, x2, z2 corners" });
});

test("level_area never levels over a protected area, her own houses included", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }] };
  runtime.areas = [
    { regionId: 4, label: "small medieval house", owner: "Ayla", min: { x: 3, y: 60, z: 3 }, max: { x: 9, y: 72, z: 9 } },
    { regionId: 5, label: "Steve's garden", owner: "Steve", min: { x: -3, y: 60, z: -3 }, max: { x: 0, y: 72, z: 0 } },
  ];
  runtime.world.set("1,64,1", "dirt");
  const result = await runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 5, z2: 5, y: 64 }), contextFor(runtime, { self: "Ayla" }));
  // What each area is, so the model does not just release them (live 2026-10-02).
  assert.deepEqual(result, {
    status: "failed",
    detail: "6x6 (x 0..5, z 0..5) at y 64 overlaps protected areas #4 \"small medieval house\" (yours: leveling would dig it up), #5 \"Steve's garden\" (owned by Steve): choose another zone clear of them",
  });
  assert.deepEqual(builds(runtime), []);
});

/** Her home plot (ADR-035) of 21 by 21 columns, and her house's own box inside it, as the runtime's areas. */
const ownHomePlot = (): ProtectedArea[] => [
  { regionId: 1, label: "home", owner: "Ayla", plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } }, min: { x: -10, y: 50, z: -10 }, max: { x: 10, y: 80, z: 10 } },
  { regionId: 2, label: "house", owner: "Ayla", min: { x: 3, y: 60, z: 3 }, max: { x: 9, y: 72, z: 9 } },
];

test("levelling the yard of her home plot is done: an own plot is no protection to level in", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "dirt", count: 4 }] };
  runtime.areas = ownHomePlot();
  runtime.world.set("-2,63,-2", "air");
  const context = contextFor(runtime, { self: "Ayla", areas: [] });
  const result = await runStep(stepSchema.parse({ skill: "level_area", x1: -4, z1: -4, x2: -1, z2: -1, y: 64 }), context);
  assert.deepEqual(result, { status: "done", detail: "leveled 4x4 (x -4..-1, z -4..-1) at y 64: dug 0, filled 1" });
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks), [{ x: -2, y: 63, z: -2, block_name: "dirt" }]);
});

const tomsFarmPlot: ProtectedArea = { regionId: 3, label: "Tom's farm", owner: "Tom", plot: { kind: "farm", centre: { x: 26, y: 64, z: 26 } }, min: { x: 20, y: 50, z: 20 }, max: { x: 30, y: 80, z: 30 } };

/** The words of a zone over the bot's own build (plan 2026-12-28-fix-shared-homes T6, spec D5). */
const OWN_BUILD_TAIL = "your own build stays as it is, and any zone over it is refused, a bigger one too; level only ground clear of it";

for (const [name, zone, area, tail] of [
  ["her house's own box inside her plot: the house is named, the plot is not", { x1: 3, z1: 3, x2: 5, z2: 5 }, "#2 \"house\" (yours: leveling would dig it up)", OWN_BUILD_TAIL],
  ["another owner's plot", { x1: 22, z1: 22, x2: 24, z2: 24 }, "#3 \"Tom's farm\" (owned by Tom)", "choose another zone clear of it"],
] as const) test(`levelling is refused over ${name}`, async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }] };
  runtime.areas = [...ownHomePlot(), tomsFarmPlot];
  const result = await runStep(stepSchema.parse({ skill: "level_area", ...zone, y: 64 }), contextFor(runtime, { self: "Ayla" }));
  assert.deepEqual(result, {
    status: "failed",
    detail: `3x3 (x ${zone.x1}..${zone.x2}, z ${zone.z1}..${zone.z2}) at y 64 overlaps protected area ${area}: ${tail}`,
  });
  assert.deepEqual(builds(runtime), []);
});

test("leveling goes on around a cell it may not dig, and says so", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "wooden_axe", count: 1 }] };
  runtime.world.set("1,64,1", "crafting_table");
  runtime.world.set("2,64,1", "dirt");
  runtime.world.set("2,65,1", "dirt");
  // The structured audit says it, not the wording of the error (run 14 review N10).
  runtime.failNext.build_structure = { ...refusedBuild([{ x: 1, y: 64, z: 1, detail: "movement policy prohibits breaking this block" }]), error: "[BUILD_INCOMPLETE] one cell was turned down" };
  const result = await runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 3, z2: 3, y: 64 }), contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "leveled 4x4 (x 0..3, z 0..3) at y 64: dug 2, filled 0 (left 1 cell it may not dig, leveled around)" });
  assert.equal(builds(runtime).length, 2, "the batch after the refused one still ran");
});

/** A layer's answer: `count` cells refused, `unconfirmed` of them digs the server did not confirm, after `dug` it did. */
function unconfirmedBuild(count: number, dug = 0, unconfirmed = count) {
  // The runtime names four cells of a group, whatever refused the others.
  const named = Array.from({ length: Math.min(count, 4) }, (_, x) => ({ x, y: 65, z: 0, detail: "movement policy prohibits breaking this block" }));
  const refused = refusedBuild(named);
  const structure = refused.result.structure as { readonly left: readonly object[] };
  return { ...refused, result: { ...refused.result, structure: { ...structure, dug, left: [{ ...structure.left[0], count }], ...(unconfirmed > 0 && { unconfirmed }) } } };
}

/** A column of dirt `height` layers high over each of `columns` cells, with a shovel: each layer is one build. */
function tallDirt(columns: number, height: number): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }] };
  for (let x = 0; x < columns; x += 1) for (let y = 64; y < 64 + height; y += 1) runtime.world.set(`${x},${y},0`, "dirt");
  return runtime;
}

/** Every build of `runtime` answered by `answer` (nth from 0), the world left as it is. */
function answerBuilds(runtime: FakeRuntime, answer: (nth: number) => ReturnType<typeof unconfirmedBuild> | undefined): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    const refusal = tool === "build_structure" ? answer(builds(runtime).length) : undefined;
    if (refusal !== undefined) runtime.failNext.build_structure = refusal;
    return submit(tool, input, ...rest);
  };
}

const flatTall = (runtime: FakeRuntime) => runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 3, z2: 3, y: 64 }), contextFor(runtime));

/** Each leveling whose unconfirmed digs fail it: the zone, what a layer answers, the builds sent, the failure. */
const UNCONFIRMED_FAILURES = [
  { title: "layers whose digs the server never confirms end the leveling after eight cells, saying so (cj1c 2026-12-29)", columns: 4, height: 6, layer: () => unconfirmedBuild(4), sent: 2, detail: /^leveling stopped at 2\/6: \[DIG_NOT_CONFIRMED\] the server confirmed none of the last 8 digs/u },
  { title: "a leveling that moved nothing because no dig was confirmed is failed, not done", columns: 2, height: 2, layer: () => unconfirmedBuild(2), sent: 2, detail: /^leveling .+ moved nothing: \[DIG_NOT_CONFIRMED\] 4 of the 4 cells left are digs the server did not confirm/u },
  { title: "a leveling that moved nothing says how many of the cells left were unconfirmed digs", columns: 4, height: 2, layer: () => unconfirmedBuild(4, 0, 1), sent: 2, detail: /moved nothing: \[DIG_NOT_CONFIRMED\] 2 of the 8 cells left are digs/u },
];
for (const { title, columns, height, layer, sent, detail } of UNCONFIRMED_FAILURES) test(title, async () => {
  const runtime = tallDirt(columns, height);
  answerBuilds(runtime, layer);
  const result = await flatTall(runtime);
  assert.equal(builds(runtime).length, sent);
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", detail);
});

test("cells refused for another reason do not end the leveling, however many", async () => {
  const runtime = tallDirt(4, 6);
  answerBuilds(runtime, (nth) => (nth < 5 ? unconfirmedBuild(4, 0, 0) : undefined));
  const result = await flatTall(runtime);
  assert.equal(builds(runtime).length, 6);
  assert.equal(result.status, "done");
});

test("a layer that digs something starts the unconfirmed count again, and the rest is leveled", async () => {
  const runtime = tallDirt(4, 6);
  answerBuilds(runtime, (nth) => (nth % 2 === 0 ? unconfirmedBuild(4) : unconfirmedBuild(1, 3)));
  const result = await flatTall(runtime);
  assert.equal(builds(runtime).length, 6);
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /dug 9, filled 0 \(left 15 cells it may not dig, leveled around; 15 of them the server did not confirm: \[DIG_NOT_CONFIRMED\]\)$/u);
});

/** A square of `side` columns from 0,0 at y 64 under the block budget with no `part`, as a house or farm site is leveled. */
function levelWholeOrRefuse(runtime: FakeRuntime, side: number) {
  return levelZone(contextFor(runtime, { areas: [] }), { minX: 0, maxX: side - 1, minZ: 0, maxZ: side - 1 }, 64, `${side}x${side} at y 64`, { below: 1, budget: LEVEL_BLOCK_BUDGET });
}

test("leveling with no parts refuses above its block budget, says how many blocks and how deep, and digs nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }] };
  for (let x = 0; x < 10; x += 1) for (let z = 0; z < 10; z += 1) for (let y = 64; y <= 66; y += 1) runtime.world.set(`${x},${y},${z}`, "dirt");
  const result = await levelWholeOrRefuse(runtime, 10);
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /^leveling 10x10 at y 64 means moving 300 blocks \(300 to dig, 0 to fill\), up to 3 deep; at most 256 blocks are moved at a time: ask for a smaller area or a nearer height/u);
  assert.doesNotMatch(detail, /pit/u);
  assert.equal(builds(runtime).length, 0);
});

test("a refused leveling names a deep dig as a pit of its depth, and no tower or hill as one", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }] };
  // A hole: the ground stands at 74 all round and the level is 64.
  runtime.groundTop = 74;
  const result = await levelWholeOrRefuse(runtime, 5);
  assert.match(result.status === "failed" ? result.detail : "", /means moving 275 blocks .*up to 11 deep \(this digs a pit 11 deep\)/u);
  // A tower of the same height in flat ground is cut, not dug into.
  const flat = new FakeRuntime();
  flat.snapshot = { ...flat.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }] };
  for (let x = 0; x < 5; x += 1) for (let z = 0; z < 5; z += 1) for (let y = 64; y <= 74; y += 1) flat.world.set(`${x},${y},${z}`, "dirt");
  const tower = await levelWholeOrRefuse(flat, 5);
  assert.doesNotMatch(tower.status === "failed" ? tower.detail : "", /pit/u);
});

test("level_area tells a pit whatever the count of blocks, when it is done", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }] };
  runtime.groundTop = 67;
  const result = await runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 2, z2: 2, y: 64 }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(result, { status: "done", detail: "leveled 3x3 (x 0..2, z 0..2) at y 64: dug 36, filled 0 (this digs a pit 4 deep)" });
});

test("level_area around a player levels the same place for the whole objective, wherever the player goes", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "dirt", count: 40 }], players: [{ username: "Tom", position: { x: 10.4, y: 64, z: -3.6 } }] };
  runtime.world.set("12,64,-2", "dirt");
  const levelSites = new Map<string, { x: number; y: number; z: number }>();
  const step = stepSchema.parse({ skill: "level_area", around: "Tom", radius: 2 });
  assert.equal((await runStep(step, contextFor(runtime, { levelSites }))).status, "done");
  const first = builds(runtime).flatMap((call) => call.blocks);
  // Tom flies off, 4 up and 20 away.
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: 30.5, y: 68, z: 20.5 } }] };
  const again = await runStep(step, contextFor(runtime, { levelSites }));
  assert.equal(again.status, "done");
  assert.match(again.status === "done" ? again.detail : "", /^leveled 5x5 \(x 8\.\.12, z -6\.\.-2\) at y 64: /u);
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks).slice(first.length), first, "the first zone, at the first level");
  // Another objective (no shared record) goes where Tom is now.
  const moved = await runStep(step, contextFor(runtime, { levelSites: new Map() }));
  assert.match(moved.status === "done" ? moved.detail : "", /^leveled 5x5 \(x 28\.\.32, z 18\.\.22\) at y 68: /u);
});

test("level_area builds one support column under a platform in the air, then fills the layer outward from it", async () => {
  const runtime = new FakeRuntime();
  // The ground is at 118; the level asked is 123: the layer to fill is y 122, over air all the way down.
  runtime.groundTop = 118;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 40 }], players: [{ username: "Tom", position: { x: 10.5, y: 123, z: 10.5 } }] };
  const result = await runStep(stepSchema.parse({ skill: "level_area", around: "Tom", radius: 2 }), contextFor(runtime, { levelSites: new Map() }));
  assert.deepEqual(result, { status: "done", detail: "leveled 5x5 (x 8..12, z 8..12) at y 123: dug 0, filled 28 (3 of them a support column up from the ground)" });
  const batches = builds(runtime).map((call) => call.blocks.map(({ x, y, z }) => `${x},${y},${z}`));
  assert.deepEqual(batches[0], ["10,119,10", "10,120,10", "10,121,10"], "the column first, bottom up");
  assert.equal(batches[1]!.length, 25);
  assert.equal(batches[1]![0], "10,122,10", "the layer starts on the column");
});

test("level_area refuses a platform in the air with no ground within reach, before placing anything", async () => {
  const runtime = new FakeRuntime();
  runtime.groundTop = 20;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 40 }] };
  const result = await runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 4, z2: 4, y: 123 }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(result, { status: "failed", detail: "leveling 5x5 (x 0..4, z 0..4) at y 123 would build a platform in the air with no solid ground within 16 blocks under it: choose a nearer height" });
  assert.deepEqual(builds(runtime), []);
});

test("planLevelFor gives the plan level_area runs: the same cells in the same batches, on a hill, a pond and a ravine lip", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "dirt", count: 40 }] };
  runtime.world.set("0,64,0", "gold_block");
  runtime.world.set("6,64,4", "gold_block");
  // A hill of two dirt blocks over the level, a pond at the level and under it, a ravine lip (air at 63 and 62) at x 6.
  runtime.world.set("2,64,2", "dirt");
  runtime.world.set("2,65,2", "dirt");
  runtime.world.set("4,64,1", "water");
  runtime.world.set("4,63,1", "water");
  for (let z = 0; z <= 4; z += 1) {
    runtime.world.set(`6,63,${z}`, "air");
    runtime.world.set(`6,62,${z}`, "air");
  }
  const zone = { minX: 0, maxX: 6, minZ: 0, maxZ: 4 };
  // Read before the skill runs, so the world is the one it leveled.
  // The options level_area gives its levelZone: its markers kept, one row of fill under the level.
  const survey = await planLevelFor(runtime, zone, 64, { keep: new Set(["0,64,0", "6,64,4"]), below: 1 }, () => "dirt");
  assert.equal(survey.floating, false);
  const context = contextFor(runtime, { areas: [] });
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), context);
  assert.equal(result.status, "done");
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks.map(({ x, y, z }) => ({ x, y, z }))), survey.plan.batches.flat().map(({ x, y, z }) => ({ x, y, z })));
  assert.ok(result.detail.startsWith(`leveled 7x5 (x 0..6, z 0..4) at y 64: dug ${survey.plan.dug}, filled ${survey.plan.filled}`), result.detail);
});

test("planLevelFor with no fill argument names the fill from the options: a hole is filled with that block", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "wooden_shovel", count: 1 }] };
  runtime.world.set("1,63,1", "air");
  const survey = await planLevelFor(runtime, { minX: 0, maxX: 2, minZ: 0, maxZ: 2 }, 64, { fillWith: "stone" });
  const hole = survey.plan.batches.flat().filter((cell) => cell.x === 1 && cell.y === 63 && cell.z === 1);
  assert.deepEqual(hole.map((cell) => cell.block), ["stone"]);
});
