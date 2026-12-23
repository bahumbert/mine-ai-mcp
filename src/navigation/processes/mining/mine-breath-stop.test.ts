// A mining run whose dives end out of reach: it gives up one target, and at the second such dive it ends.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import type { NavigationResult } from "../../index.js";
import { mine, type MineRequest } from "./mine-process.js";

const OUT_OF_BREATH = "Dive cannot make progress within one breath: the goal lies farther under water than one breath reaches from here";
/** What the run says when it ends: the dive's reason and what to do instead (the reason alone was asked again, 20 of 20). */
const RUN_ENDED = `${OUT_OF_BREATH}. The same collection here ends the same way: explore over land to another place, then collect there.`;
/** Ten stone blocks far from the bot: only a route gets to them. */
const STONES = Array.from({ length: 10 }, (_, index) => new Vec3(10 + index, 64, 0));
const OUT_OF_BREATH_STOP: NavigationResult = { status: "stopped", reason: OUT_OF_BREATH, elapsedMs: 0, oneBreath: true };

/** A mining run over the ten stones whose every route ends out of breath; `between` changes the world on a given route. */
async function mineOutOfBreath(between: (route: number, scene: ReturnType<typeof createFakeBot>) => void = () => {}) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const cells = Object.fromEntries(STONES.map((stone) => [`${stone.x},${stone.y},${stone.z}`, "stone"]));
  const scene = createFakeBot({ clock, cells, groundY: null, position: new Vec3(0, 64, 0) });
  Object.assign(scene.bot.entity, { onGround: true });
  let routes = 0;
  let targets = 0;
  const targetCounts: number[] = [];
  const request: MineRequest = {
    matches: (block) => block.name === "stone",
    canMine: () => ({ kind: "mineable", routeMayBreak: true }),
    matchingStateIds: new Set([scene.bot.registry.blocksByName.stone!.defaultState!]),
    collects: () => true,
    isSatisfied: () => false,
    observedInventoryGain: () => 0,
    movements: {} as MineRequest["movements"],
    castSearchRadius: 64,
    explore: false,
    maximumBreaks: 4,
    onTargets: (found) => { targets = found.length; },
    route: async () => {
      routes += 1;
      targetCounts.push(targets);
      between(routes, scene);
      return OUT_OF_BREATH_STOP;
    },
    breakInPlace: async () => ({ status: "broken" }),
    placeInto: async () => ({ kind: "failed", error: "the fake bot places nothing" }),
    cast: null,
  };
  const added = listenersAddedSince(scene.bot);
  const result = await clock.settle(mine(scene.bot, request), 60_000);
  assert.equal(added("physicsTick"), 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
  return { result, routes, targetCounts };
}

// The target list also changes between the two routes: that does not spare the second.
test("the second out-of-breath route with nothing broken between ends the run with the dive's reason", async () => {
  const { result, routes, targetCounts } = await mineOutOfBreath((route, scene) => {
    if (route === 2) scene.world.setCell(new Vec3(20, 64, 0), "stone");
  });
  assert.equal(routes, 2);
  assert.deepEqual(targetCounts, [10, 9], "the first gave up one target");
  assert.equal(result.status, "stopped");
  assert.equal(result.reason, RUN_ENDED);
});

test("a block broken between two out-of-breath routes lets the run go on", async () => {
  const { result, routes } = await mineOutOfBreath((route, scene) => {
    if (route === 2) scene.world.setCell(STONES[9]!, "air");
  });
  assert.equal(routes, 3);
  assert.equal(result.broken.length, 1);
  assert.equal(result.reason, RUN_ENDED);
});

test("an out-of-breath route that broke a block gives up no other target", async () => {
  const { result, routes, targetCounts } = await mineOutOfBreath((route, scene) => {
    if (route === 1) scene.world.setCell(STONES[9]!, "air");
  });
  assert.equal(routes, 2);
  assert.deepEqual(targetCounts, [10, 9], "only the broken block left the targets");
  assert.equal(result.broken.length, 1);
  assert.equal(result.reason, RUN_ENDED);
});
