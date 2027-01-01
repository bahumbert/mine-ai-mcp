/** The sign watch: when it scans (world age, a move, a chunk), what it writes, forgets and claims. */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { Entity } from "prismarine-entity";
import { createFakeBot, listenersAddedSince, type FakeBotOptions, type FakeHarness } from "../test-support/fake-bot/index.js";
import { createFakeClock } from "../test-support/fake-bot/fake-clock.js";
import type { FakeCell } from "../test-support/fake-bot/fake-world.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { observeSign, recordOwnSign, signKey, type SqlBotData } from "../bot-data/index.js";
import { readSignMemoryOp } from "../bot-data/operations/places.js";
import { SignMemory } from "../bot-data/sign-claims.js";
import type { SignObservation } from "../bot-data/sign-observations.js";
import type { SignClaim } from "../world/sign-claim.js";
import { attachSignWatch, DEFAULT_SIGN_SETTINGS, type SignSettings } from "./sign-watch.js";

const BLANK = ["", "", "", ""];
const START = new Date("2026-11-25T10:00:00.000Z");
const minutes = (count: number) => new Date(START.getTime() + count * 60_000);

function door(x: number, y: number, z: number): Record<string, FakeCell> {
  const half = (value: string) => ({ name: "oak_door", properties: { facing: "north", half: value, open: false, hinge: "left", powered: false } });
  return { [`${x},${y},${z}`]: half("lower"), [`${x},${y + 1},${z}`]: half("upper") };
}

/** The plan's 5x4x5 plank house on stone: x -2..2, y 1..4, z 0..4, its door in the north wall at (0,1,0). */
function house(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -2; x <= 2; x++) for (let y = 1; y <= 4; y++) for (let z = 0; z <= 4; z++) {
    if (x === -2 || x === 2 || y === 4 || z === 0 || z === 4) cells[`${x},${y},${z}`] = "oak_planks";
  }
  return { ...cells, ...door(0, 1, 0) };
}

const SIGN = new Vec3(1, 1, -1);
/** The house's box: its walls united with the 9 x 9 plot on its door (sign-claim.ts `claimOfSign`). */
const HOUSE_BOX = { min: { x: -4, y: -3, z: -4 }, max: { x: 4, y: 11, z: 4 } };

interface Watched {
  readonly harness: FakeHarness;
  readonly data: SqlBotData;
  readonly memory: SignMemory;
  readonly watch: ReturnType<typeof attachSignWatch>;
  readonly logs: string[];
  readonly wall: { at: Date };
  readonly mono: { ms: number };
  /** Listeners on `event` beyond the ones the bot had before the watch was attached. */
  readonly added: (event: string) => number;
  putSign(cell: Vec3, front: readonly string[]): void;
  /**
   * One scan with the memory's awaited loads on each side: the rows are read on the store, so the memory shows a write
   * (the scan's own, or another writer's such as read_signs) once its reload has answered (`SignMemory.settled`).
   */
  scan(): Promise<ReturnType<ReturnType<typeof attachSignWatch>["scanNow"]>>;
  moveBy(dx: number): void;
  signs(): { key: string; front: string }[];
  claims(): { key: string; owner: string; kind: string; pending: number }[];
}

/** A bot at (10,1,-10) on stone with the plan's house; the watch on injected clocks, its lines collected. */
function watched(t: TestContext, options: Partial<FakeBotOptions> & { settings?: SignSettings; memory?: (data: SqlBotData, bot: string) => SignMemory; data?: SqlBotData } = {}): Watched {
  const harness = createFakeBot({ position: new Vec3(10, 1, -10), groundY: 0, ...options, cells: { ...house(), ...options.cells } });
  const data = options.data ?? temporaryBotData({ closeAfter: t });
  const memory = (options.memory ?? ((store, bot) => new SignMemory(store, bot)))(data, harness.bot.username);
  const logs: string[] = [];
  const wall = { at: START };
  const mono = { ms: 0 };
  const added = listenersAddedSince(harness.bot);
  const watch = attachSignWatch(harness.bot, memory, options.settings ?? DEFAULT_SIGN_SETTINGS, { now: () => mono.ms, wallNow: () => wall.at }, (line) => logs.push(line));
  t.after(() => watch[Symbol.dispose]());
  const putSign = (cell: Vec3, front: readonly string[]) => {
    harness.world.setCell(cell, "oak_sign");
    const block = harness.bot.blockAt(cell)!;
    block.setSignText(front.join("\n"), "\n\n\n");
    harness.world.setCell(cell, { name: "oak_sign", properties: {}, entity: block.entity! });
  };
  return {
    harness, data, memory, watch, logs, wall, mono, added, putSign,
    scan: async () => {
      await memory.refresh();
      const report = watch.scanNow();
      await memory.settled();
      return report;
    },
    moveBy: (dx) => { harness.bot.entity.position = harness.bot.entity.position.offset(dx, 0, 0); },
    signs: () => data.read("SELECT sign_key AS key, front_json AS front FROM observed_signs ORDER BY sign_key") as { key: string; front: string }[],
    claims: () => data.read("SELECT sign_key AS key, owner, kind, pending FROM observed_claims ORDER BY sign_key") as { key: string; owner: string; kind: string; pending: number }[],
  };
}

