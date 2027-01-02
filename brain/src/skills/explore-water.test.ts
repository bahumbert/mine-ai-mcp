// Explore over water: the walk to land across it, the land named farther on, the water-first ways in the report (plan 2026-12-26-l7-find-words, task 1).
import assert from "node:assert/strict";
import test from "node:test";
import { navigateOutcomes } from "#src/actions/navigate/contract.js";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import type { Position } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const detailOf = (result: Awaited<ReturnType<typeof runStep>>) => "detail" in result ? result.detail : "";

const navigateInputs = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input);

test("the report of a walk that is done lists the ways that begin on water under water first; half water is no water first", async () => {
  // The walk goes east to 72 8; water lies north of where she stands then (chunks 4,-1 and 4,-2): the report, made from
  // her place at the end, names north as a way that starts on water, after the unseen land. Share 0.5 is not mostly
  // water, so the same way gets no clause.
  for (const [share, firstWay] of [[1, /; unseen land: .*; water first: north$/u], [0.5, null]] as const) {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 8 } };
    runtime.water = { "4,-1": share, "4,-2": share };
    runtime.walkOnNavigate = true;
    const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east" }), contextFor(runtime));
    const detail = result.status === "done" ? result.detail : "";
    assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
    assert.match(detail, /; unseen land: /u);
    if (firstWay === null) assert.doesNotMatch(detail, /water first/u, `share ${share}`);
    else assert.match(detail, firstWay, `share ${share}`);
  }
});

// Water along the way east from 0 0: chunks 0 to 2 are water (the walk's first leg is over it, shortened to 32 blocks).
const EAST_WATER = (chunks: number): Record<string, number> => Object.fromEntries(Array.from({ length: chunks }, (_, x) => [`${x},0`, 0.9]));

test("east over water with land 48 ahead: the walk goes to that land and stops there", async () => {
  // Red first: before the change the refusal is `east is water as far as you have seen (90% of the next 2 chunks)`.
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.water = { ...EAST_WATER(3), "3,0": 0, "4,0": 0 };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 2 }), contextFor(runtime));
  assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
  assert.deepEqual(navigateInputs(runtime).map((input) => input.x), [48]);
  assert.equal(runtime.snapshot.position.x, 48);
});

test("water beyond the first leg is not walked: land 208 ahead is named with go_to, no land seen is today's refusal", async () => {
  const cases = [
    {
      name: "land 208 blocks ahead beyond the first leg: the refusal names the land and go_to",
      water: { ...EAST_WATER(13), "13,0": 0 },
      detail: /^east is water ahead \(90% of the next 2 chunks\); land seen about 208 blocks east, around 208 0: go_to 208 0 \(deep water on the way needs a boat: get_items oak_boat\)/u,
    },
    {
      name: "water to 512 blocks with no land seen beyond it: today's refusal",
      water: EAST_WATER(32),
      detail: /^east is water as far as you have seen \(90% of the next 2 chunks\): explore another way, carry a boat to cross it, or say so/u,
    },
  ];
  for (const { name, water, detail } of cases) {
    const runtime = new FakeRuntime();
    runtime.walkOnNavigate = true;
    runtime.water = water;
    const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 2 }), contextFor(runtime));
    assert.equal(result.status, "failed", `${name}: ${JSON.stringify(result)}`);
    assert.match(detailOf(result), detail, name);
    assert.equal(navigateInputs(runtime).length, 0, `${name}: no walk`);
  }
});

test("land beyond the leg's reach after a dry leg is named as the stop, not walked: 96 walked, land 112 ahead", async () => {
  // Dry to 96 blocks, water from chunk 7 (x 112) to 208, land at chunk 13 (x 208): from 96 the land is 112 blocks
  // away, past the 96-block leg (EXPLORE_LEG). chunks 8 caps the chunks term only (MAX_EXPLORE_CHUNKS); the walk
  // is bounded by EXPLORE_MAX_WALK (384).
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.water = { ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`${7 + i},0`, 0.9])), "13,0": 0 };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8 }), contextFor(runtime));
  // After a leg the land beyond reach is the walk's stop (failed: the walk stopped short of what it was for), not a refusal.
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /^exploring east stopped \(east is water ahead/u);
  assert.equal(runtime.snapshot.position.x, 96);
  assert.match(detailOf(result), /land seen about 112 blocks east, around 208 0: go_to 208 0 \(deep water on the way needs a boat: get_items oak_boat\)/u);
  assert.equal(navigateInputs(runtime).length, 1, "one dry leg of 96, none over the water");
});

test("land exactly one leg ahead, half water, is walked to: both bounds are inside", async () => {
  // Land at 96 is chunk 6 at share 0.5 (not mostly water); the chunks before it are water.
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.water = { ...EAST_WATER(6), "6,0": 0.5 };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 2 }), contextFor(runtime));
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(navigateInputs(runtime).map((input) => input.x), [96]);
});

