// A dive whose goal lies past one breath ends: breathing stops at one place are counted across the whole dive, and the
// dive's last return to air ends the body with its head out of the water.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../test-support/fake-bot/index.js";
import { movementStep, observation } from "../test-support/navigation.js";
import { botEyesInWater } from "../world/eyes-in-water.js";
import { Diving } from "./diving.js";
import { exactBlockGoal } from "./goals/index.js";
import { MineflayerWorldView } from "./mineflayer/world.js";
import { createMovementPolicy } from "./movements/policy.js";
import type { Navigate, NavigationResult } from "./navigate.js";

type NavigateRequest = Parameters<Navigate>[0];

const OUT_OF_BREATH = "Dive cannot make progress within one breath: the goal lies farther under water than one breath reaches from here";
const RETURN_DIED = "died during the return to air";
const FULL_AIR = 300;
const RATES = [20, 10] as const;
/** The events a dive listens to. */
const DIVE_EVENTS = ["physicsTick", "death", "respawn", "chunkColumnLoad", "chunkColumnUnload"] as const;

/**
 * One leg of the dive route: a breathing stop at this cell (the body sinks there with the air left), a route that fails
 * there with full air, a committed swim first, or the arrival at the goal.
 */
type Leg = { readonly x: number; readonly y: number; readonly z?: number; readonly fails?: true; readonly commits?: true } | "arrival";

/** What the route does besides its legs. The return hooks count the returns to air from 1; the swim back is one too. */
interface RouteScript {
  readonly legs: readonly Leg[];
  /** Before a breathing stop's leg: work the mining process did between stops. */
  readonly beforeStop?: (() => void) | undefined;
  /** At each tick of a return to air, after the body has moved up. */
  readonly onReturnTick?: ((returnNo: number, tick: number) => void) | undefined;
  /** When a return to air has reached the surface. */
  readonly onReturned?: ((returnNo: number) => void) | undefined;
  /** This return to air finds no way instead of going up. */
  readonly failReturn?: number | undefined;
}

/**
 * Water over stone (floor y 50, surface feet y 63), nine by five blocks, the bot in it with full air, its feet at
 * `startY` (61 is eyes under water; 61.3 is eyes just out, the surface at feet 61.27).
 */
