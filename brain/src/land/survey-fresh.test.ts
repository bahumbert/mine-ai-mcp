// The survey kept fresh and the refusal hold (w2 Task 4b-3): what makes a land's counts stale, what a judge may keep, and
// which places a refusal hides for a while.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { REFUSAL_HOLD_MS } from "../farming/site.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { Step } from "../actions.ts";
import { FakeRuntime } from "../testing.ts";
import { plotPlaces } from "./places.ts";
import { landNear, ownPlots, type Plot, type PlotSide } from "./plots.ts";
import { LAND_COUNTS, LAND_JUDGE_MAX_MS, LAND_SURVEY_MS, LandSurvey } from "./survey.ts";

const DIM = "minecraft:overworld";
const ORIGIN: Position = { x: 0, y: 64, z: 0 };
/** The spot on the home's east face, at the height a farm's water has there. */
const EAST_SPOT: Position = { x: 17, y: 63, z: 0 };

/** A lone home (and `pens`), a survey of it, and a judge of `kind` on the land as the store holds it now. */
async function homeLand(pens: readonly Position[] = [], log: (line: string) => void = () => {}) {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, pens });
  const survey = new LandSurvey(log);
  const read = async () => {
    const areas: readonly ProtectedArea[] = await runtime.protectedRegions();
    const land: readonly Plot[] = landNear(ownPlots(areas, "self", DIM), ORIGIN);
    return { areas, land };
  };
  const judge = async (kind: "farm" | "pen" = "farm", signal?: AbortSignal) => {
    const { areas, land } = await read();
    await survey.judge(kind, runtime, land, areas, ORIGIN, "self", { ...(signal !== undefined && { signal }) });
  };
  const { land } = await read();
  return { runtime, survey, judge, read, land, landId: land[0]!.landId };
}

const sides = (survey: LandSurvey, landId: number, kind: "farm" | "pen" = "farm") => survey.work(kind, landId).map((row) => `${row.side} of ${row.beside.kind}`);

test("counts are kept at 29 min 59 s and counted again at 30 min", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, survey, judge, landId } = await homeLand();
  await judge();
  await clock.advance(LAND_SURVEY_MS - 1000, LAND_SURVEY_MS);
  assert.equal(survey.isStale("farm", landId), false);
  await clock.advance(1000);
  assert.equal(survey.isStale("farm", landId), true);
  assert.equal(survey.judged("farm", EAST_SPOT), false);
  const before = runtime.viewReads.box;
  await judge();
  assert.equal(runtime.viewReads.box - before, LAND_COUNTS);
  assert.equal(survey.isStale("farm", landId), false);
});

test("a build ending 13 blocks outside the land's box makes it stale, 14 does not", async () => {
  const { survey, judge, landId } = await homeLand();
  await judge();
  const build: Step = { skill: "build", structure: "house", size: "small" };
  survey.stepEnded(build, { x: 24, y: 64, z: 0 }, false);
  assert.equal(survey.isStale("farm", landId), false);
  survey.stepEnded(build, { x: 0, y: 64, z: -24 }, false);
  assert.equal(survey.isStale("farm", landId), false);
  survey.stepEnded(build, { x: 23, y: 64, z: 23 }, false);
  assert.equal(survey.isStale("farm", landId), true);
});

test("a pen step that moves no ground (bring, cull, release) keeps the counts; a pen build makes them stale (plan 2026-12-22-level6-d-fixes-brain Task B6)", async () => {
  const { survey, judge, landId } = await homeLand();
  await judge();
  survey.stepEnded({ skill: "pen", do: "bring", animal: "cow" }, ORIGIN, false);
  survey.stepEnded({ skill: "pen", do: "cull", animal: "cow", keep: 2 }, ORIGIN, false);
  survey.stepEnded({ skill: "pen", do: "release" }, ORIGIN, false);
  assert.equal(survey.isStale("farm", landId), false, "bring, cull and release move no ground");
  survey.stepEnded({ skill: "pen", do: "build", size: 9 }, ORIGIN, false);
  assert.equal(survey.isStale("farm", landId), true, "a pen build moves ground");
});

test("a place whose count threw is still listed unread: nothing refused it (plan 2026-12-22-level6-d-fixes-brain Task B6)", async () => {
  const { runtime, survey, judge, landId } = await homeLand();
  runtime.blocksIn = async () => {
    throw new Error("view_blocks timed out");
  };
  await judge();
  const rows = survey.work("farm", landId);
  assert.ok(rows.length > 0 && rows.every((row) => "unread" in row), JSON.stringify(rows));
});

test("a tend of a known farm and a step that moves no ground keep the counts; a new farm does not", async () => {
  const { survey, judge, landId } = await homeLand();
  await judge();
  survey.stepEnded({ skill: "farm" }, ORIGIN, true);
  survey.stepEnded({ skill: "collect_block", block: "stone", count: 1 }, ORIGIN, false);
  assert.equal(survey.isStale("farm", landId), false);
  survey.stepEnded({ skill: "farm" }, ORIGIN, false);
  assert.equal(survey.isStale("farm", landId), true);
});