const key = (cell: Vec3, dimension = "overworld") => signKey(dimension, cell);

/** Advance the clock in 50 ms slices until the client's world age reaches `age` (the server sends it every 20 ticks). */
async function untilAge(harness: FakeHarness, age: number): Promise<void> {
  for (let slice = 0; harness.bot.time.age < age; slice++) {
    assert.ok(slice < 2_000, `the world age stayed at ${harness.bot.time.age}, short of ${age}`);
    await harness.clock.advance(50);
  }
}

for (const ticksPerSecond of [20, 10]) {
  test(`no scan before 40 world ticks (${ticksPerSecond} tps)`, async (t) => {
    const w = watched(t, { server: { ticksPerSecond } });
    const firstAge = w.harness.bot.time.age;
    await w.harness.clock.advance(50);
    assert.equal(w.signs().length, 0, "the first scan ran on an empty street");
    w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
    w.moveBy(4);
    await w.harness.clock.advance(50);
    assert.equal(w.signs().length, 0, "a second tick at the same age does not scan");
    await untilAge(w.harness, firstAge + 20);
    assert.equal(w.signs().length, 0, "20 ticks later: still no scan");
    await untilAge(w.harness, firstAge + 40);
    await w.harness.clock.advance(50);
    assert.deepEqual(w.signs().map((row) => row.key), [key(new Vec3(12, 1, -12))]);
  });
}

test("onScan hears every scan, a tick's and scanNow's, and none while there is none", async (t) => {
  const w = watched(t);
  let heard = 0;
  w.watch.onScan(() => { heard += 1; });
  await w.harness.clock.advance(50);
  assert.equal(heard, 1, "the first tick's scan");
  await w.harness.clock.advance(5_000);
  assert.equal(heard, 1, "standing still: no scan, nothing heard");
  w.watch.scanNow();
  assert.equal(heard, 2);
});

test("no scan while the server is stopped, the bot moving", async (t) => {
  const w = watched(t);
  await w.harness.clock.advance(50);
  w.harness.server.stop();
  w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
  w.moveBy(6);
  await w.harness.clock.advance(10_000);
  assert.equal(w.signs().length, 0, "the world age stood still: no scan");
  w.harness.server.resume();
  await w.harness.clock.advance(2_100);
  assert.equal(w.signs().length, 1, "the server running again: the scan comes");
});

test("no scan while standing still", async (t) => {
  const w = watched(t);
  const firstAge = w.harness.bot.time.age;
  let heard = 0;
  await w.harness.clock.advance(50);
  w.watch.onScan(() => { heard += 1; });
  await untilAge(w.harness, firstAge + 60);
  assert.equal(heard, 0, "40 ticks on, no move, no chunk, no sign change: no scan");
  w.moveBy(3);
  await w.harness.clock.advance(50);
  assert.equal(heard, 0, "3 blocks is short of scanMove 4");
  w.moveBy(1);
  await w.harness.clock.advance(50);
  assert.equal(heard, 1, "4 blocks moved: one scan");
});

test("a chunk triggers a scan when its nearest edge is within the distance, not one block past", async (t) => {
  // The bot's feet at x 10; chunk (3, -1) spans x 48..63, z -16..-1: its nearest edge is 38 blocks off.
  for (const [scanDistance, scans] of [[38, true], [37, false]] as const) {
    const w = watched(t, { loadedColumns: [[0, 0], [0, -1], [-1, 0], [-1, -1]], settings: { ...DEFAULT_SIGN_SETTINGS, scanDistance } });
    const firstAge = w.harness.bot.time.age;
    let heard = 0;
    await w.harness.clock.advance(50);
    w.watch.onScan(() => { heard += 1; });
    // The count starts after the first scan, at tick 40, so the warm-up's own scan is not counted.
    await untilAge(w.harness, firstAge + 60);
    const before = heard;
    w.harness.world.setCell(new Vec3(48, 1, -10), "stone"); // the server sends chunk (3, -1)
    await w.harness.clock.advance(3_000);
    assert.equal(heard - before, scans ? 1 : 0, `scanDistance ${scanDistance}`);
  }
});

test("the default read distance is 64: a sign 60 blocks off is read, one 70 off is not, a walk of 8 brings it in", async (t) => {
  // The bot at x 10: the sign at x 70 is 60 off, the one at x 80 is 70 off (spec D11, the default of Task 1c).
  assert.equal(DEFAULT_SIGN_SETTINGS.scanDistance, 64);
  const w = watched(t);
  w.putSign(new Vec3(70, 1, -10), ["Near", "", "", ""]);
  w.putSign(new Vec3(80, 1, -10), ["Far", "", "", ""]);
  await w.scan();
  assert.deepEqual(w.signs().map((row) => row.key), [key(new Vec3(70, 1, -10))], "from x 10 the sign 60 off is read, the one 70 off is not");
  w.moveBy(8);
  await w.scan();
  assert.deepEqual(
    w.signs().map((row) => row.key),
    [key(new Vec3(70, 1, -10)), key(new Vec3(80, 1, -10))],
    "from x 18 the sign at x 80 is 62 off: read",
  );
});

