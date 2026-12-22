/**
 * `lead_animals` on the shared fake bot: animals led to a point by the food held in the main hand, in legs with a wait for the followers after
 * each (facts `animal-farm.md` "Tempt and follow": the follower keeps 2.11 blocks, walks 0.087 to 0.151 blocks a server tick, comes from 10 blocks,
 * stops when the food leaves the hand). The fake's tempt answer moves the cows (`fake-bot-tempt.ts`); a walk is a navigation double that moves the
 * bot along a straight line at the body's own pace of 4.317 blocks a second, which is 4.317 / tps blocks a server tick: the client ticks 20 a second
 * whatever the server rate, so at 10 tps the bot walks twice as far in a server tick as at 20. Every `lead()` (in `lead-fixtures.test.ts`) checks, when its test
 * ends, that no listener of the call is left on the bot or its client and that no timer is pending (test-writing T6).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { type NavigationRuntime } from "../../navigation/index.js";
import { createEquipAction } from "../equip/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { isProtectedAnimal } from "../../world/protected-animals.js";
import { AGE_PACKET_TICKS, SERVER_CLOCK_STOPPED_MS, serverPacedWallMs } from "../../world/world-age.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { createLeadAnimalsAction, formatLeadAnimalsResult, followsAfterWait, waitForFollowers } from "./lead-animals.js";
import { FOLLOW_NEAR, FOLLOW_PROGRESS, FOLLOW_WAIT, LEAD_LEG, TEMPT_RANGE } from "./lead-constants.js";
import { placeText } from "../../world/place-text.js";
import { cellOf, leadAnimalsResultSchema, parseLeadAnimalsRequest } from "./contract.js";
import { COW_A, COW_B, COW_C, LOOK_SLACK_MS, RATES, SETTLE_MS, TO, WAIT_END_TICKS, WALK_SPEED, cow, cowAt, fenceRing, gapOf, here, lead } from "./lead-fixtures.test.js";


test("the constants are the facts row's values (animal-farm.md, plan b1d): a changed value asks for a new measurement", () => {
  assert.equal(FOLLOW_NEAR, 3.11);
  assert.equal(FOLLOW_WAIT, 60);
  assert.equal(LEAD_LEG, 5);
  assert.equal(TEMPT_RANGE, 10.05);
});

// ---- admission, before the body is taken ----------------------------------------------------------------------------------------------------

const BOX = { min: { x: 0, y: 64, z: 10 }, max: { x: 4, y: 64, z: 14 } };
/** The ring of that box: x -1 or 5, or z 9 or 15. */
const gateAt = (x: number, z: number) => ({ x, y: 64, z });
const parse = (input: unknown) => parseLeadAnimalsRequest(createFakeBot({ carried: { wheat: 4 } }).bot, input);
/** A pen that passes the admission is a request (the sequence of `lead-pen.ts` is wired since task b5b). */
const admitted = (input: unknown) => assert.doesNotThrow(() => parse(input));
/** With a pen, `to` is the inside's centre (plan 2026-12-14-animal-farm-capture-a3 task b5a): the walk ends inside. */
const INSIDE = { x: 2, y: 64, z: 12 };

test("unknown key refused before the body", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, speed: 2 }), /speed/u);
  const action = createLeadAnimalsAction(createFakeBot({ carried: { wheat: 4 } }).bot, { navigate: () => assert.fail("the body ran") } as unknown as NavigationRuntime);
  assert.throws(() => action.parse({ animal: "cow", to: TO, speed: 2 }), /speed/u);
});

test("a fractional or missing `to` is refused", () => {
  assert.throws(() => parse({ animal: "cow", to: { x: 1.5, y: 64, z: 0 } }));
  assert.throws(() => parse({ animal: "cow" }));
});

test("an unknown kind, a hostile one and a non-animal are refused", () => {
  assert.throws(() => parse({ animal: "cowz", to: TO }), /Unknown entity type cowz/u);
  assert.throws(() => parse({ animal: "zombie", to: TO }), /zombie is not a farm animal kind/u);
});

test("food not in the tag refused, a kind with no food tag refused, a food of the tag accepted", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, food: "dirt" }), /dirt is not food cow eats \(wheat\)/u);
  assert.throws(() => parse({ animal: "cow", to: TO, food: "no_such_item" }), /Unknown item no_such_item/u);
  assert.throws(() => parse({ animal: "mooshroom", to: TO }), /no item tag says what mooshroom eats/u);
  assert.equal(parse({ animal: "cow", to: TO, food: "wheat" }).food, "wheat");
});

test("gates and box come together or not at all", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, box: BOX }), /gates and box go together/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9)] }), /gates and box go together/u);
});

