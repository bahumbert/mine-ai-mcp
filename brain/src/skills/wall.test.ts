// The `wall` step (collaboration S5, Tasks 13 and 14): what it refuses, in the plan's order, what it re-reads before it
// answers, the claim it takes and frees, and what it builds: the clear and fill calls, the cells it notes as its own and
// what its answer says.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import { areaKey } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import type { FakeRuntime } from "../testing.ts";
import { VillageBoard } from "../village/board.ts";
import { type BuiltCell, WALL_BUILT_MAX_CELLS } from "../village/notes.ts";
import { addBuiltCells, forgetBuiltCells, newWallReader, readVillageWall, type WallReader } from "../village/wall-watch.ts";
import { cellsIn, DIM, EAST_WALL, HOME, HOME_ROW, SELF, VILLAGE, wallUp, world } from "../village/wall-fixtures.test.ts";
import { columnKey, type Column, stretches } from "../village/wall-line.ts";
import { markWallStale, newWallMemo, readWall, wallSite, type WallContext, type WallMemo } from "../village/wall-read.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** The village of {@link VILLAGE}: the line runs x -10..31, z -10..10; on flat ground its one new gate is at 0,-10. */
const GATE = "gate north 0,-10";
const STRETCH = "north -10,-10";
/** The columns of {@link STRETCH}. */
const STRETCH_X = [-10, -9, -8, -7, -6, -5, -4];

interface World {
  readonly runtime: FakeRuntime;
  readonly board: VillageBoard;
  readonly memo: WallMemo;
  readonly context: SkillContext;
  /** The cells the step noted as its own, one list per write. */
  readonly noted: BuiltCell[][];
  /** The cells the step placed blocks in but could not see afterwards, one list per time. */
  readonly unseen: BuiltCell[][];
  /** How often the step marked the wall stale. */
  readonly stales: () => number;
  /** The bot's wall reader as agent-memory holds it: the note's cells (a new list on every change) and the cells not yet seen. */
  readonly reader: WallReader;
  /** The cells the bot has noted as its own now. */
  readonly built: readonly BuiltCell[];
}

function village(extra: Partial<SkillContext> = {}, runtime = world()): World {
  runtime.placesBuiltBlocks();
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const memo = newWallMemo();
  const noted: BuiltCell[][] = [];
  const unseen: BuiltCell[][] = [];
  let stales = 0;
  // The host as the step runner wires it, on the real reader.
  const reader = newWallReader();
  reader.memo = memo;
  reader.home = HOME;
  const host = {
    board, memo: () => memo, stale: () => { stales += 1; markWallStale(memo); },
    built: () => reader.built,
    noteBuilt: (cells: readonly BuiltCell[]) => { noted.push([...cells]); addBuiltCells(reader, cells); },
    forget: (cells: readonly BuiltCell[]) => { forgetBuiltCells(reader, cells); },
    unseen: (cells: readonly BuiltCell[]) => { unseen.push([...cells]); reader.unsettled = [...reader.unsettled, ...cells]; },
  };
  const context = contextFor(runtime, { self: SELF, home: () => HOME, areas: [...VILLAGE], claims: [], lightBlock: "torch", wall: host, ...extra });
  return { runtime, board, memo, context, noted, unseen, stales: () => stales, reader, get built() { return reader.built; } };
}

function carry(runtime: FakeRuntime, ...inventory: { name: string; count: number }[]): void {
  runtime.snapshot = { ...runtime.snapshot, inventory };
}

function set(runtime: FakeRuntime, column: Column, y: number, block: string): void {
  runtime.world.set(areaKey(column.x, y, column.z), block);
}

const at = (runtime: FakeRuntime, x: number, y: number, z: number): string | undefined => runtime.world.get(areaKey(x, y, z));

/** The watch's read of the whole wall into the memo, as agent-memory's timer does it. */
async function watched(w: World): Promise<void> {
  const context: WallContext = { source: w.runtime, self: SELF, dimension: DIM, at: HOME.door, home: HOME, areas: VILLAGE, claims: [], lightBlock: "torch", built: w.built };
  for (let pass = 0; pass < 12; pass += 1) if ((await readWall(context, w.memo, pass))?.complete === true) return;
  assert.fail("the wall is not complete after 12 passes");
}

const wallStep = (fields: Record<string, unknown>): Step => stepSchema.parse({ skill: "wall", ...fields });
const build = (stretch: string, block = "cobblestone"): Step => wallStep({ stretch, block });
const putGate = (stretch: string, gate = "oak_fence_gate"): Step => wallStep({ stretch, gate });
const run = (w: World, step: Step): Promise<SkillResult> => runStep(step, w.context);

type BuildCall = { blocks: { x: number; y: number; z: number; block_name: string; facing?: string }[]; remove_wrong_blocks: boolean; village_wall?: boolean };

/** The `build_structure` calls sent, each of them a wall call. */
function buildCalls(runtime: FakeRuntime): BuildCall[] {
  const calls = runtime.submitted.filter((call) => call.tool === "build_structure").map((call) => call.input as BuildCall);
  for (const call of calls) assert.equal(call.village_wall, true, "every build of the step is a village wall's");
  return calls;
}

const sentTo = (runtime: FakeRuntime, x: number, z: number) => buildCalls(runtime).flatMap((call) => call.blocks).filter((block) => block.x === x && block.z === z);

/** Runs the step and returns the detail of its failure. */
async function refused(w: World, step: Step): Promise<string> {
  const result = await run(w, step);
  assert.equal(result.status, "failed");
  return result.status === "failed" ? result.detail : "";
}

/** The step passed every check: it went on to send its blocks. */
async function passes(w: World, step: Step): Promise<void> {
  const before = buildCalls(w.runtime).length;
  await run(w, step);
  assert.ok(buildCalls(w.runtime).length > before, "the step built");
}

const done = (detail: string): SkillResult => ({ status: "done", detail });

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

test("an id with a control character or a line break is no step", () => {
  for (const stretch of ["north\n-10,-10", "north\u0000-10,-10", "north\u2028-10,-10"]) {
    assert.equal(stepSchema.safeParse({ skill: "wall", stretch, block: "cobblestone" }).success, false, JSON.stringify(stretch));
  }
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
  await passes(w, build(STRETCH));
});

