// Next action after the hunt's protected-animals answer (plan 2026-12-14-animal-farm-capture b2a, missed by its review 2026-12-14 S2):
// a source whose loaded animals are all penned counts none loaded, so get_items fetches from the next source; with no
// other source the step fails once and does not send the hunt again.
import assert from "node:assert/strict";
import test from "node:test";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";

const PROTECTED_SKIP = "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight after observing beef 0/1. (2 more inside protected areas). They are never hunted; look for cow elsewhere.";
const PENNED_COW = { mob: "cow", chance: 1, hostile: false, loaded: 0, spawnData: true, biomes: ["plains"], sightings: [] };
const MOOSHROOM = { mob: "mooshroom", chance: 1, hostile: false, loaded: 1 };

const huntedMobs = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "collect_mob_drop").map((call) => call.input.mob_name);

test("after the skip answer the next get_items beef hunts the loaded mooshroom, not the penned cow again", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const getBeef = () => runStep({ skill: "get_items", items: [{ item: "beef", count: 1 }] }, contextFor(runtime));
  // Before the census change the penned cows count as loaded and the cow ranks first (loaded 2 against 1); the hunt refuses them.
  runtime.mobDrops = { beef: [{ ...PENNED_COW, loaded: 2 }, MOOSHROOM] };
  runtime.failNext.collect_mob_drop = { error: PROTECTED_SKIP };
  const refused = await getBeef();
  assert.equal(refused.status, "failed", JSON.stringify(refused));
  assert.match(refused.status === "failed" ? refused.detail : "", /look for cow elsewhere\..*hunted cow for beef; other sources: mooshroom: 1 loaded\)/u, "the answer names the other source");
  assert.deepEqual(huntedMobs(runtime), ["cow"]);
  // The runtime now counts quarry only (`loadedQuarryCount`): the cow reads loaded 0 and the loaded mooshroom ranks first (`rankedMobSources`).
  runtime.mobDrops = { beef: [MOOSHROOM, PENNED_COW] };
  const next = await getBeef();
  assert.equal(next.status, "done", JSON.stringify(next));
  assert.deepEqual(huntedMobs(runtime), ["cow", "mooshroom"], "the next get_items hunts the mooshroom");
});

test("with no other source, get_items beef fails once on the skip answer and does not send the hunt again within the step", async () => {
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [PENNED_COW] };
  runtime.failNext.collect_mob_drop = { error: PROTECTED_SKIP };
  const result = await runStep({ skill: "get_items", items: [{ item: "beef", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.status === "failed" ? result.detail : "", /\(2 more inside protected areas\)\. They are never hunted; look for cow elsewhere\./u);
  assert.deepEqual(huntedMobs(runtime), ["cow"], "one hunt, then the step ends with the refusal");
});
