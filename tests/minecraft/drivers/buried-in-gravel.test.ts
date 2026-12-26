/**
 * The buried-in-gravel scene's coordinates in a lane: the head cell, the walk and the walk back are the zero run's moved by
 * the lane's offset (the lane-offset rule: a driver that reads a coordinate without `arenaPoint` / `arenaActionInput` is seen here).
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadScenario } from "mine-labs";
import { ZERO_ARENA, arenaFrame } from "../arena/frame.ts";
import { buriedCoordinates } from "./buried-in-gravel.ts";

/** A lane's offset and an x offset no lane has: a driver that forgets or doubles either axis is seen. */
const SIDEWAYS = arenaFrame({ x: 64, z: 1536 });
const SCENARIO = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scenarios/survival/buried-in-gravel.yaml");

async function coordinatesIn(arena: ReturnType<typeof arenaFrame>) {
  const scenario = await loadScenario(SCENARIO);
  return buriedCoordinates({ arena, scenario: scenario as never });
}

test("the buried scene's head, walk and walk back are the zero run's moved by a lane's offset", async () => {
  const zero = await coordinatesIn(arenaFrame(ZERO_ARENA));
  const lane = await coordinatesIn(SIDEWAYS);
  assert.deepEqual(zero.head, [0, -59, 0]);
  assert.deepEqual(lane.head, SIDEWAYS.world([0, -59, 0]));
  assert.deepEqual(lane.walk, { ...zero.walk, x: zero.walk.x + 64, z: zero.walk.z + 1536 });
  assert.deepEqual(lane.back, { ...zero.back, x: zero.back.x + 64, z: zero.back.z + 1536 });
});
