// The village wall read from the world (Task 10): what each pass reads, the gates it gives, and when it reads nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { villageRowsSeenBy } from "../testing-land.ts";
import { areaKey, type Position } from "../runtime-client.ts";
import type { SignClaimFact } from "../runtime-signs.ts";
import type { ProtectedArea } from "../runtime-types.ts";
import { FakeRuntime } from "../testing.ts";
import { cellsIn, claimOf, DIM, EAST_WALL, HOME, HOME_ROW, HOST, HOUSE, MEMBER_HOME, plotRow, readWhole, SELF, VILLAGE, wallUp, world } from "./wall-fixtures.test.ts";
import { type Column, columnKey, innerRuns, stretches } from "./wall-line.ts";
import { wallNoteSchema } from "./notes.ts";
import { markWallStale, newWallMemo, wallDue, type WallMemo } from "./wall-memo.ts";
import { lightForms, readWall, WALL_READS_PER_PASS } from "./wall-read.ts";
import { type WallFacts, type WallNoteRun, wallNoteRuns, type WallRun } from "./wall-runs.ts";
import { type WallContext, wallSite, type WallSource } from "./wall-site.ts";
import { newWallReader, readVillageWall, standingCellsOf, type VillageWallInput } from "./wall-watch.ts";

/** A north line column of the home at HOST (its box runs z -10..10; the line is the box's edge ring). */
const AT = { x: 0, z: -10 };
const KEY = columnKey(AT);

/** A source that counts its reads, each the box it was asked for. */
function counting(runtime: FakeRuntime): { source: WallSource; reads: { min: Position; max: Position }[] } {
  const reads: { min: Position; max: Position }[] = [];
  return { reads, source: { blocksIn: (min, max) => { reads.push({ min, max }); return runtime.blocksIn(min, max); } } };
}

function contextOf(source: WallSource, areas: readonly ProtectedArea[], over: Partial<WallContext> = {}): WallContext {
  return { source, self: SELF, dimension: DIM, at: HOST, home: { door: HOST, dimension: DIM, min: HOUSE.min, max: HOUSE.max }, areas, claims: [], lightBlock: "torch", ...over };
}

test("lightForms: a torch's forms are the floor torch and the wall torch, from game data", () => {
  assert.deepEqual([...lightForms("torch")].sort(), ["torch", "wall_torch"]);
});

test("a home in another dimension reads no wall: no call", async () => {
  const runtime = world();
  const { source, reads } = counting(runtime);
  assert.equal(wallSite(contextOf(source, VILLAGE, { dimension: "the_nether" })), undefined);
  assert.equal(await readWall(contextOf(source, VILLAGE, { dimension: "the_nether" }), newWallMemo(), 0), undefined);
  assert.equal(reads.length, 0);
});

test("out of reach: no unit within reach of the bot is read, and every run stays unread", async () => {
  const runtime = world();
  const { source, reads } = counting(runtime);
  const facts = await readWall(contextOf(source, VILLAGE, { at: { x: 1000, y: 64, z: 0 } }), newWallMemo(), 0);
  assert.equal(reads.length, 0);
  assert.ok(facts !== undefined && facts.runs.length > 0 && facts.runs.every((run) => run.state === "unread"));
});

test("standing cells in the facts: both cells of a player-built column, and the ground a drop column stands on", async () => {
  const cases = [
    { name: "player-built", blocks: [[64, "cobblestone"], [65, "cobblestone"]] as const, standing: [64, 65] },
    { name: "drop", blocks: [[62, "air"], [63, "air"]] as const, standing: [61] },
  ];
  for (const { name, blocks, standing } of cases) {
    const runtime = world();
    for (const [y, block] of blocks) runtime.world.set(areaKey(AT.x, y, AT.z), block);
    const facts = await readWall(contextOf(counting(runtime).source, VILLAGE), newWallMemo(), 0);
    for (const row of standing) assert.ok(facts?.standing.some((cell) => cell.x === AT.x && cell.y === row && cell.z === AT.z), `${name}: ${row} stands`);
  }
});

test("a broken stretch reads to build: the run holding its low column is to_build", async () => {
  const runtime = world();
  runtime.world.set(areaKey(AT.x, 63, AT.z), "air");
  const facts = await readWall(contextOf(counting(runtime).source, VILLAGE), newWallMemo(), 0);
  assert.ok(facts?.runs.some((run) => run.state === "to_build" && run.from.z === AT.z && run.from.x <= AT.x && run.to.x >= AT.x));
});

test("a stretch to build counts the blocks it needs (fill) and is partly standing only when some of it stands (plan 2026-12-23-collab-s5-walls Task 16)", async () => {
  const runtime = world();
  await buildWall(runtime, contextOf(counting(runtime).source, VILLAGE), newWallMemo());
  // AT is the gate column after a build: the missing block sits in the stretch beside it (not a gate), the top of the wall.
  const low = { x: AT.x + 3, z: AT.z };
  runtime.world.set(areaKey(low.x, 65, low.z), "air");
  const facts = await readWall(contextOf(counting(runtime).source, VILLAGE), newWallMemo(), 0);
  const mend = facts?.runs.find((run) => run.state === "to_build" && run.from.z === low.z && run.from.x <= low.x && run.to.x >= low.x);
  assert.equal(mend?.fill, 1, "one cell is missing: one block needed");
  assert.equal(mend?.partlyStanding, true, "its other cells stand");
  const empty = await readWall(contextOf(counting(new FakeRuntime()).source, VILLAGE), newWallMemo(), 0);
  const fresh = empty?.runs.filter((run) => run.state === "to_build") ?? [];
  assert.ok(fresh.length > 0, "an empty wall has stretches to build");
  assert.ok(fresh.every((run) => run.fill > 0 && !run.partlyStanding), "every blank stretch needs blocks and none of it stands");
});

