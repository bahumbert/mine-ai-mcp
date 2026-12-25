// The `wall` step (collaboration S5, Task 13): what it refuses, in the plan's order, what it re-reads before it answers, and the
// claim it takes and frees. It builds nothing yet.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import { areaKey } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import type { FakeRuntime } from "../testing.ts";
import { VillageBoard } from "../village/board.ts";
import { DIM, HOME, HOME_ROW, SELF, VILLAGE, world } from "../village/wall-fixtures.test.ts";
import { columnKey, type Column, stretches } from "../village/wall-line.ts";
import { newWallMemo, readWall, wallSite, type WallContext, type WallMemo } from "../village/wall-read.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** The village of {@link VILLAGE}: the line runs x -10..31, z -10..10; on flat ground its one new gate is at 0,-10. */
const GATE = "gate north 0,-10";
const STRETCH = "north -10,-10";
const NOT_BUILT = /^not built yet/u;

interface World {
  readonly runtime: FakeRuntime;
  readonly board: VillageBoard;
  readonly memo: WallMemo;
  readonly context: SkillContext;
}

function village(extra: Partial<SkillContext> = {}, runtime = world()): World {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const memo = newWallMemo();
  const context = contextFor(runtime, {
    self: SELF, home: () => HOME, areas: [...VILLAGE], claims: [], lightBlock: "torch", wall: { board, memo: () => memo }, ...extra,
  });
  return { runtime, board, memo, context };
}

function carry(runtime: FakeRuntime, ...inventory: { name: string; count: number }[]): void {
  runtime.snapshot = { ...runtime.snapshot, inventory };
}

function set(runtime: FakeRuntime, column: Column, y: number, block: string): void {
  runtime.world.set(areaKey(column.x, y, column.z), block);
}

/** The watch's read of the whole wall into the memo, as agent-memory's timer does it. */
async function watched(w: World): Promise<void> {
  const context: WallContext = { source: w.runtime, self: SELF, dimension: DIM, at: HOME.door, home: HOME, areas: VILLAGE, claims: [], lightBlock: "torch" };
  for (let pass = 0; pass < 12; pass += 1) if ((await readWall(context, w.memo, pass))?.complete === true) return;
  assert.fail("the wall is not complete after 12 passes");
}

const wallStep = (fields: Record<string, unknown>): Step => stepSchema.parse({ skill: "wall", ...fields });
const build = (stretch: string, block = "cobblestone"): Step => wallStep({ stretch, block });
const putGate = (stretch: string, gate = "oak_fence_gate"): Step => wallStep({ stretch, gate });
const run = (w: World, step: Step): Promise<SkillResult> => runStep(step, w.context);

/** Runs the step and returns the detail of its failure. */
async function refused(w: World, step: Step): Promise<string> {
  const result = await run(w, step);
  assert.equal(result.status, "failed");
  return result.status === "failed" ? result.detail : "";
}

test("not a member of a village, no home, another dimension or no village at hand: refused, and nothing is read", async () => {
  const lone = village({ areas: [HOME_ROW] });
  const homeless = village({ home: () => null });
  const abroad = village();
  abroad.runtime.snapshot = { ...abroad.runtime.snapshot, dimension: "minecraft:the_nether" };
  const unwired = village({ wall: undefined });
  for (const w of [lone, homeless, abroad, unwired]) {
    carry(w.runtime, { name: "cobblestone", count: 64 });
    for (const step of [build(STRETCH), wallStep({ stretch: "old -10,-10", take_down: true })]) {
      assert.match(await refused(w, step), /only a member of a village builds its wall/u);
    }
    assert.equal(w.runtime.viewReads.box, 0);
    assert.deepEqual(w.board.heldColumns(DIM), []);
  }
});

test("an id that is no stretch or gate of the line: refused, listing the open ids, the gates first, or saying none is left", async () => {
  const w = village();
  const detail = await refused(w, build("north 99,99"));
  assert.match(detail, /^there is no wall stretch or gate "north 99,99"/u);
  assert.match(detail, new RegExp(`open: ${GATE}, `, "u"));
  assert.match(detail, /and \d+ more/u);
  assert.deepEqual(w.board.heldColumns(DIM), []);
  const built = village();
  walledBut(built, [], AT_DOOR);
  assert.match(await refused(built, build("north 99,99")), /nothing of the wall is left to build; do something else$/u);
});

