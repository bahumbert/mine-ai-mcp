// The `wall` step's take-down (collaboration S5, Task 20, spec D9): what it digs of the bot's own old wall, when it is
// refused, and what a stop, a death or a refused dig leaves behind.
import assert from "node:assert/strict";
import test from "node:test";
import { areaKey } from "../runtime-client.ts";
import type { BuiltCell } from "../village/notes.ts";
import { addBuiltCells } from "../village/wall-watch.ts";
import { wallHint } from "../village/wall-facts.ts";
import { cellsIn, claimOf, DIM, EAST_WALL, HOME, HOST, plotRow, SELF, VILLAGE, wallUp } from "../village/wall-fixtures.test.ts";
import { type Column, range } from "../village/wall-line.ts";
import { wallSite } from "../village/wall-site.ts";
// These hold the outcome alone: the next part each answer names is held by wall-next-step.test.ts.
import { at, buildCalls, carry, done, next, refusedOutcome as refused, runOutcome as run, set, stopDuring, STOPS, village, walledWorld, type World, wallStep, watched, watchPass } from "./wall-step-fixtures.test.ts";

const OLD = "old 10,-9";
/** The columns of {@link OLD}: the old east side between the two plots, its first seven. */
const OLD_COLUMNS: readonly Column[] = range(-9, -3).map((z) => ({ x: 10, z }));
const takeDown = (stretch = OLD) => wallStep({ stretch, take_down: true });
/** The cells of every column of the old side, as {@link cellsIn} notes them. */
const noteAll = (w: World, columns: readonly Column[] = EAST_WALL): void => { addBuiltCells(w.reader, cellsIn(columns)); };

/** Cobblestone cells the dig calls named, as "x,y,z". */
const dug = (w: World): string[] => buildCalls(w.runtime).flatMap((call) => call.blocks).map((block) => `${block.x},${block.y},${block.z}`).sort();
const keysOf = (cells: readonly { x: number; y: number; z: number }[]): string[] => cells.map(({ x, y, z }) => `${x},${y},${z}`).sort();

test("an old stretch is taken down: walked to, its noted cells dug in one air call, the drops picked up, the note and the claim cleared", async () => {
  const w = walledWorld();
  await watched(w);
  assert.deepEqual(await run(w, takeDown()), done(`took down the old wall ${OLD}: 14 blocks dug; 2 old stretches left to take down`));
  assert.deepEqual(w.runtime.submitted.map((call) => call.tool), ["navigate", "build_structure", "pick_up_items"]);
  const [call] = buildCalls(w.runtime);
  assert.equal(call!.remove_wrong_blocks, true);
  assert.deepEqual([...new Set(call!.blocks.map((block) => block.block_name))], ["air"]);
  assert.deepEqual(dug(w), keysOf(cellsIn(OLD_COLUMNS)));
  for (const { x, z } of OLD_COLUMNS) assert.deepEqual([at(w.runtime, x, 64, z), at(w.runtime, x, 65, z)], ["air", "air"]);
  assert.deepEqual(keysOf(w.built), keysOf(cellsIn(EAST_WALL.slice(7))));
  assert.deepEqual(w.board.heldColumns(DIM), []);
  assert.equal(w.stales(), 1);
});

test("an old cell on another member's plot edge is taken down", async () => {
  const theirs = range(-9, -3).map((z) => ({ x: 11, z }));
  const w = walledWorld([], {}, false);
  wallUp(w.runtime, theirs);
  noteAll(w, theirs);
  await watched(w);
  const result = await run(w, takeDown("old 11,-5"));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(dug(w), keysOf(cellsIn(theirs.filter((column) => column.z <= -5))), "the member's edge is walked from its south end, so the run that starts at -5 holds -5..-9");
});

/** One world of the dug-cells table: what the bot noted, what the dig must name, and what changes before or since the watch. */
type DugCase = { name: string; noted: BuiltCell[]; dug: BuiltCell[]; before?: (w: World) => void; since?: (w: World) => void };