test("over a line column: a stranger's claim and a member's row with no village flag are a gap taken, a member's claim a gap house, the bot's own plain row is no gap", async () => {
  const over = { min: { x: AT.x, y: 63, z: AT.z }, max: { x: AT.x, y: 66, z: AT.z } };
  const row = (owner: string): ProtectedArea => ({ regionId: 9, label: `${owner} plain`, owner, ...over, dimension: DIM });
  const cases = [
    { name: "a stranger's claim", areas: VILLAGE, claims: [claimOf("eve", over.min, over.max)], whys: ["taken"] },
    { name: "a member's row with no village flag", areas: [...VILLAGE, row("ana")], claims: [], whys: ["taken"] },
    // Private while unfinished too: `build_structure` refuses a wall cell there (review 2026-12-28 W3).
    { name: "a member's open house, an area claim", areas: VILLAGE, claims: [claimOf("ana", over.min, over.max)], whys: ["house"] },
    { name: "the bot's own plain row", areas: [...VILLAGE, row(SELF)], claims: [], whys: [] },
  ];
  for (const { name, areas, claims, whys } of cases) {
    const facts = await readWall(contextOf(counting(world()).source, areas, { claims }), newWallMemo(), 0);
    const gaps = facts!.runs.filter((run) => run.state === "gap" && run.from.x <= AT.x && run.to.x >= AT.x);
    assert.deepEqual(gaps.map((run) => run.why), whys, name);
  }
});

test("a member's open house with a door keeps its 9 x 9 plot private, not the whole reach of its sign", () => {
  // The sign diagonal from the door: its 19 x 19 area reaches the member's plot edge at x 31 (review 2026-12-28 W3).
  const door = { x: 21, y: 64, z: 0 };
  const open = { ...claimOf("ana", { x: 13, y: 55, z: -8 }, { x: 31, y: 73, z: 10 }), door };
  const { houses } = wallSite(contextOf(counting(world()).source, VILLAGE, { claims: [open] }))!;
  const isHouse = (x: number, z: number) => houses.some(({ min, max }) => x >= min.x && x <= max.x && z >= min.z && z <= max.z);
  assert.deepEqual([isHouse(25, 4), isHouse(26, 0), isHouse(31, 0)], [true, false, false]);
});

test("a wall torch on a line column is cleared before a fill, not a gap", async () => {
  const runtime = world();
  runtime.world.set(areaKey(AT.x, 64, AT.z), "wall_torch");
  const memo = newWallMemo();
  await readWall(contextOf(counting(runtime).source, VILLAGE), memo, 0);
  assert.ok(memo.columns.get(KEY)?.state.clear.some((cell) => cell.x === AT.x && cell.y === 64 && cell.z === AT.z));
});

test("a failed read changes nothing and throws nothing: no column kept, the runs unread; the next pass reads again and completes the wall", async () => {
  const runtime = world();
  let failing = true;
  const source: WallSource = { blocksIn: async (min, max) => { if (failing) throw new Error("view_blocks failed"); return runtime.blocksIn(min, max); } };
  const memo = newWallMemo();
  const first = await readWall(contextOf(source, VILLAGE), memo, 0);
  assert.equal(memo.columns.size, 0);
  assert.equal(first?.complete, false);
  assert.ok(first?.runs.every((run) => run.state === "unread"));
  failing = false;
  const second = await readWall(contextOf(source, VILLAGE), memo, 1);
  assert.equal(second?.complete, true);
});

test("an unloaded cell leaves its column unread; the next pass that reads it keeps it", async () => {
  const runtime = world();
  runtime.world.set(areaKey(AT.x, 64, AT.z), "unloaded");
  const memo = newWallMemo();
  const first = await readWall(contextOf(counting(runtime).source, VILLAGE), memo, 0);
  assert.equal(memo.columns.has(KEY), false);
  assert.ok(first?.runs.some((run) => run.state === "unread" && run.from.x <= AT.x && run.to.x >= AT.x));
  runtime.world.delete(areaKey(AT.x, 64, AT.z));
  await readWall(contextOf(counting(runtime).source, VILLAGE), memo, 1);
  assert.equal(memo.columns.has(KEY), true);
});

test("no gate is made while a line column is unread: the facts' gates stay the standing ones", async () => {
  const farm = plotRow("ana", "farm", { x: 17, y: 64, z: 0 }, 10, 1);
  const complete = await readWall(contextOf(counting(world()).source, [HOME_ROW, farm]), newWallMemo(), 0);
  assert.ok((complete?.gates.filter((g) => !g.standing).length ?? 0) > 0, "a complete village gets a new gate");
  const runtime = world();
  runtime.world.set(areaKey(AT.x, 64, AT.z), "unloaded");
  const partial = await readWall(contextOf(counting(runtime).source, [HOME_ROW, farm]), newWallMemo(), 0);
  assert.equal(partial?.complete, false);
  assert.equal(partial?.gates.filter((g) => !g.standing).length, 0);
});