test("a count made before the ground changed is not judged, and work() keeps the last values", async () => {
  const { survey, judge, landId } = await homeLand();
  await judge();
  assert.equal(survey.judged("farm", EAST_SPOT), true);
  survey.stepEnded({ skill: "level_area", radius: 5 }, ORIGIN, false);
  assert.equal(survey.judged("farm", EAST_SPOT), false);
  assert.ok(sides(survey, landId).includes("east of home"));
});

test("a plot added during a judge: its results are not kept", async () => {
  const { runtime, survey, judge, landId } = await homeLand();
  const read = runtime.surfaceIn.bind(runtime);
  runtime.surfaceIn = async (min, max) => {
    survey.invalidate();
    return read(min, max);
  };
  await judge();
  assert.deepEqual(survey.work("farm", landId), []);
  assert.equal(survey.isStale("farm", landId), true);
});

test("a judged spot a new plot now covers is left out of work() with the places as they are now", async () => {
  const { runtime, survey, judge, read, landId } = await homeLand();
  await judge();
  await runtime.protectPlot({ kind: "pen", centre: { x: 18, y: 64, z: 0 }, label: "pen", reason: "Keep my pen." });
  const { areas, land } = await read();
  const places = plotPlaces("farm", land, areas, ORIGIN, "self");
  assert.ok(sides(survey, landId).includes("east of home"));
  assert.ok(!survey.work("farm", landId, places).some((row) => row.side === "east" && row.beside.kind === "home"));
});

test("a failed read ends the judge, is logged once per streak, and the next judge runs", async () => {
  const lines: string[] = [];
  const { runtime, survey, judge, landId } = await homeLand([], (line) => lines.push(line));
  const read = runtime.surfaceIn.bind(runtime);
  const fail = async () => { throw new Error("view_blocks timed out"); };
  runtime.surfaceIn = fail;
  await judge();
  await judge();
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /view_blocks timed out/u);
  assert.equal(survey.isStale("farm", landId), true);
  runtime.surfaceIn = read;
  await judge();
  assert.ok(survey.work("farm", landId).length > 0);
  survey.invalidate();
  runtime.surfaceIn = fail;
  await judge();
  assert.equal(lines.length, 2);
});

test("two judges of the same land share one run", async () => {
  const { runtime, judge } = await homeLand();
  await Promise.all([judge(), judge()]);
  assert.equal(runtime.viewReads.surface, 1);
  assert.equal(runtime.viewReads.box, LAND_COUNTS);
});

test("a judge older than 60 s is dropped: another starts, and the old one's late answer is not kept", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, survey, judge, landId } = await homeLand();
  const read = runtime.surfaceIn.bind(runtime);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  runtime.surfaceIn = async () => {
    await held;
    return new Map();
  };
  const old = judge();
  await clock.advance(LAND_JUDGE_MAX_MS, LAND_JUDGE_MAX_MS);
  runtime.surfaceIn = read;
  await judge();
  release();
  await old;
  assert.ok(survey.work("farm", landId).some((row) => "spot" in row));
});

test("an aborted judge makes no further count and stays stale", async () => {
  const { runtime, survey, judge, landId } = await homeLand();
  const stop = new AbortController();
  const read = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => {
    stop.abort();
    return read(min, max);
  };
  await judge("farm", stop.signal);
  assert.equal(runtime.viewReads.box, 1);
  assert.equal(survey.isStale("farm", landId), true);
});

test("at a second house, work() is empty before the re-judge and that land's after it", async () => {
  const { runtime, survey, judge, landId } = await homeLand();
  await judge();
  const second: Position = { x: 200, y: 64, z: 0 };
  runtime.seedLand({ home: second });
  const areas = await runtime.protectedRegions();
  const land = landNear(ownPlots(areas, "self", DIM), second);
  const secondId = land[0]!.landId;
  assert.notEqual(secondId, landId);
  assert.deepEqual(survey.work("farm", secondId), []);
  assert.equal(survey.isStale("farm", secondId), true);
  await survey.judge("farm", runtime, land, areas, second, "self");
  assert.ok(survey.work("farm", secondId).every((row) => row.beside.landId === secondId));
  assert.ok(survey.work("farm", secondId).length > 0);
});

test("a released plot's places leave work() at once, and its holds are dropped", async () => {
  const pen: Position = { x: 18, y: 64, z: 3 };
  const { survey, judge, land, landId } = await homeLand([pen]);
  await judge();
  const penPlot = land[1]!;
  survey.hold("farm", land, { x: 32, y: 63, z: 0 });
  assert.ok(!sides(survey, landId).includes("east of pen"));
  survey.invalidate(penPlot.regionId);
  assert.ok(sides(survey, landId).every((side) => !side.endsWith("of pen")));
  await judge();
  // The same region id again (the store may reuse one): not held.
  assert.ok(sides(survey, landId).includes("east of pen"));
});