test("malformed box refused before the body", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9)], box: { min: { x: 4, y: 64, z: 10 }, max: { x: 0, y: 64, z: 14 } } }), { message: "[LEAD_BAD_PEN] box min x=4 y=64 z=10 exceeds its max x=0 y=64 z=14 on an axis" });
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9)], box: { min: { x: 0.5, y: 64, z: 10 }, max: { x: 4, y: 64, z: 14 } } }));
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [], box: BOX }));
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9), gateAt(3, 9), gateAt(4, 9)], box: BOX }));
});

test("a gate off the ring refused, a gate on the ring accepted up to the pen's own answer", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 11)], box: BOX }), { message: "[LEAD_BAD_PEN] the gate at x=2 y=64 z=11 is not on the box's ring (the cells one outside each side of the box)" });
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 8)], box: BOX }), { message: "[LEAD_BAD_PEN] the gate at x=2 y=64 z=8 is not on the box's ring (the cells one outside each side of the box)" });
  admitted({ animal: "cow", to: INSIDE, gates: [gateAt(2, 9)], box: BOX });
});

test("a gate on a corner refused, the cell beside the corner accepted", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(-1, 9)], box: BOX }), { message: "[LEAD_BAD_PEN] the gate at x=-1 y=64 z=9 is on a corner of the box's ring: a gate stands on a side" });
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(5, 15)], box: BOX }), /is on a corner/u);
  admitted({ animal: "cow", to: INSIDE, gates: [gateAt(0, 9)], box: BOX });
  admitted({ animal: "cow", to: INSIDE, gates: [gateAt(5, 14)], box: BOX });
});

test("two gates not side by side refused: apart, on two sides, or the same cell", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(1, 9), gateAt(3, 9)], box: BOX }), { message: "[LEAD_BAD_PEN] two gates must be side by side on one side of the box's ring; x=1 y=64 z=9 and x=3 y=64 z=9 are not" });
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9), gateAt(5, 12)], box: BOX }), /two gates must be side by side on one side/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9), gateAt(2, 9)], box: BOX }), /two gates must be side by side on one side/u);
  admitted({ animal: "cow", to: INSIDE, gates: [gateAt(2, 9), gateAt(3, 9)], box: BOX });
});

test("with a pen `to` is a cell inside the box: one inside is admitted, one outside is refused, on each edge of the box", () => {
  admitted({ animal: "cow", to: INSIDE, gates: [gateAt(2, 9)], box: BOX });
  for (const corner of [BOX.min, BOX.max, { x: 0, y: 64, z: 14 }, { x: 4, y: 64, z: 10 }]) admitted({ animal: "cow", to: corner, gates: [gateAt(2, 9)], box: BOX });
  for (const outside of [{ x: 2, y: 64, z: 8 }, { x: 5, y: 64, z: 12 }, { x: -1, y: 64, z: 12 }, { x: 2, y: 64, z: 15 }, { x: 2, y: 65, z: 12 }, TO]) {
    assert.throws(
      () => parse({ animal: "cow", to: outside, gates: [gateAt(2, 9)], box: BOX }),
      { message: `[LEAD_BAD_PEN] to ${placeText(outside)} is outside the box: with a pen the walk ends inside it, lead them to a cell inside the box` },
    );
  }
  assert.equal(parse({ animal: "cow", to: TO }).to.x, TO.x, "with no pen `to` is any cell");
});

// ---- the walk, its legs and its wait --------------------------------------------------------------------------------------------------------

// The legs' cells are read from the planned route (rows in `lead-route.test.ts`, plan 2026-12-20-ranching-r1-fixes-a2 task B1).

test("followsAfterWait: near counts, progress of FOLLOW_PROGRESS counts, less does not", () => {
  assert.equal(followsAfterWait(FOLLOW_NEAR, FOLLOW_NEAR), true);
  assert.equal(followsAfterWait(FOLLOW_NEAR + 0.01, FOLLOW_NEAR + 0.01), false);
  assert.equal(followsAfterWait(8, 8 - FOLLOW_PROGRESS), true);
  assert.equal(followsAfterWait(8, 8 - FOLLOW_PROGRESS + 0.01), false);
  assert.equal(followsAfterWait(8, 9), false);
});