test("a stretch while a gate is not standing: the gates go in first; the gate itself is not refused", async () => {
  const w = village();
  carry(w.runtime, { name: "cobblestone", count: 64 }, { name: "oak_fence_gate", count: 1 });
  assert.equal(await refused(w, build(STRETCH)), `put the gates in first: ${GATE}`);
  await passes(w, putGate(GATE));
});

/** A gate by the bot's door, which leads out. */
const AT_DOOR: Column = { x: 0, z: -10 };
/** A gate on a corner of the land, which leads nowhere out. */
const AT_CORNER: Column = { x: -10, z: -10 };
/** A gate whose one inside neighbour is on the edge between the two plots, so a wall built there shuts it in. */
const AT_SHARED: Column = { x: 10, z: -10 };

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

/** Builds up a stretch of a walled village to its full height. */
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
  await passes(two, build(SOUTH_1));
  const exit = village();
  walledBut(exit, [SOUTH_1], AT_DOOR);
  await passes(exit, build(SOUTH_1));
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

/** A wall 2 high built on the plot edge behind the {@link AT_SHARED} gate, after the watch read the line as led out by it. */
function shutIn(w: World): void {
  for (const y of [64, 65]) set(w.runtime, { x: 10, z: -9 }, y, "cobblestone");
}

test("a wall built since the watch read it shuts the last gate in: the last open stretch is not closed", async () => {
  const w = village();
  walledBut(w, [SOUTH_1], AT_SHARED);
  await watched(w);
  shutIn(w);
  assert.match(await refused(w, build(SOUTH_1)), /no gate leads out and this is the last open stretch/u);
  assert.equal(buildCalls(w.runtime).length, 0);
  assert.deepEqual(w.board.heldColumns(DIM), []);
});

test("the other open stretch was built and the gate shut in since the watch: this one is refused before a block goes in", async () => {
  const w = village();
  walledBut(w, [SOUTH_1, SOUTH_2], AT_SHARED);
  await watched(w);
  finish(w, SOUTH_2);
  shutIn(w);
  assert.match(await refused(w, build(SOUTH_1)), /no gate leads out and this is the last open stretch/u);
  assert.equal(buildCalls(w.runtime).length, 0);
});

test("a stretch with nothing left to place is no trap, though none is open: it already stands", async () => {
  const w = village();
  gatelessWall(w, []);
  // Not "closed": the home is shut in by this wall, a sealed part, which is a gap of the wall (spec D5).
  assert.deepEqual(await run(w, build(SOUTH_1)), done("the south wall, south -10,10, already stands: nothing placed"));
  assert.equal(buildCalls(w.runtime).length, 0);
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
  await passes(w, build(STRETCH));
});