test("a held place is out of work() for REFUSAL_HOLD_MS, and back after it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { survey, judge, land, landId } = await homeLand();
  await judge();
  survey.hold("farm", land, EAST_SPOT);
  assert.ok(!sides(survey, landId).includes("east of home"));
  assert.notEqual(survey.spotOf("farm", { beside: land[0]!, side: "east" }), null, "named, it is still tried");
  await clock.advance(REFUSAL_HOLD_MS - 1000, REFUSAL_HOLD_MS);
  assert.ok(!sides(survey, landId).includes("east of home"));
  await clock.advance(1000);
  assert.ok(sides(survey, landId).includes("east of home"));
  // A build that stands clears its hold at once.
  survey.hold("farm", land, EAST_SPOT);
  survey.clearHold("farm", land, EAST_SPOT);
  assert.ok(sides(survey, landId).includes("east of home"));
});

test("a hold on one place leaves the other directions and the pen's same place", async () => {
  const { survey, judge, land, landId } = await homeLand();
  await judge("farm");
  await judge("pen");
  const before = sides(survey, landId).length;
  survey.hold("farm", land, EAST_SPOT);
  assert.equal(sides(survey, landId).length, before - 1);
  const held: PlotSide = "east";
  assert.ok(survey.work("pen", landId).some((row) => row.side === held));
});

test("a joined judge ends when its own signal aborts, while the judge it joined is still held", async () => {
  const { runtime, survey, read } = await homeLand();
  const { areas, land } = await read();
  const surfaceIn = runtime.surfaceIn.bind(runtime);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  runtime.surfaceIn = async (min, max) => {
    await held;
    return surfaceIn(min, max);
  };
  const first = survey.judge("farm", runtime, land, areas, ORIGIN, "self");
  const stop = new AbortController();
  let joinedDone = false;
  const joined = survey.judge("farm", runtime, land, areas, ORIGIN, "self", { signal: stop.signal }).then(() => { joinedDone = true; });
  stop.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(joinedDone, true, "the joiner's own abort ends it at once");
  assert.equal(getEventListeners(stop.signal, "abort").length, 0);
  release();
  await Promise.all([first, joined]);
});

test("a joined judge that completes leaves no listener on its signal (plan 2026-12-21-land-plots-w2 Task 13)", async () => {
  const { runtime, survey, read } = await homeLand();
  const { areas, land } = await read();
  const first = survey.judge("farm", runtime, land, areas, ORIGIN, "self");
  const stop = new AbortController();
  const joined = survey.judge("farm", runtime, land, areas, ORIGIN, "self", { signal: stop.signal });
  assert.equal(getEventListeners(stop.signal, "abort").length, 1, "the joiner waits on its own signal too");
  await Promise.all([first, joined]);
  assert.equal(getEventListeners(stop.signal, "abort").length, 0);
});

test("a count that throws drops that spot only: the other places are still counted and the survey knows the land", async () => {
  const { runtime, survey, read, landId } = await homeLand();
  const { areas, land } = await read();
  const blocksIn = runtime.blocksIn.bind(runtime);
  let counts = 0;
  runtime.blocksIn = async (min, max) => {
    counts += 1;
    if (counts === 1) throw new Error("view_blocks timed out");
    return blocksIn(min, max);
  };
  await survey.judge("farm", runtime, land, areas, ORIGIN, "self");
  assert.ok(counts > 1, "the judge goes on after the failed count");
  assert.equal(survey.knows("farm", landId), true);
  assert.ok(sides(survey, landId).length > 0, "the places that counted are in work()");
});

test("a count that throws every time leaves the land stale, and the failure is logged once", async () => {
  const lines: string[] = [];
  const { runtime, survey, judge, landId } = await homeLand([], (line) => lines.push(line));
  runtime.blocksIn = async () => {
    throw new Error("view_blocks timed out");
  };
  await judge();
  assert.equal(survey.isStale("farm", landId), true, "nothing counted: the next work call judges it again");
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /view_blocks timed out/u);
});

test("spots whose count threw are counted again by a later judge (plan 2026-12-21-land-plots-w2 Task 13)", async () => {
  const { runtime, survey, judge, landId } = await homeLand();
  const blocksIn = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async () => {
    throw new Error("view_blocks timed out");
  };
  // Enough failing judges to try every spot of the lone home's places.
  for (let call = 0; call < 20; call += 1) await judge();
  assert.equal(survey.isStale("farm", landId), true, "still nothing counted: judged again");
  runtime.blocksIn = blocksIn;
  await judge();
  assert.ok(survey.work("farm", landId).some((row) => "work" in row), "counted once the reads answer");
});