for (const tps of RATES) {
  const rate = `at ${tps} tps`;

  test(`two cows follow to the point in three legs, each leg starting with both within FOLLOW_NEAR ${rate}`, async () => {
    using f = lead({ tps });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "succeeded");
    assert.deepEqual([result.followed, result.lost, result.inside, result.gateOpen, result.food], [2, 0, 0, null, "wheat"]);
    assert.equal(formatLeadAnimalsResult(result), "led 2 cow to x=12 y=64 z=0 (0 lost)");
    assert.deepEqual(f.legs.map((leg) => [leg.target.x, leg.target.z]), [[5.5, 0.5], [10.5, 0.5], [12.5, 0.5]]);
    for (const leg of f.legs) assert.deepEqual(leg.movements, { allowSprinting: false, allowDigging: false }, "no sprint, no dig on every leg");
    for (const leg of f.legs.slice(1)) assert.ok(leg.startedBeside.every((gap) => gap <= FOLLOW_NEAR), `a leg started with the cows ${leg.startedBeside.map((g) => g.toFixed(2))} behind`);
    assert.ok(here(f).distanceTo(new Vec3(12.5, 64, 0.5)) <= 1, "the bot stands at the point");
    assert.ok(gapOf(f, COW_A) <= FOLLOW_NEAR && gapOf(f, COW_B) <= FOLLOW_NEAR, "both cows came with it");
    assert.equal(f.harness.bot.heldItem?.name, "wheat", "the food is still held");
    const { error: _noError, ...receipt } = result;
    assert.deepEqual(leadAnimalsResultSchema.safeParse(receipt).success, true);
  });

  test(`a wall-bound cow ends the wait on FOLLOW_WAIT: the next leg starts ${WAIT_END_TICKS} world ticks after the one before ended ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const result = await f.run({ animal: "cow", to: TO });
    const starts = f.legs.map((leg) => leg.startAge);
    assert.ok(f.legs.length >= 2);
    // The walk of a leg is 5 blocks at 4.317 / tps blocks a server tick; the wait after it ends on the bound, as the walled cow never comes.
    const walkTicks = Math.ceil(5 / (WALK_SPEED / tps));
    const gap = starts[1]! - starts[0]!;
    // The wait starts at the client's last age packet (up to 19 ticks before the server's age) and ends at the first packet at or past that + WAIT_END_TICKS.
    assert.ok(gap >= walkTicks + WAIT_END_TICKS - (AGE_PACKET_TICKS - 1) && gap <= walkTicks + WAIT_END_TICKS + AGE_PACKET_TICKS, `leg 2 started ${gap} ticks after leg 1: ${walkTicks} walking + the wait of ${WAIT_END_TICKS}`);
    assert.equal(result.status, "succeeded");
  });

  test(`one stops: a cow in a closed ring is dropped after two waits without progress, the other is led ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "succeeded");
    assert.deepEqual([result.followed, result.lost], [1, 1]);
    assert.equal(formatLeadAnimalsResult(result), "led 1 cow to x=12 y=64 z=0 (1 lost)");
    assert.ok(gapOf(f, COW_A) <= FOLLOW_NEAR, "the free cow came");
    assert.ok(gapOf(f, COW_B) > TEMPT_RANGE - 1, "the walled one stayed");
  });

  test(`a cow behind a wall within range is counted followed after the first wait and dropped after the second ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.lost, 1);
    // The count each leg started with: both at the first leg, both at the second (one wait without progress is not two), one at the third.
    assert.deepEqual(f.legs.map((leg) => leg.followedAtStart), [2, 2, 1]);
  });

  test(`all lost: the one cow stops, the call ends where the bot stands with the exact text ${rate}`, async () => {
    using f = lead({ tps, entities: { [COW_A]: cowAt(-1.5, 2.5) }, cells: fenceRing(-1.5, 2.5) });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "failed");
    // The text names the cow's distance and cell as they stand at the loss (the cow does not move after it) and the bot's cell.
    assert.equal(result.error, `[LEAD_ALL_LOST] the cow did not keep following; 1 lost. You are at ${placeText(cellOf(here(f)))}; the nearest cow is ${gapOf(f, COW_A).toFixed(1)} away at ${placeText(cellOf(cow(f, COW_A).position))}: walk up to it, then call again`);
    assert.deepEqual([result.followed, result.lost], [0, 1]);
    assert.ok(here(f).x < 12, "the walk stopped short of the point");
  });

  test(`all lost: the nearest cow is protected, so the free one is named, not the protected one ${rate}`, async () => {
    // The walled follower is lost on the way. The protected cow starts at x 14.5 inside a protected region from x 6 to 16; once the bot is within the tempt
    // range the fake moves it toward the bot (as the game would), and it stays inside the region. At the loss it is nearer than the free one, so the census
    // must leave it out and name the free cow.
    using f = lead({ tps, entities: { [COW_A]: cowAt(-1.5, 2.5), [COW_B]: cowAt(14.5, 0.5) }, cells: fenceRing(-1.5, 2.5) });
    setProtectedRegionsProvider(f.harness.bot, () => [{ regionId: 1, dimension: f.harness.bot.game.dimension, min: { x: 6, y: 60, z: -2 }, max: { x: 16, y: 70, z: 3 }, owner: "me", label: "pen" }]);
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "failed");
    assert.ok(isProtectedAnimal(f.harness.bot, cow(f, COW_B)), "the cow at 14.5 stands in the protected region");
    assert.ok(gapOf(f, COW_B) < gapOf(f, COW_A), "the protected cow is the nearer one at the loss");
    assert.equal(result.error, `[LEAD_ALL_LOST] the cow did not keep following; 1 lost. You are at ${placeText(cellOf(here(f)))}; the nearest cow is ${gapOf(f, COW_A).toFixed(1)} away at ${placeText(cellOf(cow(f, COW_A).position))}: walk up to it, then call again`);
  });

  test(`an unloaded follower is dropped, the other is led ${rate}`, async () => {
    using f = lead({ tps });
    f.routes.set(1, async (options) => {
      f.harness.entities.remove(COW_B);
      return await f.walkOn(options);
    });
    const result = await f.run({ animal: "cow", to: TO });
    assert.deepEqual([result.status, result.followed, result.lost], ["succeeded", 1, 1]);
  });

  test(`a cow beyond TEMPT_RANGE after a wait is lost ${rate}`, async () => {
    using f = lead({ tps });
    f.routes.set(0, async () => {
      here(f).set(5.5 + TEMPT_RANGE, 64, 0.5);
      return { status: "completed", elapsedMs: 0 };
    });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "failed");
    assert.match(result.error, /\[LEAD_ALL_LOST\]/u);
    assert.equal(result.lost, 2);
  });

  test(`waitForFollowers ends near at FOLLOW_NEAR with no wait, not near at FOLLOW_NEAR + 0.01, and ends at the world age ${WAIT_END_TICKS} later ${rate}`, async () => {
    using f = lead({ tps, position: new Vec3(0, 64, 0), entities: { [COW_A]: cowAt(FOLLOW_NEAR, 0) } });
    await f.harness.bot.equip(f.harness.bot.registry.itemsByName.dirt!.id, "hand");
    const near = await f.harness.clock.settle(waitForFollowers(f.harness.bot, [cow(f, COW_A)], undefined), SETTLE_MS);
    assert.deepEqual({ near: near.near, ticks: near.ticks }, { near: true, ticks: 0 });
    cow(f, COW_A).position.set(FOLLOW_NEAR + 0.01, 64, 0);
    const before = f.harness.bot.time.age;
    assert.equal(before % AGE_PACKET_TICKS, 0, "the wait starts on a packet's age");
    const late = await f.harness.clock.settle(waitForFollowers(f.harness.bot, [cow(f, COW_A)], undefined), SETTLE_MS);
    assert.deepEqual({ near: late.near, ticks: late.ticks }, { near: false, ticks: WAIT_END_TICKS });
    assert.equal(f.harness.bot.time.age - before, WAIT_END_TICKS, "world age moved by exactly the packet-origin budget (the fake's age comes in jumps of 20)");
  });

  test(`waitForFollowers ends near as soon as the cow arrives, before the bound ${rate}`, async () => {
    using f = lead({ tps, entities: { [COW_A]: cowAt(-6.5) } });
    await f.harness.bot.equip(f.harness.bot.registry.itemsByName.wheat!.id, "hand");
    const waited = await f.harness.clock.settle(waitForFollowers(f.harness.bot, [cow(f, COW_A)], undefined), SETTLE_MS);
    assert.equal(waited.near, true);
    assert.ok(waited.ticks > 0 && waited.ticks < WAIT_END_TICKS, `${waited.ticks} ticks`);
  });

  test(`a stopped server ends a leg wait on the stall backstop, the world age still: the call ends with its receipt ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    f.routes.set(0, async () => {
      f.harness.server.stop();
      here(f).set(5.5, 64, 0.5);
      return { status: "completed", elapsedMs: 0 };
    });
    const started = f.harness.clock.now();
    const age = f.harness.server.gameTime;
    const result = await f.run({ animal: "cow", to: TO });
    const waited = f.harness.clock.now() - started;
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[LEAD_SERVER_STALLED\] the server's clock stopped at x=5 y=64 z=0; 2 following; the server is lagging: wait a moment, then lead again$/u);
    assert.equal(f.harness.server.gameTime, age, "the world age did not move");
    // The wait's own backstop: 3 x (FOLLOW_WAIT + 20 ticks) at 50 ms, which is before the 20 s still-age bound (`serverPacedWallMs`).
    const bound = serverPacedWallMs(FOLLOW_WAIT);
    assert.ok(bound < SERVER_CLOCK_STOPPED_MS);
    assert.ok(waited >= bound - LOOK_SLACK_MS && waited <= bound + LOOK_SLACK_MS, `ended ${waited} ms after the stop, the backstop is ${bound}`);
    assert.equal(f.legs.length, 1, "no leg started after it");
  });

  test(`cancel mid-leg: a receipt with what it holds, the body free, nothing left ${rate}`, async () => {
    using f = lead({ tps });
    const cancel = new AbortController();
    // The cancel comes 5 server ticks into the first leg's walk: 1.1 blocks at 20 tps, 2.2 at 10.
    f.routes.set(0, async (options) => {
      setTimeout(() => cancel.abort(new Error("cancelled by the model")), (5 * 1_000) / tps);
      return await f.walkOn(options);
    });
    const result = await f.run({ animal: "cow", to: TO }, cancel.signal);
    assert.equal(result.status, "cancelled");
    assert.match(result.error, /cancelled by the model; 2 following/u);
    assert.equal(result.food, "wheat");
    assert.ok(here(f).x > 0.5 && here(f).x < 5.5, "it stopped inside the first leg");
  });

  test(`a reflex takes the body during the second leg's walk: the receipt as it stands ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const stop = new AbortController();
    f.routes.set(1, async () => {
      stop.abort(new Error("reflex takeover"));
      return { status: "stopped", reason: "cancelled", elapsedMs: 0 };
    });
    const result = await f.run({ animal: "cow", to: TO }, stop.signal);
    assert.equal(result.status, "cancelled");
    assert.match(result.error, /reflex takeover; 2 following/u);
    assert.equal(f.legs.length, 2);
  });

  test(`cancel during the wait after a leg ends the wait and the call ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const cancel = new AbortController();
    const pending = f.run({ animal: "cow", to: TO }, cancel.signal);
    const waitStarts = Math.ceil(5 / (WALK_SPEED / tps)) + 5;
    await f.advance(waitStarts);
    cancel.abort(new Error("cancelled in the wait"));
    const result = await pending;
    assert.equal(result.status, "cancelled");
    assert.equal(f.legs.length, 1, "the second leg did not start");
  });

  test(`next action from the end state (food held, animals following): a second lead runs to its end, and the equip action to dirt stands the cows ${rate}`, async () => {
    using f = lead({ tps });
    const first = await f.run({ animal: "cow", to: TO });
    assert.equal(first.status, "succeeded");
    assert.equal(f.harness.bot.heldItem?.name, "wheat", "the end state: the food is held with the animals following");
    const second = await f.run({ animal: "cow", to: { x: 18, y: 64, z: 0 } });
    assert.deepEqual([second.status, second.followed, second.lost], ["succeeded", 2, 0]);
    const equip = createEquipAction(f.harness.bot);
    const equipped = await f.harness.clock.settle(equip.begin(equip.parse({ items: [{ item_name: "dirt" }] }), new AbortController().signal, () => {})({}), SETTLE_MS);
    assert.equal(equipped.status, "succeeded");
    const placed = cow(f, COW_A).position.clone();
    await f.advance(120);
    // The fake stops a follower at the next tick when the food leaves the hand; the real one stopped 6 of 6 within 19 ticks at 20 tps and 5 of 6 at 10 (facts `animal-farm.md` "Tempt and follow", `stop dirt`).
    assert.ok(placed.distanceTo(cow(f, COW_A).position) < 0.001, "the cow stands once the food left the hand");
  });

  test(`a walk of one leg ends with a cow that made no progress counted lost, not followed ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const result = await f.run({ animal: "cow", to: { x: 4, y: 64, z: 0 } });
    assert.equal(f.legs.length, 1);
    assert.deepEqual([result.status, result.followed, result.lost], ["succeeded", 1, 1]);
    assert.equal(formatLeadAnimalsResult(result), "led 1 cow to x=4 y=64 z=0 (1 lost)");
  });

  test(`after a wait a cow at TEMPT_RANGE is kept and one TEMPT_RANGE + 0.01 away is lost ${rate}`, async () => {
    using f = lead({ tps, position: new Vec3(0, 64, 0), entities: { [COW_A]: cowAt(-3, 0), [COW_B]: cowAt(-3, 2) } });
    f.routes.set(0, async () => {
      // The food leaves the hand so the cows stand where the test puts them.
      await f.harness.bot.equip(f.harness.bot.registry.itemsByName.dirt!.id, "hand");
      cow(f, COW_A).position.set(-TEMPT_RANGE, 64, 0);
      cow(f, COW_B).position.set(-TEMPT_RANGE - 0.01, 64, 0);
      return { status: "completed", elapsedMs: 0 };
    });
    await f.run({ animal: "cow", to: TO });
    assert.equal(f.legs[1]!.followedAtStart, 1, "the cow at the range is still counted, the one past it is not");
  });

  test(`a follower that came FOLLOW_PROGRESS nearer over a wait is kept, one that came less is dropped at its second wait ${rate}`, async () => {
    using f = lead({ tps, position: new Vec3(0, 64, 0), entities: { [COW_A]: cowAt(-8, 0), [COW_B]: cowAt(-8, 0) } });
    const dirt = f.harness.bot.registry.itemsByName.dirt!.id;
    for (const leg of [0, 1]) {
      f.routes.set(leg, async () => {
        await f.harness.bot.equip(dirt, "hand");
        if (leg === 0) {
          // The cows came near during the wait before the first leg (the food was in hand); they stand 8 blocks off again, as the row's premise has them at the first wait.
          cow(f, COW_A).position.set(-8, 64, 0);
          cow(f, COW_B).position.set(-8, 64, 0);
          // 5 server ticks into the first wait: A comes 1 block nearer (8 - 7 = FOLLOW_PROGRESS), B 0.99.
          setTimeout(() => {
            cow(f, COW_A).position.set(-8 + FOLLOW_PROGRESS, 64, 0);
            cow(f, COW_B).position.set(-8 + FOLLOW_PROGRESS - 0.01, 64, 0);
          }, (5 * 1_000) / tps);
        }
        return { status: "completed", elapsedMs: 0 };
      });
    }
    await f.run({ animal: "cow", to: TO });
    assert.deepEqual(f.legs.slice(0, 3).map((leg) => leg.followedAtStart), [2, 2, 1], "A kept (progress 1 counts, then one stall), B dropped at its second wait");
  });

  test(`the food is held again at the start of every leg ${rate}`, async () => {
    using f = lead({ tps });
    f.routes.set(0, async (options) => {
      await f.harness.bot.equip(f.harness.bot.registry.itemsByName.dirt!.id, "hand");
      return await f.walkOn(options);
    });
    await f.run({ animal: "cow", to: TO });
    assert.deepEqual(f.legs.map((leg) => leg.heldAtStart), f.legs.map(() => "wheat"), "the dirt put in hand during leg 0 is swapped for the food before leg 1");
  });

  test(`routes that never bring the bot nearer end the call after the legs the walk needs plus two ${rate}`, async () => {
    using f = lead({ tps, still: true });
    const result = await f.run({ animal: "cow", to: TO });
    // 12 blocks at LEAD_LEG - LEAD_GOAL_RANGE = 4 a leg is 3 legs, and 2 more are allowed.
    assert.equal(f.legs.length, 5);
    assert.equal(result.status, "failed");
    assert.equal(result.error, "[LEAD_UNREACHABLE] could not walk to x=12 y=64 z=0: 5 legs did not bring you there; 2 following, 0 lost");
  });
}

// ---- refusals and stops ---------------------------------------------------------------------------------------------------------------------

test("no food: the call ends before any walk, naming what the kind eats", async () => {
  using f = lead({ carried: { dirt: 2, wheat_seeds: 3 } });
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.status, "failed");
  assert.equal(result.error, "[LEAD_NO_FOOD] you carry no food cow eats (wheat)");
  assert.equal(result.food, null);
  assert.equal(f.legs.length, 0);
});

for (const [name, entities, tail, nearest] of [
  ["the nearest cow's distance and cell", { [COW_A]: cowAt(14.5) }, `the nearest is 14.0 away at x=14 y=64 z=0: walk within ${TEMPT_RANGE} blocks of it, then call again`, { x: 14, y: 64, z: 0 }],
  ["none loaded when no cow is", {}, "none loaded", null],
  ["the gap is read in three dimensions: a cow 3 blocks off and 10 above is not near", { [COW_A]: cowAt(3.5, 0.5, { position: new Vec3(3.5, 74, 0.5) }) }, `the nearest is 10.4 away at x=3 y=74 z=0: walk within ${TEMPT_RANGE} blocks of it, then call again`, { x: 3, y: 74, z: 0 }],
] as const) {
  test(`none near: the text names the range and ${name}; the receipt names the nearest cell`, async () => {
    using f = lead({ entities });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "failed");
    assert.equal(result.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; ${tail}`);
    assert.deepEqual(result.nearest, nearest);
    assert.equal(f.legs.length, 0);
  });
}

