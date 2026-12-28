// The first farm's words, while the bot keeps no farm and holds no farm plot (plan 2026-12-27-fix-building-places Task 5): a
// `beside` that names nothing is sent back with the bare step alone, and an unknown name's refusal ends with the same words.
// A farm kept or a farm plot with no note keeps today's words.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import { Body } from "../body.ts";
import type { KnownFarm } from "../memory.ts";
import type { WorkInput } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { fill } from "../test-support/fill-box.ts";
import { plotStepNotice } from "./plot-step-notice.ts";
import { findPlot } from "./places.ts";
import { LandSurvey } from "./survey.ts";

const DOOR: Position = { x: 0, y: 64, z: 0 };
const ORIGIN: Position = { x: 0, y: 64, z: 0 };
/** Farm 1 of the land, a farm plot of the bot's own. */
const A: Position = { x: 17, y: 63, z: 0 };
const CARRIED = [
  { name: "stone_hoe", count: 1, families: ["hoe"] },
  { name: "wooden_shovel", count: 1, families: ["shovel"] },
  { name: "wheat_seeds", count: 20 },
  { name: "water_bucket", count: 1 },
  { name: "dirt", count: 32 },
];

const SENT = '{"skill":"farm","crop":"wheat"}';
/** The end a farm step's refusal gets once the bot keeps no farm and holds no farm plot. */
const FINDS = `or send ${SENT} alone, with no "beside" and no "side": the step finds the place itself`;
const NO_FARM_YET = `"farm 1" names nothing on your land, which has: home. You have no farm yet: send ${SENT} alone, with no "beside" and no "side"; the step finds the place, walks there and levels it`;
const NO_GROUND = "no ground for a farm on any place touching your land: each was judged (water, stone or no soil); build a house on open ground, a farm goes beside its land, then send this again there";
const WATER = "the ground is water";

const note = (centre: Position): KnownFarm => ({ crop: "wheat_seeds", size: 3, centre, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } });

/** A work turn at the door: a home plot, a farm plot on each of `plots`, and the farms the bot keeps (none by default). */
function turn(plots: readonly Position[], farms: readonly KnownFarm[] = []): WorkInput {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: DOOR, farms: plots, owner: "Ayla" });
  return {
    persona: testPersona(), objective: { text: "make a wheat farm", requester: "Steve", purpose: null },
    snapshot: { ...runtime.snapshot, position: ORIGIN }, places: [], areas: runtime.areas, steps: [], paused: [], home: null, farms,
  };
}

const farm = (place: Record<string, unknown>): Step => stepSchema.parse({ skill: "farm", crop: "wheat", ...place });

test("a farm step whose beside names nothing, with no farm kept and no farm plot, is sent back the bare step alone", () => {
  assert.deepEqual(plotStepNotice(farm({ beside: "farm 1" }), turn([]))?.message, NO_FARM_YET);
});

test("a farm kept, or a farm plot with no note, keeps today's send-back: no ending", () => {
  // "this plot" names nothing here: the farm plot is named "farm", and "farm 1" is the name of a second one.
  const kept = plotStepNotice(farm({ beside: "this plot" }), turn([A], [note(A)]))?.message ?? "";
  assert.ok(kept.includes('From here, a bare {"skill":"farm","crop":"wheat"}, with no "beside" and no "side"'), kept);
  assert.ok(!kept.includes("You have no farm yet"), kept);
  const unnoted = plotStepNotice(farm({ beside: "this plot" }), turn([A]))?.message ?? "";
  assert.ok(unnoted.includes("From here, a bare"), unnoted);
  assert.ok(!unnoted.includes("You have no farm yet"), unnoted);
  // A farm kept whose plot is gone from the land: the kept note alone keeps today's words.
  const gone = plotStepNotice(farm({ beside: "this plot" }), turn([], [note(A)]))?.message ?? "";
  assert.ok(gone.includes("From here, a bare"), gone);
  assert.ok(!gone.includes("You have no farm yet"), gone);
});

interface Land {
  readonly farms?: readonly Position[];
  readonly stone?: boolean;
}

/** The bot at the door of a home, with farm plots on `farms`; `stone`: the ground all around is stone, so no place is fit and the survey judges it. */
function land({ farms = [], stone = false }: Land = {}) {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: DOOR, farms });
  runtime.snapshot = { ...runtime.snapshot, position: ORIGIN, inventory: CARRIED };
  if (stone) fill(runtime, { x: -48, y: 63, z: -48 }, { x: 48, y: 63, z: 48 }, "stone");
  const landSurvey = new LandSurvey();
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self", landSurvey };
  return { context, runtime };
}

const first = async (spots: readonly Position[]) => ({ centre: spots[0]! });
const water = async () => ({ refused: WATER });

test("an unknown name, no farm kept and no farm plot: the room line, then the step's own words", async () => {
  const { context } = land();
  const result = await findPlot(context, "farm", { beside: "barn" }, water, false, undefined, FINDS);
  assert.ok("refused" in result, JSON.stringify(result));
  assert.ok(result.refused.startsWith('you have no "barn" on this land, only home; room for a farm: '), result.refused);
  assert.ok(result.refused.endsWith(`; ${FINDS}`), result.refused);
});

test("an unknown name where no place is left keeps the ground's text alone, with no ending", async () => {
  const { context } = land({ stone: true });
  assert.deepEqual(await findPlot(context, "farm", { beside: "barn" }, water, false, undefined, FINDS), { refused: NO_GROUND });
});

test("an unknown name with a farm plot of the land holding no note keeps today's words: no ending", async () => {
  const { context } = land({ farms: [A] });
  const result = await findPlot(context, "farm", { beside: "barn" }, first, false, undefined, FINDS);
  assert.ok("refused" in result, JSON.stringify(result));
  assert.ok(result.refused.startsWith('you have no "barn" on this land, only home, farm; '), result.refused);
  assert.ok(!result.refused.includes(FINDS), result.refused);
});

test("a farm step with no farm kept ends its unknown-name refusal with the step's own words; a farm kept does not", async () => {
  const { context } = land();
  const none = await runStep(farm({ beside: "barn" }), { ...context, farms: [], rememberFarm: () => undefined });
  assert.equal(none.status, "failed");
  assert.ok(none.status === "failed" && none.detail.endsWith(`; ${FINDS}`), JSON.stringify(none));
  // A farm kept whose plot is gone from the land: the kept farm alone keeps today's words (the land has no farm plot).
  const { context: kept } = land();
  const withNote = await runStep(farm({ beside: "barn" }), { ...kept, farms: [note(A)], rememberFarm: () => undefined });
  assert.equal(withNote.status, "failed");
  assert.ok(withNote.status === "failed" && !withNote.detail.includes(FINDS), JSON.stringify(withNote));
});

test("an unknown name where another's area leaves no place to walk to ends with the ground's text, not the step's words", async () => {
  const { context, runtime } = land();
  runtime.areas.push({ regionId: 90, label: "Tom's", owner: "Tom", min: { x: -60, y: 0, z: -60 }, max: { x: 60, y: 100, z: 60 } });
  const result = await findPlot(context, "farm", { beside: "barn" }, water, false, undefined, FINDS);
  assert.ok("refused" in result, JSON.stringify(result));
  assert.ok(!result.refused.includes(FINDS), result.refused);
});
