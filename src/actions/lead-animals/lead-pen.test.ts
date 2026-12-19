/**
 * The walk into a pen and its admission (plan 2026-12-14-animal-farm-capture-a3 task b5a): `penWalk` (one straight walk along one axis, in legs of `LEAD_LEG` with a
 * wait for the followers after each when the food is held), the width and lane admission (`penAdmission`), and the steps from the first gate's outside cell to the
 * lane inside (`leadIntoPenInside`: lead, open the gates, walk in, the inside wait, the corner, the lane). The input still refuses a pen until b5b, so the sequence is
 * called through the module, with the request parsed by the schema only. The fake's walk is the real physics engine (`simulatePhysics`): the bot's client ticks 20 a second
 * whatever the server rate, so at 10 tps it walks twice as far in a server tick; the cows are the fake's tempt answer (facts `animal-farm.md` "Tempt and follow").
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { type FakeCell, createFakeBot } from "../../test-support/fake-bot/index.js";
import { AGE_PACKET_TICKS, serverPacedWallMs } from "../../world/world-age.js";
import { createNavigateAction } from "../navigate/navigate.js";
import { GATE_REACH } from "../use-gate/contract.js";
import { createLeadAnimalsAction, waitForFollowers } from "./lead-animals.js";
import { FOLLOW_WAIT, LEAD_LEG } from "./lead-constants.js";
import { PEN_MIN_INSIDE, leadAnimalsInputSchema, parseLeadAnimalsRequest, penAdmission, penReach } from "./contract.js";
import { PEN_CORNER_WAIT, PEN_INSIDE_WAIT, PEN_LANE_WAIT, leadIntoPenInside } from "./lead-pen.js";
import { PEN_STOP_SHORT, penWalk } from "./pen-walk.js";
import { COW_A, COW_B, RATES, SETTLE_MS, WAIT_END_TICKS, cow, cowAt, fenceRing, here, lead } from "./lead-fixtures.test.js";
import type { NavigationRuntime } from "../../navigation/index.js";

// ---- the pen of the scene -------------------------------------------------------------------------------------------------------------------

/** A 5x5 inside (x 0..4, z 10..14) with its gates side by side in the middle of the south side (z 9): the first at x 2, the second at x 3. */
const BOX = { min: { x: 0, y: 64, z: 10 }, max: { x: 4, y: 64, z: 14 } };
const GATES = [{ x: 2, y: 64, z: 9 }, { x: 3, y: 64, z: 9 }];
const CLOSED = { name: "oak_fence_gate", properties: { facing: "south", open: false, powered: false, in_wall: false } } as const;

/** The pen's fences all round its ring, its two gates shut. */
function penCells(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -1; x <= 5; x += 1) for (const z of [9, 15]) cells[`${x},64,${z}`] = "oak_fence";
  for (let z = 10; z <= 14; z += 1) for (const x of [-1, 5]) cells[`${x},64,${z}`] = "oak_fence";
  for (const gate of GATES) cells[`${gate.x},64,${gate.z}`] = CLOSED;
  return cells;
}

/** With a pen `to` is the inside's centre; the sequence leads to the first gate's outside cell and walks in from there, whatever `to` is. */
const PEN_INPUT = { animal: "cow", to: { x: 2, y: 64, z: 12 }, gates: GATES, box: BOX };
const penRequest = (input: Record<string, unknown> = {}) => leadAnimalsInputSchema.parse({ ...PEN_INPUT, ...input });

/** A square pen of `size` with its gates in the middle of the south side as the pen plan puts them (the first on the middle cell, the second beside it toward the high end). */
function squarePen(size: number) {
  const low = -Math.floor(size / 2);
  const firstGate = 20;
  const min = { x: firstGate + low, y: 64, z: 10 };
  return { gates: [{ x: firstGate, y: 64, z: 9 }, { x: firstGate + 1, y: 64, z: 9 }], box: { min, max: { x: min.x + size - 1, y: 64, z: 10 + size - 1 } } };
}

const tooSmall = (width: number, depth: number) =>
  `[LEAD_PEN_TOO_SMALL] the pen's inside is ${width} by ${depth}; leading animals in and out of a pen needs at least ${PEN_MIN_INSIDE} by ${PEN_MIN_INSIDE} with the gate in the middle of a side (in a narrower one the way out passes the animals)`;

