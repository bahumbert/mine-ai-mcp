/**
 * The walk into a pen and its admission (plan 2026-12-14-animal-farm-capture-a3 tasks b5a and b5b): `penWalk` (one straight walk along one axis, in legs of `LEAD_LEG` with a
 * wait for the followers after each when the food is held), the width, size and lane admission (`penAdmission`), and the steps from the first gate's outside cell to the
 * lane inside (`leadIntoPen`: lead, open the gates, walk in, the inside wait, the corner, the lane). The way out after the lane is in `lead-pen-leave.test.ts`. The fake's walk
 * is the real physics engine (`simulatePhysics`): the bot's client ticks 20 a second whatever the server rate, so at 10 tps it walks twice as far in a server tick; the cows
 * are the fake's tempt answer (facts `animal-farm.md` "Tempt and follow").
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { AGE_PACKET_TICKS, serverPacedWallMs } from "../../world/world-age.js";
import { createNavigateAction } from "../navigate/navigate.js";
import { placeText } from "../../world/place-text.js";
import { GATE_REACH } from "../use-gate/contract.js";
import { createLeadAnimalsAction, waitForFollowers } from "./lead-animals.js";
import { FOLLOW_WAIT, LEAD_LEG, LEAD_PEN_MAX_INSIDE } from "./lead-constants.js";
import { PEN_MIN_INSIDE, cellOf, parseLeadAnimalsRequest, penAdmission, penReach } from "./contract.js";
import { PEN_CORNER_WAIT, PEN_INSIDE_WAIT, PEN_LANE_WAIT, leadIntoPen } from "./lead-pen.js";
import { PEN_STOP_SHORT, penWalk } from "./pen-walk.js";
import { COW_A, COW_B, COW_C, RATES, SETTLE_MS, WAIT_END_TICKS, cellsAlong, cow, cowAt, fenceRing, gapOf, here, lead, stepsThrough, type PlanRoute } from "./lead-fixtures.test.js";
import { BOX, GATES, PEN_INPUT, SIDES, gateOpen, insideBox, penCells, penRequest, penYard } from "./lead-pen-fixtures.test.js";
import type { NavigationRuntime } from "../../navigation/index.js";

// ---- the pen of the scene (lead-pen-fixtures.test.ts) ----------------------------------------------------------------------------------------

/** A square pen of `size` with its gates in the middle of the south side as the pen plan puts them (the first on the middle cell, the second beside it toward the high end). */
function squarePen(size: number) {
  const low = -Math.floor(size / 2);
  const firstGate = 20;
  const min = { x: firstGate + low, y: 64, z: 10 };
  return { gates: [{ x: firstGate, y: 64, z: 9 }, { x: firstGate + 1, y: 64, z: 9 }], box: { min, max: { x: min.x + size - 1, y: 64, z: 10 + size - 1 } } };
}

const tooSmall = (width: number, depth: number) =>
  `[LEAD_PEN_TOO_SMALL] the pen's inside is ${width} by ${depth}; leading animals in and out of a pen needs at least ${PEN_MIN_INSIDE} by ${PEN_MIN_INSIDE} with the gate in the middle of a side (in a narrower one the way out passes the animals)`;
const tooLarge = (width: number, depth: number) =>
  `[LEAD_PEN_TOO_LARGE] the pen's inside is ${width} by ${depth}; leading animals into a pen is measured up to ${LEAD_PEN_MAX_INSIDE} by ${LEAD_PEN_MAX_INSIDE}`;

// ---- admission ------------------------------------------------------------------------------------------------------------------------------

const parsePen = (input: Record<string, unknown>) => parseLeadAnimalsRequest(createFakeBot({ carried: { wheat: 4 } }).bot, { ...PEN_INPUT, ...input });
/** A pen that passes the width, the size and the lane is a request: the input no longer refuses it. */
const admitted = (input: Record<string, unknown>) => assert.doesNotThrow(() => parsePen(input));

test("a 3x3 pen refused before the body, with the text exact and no body action", () => {
  const box = { min: { x: 0, y: 64, z: 10 }, max: { x: 2, y: 64, z: 12 } };
  assert.throws(() => parsePen({ gates: [{ x: 1, y: 64, z: 9 }], box }), { message: tooSmall(3, 3) });
  const action = createLeadAnimalsAction(createFakeBot({ carried: { wheat: 4 } }).bot, { navigate: () => assert.fail("the body ran") } as unknown as NavigationRuntime);
  assert.throws(() => action.parse({ ...PEN_INPUT, gates: [{ x: 1, y: 64, z: 9 }], box }), { message: tooSmall(3, 3) });
});

