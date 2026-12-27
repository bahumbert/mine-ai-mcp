// The answers of the `wall` step lead to the next wall step (collaboration S5, walls amendment a1): each refusal and each
// outcome states its fact and quotes the step to send, which the schema and the skill take in the same state, and the
// facts the work prompt's list reads are those the step read.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import { wallContext } from "../agent/village-context.ts";
import { blockKindSchema } from "../runtime-blocks.ts";
import { VillageBoard } from "../village/board.ts";
import { wallListHost, wallStretchList } from "../village/wall-facts.ts";
import { DIM, SELF, VILLAGE, world } from "../village/wall-fixtures.test.ts";
import type { Column } from "../village/wall-line.ts";
import { newWallReader } from "../village/wall-watch.ts";
import { carry, refused, run, set, village, type World, wallStep, watched } from "./wall-step-fixtures.test.ts";

/** The village of {@link VILLAGE} on flat ground: its one new gate, and the stretches the line is cut into by it. */
const GATE = "gate north 0,-10";
const WEST = "north -10,-10";
const BY_GATE = "north -3,-10";
const EAST = "north 1,-10";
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

test("a gate sent with \"block\", or a stretch with \"gate\": the whole step is quoted, with the item named when it fits", async () => {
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

test("the step runner's wall host gives the step's facts to the reader the prompt reads", async () => {
  const memory = { wall: newWallReader() };
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const host = wallContext({ options: { villageBoard: board }, memory } as unknown as Parameters<typeof wallContext>[0]).wall!;
  const facts = await watched(village({}, world()));
  host.keepRead(facts);
  assert.equal(memory.wall.facts, facts);
});
