/**
 * `lead_animals` legs on the planned route (plan 2026-12-20-ranching-r1-fixes-a2 task B1): a leg ends on a cell of the route the navigation plans, read through its route admission
 * before the walk (never a point of the straight line, which run 2's brings found inside a pen's box or in rock), the 2x detour limit is measured once on the whole route, the legs a
 * call may walk follow its length, and the call waits for its followers before the first leg. The route of the fake navigation is scripted per test (`lead-fixtures.test.ts`
 * `planner`: a stopgap that waits for the Mine Labs scenes `lead-into-pen-behind` and `lead-into-pen-rise`, which prove the real planner's route).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { PlannedStep } from "../../navigation/index.js";
import { legTarget, wayOf } from "./lead-animals.js";
import { FOLLOW_NEAR, LEAD_GOAL_RANGE, LEAD_LEG } from "./lead-constants.js";
import { COW_A, COW_B, RATES, TO, cellsAlong, cow, cowAt, here, lead, stepsThrough, type PlanRoute } from "./lead-fixtures.test.js";

const ORIGIN = { x: 0, y: 64, z: 0 };

// ---- the leg's cell, read from the planned steps ---------------------------------------------------------------------------------------------

/** The route of a straight walk east along z 0 from the cell x `from` to the cell x `to`, as the planner's steps of a block. */
const eastWay = (from: number, to: number) => {
  const steps = stepsThrough(cellsAlong([{ x: from, y: 64, z: 0 }, { x: to, y: 64, z: 0 }]));
  return wayOf({ x: from, y: 64, z: 0 }, steps, { x: to, y: 64, z: 0 });
};

test("a route of 5 blocks is one leg, 6 two: a leg ends on the step that ends LEAD_LEG blocks of route along", () => {
  assert.deepEqual(legTarget(eastWay(0, 5), { x: 5, y: 64, z: 0 }), { cell: { x: 5, y: 64, z: 0 }, last: true });
  assert.deepEqual(legTarget(eastWay(0, 6), { x: 6, y: 64, z: 0 }), { cell: { x: 5, y: 64, z: 0 }, last: false }, "6 blocks of route: the leg ends at the 5th block, the sixth is the last leg");
  assert.deepEqual(legTarget(eastWay(0, 12), { x: 12, y: 64, z: 0 }), { cell: { x: 5, y: 64, z: 0 }, last: false });
  assert.deepEqual(legTarget(eastWay(5, 12), { x: 12, y: 64, z: 0 }), { cell: { x: 10, y: 64, z: 0 }, last: false });
  assert.deepEqual(legTarget(eastWay(10, 12), { x: 12, y: 64, z: 0 }), { cell: { x: 12, y: 64, z: 0 }, last: true });
});

test("a leg is the cell of a planned step: never past LEAD_LEG blocks of route, the first step when it alone is longer", () => {
  const to = { x: 20, y: 64, z: 0 };
  // Four steps of a block, then a diagonal of 1.41: 5.41 blocks, so the leg ends on the fourth step (4 blocks), not past LEAD_LEG.
  const bend = stepsThrough([ORIGIN, { x: 1, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }, { x: 4, y: 64, z: 0 }, { x: 5, y: 64, z: 1 }]);
  assert.deepEqual(legTarget(wayOf(ORIGIN, bend, to), to), { cell: { x: 4, y: 64, z: 0 }, last: false });
  // One step of 12 blocks: the leg is that step's end (a leg always moves).
  const long = stepsThrough([ORIGIN, { x: 12, y: 64, z: 0 }]);
  assert.deepEqual(legTarget(wayOf(ORIGIN, long, to), to), { cell: { x: 12, y: 64, z: 0 }, last: false });
});

test("a plan that is only a segment counts the straight way left from its end: the whole route is never read shorter than it is", () => {
  const segment = stepsThrough(cellsAlong([ORIGIN, { x: 8, y: 64, z: 0 }]));
  // 8 blocks planned, the goal's range of 1 is the end's slack: 22 straight left from the end, 21 of them past the range.
  assert.equal(wayOf(ORIGIN, segment, { x: 30, y: 64, z: 0 }).blocks, 8 + 21);
  assert.equal(wayOf(ORIGIN, segment, { x: 8, y: 64, z: 0 }).blocks, 8, "a plan that ends at the goal adds nothing");
  assert.equal(wayOf(ORIGIN, segment, { x: 9, y: 64, z: 0 }).blocks, 8, "within the goal's range adds nothing");
});

