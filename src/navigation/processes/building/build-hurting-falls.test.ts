// How far a build lets the body fall: a hurting fall is its last resort, and never leaves the body under its critical health.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { DEFAULT_COMBAT_POLICY } from "../../../survival/policy/combat/contract.js";
import { setCombatPolicyProvider } from "../../../survival/state/combat-policy.js";
import { cells } from "../../../test-support/build-cells.js";
import { fallingDig, walkToStance, type RecordedDig } from "../../../test-support/stance-walk.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import { DIG_CLEAR_BLOCK } from "../../../world/dig-clear.js";
import { createMovements, packKey } from "../../index.js";
import { build, BuildProgress, BuildTargeting, type BuildRequest } from "./build-process.js";
import { takeScaffoldDown } from "./scaffold-takedown.js";

/** The floor's top is y 64: a body on the block at `63 + fall` falls `fall` blocks once it is dug. */
const blockUp = (x: number, fall: number) => new Vec3(x, 63 + fall, 0);
const standUp = (x: number, fall: number) => new Vec3(x, 64 + fall, 0);

interface Scene {
  readonly feet: Vec3;
  /** The blocks asked to be air. */
  readonly dirt: readonly Vec3[];
  readonly stone?: readonly Vec3[];
  readonly health?: number;
  readonly ticksPerSecond?: number;
  /** Where a walk can end. */
  readonly stances?: readonly Vec3[];
  /** Run as each walk (one search for a stance) starts, with the number of digs done. */
  readonly onWalk?: (digs: number) => void;
}

/** A body that lands on the next block under the one it dug, and the walks counted. */
function scene({ feet, dirt, stone = [], health = 20, ticksPerSecond = 20, stances = [], onWalk }: Scene) {
  const world = structureWorld({ feet, server: { ticksPerSecond } });
  const { bot } = world;
  bot.health = health;
  for (const at of stone) world.put(at, "stone");
  for (const at of dirt) world.put(at, "dirt");
  const digs: RecordedDig[] = [];
  const dig = fallingDig(bot, world.physics.breakInPlace, digs);
  const walk = walkToStance(bot, stances);
  const walks = { count: 0 };
  const request: BuildRequest = {
    ...world.physics,
    movements: () => createMovements(bot),
    breakInPlace: async (options) => {
      const answer = await dig(options);
      const fell = digs.at(-1)!.underBody;
      while (fell && bot.entity.position.y > 64 && bot.blockAt(bot.entity.position.offset(0, -1, 0))?.boundingBox !== "block") bot.entity.position.y -= 1;
      return answer;
    },
    route: (options) => {
      walks.count += 1;
      onWalk?.(digs.length);
      return walk(options);
    },
    cells: cells(dirt.map((at) => [at.x, at.y, at.z]), DIG_CLEAR_BLOCK),
    removeWrongBlocks: true,
  };
  return { world, bot, request, digs, walks };
}

/** The take-down of `dirt` as the scaffold a finished build placed. */
async function takeDown({ bot, request }: ReturnType<typeof scene>, dirt: readonly Vec3[]) {
  const progress = new BuildProgress();
  for (const at of dirt) progress.scaffold.set(packKey(at.x, at.y, at.z), { position: at, stateId: bot.blockAt(at)!.stateId! });
  const finished = { ...request, cells: [] };
  return takeScaffoldDown(bot, finished, await build(bot, finished), progress);
}