test("more than 48 blocks from the village's land: refused; at 48 it is taken", async () => {
  for (const [x, taken] of [[-59, false], [-58, true]] as const) {
    const w = village();
    set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
    w.runtime.snapshot = { ...w.runtime.snapshot, position: { x, y: 64, z: 0 } };
    carry(w.runtime, { name: "cobblestone", count: 64 });
    if (taken) await passes(w, build(STRETCH));
    else assert.match(await refused(w, build(STRETCH)), /your land is 49 blocks away/u);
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
  await passes(w, build(STRETCH));
});

test("after the watch has read the wall, a step reads only the gates and its own stretch before it claims", async () => {
  const w = village();
  set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
  carry(w.runtime, { name: "cobblestone", count: 64 });
  await watched(w);
  const before = w.runtime.viewReads.box;
  const claim = w.board.claimColumns.bind(w.board);
  let atClaim = 0;
  w.board.claimColumns = (dimension, columns, by) => {
    atClaim = w.runtime.viewReads.box - before;
    return claim(dimension, columns, by);
  };
  await passes(w, build(STRETCH));
  assert.equal(atClaim, 2);
});

test("on an open wall a building step reads its part before and after, one open stretch for the trap and two for the close", async () => {
  const w = gated();
  await watched(w);
  const claim = w.board.claimColumns.bind(w.board);
  let atClaim = 0;
  w.board.claimColumns = (dimension, columns, by) => {
    atClaim = w.runtime.viewReads.box;
    return claim(dimension, columns, by);
  };
  await passes(w, build(STRETCH));
  assert.equal(w.runtime.viewReads.box - atClaim, 5);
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
  await passes(w, build(STRETCH));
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
  assert.match(await refused(w, wallStep({ stretch: "old -10,-10", take_down: true })), /^not built yet: taking down an old wall/u);
  assert.equal(w.runtime.viewReads.box, 0);
  assert.deepEqual(w.board.heldColumns(DIM), []);
});

/** A village with its one gate standing by the door and 64 cobblestone carried. */
function gated(extra: Partial<SkillContext> = {}): World {
  const w = village(extra);
  set(w.runtime, AT_DOOR, 64, "oak_fence_gate");
  carry(w.runtime, { name: "cobblestone", count: 64 });
  return w;
}

const cellsOf = (xs: readonly number[], ys: readonly number[], z = -10) => xs.flatMap((x) => ys.map((y) => ({ x, y, z, block: "cobblestone" })));

const sorted = (cells: readonly { x: number; y: number; z: number; block: string }[]) => [...cells].sort((a, b) => a.x - b.x || a.z - b.z || a.y - b.y);

test("a stretch on flat ground is walked to from inside, built 2 high in one call, noted as the bot's own and freed", async () => {
  const w = gated();
  assert.deepEqual(await run(w, build(STRETCH)), done("built the north wall, north -10,-10: 14 cobblestone placed"));
  for (const x of STRETCH_X) assert.deepEqual([at(w.runtime, x, 64, -10), at(w.runtime, x, 65, -10)], ["cobblestone", "cobblestone"]);
  assert.deepEqual(w.runtime.submitted.map((call) => call.tool), ["navigate", "build_structure"]);
  const walk = w.runtime.submitted[0]!.input;
  assert.deepEqual([walk.x, walk.z, walk.open_floor, walk.reserve_items], [-7, -9, true, [{ item: "cobblestone", count: 14 }]]);
  assert.equal(buildCalls(w.runtime)[0]!.remove_wrong_blocks, false);
  assert.deepEqual(w.noted.map(sorted), [sorted(cellsOf(STRETCH_X, [64, 65]))]);
  assert.equal(w.stales(), 1);
  assert.deepEqual(w.board.heldColumns(DIM), []);
});

test("a stretch beside ground one block higher is built one higher, and water 1 deep is built into", async () => {
  const cases = [
    { arrange: (w: World) => { for (let x = -11; x <= -3; x += 1) set(w.runtime, { x, z: -11 }, 64, "dirt"); }, placed: 21, cells: STRETCH_X.map((x) => [x, 66] as const) },
    { arrange: (w: World) => set(w.runtime, { x: -9, z: -10 }, 64, "water"), placed: 14, cells: [[-9, 64] as const] },
  ];
  for (const { arrange, placed, cells } of cases) {
    const w = gated();
    arrange(w);
    assert.deepEqual(await run(w, build(STRETCH)), done(`built the north wall, north -10,-10: ${placed} cobblestone placed`));
    for (const [x, y] of cells) assert.equal(at(w.runtime, x, y, -10), "cobblestone");
  }
});

test("the stretches beside the gate never send a block to the gate's column", async () => {
  const w = gated();
  assert.equal((await run(w, build("north 1,-10"))).status, "done");
  assert.deepEqual(sentTo(w.runtime, 0, -10), []);
  assert.equal(at(w.runtime, 0, 64, -10), "oak_fence_gate");
});

test("a gate is put in at its cell, facing out, and noted", async () => {
  const w = village();
  carry(w.runtime, { name: "oak_fence_gate", count: 1 });
  assert.deepEqual(await run(w, putGate(GATE)), done("built the north wall, gate north 0,-10: 1 oak_fence_gate placed"));
  assert.deepEqual(buildCalls(w.runtime), [{ blocks: [{ x: 0, y: 64, z: -10, block_name: "oak_fence_gate", facing: "north" }], remove_wrong_blocks: false, village_wall: true, reserve_items: [{ item: "oak_fence_gate", count: 1 }] }]);
  assert.deepEqual(w.noted, [[{ x: 0, y: 64, z: -10, block: "oak_fence_gate" }]]);
});

test("a gate already standing is done: nothing is sent or noted", async () => {
  const w = gated();
  assert.deepEqual(await run(w, putGate(GATE)), done("the north wall, gate north 0,-10, already stands: nothing placed"));
  assert.equal(buildCalls(w.runtime).length, 0);
  assert.deepEqual(w.noted, []);
});

/** Does `change` once the bot has walked to its part, so the step's own read sees it. */
function onArrival(w: World, change: () => void): void {
  w.runtime.succeedEffects.navigate = change;
}

test("a gate whose cell is unloaded, holds a torch or was put in by another once there: said so, and nothing is sent", async () => {
  const cases = [
    { block: "unloaded", expected: { status: "failed", detail: /^could not read gate north 0,-10: go closer to it, then send wall again$/u } },
    { block: "torch", expected: { status: "failed", detail: /^gate north 0,-10 takes no gate now: /u } },
    { block: "oak_fence_gate", expected: { status: "done", detail: /already stands: nothing placed$/u } },
  ] as const;
  for (const { block, expected } of cases) {
    const w = village();
    carry(w.runtime, { name: "oak_fence_gate", count: 1 });
    onArrival(w, () => set(w.runtime, AT_DOOR, 64, block));
    const result = await run(w, putGate(GATE));
    assert.equal(result.status, expected.status, block);
    assert.match("detail" in result ? result.detail : "", expected.detail);
    assert.equal(buildCalls(w.runtime).length, 0, block);
    assert.deepEqual(w.board.heldColumns(DIM), []);
    assert.equal(w.stales(), 1, "the watch reads the wall again");
  }
});

test("a gate whose column has no ground left once there is too steep: said so, and nothing is sent", async () => {
  const w = village();
  carry(w.runtime, { name: "oak_fence_gate", count: 1 });
  onArrival(w, () => {
    for (let y = 59; y <= 63; y += 1) set(w.runtime, AT_DOOR, y, "air");
  });
  assert.match(await refused(w, putGate(GATE)), /^the ground at gate north 0,-10 is too steep for a gate now: /u);
  assert.equal(buildCalls(w.runtime).length, 0);
  assert.deepEqual(w.board.heldColumns(DIM), []);
  assert.equal(w.stales(), 1);
});

test("a torch, a wall torch and a flower in the cells are dug first and picked up, then the fill goes in", async () => {
  const w = gated();
  for (const [x, block] of [[-9, "torch"], [-8, "poppy"], [-7, "wall_torch"]] as const) set(w.runtime, { x, z: -10 }, 64, block);
  assert.deepEqual(await run(w, build(STRETCH)), done("built the north wall, north -10,-10: 14 cobblestone placed"));
  assert.deepEqual(w.runtime.submitted.map((call) => call.tool), ["navigate", "build_structure", "pick_up_items", "build_structure"]);
  const [clear, fill] = buildCalls(w.runtime);
  assert.deepEqual(clear, { blocks: [-9, -8, -7].map((x) => ({ x, y: 64, z: -10, block_name: "air" })), remove_wrong_blocks: true, village_wall: true, reserve_items: [{ item: "cobblestone", count: 14 }] });
  assert.equal(fill!.remove_wrong_blocks, false);
  assert.equal(fill!.blocks.length, 14);
  for (const x of [-9, -8, -7]) assert.equal(at(w.runtime, x, 64, -10), "cobblestone");
});

/** The blocks each `build_structure` call keeps out of its routes' scaffold, in the order sent. */
const reserves = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "build_structure").map((call) => call.input.reserve_items);

test("the clear and fill calls keep the blocks the part still takes out of the scaffold, counted as read now", async () => {
  const w = gated();
  for (const x of [-10, -9, -8]) for (const y of [64, 65]) set(w.runtime, { x, z: -10 }, y, "cobblestone");
  set(w.runtime, { x: -6, z: -10 }, 64, "torch");
  assert.equal((await run(w, build(STRETCH))).status, "done");
  const still = [{ item: "cobblestone", count: 8 }];
  assert.deepEqual(reserves(w.runtime), [still, still]);
});

test("a call that ends for want of a route with the blocks held back is sent once more without them", async () => {
  const wantOfRoute = { error: "[BUILD_INCOMPLETE] cells still wrong", result: leftAudit([{ reason: "not_reached", count: 7 }]) };
  const still = [{ item: "cobblestone", count: 14 }];
  const fill = gated();
  fill.runtime.failNext.build_structure = wantOfRoute;
  assert.deepEqual(await run(fill, build(STRETCH)), done("built the north wall, north -10,-10: 14 cobblestone placed"));
  assert.deepEqual(reserves(fill.runtime), [still, undefined]);
  const clear = gated();
  set(clear.runtime, { x: -9, z: -10 }, 64, "torch");
  clear.runtime.failNext.build_structure = wantOfRoute;
  assert.equal((await run(clear, build(STRETCH))).status, "done");
  assert.deepEqual(reserves(clear.runtime), [still, undefined, still]);
});

