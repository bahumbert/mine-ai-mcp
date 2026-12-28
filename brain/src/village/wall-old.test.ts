// The old stretches of a wall (collaboration S5, Task 20, spec D9): the bot's own noted cells that now lie on an inner edge of
// the land, offered once nothing of the new line is left to build, and what the watch drops from the note.
import assert from "node:assert/strict";
import test from "node:test";
import { areaKey } from "../runtime-client.ts";
import type { SignClaimFact } from "../runtime-signs.ts";
import type { ProtectedArea } from "../runtime-types.ts";
import type { FakeRuntime } from "../testing.ts";
import type { BuiltCell } from "./notes.ts";
import { cellsIn, claimOf, DIM, EAST_WALL, HOME, HOME_ROW, HOST, MEMBER_HOME, plotRow, readWhole, SELF, VILLAGE, wallUp, world } from "./wall-fixtures.test.ts";
import { type Column, range } from "./wall-line.ts";
import { newWallMemo } from "./wall-memo.ts";
import { readWall } from "./wall-read.ts";
import type { WallFacts } from "./wall-runs.ts";
import { type WallContext, wallSite } from "./wall-site.ts";
import { addBuiltCells, newWallReader, readVillageWall, type WallReader } from "./wall-watch.ts";

/** The home's ring: the outermost columns of its plot, x and z from -10 to 10. */
const HOME_RING: readonly Column[] = [
  ...range(-10, 10).flatMap((x) => [{ x, z: -10 }, { x, z: 10 }]),
  ...range(-9, 9).flatMap((z) => [{ x: -10, z }, { x: 10, z }]),
];
/** The home's gate, on its north side. */
const HOME_GATE: Column = { x: 0, z: -10 };
/** The member's gate, on the north side of its plot. */
const MEMBER_GATE: Column = { x: 11, z: -10 };
/** The three old stretches of the home's east edge, the shared side. */
const OLD_EAST = ["old 10,-9", "old 10,-2", "old 10,5"];

function contextOf(runtime: FakeRuntime, areas: readonly ProtectedArea[], built: readonly BuiltCell[], over: Partial<WallContext> = {}): WallContext {
  return { source: runtime, self: SELF, dimension: DIM, at: HOST, home: HOME, areas, claims: [], lightBlock: "torch", built, ...over };
}

/** A fence gate on a line column, the cell above it open. */
function putGate(runtime: FakeRuntime, { x, z }: Column): void {
  runtime.world.set(areaKey(x, 64, z), "oak_fence_gate");
  runtime.world.set(areaKey(x, 65, z), "air");
}

/** Every line column of {@link VILLAGE} walled 2 high but the columns of `open`, with the two gates standing. */
function lineUp(runtime: FakeRuntime, areas: readonly ProtectedArea[], open: readonly Column[] = []): void {
  const line = wallSite(contextOf(runtime, areas, []))!.line;
  const left = new Set(open.map((column) => `${column.x},${column.z}`));
  wallUp(runtime, line.filter((column) => !left.has(`${column.x},${column.z}`)));
  putGate(runtime, HOME_GATE);
  putGate(runtime, MEMBER_GATE);
}

const idsOf = (facts: WallFacts): string[] => facts.old.map((old) => old.id);
const columnsOf = (facts: WallFacts): string[] => facts.old.flatMap((old) => old.columns.map((column) => `${column.x},${column.z}`));

test("a plot added beside a walled home: the old side's columns are old, the end columns still on the line are not, the new edge is missing and only its own gate is missing", async () => {
  const runtime = world();
  wallUp(runtime, HOME_RING);
  putGate(runtime, HOME_GATE);
  const built = cellsIn(HOME_RING);
  const facts = await readWhole(contextOf(runtime, VILLAGE, built));
  assert.deepEqual(idsOf(facts), OLD_EAST);
  assert.deepEqual(columnsOf(facts), range(-9, 9).map((z) => `10,${z}`), "the end columns (10,-10) and (10,10) are on the line");
  assert.ok(facts.runs.some((run) => run.state === "to_build" && run.from.x > 10), "the new edge is missing");
  const missing = facts.gates.filter((gate) => !gate.standing);
  assert.deepEqual(missing.map((gate) => [gate.x > 10, gate.cut]), [[true, undefined]], "one missing gate, on the new edge, none cut in the old wall");
  assert.equal(facts.takeDownDue, false, "the new wall is not built yet");
});