function sea(ticksPerSecond: number, startY = 61) {
  const cells: Record<string, string> = {};
  for (let x = 0; x <= 8; x++) for (let z = 0; z <= 4; z++) for (let y = 50; y <= 62; y++) cells[`${x},${y},${z}`] = y === 50 ? "stone" : "water";
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const harness = createFakeBot({ clock, cells, groundY: null, position: new Vec3(0.5, startY, 0.5), server: { ticksPerSecond } });
  const { bot, breath } = harness;
  Object.assign(bot.entity, { onGround: false });
  breath.setAirSupply(FULL_AIR);
  const world = new MineflayerWorldView(bot);
  const states: string[] = [];
  const diving = new Diving(bot, world, (state) => states.push(state));
  // Taken after the world view: its own listeners last as long as the bot, not as long as a dive.
  const left = listenersAddedSince(bot);
  let dives = 0;
  let returns = 0;

  /** One physics tick of a vertical move: 0.1 block towards `y`, or onto `y` when that is nearer; the tick is emitted. */
  const tickMove = (y: number) => {
    const { position } = bot.entity;
    const gap = y - position.y;
    position.y = Math.abs(gap) <= 0.1 + 1e-9 ? y : Math.round((position.y + Math.sign(gap) * 0.1) * 10) / 10;
    bot.emit("physicsTick");
  };

  /** A return to air: the body rises 0.1 a tick until the goal is met by its floored feet, then the route completes. */
  const returnToAir = async (request: NavigateRequest, script: RouteScript, returnNo: number): Promise<NavigationResult> => {
    if (script.failReturn === returnNo) return { status: "stopped", reason: "no path", routeFailed: true, elapsedMs: 0 };
    const resolved = request.goal.resolve(observation());
    const surfaced = () => resolved.kind === "active" && resolved.isSatisfied(
      { feet: bot.entity.position.floored(), remainingScaffolds: 0, overlayId: "" }, world);
    for (let tick = 1; ; tick++) {
      if (request.signal?.aborted) throw request.signal.reason;
      if (request.stopSignal?.aborted) return { status: "stopped", reason: String(request.stopSignal.reason), elapsedMs: 0 };
      if (surfaced()) break;
      tickMove(bot.entity.position.y + 1);
      script.onReturnTick?.(returnNo, tick);
    }
    script.onReturned?.(returnNo);
    return { status: "completed", elapsedMs: 0 };
  };

  /**
   * The route the dive drives: a return to air rises; any other takes the next of `legs`. A breathing stop's leg sinks
   * the body from where it is with the air full, then sets the air to 60 so the dive's own tick asks for the stop.
   */
  const route = (script: RouteScript): Navigate => async (request) => {
    if (request.movements.dive?.toAir) return returnToAir(request, script, ++returns);
    const leg = script.legs[dives++] ?? "arrival";
    if (leg === "arrival") return { status: "completed", elapsedMs: 0 };
    script.beforeStop?.();
    if (leg.commits) diving.committed({ steps: [movementStep("swim", { x: 4, y: 60, z: 0 }, { x: 5, y: 60, z: 0 })] });
    bot.entity.position.set(leg.x + 0.5, bot.entity.position.y, (leg.z ?? 0) + 0.5);
    while (bot.entity.position.y !== leg.y) tickMove(leg.y);
    if (leg.fails) return { status: "stopped", reason: "no path", routeFailed: true, elapsedMs: 0 };
    breath.setAirSupply(60);
    bot.emit("physicsTick");
    assert.equal(request.stopSignal?.aborted, true, "the dive asks for the breathing stop");
    return { status: "stopped", reason: String(request.stopSignal?.reason), elapsedMs: 0 };
  };

  const run = (script: RouteScript, options: { readonly signal?: AbortSignal; readonly stopSignal?: AbortSignal; readonly goal?: { x: number; y: number; z: number } } = {}) =>
    clock.settle(diving.run({ movements: createMovementPolicy(), goal: exactBlockGoal(options.goal ?? { x: 0, y: 51, z: 0 }),
      ...(options.signal && { signal: options.signal }), ...(options.stopSignal && { stopSignal: options.stopSignal }) }, route(script)), 120_000);
  return { bot, clock, diving, harness, states, run, left, dives: () => dives, [Symbol.dispose]: () => timers[Symbol.dispose]() };
}

type Scene = ReturnType<typeof sea>;

/** Nothing of a finished dive is left: no session, listener or timer. */
function assertNothingLeft(scene: Scene): void {
  assert.equal(scene.diving.active, false);
  for (const event of DIVE_EVENTS) assert.equal(scene.left(event), 0, event);
  assert.equal(scene.clock.pendingGlobalTimers(), 0);
}

// Run 5 (2026-12-22): surface y 63, stops at y 58.4 to 59.7, a dive every 19 s until the collection stalled.
const ENDS_AT_THIRD_STOP: readonly { readonly name: string; readonly legs: readonly Leg[] }[] = [
  { name: "breathing stops one block apart in depth", legs: [{ x: 0, y: 59 }, { x: 0, y: 58 }, { x: 0, y: 59 }] },
  { name: "a dive that gains one block a breath", legs: [{ x: 0, y: 58 }, { x: 1, y: 58 }, { x: 2, y: 58 }] },
];
/** The third stop of the two cases above: the dive's last breath, from which the head must end out of the water. */
const THIRD_STOP_LEGS: readonly Leg[] = [{ x: 0, y: 59 }, { x: 0, y: 58 }, { x: 0, y: 59 }];

const GOES_ON: readonly { readonly name: string; readonly legs: readonly Leg[]; readonly work?: true }[] = [
  { name: "gaining two blocks along x a breath", legs: [{ x: 0, y: 58 }, { x: 2, y: 58 }, { x: 4, y: 58 }, { x: 6, y: 58 }] },
  { name: "gaining two blocks of depth a breath", legs: [{ x: 0, y: 58 }, { x: 0, y: 56 }, { x: 0, y: 54 }, { x: 0, y: 52 }] },
  { name: "gaining two blocks along z a breath", legs: [{ x: 0, y: 58, z: 0 }, { x: 0, y: 58, z: 2 }, { x: 0, y: 58, z: 4 }] },
  { name: "with one repeat, progress and one repeat", legs: [{ x: 0, y: 58 }, { x: 0, y: 58 }, { x: 3, y: 58 }, { x: 3, y: 58 }] },
  { name: "with work done between stops at one place", legs: Array<Leg>(5).fill({ x: 0, y: 58 }), work: true },
];