test("a chest in a wall cell is in no clear call, is kept and named; the other columns are built", async () => {
  const w = gated();
  set(w.runtime, { x: -6, z: -10 }, 64, "chest");
  const detail = await refused(w, build(STRETCH));
  assert.equal(detail, "built the north wall, north -10,-10: 12 cobblestone placed; 1 column left: 1 occupied by chest; pick another stretch or gate, or do something else");
  assert.deepEqual(sentTo(w.runtime, -6, -10), []);
  assert.equal(at(w.runtime, -6, 64, -10), "chest");
});

test("a stretch with only gaps left places nothing and answers with them", async () => {
  const w = village();
  walledBut(w, [], AT_DOOR);
  set(w.runtime, { x: -6, z: 10 }, 65, "chest");
  assert.equal(await refused(w, build(SOUTH_1)), "nothing placed in the south wall, south -10,10; 1 column left: 1 occupied by chest; pick another stretch or gate, or do something else");
  assert.equal(buildCalls(w.runtime).length, 0);
});

test("a stretch a player built half of: only the rest is placed and noted", async () => {
  const w = gated();
  for (const x of [-10, -9, -8]) for (const y of [64, 65]) set(w.runtime, { x, z: -10 }, y, "cobblestone");
  assert.deepEqual(await run(w, build(STRETCH)), done("built the north wall, north -10,-10: 8 cobblestone placed"));
  assert.deepEqual(w.noted.map(sorted), [sorted(cellsOf([-7, -6, -5, -4], [64, 65]))]);
});

/** The fill of the first `xs` columns of {@link STRETCH}, as far as a build that stopped short got. */
function placeSome(w: World, xs: readonly number[]): void {
  for (const x of xs) for (const y of [64, 65]) set(w.runtime, { x, z: -10 }, y, "cobblestone");
}

/** A failed build's audit: what was left and why. */
function leftAudit(groups: readonly { reason: string; count: number }[]): Record<string, unknown> {
  return { status: "partial", error: "left", structure: { placed: 0, dug: 0, wrong: 0, left: groups.map((group) => ({ ...group, named: [] })), missing: [] } };
}

/** The end of an answer when another try of the same step may help, and when it cannot. */
const AGAIN = "send wall again to go on";
const OTHER = "pick another stretch or gate, or do something else";

test("a build that does not finish says how many columns are left, why and what next; what it placed is noted", async () => {
  const none = "nothing placed in the north wall, north -10,-10; 7 columns left: 7 not filled";
  const cases = [
    { failure: { status: "partial" as const, error: "[BUILD_INCOMPLETE] 4 cells still wrong", result: leftAudit([{ reason: "block_not_carried", count: 4 }]) }, placed: [-10, -9, -8, -7, -6], detail: `built the north wall, north -10,-10: 10 cobblestone placed; 2 columns left: 2 not filled (4 block not carried); ${AGAIN}` },
    { failure: { error: "[BUILD_INCOMPLETE] 14 cells still wrong", result: leftAudit([{ reason: "would_seal_bot_in", count: 1 }, { reason: "nothing_to_place_against", count: 13 }]) }, placed: [], detail: `${none} (1 would seal bot in, 13 nothing to place against); ${AGAIN}` },
    // Refused for a region: the same step would be refused again, so it is not asked for.
    { failure: { error: "[BUILD_PROTECTED_REGION] 14 cells lie inside Tom's house" }, placed: [], detail: `${none} ([BUILD_PROTECTED_REGION] 14 cells lie inside Tom's house); ${OTHER}` },
    { failure: { error: "[BUILD_INCOMPLETE] 14 cells still wrong", result: leftAudit([{ reason: "refused", count: 14 }]) }, placed: [], detail: `${none} (14 refused); ${OTHER}` },
  ];
  for (const { failure, placed, detail } of cases) {
    const w = gated();
    w.runtime.failNext.build_structure = { ...failure, effect: () => placeSome(w, placed) };
    assert.equal(await refused(w, build(STRETCH)), detail);
    assert.deepEqual(w.noted.map(sorted), placed.length === 0 ? [] : [sorted(cellsOf(placed, [64, 65]))]);
    assert.deepEqual(w.board.heldColumns(DIM), []);
    assert.equal(w.stales(), 1);
  }
});

test("a column unread once there or after the build is neither done nor noted, and what was sent to it waits to be read", async () => {
  const unload = (w: World) => { for (const y of [64, 65]) set(w.runtime, { x: -7, z: -10 }, y, "unloaded"); };
  const afterBuild = (w: World) => {
    const place = w.runtime.succeedEffects.build_structure!;
    w.runtime.succeedEffects.build_structure = (input) => {
      place(input);
      unload(w);
    };
  };
  const others = sorted(cellsOf([-10, -9, -8, -6, -5, -4], [64, 65]));
  const cases = [
    { arrange: (w: World) => onArrival(w, () => unload(w)), sent: 0, unseen: [] },
    { arrange: afterBuild, sent: 2, unseen: [sorted(cellsOf([-7], [64, 65]))] },
  ];
  for (const { arrange, sent, unseen } of cases) {
    const w = gated();
    arrange(w);
    assert.equal(await refused(w, build(STRETCH)), `built the north wall, north -10,-10: 12 cobblestone placed; 1 column left: 1 unread; ${AGAIN}`);
    assert.equal(sentTo(w.runtime, -7, -10).length, sent);
    assert.deepEqual(w.noted.map(sorted), [others]);
    assert.deepEqual(w.unseen.map(sorted), unseen);
  }
});

test("cells placed and out of sight after a death wait to be read, none noted", async () => {
  const w = gated();
  w.runtime.durations.build_structure = 1;
  const submit = w.runtime.submit.bind(w.runtime);
  w.runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (tool === "build_structure") {
      for (const x of [-10, -9]) for (const y of [64, 65]) set(w.runtime, { x, z: -10 }, y, "unloaded");
      w.runtime.die("was slain by Zombie");
    }
    return state;
  };
  assert.deepEqual(await run(w, build(STRETCH)), { status: "stopped" });
  assert.deepEqual(w.noted, []);
  assert.deepEqual(w.unseen.map(sorted), [sorted(cellsOf([-10, -9], [64, 65]))]);
});

