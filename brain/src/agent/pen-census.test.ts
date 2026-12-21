// The pen census (plan 2026-12-14-animal-farm-herd Task e3): a read of the pen's animals, gate and fences, before a goal call while near.
import assert from "node:assert/strict";
import test from "node:test";
import { fewerSince, type KnownPen } from "../memory.ts";
import { areaKey } from "../runtime-client.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FENCED, PEN_GATE, PEN_PLAN, cowsRead, fencedRuntime, penMemory, shape, standAt } from "./pen-census-fixtures.test.ts";
import { censusNow, penReader, refreshPen } from "./pen-census.ts";

const NOTHING = (): void => undefined;

test("a census is saved when near the pen: the animals inside it, the gate shut and no fence gone (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2, 1);
  const { memory, logs } = penMemory(runtime);
  assert.equal(await memory.savePen(FENCED), true);
  await refreshPen(memory, runtime, runtime.snapshot, 0, NOTHING);
  assert.deepEqual(runtime.animalCalls, [{ min: PEN_PLAN.inside.min, max: PEN_PLAN.inside.max, margin: 4 }], "the inside box with a margin of 4");
  assert.deepEqual(shape(memory.pen?.census), { animals: [{ name: "cow", adults: 2, young: 1 }], gateOpen: false, gateMissing: 0, gone: 0 });
  assert.equal(memory.pen?.previous, undefined, "the first census has no one before it");
  assert.equal(runtime.notes.length, 2, "the pen note and the census saved on it");
  assert.deepEqual(logs, []);
});

test("none when far: 49 blocks from the gate is not read, and another dimension is not read at the gate (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, standAt(runtime, 49, -1), 0, NOTHING);
  assert.equal(runtime.animalCalls.length, 0, "49 blocks: no read");
  await refreshPen(memory, runtime, standAt(runtime, 0, -1, "minecraft:the_nether"), 0, NOTHING);
  assert.equal(runtime.animalCalls.length, 0, "another dimension: no read");
});

test("loaded false past the reach: 48 blocks from the gate is read once, the tool's own reach says not loaded, nothing saved or logged, the last kept (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory, logs } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, standAt(runtime, 1, -1), monotonicNow(), NOTHING);
  const saved = memory.pen?.census;
  assert.notEqual(saved, undefined, "near: a census");
  runtime.animalsRead = cowsRead(5);
  await clock.advance(30_000);
  await refreshPen(memory, runtime, standAt(runtime, 48, -1), monotonicNow(), NOTHING);
  assert.equal(runtime.animalCalls.length, 2, "48 blocks is inside the pre-filter: one more read");
  assert.deepEqual(memory.pen?.census, saved, "loaded false by the tool's rule: the last kept, the 5 cows not taken");
  assert.equal(runtime.notes.length, 2, "nothing saved");
  assert.deepEqual(logs, []);
  // The reach edge of a size-3 pen (box and margin 4, by hand: x in -1..1): loaded to 25 blocks along x, not from 26.
  await refreshPen(memory, runtime, standAt(runtime, 30, -1), monotonicNow(), NOTHING);
  assert.equal(runtime.animalCalls.length, 3, "30 blocks: read once more, at once: the census on the note is the old one, an unloaded attempt hid nothing");
  assert.deepEqual(memory.pen?.census, saved, "30 blocks: not loaded, the last kept");
  await refreshPen(memory, runtime, standAt(runtime, 25, -1), monotonicNow(), NOTHING);
  assert.deepEqual(shape(memory.pen?.census)?.animals, [{ name: "cow", adults: 5, young: 0 }], "25 blocks: the box is within the reach, the read counts");
});

test("near is pinned: a census exists only within the tool's reach, never at 48 blocks with loaded true (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, standAt(runtime, 48, -1), 0, NOTHING);
  assert.equal(memory.pen?.census, undefined, "48 blocks away the fake answers loaded false: no census");
  await refreshPen(memory, runtime, standAt(runtime, 20, -1), 30_000, NOTHING);
  assert.notEqual(memory.pen?.census, undefined, "20 blocks away the box is within the reach: a census");
});