test("two reading orders give the same gates", async () => {
  const farms = [17, 30].map((x) => plotRow("ana", "farm", { x, y: 64, z: 0 }, 10 + x, 1));
  const areas = [HOME_ROW, ...farms];
  const gatesFrom = async (at: Position) => (await readWhole(contextOf(counting(world()).source, areas, { at }))).gates.map((g) => g.id);
  // Both bot places are within reach (HOME_LIGHT_RANGE) of every unit, so each order reads the whole wall.
  assert.deepEqual(await gatesFrom(HOST), await gatesFrom({ x: 26, y: 64, z: 0 }));
});

test("the timer: a pass is due with none before it, not within the period after one, and due again once the period ran out", async () => {
  const memo = newWallMemo();
  assert.equal(wallDue(memo, 0, 300_000), true);
  await readWall(contextOf(counting(world()).source, VILLAGE), memo, 0);
  assert.equal(wallDue(memo, 1_000, 300_000), false);
  assert.equal(wallDue(memo, 300_000, 300_000), true);
});

function villageInput(source: WallSource, over: Partial<VillageWallInput> = {}): VillageWallInput {
  return { source, self: SELF, home: HOME, snapshot: { position: HOST, dimension: DIM }, areas: VILLAGE, claims: [], lightBlock: "torch", periodMs: 300_000, log: () => undefined, keepBuilt: () => undefined, ...over };
}

/** Cobblestone 2 high on the column `x`, rows z from `-half` to `half`. */
function oldWall(runtime: FakeRuntime, x: number, half: number): void {
  for (let z = -half; z <= half; z += 1) for (const y of [64, 65]) runtime.world.set(areaKey(x, y, z), "cobblestone");
}

const newGatesOf = (facts: WallFacts) => facts.gates.filter((gate) => !gate.standing);

test("no new gate while an inner run is unread, though every line column is read", async () => {
  const areas = [HOME_ROW, plotRow("ana", "home", { x: 21, y: 64, z: 0 }, 2, 1)];
  const runtime = world();
  // A cell on the shared edge, beside no line column.
  runtime.world.set(areaKey(10, 64, 0), "unloaded");
  const context = contextOf(counting(runtime).source, areas);
  const memo = newWallMemo();
  const facts = await readWall(context, memo, 0);
  assert.ok(wallSite(context)!.line.every((column) => memo.columns.has(columnKey(column))), "every line column is read");
  assert.equal(facts?.complete, false);
  assert.deepEqual(newGatesOf(facts!), []);
});

test("a new gate's column is in no stretch run", async () => {
  const facts = await readWhole(contextOf(counting(world()).source, VILLAGE));
  const [gate] = newGatesOf(facts);
  const over = facts.runs.filter((run) => run.from.x <= gate!.x && gate!.x <= run.to.x && run.from.z <= gate!.z && gate!.z <= run.to.z);
  assert.deepEqual(over.map((run) => run.id), [gate!.id]);
});

test("40 line stretches and 35 inner runs: every stretch is read by pass 2, every run by pass 4, and the next pass re-reads the oldest", async () => {
  // Four homes in a square and two farms on each side of it: 44 stretches and 40 inner runs, all in reach of the middle.
  const homes = [[21, 0], [0, 21], [21, 21]].map(([x, z], i) => plotRow("ana", "home", { x: x!, y: 64, z: z! }, 20 + i, 1));
  const farms = [[-17, 0], [38, 0], [-17, 21], [38, 21]].map(([x, z], i) => plotRow("ana", "farm", { x: x!, y: 64, z: z! }, 30 + i, 1));
  const at = { x: 10, y: 64, z: 10 };
  const { source, reads } = counting(world());
  const context = contextOf(source, [HOME_ROW, ...homes, ...farms], { at });
  const site = wallSite(context)!;
  const runs = innerRuns(site.land, site.line);
  assert.ok(stretches(site.land, site.line, []).length >= 40 && runs.length >= 35, "the village is at least as large as the case names");
  const memo = newWallMemo();
  const runsRead = () => runs.filter((run) => memo.runs.has(`inner ${columnKey(run[0]!)}`)).length;
  await readWall(context, memo, 0);
  assert.equal(reads.length, WALL_READS_PER_PASS, "a pass reads its budget of units");
  assert.ok(site.line.some((column) => !memo.columns.has(columnKey(column))), "pass 1 leaves some column unread");
  await readWall(context, memo, 1);
  assert.ok(site.line.every((column) => memo.columns.has(columnKey(column))), "pass 2 has read every line stretch");
  assert.ok(runsRead() < runs.length, "and not yet every inner run");
  await readWall(context, memo, 2);
  await readWall(context, memo, 3);
  assert.equal(runsRead(), runs.length, "pass 4 has read every inner run");
  const before = new Map(memo.tried);
  const oldest = Math.min(...before.values());
  const newest = Math.max(...before.values());
  const readsBefore = reads.length;
  await readWall(context, memo, 4);
  assert.equal(reads.length - readsBefore, WALL_READS_PER_PASS);
  const keysTried = (seq: number) => [...before].filter(([, tried]) => tried === seq).map(([key]) => key);
  assert.ok(keysTried(oldest).every((key) => memo.tried.get(key)! > newest), "every unit unread the longest is read again");
  assert.ok(keysTried(newest).some((key) => memo.tried.get(key) === newest), "while some of the last pass's are not");
});