test("a seated bot scans on body ticks", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const w = watched(t, { clock, entities: { 7: { name: "oak_boat", position: { x: 10.5, y: 1, z: -9.5 } } } });
  const firstAge = w.harness.bot.time.age;
  await clock.advance(50);
  const boat = w.harness.bot.entities[7] as Entity;
  Object.assign(w.harness.bot, { vehicle: boat });
  w.harness.bot.emit("mount");
  w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
  let physicsTicks = 0;
  const counted = () => void physicsTicks++;
  w.harness.bot.on("physicsTick", counted);
  t.after(() => w.harness.bot.off("physicsTick", counted));
  w.moveBy(4);
  await untilAge(w.harness, firstAge + 40);
  await clock.advance(100);
  assert.equal(physicsTicks, 0, "seated: Mineflayer's physics is off");
  assert.equal(w.signs().length, 1, "the seated pace ran the scan");
});

test("a new sign is written with its claim", async (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "keep out", "", ""]);
  const report = (await w.scan());
  assert.deepEqual({ read: report.read, written: report.written, forgotten: report.forgotten, claims: report.claims }, { read: 1, written: 1, forgotten: 0, claims: 1 });
  assert.deepEqual(w.signs(), [{ key: key(SIGN), front: JSON.stringify(["Tom", "keep out", "", ""]) }]);
  assert.deepEqual(w.claims(), [{ key: key(SIGN), owner: "Tom", kind: "structure", pending: 0 }]);
  assert.deepEqual(w.memory.others("overworld").map(({ min, max }) => ({ min, max })), [HOUSE_BOX]);
  assert.equal(w.memory.sign(key(SIGN))?.observedAt, START.toISOString(), "observed_at is the watch's wall clock");
});

test("an unchanged sign is not rewritten before refreshMinutes", async (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  w.wall.at = minutes(5);
  assert.equal((await w.scan()).written, 0, "5 minutes: unchanged, kept");
  assert.equal(w.memory.claims()[0]?.checkedAt, START.toISOString());
  w.wall.at = minutes(10);
  assert.equal((await w.scan()).written, 0, "exactly 10 minutes is not older than refreshMinutes (spec D4)");
  w.wall.at = new Date(minutes(10).getTime() + 1);
  assert.equal((await w.scan()).written, 1, "1 ms past 10 minutes: written again");
  assert.equal(w.memory.claims()[0]?.checkedAt, new Date(minutes(10).getTime() + 1).toISOString(), "the claim recomputed");
  assert.equal(w.memory.claims()[0]?.claimedAt, START.toISOString());
});

/** `read_signs` on the runtime's store (`read-signs.ts` `observeSign`): the sign row moves, its claim does not. */
function readSignsWrites(w: Watched, front: readonly string[], at: Date): void {
  observeSign(w.data, { dimension: "overworld", position: SIGN, block: "oak_sign", front, back: BLANK }, at);
}

test("a changed line is written at the next sighting: a new owner moves the claim, an erased one drops it, read_signs first or not", async (t) => {
  // Each row: Tom's sign rewritten to `front`; whether read_signs wrote the row before the watch's scan; the owners after.
  const rows: readonly [front: readonly string[], readSignsFirst: boolean, owners: readonly string[]][] = [
    [["Tom", "welcome", "", ""], false, ["Tom"]],
    [["Ann", "", "", ""], false, ["Ann"]],
    [["", "", "", ""], false, []],
    [["Ann", "", "", ""], true, ["Ann"]],
    [["", "", "", ""], true, []],
  ];
  for (const [front, readSignsFirst, owners] of rows) {
    const why = `${JSON.stringify(front)}${readSignsFirst ? " after read_signs" : ""}`;
    const w = watched(t);
    w.putSign(SIGN, ["Tom", "", "", ""]);
    (await w.scan());
    w.putSign(SIGN, front);
    if (readSignsFirst) readSignsWrites(w, front, minutes(1));
    w.wall.at = minutes(2);
    const report = (await w.scan());
    assert.equal(report.written, 1, why);
    assert.deepEqual(w.signs().map((row) => row.front), [JSON.stringify(front)], why);
    assert.deepEqual(w.claims().map((claim) => claim.owner), owners, why);
    if (owners[0] === "Ann") assert.equal(w.memory.claims()[0]?.claimedAt, minutes(2).toISOString(), `${why}: a new owner is a new claim`);
  }
});

test("a read_signs sighting since the claim's check gets the claim recomputed, so it never puts off the refresh", async (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  w.harness.world.setCell(new Vec3(2, 2, 2), "air");
  w.wall.at = minutes(1);
  (await w.scan());
  assert.equal(w.claims()[0]?.kind, "structure", "unchanged, no other writer: the claim waits for its refresh");
  readSignsWrites(w, ["Tom", "", "", ""], minutes(9));
  w.wall.at = minutes(9.5);
  (await w.scan());
  assert.equal(w.claims()[0]?.kind, "structure", "the row was written after the claim's check: recomputed as an area, the held structure of the same owner stays");
  assert.equal(w.memory.claims()[0]?.checkedAt, minutes(9.5).toISOString(), "the claim was checked again");
});