test("only what the bot noted and still holds its block is dug, a noted gate too; a player's cells, others' columns, terrain and a swapped block stay", async () => {
  const all = cellsIn(OLD_COLUMNS);
  const halfPlayers = all.filter((cell) => !(cell.y === 64 && cell.z <= -8));
  const threeColumns = cellsIn(OLD_COLUMNS.slice(0, 3));
  const gated = all.map((cell) => (cell.y === 64 && cell.z === -5 ? { ...cell, block: "oak_fence_gate" } : cell));
  const cases: DugCase[] = [
    // A player built the lower cells of two columns, the bot the rest.
    { name: "half a column a player's", noted: halfPlayers, dug: halfPlayers },
    // The bot built three columns, was stopped, and another member finished the stretch.
    { name: "columns another member finished", noted: threeColumns, dug: threeColumns },
    { name: "a noted gate", noted: gated, dug: gated, before: (w) => set(w.runtime, { x: 10, z: -5 }, 64, "oak_fence_gate") },
    { name: "a noted cell swapped since the watch", noted: all, dug: all.slice(1), since: (w) => set(w.runtime, { x: 10, z: -9 }, 64, "stone") },
  ];
  for (const { name, noted, dug: expected, before, since } of cases) {
    const w = walledWorld([], {}, false);
    before?.(w);
    addBuiltCells(w.reader, noted);
    set(w.runtime, { x: 10, z: -2 }, 64, "stone");
    await watched(w);
    since?.(w);
    assert.equal((await run(w, takeDown())).status, "done", name);
    assert.deepEqual(dug(w), keysOf(expected), name);
    for (const { x, y, z } of all) {
      const gone = expected.some((cell) => cell.x === x && cell.y === y && cell.z === z);
      assert.equal(at(w.runtime, x, y, z) === "air", gone, `${name}: ${x},${y},${z}`);
    }
    assert.equal(at(w.runtime, 10, 64, -2), "stone", `${name}: terrain never dug`);
    assert.deepEqual(w.built.filter((cell) => cell.x === 10 && cell.z <= -3), [], `${name}: none of the stretch is noted any more`);
  }
});

/** The old side built in dirt and noted so; grass then grew over its top cells. */
function grassedWall(): World {
  const w = walledWorld([], {}, false);
  for (const column of EAST_WALL) {
    set(w.runtime, column, 64, "dirt");
    set(w.runtime, column, 65, "grass_block");
  }
  addBuiltCells(w.reader, cellsIn(EAST_WALL).map((cell) => ({ ...cell, block: "dirt" })));
  return w;
}

test("a noted dirt cell that grass grew over is still the bot's own: its column is dug whole", async () => {
  const w = grassedWall();
  await watched(w);
  assert.deepEqual(await run(w, takeDown()), done(`took down the old wall ${OLD}: 14 blocks dug; 2 old stretches left to take down`));
  for (const { x, z } of OLD_COLUMNS) assert.deepEqual([at(w.runtime, x, 64, z), at(w.runtime, x, 65, z)], ["air", "air"]);
});

test("an old column with another's solid block over the bot's own cell is left whole: nothing is left hanging", async () => {
  for (const over of ["dirt_path", "oak_planks"]) {
    const w = walledWorld();
    set(w.runtime, { x: 10, z: -9 }, 65, over);
    await watched(w);
    assert.equal((await run(w, takeDown())).status, "done", over);
    assert.deepEqual(dug(w), keysOf(cellsIn(OLD_COLUMNS.slice(1))), over);
    assert.deepEqual([at(w.runtime, 10, 64, -9), at(w.runtime, 10, 65, -9)], ["cobblestone", over], over);
    assert.match(await refused(w, takeDown()), /^there is no old wall stretch "old 10,-9"; old: /u, over);
  }
});

/** What the answers say of the column {@link OLD_COLUMNS} starts with, once it is left standing under planks. */
const STAYS = "your old wall stays at 10,-9 (under oak_planks)";