test("two members with the same rows read the same gates, each with its own home and the other's claim", async () => {
  // Ana's home touches the bot's to the south-east: the bot's door wants north, hers south, so each counts its own.
  const centre = { x: 0, y: 64, z: 21 };
  const areas = [HOME_ROW, plotRow("ana", "home", centre, 2, 2)];
  const house = { min: { x: -3, y: 64, z: 18 }, max: { x: 3, y: 67, z: 24 } };
  const botClaim: SignClaimFact = { ...claimOf(SELF, HOUSE.min, HOUSE.max, "structure"), door: HOST };
  const anaClaim: SignClaimFact = { ...claimOf("ana", house.min, house.max, "structure"), door: centre };
  const bot = await readWhole(contextOf(counting(world()).source, areas, { claims: [anaClaim] }));
  const ana = await readWhole(contextOf(counting(world()).source, villageRowsSeenBy("ana", areas), { self: "ana", at: centre, home: { door: centre, dimension: DIM, ...house }, claims: [botClaim] }));
  assert.deepEqual(newGatesOf(bot).map((gate) => gate.side).sort(), ["north", "south"]);
  assert.deepEqual(ana.gates, bot.gates);
});

test("a member's house roof beside the line, read from both members' stores, gives equal verdicts and gates", async () => {
  // Ana's house stands one row inside the north line, under a roof: its columns are no ground for the line beside it.
  const centre = { x: 21, y: 64, z: 0 };
  const areas = [HOME_ROW, plotRow("ana", "home", centre, 2, 2)];
  const house = { min: { x: 17, y: 64, z: -9 }, max: { x: 25, y: 67, z: -3 } };
  const door = { x: 21, y: 64, z: -3 };
  const roofed = () => {
    const runtime = world();
    for (let x = house.min.x; x <= house.max.x; x += 1) for (let z = house.min.z; z <= house.max.z; z += 1) runtime.world.set(areaKey(x, house.max.y, z), "cobblestone");
    return counting(runtime).source;
  };
  const anaAreas = villageRowsSeenBy("ana", areas);
  const read = async (context: WallContext) => {
    const memo = newWallMemo();
    const facts = await readWhole(context, memo);
    return { gates: facts.gates, verdicts: [...memo.columns].sort(([a], [b]) => a.localeCompare(b)) };
  };
  const anaClaim: SignClaimFact = { ...claimOf("ana", house.min, house.max, "structure"), door };
  const botClaim: SignClaimFact = { ...claimOf(SELF, HOUSE.min, HOUSE.max, "structure"), door: HOST };
  const bot = await read(contextOf(roofed(), areas, { claims: [anaClaim] }));
  const ana = await read(contextOf(roofed(), anaAreas, { self: "ana", home: { door, dimension: DIM, ...house }, claims: [botClaim] }));
  assert.deepEqual(ana.verdicts, bot.verdicts);
  assert.deepEqual(ana.gates, bot.gates);
});

test("a standing inner run with no gate behind it gives one more gate, on the part it shuts off", async () => {
  const areas = [HOME_ROW, plotRow("ana", "home", { x: 21, y: 64, z: 0 }, 2, 1)];
  const clean = await readWhole(contextOf(counting(world()).source, areas));
  const runtime = world();
  oldWall(runtime, 10, 9);
  const walled = await readWhole(contextOf(counting(runtime).source, areas));
  assert.equal(newGatesOf(clean).length, 1);
  assert.equal(newGatesOf(walled).length, 2);
  assert.ok(newGatesOf(walled).some((gate) => gate.x > 10), "the added gate is behind the old wall");
  assert.ok(walled.runs.some((run) => run.state === "old"), "the run is listed old");
});

test("a torch on the column a gate would take moves the gate", async () => {
  const [before] = newGatesOf(await readWhole(contextOf(counting(world()).source, VILLAGE)));
  const runtime = world();
  runtime.world.set(areaKey(before!.x, 64, before!.z), "torch");
  const after = newGatesOf(await readWhole(contextOf(counting(runtime).source, VILLAGE)));
  assert.equal(after.length, 1);
  assert.equal(after[0]!.side, before!.side);
  assert.notDeepEqual([after[0]!.x, after[0]!.z], [before!.x, before!.z]);
});

test("two plots whose centre rows differ by 2 are read in separate units, leaving no column unread", async () => {
  const areas = [HOME_ROW, plotRow("ana", "farm", { x: 17, y: 66, z: 0 }, 10, 1)];
  const { source, reads } = counting(world());
  const memo = newWallMemo();
  const context = contextOf(source, areas);
  const facts = await readWhole(context, memo);
  assert.deepEqual([...new Set(reads.map((read) => read.min.y))].sort(), [60, 62]);
  assert.ok(wallSite(context)!.line.every((column) => memo.columns.has(columnKey(column))));
  assert.ok(!facts.runs.some((run) => run.state === "unread"));
});