test("a structure recomputed after a wall block is gone stays a structure with its box: a hole in the wall does not shrink the room", async (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  w.harness.world.setCell(new Vec3(2, 2, 2), "air");
  w.wall.at = minutes(1);
  readSignsWrites(w, ["Tom", "", "", ""], minutes(1));
  (await w.scan());
  assert.equal(w.claims()[0]?.kind, "structure");
  assert.deepEqual(w.memory.others("overworld").map(({ min, max }) => ({ min, max })), [HOUSE_BOX]);
  assert.equal(w.memory.claims()[0]?.claimedAt, START.toISOString(), "the same claim, not a new one");
});

test("a held structure takes the door found at the recompute: the owner's moved door is the guarded one", async (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  w.harness.world.setCell(new Vec3(2, 2, 2), "air");
  w.harness.world.setCell(new Vec3(0, 1, 0), "oak_planks");
  w.harness.world.setCell(new Vec3(0, 2, 0), "oak_planks");
  for (const [cell, block] of Object.entries(door(1, 1, 0))) {
    const [x, y, z] = cell.split(",").map(Number) as [number, number, number];
    w.harness.world.setCell(new Vec3(x, y, z), block);
  }
  w.wall.at = minutes(11);
  (await w.scan());
  assert.equal(w.memory.claims()[0]?.kind, "structure");
  assert.deepEqual(w.memory.claims()[0]?.door, { x: 1, y: 1, z: 0 });
});

test("a changed owner line with the wall gone replaces the held structure with the new owner's area", async (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  w.harness.world.setCell(new Vec3(2, 2, 2), "air");
  w.putSign(SIGN, ["Ann", "", "", ""]);
  w.wall.at = minutes(2);
  (await w.scan());
  assert.deepEqual(w.claims().map((claim) => [claim.owner, claim.kind]), [["Ann", "area"]]);
});

test("the cap reads the nearest 16 of 40 signs", async (t) => {
  // 40 signs in a row from 2 to 41 blocks east of the bot (x 12..51): the default 64-block distance holds them all, so only the cap cuts.
  const w = watched(t);
  for (let i = 0; i < 40; i++) w.putSign(new Vec3(12 + i, 1, -10), [`Owner${i}`, "", "", ""]);
  const started = performance.now();
  const report = (await w.scan());
  const realMs = performance.now() - started;
  assert.equal(report.read, 16);
  assert.equal(report.written, 16);
  assert.deepEqual(w.signs().map((row) => row.key).sort(), Array.from({ length: 16 }, (_, i) => key(new Vec3(12 + i, 1, -10))).sort());
  // A measure for the report, not asserted (T7: speed is asserted on a fake clock only).
  t.diagnostic(`scan of 40 signs (16 read and written, fake world): ${realMs.toFixed(1)} ms real`);
});

test("a scan reloads the memory once, however many signs it writes", async (t) => {
  const w = watched(t);
  for (let i = 0; i < 5; i++) w.putSign(new Vec3(12 + i, 1, -10), [`Owner${i}`, "", "", ""]);
  await w.memory.settled();
  // The memory's rows are one store operation now (`readSignMemoryOp`), as `sign-claims.test.ts` counts them.
  let loads = 0;
  const run = w.data.run.bind(w.data);
  t.mock.method(w.data, "run", ((operation, args) => {
    if (operation.name === readSignMemoryOp.name) loads += 1;
    return run(operation, args);
  }) as SqlBotData["run"]);
  assert.equal((await w.scan()).written, 5);
  assert.equal(loads, 1);
});

test("an unknown reading is never written", async (t) => {
  const w = watched(t);
  w.harness.world.setCell(SIGN, "oak_sign"); // no block entity yet: the text is unknown
  const report = (await w.scan());
  assert.equal(report.read, 0);
  assert.equal(w.signs().length, 0);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  assert.equal((await w.scan()).written, 1, "the same cell, its text known: written");
});

test("a sign seen gone is forgotten, with its claim when it made one", async (t) => {
  // Each row: the sign's cell and lines, and the claims it made before it went.
  const rows: readonly [cell: Vec3, front: readonly string[], claims: number][] = [
    [SIGN, ["Tom", "", "", ""], 1],
    [new Vec3(12, 1, -12), ["", "free wood", "", ""], 0],
  ];
  for (const [cell, front, claims] of rows) {
    const w = watched(t);
    w.putSign(cell, front);
    (await w.scan());
    assert.deepEqual([w.signs().length, w.claims().length], [1, claims], JSON.stringify(front));
    w.harness.world.setCell(cell, "air");
    assert.equal((await w.scan()).forgotten, 1);
    assert.deepEqual([w.signs(), w.claims()], [[], []]);
  }
});

test("a remembered sign past the cap is still judged when its cell is loaded", async (t) => {
  const w = watched(t, { settings: { ...DEFAULT_SIGN_SETTINGS, scanCap: 1 } });
  const far = new Vec3(14, 1, -10);
  w.putSign(far, ["Tom", "", "", ""]);
  (await w.scan());
  w.putSign(new Vec3(11, 1, -10), ["Ann", "", "", ""]);
  w.harness.world.setCell(far, "air");
  const report = (await w.scan());
  assert.equal(report.read, 1, "the cap reads only the nearer sign");
  assert.equal(report.forgotten, 1, "the remembered one, gone, is forgotten");
  assert.deepEqual(w.signs().map((row) => row.key), [key(new Vec3(11, 1, -10))]);
});

