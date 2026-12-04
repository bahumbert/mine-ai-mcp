// Hunt refusals retain past sightings without treating them as currently loaded targets.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { assessHuntFailure, describeSources } from "./hunt-drops.ts";

const lastSeen = { x: 210, y: 64, z: -40, distance: 130, minutesAgo: 4, count: 3 };
const failure = { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained." } as const;

test("none loaded names the hunted mob's last sighting, preserving legacy text without one", async () => {
  const legacyDetail = "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (hunted cow for beef; other sources: mooshroom: none loaded, spawns in mushroom_fields, none explored)";
  const cases = [
    { sighting: lastSeen, detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (hunted cow for beef; cow: last seen alive 4 minutes ago, 3 of them, 130 blocks away at 210 -40; other sources: mooshroom: none loaded, spawns in mushroom_fields, none explored)" },
    { sighting: undefined, detail: legacyDetail },
    { sighting: null, detail: legacyDetail },
  ];
  for (const { sighting, detail } of cases) {
    const runtime = new FakeRuntime();
    runtime.mobDrops = { beef: [
      { mob: "cow", chance: 1, hostile: false, loaded: 0, lastSeen: sighting },
      { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, biomes: ["mushroom_fields"] },
    ] };
    assert.deepEqual(await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", failure), { status: "failed", detail });
  }
});

test("another source's last sighting precedes its spawn whereabouts", () => {
  const source = { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, lastSeen, biomes: ["mushroom_fields"], explored: null };
  assert.equal(describeSources([source], "cow"), "mooshroom: last seen alive 4 minutes ago, 3 of them, 130 blocks away at 210 -40, none loaded, spawns in mushroom_fields, none explored");
});

test("currently loaded sources take precedence over a past sighting", async () => {
  const source = { mob: "cow", chance: 1, hostile: false, loaded: 1, lastSeen };
  assert.equal(describeSources([source], "mooshroom"), "cow: 1 loaded");
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [source] };
  assert.deepEqual(await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", failure), {
    status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (hunted cow for beef; no other mob drops it)",
  });
});