test("the barriers of an inner run that no longer exists count for nothing", async () => {
  // A second home east of the first with an old wall between them, then that plot made again 8 blocks south with the wall
  // gone: the inner runs start at other columns, and the old runs, kept in the memo, would still shut the new plot off.
  const walled = world();
  oldWall(walled, 10, 9);
  const memo = newWallMemo();
  await readWhole(contextOf(counting(walled).source, [HOME_ROW, plotRow("ana", "home", { x: 21, y: 64, z: 0 }, 2, 1)]), memo);
  const context = contextOf(counting(world()).source, [HOME_ROW, plotRow("ana", "home", { x: 21, y: 64, z: 8 }, 3, 1)]);
  const site = wallSite(context)!;
  const current = new Set(innerRuns(site.land, site.line).map((run) => `inner ${columnKey(run[0]!)}`));
  assert.ok([...memo.runs].some(([id, run]) => !current.has(id) && run.barriers.length > 0), "a walled run of the old layout is gone");
  let facts: WallFacts | undefined;
  for (let pass = 20; pass < 28; pass += 1) facts = await readWall(context, memo, pass);
  assert.deepEqual(facts?.gates, (await readWhole(context)).gates);
});

test("a standing gate that leads nowhere is listed with leadsOut false and does not serve its side: a new gate is offered on it", async () => {
  // Two homes touching (x 7..10): the home's old north gate 7,-10 has wall north (7,-11) and west (6,-10).
  const ana = plotRow("ana", "home", { x: 17, y: 64, z: -21 }, 2, 2);
  const runtime = world();
  runtime.world.set(areaKey(7, 64, -10), "oak_fence_gate");
  const facts = await readWhole(contextOf(counting(runtime).source, [HOME_ROW, ana]));
  const dead = facts.gates.find((gate) => gate.standing && gate.x === 7 && gate.z === -10);
  assert.ok(dead !== undefined, "the standing gate 7,-10 is listed");
  assert.equal(dead.leadsOut, false);
  assert.ok(newGatesOf(facts).some((gate) => gate.side === dead.side && gate.leadsOut), `a new gate on the ${dead.side} side`);
});

test("a wall marked stale is read again by the next pass, within the period", async () => {
  const { source, reads } = counting(world());
  const reader = newWallReader();
  await readVillageWall(reader, villageInput(source), 0, () => undefined);
  const readsAfterFirst = reads.length;
  markWallStale(reader.memo);
  await readVillageWall(reader, villageInput(source), 1_000, () => undefined);
  assert.ok(reads.length > readsAfterFirst);
});

test("a wall whose reads all fail writes no note and is logged once until a good read, which writes one; the next failure is logged again", async () => {
  const runtime = world();
  let failing = true;
  const source: WallSource = { blocksIn: async (min, max) => { if (failing) throw new Error("view_blocks failed"); return runtime.blocksIn(min, max); } };
  const lines: string[] = [];
  const notes: { runs: WallNoteRun[]; at: string }[] = [];
  const reader = newWallReader();
  const input = villageInput(source, { log: (line) => lines.push(line) });
  const readAt = (now: number) => readVillageWall(reader, input, now, (note) => notes.push(note));
  await readAt(0);
  await readAt(300_000);
  assert.deepEqual(lines, ["could not read your village wall: Error: view_blocks failed"]);
  assert.equal(notes.length, 0, "a pass that kept nothing says nothing");
  failing = false;
  await readAt(600_000);
  assert.equal(notes.length, 1, "the good pass after the period writes");
  failing = true;
  await readAt(900_000);
  assert.equal(lines.length, 2);
});

test("a bot with a home and no other member's row is no member: no site, no read, no note, no cells", async () => {
  const { source, reads } = counting(world());
  assert.equal(wallSite(contextOf(source, [HOME_ROW])), undefined);
  const reader = newWallReader();
  const notes: { runs: WallNoteRun[]; at: string }[] = [];
  await readVillageWall(reader, villageInput(source, { areas: [HOME_ROW] }), 0, (note) => notes.push(note));
  assert.deepEqual([reads, notes, standingCellsOf(reader)], [[], [], []]);
});

test("a wall of another dimension or out of reach is never read", async () => {
  const { source, reads } = counting(world());
  const reader = newWallReader();
  await readVillageWall(reader, villageInput(source, { snapshot: { position: HOST, dimension: "the_nether" } }), 0, () => undefined);
  await readVillageWall(reader, villageInput(source, { snapshot: { position: { x: 500, y: 64, z: 0 }, dimension: DIM } }), 0, () => undefined);
  assert.deepEqual(reads, []);
});