test("the watch reads the cells out of sight: kept when they hold their block, dropped when not, waited for while unloaded", async () => {
  const w = village();
  const reader = newWallReader();
  reader.unsettled = cellsOf([-10, -9, -8], [64]);
  set(w.runtime, { x: -10, z: -10 }, 64, "cobblestone");
  set(w.runtime, { x: -8, z: -10 }, 64, "unloaded");
  const kept: BuiltCell[][] = [];
  const input = { source: w.runtime, self: SELF, home: HOME, snapshot: { position: HOME.door, dimension: DIM }, areas: VILLAGE, claims: [], lightBlock: "torch", periodMs: 300_000, log: () => undefined, keepBuilt: (cells: readonly BuiltCell[]) => { kept.push([...cells]); } };
  await readVillageWall(reader, input, 0, () => undefined);
  assert.deepEqual(kept, [cellsOf([-10], [64])]);
  assert.deepEqual(reader.unsettled, cellsOf([-8], [64]));
});

test("the built list keeps the newest WALL_BUILT_MAX_CELLS cells, a cell placed again counting as new", () => {
  const cells = (from: number, count: number, block = "cobblestone") => Array.from({ length: count }, (_, i) => ({ x: from + i, y: 64, z: 0, block }));
  const reader = newWallReader();
  assert.deepEqual(addBuiltCells(reader, cells(0, WALL_BUILT_MAX_CELLS)), cells(0, WALL_BUILT_MAX_CELLS));
  const over = addBuiltCells(reader, [...cells(0, 1, "stone"), ...cells(WALL_BUILT_MAX_CELLS, 1)]);
  assert.deepEqual([over.length, over[0]!.x, over.at(-2)], [WALL_BUILT_MAX_CELLS, 2, { x: 0, y: 64, z: 0, block: "stone" }]);
});

test("a part with a column already in reach is built with no walk", async () => {
  for (const [z, walks] of [[-5.5, false], [-5.4, true]] as const) {
    const w = gated();
    w.runtime.snapshot = { ...w.runtime.snapshot, position: { x: -3.5, y: 64, z } };
    await passes(w, build(STRETCH));
    assert.equal(w.runtime.submitted.some((call) => call.tool === "navigate"), walks, `from z ${z}`);
  }
});

test("another stretch that cannot be read at the end is never called closed", async () => {
  const w = village();
  walledBut(w, [SOUTH_1], AT_DOOR);
  await watched(w);
  set(w.runtime, { x: 25, z: -10 }, 64, "unloaded");
  assert.deepEqual(await run(w, build(SOUTH_1)), done("built the south wall, south -10,10: 7 cobblestone placed"));
});

