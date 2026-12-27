// No farm place left to try is said as it is (plan 2026-12-27-fix-building-places Task 3): every place was judged and
// none is others' doing. Else the refusal and its room line stay as they were.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { Body } from "../body.ts";
import { REFUSAL_HOLD_MS } from "../farming/site.ts";
import type { Position } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { fill } from "../test-support/fill-box.ts";
import { findPlot, plotPlaces } from "./places.ts";
import { landNear, ownPlots } from "./plots.ts";
import { LandSurvey } from "./survey.ts";

const DIM = "minecraft:overworld";
const ORIGIN: Position = { x: 0, y: 64, z: 0 };
const NO_GROUND =
  "no ground for a farm on any place touching your land: each was judged (water, stone or no soil); build a house on open ground, a farm goes beside its land, then send this again there";
const WATER = "the ground is water";
const CARRIED = [{ name: "stone_hoe", count: 1 }, { name: "wooden_shovel", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }, { name: "dirt", count: 32 }];

/** A home on the origin (and `pens`) with a survey in the context. `stone`: the ground all around is stone, so no place is fit. */
function land(options: { readonly stone?: boolean; readonly pens?: readonly Position[] } = {}) {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, pens: options.pens ?? [] });
  runtime.snapshot = { ...runtime.snapshot, position: ORIGIN, inventory: CARRIED };
  if (options.stone ?? true) fill(runtime, { x: -48, y: 63, z: -48 }, { x: 48, y: 63, z: 48 }, "stone");
  const landSurvey = new LandSurvey();
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self", landSurvey };
  const offered: (readonly Position[])[] = [];
  const answer = (refusal: { readonly refused: string; readonly byOthers?: true; readonly groundUnjudged?: true }) => async (spots: readonly Position[]) => {
    offered.push(spots);
    return refusal;
  };
  const rows = async () => runtime.protectedRegions();
  const plots = async () => landNear(ownPlots(await rows(), "self", DIM), ORIGIN);
  return { runtime, context, landSurvey, offered, answer, water: answer({ refused: WATER }), plots, rows };
}

test("a named place with no spot, on a land with no farm ground left: the same text", async () => {
  // The pen west of the home fills every spot west of the home.
  const { context, offered, water, landSurvey, runtime, plots, rows } = land({ pens: [{ x: -18, y: 64, z: 0 }] });
  // More places than one judge counts: judged until none is left to count.
  const own = await plots();
  for (let pass = 0; pass < 5 && landSurvey.isStale("farm", own[0]!.landId); pass += 1) await landSurvey.judge("farm", runtime, own, await rows(), ORIGIN, "self");
  assert.deepEqual(await findPlot(context, "farm", { beside: "home", side: "west" }, water), { refused: NO_GROUND });
  assert.equal(offered.length, 0, "the place has no spot: the ground check is not asked");
});

test("an unknown name, on a land with no farm ground left: the same text", async () => {
  const { context, offered, water } = land();
  assert.deepEqual(await findPlot(context, "farm", { beside: "farm 2" }, water), { refused: NO_GROUND });
  assert.equal(offered.length, 0);
});

test("a place left in the room line keeps the refusal and its list", async () => {
  const { context, water } = land({ stone: false });
  const result = await findPlot(context, "farm", {}, water);
  assert.ok("refused" in result);
  assert.match(result.refused, /^the ground is water; room for a farm: /u);
});

test("a refusal made for others' claim or area keeps today's words, and so does the ground refusal after it", async () => {
  const { context, answer, water } = land();
  assert.deepEqual(await findPlot(context, "farm", {}, answer({ refused: "Tom holds it", byOthers: true })), { refused: "Tom holds it" });
  assert.deepEqual(await findPlot(context, "farm", {}, water), { refused: WATER });
});

test("a refusal for others' claim from a stopped step, which holds no place, keeps its own words", async () => {
  const { context } = land();
  const stop = new AbortController();
  const stopped = async () => {
    stop.abort();
    return { refused: "Tom holds it", byOthers: true as const };
  };
  assert.deepEqual(await findPlot({ ...context, signal: stop.signal }, "farm", {}, stopped), { refused: "Tom holds it" });
});

type Rig = ReturnType<typeof land>;

/** Holds every spot of `kind` beside the land: its room line is then empty. */
async function holdEverySpot({ landSurvey, plots, rows }: Rig, kind: "farm" | "pen"): Promise<void> {
  for (const place of plotPlaces(kind, await plots(), await rows(), ORIGIN, "self")) {
    for (const spot of place.spots) landSurvey.hold(kind, await plots(), spot);
  }
}

const OWN_WORDS: readonly (readonly [string, string, (rig: Rig) => ReturnType<typeof findPlot>])[] = [
  ["a step that names no next step (short) keeps the head alone", WATER, ({ context, water }) => findPlot(context, "farm", {}, water, true)],
  ["a pen keeps its own words, though every place is held", WATER, async (rig) => {
    await rig.landSurvey.judge("pen", rig.runtime, await rig.plots(), await rig.rows(), ORIGIN, "self");
    await holdEverySpot(rig, "pen");
    return findPlot(rig.context, "pen", {}, rig.water);
  }],
  ["a ground check that judged nothing keeps its own words", "claimed", ({ context, answer }) => findPlot(context, "farm", {}, answer({ refused: "claimed", groundUnjudged: true }))],
  ["a land the survey never judged keeps today's words, though every place is held", WATER, async (rig) => {
    rig.runtime.surfaceIn = async () => { throw new Error("view_blocks timed out"); };
    await holdEverySpot(rig, "farm");
    return findPlot(rig.context, "farm", {}, rig.water);
  }],
];