test("the new edge built with its gate: the take-down is due, the old stretches the same", async () => {
  const runtime = world();
  wallUp(runtime, HOME_RING);
  lineUp(runtime, VILLAGE);
  const facts = await readWhole(contextOf(runtime, VILLAGE, cellsIn(HOME_RING)));
  assert.equal(facts.takeDownDue, true);
  assert.deepEqual(idsOf(facts), OLD_EAST);
});

test("the take-down is not due while a stretch of the line or a line gate is still to build, but due with only gaps left", async () => {
  const cases = [
    { name: "a stretch to build", arrange: (runtime: FakeRuntime) => lineUp(runtime, VILLAGE, [{ x: -5, z: 10 }]), due: false },
    { name: "a gate not standing", arrange: (runtime: FakeRuntime) => { lineUp(runtime, VILLAGE); runtime.world.set(areaKey(MEMBER_GATE.x, 64, MEMBER_GATE.z), "air"); }, due: false },
    // Water 2 deep under the line: a gap, which nothing can build.
    { name: "a water gap only", arrange: (runtime: FakeRuntime) => { lineUp(runtime, VILLAGE, [{ x: -5, z: 10 }]); for (const y of [62, 63]) runtime.world.set(areaKey(-5, y, 10), "water"); }, due: true },
    { name: "a water gap beside a column to build", arrange: (runtime: FakeRuntime) => { lineUp(runtime, VILLAGE, [{ x: -5, z: 10 }, { x: -4, z: 10 }]); for (const y of [62, 63]) runtime.world.set(areaKey(-5, y, 10), "water"); }, due: false },
  ];
  for (const { name, arrange, due } of cases) {
    const runtime = world();
    wallUp(runtime, EAST_WALL);
    arrange(runtime);
    const facts = await readWhole(contextOf(runtime, VILLAGE, cellsIn(EAST_WALL)));
    assert.equal(facts.takeDownDue, due, name);
    assert.deepEqual(idsOf(facts), OLD_EAST, name);
  }
});

test("the take-down is not due before every column and inner run has been read", async () => {
  const runtime = world();
  lineUp(runtime, VILLAGE);
  wallUp(runtime, EAST_WALL);
  runtime.world.set(areaKey(10, 64, 0), "unloaded");
  const facts = await readWall(contextOf(runtime, VILLAGE, cellsIn(EAST_WALL)), newWallMemo(), 0);
  assert.equal(facts?.complete, false);
  assert.equal(facts?.takeDownDue, false);
});

test("a noted cell of another member's plot edge is old too, and a noted cell off the land is kept and never offered", async () => {
  const runtime = world();
  const theirs = range(-9, -3).map((z) => ({ x: 11, z }));
  const away: BuiltCell[] = [{ x: 40, y: 64, z: 40, block: "cobblestone" }];
  wallUp(runtime, theirs);
  runtime.world.set(areaKey(40, 64, 40), "cobblestone");
  lineUp(runtime, VILLAGE);
  const facts = await readWhole(contextOf(runtime, VILLAGE, [...cellsIn(theirs), ...away]));
  assert.deepEqual(columnsOf(facts).sort(), theirs.map((column) => `${column.x},${column.z}`).sort());
  assert.equal(facts.takeDownDue, true);
});

test("a noted cell in a signed house is not offered", async () => {
  const runtime = world();
  wallUp(runtime, EAST_WALL);
  lineUp(runtime, VILLAGE);
  const claim: SignClaimFact = claimOf("ana", { x: 9, y: 64, z: -2 }, { x: 15, y: 67, z: 4 }, "structure");
  const facts = await readWhole(contextOf(runtime, VILLAGE, cellsIn(EAST_WALL), { claims: [claim] }));
  assert.deepEqual(columnsOf(facts), [...range(-9, -3), ...range(5, 9)].map((z) => `10,${z}`));
});

test("an old stretch of a partly noted column holds only the noted cells that still hold their block", async () => {
  const runtime = world();
  wallUp(runtime, EAST_WALL);
  lineUp(runtime, VILLAGE);
  runtime.world.set(areaKey(10, 65, -9), "poppy");
  const facts = await readWhole(contextOf(runtime, VILLAGE, cellsIn([{ x: 10, z: -9 }])));
  assert.deepEqual(facts.old, [{ id: "old 10,-9", columns: [{ x: 10, z: -9 }], cells: [{ x: 10, y: 64, z: -9, block: "cobblestone" }] }]);
});

