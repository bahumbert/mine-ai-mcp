// Which kinds the work prompt is offered a room for (plan 2026-12-21-land-plots-w2 Task 13): a farm where a farm is offered,
// a pen from the home's door in the home's dimension and only where a pen is offered; the survey's wiring (a step's end tends
// a farm only from its reach, which rows and land a judge takes, and which lands the work call leaves for a while).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Step } from "../actions.ts";
import { TillFacts } from "../farming/site.ts";
import type { KnownFarm } from "../memory.ts";
import { FakeRuntime } from "../testing.ts";
import { landNear, ownPlots } from "./plots.ts";
import { offersOf, RoomSurvey, type RoomHost } from "./room-survey.ts";
import { LAND_JUDGE_MAX_MS, LandSurvey } from "./survey.ts";

const DIM = "minecraft:overworld";
const POSITION = { x: 100, y: 64, z: -40 };
const ORIGIN = { x: 0, y: 64, z: 0 };
const HOME = { dimension: DIM, door: { x: 3, y: 64, z: 7 } };
const FARM: KnownFarm = { crop: "wheat_seeds", size: 9, centre: ORIGIN, madeAt: "", tendedAt: "", state: { planted: 9, ripe: 0, empty: 0 } };
const TEND: Step = { skill: "farm", size: 9 };

test("a farm is offered where a farm is offered; a pen only where a pen is offered, from a home in this dimension", () => {
  assert.deepEqual(offersOf(POSITION, DIM, HOME, { farm: true, pen: true }), [
    { kind: "farm", at: POSITION, home: HOME },
    { kind: "pen", at: HOME.door, home: HOME },
  ]);
  assert.deepEqual(offersOf(POSITION, DIM, HOME, { farm: false, pen: true }), [{ kind: "pen", at: HOME.door, home: HOME }], "no farm offered: no farm offer");
  assert.deepEqual(offersOf(POSITION, "minecraft:the_nether", HOME, { farm: true, pen: true }), [{ kind: "farm", at: POSITION, home: HOME }], "another dimension: no pen offer");
  assert.deepEqual(offersOf(POSITION, DIM, null, { farm: true, pen: true }), [{ kind: "farm", at: POSITION, home: null }], "no home: no pen offer");
  assert.deepEqual(offersOf(POSITION, DIM, HOME, { farm: true, pen: false }), [{ kind: "farm", at: POSITION, home: HOME }], "no pen offered (a situation, or a persona without pens): no pen offer");
  assert.deepEqual(offersOf(POSITION, DIM, null, { farm: false, pen: false }), [], "nothing offered: no offer");
});

function hostOf(runtime: FakeRuntime, survey: LandSurvey): RoomHost {
  return { survey, runtime, self: "self", soil: new TillFacts(), signal: () => new AbortController().signal, log: () => {} };
}

/** A home at the origin, judged once: a farm is counted on its east face. */
async function judgedHome() {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  const survey = new LandSurvey();
  const areas = await runtime.protectedRegions();
  const land = landNear(ownPlots(areas, "self", DIM), ORIGIN);
  await survey.judge("farm", runtime, land, areas, ORIGIN, "self");
  return { runtime, survey, landId: land[0]!.landId };
}

test("a farm step tends a known farm, so its counts stay, only from within FARM_RANGE in its dimension and with no beside", async () => {
  const at = (x: number) => ({ position: { x, y: 64, z: 0 }, dimension: DIM });
  const keeps = async (step: Step, start: ReturnType<typeof at>, farm: KnownFarm) => {
    const { runtime, survey, landId } = await judgedHome();
    new RoomSurvey(hostOf(runtime, survey)).stepEnded(step, start, start.position, [farm]);
    return survey.isStale("farm", landId) === false;
  };
  assert.equal(await keeps(TEND, at(8), FARM), true, "exactly 8 blocks from the farm: a tend");
  assert.equal(await keeps(TEND, at(9), FARM), false, "9 blocks: a new farm, the counts go");
  assert.equal(await keeps({ skill: "farm", size: 9, beside: "home" }, at(0), FARM), false, "a farm beside a place is not a tend");
  assert.equal(await keeps(TEND, at(0), { ...FARM, dimension: "minecraft:the_nether" }), false, "a farm in another dimension is not tended");
});

/** A land a judge gets nothing from, so its counts stay stale: what makes it so. */
const CAME_TO_NOTHING: readonly { readonly name: string; readonly arrange: (runtime: FakeRuntime) => void }[] = [
  { name: "its ground is not loaded", arrange: (runtime) => { for (let x = -40; x <= 40; x += 1) for (let z = -40; z <= 40; z += 1) runtime.unloadedCells.add(`${x},63,${z}`); } },
  { name: "every count fails", arrange: (runtime) => { runtime.blocksIn = async () => { throw new Error("view_blocks timed out"); }; } },
  { name: "the ground read fails", arrange: (runtime) => { runtime.surfaceIn = async () => { throw new Error("view_blocks timed out"); }; } },
];