test("a column left standing is named with why: by the take-down that leaves it, by its own id sent again, and by the last take-down", async () => {
  const w = walledWorld();
  set(w.runtime, { x: 10, z: -9 }, 66, "oak_planks");
  await watched(w);
  assert.deepEqual(await run(w, takeDown()), done(`took down the old wall ${OLD}: 12 blocks dug; ${STAYS}; 2 old stretches left to take down`));
  // The monitor's note goes on listing the wall that stands.
  assert.deepEqual((await watched(w)).runs.filter((entry) => entry.state === "old" && entry.from.z === -9).map(({ id, from, to }) => ({ id, from, to })), [{ id: "inner 10,-9", from: { x: 10, z: -9 }, to: { x: 10, z: -9 } }]);
  const sent = w.runtime.submitted.length;
  assert.equal(await refused(w, takeDown()), `there is no old wall stretch "${OLD}"; old: "old 10,-2", "old 10,5"; ${STAYS}`);
  assert.equal(w.runtime.submitted.length, sent, "the same step again sends nothing");
  assert.deepEqual(await run(w, takeDown("old 10,-2")), done("took down the old wall old 10,-2: 14 blocks dug; 1 old stretch left to take down"));
  assert.deepEqual(await run(w, takeDown("old 10,5")), done(`took down the old wall old 10,5: 10 blocks dug; ${STAYS}`), "none left to take down: every column that stays is named");
  assert.equal(await refused(w, takeDown()), `there is no old wall to take down; ${STAYS}; nothing of the wall is left to build; do something else`);
  set(w.runtime, { x: 10, z: -9 }, 66, "air");
  assert.deepEqual(await next(w, takeDown()), done(`took down the old wall ${OLD}: 2 blocks dug`), "the block gone, the column is offered again");
});

test("a run left whole, so never offered, is named by the last take-down", async () => {
  const w = walledWorld();
  for (const column of EAST_WALL.filter(({ z }) => z >= 5)) set(w.runtime, column, 66, "oak_planks");
  await watched(w);
  assert.deepEqual(await run(w, takeDown()), done(`took down the old wall ${OLD}: 14 blocks dug; 1 old stretch left to take down`));
  const stays = range(5, 9).map((z) => `10,${z} (under oak_planks)`).join(", ");
  assert.deepEqual(await run(w, takeDown("old 10,-2")), done(`took down the old wall old 10,-2: 14 blocks dug; your old wall stays at ${stays}`));
});

test("a column in a house or in another's claim is named as that", async () => {
  // The box reaches 11,-9 too, where the bot placed nothing: only its own column is named.
  const over = { min: { x: 10, y: 64, z: -9 }, max: { x: 11, y: 66, z: -9 } };
  for (const [claim, why] of [[claimOf("eve", over.min, over.max), "in another's claim"], [claimOf("ana", over.min, over.max, "structure"), "part of a house"]] as const) {
    const w = walledWorld([], { claims: [claim] });
    await watched(w);
    assert.deepEqual(await run(w, takeDown()), done(`took down the old wall ${OLD}: 12 blocks dug; your old wall stays at 10,-9 (${why}); 2 old stretches left to take down`), why);
  }
});

test("as many columns left standing as a list shows are all named, none counted", async () => {
  const w = walledWorld([], {}, false);
  const eight = EAST_WALL.slice(0, 8);
  noteAll(w, eight);
  for (const column of eight) set(w.runtime, column, 66, "oak_planks");
  await watched(w);
  const shown = range(-9, -2).map((z) => `10,${z} (under oak_planks)`).join(", ");
  assert.equal(await refused(w, takeDown()), `there is no old wall to take down; your old wall stays at ${shown}; nothing of the wall is left to build; do something else`);
});