for (const [name, words, run] of OWN_WORDS) {
  test(name, async () => {
    assert.deepEqual(await run(land()), { refused: words });
  });
}

test("a land with no place at all keeps today's words and what is in the way", async () => {
  const { context, runtime, water } = land();
  runtime.areas.push({ regionId: 90, label: "Tom's", owner: "Tom", min: { x: -60, y: 0, z: -60 }, max: { x: 60, y: 100, z: 60 }, dimension: DIM });
  const result = await findPlot(context, "farm", {}, water, false, () => "; in the way");
  assert.deepEqual(result, { refused: "no room for a farm touching your land: build a house on open ground, a farm goes beside its land, then send this again there; in the way" });
});

test("another's area over part of the places: the farm is not told that each was judged", async () => {
  const { context, runtime, water } = land();
  runtime.areas.push({ regionId: 90, label: "Tom's", owner: "Tom", min: { x: 8, y: 0, z: -60 }, max: { x: 60, y: 100, z: 60 }, dimension: DIM });
  assert.deepEqual(await findPlot(context, "farm", {}, water), { refused: WATER });
  assert.deepEqual(await findPlot(context, "farm", { beside: "home", side: "east" }, water), { refused: "no room for a farm east of your home" });
});

test("a hold for others counts while it lasts, on its kind and land, and a later ground hold on the place keeps it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { landSurvey, plots } = land();
  const own = await plots();
  const spot = { x: 17, y: 64, z: -10 };
  landSurvey.hold("pen", own, spot, true);
  assert.equal(landSurvey.heldForOther("farm", own), false, "a pen's hold is not a farm's");
  landSurvey.hold("farm", own, spot, true);
  assert.equal(landSurvey.heldForOther("farm", own), true);
  assert.equal(landSurvey.heldForOther("farm", own.map((plot) => ({ ...plot, regionId: plot.regionId + 100 }))), false, "another land");
  landSurvey.hold("farm", own, spot);
  assert.equal(landSurvey.heldForOther("farm", own), true, "the ground refusal of a held place does not clear who else refused it");
  await clock.advance(REFUSAL_HOLD_MS - 1, REFUSAL_HOLD_MS);
  assert.equal(landSurvey.heldForOther("farm", own), true);
  await clock.advance(1);
  assert.equal(landSurvey.heldForOther("farm", own), false);
});

test("a hold for others that ran out leaves the text to the ground again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { context, answer, water } = land();
  await findPlot(context, "farm", {}, answer({ refused: "Tom holds it", byOthers: true }));
  await clock.advance(REFUSAL_HOLD_MS, REFUSAL_HOLD_MS);
  assert.deepEqual(await findPlot(context, "farm", {}, water), { refused: NO_GROUND });
});

/** One farm step by the bot "self". */
const farmStep = (context: SkillContext, place: { readonly beside?: string; readonly side?: "east" } = {}) => runStep({ skill: "farm", crop: "wheat_seeds", size: 5, ...place }, context);

test("a farm step on stone says there is no ground", async () => {
  const { context } = land();
  assert.deepEqual(await farmStep(context), { status: "failed", detail: NO_GROUND });
});

/** All of the ground around the home. */
const EVERYWHERE = { min: { x: -60, y: 0, z: -60 }, max: { x: 60, y: 120, z: 60 } };

test("a farm step kept off every plot by a sign claim names its owner, never that the ground is bad", async () => {
  const claim = { ...EVERYWHERE, owner: "Tom", kind: "area", pending: false, dimension: DIM, sign: { x: -61, y: 65, z: -60 }, lines: ["Tom", "", "", ""] } as const;
  const { context } = land();
  const result = await farmStep({ ...context, claims: [claim] });
  assert.match(result.status === "failed" ? result.detail : "", /^no plot within 16 blocks .*is clear of a place claimed by a sign \("Tom", /u);
});

test("a farm step kept off every plot by another bot's area names the bot, never that the ground is bad", async () => {
  const { context, runtime } = land();
  runtime.peers = [{ ...EVERYWHERE, regionId: -1, holder: "Bruno", owner: "Bruno", label: "bruno's field" }];
  const result = await farmStep(context);
  assert.match(result.status === "failed" ? result.detail : "", /^no plot within 16 blocks .*"bruno's field" of another bot/u);
});

test("a farm step after a levelling the ground refused for a platform in the air keeps today's words", async () => {
  const { context, runtime, landSurvey, plots, rows } = land({ stone: false });
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.dropSources = { wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }] };
  const own = await plots();
  await landSurvey.judge("farm", runtime, own, await rows(), ORIGIN, "self");
  const east = landSurvey.spotOf("farm", { beside: own[0]!, side: "east" })!.spot;
  // The ground under the judged spot is gone since it was counted.
  fill(runtime, { x: east.x - 4, y: 30, z: east.z - 4 }, { x: east.x + 4, y: 63, z: east.z + 4 }, "air");
  const floating = await farmStep(context, { beside: "home", side: "east" });
  assert.match(floating.status === "failed" ? floating.detail : "", /platform in the air/u);
  fill(runtime, { x: -48, y: 63, z: -48 }, { x: 48, y: 63, z: 48 }, "stone");
  landSurvey.invalidate();
  const next = await farmStep(context);
  assert.match(next.status === "failed" ? next.detail : "", /^no ground to farm within 16 blocks around y 63: the plot there is 25 stone; /u);
});