// Cows D and E for the tie between two groups of two, and F for a group of three that the nearer pair must lose to.
const COW_D = 13;
const COW_E = 14;
const COW_F = 15;

test("none near, a group elsewhere: the text names the cell where three cows stand together", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(14.5), [COW_B]: cowAt(-30.5, 0.5), [COW_C]: cowAt(-30.5, 2.5), [COW_D]: cowAt(-31.5, 0.5) } });
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.status, "failed");
  assert.equal(result.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; the nearest is 14.0 away at x=14 y=64 z=0: walk within ${TEMPT_RANGE} blocks of it, then call again; 3 stand within ${TEMPT_RANGE} blocks of x=-31 y=64 z=0`);
  assert.equal(f.legs.length, 0);
  assert.equal(result.status, "failed");
  assert.deepEqual(result.group, { size: 3, at: { x: -31, y: 64, z: 0 } }, "the receipt names the group's cell and its size (B10, s7 S1)");
});

test("none near, a group at the nearest cow: the text says the cow stands with two others and names no second cell", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(-12.5, 0.5), [COW_B]: cowAt(-12.5, 2.5), [COW_C]: cowAt(-13.5, 0.5) } });
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; the nearest is 13.0 away at x=-13 y=64 z=0, 3 standing within ${TEMPT_RANGE} blocks of it: walk within ${TEMPT_RANGE} blocks of it, then call again`);
  // The herd stands at the nearest's own cell: the receipt's group is that cell and its size (B10, s7 S1).
  assert.equal(result.status, "failed");
  assert.deepEqual(result.group, { size: 3, at: { x: -13, y: 64, z: 0 } });
});