test("the note is written at the first read, not again within the period or while its runs are unchanged, and again when the wall changes", async () => {
  const runtime = world();
  runtime.world.set(areaKey(AT.x, 64, AT.z), "unloaded");
  const { source, reads } = counting(runtime);
  const reader = newWallReader();
  const notes: { runs: WallNoteRun[]; at: string }[] = [];
  const write = (note: { runs: WallNoteRun[]; at: string }) => notes.push(note);
  await readVillageWall(reader, villageInput(source), 0, write);
  assert.equal(notes.length, 1);
  const readsAfterFirst = reads.length;
  await readVillageWall(reader, villageInput(source), 1_000, write);
  assert.equal(reads.length, readsAfterFirst, "within the period nothing is read");
  await readVillageWall(reader, villageInput(source, { periodMs: 0 }), 2_000, write);
  assert.ok(reads.length > readsAfterFirst, "due again, so the wall is read again");
  assert.equal(notes.length, 1, "the runs did not change, so no second note");
  runtime.world.delete(areaKey(AT.x, 64, AT.z));
  await readVillageWall(reader, villageInput(source, { periodMs: 0 }), 3_000, write);
  assert.equal(notes.length, 2, "a changed wall writes its runs");
  // The run of the north line over AT: the south line spans the same x.
  const readAtColumn = notes.map((note) => note.runs.some((run) => run.state !== "unread" && run.from.z === AT.z && run.from.x <= AT.x && run.to.x >= AT.x));
  assert.deepEqual(readAtColumn, [false, true], "the column's run is unread in the first note and read in the second");
});

test("a new record of the same house keeps the memo; another door starts a new one", async () => {
  const { source } = counting(world());
  const reader = newWallReader();
  await readVillageWall(reader, villageInput(source), 0, () => undefined);
  const first = reader.memo;
  await readVillageWall(reader, villageInput(source, { home: { ...HOME, name: "ben" } }), 1_000, () => undefined);
  assert.equal(reader.memo, first, "the same door and dimension is the same house: its memo is kept");
  await readVillageWall(reader, villageInput(source, { home: { ...HOME, door: { x: 20, y: 64, z: 2 } } }), 2_000, () => undefined);
  assert.notEqual(reader.memo, first, "another door is another home: a new memo");
});

test("the reader keeps the last read's standing cells, and a new reader has none", async () => {
  const runtime = world();
  runtime.world.set(areaKey(AT.x, 64, AT.z), "cobblestone");
  runtime.world.set(areaKey(AT.x, 65, AT.z), "cobblestone");
  const reader = newWallReader();
  await readVillageWall(reader, villageInput(counting(runtime).source), 0, () => undefined);
  assert.ok(standingCellsOf(reader).some((cell) => cell.x === AT.x && cell.y === 64 && cell.z === AT.z));
  assert.deepEqual(standingCellsOf(newWallReader()), []);
});

test("the standing cells go with the membership: no longer a member, or in another dimension, gives none; a member again gets them back (Task 24)", async () => {
  const runtime = world();
  runtime.world.set(areaKey(AT.x, 64, AT.z), "cobblestone");
  runtime.world.set(areaKey(AT.x, 65, AT.z), "cobblestone");
  const { source } = counting(runtime);
  const reader = newWallReader();
  await readVillageWall(reader, villageInput(source), 0, () => undefined);
  assert.ok(standingCellsOf(reader).length > 0, "a member reads the cells");
  await readVillageWall(reader, villageInput(source, { areas: [HOME_ROW] }), 1_000_000, () => undefined);
  assert.deepEqual(standingCellsOf(reader), [], "no village row: no cells");
  await readVillageWall(reader, villageInput(source, { snapshot: { position: HOST, dimension: "the_nether" } }), 1_000_000, () => undefined);
  assert.deepEqual(standingCellsOf(reader), [], "in another dimension: no cells");
  // Back as a member inside the period: the last read is still kept, and its cells come back at once.
  await readVillageWall(reader, villageInput(source), 1_000_100, () => undefined);
  assert.ok(standingCellsOf(reader).length > 0, "a member again: its cells return");
});

test("a member's claim whose box is no house of the village adds no door: a far farm-only member's claim gives the same gates", async () => {
  const farm = plotRow("ana", "farm", { x: 17, y: 64, z: 0 }, 10, 2);
  const far: SignClaimFact = { ...claimOf("ana", { x: -2, y: 64, z: 198 }, { x: 2, y: 70, z: 202 }, "structure"), door: { x: 0, y: 64, z: 200 } };
  const gatesWith = async (claims: SignClaimFact[]) => (await readWhole(contextOf(counting(world()).source, [HOME_ROW, farm], { claims }))).gates.map((gate) => gate.id);
  assert.deepEqual(await gatesWith([far]), await gatesWith([]));
});

test("an unloaded cell elsewhere does not uncut a standing gate: no non-standing run crosses the gate's column", async () => {
  const ana = plotRow("ana", "home", { x: 17, y: 64, z: -21 }, 2, 2);
  const runtime = world();
  runtime.world.set(areaKey(7, 64, -10), "oak_fence_gate");
  runtime.world.set(areaKey(AT.x, 64, AT.z), "unloaded");
  const facts = await readWall(contextOf(counting(runtime).source, [HOME_ROW, ana]), newWallMemo(), 0);
  assert.equal(facts?.complete, false);
  assert.ok(facts?.gates.some((gate) => gate.standing && gate.x === 7 && gate.z === -10), "the standing gate is listed");
  assert.ok(!facts?.runs.some((run) => run.state !== "standing" && run.from.z === -10 && run.to.z === -10 && run.from.x <= 7 && run.to.x >= 7), "no non-standing run crosses the gate's column");
});

