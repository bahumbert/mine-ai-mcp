// The dig shelter's remembered hole: the next action from it, its roof, its floor, its bed pocket and the hole no longer taken.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { digShelterFlow, type ShelterHole } from "./dig-in.ts";
import { CREEPER, detailOf, EXACT_CLIMBED, EXACT_KEPT, failed, intercept, keptShutOf, minutesRig, openColumn, refuseMidAir, rig, sendAgainOf } from "./dig-in-fixtures.test.ts";
import { readMyHole } from "./spot.ts";

// Next action from a remembered hole (plan Task 5a step 2): `dig_shelter minutes 1` walks into its own hole and digs nothing.
// The pocket's cell: none (a plain roofed hole), air (the bed taken back), a white bed (left standing, as `sleep` leaves it).
const REMEMBERED_NEXT_ROWS = [
  { name: "a plain roofed hole", pocket: null },
  { name: "a bed shelter's hole, pocket side open and the bed taken back", pocket: "air" },
  { name: "a bed shelter's hole, bed left standing in its pocket", pocket: "white_bed" },
] as const;
for (const row of REMEMBERED_NEXT_ROWS) {
  test(`${row.name}: dig_shelter minutes 1 digs nothing, then climbs out`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = minutesRig(clock);
    openColumn(r, 0);
    r.runtime.world.set("0,63,0", "dirt");
    if (row.pocket !== null) r.runtime.world.set("1,61,0", row.pocket);
    if (row.pocket === "white_bed") r.runtime.blockTags = { ...r.runtime.blockTags, white_bed: ["beds"] };
    r.moveTo(0.5, 61, 0.5);
    const result = await r.run({ minutes: 1 }, { x: 0, y: 64, z: 0, depth: 3, roofed: true });
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), EXACT_CLIMBED);
    assert.deepEqual(r.calls("dig").map((dig) => dig.y), [63]);
  });
}

/** The remembered hole of the rig's column at full depth (`dig_shelter`'s own record). */
const FULL_HOLE: ShelterHole = { x: 0, y: 64, z: 0, depth: 3, roofed: true };

// A roof that is gone from the world, whatever the record says, is placed again; nothing below the floor is dug.
const OPEN_ROOF_ROWS = [
  { name: "the record says open, no mob", roofed: false, threat: false, digs: [63] },
  { name: "somebody took the roof, a mob at the exit", roofed: true, threat: true, digs: [] },
] as const;
for (const row of OPEN_ROOF_ROWS) {
  test(`an open roof on the remembered hole (${row.name}) is closed first`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = minutesRig(clock);
    openColumn(r, 0);
    r.moveTo(0.5, 61, 0.5);
    if (row.threat) r.runtime.exitAnswer = () => CREEPER;
    const result = await r.run({ minutes: 1 }, { ...FULL_HOLE, roofed: row.roofed });
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(keptShutOf(result), row.threat, detailOf(result));
    assert.equal(r.calls("place").length, 1);
    assert.deepEqual(r.calls("dig").map((dig) => dig.y), row.digs);
  });
}

// An unfinished hole (a stop after one or two digs) is dug on to the full depth and roofed (review 2027-01-02 B1).
for (const depth of [1, 2]) for (const time of ["night", "day"] as const) {
  test(`${time}, unfinished open hole ${depth} deep: dig_shelter again digs it on and closes it`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = time === "day" ? minutesRig(clock) : rig();
    for (let d = 1; d <= depth; d++) r.runtime.world.set(`0,${64 - d},0`, "air");
    refuseMidAir(r);
    r.moveTo(0.5, 64 - depth, 0.5);
    if (time === "night") r.dayIn(3000);
    else r.runtime.exitAnswer = () => CREEPER;
    const remembered = { ...FULL_HOLE, depth, roofed: false };
    const result = await clock.settle(digShelterFlow({ ...r.context, remembered }, time === "day" ? { minutes: 1 } : {}), 60_000, 1);
    assert.equal(keptShutOf(result), time === "day", detailOf(result));
    assert.match(detailOf(result), /roofed with dirt at 0 61 0/u);
    // By night the climb then digs the roof.
    assert.deepEqual(r.calls("dig").map((dig) => dig.y).slice(0, 3 - depth), [63, 62, 61].slice(depth));
    if (time === "day") assert.equal(r.calls("dig").length, 3 - depth);
  });
}