test("an unloaded remembered sign is kept", async (t) => {
  const w = watched(t, { loadedColumns: [[0, -1]] });
  // Remembered in chunk (-1, -1), which the server has not sent.
  const unloaded = new Vec3(-5, 1, -5);
  const sign: SignObservation = { dimension: "overworld", position: unloaded, block: "oak_sign", front: ["Tom", "", "", ""], back: BLANK };
  w.memory.record(sign, null, START);
  // And one remembered in a loaded chunk where no sign stands: judged in the same scan.
  const gone = new Vec3(12, 1, -12);
  w.memory.record({ ...sign, position: gone }, null, START);
  assert.equal(w.harness.bot.blockAt(unloaded), null);
  assert.equal((await w.scan()).forgotten, 1, "only the loaded one is forgotten");
  assert.deepEqual(w.signs().map((row) => row.key), [key(unloaded)]);
});

test("a door removed drops the claim and keeps the sign", async (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  w.harness.world.setCell(new Vec3(0, 1, 0), "air");
  w.harness.world.setCell(new Vec3(0, 2, 0), "air");
  (await w.scan());
  assert.equal(w.signs().length, 1);
  assert.deepEqual(w.claims(), []);
});

test("a door added later gives the claim at the next sighting", async (t) => {
  const w = watched(t, { cells: { "0,1,0": "oak_planks", "0,2,0": "oak_planks" } });
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  assert.deepEqual(w.claims(), [], "no door: no claim");
  for (const [cell, block] of Object.entries(door(0, 1, 0))) {
    const [x, y, z] = cell.split(",").map(Number) as [number, number, number];
    w.harness.world.setCell(new Vec3(x, y, z), block);
  }
  (await w.scan());
  assert.deepEqual(w.claims(), [{ key: key(SIGN), owner: "Tom", kind: "structure", pending: 0 }]);
});

test("walls removed keep the claim a structure at the refresh: the recompute is an area, the held structure of the same owner stays", async (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  w.harness.world.setCell(new Vec3(2, 2, 2), "air");
  (await w.scan());
  assert.equal(w.claims()[0]?.kind, "structure", "before the refresh the claim stands");
  w.wall.at = minutes(11);
  (await w.scan());
  assert.equal(w.claims()[0]?.kind, "structure");
  assert.deepEqual(w.memory.others("overworld").map(({ min, max }) => ({ min, max })), [HOUSE_BOX]);
});

const ROOF_HOLE = { "0,4,2": "air" };

test("an area claim becomes the house at the next scan once its roof hole is filled, owner and claimed_at kept", async (t) => {
  const w = watched(t, { cells: ROOF_HOLE });
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  assert.equal(w.claims()[0]?.kind, "area", "the open house is an area");
  const claimedAt = (data: SqlBotData) => data.read("SELECT claimed_at AS claimedAt FROM observed_claims") as { claimedAt: string }[];
  const before = claimedAt(w.data);
  w.harness.world.setCell(new Vec3(0, 4, 2), "oak_planks");
  w.wall.at = minutes(1);
  const report = await w.scan();
  assert.deepEqual({ written: report.written, claims: report.claims }, { written: 1, claims: 1 });
  assert.deepEqual(w.claims(), [{ key: key(SIGN), owner: "Tom", kind: "structure", pending: 0 }]);
  assert.deepEqual(w.memory.others("overworld").map(({ min, max }) => ({ min, max })), [HOUSE_BOX]);
  assert.deepEqual(claimedAt(w.data), before, "claimed_at is the first claim's");
});

test("an area claim stays while its house is open or partly unloaded, and is the house once the hole is filled", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const open = watched(t, { data, cells: ROOF_HOLE });
  open.putSign(SIGN, ["Tom", "", "", ""]);
  (await open.scan());
  const area = open.memory.others("overworld").map(({ min, max }) => ({ min, max }));
  open.wall.at = minutes(1);
  const still = await open.scan();
  assert.deepEqual({ written: still.written, claims: still.claims }, { written: 0, claims: 1 }, "the open house: no write");
  assert.deepEqual(open.memory.others("overworld").map(({ min, max }) => ({ min, max })), area, "same box");
  // A bot whose chunk west of the house is not loaded: the room cannot be closed, so the area is not rewritten.
  const partly = watched(t, { data, cells: ROOF_HOLE, loadedColumns: [[0, 0], [0, -1]] });
  partly.putSign(SIGN, ["Tom", "", "", ""]);
  partly.wall.at = minutes(2);
  const unloaded = await partly.scan();
  assert.deepEqual({ written: unloaded.written, pending: partly.claims()[0]?.pending }, { written: 0, pending: 0 }, "part unloaded: no write, not pending");
  // Loaded again, the hole filled: the next scan makes it the house.
  const whole = watched(t, { data });
  whole.putSign(SIGN, ["Tom", "", "", ""]);
  whole.wall.at = minutes(3);
  const closed = await whole.scan();
  assert.deepEqual({ written: closed.written }, { written: 1 });
  assert.deepEqual(whole.claims(), [{ key: key(SIGN), owner: "Tom", kind: "structure", pending: 0 }]);
});

