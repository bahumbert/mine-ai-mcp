// A dive whose goal lies past one breath ends: breathing stops at one place are counted across the whole dive.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../test-support/fake-bot/index.js";
import { botEyesInWater } from "../world/eyes-in-water.js";
import { Diving } from "./diving.js";
import { exactBlockGoal } from "./goals/index.js";
import { MineflayerWorldView } from "./mineflayer/world.js";
import { createMovementPolicy } from "./movements/policy.js";
import type { Navigate, NavigationResult } from "./navigate.js";

const OUT_OF_BREATH = "Dive cannot make progress within one breath: the goal lies farther under water than one breath reaches from here";
/** Where a return to air leaves the feet: the eyes out of a column whose top water cell is y 62. */
const SURFACE_FEET = 62.6;
const RATES = [20, 10] as const;
/** The events a dive listens to. */
const DIVE_EVENTS = ["physicsTick", "death", "respawn", "chunkColumnLoad", "chunkColumnUnload"] as const;

/** One leg of the dive route: a breathing stop at this cell, or the arrival at the goal. */
type Leg = { readonly x: number; readonly y: number; readonly z?: number } | "arrival";

/** Water over stone (floor y 50, surface feet y 63), nine by five blocks, the bot in it with full air. */
function sea(ticksPerSecond: number) {
  const cells: Record<string, string> = {};
  for (let x = 0; x <= 8; x++) for (let z = 0; z <= 4; z++) for (let y = 50; y <= 62; y++) cells[`${x},${y},${z}`] = y === 50 ? "stone" : "water";
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const harness = createFakeBot({ clock, cells, groundY: null, position: new Vec3(0.5, 61, 0.5), server: { ticksPerSecond } });
  const { bot, breath } = harness;
  Object.assign(bot.entity, { onGround: false });
  breath.setAirSupply(300);
  const states: string[] = [];
  const diving = new Diving(bot, new MineflayerWorldView(bot), (state) => states.push(state));
  // Taken after the world view: its own listeners last as long as the bot, not as long as a dive.
  const left = listenersAddedSince(bot);
  let dives = 0;
  /**
   * The route the dive drives: a leg that is a return to air surfaces the body; any other takes the next of `legs`, the
   * body left under water with little air (the dive's own tick then asks for the breathing stop). Past the list: arrival.
   */
  const route = (legs: readonly Leg[], onStop: () => void = () => {}): Navigate => async (request) => {
    if (request.movements.dive?.toAir) {
      bot.entity.position.set(bot.entity.position.x, SURFACE_FEET, bot.entity.position.z);
      bot.emit("physicsTick");
      return { status: "completed", elapsedMs: 0 };
    }
    const leg = legs[dives++] ?? "arrival";
    if (leg === "arrival") return { status: "completed", elapsedMs: 0 };
    onStop();
    bot.entity.position.set(leg.x + 0.5, leg.y, (leg.z ?? 0) + 0.5);
    breath.setAirSupply(60);
    bot.emit("physicsTick");
    assert.equal(request.stopSignal?.aborted, true, "the dive asks for the breathing stop");
    return { status: "stopped", reason: String(request.stopSignal?.reason), elapsedMs: 0 };
  };
  const run = (navigate: Navigate, goal = { x: 0, y: 51, z: 0 }): Promise<NavigationResult> =>
    clock.settle(diving.run({ movements: createMovementPolicy(), goal: exactBlockGoal(goal) }, navigate), 120_000);
  return { bot, clock, diving, states, route, run, left, dives: () => dives, [Symbol.dispose]: () => timers[Symbol.dispose]() };
}

/** Nothing of a finished dive is left: no session, listener or timer. */
function assertNothingLeft(scene: ReturnType<typeof sea>): void {
  assert.equal(scene.diving.active, false);
  for (const event of DIVE_EVENTS) assert.equal(scene.left(event), 0, event);
  assert.equal(scene.clock.pendingGlobalTimers(), 0);
}

// Run 5 (2026-12-22): surface y 63, stops at y 58.4 to 59.7, a dive every 19 s until the collection stalled.
const ENDS_AT_THIRD_STOP: readonly { readonly name: string; readonly legs: readonly Leg[] }[] = [
  { name: "breathing stops one block apart in depth", legs: [{ x: 0, y: 59 }, { x: 0, y: 58 }, { x: 0, y: 59 }] },
  { name: "a dive that gains one block a breath", legs: [{ x: 0, y: 58 }, { x: 1, y: 58 }, { x: 2, y: 58 }] },
];

const GOES_ON: readonly { readonly name: string; readonly legs: readonly Leg[]; readonly work?: true }[] = [
  { name: "gaining two blocks along x a breath", legs: [{ x: 0, y: 58 }, { x: 2, y: 58 }, { x: 4, y: 58 }, { x: 6, y: 58 }] },
  { name: "gaining two blocks of depth a breath", legs: [{ x: 0, y: 58 }, { x: 0, y: 56 }, { x: 0, y: 54 }, { x: 0, y: 52 }] },
  { name: "gaining two blocks along z a breath", legs: [{ x: 0, y: 58, z: 0 }, { x: 0, y: 58, z: 2 }, { x: 0, y: 58, z: 4 }] },
  { name: "with one repeat, progress and one repeat", legs: [{ x: 0, y: 58 }, { x: 0, y: 58 }, { x: 3, y: 58 }, { x: 3, y: 58 }] },
  { name: "with work done between stops at one place", legs: Array<Leg>(5).fill({ x: 0, y: 58 }), work: true },
];

for (const rate of RATES) {
  for (const { name, legs } of ENDS_AT_THIRD_STOP) {
    test(`${name} ends the dive at the third stop, and the next route runs, at ${rate} tps`, async () => {
      using scene = sea(rate);
      const result = await scene.run(scene.route(legs));
      assert.equal(result.status, "stopped");
      if (result.status !== "stopped") return;
      assert.equal(result.reason, OUT_OF_BREATH);
      assert.equal(result.oneBreath, true);
      assert.equal(scene.dives(), 3);
      assert.deepEqual(scene.states, ["breathing", "resumed", "breathing", "resumed", "released"]);
      assert.equal(botEyesInWater(scene.bot), false, "swum back to air");
      assertNothingLeft(scene);
      const next = await scene.run(scene.route([]), { x: 0, y: 63, z: 0 });
      assert.equal(next.status, "completed");
      assertNothingLeft(scene);
    });
  }

  for (const { name, legs, work } of GOES_ON) {
    test(`a dive ${name} goes on to its goal, at ${rate} tps`, async () => {
      using scene = sea(rate);
      const result = await scene.run(scene.route(legs, () => { if (work) scene.diving.workCompleted(); }));
      assert.equal(result.status, "completed");
      assert.equal(scene.dives(), legs.length + 1);
      assertNothingLeft(scene);
    });
  }
}