// ---- admission ------------------------------------------------------------------------------------------------------------------------------

const parsePen = (input: Record<string, unknown>) => parseLeadAnimalsRequest(createFakeBot({ carried: { wheat: 4 } }).bot, { ...PEN_INPUT, ...input });
/** The input's own answer for a pen that passes the width and the lane: the sequence is not wired until b5b. */
const UNAVAILABLE = /into a pen is not available yet/u;

test("a 3x3 pen refused before the body, with the text exact and no body action", () => {
  const box = { min: { x: 0, y: 64, z: 10 }, max: { x: 2, y: 64, z: 12 } };
  assert.throws(() => parsePen({ gates: [{ x: 1, y: 64, z: 9 }], box }), { message: tooSmall(3, 3) });
  const action = createLeadAnimalsAction(createFakeBot({ carried: { wheat: 4 } }).bot, { navigate: () => assert.fail("the body ran") } as unknown as NavigationRuntime);
  assert.throws(() => action.parse({ ...PEN_INPUT, gates: [{ x: 1, y: 64, z: 9 }], box }), { message: tooSmall(3, 3) });
});

test("the inside's size is bounded on each side: 5 by 5 passes, 4 wide or 4 deep is refused with its own numbers", () => {
  assert.throws(() => parsePen({}), UNAVAILABLE);
  assert.throws(() => parsePen({ gates: [{ x: 2, y: 64, z: 9 }, { x: 3, y: 64, z: 9 }], box: { min: { x: 0, y: 64, z: 10 }, max: { x: 3, y: 64, z: 14 } } }), { message: tooSmall(4, 5) });
  assert.throws(() => parsePen({ box: { min: { x: 0, y: 64, z: 10 }, max: { x: 4, y: 64, z: 13 } } }), { message: tooSmall(5, 4) });
});

test("an off-centre gate refused: in a 9 wide box only the middle column has the lane in reach", () => {
  const box = { min: { x: 0, y: 64, z: 10 }, max: { x: 8, y: 64, z: 18 } };
  const gateAt = (x: number) => [{ x, y: 64, z: 9 }];
  assert.throws(() => parsePen({ gates: gateAt(4), box }), UNAVAILABLE, "the middle column: the lane is 4 columns off");
  for (const column of [1, 2, 3, 5, 6, 7]) assert.throws(() => parsePen({ gates: gateAt(column), box }), { message: tooSmall(9, 9) }, `the gate in column ${column}`);
});

test("a gate next to the corner refused when no column 2 off the first gate lies on the second gate's side; the same pair the other way round passes", () => {
  assert.throws(() => parsePen({ gates: [{ x: 3, y: 64, z: 9 }, { x: 4, y: 64, z: 9 }] }), { message: tooSmall(5, 5) }, "the lane column is 1 off the first gate");
  assert.throws(() => parsePen({ gates: [{ x: 1, y: 64, z: 9 }, { x: 0, y: 64, z: 9 }] }), { message: tooSmall(5, 5) }, "toward the low corner: 1 off");
  assert.throws(() => parsePen({ gates: [{ x: 0, y: 64, z: 9 }, { x: 1, y: 64, z: 9 }] }), UNAVAILABLE, "the lane is the far column, 4 off the first gate and 3 off the second");
  assert.throws(() => parsePen({ gates: [{ x: 4, y: 64, z: 9 }, { x: 3, y: 64, z: 9 }] }), UNAVAILABLE, "the lane is column 0, 4 off");
});

for (const size of [5, 7, 9]) {
  test(`every gate use is within reach from the lane of a ${size} by ${size} pen`, () => {
    const pen = squarePen(size);
    const answer = penAdmission(pen.box, pen.gates);
    assert.ok("frame" in answer, JSON.stringify(answer));
    for (const gate of pen.gates) assert.ok(penReach(answer.frame, gate) <= GATE_REACH, `gate ${gate.x} is ${penReach(answer.frame, gate)} from the lane`);
    assert.equal(answer.frame.laneColumn, pen.box.max.x, "the lane is the far column on the second gate's side");
  });
}