/**
 * A route that fails under water after its breathing stops: the head must end out. `startY` is where the body starts,
 * `eyesOut` whether its eyes start out of the water (the premise of each row).
 */
const HEAD_OUT: readonly { readonly name: string; readonly startY: number; readonly eyesOut: boolean; readonly legs: readonly Leg[] }[] = [
  { name: "a route that fails after a breathing stop ends with the head out of water", startY: 61, eyesOut: false,
    legs: [{ x: 0, y: 58 }, { x: 0, y: 58, fails: true }] },
  { name: "a body that floats with its eyes just out swims back to where a standing body breathes", startY: 61.3, eyesOut: true,
    legs: [{ x: 0, y: 58, fails: true, commits: true }] },
];

/**
 * The exits of the last breathing stop. `return`: fired at the first tick of the third return to air; `wait`: at the first
 * physics tick after the third return reached the surface, in the wait for full air (air below 300 then).
 */
const EXITS: readonly {
  readonly name: string;
  readonly phase: "return" | "wait";
  readonly fire: (scene: Scene, stopRequest: AbortController, runCancel: AbortController) => void;
  readonly answer: { readonly reason: string } | { readonly rejects: string };
}[] = [
  { name: "a cancel", phase: "return", fire: (scene) => scene.diving.cancel("taken over"), answer: { reason: "taken over" } },
  { name: "a cancel", phase: "wait", fire: (scene) => scene.diving.cancel("taken over"), answer: { reason: "taken over" } },
  { name: "the request's stop", phase: "return", fire: (_scene, stopRequest) => stopRequest.abort("request stopped"),
    answer: { reason: "request stopped" } },
  { name: "the request's stop", phase: "wait", fire: (_scene, stopRequest) => stopRequest.abort("request stopped"),
    answer: { reason: "Request stopped while breathing" } },
  { name: "the run's signal", phase: "return", fire: (_scene, _stop, runCancel) => runCancel.abort(new Error("run cancelled")),
    answer: { rejects: "run cancelled" } },
  { name: "the run's signal", phase: "wait", fire: (_scene, _stop, runCancel) => runCancel.abort(new Error("run cancelled")),
    answer: { rejects: "run cancelled" } },
  { name: "a death", phase: "return", fire: (scene) => scene.bot.emit("death"), answer: { reason: RETURN_DIED } },
];

