// Tests of the brain's read of its own protected rows before each decision: a row the runtime wrote or dropped reaches the list the models and skills read; a failed read keeps the last list.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Agent } from "../agent.ts";
import { TillFacts } from "../farming/site.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { offersOf, RoomSurvey } from "../land/room-survey.ts";
import { LandSurvey } from "../land/survey.ts";
import type { GoalInput } from "../mind.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { surveyFor } from "../building/site-survey.ts";
import { searchShelter } from "../shelter/dig-in.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { markNeighbours } from "../village/neighbour-mark.ts";
import { others } from "./agent-fixtures.test.ts";
import { AgentMemory } from "./agent-memory.ts";
import { AreaRefresh } from "./area-refresh.ts";
import { pickOwnObjective } from "./own-objective.ts";

const DIM = "minecraft:overworld";
const ORIGIN: Position = { x: 0, y: 64, z: 0 };

/** One of the bot's own rows, as the runtime's read answers it. */
function row(regionId: number, extra: Partial<ProtectedArea> = {}): ProtectedArea {
  return { regionId, label: "Ayla's plot", owner: "Ayla", min: { x: 0, y: 60, z: 0 }, max: { x: 8, y: 70, z: 8 }, dimension: "minecraft:overworld", ...extra };
}

test("a row written, dropped or turned into a village row reaches the caller's list, and only a change is reported", async () => {
  const cases: ReadonlyArray<readonly [string, ProtectedArea[], ProtectedArea[]]> = [
    ["written", [], [row(1)]],
    ["dropped", [row(1), row(2)], [row(2)]],
    ["turned into a village row", [row(1)], [row(1, { village: true })]],
  ];
  for (const [name, before, after] of cases) {
    const runtime = new FakeRuntime();
    let changes = 0;
    const refresh = new AreaRefresh(() => undefined, () => { changes += 1; });
    const areas = [...before];
    runtime.areas = [...after];
    await refresh.refresh(runtime, areas);
    assert.deepEqual(areas, after, `a row ${name}: the list the bot holds says so`);
    assert.equal(changes, 1, `a row ${name}: one change is reported`);
    await refresh.refresh(runtime, areas);
    assert.equal(changes, 1, `a row ${name}: a read that says the same reports no change`);
  }
});

test("a failed or cut-short read keeps the last list and logs once until a read works again", async () => {
  const failures: ReadonlyArray<readonly [string, FakeRuntime["readProtectedRegions"]]> = [
    ["failed", async () => { throw new Error("database is locked"); }],
    ["cut-short", async () => ({ values: [], complete: false })],
  ];
  for (const [name, failing] of failures) {
    const runtime = new FakeRuntime();
    const logs: string[] = [];
    const refresh = new AreaRefresh((line) => logs.push(line), () => undefined);
    const areas: ProtectedArea[] = [];
    runtime.areas = [row(1)];
    await refresh.refresh(runtime, areas);
    const read = runtime.readProtectedRegions.bind(runtime);
    runtime.readProtectedRegions = failing;
    runtime.areas = [];
    await refresh.refresh(runtime, areas);
    await refresh.refresh(runtime, areas);
    assert.deepEqual(areas, [row(1)], `two ${name} reads keep the row the bot knew`);
    assert.equal(logs.length, 1, `two ${name} reads over two decisions log one line`);
    runtime.readProtectedRegions = read;
    await refresh.refresh(runtime, areas);
    assert.deepEqual(areas, [], `after a ${name} read, one that works replaces the list`);
    runtime.readProtectedRegions = failing;
    await refresh.refresh(runtime, areas);
    assert.equal(logs.length, 2, `a ${name} read after a good one is logged again`);
  }
});

test("rows the bot holds with a neighbour's mark read the same from the runtime: no change is reported", async () => {
  const runtime = new FakeRuntime();
  const isTester = (owner: string): boolean => owner === "Tester";
  runtime.setNeighbourRule?.(isTester);
  runtime.areas = [row(1), row(2, { owner: "Tester", village: true })];
  let changes = 0;
  const refresh = new AreaRefresh(() => undefined, () => { changes += 1; });
  const areas = markNeighbours(runtime.areas, isTester); // as the village part re-marks the list held
  await refresh.refresh(runtime, areas);
  await refresh.refresh(runtime, areas);
  assert.equal(changes, 0);
  assert.equal(areas[1]?.neighbour, true);
});

/** The bot's memory over the fake runtime, the bot named as the fake's own rows are; `onAreasChanged` is the land survey's drop. */
function memoryOver(runtime: FakeRuntime, onAreasChanged: () => void = () => undefined): AgentMemory {
  return new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING), onAreasChanged);
}

test("rows marked in place drop the home survey and the land survey, as a changed read does", () => {
  const runtime = new FakeRuntime();
  let changes = 0;
  const memory = memoryOver(runtime, () => { changes += 1; });
  const held = surveyFor(runtime, () => undefined);
  memory.areaRefresh.changed(runtime);
  assert.notEqual(surveyFor(runtime, () => undefined), held);
  assert.equal(changes, 1);
});

