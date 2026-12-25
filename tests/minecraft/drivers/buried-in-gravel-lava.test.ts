/**
 * The buried-in-gravel-lava scene's head cell in a lane: the zero run's moved by the lane's offset (the lane-offset rule);
 * the driver builds its column and lava commands from that cell alone.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadScenario } from "mine-labs";
import { ZERO_ARENA, arenaFrame } from "../arena/frame.ts";
import { lavaColumnParams } from "./buried-in-gravel-lava.ts";

/** A lane's offset and an x offset no lane has: a driver that forgets or doubles either axis is seen. */
const SIDEWAYS = arenaFrame({ x: 64, z: 1536 });
const SCENARIO = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scenarios/survival/buried-in-gravel-lava.yaml");

test("the lava scene's head cell is the zero run's moved by a lane's offset", async () => {
  const scenario = await loadScenario(SCENARIO);
  const headIn = (arena: ReturnType<typeof arenaFrame>) => lavaColumnParams({ arena, scenario: scenario as never }).head;
  assert.deepEqual(headIn(arenaFrame(ZERO_ARENA)), [0, -59, 0]);
  assert.deepEqual(headIn(SIDEWAYS), SIDEWAYS.world([0, -59, 0]));
});