test("none near, protected cows are no group: the text is today's when the only pair is inside a protected area", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(14.5), [COW_B]: cowAt(-30.5, 0.5), [COW_C]: cowAt(-30.5, 2.5), [COW_D]: cowAt(-31.5, 0.5) } });
  setProtectedRegionsProvider(f.harness.bot, () => [{ regionId: 1, dimension: f.harness.bot.game.dimension, min: { x: -34, y: 60, z: -2 }, max: { x: -28, y: 70, z: 5 }, owner: "me", label: "pen" }]);
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; the nearest is 14.0 away at x=14 y=64 z=0: walk within ${TEMPT_RANGE} blocks of it, then call again`);
  assert.equal(result.status, "failed");
  assert.equal(result.group, null, "protected cows form no group (B10, s7 S1)");
});

test("none near, two cows 10.0 apart are a group and 10.1 apart are not", async () => {
  {
    using near = lead({ entities: { [COW_A]: cowAt(14.5), [COW_B]: cowAt(-20.5, 0.5), [COW_C]: cowAt(-30.5, 0.5) } });
    const pair = await near.run({ animal: "cow", to: TO });
    assert.equal(pair.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; the nearest is 14.0 away at x=14 y=64 z=0: walk within ${TEMPT_RANGE} blocks of it, then call again; 2 stand within ${TEMPT_RANGE} blocks of x=-21 y=64 z=0`);
  }
  {
    using apart = lead({ entities: { [COW_A]: cowAt(14.5), [COW_B]: cowAt(-20.5, 0.5), [COW_C]: cowAt(-30.6, 0.5) } });
    const alone = await apart.run({ animal: "cow", to: TO });
    assert.equal(alone.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; the nearest is 14.0 away at x=14 y=64 z=0: walk within ${TEMPT_RANGE} blocks of it, then call again`);
  }
});

test("none near, two cows exactly TEMPT_RANGE apart are a group: the range is inclusive", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(14.5), [COW_B]: cowAt(-20.5, 0.5), [COW_C]: cowAt(-30.55, 0.5) } });
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; the nearest is 14.0 away at x=14 y=64 z=0: walk within ${TEMPT_RANGE} blocks of it, then call again; 2 stand within ${TEMPT_RANGE} blocks of x=-21 y=64 z=0`);
});