test("a read is made once per 30 s after a whole read: the census on the note 29.9 s old hides it, 30.1 s old does not (plan 2026-12-20-ranching-r1-fixes-a2 B3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  await clock.advance(29_900);
  assert.deepEqual(await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING), { kind: "skipped" });
  assert.equal(runtime.animalCalls.length, 1, "not again at 29.9 s");
  await clock.advance(200);
  assert.equal((await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING)).kind, "census");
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
    assert.equal((await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING)).kind, attempt.first);
    attempt.fix(runtime);
    await clock.advance(attempt.later);
    assert.equal((await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING)).kind, "census");
    assert.deepEqual(shape(memory.pen?.census)?.animals, [{ name: "cow", adults: 2, young: 0 }]);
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
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  runtime.animalsRead = { loaded: false, groups: [] };
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  assert.deepEqual(shape(memory.pen?.census)?.animals, [{ name: "cow", adults: 2, young: 0 }], "unloaded keeps the last");
  assert.equal(runtime.notes.length, 2, "nothing saved for an unloaded read");
  runtime.animalsRead = cowsRead(1);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  assert.deepEqual(shape(memory.pen?.census)?.animals, [{ name: "cow", adults: 1, young: 0 }], "unload then reload");
  assert.deepEqual(shape(memory.pen?.previous)?.animals, [{ name: "cow", adults: 2, young: 0 }], "the census before it is kept");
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
  assert.equal(memory.pen?.census?.changedAt, "2026-12-19T10:00:00.000Z", "changedAt set by the first census only");
  assert.equal(memory.pen?.census?.seenAt, "2026-12-19T10:00:30.000Z", "seenAt moved by the stable read");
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
  await refreshPen(memory, runtime, runtime.snapshot, 0, NOTHING);
  assert.equal(memory.pen?.regionId, 9, "the newer pen stays");
  assert.equal(memory.pen?.census, undefined, "the stale read is dropped");
});

test("fewer by kind: the census against the one before it, positive only (3 cows, then 1: 2 fewer cow) (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = { loaded: true, groups: [{ name: "cow", age: "adult", inside: 3, near: 0 }, { name: "sheep", age: "adult", inside: 1, near: 0 }] };
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  runtime.animalsRead = { loaded: true, groups: [{ name: "cow", age: "adult", inside: 1, near: 0 }, { name: "sheep", age: "adult", inside: 2, near: 0 }] };
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  assert.deepEqual(fewerSince(memory.pen!), [{ name: "cow", fewer: 2 }]);
});

test("a failed read keeps the last census and is logged once per failure streak (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory, logs } = penMemory(runtime);
  await memory.savePen(FENCED);
  const log = (line: string): void => { logs.push(line); };
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), log);
  const failure = (line: string) => line.startsWith("could not read the animals of your pen");
  runtime.failAnimals = "[VIEW_ANIMALS_FAILED] the box is busy";
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), log);
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), log);
  assert.deepEqual(shape(memory.pen?.census)?.animals, [{ name: "cow", adults: 2, young: 0 }], "the last census kept");
  assert.equal(logs.filter(failure).length, 1, "one line for the streak");
  runtime.failAnimals = null;
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), log);
  runtime.failAnimals = "[VIEW_ANIMALS_FAILED] the box is busy again";
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), log);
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
  await refreshPen(memory, runtime, runtime.snapshot, 0, NOTHING);
  assert.deepEqual(shape(memory.pen?.census), { animals: [], gateOpen: null, gateMissing: 1, gone: 1 });
});

test("zero animals with the gate open is a census (the gate open: true, no animals) (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime(true);
  runtime.animalsRead = { loaded: true, groups: [] };
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, 0, NOTHING);
  assert.deepEqual(shape(memory.pen?.census), { animals: [], gateOpen: true, gateMissing: 0, gone: 0 });
});

test("a ring cell the read does not cover keeps the last census (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  const saved = memory.pen?.census;
  const ringCell = PEN_PLAN.ring[0];
  runtime.world.set(areaKey(ringCell.x, ringCell.y, ringCell.z), "unloaded");
  runtime.animalsRead = cowsRead(3);
  await clock.advance(30_000);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  assert.deepEqual(memory.pen?.census, saved, "the census of the first read kept");
  assert.equal(runtime.notes.length, 2, "nothing saved for the unread ring");
});