test("the inside's size is bounded on each side: 5 by 5 passes, 4 wide or 4 deep is refused with its own numbers", () => {
  admitted({});
  assert.throws(() => parsePen({ gates: [{ x: 2, y: 64, z: 9 }, { x: 3, y: 64, z: 9 }], box: { min: { x: 0, y: 64, z: 10 }, max: { x: 3, y: 64, z: 14 } } }), { message: tooSmall(4, 5) });
  assert.throws(() => parsePen({ box: { min: { x: 0, y: 64, z: 10 }, max: { x: 4, y: 64, z: 13 } } }), { message: tooSmall(5, 4) });
});

test("an off-centre gate refused: in a 9 wide box only the middle column has the lane in reach", () => {
  const box = { min: { x: 0, y: 64, z: 10 }, max: { x: 8, y: 64, z: 18 } };
  const gateAt = (x: number) => [{ x, y: 64, z: 9 }];
  admitted({ gates: gateAt(4), box }); // the middle column: the lane is 4 columns off
  for (const column of [1, 2, 3, 5, 6, 7]) assert.throws(() => parsePen({ gates: gateAt(column), box }), { message: tooSmall(9, 9) }, `the gate in column ${column}`);
});

test("a gate next to the corner refused when no column 2 off the first gate lies on the second gate's side; the same pair the other way round passes", () => {
  assert.throws(() => parsePen({ gates: [{ x: 3, y: 64, z: 9 }, { x: 4, y: 64, z: 9 }] }), { message: tooSmall(5, 5) }, "the lane column is 1 off the first gate");
  assert.throws(() => parsePen({ gates: [{ x: 1, y: 64, z: 9 }, { x: 0, y: 64, z: 9 }] }), { message: tooSmall(5, 5) }, "toward the low corner: 1 off");
  admitted({ gates: [{ x: 0, y: 64, z: 9 }, { x: 1, y: 64, z: 9 }] }); // the lane is the far column, 4 off the first gate and 3 off the second
  admitted({ gates: [{ x: 4, y: 64, z: 9 }, { x: 3, y: 64, z: 9 }] }); // the lane is column 0, 4 off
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

test("the first gate of a 9 by 9 pen is 4.27 from the lane, within the reach", () => {
  const nine = squarePen(9);
  const frame = (penAdmission(nine.box, nine.gates) as { frame: Parameters<typeof penReach>[0] }).frame;
  assert.ok(Math.abs(penReach(frame, nine.gates[0]!) - 4.27) < 0.01, `${penReach(frame, nine.gates[0]!)}`);
});

// ---- the size cap (task b5b) ------------------------------------------------------------------------------------------------------------------

/** A pen `width` across the gates' side and `depth` along the doorway axis with its two gates in the middle column pair of the south side (the first at the middle, the second beside it). */
function penOf(width: number, depth: number) {
  const min = { x: 20 - Math.floor(width / 2), y: 64, z: 10 };
  return { gates: [{ x: 20, y: 64, z: 9 }, { x: 21, y: 64, z: 9 }], box: { min, max: { x: min.x + width - 1, y: 64, z: 10 + depth - 1 } } };
}

test("the constant is the facts row's value: the largest inside kept at both rates (animal-pen-exit.md \"For lead-pen.ts\": 9)", () => {
  assert.equal(LEAD_PEN_MAX_INSIDE, 9);
});

test("an inside of LEAD_PEN_MAX_INSIDE by LEAD_PEN_MAX_INSIDE is accepted: the input is a request, the admission a frame", () => {
  const pen = penOf(LEAD_PEN_MAX_INSIDE, LEAD_PEN_MAX_INSIDE);
  admitted({ ...pen, to: { x: 20, y: 64, z: 14 } });
  assert.ok("frame" in penAdmission(pen.box, pen.gates));
});

test("one wider than LEAD_PEN_MAX_INSIDE is refused before the body, with the text exact and the numbers of the box", () => {
  const pen = penOf(LEAD_PEN_MAX_INSIDE + 1, LEAD_PEN_MAX_INSIDE);
  assert.throws(() => parsePen({ ...pen, to: { x: 20, y: 64, z: 14 } }), { message: tooLarge(LEAD_PEN_MAX_INSIDE + 1, LEAD_PEN_MAX_INSIDE) });
  assert.deepEqual(penAdmission(pen.box, pen.gates), { error: tooLarge(LEAD_PEN_MAX_INSIDE + 1, LEAD_PEN_MAX_INSIDE) });
  const action = createLeadAnimalsAction(createFakeBot({ carried: { wheat: 4 } }).bot, { navigate: () => assert.fail("the body ran") } as unknown as NavigationRuntime);
  assert.throws(() => action.parse({ ...PEN_INPUT, ...pen, to: { x: 20, y: 64, z: 14 } }), { message: tooLarge(LEAD_PEN_MAX_INSIDE + 1, LEAD_PEN_MAX_INSIDE) });
});

test("one deeper than LEAD_PEN_MAX_INSIDE is refused before the body, with the text exact", () => {
  const pen = penOf(LEAD_PEN_MAX_INSIDE, LEAD_PEN_MAX_INSIDE + 1);
  assert.throws(() => parsePen({ ...pen, to: { x: 20, y: 64, z: 14 } }), { message: tooLarge(LEAD_PEN_MAX_INSIDE, LEAD_PEN_MAX_INSIDE + 1) });
  assert.deepEqual(penAdmission(pen.box, pen.gates), { error: tooLarge(LEAD_PEN_MAX_INSIDE, LEAD_PEN_MAX_INSIDE + 1) });
});

test("the size cap comes before the reach: an 11 by 11 pen, out of reach of its lane too, is too large, not too small; a 4 wide one that is also too deep is too small", () => {
  const eleven = squarePen(11);
  assert.deepEqual(penAdmission(eleven.box, eleven.gates), { error: tooLarge(11, 11) });
  const narrow = penOf(4, LEAD_PEN_MAX_INSIDE + 1);
  assert.deepEqual(penAdmission(narrow.box, narrow.gates), { error: tooSmall(4, LEAD_PEN_MAX_INSIDE + 1) });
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

test("the waits are the facts row's values (animal-pen-exit.md \"For lead-pen.ts\"): inside 60, corner 40, lane 20", () => {
  assert.deepEqual([PEN_INSIDE_WAIT, PEN_CORNER_WAIT, PEN_LANE_WAIT], [60, 40, 20]);
  assert.equal(LEAD_LEG, 5);
});

/**
 * The gate uses the server hears (`block_place`), in order, each as `x,z` and the state the gate was in before it: `shut` is an open use, `open` a shut use. Disposed with
 * the test.
 */
function gateUses(f: ReturnType<typeof penYard>) {
  const heard: string[] = [];
  const unsubscribe = f.harness.server.onPacket("block_place", (data) => {
    const { location } = data as { location: Vec3 };
    heard.push(`${location.x},${location.z} ${f.harness.bot.blockAt(location)?.getProperties().open === true ? "open" : "shut"}`);
  });
  return { heard, [Symbol.dispose]: () => unsubscribe() };
}

for (const tps of RATES) {
  const rate = `at ${tps} tps`;

  test(`a stopped server during the corner wait ends on the stall bound with the receipt, which says the gates are open and what to do ${rate}`, async () => {
    using f = penYard(tps);
    const pending = f.runWith(leadIntoPen, penRequest());
    for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== "waiting at the corner"; step += 1) await f.advance(1);
    assert.equal(f.progress()?.checkpoint.phase, "waiting at the corner");
    const age = f.harness.server.gameTime;
    f.harness.server.stop();
    const result = await pending;
    assert.equal(result.status, "failed");
    // The food is still in the hand here (the stop comes before the walk out), so the text is the food form of the gates-open clause.
    assert.match(result.error, /^\[LEAD_SERVER_STALLED\] the server's clock stopped at x=4 y=64 z=14; 2 following; the gates read open and the food is still in your hand, so the animals follow: put it away or equip another item, shut each gate with use_gate once you stand outside the pen; the server is lagging: wait a moment, then lead again$/u);
    assert.equal(f.harness.server.gameTime, age, "the world age did not move");
    assert.equal(result.food, "wheat");
  });

  test(`a pen walk in that loses its only follower on the way to the gate names the nearest cow outside the fence line, not the penned one ${rate}`, async () => {
    // The cow at (2.5, 12.5) is inside the box. At the loss, after the first leg, the bot stands about 8 blocks from it and about 12 from the cow at (-11.5, 0.5),
    // which is outside the fence line: only leaving the penned cow out makes the text name the outside one.
    // No gate is used on this stop (the gates open after the walk to the gate), so the fixture's gate-use listener is not expected: `blockUses` off.
    using f = penYard(tps, { blockUses: false, entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_B]: cowAt(2.5, 12.5), [COW_C]: cowAt(-11.5, 0.5) } });
    const pending = f.runWith(leadIntoPen, penRequest());
    for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== "walking"; step += 1) await f.advance(1);
    assert.equal(f.progress()?.checkpoint.phase, "walking");
    f.harness.entities.remove(COW_A);
    const result = await pending;
    assert.equal(result.status, "failed");
    assert.ok(insideBox(f, COW_B), "the cow at 2.5, 12.5 stands inside the pen");
    assert.ok(gapOf(f, COW_B) < gapOf(f, COW_C), "the penned cow is the nearer one at the loss");
    assert.equal(result.error, `[LEAD_ALL_LOST] the cow did not keep following; 1 lost. You are at ${placeText(cellOf(here(f)))}; the nearest cow is ${gapOf(f, COW_C).toFixed(1)} away at ${placeText(cellOf(cow(f, COW_C).position))}: walk up to it, then call again`);
  });

  test(`a pen walk in that loses its only follower names the nearest cow outside the fence line, not the one inside it ${rate}`, async () => {
    // The cow at x 5.3 stands in the wall cell's fence line (x 5 is the wall), outside the box, and nearer than the cow at x -11.5, which is outside the
    // fence line: the text names that one, never the penned one.
    using f = penYard(tps, { entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_B]: cowAt(5.3, 12.5), [COW_C]: cowAt(-11.5, 0.5) } });
    const pending = f.runWith(leadIntoPen, penRequest());
    for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== "waiting in the pen"; step += 1) await f.advance(1);
    assert.equal(f.progress()?.checkpoint.phase, "waiting in the pen");
    f.harness.entities.remove(COW_A);
    const result = await pending;
    assert.equal(result.status, "failed");
    assert.ok(gapOf(f, COW_B) < gapOf(f, COW_C), "the cow in the fence line is the nearer one");
    // The pen's state comes after the text (the gates read open, the food still in hand: the animals would follow through the open gates).
    assert.equal(result.error, `[LEAD_ALL_LOST] the cow did not keep following; 1 lost. You are at ${placeText(cellOf(here(f)))}; the nearest cow is ${gapOf(f, COW_C).toFixed(1)} away at ${placeText(cellOf(cow(f, COW_C).position))}: walk up to it, then call again; the gates read open and the food is still in your hand, so the animals follow: put it away or equip another item, shut each gate with use_gate once you stand outside the pen`);
  });

  test(`a gate that cannot open stops the call with the gate's own text, before any walk in ${rate}`, async () => {
    using f = penYard(tps, { blockUses: false, cells: { ...penCells(), "2,64,9": "oak_fence" } });
    using uses = gateUses(f);
    const result = await f.runWith(leadIntoPen, penRequest());
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[GATE_NOT_A_GATE\] the block at 2 64 9 is oak_fence, not a fence gate/u);
    assert.deepEqual([result.inside, result.gateOpen], [0, null], "no gate was read as open");
    assert.deepEqual(f.leftOpen, [], "no gate was opened, so none is handed");
    assert.ok(!uses.heard.some((use) => use.endsWith(" open")), "no shut use was sent");
  });

  test(`a walk in that a wall stops ends with the feet and what the call holds, and says the gates are shut ${rate}`, async () => {
    using f = penYard(tps, { cells: { ...penCells(), "2,64,12": "stone", "2,65,12": "stone" } });
    using uses = gateUses(f);
    const result = await f.runWith(leadIntoPen, penRequest());
    assert.equal(result.status, "failed");
    // The stop shuts the gates the call opened (the bot inside, the body clear of both): the text says what the gates read after that shut.
    assert.equal(result.error, "[LEAD_PEN_BLOCKED] the walk into the pen stopped at x=2 y=64 z=11, short of x=2 y=64 z=14; 2 following, 0 lost; you are inside your pen with the gates shut and the food still in your hand, so the animals follow: put it away or equip another item, then walk out (it opens a gate)");
    assert.equal(result.gateOpen, false, "the stop shut both gates");
    assert.deepEqual(GATES.map((gate) => gateOpen(f, gate)), [false, false]);
    assert.deepEqual(uses.heard, ["2,9 shut", "3,9 shut", "2,9 open", "3,9 open"], "both gates opened, then both shut at the stop");
    assert.deepEqual(f.leftOpen, [], "the gates are shut, so none is handed");
  });

  test(`a stop with the body past one gate: the shut the server refuses leaves that gate open and handed, the other shuts, the stop keeps its text ${rate}`, async () => {
    using f = penYard(tps, { cells: { ...penCells(), "2,64,12": "stone", "2,65,12": "stone" } });
    using uses = gateUses(f);
    const pending = f.runWith(leadIntoPen, penRequest());
    for (let step = 0; step < 4_000 && here(f).z <= 10.5; step += 1) await f.advance(1);
    assert.ok(here(f).z > 10.5, `the body is past the gate at z 9: ${here(f)}`);
    // The gate the body left stops answering shut (the server refuses it: not a gate); the stop's own text must still come back.
    f.harness.world.setCell(new Vec3(2, 64, 9), "stone");
    const result = await pending;
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.match(result.error, /^\[LEAD_PEN_BLOCKED\] the walk into the pen stopped at x=2 y=64 z=11, short of x=2 y=64 z=14/u, JSON.stringify(result));
    assert.ok(uses.heard.includes("3,9 shut"), `the other gate shut: ${uses.heard}`);
    assert.deepEqual(f.leftOpen, [[GATES[0]]], "the refused gate is handed to the navigator, the shut one is not");
  });

  test(`a gate open before the call is neither shut nor handed by a stop the call makes, though the gate it did open is shut ${rate}`, async () => {
    const open = { name: "oak_fence_gate", properties: { facing: "south", open: true, powered: false, in_wall: false } } as const;
    using f = penYard(tps, { cells: { ...penCells(), "2,64,12": "stone", "2,65,12": "stone", "3,64,9": open } });
    using uses = gateUses(f);
    const result = await f.runWith(leadIntoPen, penRequest());
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.match(result.error, /^\[LEAD_PEN_BLOCKED\] /u, JSON.stringify(result));
    assert.ok(uses.heard.includes("2,9 shut"), `the gate the call opened is shut: ${uses.heard}`);
    // No use at all reaches the gate open before the call: a later step that took it for its own would send one (`3,9 open`, seen with the guard removed).
    assert.ok(!uses.heard.some((use) => use.startsWith("3,9 ")), `the gate open before the call gets no use: ${uses.heard}`);
    assert.deepEqual(f.leftOpen, [], "the gate the call opened is shut and the gate before the call is not the call's to hand");
  });

  test(`cancel during a leg wait in the pen: the receipt says the food is held and who is inside as read, nothing is left ${rate}`, async () => {
    using f = penYard(tps, { entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_B]: cowAt(-1.5, 2.5) } });
    using uses = gateUses(f);
    const cancel = new AbortController();
    const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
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
    assert.deepEqual(f.leftOpen, [GATES], "the abort hands both open gates to the navigator");
    assert.deepEqual(uses.heard, ["2,9 shut", "3,9 shut"], "an abort sends no shut use: the hand-off only");
  });

  test(`cancel while the gates open: the call ends cancelled, not failed, with the food held and the gates as read ${rate}`, async () => {
    using f = penYard(tps);
    const cancel = new AbortController();
    const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
    // The cancel comes once the first gate reads open: the second gate's use is the one it cuts.
    for (let step = 0; step < 4_000 && gateOpen(f, GATES[0]!) !== true; step += 1) await f.advance(1);
    assert.equal(f.progress()?.checkpoint.phase, "opening the gates");
    cancel.abort(new Error("cancelled at the gates"));
    const result = await pending;
    assert.equal(result.status, "cancelled", JSON.stringify(result));
    assert.match(result.error, /^cancelled at the gates; 2 following/u);
    assert.equal(result.food, "wheat");
    assert.equal(result.gateOpen, true, "the first gate is open: the receipt says so");
    // The first gate is open and the call cut it: the navigator must get it, or nothing closes it (the use's own answer may come after the cancel).
    assert.deepEqual(GATES.map((gate) => gateOpen(f, gate)), [true, false], "the first gate reads open, the second never opened");
    // A gate whose use the cut met in flight is handed too (sent, no answer yet): at 10 tps the cut reaches the second gate's use.
    const handed = f.leftOpen.flat();
    assert.ok(handed.some((gate) => gate.x === GATES[0]!.x && gate.z === GATES[0]!.z), `the gate the cancel found open is handed: ${JSON.stringify(handed)}`);
  });

  test(`a lead that ends a block beside the gate's column: the walk in is lined up with the gate first and the call goes through to the end ${rate}`, async () => {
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
    const result = await f.runWith(leadIntoPen, penRequest());
    f.harness.bot.off("physicsTick", westOfTheColumn);
    assert.deepEqual([f.legs[1]!.target.x, f.legs[1]!.target.z], [2.5, 8.5], "the scripted leg is the lead's last, to the outside cell");
    assert.ok(nearestWallApproach < 0.05, `the body advanced ${nearestWallApproach.toFixed(2)} toward the wall before it was in the gate's column`);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.deepEqual([result.inside, result.gateOpen], [2, false], "both cows came in and the gates are shut behind the bot, which stands outside");
    assert.ok(here(f).z < 9, `the bot stands outside the pen: ${here(f)}`);
  });

  // Measured in this unit test on the fake (a probe at each close, 20 and 10 tps), not on the real server: the plain walk starts at (2.5, 64, 7.5) with both gates inside reach and free, and closes the first;
  // the followers of the food in the hand stand with their box (centre in the first gate's cell) over the second gate's cell, and the navigator closes no gate with an entity in it (`nextToClose`
  // filters it by `#obstruction`). With another item in the hand the followers stay where they are and both gates shut.
  for (const row of [
    { hand: "another item in the hand", equip: true, open: [false, false] },
    { hand: "the food still in the hand", equip: false, open: [false, true] },
  ]) {
    test(`a reflex takeover in the corner wait hands both open gates to the navigator: a walk that keeps them leaves them open, the next plain walk shuts them, ${row.hand} ${rate}`, async () => {
      const forward: { navigation?: NavigationRuntime } = {};
      using f = penYard(tps, { leftOpen: (gates: readonly { x: number; y: number; z: number }[]) => forward.navigation!.keepLeftOpen(gates) });
      await using navigation = createNavigationRuntime(f.harness.bot);
      forward.navigation = navigation;
      using uses = gateUses(f);
      const reflex = new AbortController();
      const pending = f.runWith(leadIntoPen, penRequest(), reflex.signal);
      for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== "waiting at the corner"; step += 1) await f.advance(1);
      assert.equal(f.progress()?.checkpoint.phase, "waiting at the corner");
      reflex.abort(new Error("reflex takeover"));
      const result = await pending;
      assert.equal(result.status, "cancelled", JSON.stringify(result));
      assert.deepEqual(f.leftOpen, [GATES], "both gates are handed");
      assert.deepEqual(uses.heard, ["2,9 shut", "3,9 shut"], "a reflex sends no shut use");
      // The walk out keeps the gates open (closeLeftOpen false, as the flee and fight runs), then a plain walk closes them before its first step.
      // The action takes the runtime both as its navigate and as its events (`onEvent`): a proxy that only changes `navigate` keeps every other member.
      const keeping = new Proxy(navigation, {
        get: (target, key) => key === "navigate"
          ? (...[options, ...rest]: Parameters<NavigationRuntime["navigate"]>) => target.navigate({ ...options, closeLeftOpen: false }, ...rest)
          : Reflect.get(target, key, target),
      }) as NavigationRuntime;
      const walkedOut = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, keeping), { x: 2, y: 64, z: 6 }), 120_000);
      assert.equal(walkedOut.result.status, "succeeded", JSON.stringify(walkedOut.result));
      assert.deepEqual(GATES.map((gate) => gateOpen(f, gate)), [true, true], "the walk that keeps them left both open");
      // Another item goes into the hand: the animals stop following it, which the fake does by convention (not measured).
      if (row.equip) await f.harness.bot.equip(f.harness.bot.inventory.items().find(({ name }) => name === "dirt")!, "hand");
      // A tick sees a follower's box (a cow is 0.9 wide: it overlaps a 1-wide cell within 0.95 of its centre, as `#occupies`) over the second gate's cell while that gate is open: the one case the navigator leaves a gate open within reach.
      let followerInSecondGate = false;
      const sample = () => {
        if (gateOpen(f, GATES[1]!) === true && [COW_A, COW_B].some((id) => Math.abs(cow(f, id).position.x - GATES[1]!.x - 0.5) < 0.95 && Math.abs(cow(f, id).position.z - GATES[1]!.z - 0.5) < 0.95)) followerInSecondGate = true;
      };
      f.harness.bot.on("physicsTick", sample);
      const walked = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), { x: 2, y: 64, z: 2 }), 120_000);
      f.harness.bot.off("physicsTick", sample);
      assert.equal(walked.result.status, "succeeded", JSON.stringify(walked.result));
      assert.deepEqual(GATES.map((gate) => gateOpen(f, gate)), row.open, `the next plain walk with ${row.hand}`);
      assert.equal(followerInSecondGate, !row.equip, "a follower's box stands over the open second gate exactly when the food is in the hand: the navigator closes no gate with an entity in it");
    });
  }

  test(`a stopped server during the walk in ends on the stall bound, sends no shut and hands both open gates ${rate}`, async () => {
    using f = penYard(tps);
    using uses = gateUses(f);
    const pending = f.runWith(leadIntoPen, penRequest());
    for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== "walking in"; step += 1) await f.advance(1);
    assert.equal(f.progress()?.checkpoint.phase, "walking in");
    f.harness.server.stop();
    const result = await pending;
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.match(result.error, /^\[LEAD_SERVER_STALLED\] the server's clock stopped at .*; 2 following; the gates read open and the food is still in your hand, so the animals follow: put it away or equip another item, shut each gate with use_gate once you stand outside the pen; the server is lagging: wait a moment, then lead again$/u);
    assert.ok(!uses.heard.some((use) => use.endsWith(" open")), "no shut use: no answer would come from a stopped server");
    assert.deepEqual(f.leftOpen, [GATES], "both gates the call opened are handed");
  });

  // Measured (probe at each close, 20 and 10 tps): both followers stand in the doorway cell of the first gate (z 9.59) when the walk in stops, and the stop shuts the gates on them (the server allows it:
  // animal-pen-gate-measures.md). The walk out opens the first gate itself, passes it and cannot close it with an entity in the cell: it arrives outside and names the open doorway, "An entity occupies the doorway".
  // That gate is then the registry's: the next run skips a gate with an entity in its cell (`nextToClose` filters it by `#obstruction`, no close is tried, `forget` does not run), leaves it open and hands it back,
  // so the refusal does not repeat while the followers stand there; it shuts the gate once they have left. Measured on the fake only (unverified on the real server).
  for (const row of [
    { followers: "still stand in the doorway cell", left: false, open: [true, false] },
    { followers: "have left the doorway cell", left: true, open: [false, false] },
  ]) {
    test(`next action after a walk in stopped by a wall: the walk out arrives and names the open doorway, then a plain walk ends within its bound when the followers ${row.followers} ${rate}`, async () => {
      using f = penYard(tps, { cells: { ...penCells(), "2,64,12": "stone", "2,65,12": "stone" } });
      await using navigation = createNavigationRuntime(f.harness.bot);
      const result = await f.runWith(leadIntoPen, penRequest());
      assert.equal(result.status, "failed", JSON.stringify(result));
      const dirt = f.harness.bot.inventory.items().find(({ name }) => name === "dirt")!;
      await f.harness.bot.equip(dirt, "hand");
      const walkOut = { x: 2, y: 64, z: 6 };
      const walked = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), walkOut), 120_000);
      assert.equal(walked.result.status, "succeeded", JSON.stringify(walked.result));
      assert.match((walked.result as { navigation?: { openDoorways?: string } }).navigation?.openDoorways ?? "", /An entity occupies the doorway/u, JSON.stringify(walked.result));
      assert.ok(here(f).z < 8, `the bot is through the doorway: ${here(f)}`);
      assert.deepEqual(GATES.map((gate) => gateOpen(f, gate)), [true, false], "the gate whose cell holds the followers stays open, the other is shut");
      assert.ok([COW_A, COW_B].every((id) => Math.floor(cow(f, id).position.z) === GATES[0]!.z), "both followers stand in the first gate's row");
      // The fake's cows do not wander: "left" puts them back inside the pen, away from every doorway.
      if (row.left) for (const id of [COW_A, COW_B]) cow(f, id).position.set(2.5, 64, 12.5);
      const since = f.harness.clock.now();
      const next = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), { x: 2, y: 64, z: 2 }), 120_000);
      assert.equal(next.result.status, "succeeded", JSON.stringify(next.result));
      // Measured 900 ms (followers stay) and 2000 ms (they left: the walk also shuts the gate), the same at 20 and 10 tps; the bound is 2.5 times the worst.
      assert.ok(f.harness.clock.now() - since < 5_000, `the plain walk took ${f.harness.clock.now() - since} ms of the fake clock: the bot is never held in place`);
      assert.ok(here(f).z < 4, `the bot stands at its goal: ${here(f)}`);
      assert.deepEqual(GATES.map((gate) => gateOpen(f, gate)), row.open, `the first gate after the plain walk, followers ${row.followers}`);
    });
  }

  test(`a gate open before the call is not handed, and a stop before any gate opens hands nothing and sends no shut ${rate}`, async () => {
    using f = penYard(tps, { blockUses: false, cells: { ...penCells(), "3,64,9": { name: "oak_fence_gate", properties: { facing: "south", open: true, powered: false, in_wall: false } } } });
    using uses = gateUses(f);
    f.routes.set(0, async () => ({ status: "stopped", reason: "no path", elapsedMs: 0 }));
    const result = await f.runWith(leadIntoPen, penRequest());
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.deepEqual(f.leftOpen, [], "no gate was opened by the call");
    assert.ok(!uses.heard.some((use) => use.endsWith(" open")), "no shut use was sent");
  });

  // The next action after a cancel at the corner: the food still in the hand (the animals follow through the open gate, and the walk out takes them out) or another item in the hand (the walk out ends outside the pen only).
  test(`next action after that cancel: navigate out runs to its end, with the food still in the hand or another item in it ${rate}`, async () => {
    for (const row of [
      { hand: "the food", equip: false },
      { hand: "another item", equip: true },
    ]) {
      using f = penYard(tps);
      await using navigation = createNavigationRuntime(f.harness.bot);
      const cancel = new AbortController();
      const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
      for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== "waiting at the corner"; step += 1) await f.advance(1);
      cancel.abort(new Error("cancelled at the corner"));
      const result = await pending;
      assert.equal(result.status, "cancelled", row.hand);
      assert.match(result.error, /; the gates read open and the food is still in your hand, so the animals follow: put it away or equip another item, shut each gate with use_gate once you stand outside the pen$/u, result.error);
      if (row.equip) {
        // The other item goes into the hand: the animals stop following it, which the fake does by convention (not measured): only the bot's end is asserted.
        const dirt = f.harness.bot.inventory.items().find(({ name }) => name === "dirt")!;
        await f.harness.bot.equip(dirt, "hand");
      }
      const walked = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), { x: 2, y: 64, z: 6 }), 120_000);
      assert.equal(walked.result.status, "succeeded", `${row.hand}: ${JSON.stringify(walked.result)}`);
      assert.ok(here(f).z < 8, `${row.hand}: the bot is outside the pen: ${here(f)}`);
      if (row.equip) continue;
      // The followers come on after the bot's walk ends: the fake moves them a tick at a time. Count server ticks until one cow is out, bounded at 400 ticks.
      for (let step = 0; step < 400 && [COW_A, COW_B].every((id) => insideBox(f, id)); step += 1) await f.advance(1);
      assert.ok([COW_A, COW_B].some((id) => !insideBox(f, id)), `the walk out with the wheat in hand took at least one follower out of the pen: ${JSON.stringify([COW_A, COW_B].map((id) => cow(f, id).position))} bot ${here(f)}`);
    }
  });
}