test("the reach bounds the pen: the first gate of a 9 by 9 pen is 4.27 from the lane, 11 by 11 is out of reach", () => {
  const nine = squarePen(9);
  const frame = (penAdmission(nine.box, nine.gates) as { frame: Parameters<typeof penReach>[0] }).frame;
  assert.ok(Math.abs(penReach(frame, nine.gates[0]!) - 4.27) < 0.01, `${penReach(frame, nine.gates[0]!)}`);
  const eleven = squarePen(11);
  assert.deepEqual(penAdmission(eleven.box, eleven.gates), { error: tooSmall(11, 11) });
});

test("the frame follows the gate's side: a gate on each of the four sides gives the doorway axis, the rows and the lane", () => {
  const frameOf = (gates: { x: number; y: number; z: number }[], box: typeof BOX) => {
    const answer = penAdmission(box, gates);
    assert.ok("frame" in answer, JSON.stringify(answer));
    return answer.frame;
  };
  const south = frameOf(GATES, BOX);
  assert.deepEqual([south.along, south.inward, south.firstRow, south.farRow, south.gateColumn, south.laneColumn], ["z", 1, 10, 14, 2, 4]);
  assert.deepEqual(south.outside, { x: 2, y: 64, z: 8 });
  const north = frameOf([{ x: 2, y: 64, z: 15 }, { x: 3, y: 64, z: 15 }], BOX);
  assert.deepEqual([north.along, north.inward, north.firstRow, north.farRow, north.gateColumn, north.laneColumn], ["z", -1, 14, 10, 2, 4]);
  assert.deepEqual(north.outside, { x: 2, y: 64, z: 16 });
  const west = frameOf([{ x: -1, y: 64, z: 12 }, { x: -1, y: 64, z: 13 }], BOX);
  assert.deepEqual([west.along, west.inward, west.firstRow, west.farRow, west.gateColumn, west.laneColumn], ["x", 1, 0, 4, 12, 14]);
  assert.deepEqual(west.outside, { x: -2, y: 64, z: 12 });
  const east = frameOf([{ x: 5, y: 64, z: 13 }, { x: 5, y: 64, z: 12 }], BOX);
  assert.deepEqual([east.along, east.inward, east.firstRow, east.farRow, east.gateColumn, east.laneColumn], ["x", -1, 4, 0, 13, 10]);
  assert.deepEqual(east.outside, { x: 6, y: 64, z: 13 });
});

test("one gate: the lane is on the wider side, the high side when the sides are equal", () => {
  const one = (x: number) => (penAdmission(BOX, [{ x, y: 64, z: 9 }]) as { frame: { laneColumn: number } }).frame.laneColumn;
  assert.equal(one(2), 4);
  assert.equal(one(1), 4, "3 columns on the high side against 1 on the low side");
  assert.equal(one(3), 0, "1 on the high side against 3 on the low side");
});

// ---- the straight walk ----------------------------------------------------------------------------------------------------------------------

/** A walk on the real physics engine, the bot alone on a floor at (0.5, 64, 0.5). */
const walkYard = (tps: number, extra: Record<string, unknown> = {}) =>
  lead({ tps, simulatePhysics: true, entities: {}, ...extra });