test("an unknown-age animal and a kind with none inside count in neither (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = { loaded: true, groups: [{ name: "cow", age: "unknown", inside: 2, near: 0 }, { name: "cow", age: "adult", inside: 0, near: 3 }, { name: "sheep", age: "adult", inside: 1, near: 0 }] };
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  await refreshPen(memory, runtime, runtime.snapshot, 0, NOTHING);
  assert.deepEqual(shape(memory.pen?.census)?.animals, [{ name: "sheep", adults: 1, young: 0 }]);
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
  await refreshPen(one, first, first.snapshot, 0, NOTHING);
  await refreshPen(two, second, second.snapshot, 1_000, NOTHING);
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
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  await clock.advance(20_000, 1_000);
  runtime.animalsRead = cowsRead(1);
  const answer = await censusNow(memory, runtime, NOTHING);
  assert.equal(answer.kind, "census");
  assert.deepEqual(answer.kind === "census" && shape(answer.census)?.animals, [{ name: "cow", adults: 1, young: 0 }], "a fresh read, not the 20 s old census");
  assert.deepEqual(shape(memory.pen?.previous)?.animals, [{ name: "cow", adults: 2, young: 0 }], "a changed count is saved like refreshPen does");
  await clock.advance(29_999, 1_000);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  assert.equal(runtime.animalCalls.length, 2, "29 999 ms after the read at once: not read again (the first refresh was 49 999 ms ago)");
  await clock.advance(1, 1);
  await refreshPen(memory, runtime, runtime.snapshot, monotonicNow(), NOTHING);
  assert.equal(runtime.animalCalls.length, 3, "30 000 ms after the read at once: read again");
});

for (const loaded of [true, false]) {
  test(`censusNow while a read is in flight shares that read: one animal read, ${loaded ? "a census, no false 'pen changed'" : "not loaded for both asks, the second ask does not read again"} (plan 2026-12-14-animal-farm-herd e3; B3 floor against hammering)`, async () => {
    const runtime = fencedRuntime();
    runtime.animalsRead = loaded ? cowsRead(2) : { loaded: false, groups: [] };
    const { memory } = penMemory(runtime);
    await memory.savePen(FENCED);
    const reading = refreshPen(memory, runtime, runtime.snapshot, 0, NOTHING);
    const answer = await censusNow(memory, runtime, NOTHING);
    assert.equal(answer.kind, loaded ? "census" : "not_loaded");
    assert.equal((await reading).kind, answer.kind);
    assert.equal(runtime.animalCalls.length, 1);
  });
}

test("censusNow answers failed when a newer pen was saved during the read or the census cannot be saved, the pen stays as it was, and the reason is logged once per streak (plan 2026-12-14-animal-farm-herd e3; 2026-12-20-ranching-r1-fixes-a2 B3, cause C)", async () => {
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
  assert.equal(staleMemory.pen, newer, "the newer pen stays untouched");
  assert.equal((await censusNow(staleMemory, stale, logTo(staleLogs))).kind, "failed", "another newer pen");
  assert.equal(staleLogs.filter((line) => /the pen note changed while its animals were read/u.test(line)).length, 1, "two answers in a row: one line, saying why");
  const unsaved = fencedRuntime();
  unsaved.animalsRead = cowsRead(2);
  const { memory: unsavedMemory, logs: unsavedLogs } = penMemory(unsaved);
  await unsavedMemory.savePen(FENCED);
  const before = unsavedMemory.pen;
  unsavedMemory.savePen = async () => false;
  assert.equal((await censusNow(unsavedMemory, unsaved, logTo(unsavedLogs))).kind, "failed", "a refused save");
  assert.equal(unsavedMemory.pen, before, "no census kept that was not saved");
  assert.equal(unsavedLogs.filter((line) => /the census could not be saved on the pen note/u.test(line)).length, 1, "the refused save names itself");
});

test("a failure of refreshPen and one of censusNow are one streak: one log line (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.failAnimals = "[VIEW_ANIMALS_FAILED] the box is busy";
  const { memory, logs } = penMemory(runtime);
  await memory.savePen(FENCED);
  const log = (line: string): void => { logs.push(line); };
  await refreshPen(memory, runtime, runtime.snapshot, 0, log);
  await censusNow(memory, runtime, log);
  assert.equal(logs.filter((line) => line.startsWith("could not read the animals of your pen")).length, 1);
});

test("censusNow says not loaded (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = { loaded: false, groups: [] };
  const { memory } = penMemory(runtime);
  await memory.savePen(FENCED);
  assert.deepEqual(await censusNow(memory, runtime, NOTHING), { kind: "not_loaded" });
  assert.equal(memory.pen?.census, undefined);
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