for (const ticksPerSecond of [20, 10]) {
  for (const fall of [10, 16, 22]) {
    const bridge = [1, 2, 3, 4, 5].map((x) => blockUp(x, fall));
    const laid = () => scene({ feet: standUp(5, fall), dirt: bridge, stone: [blockUp(0, fall)], stances: [standUp(0, fall)], ticksPerSecond });

    test(`a bridge ${fall} up with its ledge at hand is taken down from the ledge, at ${ticksPerSecond} tps`, async () => {
      const at = laid();
      const down = await takeDown(at, bridge);
      assert.deepEqual(at.digs.filter((dig) => dig.underBody), [], "no dig drops the body");
      assert.deepEqual([...new Set(at.digs.map((dig) => dig.fromX))], [0]);
      assert.equal(down.scaffold.removed, 4, "what the ledge reaches comes down");
    });

    test(`a bridge ${fall} up asked to be air is never dug under the body with the ledge at hand, at ${ticksPerSecond} tps`, async () => {
      const reached = bridge.slice(0, 4);
      const at = scene({ feet: standUp(4, fall), dirt: reached, stone: [blockUp(0, fall)], stances: [standUp(0, fall)], ticksPerSecond });
      const built = await build(at.bot, at.request);
      assert.equal(built.status, "complete");
      assert.deepEqual(at.digs.filter((dig) => dig.underBody), [], "no dig drops the body");
    });
  }

  for (const [fall, left] of [[15, 0], [16, 4]] as const) {
    test(`a bridge ${fall} up with no ledge ${left === 0 ? "comes down, its last block under the body" : "stays whole: it is the way back"}, at ${ticksPerSecond} tps`, async () => {
      const bridge = [0, 1, 2, 3].map((x) => blockUp(x, fall));
      const at = scene({ feet: standUp(0, fall), dirt: bridge, ticksPerSecond });
      assert.equal((await takeDown(at, bridge)).scaffold.left.length, left);
      assert.deepEqual(at.digs.map((dig) => dig.underBody), left === 0 ? [false, false, false, true] : []);
    });
  }

  for (const [health, fall, dug] of [
    [20, 5, true], [20, 15, true], [20, 16, false], [20, 22, false],
    [10, 5, true], [10, 6, false], [8, 3, true], [8, 4, false], [3, 3, true], [3, 4, false],
  ] as const) {
    test(`the one block under the body ${fall} up at health ${health} is ${dug ? "dug" : "kept"}, at ${ticksPerSecond} tps`, async () => {
      const only = blockUp(0, fall);
      const alone = () => scene({ feet: standUp(0, fall), dirt: [only], health, stances: [standUp(0, fall)], ticksPerSecond });
      const cleared = alone();
      const built = await build(cleared.bot, cleared.request);
      assert.equal(built.status, dug ? "complete" : "stopped");
      assert.equal(cleared.digs.length, dug ? 1 : 0);
      const taken = alone();
      const down = await takeDown(taken, [only]);
      assert.equal(down.scaffold.left.length, dug ? 0 : 1, "the take-down keeps to the same bound");
      assert.equal(taken.digs.length, dug ? 1 : 0);
    });
  }
}

test("the bound follows the critical health of the bot's combat policy", async () => {
  for (const [fall, dug] of [[7, 1], [8, 0]] as const) {
    const at = scene({ feet: standUp(0, fall), dirt: [blockUp(0, fall)], health: 8 });
    setCombatPolicyProvider(at.bot, () => ({ ...DEFAULT_COMBAT_POLICY, critical_health: 4 }));
    await build(at.bot, at.request);
    assert.equal(at.digs.length, dug, `${fall} blocks at health 8, critical 4`);
  }
});

test("a fall is counted from the feet: through the gravel on the block that is dug", async () => {
  for (const [fall, dug] of [[15, 1], [16, 0]] as const) {
    const at = scene({ feet: standUp(0, fall), dirt: [blockUp(0, fall - 1)] });
    at.world.put(blockUp(0, fall), "gravel");
    await build(at.bot, at.request);
    assert.equal(at.digs.length, dug, `feet ${fall} up`);
  }
});

test("a hurting fall is allowed once: a dig that fails, or a block no stance reaches, ends the build", async () => {
  const failing = scene({ feet: standUp(0, 5), dirt: [blockUp(0, 5)] });
  let tried = 0;
  const breakInPlace: BuildRequest["breakInPlace"] = async () => {
    tried += 1;
    return { status: "failed", reason: "the test breaks nothing" };
  };
  const result = await build(failing.bot, { ...failing.request, breakInPlace });
  assert.equal(result.status, "stopped");
  assert.equal(tried, 1);
  assert.equal(failing.walks.count, 1, "only the search before the fall is allowed");

  // A search looks at the stance on the block, and finds no way to it.
  const away = scene({ feet: new Vec3(9, 64, 0), dirt: [blockUp(0, 9)] });
  const route: BuildRequest["route"] = async (options) => {
    const reachable = options.goal.resolve({ position: away.bot.entity.position } as never);
    if (reachable.kind === "active") reachable.isSatisfied({ feet: standUp(0, 9), remainingScaffolds: 0, overlayId: "" }, {} as never);
    return away.request.route(options);
  };
  assert.equal((await build(away.bot, { ...away.request, route })).status, "stopped");
  assert.deepEqual(away.digs, []);
  assert.equal(away.walks.count, 2, "one search before the fall is allowed and one after");
});

test("the hurting fall is closed after it: the next block under the body is dug from the ledge beside it", async () => {
  // The ledge is reached from below only: a walk finds it once the body has fallen.
  const stances: Vec3[] = [];
  const at = scene({
    feet: standUp(0, 15), dirt: [blockUp(0, 15), blockUp(0, 9)], stone: [blockUp(3, 9)], stances,
    onWalk: (done) => {
      if (done === 1) stances.push(standUp(3, 9));
    },
  });
  const result = await build(at.bot, at.request);
  assert.equal(result.status, "complete");
  assert.deepEqual(at.digs.map(({ cell, fromX }) => [cell, fromX]), [["0,78,0", 0], ["0,72,0", 3]]);
});