test("none near, two groups of two: the text names the one nearer the bot, though the farther one is met first", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(14.5), [COW_B]: cowAt(-40.5, 0.5), [COW_C]: cowAt(-40.5, 2.5), [COW_D]: cowAt(-20.5, 0.5), [COW_E]: cowAt(-20.5, 2.5) } });
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; the nearest is 14.0 away at x=14 y=64 z=0: walk within ${TEMPT_RANGE} blocks of it, then call again; 2 stand within ${TEMPT_RANGE} blocks of x=-21 y=64 z=0`);
});

test("none near, a group of three farther off beats a group of two nearer: the size counts before the distance", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(14.5), [COW_B]: cowAt(-20.5, 0.5), [COW_C]: cowAt(-20.5, 2.5), [COW_D]: cowAt(-40.5, 0.5), [COW_E]: cowAt(-40.5, 2.5), [COW_F]: cowAt(-41.5, 0.5) } });
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; the nearest is 14.0 away at x=14 y=64 z=0: walk within ${TEMPT_RANGE} blocks of it, then call again; 3 stand within ${TEMPT_RANGE} blocks of x=-41 y=64 z=0`);
});

test("none near, a protected cow in range is counted before the group clause", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(14.5), [COW_B]: cowAt(-30.5, 0.5), [COW_C]: cowAt(-30.5, 2.5), [COW_D]: cowAt(-31.5, 0.5), [COW_E]: cowAt(-5.5, 0.5) } });
  setProtectedRegionsProvider(f.harness.bot, () => [{ regionId: 2, dimension: f.harness.bot.game.dimension, min: { x: -7, y: 60, z: -2 }, max: { x: -4, y: 70, z: 3 }, owner: "me", label: "pen" }]);
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; the nearest is 14.0 away at x=14 y=64 z=0: walk within ${TEMPT_RANGE} blocks of it, then call again (1 inside protected areas); 3 stand within ${TEMPT_RANGE} blocks of x=-31 y=64 z=0`);
});

test("a cow at TEMPT_RANGE is a follower, one just past it is not", async () => {
  using f = lead({ position: new Vec3(0, 64, 0), entities: { [COW_A]: cowAt(-TEMPT_RANGE, 0), [COW_B]: cowAt(-TEMPT_RANGE - 0.01, 0) } });
  // The bot walks to the cell beside it, towards the cows: the follower at the range's edge is never farther than it was.
  const result = await f.run({ animal: "cow", to: { x: -1, y: 64, z: -1 } });
  assert.equal(result.status, "succeeded");
  assert.equal(result.followed, 1, "only the cow within the range was counted");
});

test("an animal of another kind is no follower", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(-1.5), [COW_C]: { name: "pig", position: new Vec3(-1.5, 64, 2.5) } } });
  const result = await f.run({ animal: "cow", to: { x: 3, y: 64, z: 0 } });
  assert.equal(result.followed, 1);
});

test("an animal inside a protected region is not led; when only those are near the text counts them", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(-1.5), [COW_B]: cowAt(-1.5, 2.5) } });
  setProtectedRegionsProvider(f.harness.bot, () => [{ regionId: 1, dimension: f.harness.bot.game.dimension, min: { x: -3, y: 60, z: 2 }, max: { x: 0, y: 70, z: 4 }, owner: "me", label: "pen" }]);
  const some = await f.run({ animal: "cow", to: { x: 3, y: 64, z: 0 } });
  assert.equal(some.followed, 1, "the penned cow is not counted (the game's cow still comes for the food: only the call's count and the receipt change)");
  setProtectedRegionsProvider(f.harness.bot, () => [{ regionId: 1, dimension: f.harness.bot.game.dimension, min: { x: -3, y: 60, z: -3 }, max: { x: 0, y: 70, z: 4 }, owner: "me", label: "pen" }]);
  const none = await f.run({ animal: "cow", to: { x: 3, y: 64, z: 0 } });
  assert.equal(none.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; none loaded (2 inside protected areas)`);
});