for (const rate of RATES) {
  for (const { name, legs } of ENDS_AT_THIRD_STOP) {
    test(`${name} ends the dive at the third stop, after its breath, and the next route runs, at ${rate} tps`, async () => {
      using scene = sea(rate);
      const result = await scene.run({ legs });
      assert.equal(result.status, "stopped");
      if (result.status !== "stopped") return;
      assert.equal(result.reason, OUT_OF_BREATH);
      assert.equal(result.oneBreath, true);
      assert.equal(scene.dives(), 3);
      assert.deepEqual(scene.states, ["breathing", "resumed", "breathing", "resumed", "breathing", "resumed", "released"]);
      assert.equal(scene.harness.breath.airSupply, FULL_AIR, "the last breath was full");
      assert.equal(botEyesInWater(scene.bot), false, "swum back to air");
      assertNothingLeft(scene);
      const next = await scene.run({ legs: [] }, { goal: { x: 0, y: 63, z: 0 } });
      assert.equal(next.status, "completed");
      assertNothingLeft(scene);
    });
  }

  for (const { name, legs, work } of GOES_ON) {
    test(`a dive ${name} goes on to its goal, at ${rate} tps`, async () => {
      using scene = sea(rate);
      const result = await scene.run({ legs, ...(work && { beforeStop: () => scene.diving.workCompleted() }) });
      assert.equal(result.status, "completed");
      assert.equal(scene.dives(), legs.length + 1);
      assertNothingLeft(scene);
    });
  }

  for (const { name, startY, eyesOut, legs } of HEAD_OUT) {
    test(`${name}, at ${rate} tps`, async () => {
      using scene = sea(rate, startY);
      assert.equal(botEyesInWater(scene.bot), !eyesOut, "the premise: where the eyes start");
      const result = await scene.run({ legs });
      assert.equal(result.status, "stopped");
      if (result.status !== "stopped") return;
      assert.equal(result.routeFailed, true);
      assert.equal(botEyesInWater(scene.bot), false, "the head is out");
      assertNothingLeft(scene);
    });
  }

  for (const { name, phase, fire, answer } of EXITS) {
    test(`${name} in the ${phase} of the last breathing stop ends the dive with its own answer, at ${rate} tps`, async () => {
      using scene = sea(rate);
      const stopRequest = new AbortController();
      const runCancel = new AbortController();
      const onReturnTick = phase === "return"
        ? (returnNo: number, tick: number) => { if (returnNo === 3 && tick === 1) fire(scene, stopRequest, runCancel); }
        : undefined;
      const onReturned = phase === "wait"
        ? (returnNo: number) => { if (returnNo === 3) scene.bot.once("physicsTick", () => fire(scene, stopRequest, runCancel)); }
        : undefined;
      const pending = scene.run({ legs: THIRD_STOP_LEGS, onReturnTick, onReturned },
        { signal: runCancel.signal, stopSignal: stopRequest.signal });
      if ("rejects" in answer) {
        const error = await pending.then(() => null, (cause: unknown) => cause);
        assert.ok(error instanceof Error && error.message === answer.rejects, String(error));
      } else {
        const result = await pending;
        assert.equal(result.status, "stopped");
        if (result.status !== "stopped") return;
        assert.equal(result.reason, answer.reason);
        assert.equal(result.oneBreath, undefined);
      }
      assertNothingLeft(scene);
    });
  }

  test(`the last return to air that finds no way still ends the dive as one breath, at ${rate} tps`, async () => {
    using scene = sea(rate);
    const result = await scene.run({ legs: THIRD_STOP_LEGS, failReturn: 3 });
    assert.equal(result.status, "stopped");
    if (result.status !== "stopped") return;
    assert.equal(result.oneBreath, true);
    assert.ok(result.reason.startsWith(`${OUT_OF_BREATH}. `), result.reason);
    assert.ok(result.reason.includes("the swim back to air did not get there"), result.reason);
    assert.ok(!result.reason.includes("before trying this way again"), result.reason);
    assert.deepEqual(scene.states, ["breathing", "resumed", "breathing", "resumed", "breathing", "released"]);
    assert.equal(botEyesInWater(scene.bot), false, "the swim back, after the failed return, put the head out");
    assertNothingLeft(scene);
    const next = await scene.run({ legs: [] }, { goal: { x: 0, y: 63, z: 0 } });
    assert.equal(next.status, "completed");
    assertNothingLeft(scene);
  });

  test(`a server that stops at the last breathing stop ends the dive, at ${rate} tps`, async () => {
    using scene = sea(rate);
    const stops: { readonly clockMs: number; readonly age: number }[] = [];
    const result = await scene.run({ legs: THIRD_STOP_LEGS,
      onReturnTick: (returnNo, tick) => {
        if (returnNo !== 3 || tick !== 1) return;
        scene.harness.server.stop();
        stops.push({ clockMs: scene.clock.now(), age: scene.bot.time.age });
      } });
    assert.equal(result.status, "stopped");
    if (result.status !== "stopped") return;
    assert.equal(result.oneBreath, true);
    assert.ok(result.reason.startsWith(`${OUT_OF_BREATH}. `), result.reason);
    assert.ok(result.reason.includes("Full air was not observed"), result.reason);
    // The world age stood still while the wait ran, and the wait ended on its 15 s wall bound (below the 20 s stall bound).
    assert.equal(stops.length, 1);
    const stopped = stops[0]!;
    assert.equal(scene.bot.time.age, stopped.age, "world age still with the server stopped");
    const waitedMs = scene.clock.now() - stopped.clockMs;
    assert.ok(waitedMs >= 15_000 && waitedMs < 16_000, `the wait ran ${waitedMs} ms of fake time`);
    assertNothingLeft(scene);
  });
}