for (const tps of RATES) {
  const rate = `at ${tps} tps`;

  test(`penWalk stops before the target and glides: the key is lifted at the target less ${PEN_STOP_SHORT}, the body slides on, the controls are released ${rate}`, async () => {
    using f = walkYard(tps);
    const { bot } = f.harness;
    const lifted: number[] = [];
    const press = bot.setControlState.bind(bot);
    bot.setControlState = (control, state) => {
      if (control === "forward" && !state && lifted.length === 0) lifted.push(bot.entity.position.x);
      press(control, state);
    };
    const end = await f.harness.clock.settle(penWalk(bot, { x: 4.5, z: 0.5 }, "x", 60, undefined), SETTLE_MS);
    assert.equal(end.reached, true);
    assert.equal(end.legs.length, 1);
    assert.ok(lifted[0]! >= 4.5 - PEN_STOP_SHORT && lifted[0]! < 4.5 - PEN_STOP_SHORT + 0.25, `the key was lifted at x ${lifted[0]}: within one tick's walk of the target less ${PEN_STOP_SHORT}`);
    assert.ok(end.feet.x > lifted[0]!, `the body glided on from ${lifted[0]} to ${end.feet.x}`);
    assert.equal(bot.controlState.forward, false);
    assert.equal(bot.controlState.sprint, false);
  });

  test(`penWalk reports its feet at the budget: a wall stops the body and the walk ends with reached false ${rate}`, async () => {
    using f = walkYard(tps, { cells: { "3,64,0": "stone", "3,65,0": "stone" } });
    const { bot } = f.harness;
    const started = bot.time.age;
    const end = await f.harness.clock.settle(penWalk(bot, { x: 8.5, z: 0.5 }, "x", 30, undefined), SETTLE_MS);
    assert.equal(end.reached, false);
    assert.ok(end.feet.x > 2 && end.feet.x < 3, `the body stands at the wall: x ${end.feet.x}`);
    assert.deepEqual([end.feet.y, end.feet.z], [here(f).y, here(f).z]);
    // A server-paced budget started on a packet's age ends at the first age packet at or past that age + the budget + AGE_PACKET_TICKS (`server-paced.ts` `pacedDeadline`), the fake's age in jumps of 20.
    const ticks = bot.time.age - started;
    assert.ok(ticks >= 30 + AGE_PACKET_TICKS && ticks <= 30 + 2 * AGE_PACKET_TICKS, `ended after ${ticks} world ticks of a 30 tick budget`);
    assert.equal(bot.controlState.forward, false, "the key is lifted on the way out");
    assert.equal(end.stalled, false);
  });

  test(`cancel during a leg of the walk lifts the key and removes the listener ${rate}`, async () => {
    using f = walkYard(tps);
    const { bot } = f.harness;
    const cancel = new AbortController();
    const pending = f.harness.clock.settle(penWalk(bot, { x: 12.5, z: 0.5 }, "x", 60, cancel.signal), SETTLE_MS);
    await f.advance(4);
    cancel.abort(new Error("cancelled in the walk"));
    await assert.rejects(pending, { message: "cancelled in the walk" });
    assert.equal(bot.controlState.forward, false);
    assert.ok(here(f).x > 0.5 && here(f).x < 6, `stopped on the way: x ${here(f).x}`);
  });

  // The legs: the walk goes in legs of LEAD_LEG with a wait for the followers after each but the last.
  const withWaits = (f: ReturnType<typeof walkYard>, waits: { at: number; wait: Awaited<ReturnType<typeof waitForFollowers>> }[]) => async () => {
    const { bot } = f.harness;
    const cows = Object.values(bot.entities).filter((entity) => entity.name === "cow");
    const wait = await waitForFollowers(bot, cows, undefined);
    waits.push({ at: bot.entity.position.x, wait });
    return wait;
  };

  test(`a 12-block walk in goes in three legs with a follower wait after the first two ${rate}`, async () => {
    using f = walkYard(tps, { entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_B]: cowAt(-1.5, 2.5) } });
    await f.harness.bot.equip(f.harness.bot.registry.itemsByName.wheat!.id, "hand");
    const waits: Parameters<typeof withWaits>[1] = [];
    const end = await f.harness.clock.settle(penWalk(f.harness.bot, { x: 12.5, z: 0.5 }, "x", 60, undefined, withWaits(f, waits)), SETTLE_MS);
    assert.equal(end.reached, true);
    assert.deepEqual(end.legs.map((leg) => [leg.length, leg.reached, leg.wait === null]), [[5, true, false], [5, true, false], [2, true, true]]);
    assert.equal(waits.length, 2, "a wait after each leg but the last");
    assert.ok(Math.abs(waits[0]!.at - 5.5) < 0.6 && Math.abs(waits[1]!.at - 10.5) < 0.6, `the waits began at x ${waits.map((w) => w.at.toFixed(2))}`);
    for (const { wait } of waits) assert.ok(wait.near && wait.ticks < WAIT_END_TICKS, `a wait that ended near: ${wait.ticks} ticks`);
  });

  test(`a walk of 5 is one leg with no wait, 5.01 is two ${rate}`, async () => {
    using f = walkYard(tps);
    const waits: Parameters<typeof withWaits>[1] = [];
    const five = await f.harness.clock.settle(penWalk(f.harness.bot, { x: 5.5, z: 0.5 }, "x", 60, undefined, withWaits(f, waits)), SETTLE_MS);
    assert.deepEqual(five.legs.map((leg) => leg.length), [5]);
    assert.equal(waits.length, 0);
    here(f).set(0.5, 64, 0.5);
    f.harness.bot.entity.velocity.set(0, 0, 0);
    const more = await f.harness.clock.settle(penWalk(f.harness.bot, { x: 5.51, z: 0.5 }, "x", 60, undefined, withWaits(f, waits)), SETTLE_MS);
    assert.deepEqual(more.legs.map((leg) => leg.length), [5, 0.01]);
    assert.equal(waits.length, 1);
  });

  test(`a leg wait that ends at FOLLOW_WAIT does not stop the walk: it goes on and reaches the target ${rate}`, async () => {
    using f = walkYard(tps, { entities: { [COW_A]: cowAt(-1.5, 2.5) }, cells: fenceRing(-1.5, 2.5) });
    await f.harness.bot.equip(f.harness.bot.registry.itemsByName.wheat!.id, "hand");
    const waits: Parameters<typeof withWaits>[1] = [];
    const end = await f.harness.clock.settle(penWalk(f.harness.bot, { x: 12.5, z: 0.5 }, "x", 60, undefined, withWaits(f, waits)), SETTLE_MS);
    assert.equal(end.reached, true);
    assert.deepEqual(waits.map(({ wait }) => [wait.near, wait.ticks]), [[false, WAIT_END_TICKS], [false, WAIT_END_TICKS]], `${FOLLOW_WAIT} ticks of the bound plus the age packet's step`);
    assert.ok(here(f).x >= 12.5 - PEN_STOP_SHORT);
  });

  test(`a stopped server during a leg wait ends the walk on the stall bound, with the world age still ${rate}`, async () => {
    using f = walkYard(tps, { entities: { [COW_A]: cowAt(-1.5, 2.5) }, cells: fenceRing(-1.5, 2.5) });
    await f.harness.bot.equip(f.harness.bot.registry.itemsByName.wheat!.id, "hand");
    const waits: Parameters<typeof withWaits>[1] = [];
    let ageAtStop = -1;
    let stoppedAt = 0;
    const stopOnWait = async () => {
      ageAtStop = f.harness.server.gameTime;
      stoppedAt = f.harness.clock.now();
      f.harness.server.stop();
      return await withWaits(f, waits)();
    };
    const end = await f.harness.clock.settle(penWalk(f.harness.bot, { x: 12.5, z: 0.5 }, "x", 60, undefined, stopOnWait), SETTLE_MS);
    const waited = f.harness.clock.now() - stoppedAt;
    assert.equal(end.stalled, true);
    assert.equal(end.reached, false);
    assert.equal(end.legs.length, 1, "no leg after the stalled wait");
    assert.equal(f.harness.server.gameTime, ageAtStop, "the world age did not move");
    const bound = serverPacedWallMs(FOLLOW_WAIT);
    assert.ok(waited >= bound - 200 && waited <= bound + 200, `the wait ended ${waited} ms after the stop, the backstop is ${bound}`);
  });
}