// ---- the bring's legs follow the route (plan 2026-12-20-ranching-r1-fixes-a2 task B1) ---------------------------------------------------------------
// Run 2 of the ranching live orders: 10 of 56 brings died at a leg point the straight line chose, inside the pen's own box (Ayla: the bot behind the pen, the gate on the
// far side; Sana: the bot south of a pen with its gates on the north side). The legs end on a cell of the planned route instead.

/**
 * The planner of the pen scene: a way that touches the pen's ring (x -1 to 5, z 9 to 15) or its inside goes down the column x -3, west of it. A stopgap that waits for the Mine Labs
 * scenes of the plan (task B0: the real planner's route round a pen): the fake navigation plans only a straight line by itself.
 */
const aroundRing: PlanRoute = (from, to) => {
  const straight = cellsAlong([from, to]);
  const touches = straight.some((cell) => cell.x >= -1 && cell.x <= 5 && cell.z >= 9 && cell.z <= 15);
  return stepsThrough(touches ? cellsAlong([from, { x: -3, y: from.y, z: from.z }, { x: -3, y: to.y, z: to.z }, to]) : straight);
};
const inRing = (cell: { x: number; z: number }) => cell.x >= -1 && cell.x <= 5 && cell.z >= 9 && cell.z <= 15;

/** The two scenes of run 2: Ayla's (the bot north of the box, the gates on the south side) and Sana's (the bot south of it, the gates on the north side), the cows 8 blocks behind the bot. */
const BEHIND = {
  "Ayla: behind the pen, the gates on the far side": { options: { position: new Vec3(2.5, 64, 24.5), entities: { [COW_A]: cowAt(0.5, 32.5), [COW_B]: cowAt(4.5, 32.5) } }, input: {} },
  "Sana: south of a pen whose gates are on its north side": {
    options: { cells: penCells(SIDES.north.gates, SIDES.north.facing), position: new Vec3(2.5, 64, 0.5), entities: { [COW_A]: cowAt(0.5, -7.5), [COW_B]: cowAt(4.5, -7.5) } },
    input: { gates: SIDES.north.gates },
  },
} as const;