/** A reader whose note holds `built`, and the lists its saves were given. */
function readerWith(built: readonly BuiltCell[]): { reader: WallReader; saved: BuiltCell[][] } {
  const reader = newWallReader();
  addBuiltCells(reader, built);
  return { reader, saved: [] };
}

/** The watch's passes through the reader until the wall it reads is complete, as agent-memory runs them. */
async function watch(runtime: FakeRuntime, areas: readonly ProtectedArea[], reader: WallReader, saved: BuiltCell[][]): Promise<WallFacts> {
  // Every call reads, whatever the reader's last read time: the passes of one watch after another restart at 0.
  const input = { source: runtime, self: SELF, home: HOME, snapshot: { position: HOST, dimension: DIM }, areas, claims: [], lightBlock: "torch", periodMs: Number.NEGATIVE_INFINITY, log: () => undefined, keepBuilt: (cells: readonly BuiltCell[]) => { saved.push([...cells]); addBuiltCells(reader, cells); } };
  for (let pass = 0; pass < 12; pass += 1) {
    await readVillageWall(reader, input, pass, () => undefined);
    // At least two passes, so a layout just changed is read before its facts are judged.
    if (pass > 0 && reader.facts?.complete === true) return reader.facts;
  }
  assert.fail("the wall is not complete after 12 passes");
}

test("the watch drops from the note a noted cell of an old side that no longer holds its block, and keeps an unloaded one", async () => {
  const runtime = world();
  wallUp(runtime, EAST_WALL);
  lineUp(runtime, VILLAGE);
  runtime.world.set(areaKey(10, 65, -9), "air");
  runtime.world.set(areaKey(10, 64, 0), "stone");
  const { reader, saved } = readerWith(cellsIn(EAST_WALL));
  await watch(runtime, VILLAGE, reader, saved);
  const keys = reader.built.map((cell) => `${cell.x},${cell.y},${cell.z}`);
  assert.equal(keys.includes("10,65,-9"), false);
  assert.equal(keys.includes("10,64,0"), false, "a block of another name is not the bot's own any more");
  assert.equal(reader.built.length, cellsIn(EAST_WALL).length - 2);
  assert.ok(saved.length > 0 && saved.at(-1)!.length === reader.built.length, "the note is saved without them");
  const blind = readerWith(cellsIn(EAST_WALL));
  runtime.world.set(areaKey(10, 64, 0), "unloaded");
  await readVillageWall(blind.reader, { source: runtime, self: SELF, home: HOME, snapshot: { position: HOST, dimension: DIM }, areas: VILLAGE, claims: [], lightBlock: "torch", periodMs: 0, log: () => undefined, keepBuilt: () => undefined }, 0, () => undefined);
  assert.ok(blind.reader.built.some((cell) => cell.x === 10 && cell.z === 0), "an unloaded cell stays noted");
});

test("a member's home row missing for one read: nothing offered and the note unchanged", async () => {
  const farm = plotRow("bob", "farm", { x: 0, y: 64, z: 17 }, 40, 1);
  const runtime = world();
  wallUp(runtime, EAST_WALL);
  const { reader, saved } = readerWith(cellsIn(EAST_WALL));
  const whole = await watch(runtime, [HOME_ROW, MEMBER_HOME, farm], reader, saved);
  assert.ok(whole.old.length > 0, "with every row the old side is old");
  const missing = await watch(runtime, [HOME_ROW, farm], reader, saved);
  assert.deepEqual(missing.old, []);
  assert.deepEqual(reader.built, cellsIn(EAST_WALL));
  assert.deepEqual(saved, []);
});

test("a farm released: its wall is left standing and nothing is offered, the note unchanged", async () => {
  const farm = plotRow(SELF, "farm", { x: 0, y: 64, z: 17 }, 40, 1, false);
  const ring: Column[] = [...range(-6, 6).map((x) => ({ x, z: 23 })), ...range(12, 22).map((z) => ({ x: -6, z }))];
  const runtime = world();
  wallUp(runtime, ring);
  const { reader, saved } = readerWith(cellsIn(ring));
  const areas = [HOME_ROW, MEMBER_HOME, farm];
  assert.deepEqual((await watch(runtime, areas, reader, saved)).old, [], "on the line, so not old");
  const released = await watch(runtime, VILLAGE, reader, saved);
  assert.deepEqual(released.old, []);
  assert.deepEqual(reader.built, cellsIn(ring));
  assert.deepEqual(saved, []);
});