test("more columns left standing than a list shows are counted", async () => {
  const w = walledWorld();
  for (const column of EAST_WALL) set(w.runtime, column, 66, "oak_planks");
  await watched(w);
  const shown = range(-9, -2).map((z) => `10,${z} (under oak_planks)`).join(", ");
  assert.equal(await refused(w, takeDown()), `there is no old wall to take down; your old wall stays at ${shown} and ${EAST_WALL.length - 8} more; nothing of the wall is left to build; do something else`);
  assert.equal(buildCalls(w.runtime).length, 0);
});

test("leaves over the old wall are no block left hanging: the column is still dug", async () => {
  const w = walledWorld();
  set(w.runtime, { x: 10, z: -9 }, 66, "oak_leaves");
  await watched(w);
  assert.equal((await run(w, takeDown())).status, "done");
  assert.deepEqual([at(w.runtime, 10, 64, -9), at(w.runtime, 10, 65, -9)], ["air", "air"]);
});

test("the watch keeps a noted dirt cell that reads grass, and drops one that reads stone", async () => {
  const w = grassedWall();
  set(w.runtime, { x: 10, z: -9 }, 64, "stone");
  // Tagged dirt like the noted block, but dug as another item: another's block.
  set(w.runtime, { x: 10, z: -8 }, 64, "coarse_dirt");
  await watched(w);
  await watchPass(w);
  assert.equal(w.built.length, 2 * EAST_WALL.length - 2, "only the stone and coarse dirt cells left the note");
  assert.ok(!w.built.some((cell) => cell.x === 10 && cell.y === 64 && cell.z <= -8));
});

test("a take-down is refused while a buildable stretch is open: nothing is sent or claimed", async () => {
  const w = walledWorld(range(-10, -4).map((x) => ({ x, z: 10 })));
  await watched(w);
  assert.equal(await refused(w, takeDown()), `old stretches are taken down once the new wall is built; open: "south -10,10"`);
  assert.equal(w.runtime.submitted.length, 0);
  assert.deepEqual(w.board.heldColumns(DIM), []);
});

test("a stretch built since the watch read it is read again, so it does not keep the take-down refused", async () => {
  const open = range(-10, -4).map((x) => ({ x, z: 10 }));
  const w = walledWorld(open);
  await watched(w);
  wallUp(w.runtime, open);
  assert.equal((await run(w, takeDown())).status, "done");
});

test("a line stretch broken since the watch read it keeps the take-down refused", async () => {
  const w = walledWorld();
  await watched(w);
  for (const x of range(-10, -4)) for (const y of [64, 65]) set(w.runtime, { x, z: 10 }, y, "air");
  assert.equal(await refused(w, takeDown()), `old stretches are taken down once the new wall is built; open: "south -10,10"`);
  assert.equal(buildCalls(w.runtime).length, 0);
});

test("a stretch with a water gap is still listed for its other columns; once they are built only the gap is left and the take-down goes", async () => {
  const open = [{ x: -5, z: 10 }, { x: -4, z: 10 }];
  const w = walledWorld(open);
  for (const y of [62, 63]) set(w.runtime, open[0]!, y, "water");
  carry(w.runtime, { name: "cobblestone", count: 64 });
  assert.deepEqual(wallHint({ member: true, skill: true, wall: await watched(w) }).map((hint) => hint.text), ["your village's wall is open: 1 partly standing (south -10,10, takes 2 blocks)"]);
  assert.equal(await refused(w, takeDown()), `old stretches are taken down once the new wall is built; open: "south -10,10"`);
  await run(w, wallStep({ stretch: "south -10,10", block: "cobblestone" }));
  assert.equal(at(w.runtime, -4, 64, 10), "cobblestone");
  const result = await next(w, takeDown());
  assert.equal(result.status, "done", JSON.stringify(result));
});

test("the old stretches go one after the other; the answer counts those left, and the last says nothing of them", async () => {
  const w = walledWorld();
  await watched(w);
  const steps = [[OLD, 14, "; 2 old stretches left to take down"], ["old 10,-2", 14, "; 1 old stretch left to take down"], ["old 10,5", 10, ""]] as const;
  for (const [id, blocks, left] of steps) assert.deepEqual(await run(w, takeDown(id)), done(`took down the old wall ${id}: ${blocks} blocks dug${left}`));
});