// A bed pocket is beside a hole of full depth only, and never diagonal to it.
const NOT_IN_IT_ROWS = [
  { name: "beside an unfinished hole", depth: 2, position: { x: 1.5, y: 62, z: 0.5 }, open: ["0,63,0", "0,62,0", "1,62,0"] },
  { name: "diagonal to a full hole", depth: 3, position: { x: 1.5, y: 61, z: 1.5 }, open: ["0,63,0", "0,62,0", "0,61,0", "1,61,1", "1,62,1"] },
] as const;
for (const row of NOT_IN_IT_ROWS) {
  test(`a bot ${row.name}, on its floor row, is not in it`, async () => {
    const r = rig();
    for (const cell of row.open) r.runtime.world.set(cell, "air");
    const status = { position: row.position, dimension: "minecraft:overworld" };
    assert.equal(await readMyHole(r.runtime, status, { ...FULL_HOLE, depth: row.depth }), null);
  });
}

test("night, a side of the hole broken open at its floor: another hole is dug", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  openColumn(r, 0);
  r.runtime.world.set("0,63,0", "dirt");
  for (const x of [1, 2, 3]) for (const y of [61, 62, 63]) r.runtime.world.set(`${x},${y},0`, "air");
  r.moveTo(0.5, 61, 0.5);
  r.dayIn(3000);
  const result = await clock.settle(digShelterFlow({ ...r.context, remembered: FULL_HOLE }), 60_000, 1);
  assert.doesNotMatch(detailOf(result), /at 0 61 0/u);
  assert.notEqual(r.calls("dig").length, 0);
});

test("night, after a climb out: dig_shelter again never waits with the head out, on the dirt it climbed on", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  r.runtime.world.set("0,63,0", "air"); // 61 and 62 hold the dirt of the climb
  r.moveTo(0.5, 63, 0.5);
  r.runtime.exitAnswer = () => CREEPER;
  let waitedOpen = 0;
  // Both refusals are assumed of the game (unverified); only the code before the fix reaches them.
  intercept(r, (tool, input) => {
    const feet = Math.floor(r.runtime.snapshot.position.y);
    if (tool === "raw_action" && input.operation === "place" && Number(input.y) >= feet && Number(input.y) <= feet + 1) return failed("the bot stands there");
    return tool === "navigate" && input.range === 0 ? failed("[NAVIGATION_TARGET_UNSUPPORTED] solid cell") : null;
  });
  r.dayIn(3000);
  const alive = () => { if (r.runtime.snapshot.position.y >= 63) waitedOpen += 1; };
  await clock.settle(digShelterFlow({ ...r.context, alive, remembered: FULL_HOLE }), 60_000, 1);
  assert.equal(waitedOpen, 0);
});