test("land within one leg but past what is left of the 384-block walk is named, not walked", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  // Seen to chunk 30, so the unseen land comes in beyond the walk's 384 blocks. The line's end point sits at z -3e-14,
  // so its chunks reach row -1 as well: all three rows are seen, else the first unseen chunk is 11 blocks away.
  runtime.explored = new Set(Array.from({ length: 31 }, (_, x) => [-1, 0, 1].map((z) => `${x},${z}`)).flat());
  // Land at 48, dry from there to 336, then water with land at x 400: 64 blocks ahead, 48 of the walk left.
  runtime.water = { ...EAST_WATER(3), "3,0": 0, "22,0": 0.9, "23,0": 0.9, "24,0": 0.9, "25,0": 0 };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8 }), contextFor(runtime));
  assert.deepEqual(navigateInputs(runtime).map((input) => input.x), [48, 144, 240, 336]);
  assert.match(detailOf(result), /land seen about 64 blocks east, around 400 0: go_to 400 0 \(deep water on the way needs a boat: get_items oak_boat\)/u);
});

test("water ahead to the north-east: a sampled point in water is no target though the way clips a land chunk; the next land point is", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 4 } };
  // Point 48 out (42 -30) is in water chunk 2,-2; the line then clips land chunk 2,-3; point 64 out (53 -41) is land.
  runtime.water = { "0,-1": 0.9, "1,-1": 0.9, "1,-2": 0.9, "2,-2": 0.9, "2,-3": 0, "3,-3": 0 };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "north-east", chunks: 2 }), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(navigateInputs(runtime).map((input) => [input.x, input.z]), [[53, -41]]);
});

test("a navigate that ends in deep water fails the explore, and each explore after it makes one navigate that fails the same way; go_to back is done", async () => {
  // walkOnNavigate models wading, not deep water: the deep-water failure is scripted by failNext, with the real text.
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  // Land at 48 blocks, within the first leg's reach: the navigate to it is the one that fails.
  runtime.water = { ...EAST_WATER(3), "3,0": 0, "4,0": 0 };
  const error = navigateOutcomes.deepWater({ x: 48, z: 0 }, { x: 16, z: 0 }, 32);
  const explore = stepSchema.parse({ skill: "explore", toward: "east", chunks: 2 });
  for (const walks of [1, 2]) {
    runtime.failNext.navigate = { error, effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 16, y: 64, z: 0 } }; } };
    const result = await runStep(explore, contextFor(runtime));
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.match(detailOf(result), /NAVIGATION_DEEP_WATER/u);
    assert.equal(navigateInputs(runtime).length, walks, "one navigate per explore: no loop");
  }
  const back = await runStep(stepSchema.parse({ skill: "go_to", x: 0, z: 0 }), contextFor(runtime));
  assert.equal(back.status, "done", JSON.stringify(back));
});

test("a walk of one leg that then meets water with no land seen stops there, naming the boat when none is carried", async () => {
  // Red first: before the change the stop is `exploring east stopped (east is water as far as you have seen (90% of the next 2 chunks)): now 32 blocks east`.
  // No boat: the walk stops at the water with the note. A boat carried: the walk crosses the water, so there is no stop to note.
  const noBoat = new FakeRuntime();
  noBoat.walkOnNavigate = true;
  noBoat.snapshot = { ...noBoat.snapshot, position: { x: 8, y: 64, z: 8 }, inventory: [] };
  noBoat.water = { "3,0": 0.9, "4,0": 0.9 };
  // chunks 8: the walk is longer than its first leg, so the water is met on the second leg.
  const stopped = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8 }), contextFor(noBoat));
  assert.equal(stopped.status, "failed", JSON.stringify(stopped));
  assert.match(detailOf(stopped), /^exploring east stopped \(east is water as far as you have seen \(90% of the next 2 chunks\) \(deep water on the way needs a boat: get_items oak_boat\)\): now 32 blocks east/u);
  assert.equal(navigateInputs(noBoat).length, 1, "one dry leg, none over the water");

  const boat = new FakeRuntime();
  boat.walkOnNavigate = true;
  boat.snapshot = { ...boat.snapshot, position: { x: 8, y: 64, z: 8 }, inventory: [{ name: "oak_boat", count: 1 }] };
  boat.water = { "3,0": 0.9, "4,0": 0.9 };
  const crossed = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8 }), contextFor(boat));
  assert.equal(crossed.status, "done", JSON.stringify(crossed));
  assert.doesNotMatch(detailOf(crossed), /deep water on the way/u);
});

test("an abort while the water is read ends the explore stopped, with no navigate", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.water = { ...EAST_WATER(13), "13,0": 0 };
  const controller = new AbortController();
  const chunkWater = runtime.chunkWater.bind(runtime);
  runtime.chunkWater = async (position: Position) => { controller.abort(); return chunkWater(position); };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 2 }), contextFor(runtime, { signal: controller.signal }));
  assert.equal(result.status, "stopped", JSON.stringify(result));
  assert.equal(navigateInputs(runtime).length, 0);
});