test("an unknown old id lists eight old stretches and counts the rest", async () => {
  const three = [...VILLAGE, plotRow("bob", "home", { x: 0, y: 64, z: 21 }, 91, 3)];
  const site = (w: World) => wallSite({ source: w.runtime, self: SELF, dimension: DIM, at: HOME.door, home: HOME, areas: three, claims: [], lightBlock: "torch" })!;
  const shared = [...EAST_WALL, ...EAST_WALL.map(({ z }) => ({ x: 11, z })), ...range(-9, 9).flatMap((x) => [{ x, z: 10 }, { x, z: 11 }])];
  const ask = async (columns: readonly Column[]) => {
    const w = village({ areas: three });
    wallUp(w.runtime, columns);
    addBuiltCells(w.reader, cellsIn(columns));
    const { old } = await watched(w);
    assert.ok(site(w).line.every((column) => !columns.some((c) => c.x === column.x && c.z === column.z)), "no old column is on the line");
    return { old, detail: await refused(w, takeDown("old 0,0")) };
  };
  const all = await ask(shared);
  assert.ok(all.old.length > 8, `${all.old.length} old stretches`);
  const quoted = (stretches: readonly { id: string }[]) => stretches.map((s) => `"${s.id}"`).join(", ");
  assert.equal(all.detail, `there is no old wall stretch "old 0,0"; old: ${quoted(all.old.slice(0, 8))} and ${all.old.length - 8} more`);
  const eight = await ask(all.old.slice(0, 8).flatMap((s) => s.columns));
  assert.equal(eight.detail, `there is no old wall stretch "old 0,0"; old: ${quoted(eight.old)}`);
  assert.equal(eight.old.length, 8);
});

test("an unknown stretch id while old stretches are due: the old ids are listed, with how to send them", async () => {
  const w = walledWorld();
  await watched(w);
  assert.equal(await refused(w, wallStep({ stretch: "old 10,-9 7", block: "cobblestone" })), `there is no wall stretch or gate "old 10,-9 7"; old: "${OLD}", "old 10,-2", "old 10,5", taken down with "take_down": true alone`);
  assert.equal(w.runtime.submitted.length, 0);
});

test("no old wall, an id that is no old stretch, and an old id sent as a stretch to build: each says what there is", async () => {
  const none = walledWorld([], {}, false);
  await watched(none);
  assert.equal(await refused(none, takeDown()), "there is no old wall to take down; nothing of the wall is left to build; do something else");
  const w = walledWorld();
  await watched(w);
  assert.equal(await refused(w, takeDown("old 10,99")), `there is no old wall stretch "old 10,99"; old: "${OLD}", "old 10,-2", "old 10,5"`);
  assert.equal(await refused(w, wallStep({ stretch: OLD, block: "cobblestone" })), `"${OLD}" is an old stretch: send ${JSON.stringify({ skill: "wall", stretch: OLD, take_down: true })}`);
  assert.equal(w.runtime.submitted.length, 0);
});

test("a stretch another member holds is refused with their name; nothing is dug", async () => {
  const w = walledWorld();
  await watched(w);
  w.board.claimColumns(DIM, [{ x: 10, z: -5 }], "ana");
  assert.match(await refused(w, takeDown()), /^"ana" is working on it: /u);
  assert.equal(buildCalls(w.runtime).length, 0);
});

test("the land more than a view's reach away is refused; an old run that cannot be read now is refused as unread", async () => {
  const far = walledWorld();
  await watched(far);
  far.runtime.snapshot = { ...far.runtime.snapshot, position: { ...HOST, x: HOST.x + 200 } };
  assert.match(await refused(far, takeDown()), /go closer|too far|away/u);
  const unread = walledWorld();
  await watched(unread);
  set(unread.runtime, { x: 10, z: -5 }, 64, "unloaded");
  assert.equal(await refused(unread, takeDown()), "could not read all of your village's wall: go closer to it, then send wall again");
  assert.equal(buildCalls(far.runtime).length + buildCalls(unread.runtime).length, 0);
});