// ---- the steps into the pen -----------------------------------------------------------------------------------------------------------------

/** The pen scene: the bot at the pen's south, the cows behind it, the fences and two shut gates, the real physics engine. */
const penYard = (tps: number, extra: Record<string, unknown> = {}) => lead({ tps, simulatePhysics: true, blockUses: true, cells: penCells(), ...extra });

const insideBox = (f: ReturnType<typeof lead>, id: number) => {
  const { x, z } = cow(f, id).position;
  return x >= BOX.min.x && x < BOX.max.x + 1 && z >= BOX.min.z && z < BOX.max.z + 1;
};
const gateOpen = (f: ReturnType<typeof lead>, gate: { x: number; y: number; z: number }) => f.harness.bot.blockAt(new Vec3(gate.x, gate.y, gate.z))!.getProperties().open;

test("the waits are the facts row's values (animal-pen-exit.md \"For lead-pen.ts\"): inside 60, corner 40, lane 20", () => {
  assert.deepEqual([PEN_INSIDE_WAIT, PEN_CORNER_WAIT, PEN_LANE_WAIT], [60, 40, 20]);
  assert.equal(LEAD_LEG, 5);
});

for (const tps of RATES) {
  const rate = `at ${tps} tps`;

  test(`two cows led through the open gates to the lane, the steps in order (the walk in in legs of ${LEAD_LEG}: 6 blocks to the far row is a leg of 5 and a leg of 1 with a wait between, then the corner, then the lane): the gates open, the food held, both inside, the bot on the lane cell ${rate}`, async () => {
    using f = penYard(tps);
    const phases: string[] = [];
    const pending = f.runWith(leadIntoPenInside, penRequest());
    let settled = false;
    void pending.then(() => { settled = true; });
    for (let step = 0; step < 6_000 && !settled; step += 1) {
      await f.advance(1);
      const phase = f.progress()?.checkpoint.phase;
      if (phase !== undefined && phases.at(-1) !== phase) phases.push(phase);
    }
    const result = await pending;
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.deepEqual([result.followed, result.lost, result.inside, result.gateOpen, result.food], [2, 0, 2, true, "wheat"]);
    assert.ok(insideBox(f, COW_A) && insideBox(f, COW_B), "both cows are inside the box");
    assert.deepEqual([gateOpen(f, GATES[0]!), gateOpen(f, GATES[1]!)], [true, true]);
    assert.equal(f.harness.bot.heldItem?.name, "wheat");
    assert.ok(Math.abs(here(f).x - 4.5) < 0.6 && Math.abs(here(f).z - 10.5) < 0.6, `the bot stands at the lane cell: ${here(f)}`);
    const inPen = phases.slice(phases.indexOf("opening the gates"));
    assert.deepEqual(inPen, ["opening the gates", "walking in", "waiting in the pen", "walking in", "walking to the corner", "waiting at the corner", "walking down the lane", "waiting in the lane"]);
  });

  test(`a stopped server during the corner wait ends on the stall bound with the receipt ${rate}`, async () => {
    using f = penYard(tps);
    const pending = f.runWith(leadIntoPenInside, penRequest());
    for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== "waiting at the corner"; step += 1) await f.advance(1);
    assert.equal(f.progress()?.checkpoint.phase, "waiting at the corner");
    const age = f.harness.server.gameTime;
    f.harness.server.stop();
    const result = await pending;
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[LEAD_SERVER_STALLED\] the server's clock stopped at 4 64 14; 2 following/u);
    assert.equal(f.harness.server.gameTime, age, "the world age did not move");
    assert.equal(result.food, "wheat");
  });

  test(`a gate that cannot open stops the call with the gate's own text, before any walk in ${rate}`, async () => {
    using f = penYard(tps, { blockUses: false, cells: { ...penCells(), "2,64,9": "oak_fence" } });
    const result = await f.runWith(leadIntoPenInside, penRequest());
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[GATE_NOT_A_GATE\] the block at 2 64 9 is oak_fence, not a fence gate/u);
    assert.deepEqual([result.inside, result.gateOpen], [0, null], "no gate was read as open");
  });

  test(`a walk in that a wall stops ends with the feet and what the call holds ${rate}`, async () => {
    using f = penYard(tps, { cells: { ...penCells(), "2,64,12": "stone", "2,65,12": "stone" } });
    const result = await f.runWith(leadIntoPenInside, penRequest());
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[LEAD_PEN_BLOCKED\] the walk into the pen stopped at 2 64 11, short of 2 64 14; 2 following, 0 lost/u);
    assert.equal(result.gateOpen, true, "the gates were opened before the walk");
  });

  test(`cancel during a leg wait in the pen: the receipt says the food is held and who is inside as read, nothing is left ${rate}`, async () => {
    using f = penYard(tps, { entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_B]: cowAt(-1.5, 2.5) } });
    const cancel = new AbortController();
    const pending = f.runWith(leadIntoPenInside, penRequest(), cancel.signal);
    for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== "waiting in the pen"; step += 1) await f.advance(1);
    assert.equal(f.progress()?.checkpoint.phase, "waiting in the pen");
    cancel.abort(new Error("cancelled in the pen"));
    const result = await pending;
    assert.equal(result.status, "cancelled");
    assert.match(result.error, /^cancelled in the pen; 2 following/u);
    assert.equal(result.food, "wheat");
    assert.equal(result.gateOpen, true);
    assert.equal(result.inside, [COW_A, COW_B].filter((id) => insideBox(f, id)).length, "inside is what the cows' positions read now");
    assert.equal(f.harness.bot.controlState.forward, false, "the key is lifted");
  });

  test(`cancel while the gates open: the call ends cancelled, not failed, with the food held and the gates as read ${rate}`, async () => {
    using f = penYard(tps);
    const cancel = new AbortController();
    const pending = f.runWith(leadIntoPenInside, penRequest(), cancel.signal);
    // The cancel comes once the first gate reads open: the second gate's use is the one it cuts.
    for (let step = 0; step < 4_000 && gateOpen(f, GATES[0]!) !== true; step += 1) await f.advance(1);
    assert.equal(f.progress()?.checkpoint.phase, "opening the gates");
    cancel.abort(new Error("cancelled at the gates"));
    const result = await pending;
    assert.equal(result.status, "cancelled", JSON.stringify(result));
    assert.match(result.error, /^cancelled at the gates; 2 following/u);
    assert.equal(result.food, "wheat");
    assert.equal(result.gateOpen, true, "the first gate is open: the receipt says so");
  });

  test(`a lead that ends a block beside the gate's column: the walk in is lined up with the gate first and reaches the lane ${rate}`, async () => {
    // The cell beside the gate is a full block here: a fence's post is 0.25 wide and the body may slide past it; the walk that is not lined up must be stopped by the pen's own wall.
    using f = penYard(tps, { cells: { ...penCells(), "1,64,9": "stone", "1,65,9": "stone" } });
    // The real lead ends within LEAD_GOAL_RANGE of the outside cell (2.5, 8.5), not on its centre: its last leg here ends 0.9 west, in front of the wall beside the gate.
    f.routes.set(1, async (options) => {
      const walked = await f.walkOn(options);
      here(f).x -= 0.9;
      return walked;
    });
    // The real physics slides a body that walks diagonally into a wall along it and through the gate, so the proof is the order: the body never moves toward the wall
    // (south of the outside cell's row) until it stands in the gate's column (x 2.3 or more, the column's centre 2.5 less the key's lift).
    let nearestWallApproach = 0;
    const westOfTheColumn = () => {
      if (here(f).x < 2.3) nearestWallApproach = Math.max(nearestWallApproach, here(f).z - 8.5);
    };
    f.harness.bot.on("physicsTick", westOfTheColumn);
    const result = await f.runWith(leadIntoPenInside, penRequest());
    f.harness.bot.off("physicsTick", westOfTheColumn);
    assert.deepEqual([f.legs[1]!.target.x, f.legs[1]!.target.z], [2.5, 8.5], "the scripted leg is the lead's last, to the outside cell");
    assert.ok(nearestWallApproach < 0.05, `the body advanced ${nearestWallApproach.toFixed(2)} toward the wall before it was in the gate's column`);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.ok(Math.abs(here(f).x - 4.5) < 0.6 && Math.abs(here(f).z - 10.5) < 0.6, `the bot stands at the lane cell: ${here(f)}`);
    assert.equal(result.inside, 2);
  });

  test(`next action after that cancel: navigate out through the open gate runs to its end ${rate}`, async () => {
    using f = penYard(tps);
    await using navigation = createNavigationRuntime(f.harness.bot);
    const cancel = new AbortController();
    const pending = f.runWith(leadIntoPenInside, penRequest(), cancel.signal);
    for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== "waiting at the corner"; step += 1) await f.advance(1);
    cancel.abort(new Error("cancelled at the corner"));
    const result = await pending;
    assert.equal(result.status, "cancelled");
    const walked = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), { x: 2, y: 64, z: 6 }), 120_000);
    assert.equal(walked.result.status, "succeeded", JSON.stringify(walked.result));
    assert.ok(here(f).z < 8, `the bot is outside the pen: ${here(f)}`);
  });
}