test("a second hurting fall is judged by the health the first one left, told after the landing", async () => {
  for (const [secondFall, digs] of [[8, 2], [9, 1]] as const) {
    // 10 blocks down take 7 health: 13 left, 5 over the critical 8, so 8 blocks more.
    const at = scene({
      feet: standUp(0, secondFall + 10),
      dirt: [blockUp(0, secondFall + 10), blockUp(0, secondFall)],
      onWalk: (done) => {
        if (done === 1) at.bot.health = 13;
      },
    });
    await build(at.bot, at.request);
    assert.equal(at.digs.length, digs, `${secondFall} blocks after a fall of 10`);
  }
});

test("a bridge with no ledge is searched once for each block, not again after each dig", async () => {
  const bridge = [0, 1, 2, 3].map((x) => blockUp(x, 5));
  const at = scene({ feet: standUp(0, 5), dirt: bridge });
  const down = await takeDown(at, bridge);
  assert.deepEqual(down.scaffold.left, []);
  assert.deepEqual(at.digs.map((dig) => dig.underBody), [false, false, false, true]);
  assert.equal(at.walks.count, 4);
});

test("a build a reflex cuts while the hurting fall is allowed takes it when it goes on", async () => {
  const at = scene({ feet: standUp(0, 5), dirt: [blockUp(0, 5)] });
  const progress = new BuildProgress();
  const controller = new AbortController();
  const breakInPlace: BuildRequest["breakInPlace"] = async () => {
    controller.abort(new Error("a reflex takes the body"));
    throw controller.signal.reason;
  };
  await assert.rejects(build(at.bot, { ...at.request, breakInPlace, signal: controller.signal }, "build", progress), /a reflex takes the body/);
  const resumed = await build(at.bot, at.request, "build", progress);
  assert.equal(resumed.status, "complete");
  assert.equal(at.digs.length, 1);
  assert.equal(at.walks.count, 1, "the search for another stance is not made again");
});

test("other work that appears closes the hurting fall: that work is done first, the fall after it", async () => {
  // Two blocks 9 up, each dug from its own top alone, and a block on the ground that appears once the fall is allowed.
  const [near, far, late] = [blockUp(8, 9), blockUp(0, 9), new Vec3(14, 64, 0)];
  const stances = [standUp(8, 9), standUp(0, 9)];
  const at = scene({
    feet: new Vec3(20, 64, 0), dirt: [near, far], stances,
    onWalk: () => {
      if (at.walks.count === 3) {
        stances.length = 0;
        at.world.put(late, "dirt");
      } else if (at.walks.count === 4) stances.push(standUp(0, 9), new Vec3(12, 64, 0));
    },
  });
  await build(at.bot, { ...at.request, cells: cells([near, far, late].map(({ x, y, z }) => [x, y, z]), DIG_CLEAR_BLOCK) });
  assert.deepEqual(at.digs.map(({ cell, fromX }) => [cell, fromX]), [["14,64,0", 12], ["0,72,0", 0]]);
});

test("a hurting fall closed by other work is not allowed again before a block is placed or dug", async () => {
  const [high, late] = [blockUp(0, 9), new Vec3(14, 64, 0)];
  const at = scene({ feet: new Vec3(20, 64, 0), dirt: [high], stances: [standUp(0, 9)] });
  const route: BuildRequest["route"] = async (options) => {
    if (at.walks.count !== 1) return at.request.route(options);
    // The walk to the fall ends early, and a block no stance reaches has appeared.
    at.walks.count += 1;
    at.world.put(late, "dirt");
    return { status: "completed", elapsedMs: 0 };
  };
  const result = await build(at.bot, { ...at.request, route, cells: cells([high, late].map(({ x, y, z }) => [x, y, z]), DIG_CLEAR_BLOCK) });
  assert.equal(result.status, "stopped");
  assert.deepEqual(at.digs, []);
  assert.equal(at.walks.count, 4, "one search more for each of the two blocks, then the end");
});

test("a body still in the air takes no hurting dig from where it is", () => {
  // The floor beside has nothing under it: the fall is free to a body that stands.
  const { bot, request } = scene({ feet: standUp(0, 5), dirt: [blockUp(0, 5)], stone: [blockUp(1, 5)] });
  const targeting = new BuildTargeting(bot, request);
  const [cell] = targeting.targets();
  bot.entity.position.set(0.5, 69, 0.5);
  for (const onGround of [true, false]) {
    bot.entity.onGround = onGround;
    assert.equal(targeting.canWorkFrom(cell!, bot.entity.position), onGround);
  }
});