// A remembered hole that is no longer whole, or is of another world, is searched again.
const NOT_MY_HOLE_ROWS: readonly { readonly name: string; readonly hole: ShelterHole; readonly prepare: (r: ReturnType<typeof rig>) => void }[] = [
  { name: "a cell beside it is unloaded", hole: FULL_HOLE, prepare: (r) => { r.runtime.unloadedCells.add("1,62,0"); } },
  { name: "it is in the Nether", hole: { ...FULL_HOLE, dimension: "minecraft:the_nether" }, prepare: () => undefined },
  { name: "its record has no dimension and the bot is in the Nether", hole: FULL_HOLE, prepare: (r) => { r.runtime.snapshot = { ...r.runtime.snapshot, dimension: "minecraft:the_nether" }; } },
  { name: "a pocket beside it is open at its end", hole: FULL_HOLE, prepare: (r) => { for (const x of [1, 2, 3]) r.runtime.world.set(`${x},61,0`, "air"); } },
  { name: "a pocket beside it holds water", hole: FULL_HOLE, prepare: (r) => { r.runtime.world.set("1,61,0", "air"); r.runtime.world.set("2,61,0", "water"); } },
];
for (const row of NOT_MY_HOLE_ROWS) {
  test(`a remembered hole is not taken when ${row.name}: the search runs`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = minutesRig(clock);
    openColumn(r, 0);
    r.runtime.world.set("0,63,0", "dirt");
    r.moveTo(0.5, 61, 0.5);
    row.prepare(r);
    r.runtime.exitAnswer = () => CREEPER;
    const result = await r.run({ minutes: 1 }, row.hole);
    assert.ok(r.runtime.viewReads.box > 0, `no ground was searched: ${detailOf(result)}`);
    // The remembered hole answers "sheltered in ... at 0 61 0"; the search holds the closed cell or digs another hole.
    assert.doesNotMatch(detailOf(result), /^sheltered in a hole roofed with dirt at 0 61 0/u);
  });
}

// From the bed pocket's floor the bot walks to the shaft floor and digs nothing (review 2027-01-02 S1), also when that
// walk is refused or cut by a stop.
const POCKET_ROWS = [
  { name: "the near cell", x: 1.5, walk: "arrives" },
  { name: "the far cell", x: 2.5, walk: "arrives" },
  { name: "the walk fails", x: 1.5, walk: "fails" },
  { name: "a stop comes during the walk", x: 1.5, walk: "stopped" },
] as const;
for (const row of POCKET_ROWS) {
  test(`in the kept hole's bed pocket with a mob at the exit, ${row.name}: nothing is dug`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = minutesRig(clock);
    openColumn(r, 0);
    r.runtime.world.set("0,63,0", "dirt");
    for (const pocket of [1, 2]) for (const y of [61, 62]) r.runtime.world.set(`${pocket},${y},0`, "air");
    r.moveTo(row.x, 61, 0.5);
    r.runtime.exitAnswer = () => CREEPER;
    const asked: Readonly<Record<string, unknown>>[] = [];
    if (row.walk === "fails") r.runtime.failNext.navigate = { error: "no path" };
    intercept(r, (tool, input) => {
      if (tool === "navigate") asked.push(input);
      if (tool === "navigate" && row.walk === "stopped") r.controller.abort();
      return null;
    });
    const result = await r.run({ minutes: 1 }, FULL_HOLE);
    assert.equal(result.status, row.walk === "stopped" ? "stopped" : "done", detailOf(result));
    assert.equal(keptShutOf(result), row.walk !== "stopped", detailOf(result));
    assert.deepEqual(asked, [{ x: 0, y: 61, z: 0, range: 0, open_own_plots: true }]);
    assert.deepEqual(r.calls("dig"), []);
  });
}

test("kept again on the next stay, and a walk out once the mob is gone: the hole is never dug deeper", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = minutesRig(clock);
  openColumn(r, 0);
  r.runtime.world.set("0,63,0", "dirt");
  r.moveTo(0.5, 61, 0.5);
  const hole = { x: 0, y: 64, z: 0, depth: 3, roofed: true };
  r.runtime.exitAnswer = () => CREEPER;
  const first = await r.run({ minutes: 1 }, hole);
  assert.equal(keptShutOf(first), true, detailOf(first));
  assert.equal(sendAgainOf(first), true);
  const second = await r.run({ minutes: 1 }, hole);
  assert.equal(keptShutOf(second), true, detailOf(second));
  assert.match(detailOf(second), EXACT_KEPT);
  assert.deepEqual(r.calls("dig"), []);
  r.runtime.exitAnswer = () => [];
  const third = await r.run({ minutes: 1 }, hole);
  assert.equal(third.status, "done", detailOf(third));
  assert.match(detailOf(third), EXACT_CLIMBED);
  assert.deepEqual(r.calls("dig").map((dig) => dig.y), [63]);
  assert.equal(r.walks().filter((walk) => walk.range === 1).length, 1);
});
