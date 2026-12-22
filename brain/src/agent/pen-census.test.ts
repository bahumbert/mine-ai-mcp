// The pen census (plan 2026-12-14-animal-farm-herd Task e3): a read of the pen's animals, gate and fences, before a goal call while near.
import assert from "node:assert/strict";
import test from "node:test";
import { pensLine } from "../caring-finders.ts";
import { fewerSince, penKey, type KnownPen } from "../memory.ts";
import { areaKey } from "../runtime-client.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { until } from "../testing.ts";
import { FENCED, PEN_GATE, PEN_PLAN, SECOND_PEN, SECOND_PLAN, cowsRead, fencedRuntime, holdQueue, penMemory, shape, standAt, started, twoPens } from "./pen-census-fixtures.test.ts";
import { censusNow, penReader, refreshPen, type CensusAnswer, type PenAnswer } from "./pen-census.ts";

const NOTHING = (): void => undefined;

/** The one-pen reading of what a refresh answers: the nearest pen's read, `skipped` when no pen was read. */
async function readOne(answers: Promise<readonly PenAnswer[]>): Promise<CensusAnswer | { readonly kind: "skipped" }> {
  return (await answers)[0]?.answer ?? { kind: "skipped" };
}

test("a census is saved when near the pen: the animals inside it, the gate shut and no fence gone (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2, 1);
  const { memory, logs } = penMemory(runtime);
  assert.equal(await memory.savePen(FENCED), true);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(runtime.animalCalls, [{ min: PEN_PLAN.inside.min, max: PEN_PLAN.inside.max, margin: 4 }], "the inside box with a margin of 4");
  assert.deepEqual(shape(memory.pens[0]?.census), { animals: [{ name: "cow", adults: 2, young: 1 }], gateOpen: false, gateMissing: 0, gone: 0 });
  assert.equal(memory.pens[0]?.previous, undefined, "the first census has no one before it");
  assert.equal(runtime.notes.length, 2, "the pen note and the census saved on it");
  assert.deepEqual(logs, []);
});

test("none when far: 49 blocks from the gate is not read, and another dimension is not read at the gate (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, standAt(runtime, 49, -1), NOTHING);
  assert.equal(runtime.animalCalls.length, 0, "49 blocks: no read");
  await refreshPen(memory, runtime, standAt(runtime, 0, -1, "minecraft:the_nether"), NOTHING);
  assert.equal(runtime.animalCalls.length, 0, "another dimension: no read");
});

test("loaded false past the reach: 48 blocks from the gate is read once, the tool's own reach says not loaded, nothing saved or logged, the last kept (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory, logs } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, standAt(runtime, 1, -1), NOTHING);
  const saved = memory.pens[0]?.census;
  assert.notEqual(saved, undefined, "near: a census");
  runtime.animalsRead = cowsRead(5);
  await clock.advance(30_000);
  await refreshPen(memory, runtime, standAt(runtime, 48, -1), NOTHING);
  assert.equal(runtime.animalCalls.length, 2, "48 blocks is inside the pre-filter: one more read");
  assert.deepEqual(memory.pens[0]?.census, saved, "loaded false by the tool's rule: the last kept, the 5 cows not taken");
  assert.equal(runtime.notes.length, 2, "nothing saved");
  assert.deepEqual(logs, []);
  // The reach edge of a size-3 pen (box and margin 4, by hand: x in -1..1): loaded to 25 blocks along x, not from 26.
  await refreshPen(memory, runtime, standAt(runtime, 30, -1), NOTHING);
  assert.equal(runtime.animalCalls.length, 3, "30 blocks: read once more, at once: the census on the note is the old one, an unloaded attempt hid nothing");
  assert.deepEqual(memory.pens[0]?.census, saved, "30 blocks: not loaded, the last kept");
  await refreshPen(memory, runtime, standAt(runtime, 25, -1), NOTHING);
  assert.deepEqual(shape(memory.pens[0]?.census)?.animals, [{ name: "cow", adults: 5, young: 0 }], "25 blocks: the box is within the reach, the read counts");
});