test("a row the runtime writes is in the next prompt and in the shelter search; a row it drops is in neither, and the next shelter spot is outside the row", async () => {
  const runtime = new FakeRuntime();
  let changes = 0;
  const memory = memoryOver(runtime, () => { changes += 1; });
  const snapshot = await runtime.status();
  const before = await searchShelter(runtime, snapshot, memory.areas);
  const spot = before.spots[0];
  assert.ok(spot !== undefined, "a spot is found on open ground");
  runtime.areas = [row(7, { min: { x: spot.x, y: spot.y - 5, z: spot.z }, max: { x: spot.x, y: spot.y + 3, z: spot.z } })];
  await memory.refreshClaims(snapshot);
  assert.ok((await memory.areasToShow(snapshot)).some((area) => area.regionId === 7), "the next prompt shows the row");
  assert.equal(changes, 1, "the land survey is dropped once for the new row");
  const next = (await searchShelter(runtime, snapshot, memory.areas)).spots[0];
  assert.ok(next !== undefined && (next.x !== spot.x || next.z !== spot.z), "the next shelter spot is outside the row");
  runtime.areas = [];
  await memory.refreshClaims(snapshot);
  assert.deepEqual(await memory.areasToShow(snapshot), [], "a dropped row is in no prompt");
  assert.equal(changes, 2, "and the drop drops the land survey too");
  assert.deepEqual(await searchShelter(runtime, snapshot, memory.areas), before, "and in no shelter search");
});

test("an unchanged read of the rows keeps the home survey; a row the runtime writes closes the home site it covers: that goal prompt no longer names the site", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  // The survey's sites read answers one site 20 blocks south of the bot (x=56 y=70 z=37); its room read is the bot's chunk.
  let siteReads = 0;
  runtime.queryBotData = async (sql) => {
    if (!sql.includes("ORDER BY")) return [[2, 5]];
    siteReads += 1;
    return [[3, 2, 70, 1, 0, 4, 5, 6]];
  };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 56, y: 70, z: 17 } };
  const asked: GoalInput[] = [];
  const mind = scriptedMind().mind;
  mind.chooseObjective = async (input) => { asked.push(input); return { text: "next", purpose: null }; };
  const persona = testPersona({ goal: "live well", settings: { ...testPersona().settings, goalCallsPerMinute: Number.MAX_SAFE_INTEGER } });
  const agent = new Agent({ runtime, mind, persona, otherAgents: others(), log: () => undefined });
  const goalHints = async (): Promise<string> => {
    agent["stack"].splice(0);
    await clock.settle(pickOwnObjective(agent["ownObjective"]), 10_000);
    return (asked.at(-1)?.opportunities ?? []).map((opportunity) => opportunity.text).join("\n");
  };
  assert.match(await goalHints(), /x=56 y=70 z=37/u, "the site is named before the row");
  const surveyed = siteReads;
  await goalHints();
  assert.equal(siteReads, surveyed, "a read that says the same keeps the survey: no site is read again");
  runtime.areas = [row(9, { min: { x: 50, y: 60, z: 30 }, max: { x: 62, y: 80, z: 44 } })];
  const text = await goalHints();
  assert.equal(asked.length, 3, "each goal call was made");
  assert.match(text, /you have no house of your own yet/u, "the home hint still fires");
  assert.doesNotMatch(text, /x=56 y=70 z=37/u, "the site the row covers is not named in that same goal prompt");
});

/** The room line of a farm offer at `at` from the bot's own list, judged as a work call judges it. */
async function roomLine(runtime: FakeRuntime, memory: AgentMemory, home: { readonly dimension: string; readonly door: Position }, at: Position): Promise<string | undefined> {
  const survey = new LandSurvey();
  const rooms = new RoomSurvey({ survey, runtime, self: testPersona().username, soil: new TillFacts(), signal: () => new AbortController().signal, log: () => undefined });
  const offers = offersOf(at, DIM, home, { farm: true, pen: false });
  rooms.startJudges(offers, DIM, at);
  do await flush(); while (survey.busy("farm"));
  return rooms.room(offers, memory.areas, DIM, at);
}

test("a member's row read again still blocks its side of the room line once it is a village row", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, owner: testPersona().username });
  // A home plot is 21 blocks wide (half 10): this one's box touches the bot's on x, so its row blocks the east side.
  runtime.seedLand({ home: { x: 21, y: 64, z: 0 }, owner: "Tom" });
  const memory = memoryOver(runtime);
  const home = { dimension: DIM, door: ORIGIN };
  await memory.refreshClaims(await runtime.status());
  const plain = await roomLine(runtime, memory, home, ORIGIN);
  assert.match(plain ?? "no room", /^room for a farm: /u, "the own land is named before the turn");
  assert.doesNotMatch(plain ?? "", /(?:^|[\s:,])east of your home/u, "Tom's row, read by the refresh, blocks the east side");
  runtime.areas = runtime.areas.map((area) => (area.owner === "Tom" ? { ...area, village: true } : area));
  await memory.refreshClaims(await runtime.status());
  assert.equal(await roomLine(runtime, memory, home, ORIGIN), plain, "the village turn does not reopen the side in the room line");
});

test("a row a skill stores while a read is out is kept: a read that began before the write does not drop it, and the next read keeps it too", async () => {
  const runtime = new FakeRuntime();
  const refresh = new AreaRefresh(() => undefined, () => undefined);
  const areas: ProtectedArea[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const read = runtime.readProtectedRegions.bind(runtime);
  runtime.readProtectedRegions = async () => { const answer = await read(); await gate; return answer; };
  const pending = refresh.refresh(runtime, areas);
  // The skill's write is acknowledged and the bot notes the row while the read still answers the old rows.
  runtime.areas = [row(3)];
  areas.push(row(3));
  release();
  await pending;
  assert.deepEqual(areas, [row(3)], "the noted row is not dropped by the read that began before it");
  runtime.readProtectedRegions = read;
  await refresh.refresh(runtime, areas);
  assert.deepEqual(areas, [row(3)], "the next read finds the same rows");
});
