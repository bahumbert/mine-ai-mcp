// Hunt refusals retain past sightings without treating them as currently loaded targets.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { assessHuntFailure, describeSources } from "./hunt-drops.ts";

const sightings = [{ x: 210, y: 64, z: -40, distance: 130, minutesAgo: 4, count: 3 }];
const failure = { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained." } as const;

test("none loaded names the hunted mob's kept places, preserving the old text without any", async () => {
  const legacyDetail = "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (hunted cow for beef; other sources: mooshroom: none loaded, spawns in mushroom_fields, none explored)";
  const cases = [
    { sightings, detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (hunted cow for beef; cow: 3 cow went out of sight 4 minutes ago at 210 -40, 130 blocks from you; other sources: mooshroom: none loaded, spawns in mushroom_fields, none explored)" },
    { sightings: undefined, detail: legacyDetail },
    { sightings: [], detail: legacyDetail },
  ];
  for (const { sightings: kept, detail } of cases) {
    const runtime = new FakeRuntime();
    runtime.mobDrops = { beef: [
      { mob: "cow", chance: 1, hostile: false, loaded: 0, sightings: kept },
      { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, biomes: ["mushroom_fields"] },
    ] };
    assert.deepEqual(await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", failure), { status: "failed", detail });
  }
});

test("another source's kept places, every one in order, precede its spawn whereabouts", () => {
  const places = [...sightings, { x: 1300, y: 64, z: -2200, distance: 150, minutesAgo: 9, count: 1 }];
  const source = { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, sightings: places, biomes: ["mushroom_fields"], explored: null };
  assert.equal(describeSources([source], "cow"), "mooshroom: 3 mooshroom went out of sight 4 minutes ago at 210 -40, 130 blocks from you; a mooshroom went out of sight 9 minutes ago at 1300 -2200, 150 blocks from you, none loaded, spawns in mushroom_fields, none explored");
});

test("currently loaded sources take precedence over a past sighting", async () => {
  const source = { mob: "cow", chance: 1, hostile: false, loaded: 1, sightings };
  assert.equal(describeSources([source], "mooshroom"), "cow: 1 loaded");
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [source] };
  assert.deepEqual(await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", failure), {
    status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (hunted cow for beef; no other mob drops it)",
  });
});
