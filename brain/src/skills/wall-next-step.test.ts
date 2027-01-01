// The answers of the `wall` step lead to the next wall step (collaboration S5, walls amendment a1): each refusal and each
// outcome states its fact and quotes the step to send, which the schema and the skill take in the same state, and the
// facts the work prompt's list reads are those the step read.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import { wallContext } from "../agent/village-context.ts";
import { areaKey } from "../runtime-client.ts";
import { blockKindSchema } from "../runtime-blocks.ts";
import { VillageBoard } from "../village/board.ts";
import { nextWallPart, wallListHost, wallStretchList } from "../village/wall-facts.ts";
import { DIM, EAST_WALL, SELF, VILLAGE, world } from "../village/wall-fixtures.test.ts";
import type { Column } from "../village/wall-line.ts";
import type { WallFacts } from "../village/wall-runs.ts";
import { newWallReader } from "../village/wall-watch.ts";
import { carry, ownWall, refused, run, set, village, walledWorld, type World, wallStep, watched } from "./wall-step-fixtures.test.ts";

/** The village of {@link VILLAGE} on flat ground: its one new gate, and the stretches the line is cut into by it. */
const GATE = "gate north 0,-10";
const WEST = "north -10,-10";
const BY_GATE = "north -3,-10";
const EAST = "north 1,-10";
/** The columns of the stretch "south -10,10". */
const EAST_SOUTH: readonly Column[] = Array.from({ length: 7 }, (_, at) => ({ x: at - 10, z: 10 }));
/** Just inside the line, by the gate: {@link BY_GATE} 1 away (Manhattan), {@link EAST} 3, {@link WEST} 4. */
const BESIDE = { x: -1, y: 64, z: -9 };

const build = (stretch: string, block = "cobblestone"): Step => wallStep({ stretch, block });
const putGate = (stretch = GATE, gate = "oak_fence_gate"): Step => wallStep({ stretch, gate });
const stepText = (fields: Record<string, unknown>): string => JSON.stringify({ skill: "wall", ...fields });
const gateStep = stepText({ stretch: GATE, gate: "oak_fence_gate" });
const stretchStep = (stretch: string, block = "cobblestone"): string => stepText({ stretch, block });

/** A stretch of so many columns as an answer names it as the next part, with the bag holding enough. */
const nextStretch = (stretch: string, long: number, block = "cobblestone"): string =>
  `nearest open part: "${stretch}" (${long} long, takes ${2 * long} blocks, nothing to fetch), step for a stretch: ${stretchStep(stretch, block)}`;
const NEXT_GATE = `nearest open part: "${GATE}" (1 long, takes 1 fence gate, nothing to fetch), step for a gate: ${gateStep}`;

/** A member beside the gate with what a gate and the stretches take. */
function beside(gate: "standing" | "missing" = "standing"): World {
  const w = village();
  w.runtime.snapshot = { ...w.runtime.snapshot, position: BESIDE };
  if (gate === "standing") set(w.runtime, { x: 0, z: -10 }, 64, "oak_fence_gate");
  carry(w.runtime, { name: "cobblestone", count: 64 }, { name: "oak_fence_gate", count: 1 });
  return w;
}

/** Runs the step an answer quotes last, as the model would send it, and requires it done. */
async function takes(w: World, detail: string): Promise<string> {
  const quoted = detail.match(/\{"skill":"wall"[^}]*\}/gu)?.at(-1);
  assert.ok(quoted, `no step is quoted in: ${detail}`);
  const result = await run(w, stepSchema.parse(JSON.parse(quoted)));
  assert.equal(result.status, "done", `${quoted} -> ${JSON.stringify(result)}`);
  return result.status === "done" ? result.detail : "";
}

/** Every column of the line outside `open` held by another member. */
function heldByAna(w: World, columns: readonly Column[]): void {
  w.board.claimColumns(DIM, columns, "ana");
}

const lineRow = (from: number, to: number, z: number): Column[] => Array.from({ length: to - from + 1 }, (_, at) => ({ x: from + at, z }));

test("a column that stood but for a stair beside it is filled by the step", async () => {
  const stair = { x: -7, z: -10 };
  const above = { x: -6, z: -10 };
  const w = walledWorld([stair, above]);
  for (const x of [-8, -7, -6, -5]) {
    for (const y of [62, 63]) set(w.runtime, { x, z: -11 }, y, "air");
    set(w.runtime, { x, z: -9 }, 64, "dirt");
  }
  set(w.runtime, stair, 63, "air");
  carry(w.runtime, { name: "cobblestone", count: 8 });
  const result = await run(w, build(WEST));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual([64, 65, 66].map((y) => w.runtime.world.get(areaKey(above.x, y, above.z))), ["cobblestone", "cobblestone", "cobblestone"]);
});

