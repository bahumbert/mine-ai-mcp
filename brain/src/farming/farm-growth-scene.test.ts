/**
 * The scene of the growth tests (plan 2026-12-21-farm-grows Task G1b), shared by `farm-growth-ring.test.ts` (the growth)
 * and `farm-growth-stops.test.ts` (its stops and failures). A 3x3 wheat farm around 0 63 0 with its water in the middle,
 * its built box (3x3, id 3) and its plot (id 2) on land 1; the bot stands at 0 64 2. The first tend answers `succeeded`
 * and leaves 8 seeds planted, so a carried count of N in a case is N + 8 in its inventory.
 */
import assert from "node:assert/strict";
import type { KnownFarm } from "../memory.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { LEVELING_LABEL } from "../skills/protected-areas.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { farmBox, farmPlot } from "./plot.ts";

export const FARM_CENTRE = { x: 0, y: 63, z: 0 };
const FIRST_TEND = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
export const KNOWN: KnownFarm = { crop: "wheat_seeds", size: 3, centre: FARM_CENTRE, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } };
// A hoe is carried as its family (the runtime's families, as tool-loss.ts reads them), not by its name.
export const STONE_HOE = { name: "stone_hoe", count: 1, families: ["hoe"] };
/** An item a datapack puts in the hoes tag: the family says hoe, the name does not. */
export const SICKLE = { name: "iron_sickle", count: 1, families: ["hoe"] };

/**
 * The farm of the growth tests: grass ground to y 63 around the farm, its plot and box in the land (the box is protected
 * on the plot's land as the bot's own, id 3), a 3x3 of farmland around its water with wheat above the ring, and `cells`
 * overriding any cell (`"x,y,z"` to block). The bot stands at 0 64 2 carrying `inventory`.
 */
export async function farmScene(inventory: { name: string; count: number }[], cells: readonly (readonly [string, string])[] = []): Promise<FakeRuntime> {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 2.5 }, inventory };
  for (let x = -4; x <= 4; x += 1) for (let z = -4; z <= 4; z += 1) runtime.world.set(`${x},63,${z}`, "grass_block");
  runtime.seedLand({ home: { x: 0, y: 64, z: -20 }, farms: [FARM_CENTRE] });
  for (let x = -1; x <= 1; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      if (x === 0 && z === 0) continue;
      runtime.world.set(`${x},63,${z}`, "farmland");
      runtime.world.set(`${x},64,${z}`, "wheat");
    }
  }
  runtime.world.set("0,63,0", "water");
  // One plant in the 5x5's ring, so the leveling has one dig to do.
  runtime.world.set("2,64,-2", "short_grass");
  for (const [cell, block] of cells) runtime.world.set(cell, block);
  const box = farmBox(farmPlot(FARM_CENTRE, 3));
  const protectedBox = await runtime.protectRegion({ min: box.min, max: box.max, label: "farm wheat_seeds", reason: "Keep my own digging out of the ring my farm grows into.", land: 2 });
  assert.equal(protectedBox.status, "succeeded", JSON.stringify(protectedBox));
  runtime.submitted.length = 0;
  runtime.tendAfter = FIRST_TEND;
  return runtime;
}

/** The farm step run on a scene's runtime, with its known farm and the bot's own house (none needed for a tend). */
export async function farmStep(runtime: FakeRuntime, extra: Partial<SkillContext> = {}, farms: KnownFarm[] = [KNOWN], step: Parameters<typeof runStep>[0] = { skill: "farm", size: 3 }) {
  const remembered: KnownFarm[] = [];
  const context = contextFor(runtime, { self: "self", farms, ownHouses: () => [], rememberFarm: (farm) => remembered.push(farm), ...extra });
  const result = await runStep(step, context);
  return { result, remembered };
}

/** Every plot row (ids 1 and 2) as it was seeded: the growth never changes the land's plots. */
export const plotRows = (runtime: FakeRuntime) => runtime.areas.filter((area) => area.regionId === 1 || area.regionId === 2);

export const calls = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool);
export const tends = (runtime: FakeRuntime) => calls(runtime, "tend_crops");
export const releasedIds = (runtime: FakeRuntime) => calls(runtime, "unprotect_region").map((call) => call.input.region_id);
export const ownBoxes = (runtime: FakeRuntime) => runtime.areas.filter((area) => area.label === "farm wheat_seeds" && area.plot === undefined);
export const digs = (runtime: FakeRuntime) => calls(runtime, "build_structure").flatMap((call) => call.input.blocks as { x: number; z: number }[]);

/**
 * The land as a growth leaves it (plan rows of G1b): no plot requested, the plot rows as seeded, no plot released, and
 * protect calls only for the ring's box (land 2) and its leveling margin.
 */
export function landUntouched(runtime: FakeRuntime, plots: ReturnType<typeof plotRows>): void {
  assert.equal(runtime.plotRequests.length, 0);
  assert.deepEqual(plotRows(runtime), plots, "the land's plots are as they were");
  assert.equal(releasedIds(runtime).some((id) => id === 1 || id === 2), false, "no plot is released");
  assert.equal(calls(runtime, "protect_region").filter((call) => call.input.land !== 2 && !String(call.input.label).startsWith(LEVELING_LABEL)).length, 0, "only the ring's box and its margin are protected");
}

/** Runs `hook` just before the `nth` submit of `tool` (1 is the first), so a test changes the scene or aborts at that call. */
export function beforeSubmit(runtime: FakeRuntime, tool: string, nth: number, hook: () => void): void {
  const submit = runtime.submit.bind(runtime);
  let seen = 0;
  runtime.submit = (name, input) => {
    if (name === tool) {
      seen += 1;
      if (seen === nth) hook();
    }
    return submit(name, input);
  };
}