test("near is pinned: a census exists only within the tool's reach, never at 48 blocks with loaded true (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, standAt(runtime, 48, -1), NOTHING);
  assert.equal(memory.pens[0]?.census, undefined, "48 blocks away the fake answers loaded false: no census");
  await refreshPen(memory, runtime, standAt(runtime, 20, -1), NOTHING);
  assert.notEqual(memory.pens[0]?.census, undefined, "20 blocks away the box is within the reach: a census");
});

test("a read is made once per 30 s after a whole read: the census on the note 29.9 s old hides it, 30.1 s old does not (plan 2026-12-20-ranching-r1-fixes-a2 B3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  await clock.advance(29_900);
  assert.deepEqual(await readOne(refreshPen(memory, runtime, runtime.snapshot, NOTHING)), { kind: "skipped" });
  assert.equal(runtime.animalCalls.length, 1, "not again at 29.9 s");
  await clock.advance(200);
  assert.equal((await readOne(refreshPen(memory, runtime, runtime.snapshot, NOTHING))).kind, "census");
  assert.equal(runtime.animalCalls.length, 2, "again at 30.1 s");
});

test("a census stamped in the future (the wall clock stepped back) does not hide the read (plan 2026-12-20-ranching-r1-fixes-a2 B3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  let wall = Date.parse("2026-12-19T10:00:00.000Z");
  const reader = penReader(memory, NOTHING, () => new Date(wall).toISOString());
  await reader.refresh(runtime, runtime.snapshot);
  wall -= 60_000;
  await reader.refresh(runtime, runtime.snapshot);
  assert.equal(runtime.animalCalls.length, 2, "the census is 60 s ahead of the clock: read, not skipped until the clock catches up");
});