test("a gate sent with \"block\", or a stretch with \"gate\":the whole step is quoted, with the item named when it fits", async () => {
  const cases = [
    { sent: build(GATE, "oak_fence_gate"), detail: `a gate takes "gate", not "block": send ${gateStep}` },
    // The item named is no fence gate: the gate carried is the one that is enough.
    { sent: build(GATE, "cobblestone"), detail: `a gate takes "gate", not "block": send ${gateStep}` },
  ];
  for (const { sent, detail } of cases) {
    const w = beside("missing");
    assert.equal(await refused(w, sent), detail);
    await takes(w, detail);
  }
  const w = beside();
  const detail = await refused(w, putGate(BY_GATE, "cobblestone"));
  assert.equal(detail, `a stretch takes "block", not "gate": send ${stretchStep(BY_GATE)}`);
  await takes(w, detail);
});

test("an item that is no full block or no fence gate: the step is quoted with the one carried that is", async () => {
  const w = beside();
  const block = await refused(w, build(BY_GATE, "oak_fence"));
  assert.equal(block, `"oak_fence" is no full block: name a full block in "block", as in ${stretchStep(BY_GATE)}`);
  await takes(w, block);
  const missing = beside("missing");
  const gate = await refused(missing, putGate(GATE, "oak_door"));
  assert.equal(gate, `"oak_door" is no fence gate: name a fence gate in "gate", as in ${gateStep}`);
  await takes(missing, gate);
});

test("too few of the block asked while another carried one is enough: that fact and its step", async () => {
  const w = beside();
  const needs = `needs 14 oak_log, you carry 0: fetch the rest with get_items, then send it again`;
  const one = await refused(w, build(WEST, "oak_log"));
  assert.equal(one, `${needs}; carried and enough for this stretch: cobblestone (64), as in ${stretchStep(WEST)}`);
  await takes(w, one);
  // Two are enough: both are named and the choice stays the model's.
  carry(w.runtime, { name: "cobblestone", count: 14 }, { name: "dirt", count: 20 }, { name: "oak_planks", count: 13 });
  assert.equal(await refused(w, build(EAST, "oak_log")),
    `needs 14 oak_log, you carry 0: fetch the rest with get_items, then send it again; carried and enough for this stretch: cobblestone (14), dirt (20), as in ${stretchStep(EAST, "<block id>")}`);
  carry(w.runtime, { name: "oak_planks", count: 13 });
  assert.equal(await refused(w, build(EAST, "oak_log")), needs);
});

test("too few of the fence gate asked while another is carried: that fact and its step", async () => {
  const w = beside("missing");
  w.runtime.blockKindOverrides = { ...w.runtime.blockKindOverrides, spruce_fence_gate: blockKindSchema.parse(w.runtime.blockKindOverrides!.oak_fence_gate) };
  w.runtime.blockTags = { ...w.runtime.blockTags, spruce_fence_gate: ["fence_gates"] };
  const detail = await refused(w, putGate(GATE, "spruce_fence_gate"));
  assert.equal(detail, `needs 1 spruce_fence_gate, you carry 0: fetch the rest with get_items, then send it again; carried and enough for this gate: oak_fence_gate (1), as in ${gateStep}`);
  await takes(w, detail);
});

test("a stretch while a gate is missing: what the nearest free gate takes and its step; held by another, that", async () => {
  const w = beside("missing");
  const detail = await refused(w, build(BY_GATE));
  assert.equal(detail, `put the gates in first: "${GATE}"; ${NEXT_GATE}`);
  await takes(w, detail);
  const held = beside("missing");
  heldByAna(held, [{ x: 0, z: -10 }]);
  assert.equal(await refused(held, build(BY_GATE)), `put the gates in first: "${GATE}"; every missing gate is being built by another member: do something else`);
});

test("an unknown id: the nearest free part with its step; for a gate id, that every gate stands when it does", async () => {
  const w = beside();
  const detail = await refused(w, putGate("gate north 99,99"));
  assert.ok(detail.startsWith(`there is no wall stretch or gate "gate north 99,99"; every gate stands; ${nextStretch(BY_GATE, 3)}; open: `), detail);
  await run(w, stepSchema.parse(JSON.parse(stretchStep(BY_GATE))));
  assert.equal(w.board.heldColumns(DIM).length, 0);
  const stretch = await refused(beside(), build("north 99,99"));
  assert.ok(stretch.startsWith(`there is no wall stretch or gate "north 99,99"; ${nextStretch(BY_GATE, 3)}; open: `), stretch);
  const missing = await refused(beside("missing"), putGate("gate north 99,99"));
  assert.ok(missing.startsWith(`there is no wall stretch or gate "gate north 99,99"; ${NEXT_GATE}; open: `), missing);
});