/** What an interrupted dig has done: the first three columns are gone. */
function digSome(w: World): void {
  for (const column of OLD_COLUMNS.slice(0, 3)) for (const y of [64, 65]) set(w.runtime, column, y, "air");
}

for (const how of STOPS) {
  test(`a ${how} mid-dig leaves the undug cells noted and frees the claim; the same step again digs the rest`, async () => {
    const abort = new AbortController();
    const w = walledWorld([], { signal: abort.signal });
    await watched(w);
    stopDuring(w, "build_structure", how, abort, () => digSome(w));
    assert.deepEqual(await run(w, takeDown()), { status: "stopped" });
    assert.deepEqual(w.board.heldColumns(DIM), []);
    assert.deepEqual(keysOf(w.built.filter((cell) => cell.z <= -3)), keysOf(cellsIn(OLD_COLUMNS.slice(3))));
    const result = await next(w, takeDown());
    assert.deepEqual(result, done(`took down the old wall ${OLD}: 8 blocks dug; 2 old stretches left to take down`));
    for (const { x, z } of OLD_COLUMNS) assert.deepEqual([at(w.runtime, x, 64, z), at(w.runtime, x, 65, z)], ["air", "air"]);
  });
}

test("a dig refused for good says so and does not ask to send it again; a dig that stops short does", async () => {
  const protectedWall = walledWorld();
  await watched(protectedWall);
  protectedWall.runtime.failNext.build_structure = { error: "[BUILD_PROTECTED_REGION] 14 cells are protected" };
  assert.equal(await refused(protectedWall, takeDown()), `could not take down all of ${OLD}: 14 of 14 blocks still stand ([BUILD_PROTECTED_REGION] 14 cells are protected); pick another stretch or gate, or do something else`);
  const short = walledWorld();
  await watched(short);
  short.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 8 cells still wrong", effect: () => digSome(short) };
  assert.equal(await refused(short, takeDown()), `could not take down all of ${OLD}: 8 of 14 blocks still stand ([BUILD_INCOMPLETE] 8 cells still wrong); send ${JSON.stringify({ skill: "wall", stretch: OLD, take_down: true })} to go on`);
  assert.deepEqual(keysOf(short.built.filter((cell) => cell.z <= -3)), keysOf(cellsIn(OLD_COLUMNS.slice(3))));
});

test("a dig whose cells cannot be read afterwards: the answer says so, and the watch drops them once read", async () => {
  const w = walledWorld();
  await watched(w);
  const place = w.runtime.succeedEffects.build_structure!;
  w.runtime.succeedEffects.build_structure = (input) => {
    place(input);
    for (const column of OLD_COLUMNS) for (const y of [64, 65]) set(w.runtime, column, y, "unloaded");
  };
  assert.equal(await refused(w, takeDown()), `could not read ${OLD}: go closer to it, then send wall again`);
  for (const column of OLD_COLUMNS) for (const y of [64, 65]) set(w.runtime, column, y, "air");
  await watchPass(w);
  assert.equal(w.built.some((cell) => cell.x === 10 && cell.z <= -3), false);
});

test("the old stretch is read from the world, not the note alone: a note of cells already dug offers nothing", async () => {
  const w = walledWorld();
  for (const column of EAST_WALL) for (const y of [64, 65]) set(w.runtime, column, y, "air");
  await watched(w);
  assert.equal(await refused(w, takeDown()), "there is no old wall to take down; nothing of the wall is left to build; do something else");
  assert.deepEqual(w.built.filter((cell) => cell.x === 10), [] as BuiltCell[]);
  assert.equal(w.runtime.world.get(areaKey(10, 64, 0)), "air");
});