for (const tps of RATES) {
  const rate = `at ${tps} tps`;
  for (const [scene, { options, input }] of Object.entries(BEHIND)) {
    test(`${scene}: the legs go round the pen along the route and the bring ends with both cows in, the gates shut ${rate}`, async () => {
      using f = penYard(tps, options);
      f.planner.route = aroundRing;
      const result = await f.runWith(leadIntoPen, penRequest(input));
      assert.equal(result.status, "succeeded", result.error);
      assert.deepEqual([result.followed, result.lost, result.inside, result.gateOpen], [2, 0, 2, false]);
      for (const leg of f.legs.slice(0, -1)) assert.ok(!inRing({ x: Math.floor(leg.target.x), z: Math.floor(leg.target.z) }), `a leg ends in the pen's ring: ${leg.target.x} ${leg.target.z}`);
    });
  }

  test(`a cancel during a leg of the way round: the receipt has the gates as read, and the next call from there ends with both cows in ${rate}`, async () => {
    using f = penYard(tps, BEHIND["Ayla: behind the pen, the gates on the far side"].options);
    f.planner.route = aroundRing;
    const cancel = new AbortController();
    f.routes.set(1, async (walkOptions) => {
      setTimeout(() => cancel.abort(new Error("cancelled by the model")), (5 * 1_000) / tps);
      return await f.walkOn(walkOptions);
    });
    const cancelled = await f.runWith(leadIntoPen, penRequest(), cancel.signal);
    assert.equal(cancelled.status, "cancelled", cancelled.error);
    assert.match(cancelled.error, /^cancelled by the model; 2 following/u);
    assert.deepEqual([cancelled.gateOpen, cancelled.inside], [false, 0], "the gates read shut, no cow inside");
    assert.ok(here(f).x < 0 && here(f).z > 9, `the bot stopped on the way round: ${here(f)}`);
    // The next action from there: the same call from where the bot stands, within the settle bound of the fixture.
    const next = await f.runWith(leadIntoPen, penRequest());
    assert.equal(next.status, "succeeded", next.error);
    assert.deepEqual([next.followed, next.inside, next.gateOpen], [2, 2, false]);
  });
}