test("a stretch another member holds: the nearest free one with its step", async () => {
  const w = beside();
  heldByAna(w, lineRow(-3, -1, -10));
  const detail = await refused(w, build(BY_GATE));
  assert.equal(detail, `"ana" is building it: pick another stretch or gate, or do something else; ${nextStretch(EAST, 7)}`);
  await takes(w, detail);
});

test("a gate put in, then each stretch: the answer names the nearest open part, and that step builds it", async () => {
  const w = beside("missing");
  const gate = await takes(w, `send ${gateStep}`);
  assert.equal(gate, `built the north wall, ${GATE}: 1 oak_fence_gate placed; ${nextStretch(BY_GATE, 3)}`);
  const first = await takes(w, gate);
  assert.equal(first, `built the north wall, ${BY_GATE}: 6 cobblestone placed; ${nextStretch(EAST, 7)}`);
  await takes(w, first);
  // Sent again for a gate that stands: what is open is named all the same.
  const again = await takes(w, `send ${gateStep}`);
  assert.ok(again.startsWith(`the north wall, ${GATE}, already stands: nothing placed; nearest open part: "`), again);
  await takes(w, again);
});

test("with every other part held by another member, the answer says so", async () => {
  const w = beside("missing");
  heldByAna(w, [...lineRow(-10, -1, -10), ...lineRow(1, 31, -10), ...lineRow(-10, 31, 10),
    ...Array.from({ length: 19 }, (_, at) => ({ x: -10, z: at - 9 })), ...Array.from({ length: 19 }, (_, at) => ({ x: 31, z: at - 9 }))]);
  assert.deepEqual(await run(w, putGate()), { status: "done", detail: `built the north wall, ${GATE}: 1 oak_fence_gate placed; every other open part of the wall is being built by another member: do something else` });
});

test("a build that stops short quotes the same step, and one refused for good the nearest other part", async () => {
  const short = beside();
  short.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 6 cells still wrong" };
  const detail = await refused(short, build(BY_GATE));
  assert.equal(detail, `nothing placed in the north wall, ${BY_GATE}; 3 columns left: 3 not filled ([BUILD_INCOMPLETE] 6 cells still wrong); send ${stretchStep(BY_GATE)} to go on`);
  await takes(short, detail);
  const protectedWall = beside();
  protectedWall.runtime.failNext.build_structure = { error: "[BUILD_PROTECTED_REGION] 6 cells are protected" };
  const other = await refused(protectedWall, build(BY_GATE));
  assert.equal(other, `nothing placed in the north wall, ${BY_GATE}; 3 columns left: 3 not filled ([BUILD_PROTECTED_REGION] 6 cells are protected); pick another stretch or gate, or do something else; ${nextStretch(EAST, 7)}`);
  await takes(protectedWall, other);
});

/** The names the prompt's wall list gives from the facts the reader keeps. */
function listed(w: World): string {
  const host = wallListHost({ at: BESIDE, self: SELF, claims: [], members: [], tastesOf: () => undefined });
  return wallStretchList({ member: true, skill: true, wall: w.reader.facts }, host) ?? "";
}

test("the prompt's list is made from what the step read: a gate it put in is listed no more", async () => {
  const w = beside("missing");
  w.reader.facts = await watched(w);
  assert.ok(listed(w).includes(`"${GATE}"`), listed(w));
  await run(w, putGate());
  assert.ok(!listed(w).includes(`"${GATE}"`), listed(w));
  assert.ok(listed(w).includes(`step for a stretch: {"skill":"wall","stretch":"${BY_GATE}"`), listed(w));
});

test("a step refused before the watch had read the whole wall leaves the gates in the prompt's list", async () => {
  const w = beside("missing");
  assert.equal(w.reader.facts, undefined);
  await refused(w, build(BY_GATE));
  assert.ok(listed(w).includes(`step for a gate: {"skill":"wall","stretch":"${GATE}"`), listed(w));
});