test("a gate or an inner run that cannot be read just before the last stretch closes stops the step", async () => {
  const gate = village();
  walledBut(gate, [SOUTH_1], AT_DOOR);
  onArrival(gate, () => set(gate.runtime, AT_DOOR, 65, "unloaded"));
  assert.match(await refused(gate, build(SOUTH_1)), /^could not read all of your village's wall/u);
  assert.equal(buildCalls(gate.runtime).length, 0);
  const inner = village();
  walledBut(inner, [SOUTH_1], AT_SHARED);
  await watched(inner);
  shutIn(inner);
  set(inner.runtime, { x: 10, z: -5 }, 64, "unloaded");
  assert.match(await refused(inner, build(SOUTH_1)), /^could not read all of your village's wall/u);
  assert.equal(buildCalls(inner.runtime).length, 0);
});

test("a stop during the walk ends the step with no block sent and the claim freed", async () => {
  const abort = new AbortController();
  const w = gated({ signal: abort.signal });
  onArrival(w, () => abort.abort());
  assert.deepEqual(await run(w, build(STRETCH)), { status: "stopped" });
  assert.equal(buildCalls(w.runtime).length, 0);
  assert.deepEqual(w.board.heldColumns(DIM), []);
  assert.deepEqual(w.noted, []);
});

test("a stop mid-build notes what was placed, and the same step again places only the rest", async () => {
  const abort = new AbortController();
  const w = gated({ signal: abort.signal });
  w.runtime.failNext.build_structure = { status: "partial", error: "cancelled by caller", effect: () => { placeSome(w, [-10, -9, -8, -7, -6]); abort.abort(); } };
  assert.deepEqual(await run(w, build(STRETCH)), { status: "stopped" });
  assert.deepEqual(w.noted.map(sorted), [sorted(cellsOf([-10, -9, -8, -7, -6], [64, 65]))]);
  assert.deepEqual(w.board.heldColumns(DIM), []);
  assert.equal(w.stales(), 1);
  const again = await runStep(build(STRETCH), { ...w.context, signal: new AbortController().signal });
  assert.deepEqual(again, done("built the north wall, north -10,-10: 4 cobblestone placed"));
  assert.deepEqual(buildCalls(w.runtime).at(-1)!.blocks.map((block) => `${block.x},${block.y}`).sort(), ["-4,64", "-4,65", "-5,64", "-5,65"]);
  assert.deepEqual(sorted(w.noted[1]!), sorted(cellsOf([-5, -4], [64, 65])));
});

test("a death mid-build ends the step with no claim left and what was placed noted", async () => {
  const w = gated();
  w.runtime.durations.build_structure = 1;
  const submit = w.runtime.submit.bind(w.runtime);
  w.runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (tool === "build_structure") {
      placeSome(w, [-10, -9]);
      w.runtime.die("was slain by Zombie");
    }
    return state;
  };
  assert.deepEqual(await run(w, build(STRETCH)), { status: "stopped" });
  assert.deepEqual(w.board.heldColumns(DIM), []);
  assert.deepEqual(w.noted.map(sorted), [sorted(cellsOf([-10, -9], [64, 65]))]);
});

/** One mob species as the status lists it, at its nearest. */
const mob = (name: string, hostile: boolean, x: number, y: number, z: number) => ({ name, hostile, count: 1, distance: 5, position: { x, y, z } });

test("the step that closes the wall says so, and counts the hostile kinds seen inside it", async () => {
  const w = village();
  walledBut(w, [SOUTH_1], AT_DOOR);
  w.runtime.snapshot = { ...w.runtime.snapshot, mobs: [mob("zombie", true, 2.5, 64, 2.5), mob("skeleton", true, 20.5, 64, 0.5), mob("creeper", true, 0.5, 64, 30.5), mob("spider", true, 0.5, 40, 0.5), mob("cow", false, 3.5, 64, 3.5)] };
  assert.deepEqual(await run(w, build(SOUTH_1)), done("built the south wall, south -10,10: 7 cobblestone placed; the wall is closed; at least 2 hostile mobs are inside it"));
});

test("the wall is closed only as read now: a stretch still open or broken since the watch keeps it open", async () => {
  const two = village();
  walledBut(two, [SOUTH_1, SOUTH_2], AT_DOOR);
  assert.deepEqual(await run(two, build(SOUTH_1)), done("built the south wall, south -10,10: 7 cobblestone placed"));
  const broken = village();
  walledBut(broken, [SOUTH_1], AT_DOOR);
  await watched(broken);
  broken.runtime.world.delete(areaKey(25, 65, -10));
  assert.deepEqual(await run(broken, build(SOUTH_1)), done("built the south wall, south -10,10: 7 cobblestone placed"));
  const finished = village();
  walledBut(finished, [SOUTH_1, SOUTH_2], AT_DOOR);
  await watched(finished);
  finish(finished, SOUTH_2);
  assert.deepEqual(await run(finished, build(SOUTH_1)), done("built the south wall, south -10,10: 7 cobblestone placed; the wall is closed"));
});

// The route through the gate is the navigation layer's (no brain fake walks a route): this shows the next step runs.
test("after the step that closed the wall, a go_to past it is sent and ends, with no block of the wall sent", async () => {
  const w = village();
  walledBut(w, [SOUTH_1], AT_DOOR);
  assert.equal((await run(w, build(SOUTH_1))).status, "done");
  const builds = buildCalls(w.runtime).length;
  w.runtime.walkOnNavigate = true;
  const result = await run(w, stepSchema.parse({ skill: "go_to", x: 0, y: 64, z: -20 }));
  assert.equal(result.status, "done");
  assert.equal(w.runtime.submitted.at(-1)!.tool, "navigate");
  assert.equal(buildCalls(w.runtime).length, builds);
});

/** The home's three sides of the line: its columns x 9 and less. */
function homeSides(w: World): Column[] {
  const site = wallSite({ source: w.runtime, self: SELF, dimension: DIM, at: HOME.door, home: HOME, areas: VILLAGE, claims: [], lightBlock: "torch" })!;
  return site.line.filter((column) => column.x <= 9);
}

/** The bot's own wall: the home's three sides and the old east wall, 2 high, every cell noted as the bot's. Its cut gate is {@link GATE}. */
function ownWall(w: World): void {
  const columns = [...homeSides(w), ...EAST_WALL];
  wallUp(w.runtime, columns);
  addBuiltCells(w.reader, cellsIn(columns));
}

/** A standing gate on the member's side of the line. */
const MEMBER_GATE: Column = { x: 11, z: -10 };
const MEMBER_STRETCH = "south 11,10";
/** The cut gate on the middle column of the old east wall, an inner edge. */
const INNER_GATE = "gate east 10,0";
const LINE_COLUMN: Column = { x: 0, z: -10 };
const INNER_COLUMN: Column = { x: 10, z: 0 };

/**
 * The whole line walled by others but the stretches of `open` (1 high), a gate standing on the member's side, and the old
 * east wall the bot's own: the home's one way out is {@link INNER_GATE}.
 */
function innerCutWall(w: World, open: readonly string[] = []): void {
  walledBut(w, open, MEMBER_GATE);
  wallUp(w.runtime, EAST_WALL);
  addBuiltCells(w.reader, cellsIn(EAST_WALL));
}

const carryGate = (runtime: FakeRuntime): void => carry(runtime, { name: "oak_fence_gate", count: 1 }, { name: "cobblestone", count: 64 });

const notedAt = (w: World, { x, z }: Column): BuiltCell[] => w.built.filter((cell) => cell.x === x && cell.z === z);

/** The next step, after one that was stopped: the same bot under a signal of its own. */
const next = (w: World, step: Step): Promise<SkillResult> => runStep(step, { ...w.context, signal: new AbortController().signal });

type Stop = "cancel" | "death";
const STOPS: readonly Stop[] = ["cancel", "death"];

/**
 * Stops the step while it runs `tool`: by the brain's cancel, or by a death, where the runtime cancels the running action.
 * `also`: what else happens at that moment.
 */
function stopDuring(w: World, tool: "build_structure" | "pick_up_items", how: Stop, abort: AbortController, also: () => void = () => undefined): void {
  w.runtime.durations[tool] = 1;
  const wait = w.runtime.wait.bind(w.runtime);
  let stopped = false;
  w.runtime.wait = (actionId) => {
    if (!stopped) {
      stopped = true;
      also();
      if (how === "cancel") abort.abort();
      else w.runtime.die("zombie");
    }
    return wait(actionId);
  };
}

/** The watch's timer pass through the bot's reader, as agent-memory runs it: cells not yet seen are settled first. */
async function watchPass(w: World): Promise<void> {
  const input = { source: w.runtime, self: SELF, home: HOME, snapshot: { position: HOME.door, dimension: DIM }, areas: VILLAGE, claims: [], lightBlock: "torch", periodMs: 0, log: () => undefined, keepBuilt: (cells: readonly BuiltCell[]) => { addBuiltCells(w.reader, cells); } };
  await readVillageWall(w.reader, input, 0, () => undefined);
}

test("a cut gate in the bot's own wall is claimed and built like any gate: its noted cells dug, the gate placed and noted, the dug cells forgotten", async () => {
  const w = village();
  ownWall(w);
  carry(w.runtime, { name: "oak_fence_gate", count: 1 }, { name: "cobblestone", count: 64 });
  await watched(w);
  const result = await run(w, putGate(GATE));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(result.status === "done" && result.detail.startsWith(`put a gate through your old wall at ${GATE}`), JSON.stringify(result));
  assert.equal(at(w.runtime, 0, 64, -10), "oak_fence_gate");
  assert.deepEqual(w.noted.at(-1), [{ x: 0, y: 64, z: -10, block: "oak_fence_gate" }]);
  assert.equal(w.built.some((cell) => cell.x === 0 && cell.z === -10 && cell.block === "cobblestone"), false);
  assert.deepEqual(buildCalls(w.runtime).map((call) => [call.remove_wrong_blocks, call.blocks.map((b) => [b.x, b.y, b.z, b.block_name])]),
    [[true, [[0, 64, -10, "air"], [0, 65, -10, "air"]]], [false, [[0, 64, -10, "oak_fence_gate"]]]]);
  assert.deepEqual(w.runtime.submitted.map((call) => call.tool).filter((tool) => tool === "build_structure" || tool === "pick_up_items"), ["build_structure", "pick_up_items", "build_structure"]);
});

/** What happens after the cut's build call that digs (`remove_wrong_blocks`) or the one that places its gate. */
function afterBuild(w: World, call: "dig" | "gate", then: () => void): void {
  const place = w.runtime.succeedEffects.build_structure!;
  w.runtime.succeedEffects.build_structure = (input) => {
    place(input);
    if (input.remove_wrong_blocks === (call === "dig")) then();
  };
}

const PICK_ANOTHER = "pick another stretch or gate, or do something else";

test("a cut whose dig is refused for good: the gate is not sent, and the answer does not say to send it again", async () => {
  const w = village();
  ownWall(w);
  carryGate(w.runtime);
  await watched(w);
  w.runtime.failNext.build_structure = { error: "[BUILD_PROTECTED_REGION] 2 cells are protected" };
  assert.equal(await refused(w, putGate(GATE)), `could not put a gate through your old wall at ${GATE}: [BUILD_PROTECTED_REGION] 2 cells are protected; ${PICK_ANOTHER}`);
  assert.equal(buildCalls(w.runtime).length, 1);
});

test("a cut dug but with its gate refused: on the line it says to send it again and that works; on an inner edge it does not", async () => {
  const line = village();
  ownWall(line);
  carryGate(line.runtime);
  await watched(line);
  afterBuild(line, "dig", () => { line.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] no route" }; });
  assert.equal(await refused(line, putGate(GATE)), `could not put a gate through your old wall at ${GATE}: [BUILD_INCOMPLETE] no route; send wall again to go on`);
  assert.equal((await run(line, putGate(GATE))).status, "done");
  const inner = village();
  innerCutWall(inner);
  carryGate(inner.runtime);
  await watched(inner);
  afterBuild(inner, "dig", () => { inner.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] no route" }; });
  assert.equal(await refused(inner, putGate(INNER_GATE)), `could not put a gate through your old wall at ${INNER_GATE}: [BUILD_INCOMPLETE] no route; ${PICK_ANOTHER}`);
});

test("a cut column that cannot be read, before the dig or after the gate went in: the answer says so, not that nothing was placed", async () => {
  const unread = `could not read ${GATE}: go closer to it, then send wall again`;
  const before = village();
  ownWall(before);
  carryGate(before.runtime);
  await watched(before);
  before.runtime.succeedEffects.navigate = () => { for (const y of [64, 65]) set(before.runtime, LINE_COLUMN, y, "unloaded"); };
  assert.equal(await refused(before, putGate(GATE)), unread);
  assert.equal(buildCalls(before.runtime).length, 0);
  const after = village();
  ownWall(after);
  carryGate(after.runtime);
  await watched(after);
  const blocksIn = after.runtime.blocksIn.bind(after.runtime);
  afterBuild(after, "gate", () => {
    after.runtime.blocksIn = () => {
      after.runtime.blocksIn = blocksIn;
      return Promise.reject(new Error("view_blocks failed"));
    };
  });
  assert.equal(await refused(after, putGate(GATE)), unread);
});

test("a cancel with the cut column only half dug: the next step digs the rest and puts the gate in, with no watch pass between", async () => {
  const abort = new AbortController();
  const w = village({ signal: abort.signal });
  ownWall(w);
  carryGate(w.runtime);
  await watched(w);
  stopDuring(w, "build_structure", "cancel", abort, () => set(w.runtime, LINE_COLUMN, 65, "air"));
  assert.deepEqual(await run(w, putGate(GATE)), { status: "stopped" });
  assert.deepEqual(notedAt(w, LINE_COLUMN), [{ x: 0, y: 64, z: -10, block: "cobblestone" }]);
  const result = await next(w, putGate(GATE));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(at(w.runtime, 0, 64, -10), "oak_fence_gate");
});

test("an old wall run holding the cut gate that cannot be read now: the step answers that the wall was not read, nothing dug", async () => {
  const w = village();
  innerCutWall(w);
  carryGate(w.runtime);
  await watched(w);
  set(w.runtime, { x: 10, z: 1 }, 64, "unloaded");
  assert.equal(await refused(w, putGate(INNER_GATE)), "could not read all of your village's wall: go closer to it, then send wall again");
  assert.equal(buildCalls(w.runtime).length, 0);
});

const NO_SUCH_GATE = /^there is no wall stretch or gate "gate north 0,-10"/u;
const CUT_REFUSALS: readonly { readonly name: string; readonly change: (w: World) => void; readonly detail: RegExp }[] = [
  { name: "a block nobody noted above the cut column since the watch read it", change: (w) => set(w.runtime, LINE_COLUMN, 66, "cobblestone"), detail: NO_SUCH_GATE },
  { name: "a noted cell of the cut column swapped since the watch read it", change: (w) => set(w.runtime, LINE_COLUMN, 64, "oak_planks"), detail: NO_SUCH_GATE },
  { name: "no gate in the bot's inventory", change: (w) => carry(w.runtime, { name: "cobblestone", count: 64 }), detail: /^needs 1 oak_fence_gate, you carry 0/u },
];

for (const { name, change, detail } of CUT_REFUSALS) {
  test(`${name}: the cut gate is refused, nothing dug`, async () => {
    const w = village();
    ownWall(w);
    carryGate(w.runtime);
    await watched(w);
    change(w);
    assert.match(await refused(w, putGate(GATE)), detail);
    assert.equal(buildCalls(w.runtime).length, 0);
    assert.equal(at(w.runtime, 0, 65, -10), "cobblestone");
  });
}

test("a fence gate someone else puts on the cut column while the bot walks there: refused, and not noted as the bot's own", async () => {
  const w = village();
  ownWall(w);
  carryGate(w.runtime);
  await watched(w);
  w.runtime.succeedEffects.navigate = () => {
    set(w.runtime, LINE_COLUMN, 64, "oak_fence_gate");
    set(w.runtime, LINE_COLUMN, 65, "air");
  };
  assert.match(await refused(w, putGate(GATE)), /^there is no wall stretch or gate/u);
  assert.equal(w.runtime.submitted.some((call) => call.tool === "navigate"), true, "it walked there");
  assert.deepEqual(w.noted, []);
});

test("a stretch while the cut gate is missing: the gates go in first, the cut one among them", async () => {
  const line = village();
  ownWall(line);
  carryGate(line.runtime);
  await watched(line);
  assert.match(await refused(line, build(MEMBER_STRETCH)), /^put the gates in first: .*gate north 0,-10/u);
  const inner = village();
  innerCutWall(inner, [MEMBER_STRETCH]);
  carryGate(inner.runtime);
  await watched(inner);
  assert.equal(await refused(inner, build(MEMBER_STRETCH)), `put the gates in first: ${INNER_GATE}`);
  assert.equal(buildCalls(inner.runtime).length, 0);
});

test("a cut gate that is the last thing missing, on the line or on an inner edge: the step says the wall is closed", async () => {
  const line = village();
  walledBut(line, [], MEMBER_GATE);
  ownWall(line);
  const inner = village();
  innerCutWall(inner);
  for (const [w, id, side] of [[line, GATE, "north"], [inner, INNER_GATE, "east"]] as const) {
    carryGate(w.runtime);
    await watched(w);
    assert.deepEqual(await run(w, putGate(id)), done(`put a gate through your old wall at ${id}, the ${side} side; the wall is closed`));
  }
});

test("after the gate on the inner edge is built, the next step builds the last stretch with no watch pass between, and the wall is closed", async () => {
  const w = village();
  innerCutWall(w, [MEMBER_STRETCH]);
  carryGate(w.runtime);
  await watched(w);
  assert.equal((await run(w, putGate(INNER_GATE))).status, "done");
  assert.deepEqual(await run(w, build(MEMBER_STRETCH)), done("built the south wall, south 11,10: 7 cobblestone placed; the wall is closed"));
});

test("a gate another member put in the old wall is an opening read from the world: the stretch closes the wall, the gate id is no longer listed, the bot's note unchanged", async () => {
  const w = village();
  innerCutWall(w, [MEMBER_STRETCH]);
  carryGate(w.runtime);
  await watched(w);
  set(w.runtime, INNER_COLUMN, 64, "oak_fence_gate");
  set(w.runtime, INNER_COLUMN, 65, "air");
  assert.deepEqual(await run(w, build(MEMBER_STRETCH)), done("built the south wall, south 11,10: 7 cobblestone placed; the wall is closed"));
  assert.match(await refused(w, putGate(INNER_GATE)), /^there is no wall stretch or gate "gate east 10,0"/u);
  assert.deepEqual(notedAt(w, INNER_COLUMN), cellsIn([INNER_COLUMN]));
});

for (const how of STOPS) {
  test(`a ${how} between the dig and the gate of a cut on the line: the dug cells leave the note, and the next step puts a gate there`, async () => {
    const abort = new AbortController();
    const w = village({ signal: abort.signal });
    ownWall(w);
    carryGate(w.runtime);
    await watched(w);
    stopDuring(w, "pick_up_items", how, abort);
    assert.deepEqual(await run(w, putGate(GATE)), { status: "stopped" });
    assert.deepEqual([at(w.runtime, 0, 64, -10), at(w.runtime, 0, 65, -10)], ["air", "air"], "dug, no gate yet");
    assert.deepEqual(notedAt(w, LINE_COLUMN), []);
    const result = await next(w, putGate(GATE));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.equal(at(w.runtime, 0, 64, -10), "oak_fence_gate");
  });

  test(`a ${how} between the dig and the gate of a cut on an inner edge: the old id is unknown and a stretch is built, with no watch pass between`, async () => {
    const abort = new AbortController();
    const w = village({ signal: abort.signal });
    innerCutWall(w, [MEMBER_STRETCH]);
    carryGate(w.runtime);
    await watched(w);
    stopDuring(w, "pick_up_items", how, abort);
    assert.deepEqual(await run(w, putGate(INNER_GATE)), { status: "stopped" });
    assert.deepEqual(notedAt(w, INNER_COLUMN), []);
    const gone = await next(w, putGate(INNER_GATE));
    assert.ok(gone.status === "failed" && gone.detail.startsWith(`there is no wall stretch or gate "${INNER_GATE}"`), JSON.stringify(gone));
    assert.deepEqual(await next(w, build(MEMBER_STRETCH)), done("built the south wall, south 11,10: 7 cobblestone placed; the wall is closed"));
  });
}

test("a death that leaves the cut column unreadable: once it is read again, the dug cells leave the note, the standing ones stay, and the gate goes in", async () => {
  const cases = [
    { name: "dug, then in an unloaded chunk", tool: "pick_up_items", blind: "unloaded", kept: 0 },
    { name: "not dug yet, in an unloaded chunk", tool: "build_structure", blind: "unloaded", kept: 2 },
    { name: "dug, then the read fails", tool: "pick_up_items", blind: "failed", kept: 0 },
  ] as const;
  for (const { name, tool, blind, kept } of cases) {
    const w = village();
    ownWall(w);
    carryGate(w.runtime);
    await watched(w);
    const blocksIn = w.runtime.blocksIn.bind(w.runtime);
    let shown: readonly string[] = [];
    stopDuring(w, tool, "death", new AbortController(), () => {
      shown = [64, 65].map((y) => at(w.runtime, 0, y, -10)!);
      if (blind === "failed") w.runtime.blocksIn = () => Promise.reject(new Error("view_blocks failed"));
      else for (const y of [64, 65]) set(w.runtime, LINE_COLUMN, y, "unloaded");
    });
    assert.deepEqual(await run(w, putGate(GATE)), { status: "stopped" }, name);
    w.runtime.blocksIn = blocksIn;
    [64, 65].forEach((y, i) => set(w.runtime, LINE_COLUMN, y, shown[i]!));
    await watchPass(w);
    assert.equal(notedAt(w, LINE_COLUMN).length, kept, name);
    const result = await next(w, putGate(GATE));
    assert.equal(result.status, "done", `${name}: ${JSON.stringify(result)}`);
    assert.equal(at(w.runtime, 0, 64, -10), "oak_fence_gate", name);
  }
});