// ---- the detour limit, on the whole route ----------------------------------------------------------------------------------------------------

/**
 * A route of 200 blocks east of the bot with an out-and-back of `side` blocks on the way (the planner's steps are a block each: 200 + 2 x `side` blocks): 1.99 times the straight
 * way at 99, 2.01 at 101 (constraint 3 of the task: the limit is measured on the whole route from the bot to the cell, once).
 */
const detourRoute = (side: number): PlanRoute => (from, to) => stepsThrough(cellsAlong([from, { x: from.x, y: from.y, z: from.z + side }, { x: to.x, y: to.y, z: from.z + side }, to]));
const FAR = { x: 200, y: 64, z: 0 };

for (const [side, admitted] of [[99, true], [101, false]] as const) {
  test(`a route ${admitted ? "1.99" : "2.01"} times the straight way is ${admitted ? "walked" : "refused with the text before the body moves"}`, async () => {
    using f = lead();
    f.planner.route = detourRoute(side);
    f.routes.set(0, async () => ({ status: "stopped", reason: "no path", elapsedMs: 0 }));
    const result = await f.run({ animal: "cow", to: FAR });
    if (admitted) {
      assert.equal(f.legs.length, 1, "the route was admitted: the first leg started");
      assert.match(result.error, /^\[LEAD_UNREACHABLE\] could not walk to /u);
      return;
    }
    assert.equal(f.legs.length, 0, "refused before any leg");
    assert.equal(result.status, "failed");
    assert.equal(result.error, "[LEAD_DETOUR] the way to x=200 y=64 z=0 is 402.0 blocks round; the animals cannot follow so far");
    assert.equal(here(f).x, 0.5, "the body did not move");
  });
}

test("the detour limit is measured once, on the whole route: a later leg whose rest of the route is long is not refused", async () => {
  using f = lead();
  // The first read is the whole way (12 straight, 12 of route: admitted). The reads after it are the rest of the way plus an out-and-back of 20 (2.9 times its straight way): the old per-leg
  // check refused such a leg, the one whole-route check reads only the first.
  let reads = 0;
  f.planner.route = (from, to) => {
    reads += 1;
    return reads === 1 ? stepsThrough(cellsAlong([from, to])) : stepsThrough(cellsAlong([from, { x: from.x, y: from.y, z: from.z + 10 }, { x: to.x, y: to.y, z: from.z + 10 }, to]));
  };
  f.routes.set(1, async () => ({ status: "stopped", reason: "no path", elapsedMs: 0 }));
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(f.legs.length, 2, "the second leg started");
  assert.match(result.error, /^\[LEAD_UNREACHABLE\]/u);
});

// ---- the legs follow the route ---------------------------------------------------------------------------------------------------------------

/** A wall across the way east at x 6 (z -5 to 5): the way round it goes through z 6. */
const WALL = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`6,64,${i - 5}`, "oak_fence"]));
const wallRoute: PlanRoute = (from, to) => {
  const crosses = (from.x < 6) !== (to.x < 6);
  return stepsThrough(cellsAlong(crosses ? [from, { x: 5, y: from.y, z: 6 }, { x: 7, y: from.y, z: 6 }, to] : [from, to]));
};
const cellsOf = (steps: readonly PlannedStep[]) => new Set(steps.flatMap((step) => [`${step.from.x},${step.from.y},${step.from.z}`, `${step.to.x},${step.to.y},${step.to.z}`]));

for (const tps of RATES) {
  test(`the plain lead to a point behind a wall: every leg ends on a cell of the planned route, round the wall, and the call succeeds at ${tps} tps`, async () => {
    using f = lead({ tps, cells: WALL });
    const planned = new Set<string>();
    f.planner.route = (from, to) => {
      const steps = wallRoute(from, to);
      for (const cell of cellsOf(steps)) planned.add(cell);
      return steps;
    };
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "succeeded", result.error);
    assert.ok(f.legs.length >= 4, `${f.legs.length} legs`);
    for (const leg of f.legs.slice(0, -1)) assert.ok(planned.has(`${Math.floor(leg.target.x)},${leg.target.y},${Math.floor(leg.target.z)}`), `leg to ${leg.target.x} ${leg.target.y} ${leg.target.z} is not on a planned route`);
    assert.ok(f.legs.some((leg) => leg.target.z >= 4), "a leg went round the wall");
    assert.ok(f.legs.every((leg) => !(Math.floor(leg.target.x) === 6 && Math.abs(Math.floor(leg.target.z)) <= 5)), "no leg ends in the wall");
  });
}