test("a cow on the bot's own home plot is led (the plot is free ground for its animals)", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(-1.5) } });
  const { bot } = f.harness;
  setProtectedRegionsProvider(bot, () => [{
    regionId: 1, dimension: bot.game.dimension, min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 74, z: 10 }, owner: bot.username, label: "home",
    plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } }, landId: null,
  }]);
  const result = await f.run({ animal: "cow", to: { x: 3, y: 64, z: 0 } });
  assert.equal(result.followed, 1);
});

test("food named by the call is the one held; the first carried food of the tag otherwise", async () => {
  using f = lead({ carried: { wheat: 2, dirt: 1 }, entities: { [COW_A]: cowAt(-1.5) } });
  const result = await f.run({ animal: "cow", to: { x: 3, y: 64, z: 0 }, food: "wheat" });
  assert.equal(result.food, "wheat");
  assert.equal(f.harness.bot.heldItem?.name, "wheat");
});

test("the food leaving the inventory mid-walk ends the call with the text and the receipt", async () => {
  using f = lead();
  f.routes.set(0, async () => {
    for (const item of f.harness.bot.inventory.items()) if (item.name === "wheat") f.harness.inventory.tossStack(item);
    here(f).set(5.5, 64, 0.5);
    return { status: "completed", elapsedMs: 0 };
  });
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.status, "failed");
  assert.match(result.error, /^\[LEAD_NO_FOOD\] the wheat left your inventory; 2 following, 0 lost/u);
});