test("the refusal lists 8 open ids, and counts the ones past 8", async () => {
  const eight = ["south -10,10", "south -3,10", "south 4,10", "south 11,10", "south 18,10", "south 25,10", "north 1,-10", "north 8,-10"];
  for (const [open, end] of [[eight, /[0-9],-?10$/u], [[...eight, "north 15,-10"], / and 1 more$/u]] as const) {
    const w = village();
    walledBut(w, open, AT_DOOR);
    const detail = await refused(w, build("north 99,99"));
    assert.match(detail, end);
    assert.equal(detail.split("open: ")[1]!.split(/, | and 1 more/u).filter((id) => id !== "").length, 8);
  }
});

test("the open stretches are listed nearest first", async () => {
  const w = village();
  walledBut(w, ["south -10,10", "south 18,10"], AT_DOOR);
  w.runtime.snapshot = { ...w.runtime.snapshot, position: { x: 24, y: 64, z: 0 } };
  assert.match(await refused(w, build("north 99,99")), /open: south 18,10, south -10,10$/u);
});

test("a stretch another member holds is refused with their name; the bot's own hold is none", async () => {
  const w = village();
  set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
  carry(w.runtime, { name: "cobblestone", count: 64 });
  w.board.claimColumns(DIM, [{ x: -5, z: -10 }], "ana");
  assert.match(await refused(w, build(STRETCH)), /^"ana" is building it/u);
  w.board.releaseColumns("ana");
  w.board.claimColumns(DIM, [{ x: -5, z: -10 }], SELF);
  assert.match(await refused(w, build(STRETCH)), NOT_BUILT);
});

test("a stretch while a gate is not standing: the gates go in first; the gate itself is not refused", async () => {
  const w = village();
  carry(w.runtime, { name: "cobblestone", count: 64 }, { name: "oak_fence_gate", count: 1 });
  assert.equal(await refused(w, build(STRETCH)), `put the gates in first: ${GATE}`);
  assert.match(await refused(w, putGate(GATE)), NOT_BUILT);
});

/** A gate by the bot's door, which leads out. */
const AT_DOOR: Column = { x: 0, z: -10 };
/** A gate on a corner of the land, which leads nowhere out. */
const AT_CORNER: Column = { x: -10, z: -10 };

/** Every line column 2 high but those of `open` (1 high, buildable), and a standing gate on `gate`. */
function walledBut(w: World, open: readonly string[], gate: Column): void {
  const site = wallSite({ source: w.runtime, self: SELF, dimension: DIM, at: HOME.door, home: HOME, areas: VILLAGE, claims: [], lightBlock: "torch" })!;
  const low = new Set(stretches(site.land, site.line, [gate]).filter((s) => open.includes(s.id)).flatMap((s) => s.columns.map(columnKey)));
  for (const column of site.line) {
    set(w.runtime, column, 64, "cobblestone");
    if (!low.has(columnKey(column))) set(w.runtime, column, 65, "cobblestone");
  }
  set(w.runtime, gate, 64, "oak_fence_gate");
  set(w.runtime, gate, 65, "air");
  carry(w.runtime, { name: "cobblestone", count: 64 });
}

/** A wall no gate leads out of: its one gate is on a corner, and no other column can take one. */
const gatelessWall = (w: World, open: readonly string[]): void => walledBut(w, open, AT_CORNER);

/** Builds up a stretch of the gate-less wall to its full height. */
function finish(w: World, id: string): void {
  const site = wallSite({ source: w.runtime, self: SELF, dimension: DIM, at: HOME.door, home: HOME, areas: VILLAGE, claims: [], lightBlock: "torch" })!;
  for (const column of stretches(site.land, site.line, [AT_CORNER]).find((s) => s.id === id)!.columns) set(w.runtime, column, 65, "cobblestone");
}

const SOUTH_1 = "south -10,10";
const SOUTH_2 = "south -3,10";