test("an area claim whose door is removed before the refresh is dropped, the sign kept", async (t) => {
  const w = watched(t, { cells: ROOF_HOLE });
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  assert.equal(w.claims()[0]?.kind, "area");
  w.harness.world.setCell(new Vec3(0, 1, 0), "air");
  w.harness.world.setCell(new Vec3(0, 2, 0), "air");
  w.wall.at = minutes(1);
  (await w.scan());
  assert.equal(w.signs().length, 1, "the sign stays");
  assert.deepEqual(w.claims(), []);
});

test("an area claim takes the new owner when read_signs wrote the row first", async (t) => {
  const w = watched(t, { cells: ROOF_HOLE });
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  assert.equal(w.claims()[0]?.kind, "area");
  w.putSign(SIGN, ["Ann", "", "", ""]);
  readSignsWrites(w, ["Ann", "", "", ""], minutes(1));
  w.wall.at = minutes(2);
  const report = await w.scan();
  assert.deepEqual({ written: report.written, owners: w.claims().map((claim) => claim.owner) }, { written: 1, owners: ["Ann"] });
});

test("a pending area claim is no longer pending once its chunk is loaded, the house still open", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const partly = watched(t, { data, cells: ROOF_HOLE, loadedColumns: [[0, 0], [0, -1]] });
  partly.putSign(SIGN, ["Tom", "", "", ""]);
  (await partly.scan());
  assert.deepEqual(partly.claims().map((claim) => claim.pending), [1]);
  const whole = watched(t, { data, cells: ROOF_HOLE });
  whole.putSign(SIGN, ["Tom", "", "", ""]);
  whole.wall.at = minutes(1);
  (await whole.scan());
  assert.deepEqual(whole.claims().map((claim) => [claim.kind, claim.pending]), [["area", 0]]);
});

test("a pending claim is recomputed at the next sighting", async (t) => {
  // Chunk (-1, 0) holds the house's west part: unsent, the fill cannot close the room.
  const w = watched(t, { loadedColumns: [[0, 0], [0, -1]] });
  w.putSign(SIGN, ["Tom", "", "", ""]);
  (await w.scan());
  assert.deepEqual(w.claims(), [{ key: key(SIGN), owner: "Tom", kind: "area", pending: 1 }]);
  w.harness.world.setCell(new Vec3(-2, 1, 1), "oak_planks"); // the server sends the chunk
  (await w.scan());
  assert.deepEqual(w.claims(), [{ key: key(SIGN), owner: "Tom", kind: "structure", pending: 0 }]);
});

test("own claims are stored and left out of others()", async (t) => {
  const w = watched(t);
  const own = new Vec3(-1, 1, -1);
  w.putSign(SIGN, [w.harness.bot.username.toLowerCase(), "", "", ""]);
  (await w.scan());
  assert.equal(w.claims().length, 1, "stored");
  assert.deepEqual(w.memory.others("overworld"), [], "named for this bot: its own");
  // A sign the bot placed, naming Tom (spec Open choice 2: own).
  w.putSign(own, ["Tom", "", "", ""]);
  recordOwnSign(w.data, w.harness.bot.username, { dimension: "overworld", position: own, block: "oak_sign", front: ["Tom", "", "", ""], back: BLANK });
  await w.memory.refresh();
  (await w.scan());
  assert.equal(w.claims().length, 2);
  assert.deepEqual(w.memory.others("overworld"), [], "placed by this bot: its own");
});

test("a scan that throws is logged and the next one runs", async (t) => {
  let throws = 1;
  class FailingOnce extends SignMemory {
    override record(sign: SignObservation, claim: SignClaim | null, at: Date): void {
      if (throws-- > 0) throw new Error("disk gone");
      super.record(sign, claim, at);
    }
  }
  const w = watched(t, { memory: (data, bot) => new FailingOnce(data, bot) });
  w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
  const firstAge = w.harness.bot.time.age;
  await w.harness.clock.advance(50);
  assert.equal(w.signs().length, 0);
  assert.equal(w.logs.length, 1);
  assert.match(w.logs[0]!, /\[sign-watch\] scan failed: disk gone/);
  w.moveBy(4);
  await untilAge(w.harness, firstAge + 40);
  await w.harness.clock.advance(50);
  assert.equal(w.signs().length, 1, "the next scan wrote the sign");
});

test("a scan over 50 ms is logged, at most once per minute", async (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  const SLOW_LINE = "[sign-watch] scan took 60 ms (1 signs, 1 claims)";
  // Each row: the monotonic clock at the scan's start and end, and the lines logged after it.
  const rows: readonly [start: number, end: number, logged: number, why: string][] = [
    [0, 50, 0, "50 ms is not over the line"],
    [1_000, 1_060, 1, "60 ms: logged"],
    [2_000, 2_060, 1, "again within the minute: not logged"],
    [60_000, 61_059, 1, "59 999 ms after the last line: not yet"],
    [61_000, 61_060, 2, "60 000 ms after the last line: logged again"],
  ];
  for (const [start, end, logged, why] of rows) {
    const readings = [start, end];
    Object.defineProperty(w.mono, "ms", { get: () => readings.shift(), configurable: true });
    (await w.scan());
    assert.equal(w.logs.length, logged, why);
  }
  assert.deepEqual(w.logs, [SLOW_LINE, SLOW_LINE]);
});