test("the legs a call may walk follow the route's length, not the straight way: a route round the wall needs more legs than the straight way's", async () => {
  using f = lead({ still: true, cells: WALL });
  f.planner.route = wallRoute;
  const result = await f.run({ animal: "cow", to: TO });
  const blocks = wayOf(ORIGIN, wallRoute(ORIGIN, TO), TO).blocks;
  // The bot stays where it is, so every leg reads the same route: legs of (LEAD_LEG - LEAD_GOAL_RANGE) blocks, and 2 more.
  assert.equal(f.legs.length, Math.ceil(blocks / (LEAD_LEG - LEAD_GOAL_RANGE)) + 2);
  assert.ok(f.legs.length > 5, "more than the 5 legs the straight 12 blocks allow");
  assert.match(result.error, /legs did not bring you there/u);
});

test("a plan with no step for a point 20 blocks away ends the call with the text and the receipt, no walk", async () => {
  using f = lead();
  f.planner.route = () => [];
  const result = await f.run({ animal: "cow", to: { x: 20, y: 64, z: 0 } });
  assert.equal(result.status, "failed");
  assert.equal(result.error, "[LEAD_UNREACHABLE] could not walk to x=20 y=64 z=0: the route has no step; 2 following, 0 lost");
  assert.equal(f.legs.length, 0);
});

test("the bot already at the point: no route is planned for a goal the body satisfies (navigation-run.ts:430), the call ends succeeded", async () => {
  using f = lead();
  f.planner.route = () => {
    throw new Error("a route was planned for a goal the body already satisfies");
  };
  const result = await f.run({ animal: "cow", to: { x: 0, y: 64, z: 0 } });
  assert.equal(result.status, "succeeded", result.error);
  assert.equal(result.followed, 2);
});

test("a cancel while the route is read ends the call with the receipt, the body free, nothing left", async () => {
  using f = lead();
  const cancel = new AbortController();
  const base = f.planner.route;
  f.planner.route = (from, to) => {
    cancel.abort(new Error("cancelled while planning"));
    return base(from, to);
  };
  const result = await f.run({ animal: "cow", to: TO }, cancel.signal);
  assert.equal(result.status, "cancelled");
  assert.match(result.error, /cancelled while planning; 2 following/u);
  assert.equal(f.legs.length, 0);
});

test("a rise: the leg ends on the step's own cell, not on the interpolated one that is in the ground", async () => {
  // The way east climbs a plateau of 1 block (x 3 to 9, standing at y 65 on stone at y 64) and comes down: the straight line stays at y 64, so the old leg point (5, 64, 0) is stone.
  const stone = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`${i + 3},64,0`, "stone"]));
  // The cows stand beside the way (z 3), so the stone of the plateau does not hold them. The fake's cows keep their height (`fake-bot-tempt.ts`: steps up and down are not
  // measured, a cow with no way to the bot stands), so they do not climb after the bot and the call ends all lost after its legs: the proof is where the legs end, not the receipt.
  // The real planner's proof is the scene `lead-into-pen-rise`.
  using f = lead({ cells: stone, entities: { [COW_A]: cowAt(-0.5, 3.5), [COW_B]: cowAt(1.5, 3.5) } });
  assert.equal(f.harness.bot.blockAt(new Vec3(5, 64, 0))?.boundingBox, "block", "the old point is stone");
  f.planner.route = (from, to) => stepsThrough(cellsAlong(from.x < 2 ? [from, { x: 2, y: 64, z: 0 }, { x: 2, y: 65, z: 0 }, { x: 9, y: 65, z: 0 }, to] : [from, { x: 9, y: 65, z: 0 }, to]));
  const result = await f.run({ animal: "cow", to: TO });
  assert.doesNotMatch(result.error, /LEAD_UNREACHABLE/u, "no leg ended in the stone");
  assert.ok(f.legs.length >= 2, `${f.legs.length} legs walked`);
  for (const leg of f.legs) {
    assert.equal(leg.target.y, 65, "each leg ends on the plateau, a cell of the route");
    assert.notEqual(f.harness.bot.blockAt(new Vec3(Math.floor(leg.target.x), 65, 0))?.boundingBox, "block");
  }
});