test("no gate leads out and none can be made: the last open stretch is refused, one of two is not, nor with a gate that leads out", async () => {
  const last = village();
  gatelessWall(last, [SOUTH_1]);
  assert.match(await refused(last, build(SOUTH_1)), /no gate leads out and this is the last open stretch/u);
  assert.deepEqual(last.board.heldColumns(DIM), []);
  const two = village();
  gatelessWall(two, [SOUTH_1, SOUTH_2]);
  assert.match(await refused(two, build(SOUTH_1)), NOT_BUILT);
  const exit = village();
  walledBut(exit, [SOUTH_1], AT_DOOR);
  assert.match(await refused(exit, build(SOUTH_1)), NOT_BUILT);
});

test("a stretch another member holds counts as closed: of two bots on the two last stretches one is refused", async () => {
  const w = village();
  gatelessWall(w, [SOUTH_1, SOUTH_2]);
  const site = wallSite({ source: w.runtime, self: SELF, dimension: DIM, at: HOME.door, home: HOME, areas: VILLAGE, claims: [], lightBlock: "torch" })!;
  const other = stretches(site.land, site.line, [{ x: -10, z: -10 }]).find((s) => s.id === SOUTH_2)!;
  w.board.claimColumns(DIM, other.columns, "ana");
  assert.match(await refused(w, build(SOUTH_1)), /last open stretch/u);
  assert.match(await refused(w, build(SOUTH_2)), /^"ana" is building it/u);
});

test("the other last stretch was built since the watch read it: this one is now the last and is refused", async () => {
  const w = village();
  gatelessWall(w, [SOUTH_1, SOUTH_2]);
  await watched(w);
  finish(w, SOUTH_2);
  assert.match(await refused(w, build(SOUTH_1)), /last open stretch/u);
});

test("an open stretch that can no longer be read counts as closed", async () => {
  const w = village();
  gatelessWall(w, [SOUTH_1, SOUTH_2]);
  await watched(w);
  set(w.runtime, { x: 0, z: 10 }, 64, "unloaded");
  assert.match(await refused(w, build(SOUTH_1)), /last open stretch/u);
});

test("a stretch with nothing left to place is no trap, though none is open", async () => {
  const w = village();
  gatelessWall(w, []);
  assert.match(await refused(w, build(SOUTH_1)), NOT_BUILT);
});