test("dimension change: rows keep theirs, scans read the new one", async (t) => {
  const w = watched(t);
  // Remembered in the overworld where the nether now has no sign: never judged from the nether.
  const remembered = new Vec3(12, 1, -12);
  w.memory.record({ dimension: "overworld", position: remembered, block: "oak_sign", front: ["Tom", "", "", ""], back: BLANK }, null, START);
  w.harness.bot.game.dimension = "the_nether";
  w.putSign(SIGN, ["Ann", "", "", ""]);
  (await w.scan());
  assert.deepEqual(w.signs().map((row) => row.key).sort(), [key(SIGN, "the_nether"), key(remembered)].sort());
  assert.deepEqual(w.memory.others("the_nether").map((claim) => claim.owner), ["Ann"]);
});

/** Each cell of `cells` set on the fake world, as one tick's changes. */
function setCells(w: Watched, cells: Record<string, FakeCell>): void {
  for (const [cell, block] of Object.entries(cells)) {
    const [x, y, z] = cell.split(",").map(Number) as [number, number, number];
    w.harness.world.setCell(new Vec3(x, y, z), block);
  }
}

/** The bot moved so a sign is read on the cadence: after the caller's first tick (at `firstAge`), a scan has run when this returns. */
async function readAfterMove(w: Watched, firstAge: number): Promise<void> {
  w.moveBy(4);
  await untilAge(w.harness, firstAge + 40);
  await w.harness.clock.advance(50);
}

const SIGN_CLAIM = { key: key(SIGN), owner: "Tom", kind: "structure", pending: 0 };

for (const ticksPerSecond of [20, 10]) {
  test(`a change beside a sign already read is seen with no move, within 80 ticks: a door set gives a claim, a sign removed or a door broken drops it (${ticksPerSecond} tps)`, async (t) => {
    // Row: the cells the world starts with, the sign read before the change, the change, and what the next scan leaves.
    const rows = [
      { name: "a door set beside the sign", cells: { "0,1,0": "oak_planks", "0,2,0": "oak_planks" }, change: (w: Watched) => setCells(w, door(0, 1, 0)), claimsBefore: 0, signsAfter: 1, claimsAfter: [SIGN_CLAIM] },
      { name: "a sign removed", cells: {}, change: (w: Watched) => w.harness.world.setCell(SIGN, "air"), claimsBefore: 1, signsAfter: 0, claimsAfter: [] },
      { name: "a door broken beside the sign", cells: {}, change: (w: Watched) => setCells(w, { "0,1,0": "air", "0,2,0": "air" }), claimsBefore: 1, signsAfter: 1, claimsAfter: [] },
    ] as const;
    for (const row of rows) {
      const w = watched(t, { server: { ticksPerSecond }, cells: row.cells });
      const firstAge = w.harness.bot.time.age;
      await w.harness.clock.advance(50);
      w.putSign(SIGN, ["Tom", "", "", ""]);
      await readAfterMove(w, firstAge);
      assert.deepEqual([w.signs().length, w.claims().length], [1, row.claimsBefore], `${row.name}: the sign and its claim before the change`);
      row.change(w);
      await untilAge(w.harness, firstAge + 80);
      await w.harness.clock.advance(50);
      assert.equal(w.signs().length, row.signsAfter, `${row.name}: the sign is ${row.signsAfter ? "kept" : "forgotten"}`);
      assert.deepEqual(w.claims(), row.claimsAfter, `${row.name}: the bot stood still, the next scan gave or dropped the claim`);
    }
  });
}

for (const ticksPerSecond of [20, 10]) {
  test(`words written on a sign already seen are read with no move, within 40 ticks (${ticksPerSecond} tps)`, async (t) => {
    const w = watched(t, { server: { ticksPerSecond } });
    const firstAge = w.harness.bot.time.age;
    w.harness.world.setCell(SIGN, "oak_sign"); // no words yet: the text is unknown
    await w.harness.clock.advance(50);
    assert.equal(w.signs().length, 0, "the unknown text is not written");
    const block = w.harness.bot.blockAt(SIGN)!;
    block.setSignText("Tom\n\n\n", "\n\n\n");
    w.harness.bot._client.emit("tile_entity_data", { location: SIGN, nbtData: block.entity });
    await untilAge(w.harness, firstAge + 40);
    await w.harness.clock.advance(50);
    assert.deepEqual(w.signs().map((row) => row.front), [JSON.stringify(["Tom", "", "", ""])], "the words the server sent are written");
    assert.deepEqual(w.claims(), [{ key: key(SIGN), owner: "Tom", kind: "structure", pending: 0 }]);
  });
}

test("a door opened and shut beside the standing bot starts no scan: only a door that appears or goes does", async (t) => {
  // The bot's feet at x 10, the door at x 0: 10 blocks off, inside the default distance, so a scan would be started by a change that counts.
  const w = watched(t);
  const firstAge = w.harness.bot.time.age;
  let heard = 0;
  w.watch.onScan(() => { heard += 1; });
  await w.harness.clock.advance(50);
  const before = heard;
  const open = (half: string) => ({ name: "oak_door", properties: { facing: "north", half, open: true, hinge: "left", powered: false } });
  setCells(w, { "0,1,0": open("lower"), "0,2,0": open("upper") });
  await untilAge(w.harness, firstAge + 120);
  await w.harness.clock.advance(50);
  setCells(w, door(0, 1, 0));
  await untilAge(w.harness, firstAge + 240);
  await w.harness.clock.advance(50);
  assert.equal(heard - before, 0, "the door opened and shut: no scan");
});