/** A memo after one pass that read the small village, so a note may be written from it. */
async function keptMemo(): Promise<WallMemo> {
  const memo = newWallMemo();
  await readWall(contextOf(counting(world()).source, VILLAGE), memo, 0);
  return memo;
}

test("the note keeps at most 128 runs: 128 pass whole, 129 are cut to 128, and the note's schema takes 128 and no more", async () => {
  const runsOf = (count: number): WallFacts => ({
    gates: [], standing: [], complete: false, closed: false, old: [], takeDownDue: false,
    runs: Array.from({ length: count }, (_, i): WallRun => ({ id: `run ${i}`, from: { x: i, z: 0 }, to: { x: i, z: 0 }, state: "unread", fill: 0, partlyStanding: false })),
  });
  assert.equal(wallNoteRuns(await keptMemo(), runsOf(128))?.length, 128);
  assert.equal(wallNoteRuns(await keptMemo(), runsOf(129))?.length, 128);
  const schemaTakes = (runs: readonly WallRun[]) => wallNoteSchema.safeParse({ kind: "village_wall", runs, at: "now" }).success;
  assert.equal(schemaTakes(runsOf(128).runs), true);
  assert.equal(schemaTakes(runsOf(129).runs), false);
});

test("the note saves neither a run's needed blocks nor 'partly standing', and a change in them alone writes nothing (plan 2026-12-23-collab-s5-walls Task 16)", async () => {
  const memo = await keptMemo();
  const run = { id: "north 0,0", from: { x: 0, z: 0 }, to: { x: 6, z: 0 }, state: "to_build" as const };
  const facts = (fill: number, partlyStanding: boolean): WallFacts => ({ gates: [], standing: [], complete: false, closed: false, old: [], takeDownDue: false, runs: [{ ...run, fill, partlyStanding }] });
  assert.deepEqual(wallNoteRuns(memo, facts(7, false)), [run]);
  assert.equal(wallNoteRuns(memo, facts(3, true)), undefined, "only the read's own counts moved");
});

/**
 * Passes that build the wall in the fake world as the game answers a placed block: each pass's fill cells become cobblestone
 * and each missing gate a fence gate, until the facts say closed (at most 12 passes); the last pass's facts come back.
 */
async function buildWall(runtime: FakeRuntime, context: WallContext, memo: WallMemo): Promise<WallFacts> {
  let facts: WallFacts | undefined;
  for (let pass = 0; pass < 12; pass += 1) {
    facts = await readWall(context, memo, pass);
    if (facts?.closed) break;
    // A gate's column is never filled (spec D3): the cells above a gate stay open.
    const gated = new Set((facts?.gates ?? []).map(columnKey));
    for (const kept of memo.columns.values()) for (const cell of kept.state.fill) if (!gated.has(columnKey(cell))) runtime.world.set(areaKey(cell.x, cell.y, cell.z), "cobblestone");
    for (const found of facts?.gates ?? []) if (!found.standing && found.y !== undefined) runtime.world.set(areaKey(found.x, found.y, found.z), "oak_fence_gate");
  }
  assert.ok(facts !== undefined, "a pass read the wall");
  return facts;
}

test("closed: a wall complete with every stretch and gate standing and no gap", async () => {
  const runtime = world();
  const facts = await buildWall(runtime, contextOf(counting(runtime).source, VILLAGE), newWallMemo());
  assert.equal(facts.closed, true);
  assert.ok(facts.runs.filter((run) => run.state !== "old").every((run) => run.state === "standing"), "every stretch and gate stands");
});

test("closed: an old inner wall left standing does not keep the wall open", async () => {
  const runtime = world();
  for (let z = -7; z <= 7; z += 1) for (const y of [64, 65]) runtime.world.set(areaKey(10, y, z), "cobblestone");
  const facts = await buildWall(runtime, contextOf(counting(runtime).source, VILLAGE), newWallMemo());
  assert.ok(facts.runs.some((run) => run.state === "old"), "an old run is read");
  assert.equal(facts.closed, true);
});

test("not closed: every stretch stands but the inner runs cannot be read, so the wall is not complete; and a stretch a stranger's claim cuts with a gap", async () => {
  const runtime = world();
  await buildWall(runtime, contextOf(counting(runtime).source, VILLAGE), newWallMemo());
  const site = wallSite(contextOf(counting(runtime).source, VILLAGE))!;
  const inner = new Set(innerRuns(site.land, site.line).map((run) => `${Math.min(...run.map((c) => c.x)) - 1},${Math.min(...run.map((c) => c.z)) - 1}`));
  const unread: WallSource = { blocksIn: (min, max) => (inner.has(`${min.x},${min.z}`) ? Promise.reject(new Error("unloaded")) : runtime.blocksIn(min, max)) };
  const unreadFacts = await readWall(contextOf(unread, VILLAGE), newWallMemo(), 0);
  assert.ok(unreadFacts?.runs.every((run) => run.state === "standing"), "every stretch and gate stands");
  assert.equal(unreadFacts?.complete, false);
  assert.equal(unreadFacts?.closed, false);
  const over = { min: { x: AT.x, y: 63, z: AT.z }, max: { x: AT.x, y: 66, z: AT.z } };
  const claimed = world();
  const facts = await buildWall(claimed, contextOf(counting(claimed).source, VILLAGE, { claims: [claimOf("eve", over.min, over.max)] }), newWallMemo());
  assert.equal(facts.closed, false);
  assert.ok(facts.runs.some((run) => run.state === "gap"), "the stranger's claim is a gap");
});

