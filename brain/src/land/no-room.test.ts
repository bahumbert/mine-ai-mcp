// The refusal of a pen with no room names the step that makes room (plan 2026-12-22-level6-leftovers-brain Task 10).
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { findPlot } from "./places.ts";

const ORIGIN: Position = { x: 0, y: 64, z: 0 };

function contextFor(runtime: FakeRuntime): SkillContext {
  return { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self" };
}

test("a pen with no room touching the land names the step: a house, set_home, then send again", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.areas.push({ regionId: 9, label: "tom", owner: "Tom", min: { x: -40, y: 40, z: -40 }, max: { x: 40, y: 90, z: 40 } });
  const choose = async (spots: readonly Position[]) => ({ centre: spots[0]! });
  assert.deepEqual(await findPlot(contextFor(runtime), "pen", {}, choose), {
    refused: "no room for a pen touching your land: build a house on open ground and set_home it, a pen goes beside your home's land, then send this again",
  });
});