test("far from the land no step is quoted, only where to go: the skill would refuse it from there", async () => {
  for (const step of [putGate(BY_GATE, "cobblestone"), build("north 99,99"), build(BY_GATE, "oak_log")]) {
    const w = beside();
    w.runtime.snapshot = { ...w.runtime.snapshot, position: { x: -70, y: 64, z: 0 } };
    assert.match(await refused(w, step), /^your land is \d+ blocks away [^{]*$/u);
  }
});

test("a wrong field naming a full block it is short of: that step, what it lacks, and the one it can send now", async () => {
  const w = beside();
  carry(w.runtime, { name: "cobblestone", count: 64 }, { name: "dirt", count: 2 });
  const detail = await refused(w, putGate(BY_GATE, "dirt"));
  assert.equal(detail, `a stretch takes "block", not "gate"; needs 6 dirt, you carry 2: fetch the rest with get_items, then send ${stretchStep(BY_GATE, "dirt")}; carried and enough for this stretch: cobblestone (64), as in ${stretchStep(BY_GATE)}`);
  await takes(w, detail);
});

const OLD = "old 10,-9";
const NEXT_OLD = `nearest open part: "old 10,-2" (7 long), step for an old stretch: ${stepText({ stretch: "old 10,-2", take_down: true })}`;
const takeDown = wallStep({ stretch: OLD, take_down: true });
const oldColumns: readonly Column[] = EAST_WALL.slice(0, 7);

test("an old stretch another member holds, sent either way: their name and the nearest free one, not its own step", async () => {
  const cases = [
    { step: build(OLD), head: `"${OLD}" is an old stretch: ` },
    { step: takeDown, head: "" },
  ];
  for (const { step, head } of cases) {
    const w = walledWorld();
    heldByAna(w, oldColumns);
    const detail = await refused(w, step);
    assert.equal(detail, `${head}"ana" is working on it: pick another stretch, or do something else; ${NEXT_OLD}`);
    await takes(w, detail);
  }
});

test("a take-down names the next old stretch, and the prompt's list drops the one dug", async () => {
  const w = walledWorld();
  const result = await run(w, takeDown);
  assert.deepEqual(result, { status: "done", detail: `took down the old wall ${OLD}: 14 blocks dug; 2 old stretches left to take down; ${NEXT_OLD}` });
  assert.ok(!listed(w).includes(`"${OLD}"`) && listed(w).includes('"old 10,-2"'), listed(w));
  await takes(w, result.status === "done" ? result.detail : "");
});

test("a take-down before the new wall is built: the nearest part to build with its step", async () => {
  const w = walledWorld(EAST_SOUTH);
  carry(w.runtime, { name: "cobblestone", count: 64 });
  const detail = await refused(w, takeDown);
  assert.ok(detail.startsWith(`old stretches are taken down once the new wall is built; ${nextStretch("south -10,10", 7)}; open: `), detail);
  await takes(w, detail);
});

test("a take-down goes on when the block kinds cannot be read for its words", async () => {
  const w = walledWorld();
  w.runtime.blockKinds = () => Promise.reject(new Error("block_info failed"));
  assert.equal((await run(w, takeDown)).status, "done");
});

test("a cut gate built names the next part, and so does one refused for good: another part", async () => {
  const w = village();
  ownWall(w);
  // Two gates: the next part may be another one.
  carry(w.runtime, { name: "cobblestone", count: 64 }, { name: "oak_fence_gate", count: 2 });
  const detail = await takes(w, `send ${gateStep}`);
  assert.match(detail, /^put a gate through your old wall at gate north 0,-10, the north side; nearest open part: "/u);
  await takes(w, detail);
  const refusedCut = village();
  ownWall(refusedCut);
  carry(refusedCut.runtime, { name: "oak_fence_gate", count: 1 });
  refusedCut.runtime.failNext.build_structure = { error: "[BUILD_PROTECTED_REGION] 2 cells are protected" };
  const other = await refused(refusedCut, putGate());
  assert.ok(other.startsWith(`could not put a gate through your old wall at ${GATE}: [BUILD_PROTECTED_REGION] 2 cells are protected; pick another stretch or gate, or do something else; nearest open part: "gate north 11,-10"`), other);
  await takes(refusedCut, other);
});

test("a gate broken as the step claims its stretch: the nearest gate's step, and the prompt's list has it", async () => {
  // Every other stretch stands, so the check made before the first block reads the gates again.
  const w = walledWorld(Array.from({ length: 3 }, (_, at) => ({ x: at - 3, z: -10 })), {}, false);
  w.runtime.snapshot = { ...w.runtime.snapshot, position: BESIDE };
  carry(w.runtime, { name: "cobblestone", count: 64 }, { name: "oak_fence_gate", count: 1 });
  const claim = w.board.claimColumns.bind(w.board);
  w.board.claimColumns = (dimension, columns, by) => {
    w.runtime.world.delete(areaKey(0, 64, -10));
    w.board.claimColumns = claim;
    return claim(dimension, columns, by);
  };
  const detail = await refused(w, build(BY_GATE));
  assert.equal(detail, `put the gates in first: "${GATE}"; ${NEXT_GATE}`);
  assert.ok(listed(w).includes("step for a gate: "), listed(w));
  await takes(w, detail);
});

test("a build that stops short leaves what is still missing in the prompt's list", async () => {
  const w = beside();
  w.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 2 cells still wrong", effect: () => { for (const x of [-3, -2]) for (const y of [64, 65]) set(w.runtime, { x, z: -10 }, y, "cobblestone"); } };
  await refused(w, build(BY_GATE));
  assert.ok(listed(w).includes(`"${BY_GATE}" (3 long, takes 2 blocks)`), listed(w));
});

test("a stretch another bot built since this one's last read is read again, not named as open", async () => {
  const w = beside();
  await watched(w);
  for (const x of [-3, -2, -1]) for (const y of [64, 65]) set(w.runtime, { x, z: -10 }, y, "cobblestone");
  const detail = await refused(w, build("north 99,99"));
  assert.ok(detail.startsWith(`there is no wall stretch or gate "north 99,99"; ${nextStretch(EAST, 7)}; open: `), detail);
  await takes(w, detail);
});

test("a finished build is answered done when the status cannot be read for the next part", async () => {
  const w = beside();
  const status = w.runtime.status.bind(w.runtime);
  w.runtime.status = () => (w.runtime.submitted.some((call) => call.tool === "build_structure") ? Promise.reject(new Error("status timed out")) : status());
  assert.deepEqual(await run(w, build(BY_GATE)), { status: "done", detail: `built the north wall, ${BY_GATE}: 6 cobblestone placed` });
});

/** Facts of a wall as `nextWallPart` takes them: gates at z -10, and stretches one column long at z 10. */
function factsOf(gates: readonly { x: number; standing?: boolean; leadsOut?: boolean }[], open: readonly number[], extra: Partial<WallFacts> = {}): WallFacts {
  const run = (id: string, x: number, z: number, state: "standing" | "to_build" = "to_build") => ({ id, from: { x, z }, to: { x, z }, state, fill: state === "to_build" ? 1 : 0, partlyStanding: false });
  return {
    gates: gates.map(({ x, standing = false, leadsOut = true }) => ({ id: `gate north ${x},-10`, side: "north", x, z: -10, standing, leadsOut })),
    runs: [...gates.map(({ x, standing }) => run(`gate north ${x},-10`, x, -10, standing === true ? "standing" : "to_build")), ...open.map((x) => run(`south ${x},10`, x, 10))],
    standing: [], complete: true, closed: false, old: [], takeDownDue: false, ...extra,
  };
}

const HOST_AT = wallListHost({ at: BESIDE, self: SELF, claims: [{ x: 20, z: -10, by: "ana" }], members: [], tastesOf: () => undefined });

test("why no part is named: set aside or held gates, a trapped last stretch, an unread run, a closed wall", () => {
  const two = factsOf([{ x: 0 }, { x: 20 }], []);
  assert.equal(nextWallPart(two, HOST_AT, "gate north 0,-10"), "every other missing gate is being built by another member: do something else");
  const gate = [{ x: 0, standing: true, leadsOut: false }];
  assert.equal(nextWallPart(factsOf(gate, [1]), HOST_AT), "nothing else of the wall is open to you");
  assert.match(nextWallPart(factsOf(gate, [1, 2]), HOST_AT)!, /^nearest open part: "south 1,10"/u);
  const unread = factsOf([], [], { complete: false });
  assert.equal(nextWallPart(unread, HOST_AT), "part of the wall could not be read yet: do something else, or go closer to it");
  assert.equal(nextWallPart(factsOf([{ x: 0, standing: true }], [], { closed: true }), HOST_AT), undefined);
});

test("the step runner's wall host gives the step's facts to the reader the prompt reads", async () => {
  const memory = { wall: newWallReader() };
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const host = wallContext({ options: { villageBoard: board }, memory } as unknown as Parameters<typeof wallContext>[0]).wall!;
  const facts = await watched(village({}, world()));
  host.keepRead(facts);
  assert.equal(memory.wall.facts, facts);
});