/** The line columns west of the shared edge (x -10..9): the home's three sides, each cobblestone 2 high. */
function walledHome(runtime: FakeRuntime, areas: readonly ProtectedArea[]): Column[] {
  const sides = wallSite(contextOf(counting(runtime).source, areas))!.line.filter((column) => column.x <= 9);
  wallUp(runtime, sides);
  return sides;
}

test("a home walled on three sides and by its old east wall, all its sealing cells noted: a cut gate on a line column, its two cells, and the stretches cut at it", async () => {
  const areas = [HOME_ROW, MEMBER_HOME];
  const runtime = world();
  const sides = walledHome(runtime, areas);
  wallUp(runtime, EAST_WALL);
  const built = cellsIn([...sides, ...EAST_WALL]);
  const facts = await readWhole(contextOf(counting(runtime).source, areas, { built }));
  const cut = facts.gates.filter((gate) => gate.cut === true);
  assert.equal(cut.length, 1);
  assert.deepEqual({ id: cut[0]!.id, x: cut[0]!.x, z: cut[0]!.z, standing: cut[0]!.standing, y: cut[0]!.y, cells: cut[0]!.cells }, {
    id: "gate north 0,-10", x: 0, z: -10, standing: false, y: 64,
    cells: [{ x: 0, y: 64, z: -10, block: "cobblestone" }, { x: 0, y: 65, z: -10, block: "cobblestone" }],
  });
  const over = facts.runs.filter((run) => run.id !== cut[0]!.id && run.from.x <= 0 && 0 <= run.to.x && run.from.z <= -10 && -10 <= run.to.z);
  assert.deepEqual(over, [], "no stretch crosses the cut gate's column");
  assert.ok(facts.runs.every((run) => run.why !== "sealed"), "the sealed part is served by the cut gate");
});

test("only the old east wall's cells noted: the cut gate is on an inner column, no line unit changes and no stretch changes", async () => {
  const areas = [HOME_ROW, MEMBER_HOME];
  const runtime = world();
  walledHome(runtime, areas);
  wallUp(runtime, EAST_WALL);
  const without = await readWhole(contextOf(counting(runtime).source, areas));
  const facts = await readWhole(contextOf(counting(runtime).source, areas, { built: cellsIn(EAST_WALL) }));
  const cut = facts.gates.filter((gate) => gate.cut === true);
  assert.deepEqual(cut.map((gate) => ({ x: gate.x, z: gate.z })), [{ x: 10, z: 0 }], "the cut gate is the east wall's middle column");
  const stretchesOf = (runs: readonly WallRun[]) => runs.filter((run) => run.state !== "old" && !run.id.startsWith("gate") && run.why !== "sealed");
  assert.deepEqual(stretchesOf(facts.runs), stretchesOf(without.runs), "no stretch changes");
});

test("a whole line walled by others, no level column: the sealed part is named and the wall is not closed", async () => {
  const areas = [HOME_ROW, MEMBER_HOME];
  const runtime = world();
  wallUp(runtime, wallSite(contextOf(counting(runtime).source, areas))!.line);
  const facts = await readWhole(contextOf(counting(runtime).source, areas));
  assert.deepEqual(facts.runs.filter((run) => run.why === "sealed").map((run) => run.id), ["sealed -9,-9"]);
  assert.equal(facts.closed, false);
});

test("no note: no cut gate and one run why sealed; before the wall is complete, no sealed run", async () => {
  const areas = [HOME_ROW, MEMBER_HOME];
  const runtime = world();
  walledHome(runtime, areas);
  wallUp(runtime, EAST_WALL);
  const facts = await readWhole(contextOf(counting(runtime).source, areas));
  assert.equal(facts.gates.filter((gate) => gate.cut === true).length, 0);
  assert.deepEqual(facts.runs.filter((run) => run.why === "sealed").map((run) => ({ id: run.id, state: run.state })), [{ id: "sealed -9,-9", state: "gap" }]);
  const site = wallSite(contextOf(counting(runtime).source, areas))!;
  const inner = new Set(innerRuns(site.land, site.line).map((run) => `${Math.min(...run.map((c) => c.x)) - 1},${Math.min(...run.map((c) => c.z)) - 1}`));
  const unread: WallSource = { blocksIn: (min, max) => (inner.has(`${min.x},${min.z}`) ? Promise.reject(new Error("unloaded")) : runtime.blocksIn(min, max)) };
  const early = await readWall(contextOf(unread, areas), newWallMemo(), 0);
  assert.equal(early?.complete, false, "an inner run is not read yet");
  assert.equal(early?.runs.some((run) => run.why === "sealed"), false, "no sealed run before the wall is complete");
});