test("a block change that is neither a sign nor a door causes no scan", async (t) => {
  const w = watched(t);
  const firstAge = w.harness.bot.time.age;
  let scans = 0;
  w.watch.onScan(() => { scans += 1; });
  await w.harness.clock.advance(50);
  const before = scans;
  w.harness.world.setCell(new Vec3(11, 1, -10), "dirt");
  await untilAge(w.harness, firstAge + 120);
  await w.harness.clock.advance(50);
  assert.equal(scans, before, "dirt beside the bot: no scan");
});

test("a door changed within scanDistance causes a scan, one block past it none", async (t) => {
  // The bot's feet at x 10 and scanDistance 10: a door at x 20 is 10 off (inside), one at x 21 is 11 off (outside).
  for (const [x, scans] of [[20, 1], [21, 0]] as const) {
    const w = watched(t, { settings: { ...DEFAULT_SIGN_SETTINGS, scanDistance: 10 } });
    const firstAge = w.harness.bot.time.age;
    let heard = 0;
    w.watch.onScan(() => { heard += 1; });
    await w.harness.clock.advance(50);
    const before = heard;
    setCells(w, door(x, 1, -10));
    await untilAge(w.harness, firstAge + 120);
    await w.harness.clock.advance(50);
    assert.equal(heard - before, scans, `a door at x ${x}`);
  }
});

test("two doors changed in one tick make one scan", async (t) => {
  const w = watched(t);
  const firstAge = w.harness.bot.time.age;
  let heard = 0;
  w.watch.onScan(() => { heard += 1; });
  await w.harness.clock.advance(50);
  const before = heard;
  setCells(w, { ...door(20, 1, -10), ...door(20, 1, -9) });
  await untilAge(w.harness, firstAge + 120);
  await w.harness.clock.advance(50);
  assert.equal(heard - before, 1, "the two changes: one scan");
});

for (const ticksPerSecond of [20, 10]) {
  test(`a change 20 ticks after a scan waits for tick 40 of it (${ticksPerSecond} tps)`, async (t) => {
    const w = watched(t, { server: { ticksPerSecond } });
    const ages: number[] = [];
    w.watch.onScan(() => { ages.push(w.harness.bot.time.age); });
    await w.harness.clock.advance(50);
    assert.equal(ages.length, 1, "the first tick's scan");
    const first = ages[0]!;
    await untilAge(w.harness, first + 20);
    setCells(w, door(20, 1, -10));
    await w.harness.clock.advance(50);
    assert.equal(ages.length, 1, "20 ticks after the scan: not yet");
    await untilAge(w.harness, first + 40);
    await w.harness.clock.advance(50);
    assert.deepEqual(ages, [first, first + 40], "the scan came at tick 40 of the last one");
  });
}

test("words set on a sign within scanDistance cause a scan; one block past it, or a chest, none", async (t) => {
  // The bot's feet at x 10 and scanDistance 10: the sign at x 20 is 10 off (inside), at x 21 11 off; a chest at x 11 is inside but holds no words.
  const rows: readonly [cell: Vec3, block: string, scans: number][] = [
    [new Vec3(20, 1, -10), "oak_sign", 1],
    [new Vec3(21, 1, -10), "oak_sign", 0],
    [new Vec3(11, 1, -10), "chest", 0],
  ];
  for (const [cell, block, scans] of rows) {
    const w = watched(t, { settings: { ...DEFAULT_SIGN_SETTINGS, scanDistance: 10 } });
    const firstAge = w.harness.bot.time.age;
    let heard = 0;
    w.watch.onScan(() => { heard += 1; });
    await w.harness.clock.advance(50);
    w.harness.world.setCell(cell, block);
    await untilAge(w.harness, firstAge + 40);
    await w.harness.clock.advance(50);
    const before = heard;
    const placed = w.harness.bot.blockAt(cell)!;
    if (block === "oak_sign") placed.setSignText("Tom\n\n\n", "\n\n\n");
    w.harness.bot._client.emit("tile_entity_data", { location: cell, nbtData: placed.entity ?? { type: "compound", name: "", value: {} } });
    await untilAge(w.harness, firstAge + 80);
    await w.harness.clock.advance(50);
    assert.equal(heard - before, scans, `${block} at x ${cell.x}`);
  }
});

/** The events the watch listens to: its chunk loads and the block changes near it, and the body tick pacer's (`body-ticks.ts`). */
const WATCH_EVENTS = ["chunkColumnLoad", "blockUpdate", "blockEntityData", "physicsTick", "mount", "dismount", "death", "end"] as const;

test("disposed, the watch scans no more and leaves no listener", async (t) => {
  const w = watched(t);
  assert.ok(w.added("chunkColumnLoad") > 0 && w.added("physicsTick") > 0, "attached, the watch listens");
  w.watch[Symbol.dispose]();
  assert.deepEqual(WATCH_EVENTS.map((event) => [event, w.added(event)]), WATCH_EVENTS.map((event) => [event, 0]));
  w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
  await w.harness.clock.advance(3_000);
  assert.equal(w.signs().length, 0);
});
