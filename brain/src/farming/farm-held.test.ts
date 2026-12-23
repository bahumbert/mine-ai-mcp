// A held place is not reached by moving: the farm's choice leaves out the spots the survey holds, first spot excepted (Task 8).
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "../actions.ts";
import { Body } from "../body.ts";
import { landNear, ownPlots } from "../land/plots.ts";
import { LandSurvey } from "../land/survey.ts";
import type { KnownFarm } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { fill } from "../test-support/fill-box.ts";

const DIM = "minecraft:overworld";
const DOOR: Position = { x: 0, y: 64, z: 0 };
const CARRIED = [{ name: "stone_hoe", count: 1 }, { name: "wooden_shovel", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }, { name: "dirt", count: 32 }];
/** A farm spot of the home's north-east place: holding it holds that place only. */
const NORTH_EAST: Position = { x: 17, y: 64, z: -10 };
/** The only two middles a 5x5 farm fits on: one in the north-east place, a farther one in the south-east place. */
const NEAR_SOIL: Position = { x: 17, y: 63, z: -8 };
const FAR_SOIL: Position = { x: 17, y: 63, z: 11 };

/** A bot with a home at DOOR, on stone but for a 5x5 of dirt around NEAR_SOIL and one around FAR_SOIL. */
function stoneLand(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.dropSources = { wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }] };
  // A block east of the door: the nearest spot is then on the home's east face, without a survey too.
  runtime.snapshot = { ...runtime.snapshot, position: { x: 1.5, y: 64, z: 0.5 }, inventory: CARRIED };
  runtime.seedLand({ home: DOOR });
  fill(runtime, { x: -40, y: 63, z: -40 }, { x: 40, y: 63, z: 40 }, "stone");
  for (const { x, y, z } of [NEAR_SOIL, FAR_SOIL]) fill(runtime, { x: x - 2, y, z: z - 2 }, { x: x + 2, y, z: z + 2 }, "dirt");
  return runtime;
}

/** The middles of the farms made by one `farm` step while the survey holds the north-east place. */
async function farmedWithNorthEastHeld(wish: Partial<Extract<Step, { skill: "farm" }>>, surveyed: boolean): Promise<Position[]> {
  const runtime = stoneLand();
  const survey = new LandSurvey();
  survey.hold("farm", landNear(ownPlots(await runtime.protectedRegions(), "self", DIM), DOOR), NORTH_EAST);
  const remembered: KnownFarm[] = [];
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self", rememberFarm: (farm) => remembered.push(farm), ...(surveyed && { landSurvey: survey }) };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5, ...wish }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  return remembered.map((farm) => farm.centre);
}

for (const [name, wish, surveyed, middle] of [
  ["a farm moved off an unfit first spot passes over the nearer held spot for a farther free one", {}, true, FAR_SOIL],
  ["a farm whose first spot is held moves among the held spots too: the wished side has no other", { side: "north-east" }, true, NEAR_SOIL],
  ["a farm without a survey moves to the nearest fit spot", {}, false, NEAR_SOIL],
] as const) {
  test(name, async () => {
    assert.deepEqual(await farmedWithNorthEastHeld(wish, surveyed), [middle]);
  });
}