test("a gate or a named stretch whose read fails now is not trusted from the watch's read", async () => {
  for (const column of [AT_DOOR, { x: -5, z: -10 }]) {
    const w = village();
    set(w.runtime, AT_DOOR, 64, "oak_fence_gate");
    carry(w.runtime, { name: "cobblestone", count: 64 });
    await watched(w);
    set(w.runtime, column, 65, "unloaded");
    assert.match(await refused(w, build(STRETCH)), /could not read all of your village's wall: go closer to it/u);
  }
});

test("the material is a full block for a stretch and a fence gate for a gate, each in its own field", async () => {
  const w = village();
  set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
  w.runtime.notBlocks = new Set(["moonstone"]);
  carry(w.runtime, { name: "cobblestone", count: 64 }, { name: "oak_door", count: 1 }, { name: "oak_fence", count: 64 });
  for (const block of ["oak_fence", "moonstone"]) assert.match(await refused(w, build(STRETCH, block)), new RegExp(`"${block}" is no full block`, "u"));
  assert.match(await refused(w, putGate(GATE, "oak_door")), /"oak_door" is no fence gate/u);
  assert.match(await refused(w, putGate(STRETCH)), /a stretch takes "block", not "gate"/u);
  assert.match(await refused(w, build(GATE)), /a gate takes "gate", not "block"/u);
  assert.deepEqual(w.board.heldColumns(DIM), []);
});

test("less than the step needs is carried: the count, and the same stretch with enough is taken", async () => {
  const bare = village();
  assert.match(await refused(bare, putGate(GATE)), /^needs 1 oak_fence_gate, you carry 0\b/u);
  const w = village();
  set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
  carry(w.runtime, { name: "cobblestone", count: 13 });
  assert.match(await refused(w, build(STRETCH)), /^needs 14 cobblestone, you carry 13\b/u);
  carry(w.runtime, { name: "cobblestone", count: 8 }, { name: "cobblestone", count: 6 });
  assert.match(await refused(w, build(STRETCH)), NOT_BUILT);
});

test("more than 48 blocks from the village's land: refused; at 48 it is taken", async () => {
  for (const [x, pattern] of [[-59, /your land is 49 blocks away/u], [-58, NOT_BUILT]] as const) {
    const w = village();
    set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
    w.runtime.snapshot = { ...w.runtime.snapshot, position: { x, y: 64, z: 0 } };
    carry(w.runtime, { name: "cobblestone", count: 64 });
    assert.match(await refused(w, build(STRETCH)), pattern);
  }
});

test("far away with nothing loaded: the distance is told, not the unread wall", async () => {
  const w = village();
  w.runtime.snapshot = { ...w.runtime.snapshot, position: { x: 1000, y: 64, z: 0 } };
  w.runtime.blocksIn = () => Promise.reject(new Error("view_blocks failed"));
  assert.match(await refused(w, build(STRETCH)), /your land is 969 blocks away/u);
});

test("a part of the wall not read: refused, and the same step is judged once it loads", async () => {
  const w = village();
  set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
  carry(w.runtime, { name: "cobblestone", count: 64 });
  set(w.runtime, { x: 31, z: 0 }, 64, "unloaded");
  assert.match(await refused(w, build(STRETCH)), /could not read all of your village's wall/u);
  w.runtime.world.delete(areaKey(31, 64, 0));
  assert.match(await refused(w, build(STRETCH)), NOT_BUILT);
});

test("after the watch has read the wall, a step reads only the gates and its own stretch", async () => {
  const w = village();
  set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
  carry(w.runtime, { name: "cobblestone", count: 64 });
  await watched(w);
  const before = w.runtime.viewReads.box;
  assert.match(await refused(w, build(STRETCH)), NOT_BUILT);
  assert.equal(w.runtime.viewReads.box - before, 2);
});

test("a gate broken since the watch read it is seen: the gates go in first", async () => {
  const w = village();
  set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
  carry(w.runtime, { name: "cobblestone", count: 64 });
  await watched(w);
  w.runtime.world.delete(areaKey(0, 64, -10));
  assert.equal(await refused(w, build(STRETCH)), `put the gates in first: ${GATE}`);
});

test("a stretch part built since the watch read it counts what it needs now", async () => {
  const w = village();
  set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
  await watched(w);
  for (const x of [-10, -9, -8]) for (const y of [64, 65]) set(w.runtime, { x, z: 10 }, y, "cobblestone");
  assert.match(await refused(w, build(SOUTH_1)), /^needs 8 cobblestone, you carry 0\b/u);
});

test("a step that passes claims its columns and frees them before it answers", async () => {
  const w = village();
  set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
  carry(w.runtime, { name: "cobblestone", count: 64 });
  const claimed: string[] = [];
  const claim = w.board.claimColumns.bind(w.board);
  w.board.claimColumns = (dimension, columns, by) => {
    claimed.push(`${by} ${columns.map(columnKey).join(" ")}`);
    return claim(dimension, columns, by);
  };
  assert.match(await refused(w, build(STRETCH)), NOT_BUILT);
  assert.deepEqual(claimed, [`${SELF} -10,-10 -9,-10 -8,-10 -7,-10 -6,-10 -5,-10 -4,-10`]);
  assert.deepEqual(w.board.heldColumns(DIM), []);
});

test("a stop during the read ends the step stopped, with no further read and no claim", async () => {
  const abort = new AbortController();
  const w = village({ signal: abort.signal });
  const read = w.runtime.blocksIn.bind(w.runtime);
  let reads = 0;
  w.runtime.blocksIn = async (min, max) => {
    reads += 1;
    abort.abort();
    return read(min, max);
  };
  assert.deepEqual(await run(w, build(STRETCH)), { status: "stopped" });
  assert.equal(reads, 1);
  assert.deepEqual(w.board.heldColumns(DIM), []);
});

test("take_down is not built yet: nothing is read or claimed", async () => {
  const w = village();
  assert.match(await refused(w, wallStep({ stretch: "old -10,-10", take_down: true })), NOT_BUILT);
  assert.equal(w.runtime.viewReads.box, 0);
  assert.deepEqual(w.board.heldColumns(DIM), []);
});