// ---- the wait before the first leg -----------------------------------------------------------------------------------------------------------

/** Run 2's geometry (Ayla, Sana) and the scene `lead-into-pen-behind`: the followers start 8 blocks off, and the way round the pen goes away from them. */
const FAR_COWS = { [COW_A]: cowAt(-7.5, 0.5), [COW_B]: cowAt(-7.5, 2.5) };

for (const tps of RATES) {
  const rate = `at ${tps} tps`;

  test(`cows 8 blocks behind come near before the first leg: it starts with both within FOLLOW_NEAR ${rate}`, async () => {
    // A first leg of 5 blocks from an 8-block gap puts them 13 off, past the 10.05 they are tempted from; at 10 tps the bot's client walks twice as far in a server tick, so they
    // were lost there (scene `lead-into-pen-behind` on the code before the wait: 13 of 15 red at 10 tps; the fake reproduces it).
    using f = lead({ tps, entities: FAR_COWS });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "succeeded", result.error);
    assert.deepEqual([result.followed, result.lost], [2, 0]);
    assert.ok(f.legs[0]!.startedBeside.every((gap) => gap <= FOLLOW_NEAR), `the first leg started with the cows ${f.legs[0]!.startedBeside.map((g) => g.toFixed(2))} behind`);
  });

  test(`a stopped server in the wait before the first leg ends the call with the stall text and no leg, and the same call succeeds once it runs again ${rate}`, async () => {
    using f = lead({ tps, entities: FAR_COWS });
    f.harness.server.stop();
    const stalled = await f.run({ animal: "cow", to: TO });
    assert.equal(stalled.status, "failed");
    assert.match(stalled.error, /^\[LEAD_SERVER_STALLED\] the server's clock stopped at x=0 y=64 z=0; 2 following; the server is lagging: wait a moment, then lead again$/u);
    assert.equal(f.legs.length, 0);
    f.harness.server.resume();
    const next = await f.run({ animal: "cow", to: TO });
    assert.deepEqual([next.status, next.followed, next.lost], ["succeeded", 2, 0]);
  });

  test(`every follower gone during the wait before the first leg ends [LEAD_ALL_LOST] where the bot stands, no leg ${rate}`, async () => {
    using f = lead({ tps, entities: FAR_COWS });
    setTimeout(() => {
      f.harness.entities.remove(COW_A);
      f.harness.entities.remove(COW_B);
    }, (5 * 1_000) / tps);
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.error, "[LEAD_ALL_LOST] the cow did not keep following; 2 lost. You are at x=0 y=64 z=0; no cow to lead is loaded near");
    assert.equal(f.legs.length, 0);
  });

  test(`the one follower moves to 14.5 blocks during the wait before the first leg: lost there, named as the nearest, no leg ${rate}`, async () => {
    using f = lead({ tps, entities: { [COW_A]: cowAt(-9.5, 0.5) } });
    setTimeout(() => {
      cow(f, COW_A).position.set(-14, 64, 0.5);
    }, (5 * 1_000) / tps);
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.error, "[LEAD_ALL_LOST] the cow did not keep following; 1 lost. You are at x=0 y=64 z=0; the nearest cow is 14.5 away at x=-14 y=64 z=0: walk up to it, then call again");
    assert.equal(f.legs.length, 0);
  });

  test(`a cancel in the wait before the first leg ends the call with the receipt and no leg, and the next call from there succeeds ${rate}`, async () => {
    using f = lead({ tps, entities: FAR_COWS });
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(new Error("cancelled before the first leg")), (5 * 1_000) / tps);
    const cancelled = await f.run({ animal: "cow", to: TO }, cancel.signal);
    assert.equal(cancelled.status, "cancelled");
    assert.match(cancelled.error, /cancelled before the first leg; 2 following/u);
    assert.equal(f.legs.length, 0);
    const next = await f.run({ animal: "cow", to: TO });
    assert.deepEqual([next.status, next.followed, next.lost], ["succeeded", 2, 0]);
  });
}