for (const attempt of [
  { name: "is not loaded", later: 10_000, first: "not_loaded", set: (runtime: ReturnType<typeof fencedRuntime>) => { runtime.animalsRead = { loaded: false, groups: [] }; }, fix: (runtime: ReturnType<typeof fencedRuntime>) => { runtime.animalsRead = cowsRead(2); } },
  { name: "fails", later: 1_000, first: "failed", set: (runtime: ReturnType<typeof fencedRuntime>) => { runtime.failAnimals = "[VIEW_ANIMALS_FAILED] the box is busy"; }, fix: (runtime: ReturnType<typeof fencedRuntime>) => { runtime.failAnimals = null; runtime.animalsRead = cowsRead(2); } },
]) {
  test(`an attempt that ${attempt.name} hides no later read: the next read ${attempt.later} ms after it is made and saves the census (plan 2026-12-20-ranching-r1-fixes-a2 B3, cause A)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = fencedRuntime();
    attempt.set(runtime);
    const { memory } = penMemory(runtime);
    await memory.savePen(FENCED);
    assert.equal((await readOne(refreshPen(memory, runtime, runtime.snapshot, NOTHING))).kind, attempt.first);
    attempt.fix(runtime);
    await clock.advance(attempt.later);
    assert.equal((await readOne(refreshPen(memory, runtime, runtime.snapshot, NOTHING))).kind, "census");
    assert.deepEqual(shape(memory.pens[0]?.census)?.animals, [{ name: "cow", adults: 2, young: 0 }]);
    assert.equal(runtime.animalCalls.length, 2);
  });
}

test("a read that does not load the pen keeps the last census; the reload saves the new one (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  runtime.animalsRead = { loaded: false, groups: [] };
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(shape(memory.pens[0]?.census)?.animals, [{ name: "cow", adults: 2, young: 0 }], "unloaded keeps the last");
  assert.equal(runtime.notes.length, 2, "nothing saved for an unloaded read");
  runtime.animalsRead = cowsRead(1);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(shape(memory.pens[0]?.census)?.animals, [{ name: "cow", adults: 1, young: 0 }], "unload then reload");
  assert.deepEqual(shape(memory.pens[0]?.previous)?.animals, [{ name: "cow", adults: 2, young: 0 }], "the census before it is kept");
});

test("stable reads move seenAt in memory and leave changedAt and the note alone (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  let wall = Date.parse("2026-12-19T10:00:00.000Z");
  const reader = penReader(memory, NOTHING, () => new Date(wall).toISOString());
  await reader.refresh(runtime, runtime.snapshot);
  wall += 30_000;
  await reader.refresh(runtime, runtime.snapshot);
  assert.equal(memory.pens[0]?.census?.changedAt, "2026-12-19T10:00:00.000Z", "changedAt set by the first census only");
  assert.equal(memory.pens[0]?.census?.seenAt, "2026-12-19T10:00:30.000Z", "seenAt moved by the stable read");
  assert.equal(runtime.notes.length, 2, "one pen note and one census note: the stable read saves nothing");
});

test("a pen saved while the animal read awaits is newer: the census is not written over it (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  const newer: KnownPen = { ...FENCED, regionId: 9 };
  runtime.viewAnimals = async () => {
    await memory.savePen(newer);
    return cowsRead(2);
  };
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.equal(memory.pens[0]?.regionId, 9, "the newer pen stays");
  assert.equal(memory.pens[0]?.census, undefined, "the stale read is dropped");
});

test("fewer by kind: the census against the one before it, positive only (3 cows, then 1: 2 fewer cow) (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = { loaded: true, groups: [{ name: "cow", age: "adult", inside: 3, near: 0 }, { name: "sheep", age: "adult", inside: 1, near: 0 }] };
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  runtime.animalsRead = { loaded: true, groups: [{ name: "cow", age: "adult", inside: 1, near: 0 }, { name: "sheep", age: "adult", inside: 2, near: 0 }] };
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(fewerSince(memory.pens[0]!), [{ name: "cow", fewer: 2 }]);
});

test("a failed read keeps the last census and is logged once per failure streak (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory, logs } = penMemory(runtime);
  await memory.savePen(FENCED);
  const log = (line: string): void => { logs.push(line); };
  await refreshPen(memory, runtime, runtime.snapshot, log);
  const failure = (line: string) => line.startsWith("could not read the animals of your pen");
  runtime.failAnimals = "[VIEW_ANIMALS_FAILED] the box is busy";
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, log);
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, log);
  assert.deepEqual(shape(memory.pens[0]?.census)?.animals, [{ name: "cow", adults: 2, young: 0 }], "the last census kept");
  assert.equal(logs.filter(failure).length, 1, "one line for the streak");
  runtime.failAnimals = null;
  await refreshPen(memory, runtime, runtime.snapshot, log);
  runtime.failAnimals = "[VIEW_ANIMALS_FAILED] the box is busy again";
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, log);
  assert.equal(logs.filter(failure).length, 2, "a good read ends the streak: the next failure logs again");
});

test("gate missing shown: a gate cell with no fence gate counts once and its open state is unknown; a fence gone counts as gone (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(0);
  const gateKey = areaKey(PEN_GATE.x, PEN_GATE.y, PEN_GATE.z);
  runtime.world.set(gateKey, "oak_fence");
  runtime.openCells.delete(gateKey);
  const ringCell = PEN_PLAN.ring.find((cell) => !PEN_PLAN.gates.some((gate) => gate.x === cell.x && gate.z === cell.z))!;
  runtime.world.set(areaKey(ringCell.x, ringCell.y, ringCell.z), "air");
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(shape(memory.pens[0]?.census), { animals: [], gateOpen: null, gateMissing: 1, gone: 1 });
});

test("zero animals with the gate open is a census (the gate open: true, no animals) (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime(true);
  runtime.animalsRead = { loaded: true, groups: [] };
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(shape(memory.pens[0]?.census), { animals: [], gateOpen: true, gateMissing: 0, gone: 0 });
});

test("a ring cell the read does not cover keeps the last census (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  const saved = memory.pens[0]?.census;
  const ringCell = PEN_PLAN.ring[0];
  runtime.world.set(areaKey(ringCell.x, ringCell.y, ringCell.z), "unloaded");
  runtime.animalsRead = cowsRead(3);
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(memory.pens[0]?.census, saved, "the census of the first read kept");
  assert.equal(runtime.notes.length, 2, "nothing saved for the unread ring");
});

test("an unknown-age animal and a kind with none inside count in neither (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = { loaded: true, groups: [{ name: "cow", age: "unknown", inside: 2, near: 0 }, { name: "cow", age: "adult", inside: 0, near: 3 }, { name: "sheep", age: "adult", inside: 1, near: 0 }] };
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(shape(memory.pens[0]?.census)?.animals, [{ name: "sheep", adults: 1, young: 0 }]);
});

test("one reader per memory: two agents' 30 s timers and failure streaks are apart (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const first = fencedRuntime();
  const second = fencedRuntime();
  first.animalsRead = cowsRead(1);
  second.animalsRead = cowsRead(1);
  const one = penMemory(first).memory;
  const two = penMemory(second).memory;
  await one.savePen(FENCED);
  await two.savePen(FENCED);
  await refreshPen(one, first, first.snapshot, NOTHING);
  await refreshPen(two, second, second.snapshot, NOTHING);
  assert.equal(first.animalCalls.length, 1);
  assert.equal(second.animalCalls.length, 1, "the second agent's first read is not held back by the first's timer");
});

test("censusNow reads inside the 30 s, saves a changed count and restarts the timer (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  await clock.advance(20_000, 1_000);
  runtime.animalsRead = cowsRead(1);
  const answer = await censusNow(memory, runtime, NOTHING);
  assert.equal(answer.kind, "census");
  assert.deepEqual(answer.kind === "census" && shape(answer.census)?.animals, [{ name: "cow", adults: 1, young: 0 }], "a fresh read, not the 20 s old census");
  assert.deepEqual(shape(memory.pens[0]?.previous)?.animals, [{ name: "cow", adults: 2, young: 0 }], "a changed count is saved like refreshPen does");
  await clock.advance(29_999, 1_000);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.equal(runtime.animalCalls.length, 2, "29 999 ms after the read at once: not read again (the first refresh was 49 999 ms ago)");
  await clock.advance(1, 1);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.equal(runtime.animalCalls.length, 3, "30 000 ms after the read at once: read again");
});

for (const loaded of [true, false]) {
  test(`censusNow while a read is in flight shares that read: one animal read, ${loaded ? "a census, no false 'pen changed'" : "not loaded for both asks, the second ask does not read again"} (plan 2026-12-14-animal-farm-herd e3; B3 floor against hammering)`, async () => {
    const runtime = fencedRuntime();
    runtime.animalsRead = loaded ? cowsRead(2) : { loaded: false, groups: [] };
    const { memory } = penMemory(runtime);
    await memory.savePen(FENCED);
    const reading = refreshPen(memory, runtime, runtime.snapshot, NOTHING);
    const answer = await censusNow(memory, runtime, NOTHING);
    assert.equal(answer.kind, loaded ? "census" : "not_loaded");
    assert.equal((await readOne(reading)).kind, answer.kind);
    assert.equal(runtime.animalCalls.length, 1);
  });
}

test("censusNow answers failed when a newer pen was saved during the read, the pen stays as it was, and the reason is logged once per streak (plan 2026-12-14-animal-farm-herd e3; 2026-12-20-ranching-r1-fixes-a2 B3, cause C)", async () => {
  const stale = fencedRuntime();
  const { memory: staleMemory, logs: staleLogs } = penMemory(stale);
  await staleMemory.savePen(FENCED);
  let newer: KnownPen = FENCED;
  stale.viewAnimals = async () => {
    newer = { ...FENCED, regionId: newer.regionId === 9 ? 10 : 9 };
    await staleMemory.savePen(newer);
    return cowsRead(2);
  };
  const logTo = (logs: string[]) => (line: string): void => { logs.push(line); };
  assert.equal((await censusNow(staleMemory, stale, logTo(staleLogs))).kind, "failed", "a newer pen");
  assert.equal(staleMemory.pens[0], newer, "the newer pen stays untouched");
  assert.equal((await censusNow(staleMemory, stale, logTo(staleLogs))).kind, "failed", "another newer pen");
  assert.equal(staleLogs.filter((line) => /the pen note changed while its animals were read/u.test(line)).length, 1, "two answers in a row: one line, saying why");
});

test("a failure of refreshPen and one of censusNow are one streak: one log line (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.failAnimals = "[VIEW_ANIMALS_FAILED] the box is busy";
  const { memory, logs } = penMemory(runtime);
  await memory.savePen(FENCED);
  const log = (line: string): void => { logs.push(line); };
  await refreshPen(memory, runtime, runtime.snapshot, log);
  await censusNow(memory, runtime, log);
  assert.equal(logs.filter((line) => line.startsWith("could not read the animals of your pen")).length, 1);
});

test("censusNow says not loaded (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = { loaded: false, groups: [] };
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  assert.deepEqual(await censusNow(memory, runtime, NOTHING), { kind: "not_loaded" });
  assert.equal(memory.pens[0]?.census, undefined);
});

test("censusNow says failed with the error, and logs once per streak (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.failAnimals = "[VIEW_ANIMALS_FAILED] the box is busy";
  const { memory, logs } = penMemory(runtime);
  await memory.savePen(FENCED);
  const log = (line: string): void => { logs.push(line); };
  const answer = await censusNow(memory, runtime, log);
  assert.equal(answer.kind, "failed");
  assert.match(answer.kind === "failed" ? answer.error : "", /VIEW_ANIMALS_FAILED/);
  await censusNow(memory, runtime, log);
  assert.equal(logs.filter((line) => line.startsWith("could not read the animals of your pen")).length, 1);
});

test("censusNow with no pen says so and reads nothing (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  const { memory } = penMemory(runtime);
  assert.deepEqual(await censusNow(memory, runtime, NOTHING), { kind: "no_pen" });
  assert.equal(runtime.animalCalls.length, 0);
});

test("a changed census whose queued save fails is logged, the memory keeps it, and the next changed count saves (plan 2026-12-21-ranching-r4-prep Task 3, row c)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory, logs } = penMemory(runtime);
  await memory.savePen(FENCED);
  let wall = Date.parse("2026-12-21T10:00:00.000Z");
  const reader = penReader(memory, (line) => { logs.push(line); }, () => new Date(wall).toISOString());
  runtime.failNext.note_save = { error: "disk full" };
  assert.equal((await readOne(reader.refresh(runtime, runtime.snapshot))).kind, "census");
  await until(() => logs.some((line) => line.startsWith("could not save the note of your pen")));
  assert.deepEqual(shape(memory.pens[0]?.census)?.animals, [{ name: "cow", adults: 2, young: 0 }], "the census kept in memory");
  runtime.animalsRead = cowsRead(1);
  wall += 30_000;
  assert.equal((await readOne(reader.refresh(runtime, runtime.snapshot))).kind, "census");
  await until(() => runtime.notes.some((note) => /"adults":1/.test(note.context)));
  assert.match(runtime.notes.at(-1)?.context ?? "", /"adults":1/, "the next changed count is saved");
});

const SAVES_WAITING: [string, KnownPen | "release", RegExp][] = [
  ["a newer pen is saved", { ...FENCED, regionId: 9 }, /"regionId":9/],
  ["a release is saved", "release", /"pens":\[\]/],
];
for (const [label, next, disk] of SAVES_WAITING) {
  test(`a read while ${label} behind a running action keeps nothing and queues no census; the pen saved is in memory and on disk (plan 2026-12-21-ranching-r4-prep Task 3, rows d and e)`, async () => {
    const runtime = fencedRuntime();
    runtime.animalsRead = cowsRead(2);
    const { memory, body } = penMemory(runtime);
    await memory.savePen(FENCED);
    const release = await holdQueue(runtime, body);
    const saving = next === "release" ? memory.dropPen(FENCED) : memory.savePen(next);
    try {
      const answer = started(readOne(refreshPen(memory, runtime, runtime.snapshot, NOTHING)));
      await until(() => answer() !== undefined);
      assert.equal(answer()?.kind, "failed", "a pen note is being saved: the read answers failed");
      assert.equal(memory.pens[0]?.census, undefined, "nothing kept");
    } finally {
      await release();
    }
    assert.equal(await saving, true);
    assert.deepEqual(memory.pens, next === "release" ? [] : [next], "the pen saved is in memory");
    assert.equal(runtime.notes.length, 2, "the pen note and no census note");
    assert.match(runtime.notes[1]?.context ?? "", disk);
    assert.doesNotMatch(runtime.notes[1]?.context ?? "", /"census"/);
  });
}

test("two changed censuses read while the queue is held are both answered at once, and the disk ends with the later one (plan 2026-12-21-ranching-r4-prep Task 3, row f)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory, body } = penMemory(runtime);
  await memory.savePen(FENCED);
  const release = await holdQueue(runtime, body);
  try {
    const first = started(censusNow(memory, runtime, NOTHING));
    await until(() => first() !== undefined);
    assert.equal(first()?.kind, "census", "the first census answered while held");
    runtime.animalsRead = cowsRead(1);
    const second = started(censusNow(memory, runtime, NOTHING));
    await until(() => second() !== undefined);
    assert.equal(second()?.kind, "census", "the second census answered while held");
    assert.deepEqual(shape(memory.pens[0]?.census)?.animals, [{ name: "cow", adults: 1, young: 0 }]);
  } finally {
    await release();
  }
  await until(() => runtime.notes.length === 3);
  assert.match(runtime.notes[2]?.context ?? "", /"adults":1/, "the disk ends with the later census");
  assert.deepEqual(shape(memory.pens[0]?.census)?.animals, [{ name: "cow", adults: 1, young: 0 }], "the first census's save did not bring the older count back in memory");
});

test("a pen save that starts while the animals are read makes the read answer failed and keep nothing (plan 2026-12-21-ranching-r4-prep Task 3, row i)", async () => {
  const runtime = fencedRuntime();
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  const newer: KnownPen = { ...FENCED, regionId: 9 };
  const saves: Promise<boolean>[] = [];
  runtime.viewAnimals = async () => {
    saves.push(memory.savePen(newer));
    return cowsRead(2);
  };
  const answer = await readOne(refreshPen(memory, runtime, runtime.snapshot, NOTHING));
  assert.equal(answer.kind, "failed", "the pen note was being saved while the animals were read");
  assert.equal(memory.pens[0]?.census, undefined, "nothing kept");
  assert.deepEqual(await Promise.all(saves), [true]);
  assert.equal(memory.pens[0]?.regionId, 9);
});

for (const how of ["stopped", "died"] as const) {
  test(`a census queued behind a running action is saved when that action is ${how}, and the next read works (plan 2026-12-21-ranching-r4-prep Task 3, row j)`, async () => {
    const runtime = fencedRuntime();
    runtime.animalsRead = cowsRead(2);
    const { memory, body } = penMemory(runtime);
    await memory.savePen(FENCED);
    const release = await holdQueue(runtime, body);
    const answer = started(readOne(refreshPen(memory, runtime, runtime.snapshot, NOTHING)));
    try {
      await until(() => answer() !== undefined);
      assert.equal(answer()?.kind, "census", "answered while the queue is held");
      assert.deepEqual(shape(memory.pens[0]?.census)?.animals, [{ name: "cow", adults: 2, young: 0 }], "kept in memory at once");
      if (how === "died") runtime.die("test");
    } finally {
      await release();
    }
    await until(() => runtime.notes.length === 2);
    assert.match(runtime.notes[1]?.context ?? "", /"adults":2/, "the census of the step that ended is saved");
    runtime.animalsRead = cowsRead(1);
    assert.equal((await censusNow(memory, runtime, NOTHING)).kind, "census", "the next read works");
    await until(() => runtime.notes.length === 3);
    assert.match(runtime.notes[2]?.context ?? "", /"adults":1/);
  });
}

test("a pen save that is refused or thrown still leaves penSaves at 0, so a read after it is not held at failed (plan 2026-12-21-ranching-r4-prep Task 3, row k, T6)", async () => {
  for (const outcome of ["succeeds", "is refused", "throws"] as const) {
    const runtime = fencedRuntime();
    runtime.animalsRead = cowsRead(2);
    const { memory } = penMemory(runtime);
    if (outcome === "is refused") runtime.failNext.note_save = { error: "disk full" };
    if (outcome === "throws") runtime.throwNext.note_save = "disk gone";
    await memory.savePen(FENCED);
    assert.equal(memory.penSaves, 0, `${outcome}: no save pending once it answers`);
    // A pen not saved is not in memory, so the read skips; it must not answer "failed" for a save still pending.
    assert.equal((await readOne(refreshPen(memory, runtime, runtime.snapshot, NOTHING))).kind, outcome === "succeeds" ? "census" : "skipped", `${outcome}: the read is not held by a save`);
  }
});

test("two pen saves at once: the second answers false and is logged, penSaves is 1 while the first is queued and 0 once it answered, so a read after it answers census (plan 2026-12-21-several-pens Task 1, D1 over ranching-r4-prep Task 3 row k step 3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory, body, logs } = penMemory(runtime);
  await memory.savePen(FENCED);
  const release = await holdQueue(runtime, body);
  const first = memory.savePen({ ...FENCED, regionId: 8 });
  const second = memory.savePen({ ...FENCED, regionId: 9 });
  assert.equal(await second, false, "the second save is refused at once");
  assert.ok(logs.includes("a pen note is already being saved"), "and logged");
  assert.equal(memory.penSaves, 1, "only the first save counted while queued");
  await release();
  assert.equal(await first, true);
  assert.equal(memory.pens[0]?.regionId, 8, "the pen of the save that succeeded");
  assert.equal(memory.penSaves, 0, "the first answered");
  assert.equal((await readOne(refreshPen(memory, runtime, runtime.snapshot, NOTHING))).kind, "census", "a read after it answered");
});

test("two pens within 48 blocks, neither seen: both are read, the nearer first, one after the other (plan 2026-12-21-several-pens Task 2, row a)", async () => {
  const { runtime, memory } = await twoPens(4, 2);
  const answers = await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(answers.map((entry) => entry.key), [penKey(FENCED), penKey(SECOND_PEN)], "the nearer pen first, not the list's order");
  assert.deepEqual(answers.map((entry) => entry.answer.kind), ["census", "census"]);
  assert.deepEqual(memory.pens.map((pen) => shape(pen.census)?.animals), [[{ name: "cow", adults: 2, young: 0 }], [{ name: "cow", adults: 4, young: 0 }]], "each pen keeps its own census");
});

test("a pen seen 10 s ago is not read again while the other is (plan 2026-12-21-several-pens Task 2, row b)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, memory } = await twoPens(4, 2);
  const nearer = memory.pens.find((pen) => penKey(pen) === penKey(FENCED))!;
  assert.equal((await censusNow(memory, runtime, NOTHING, nearer)).kind, "census");
  await clock.advance(10_000);
  const answers = await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(answers.map((entry) => entry.key), [penKey(SECOND_PEN)], "only the pen not seen under 30 s ago");
});

test("a pen 60 blocks away is not read, a pen of another dimension is not read (plan 2026-12-21-several-pens Task 2, row c)", async () => {
  const { runtime, memory } = await twoPens(4, 2);
  assert.equal(await memory.savePen({ ...SECOND_PEN, gate: { x: 60, y: 64, z: -1 }, regionId: 9 }), true);
  assert.equal(await memory.savePen({ ...SECOND_PEN, gate: { x: 5, y: 64, z: -1 }, dimension: "minecraft:the_nether", regionId: 10 }), true);
  const answers = await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.equal(answers.length, 2, "the two near pens of this dimension: no read of the far pen or of the other dimension's pen");
});

test("a census of one pen while a pens note is being saved answers failed, keeps nothing and queues nothing (plan 2026-12-21-several-pens Task 2, row d)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory, body } = penMemory(runtime);
  await memory.savePen(FENCED);
  const release = await holdQueue(runtime, body);
  const saving = memory.savePen(SECOND_PEN);
  try {
    const answer = started(refreshPen(memory, runtime, runtime.snapshot, NOTHING));
    await until(() => answer() !== undefined);
    assert.deepEqual(answer()?.map((entry) => [entry.key, entry.answer]), [[penKey(FENCED), { kind: "failed", error: "the pen note is being saved" }]]);
    assert.equal(memory.pens[0]?.census, undefined, "nothing kept");
  } finally {
    await release();
  }
  assert.equal(await saving, true);
  assert.equal(runtime.notes.length, 2, "the first pens note and the one with both pens: no census note");
  assert.doesNotMatch(runtime.notes[1]?.context ?? "", /"census"/);
});

test("a pen dropped while its animals are read answers failed, and the census of the pen read before it is kept (plan 2026-12-21-several-pens Task 2, row e)", async () => {
  const { runtime, memory } = await twoPens(4, 2);
  const { viewAnimals } = runtime;
  runtime.viewAnimals = async (min, max, margin) => {
    const read = await viewAnimals.call(runtime, min, max, margin);
    if (min.x === SECOND_PLAN.inside.min.x) assert.equal(await memory.dropPen(SECOND_PEN), true);
    return read;
  };
  const answers = await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  assert.deepEqual(answers.map((entry) => entry.answer.kind), ["census", "failed"]);
  assert.match(JSON.stringify(answers[1]?.answer), /the pen note changed while its animals were read/u);
  assert.deepEqual(memory.pens.map((pen) => [penKey(pen), shape(pen.census)?.animals]), [[penKey(FENCED), [{ name: "cow", adults: 4, young: 0 }]]], "the dropped pen is gone, the other keeps its census");
});

test("an unchanged read keeps its stamp on the pen: a refresh 10 s later reads nothing and the line says 0 min ago (plan 2026-12-21-several-pens Task 2, row f)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, memory } = await twoPens(4, 2);
  await refreshPen(memory, runtime, runtime.snapshot, NOTHING);
  await clock.advance(30_000);
  assert.equal((await refreshPen(memory, runtime, runtime.snapshot, NOTHING)).length, 2, "30 s later both are read again: unchanged counts");
  const notes = runtime.notes.length;
  await clock.advance(10_000);
  assert.deepEqual(await refreshPen(memory, runtime, runtime.snapshot, NOTHING), [], "10 s after: nothing to read");
  assert.equal(runtime.notes.length, notes, "an unchanged read writes no note");
  const line = pensLine(memory.pens, runtime.snapshot.position, Date.now(), runtime.snapshot.dimension) ?? "";
  assert.equal(line.match(/0 min ago/gu)?.length, 2, line);
});

test("censusNow of null answers no_pen and of nothing answers the first pen of the list (plan 2026-12-21-several-pens Task 2, row n)", async () => {
  const { runtime, memory } = await twoPens(4, 2);
  assert.deepEqual(await censusNow(memory, runtime, NOTHING, null), { kind: "no_pen" });
  assert.equal(runtime.animalCalls.length, 0, "no read for null");
  const answer = await censusNow(memory, runtime, NOTHING);
  assert.deepEqual(answer.kind === "census" && shape(answer.census)?.animals, [{ name: "cow", adults: 2, young: 0 }], "pens[0] is the farther pen, which holds 2");
});