/** A lone home at the origin and a farm offer there; `call` is one work call's judge, answering the ground reads it made. */
function workCalls(arrange: (runtime: FakeRuntime) => void, signal: () => AbortSignal = () => new AbortController().signal) {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  arrange(runtime);
  const surfaceIn = runtime.surfaceIn.bind(runtime);
  let reads = 0;
  runtime.surfaceIn = (min, max) => {
    reads += 1;
    return surfaceIn(min, max);
  };
  const survey = new LandSurvey();
  const rooms = new RoomSurvey({ ...hostOf(runtime, survey), signal });
  const call = async (at = ORIGIN) => {
    const before = reads;
    rooms.startJudges(offersOf(at, DIM, null, { farm: true, pen: false }), DIM, at);
    await flush();
    return reads - before;
  };
  return { runtime, survey, call };
}

for (const row of CAME_TO_NOTHING) {
  test(`after a judge that came to nothing (${row.name}) the next work calls make none for LAND_JUDGE_MAX_MS; another land's is made at once (plan 2026-12-21-land-plots-w2 Task 13)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { runtime, call } = workCalls(row.arrange);
    assert.equal(await call(), 1, "the first work call judges");
    assert.equal(await call(), 0, "the next one does not");
    await clock.advance(LAND_JUDGE_MAX_MS - 1000, LAND_JUDGE_MAX_MS);
    assert.equal(await call(), 0, "1 s before the limit");
    await clock.advance(1000);
    assert.equal(await call(), 1, "at the limit it judges again");
    const second = { x: 200, y: 64, z: 0 };
    runtime.seedLand({ home: second });
    assert.equal(await call(second), 1, "another land is not held");
  });
}

test("a change of the ground beside a land ends the hold on its judge (plan 2026-12-21-land-plots-w2 Task 13)", async () => {
  const { survey, call } = workCalls(CAME_TO_NOTHING[0]!.arrange);
  assert.equal(await call(), 1);
  survey.stepEnded({ skill: "level_area", radius: 5 }, ORIGIN, false);
  assert.equal(await call(), 1);
});

test("an aborted judge holds nothing: the next work call judges again (plan 2026-12-21-land-plots-w2 Task 13)", async () => {
  let stop = new AbortController();
  const { runtime, call } = workCalls(() => {}, () => stop.signal);
  const blocksIn = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async () => {
    stop.abort();
    throw new Error("The operation was aborted");
  };
  assert.equal(await call(), 1);
  stop = new AbortController();
  runtime.blocksIn = blocksIn;
  assert.equal(await call(), 1);
});

/** One work call's judge of `offers` from `at`, run to its end, and the room text then read. */
async function roomAfterJudge(runtime: FakeRuntime, offers: ReturnType<typeof offersOf>, at = ORIGIN): Promise<string | undefined> {
  const survey = new LandSurvey();
  const rooms = new RoomSurvey(hostOf(runtime, survey));
  rooms.startJudges(offers, DIM, at);
  do await flush(); while (survey.busy("farm") || survey.busy("pen"));
  return rooms.room(offers, await runtime.protectedRegions(), DIM, at);
}

test("a region of another dimension at the same x and z blocks no place (plan 2026-12-21-land-plots-w2 Task 13)", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.areas.push({ regionId: 99, label: "a nether box", owner: "Tom", dimension: "the_nether", min: { x: -60, y: 0, z: -60 }, max: { x: 60, y: 120, z: 60 } });
  assert.match(await roomAfterJudge(runtime, offersOf(ORIGIN, DIM, null, { farm: true, pen: false })) ?? "no room", /^room for a farm: /u);
});

test("a pen's room is of its own home's land: a home with no plot gets no line from another house's land (plan 2026-12-21-land-plots-w2 Task 13)", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  const door = { x: 30, y: 64, z: 0 };
  assert.equal(await roomAfterJudge(runtime, offersOf(door, DIM, { dimension: DIM, door }, { farm: false, pen: true }), door), undefined);
});

test("the room names a land 47 blocks from the bot, not 49 (the reach of the steps, HOME_LIGHT_RANGE 48; plan 2026-12-22-level6-d-fixes-brain Task B6)", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  const survey = new LandSurvey();
  const rooms = new RoomSurvey(hostOf(runtime, survey));
  const offers = offersOf(ORIGIN, DIM, null, { farm: true, pen: false });
  rooms.startJudges(offers, DIM, ORIGIN);
  do await flush(); while (survey.busy("farm"));
  const areas = await runtime.protectedRegions();
  const edge = Math.max(...landNear(ownPlots(areas, "self", DIM), ORIGIN).map((plot) => plot.max.x));
  assert.match(rooms.room(offers, areas, DIM, { x: edge + 47, y: 64, z: 0 }) ?? "no room", /^room for a farm: /u, "47 blocks: named");
  assert.equal(rooms.room(offers, areas, DIM, { x: edge + 49, y: 64, z: 0 }), undefined, "49 blocks: not named");
});

test("a pen's judge is not started while its land is out of reach from where the bot stands", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  const survey = new LandSurvey();
  const rooms = new RoomSurvey(hostOf(runtime, survey));
  const far = { x: 500, y: 64, z: 0 };
  rooms.startJudges(offersOf(far, DIM, { dimension: DIM, door: ORIGIN }, { farm: false, pen: true }), DIM, far);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime.viewReads.box, 0, "no count from 500 blocks away");
  assert.equal(survey.busy("pen"), false);
});