for (const [what, leg, reason, goal] of [["a route that stops", 1, "no path", "x=10 y=64 z=0"], ["a death during a leg", 0, "bot died", "x=5 y=64 z=0"]] as const) {
  test(`${what}: the call ends with the route's reason and the receipt`, async () => {
    using f = lead();
    f.routes.set(leg, async () => ({ status: "stopped", reason, elapsedMs: 0 }));
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "failed");
    assert.equal(result.error, `[LEAD_UNREACHABLE] could not walk to ${goal}: ${reason}; 2 following, 0 lost`);
  });
}

// ---- the detour limit -----------------------------------------------------------------------------------------------------------------------

// The 2x rule is measured once on the whole route read before the first leg: its boundary rows are in `lead-route.test.ts`.

test("a refused detour ends the call with the admission's own text", async () => {
  using f = lead();
  const refusal = "[LEAD_DETOUR] the way to x=5 y=64 z=0 is 14.0 blocks round; the animals cannot follow so far";
  // The navigation ends a refused route with `route_refused: <the admission's text>` (`navigate.ts` `describeFailure`, pinned by `navigate.test.ts:359`).
  f.routes.set(0, async () => ({ status: "stopped", reason: `route_refused: ${refusal}`, routeRefused: true, elapsedMs: 0 }));
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.status, "failed");
  assert.equal(result.error, refusal, "the admission's words without the navigation's prefix");
});
