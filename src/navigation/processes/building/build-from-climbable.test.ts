// Building from a vine or a ladder (run vg5): no stance cuts what carries the body, and the sites that killed dig through.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { productionPhysics } from "../../../actions/build-structure/build-structure.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { createMovements, createNavigationRuntime, exactBlockGoal } from "../../index.js";
import { installNativeDigClock } from "../../mineflayer/native-dig-clock.js";
import { build, BuildTargeting, type BuildRequest } from "./build-process.js";

type At = readonly [number, number, number];

/** A vine or ladder column at `x`, `z` from `bottom` up to `top`. */
function column(cells: Record<string, string>, x: number, z: number, bottom: number, top: number, name = "vine") {
  for (let y = bottom; y <= top; y += 1) cells[`${x},${y},${z}`] = name;
  return cells;
}

/** Whether a stance at `feet` in a world of `cells` over a floor at y 63 may dig `target`. */
function mayDigFrom(cells: Record<string, string>, feet: At, target: At): boolean {
  const { bot } = createFakeBot({ position: new Vec3(3.5, 64, 0.5), groundY: 63, cells });
  const cell = { position: new Vec3(...target), blockName: "air" };
  const targeting = new BuildTargeting(bot, { ...({} as BuildRequest), cells: [cell], removeWrongBlocks: true, canSeeDig: () => true });
  targeting.refresh();
  return targeting.canWorkFrom(cell, { x: feet[0] + 0.5, y: feet[1], z: feet[2] + 0.5 });
}

const HUNG = { ...column({}, 0, 0, 66, 70), "0,71,0": "oak_leaves", ...column({}, 1, 0, 66, 70) };

for (const { name, cells, feet, target, allowed } of [
  { name: "its own vine", cells: HUNG, feet: [0, 68, 0], target: [0, 68, 0], allowed: false },
  { name: "a vine above in its column", cells: HUNG, feet: [0, 68, 0], target: [0, 70, 0], allowed: false },
  { name: "the block its column hangs from", cells: HUNG, feet: [0, 68, 0], target: [0, 71, 0], allowed: false },
  { name: "the vine below", cells: HUNG, feet: [0, 68, 0], target: [0, 67, 0], allowed: true },
  { name: "a vine of the next column", cells: HUNG, feet: [0, 68, 0], target: [1, 69, 0], allowed: true },
  { name: "a ladder above it", cells: column({}, 0, 0, 66, 70, "ladder"), feet: [0, 68, 0], target: [0, 70, 0], allowed: false },
  { name: "a block over a gap in the column", cells: { ...column({}, 0, 0, 66, 69), "0,71,0": "oak_leaves" }, feet: [0, 68, 0], target: [0, 71, 0], allowed: true },
  { name: "the top of a vine whose foot it stands on the floor at", cells: column({}, 0, 0, 64, 68), feet: [0, 64, 0], target: [0, 68, 0], allowed: true },
] satisfies { name: string; cells: Record<string, string>; feet: At; target: At; allowed: boolean }[]) {
  test(`a stance in a climbable ${allowed ? "may" : "may not"} dig ${name}`, () => {
    assert.equal(mayDigFrom(cells, feet, target), allowed);
  });
}

/** The highest fall of a run: how far the body dropped while faster than a climbable lets it (0.15 a tick). */
function watchFalls(bot: ReturnType<typeof createFakeBot>["bot"]) {
  let from: number | null = null;
  const falls = { longest: 0 };
  bot.on("physicsTick", () => {
    const { y } = bot.entity.position;
    if (bot.entity.velocity.y >= -0.25) { from = null; return; }
    from ??= y;
    falls.longest = Math.max(falls.longest, from - y);
  });
  return falls;
}

interface Site {
  readonly cells: Record<string, string>;
  readonly start: At;
}

/** A site over a stone floor at y 63 and the live build of `targets` as air there, on the game's physics. */
async function siteBuild(site: Site, targets: readonly At[], ticksPerSecond: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  // Nine chunks only: the mocked clock stops the search's time limits, so a search with no answer must run out of cells.
  const loadedColumns = [-1, 0, 1].flatMap((x) => [-1, 0, 1].map((z) => [x, z] as const));
  const { bot, world } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(...site.start), groundY: 63, cells: site.cells, loadedColumns, server: { ticksPerSecond } });
  installNativeDigClock(bot);
  await clock.advance(1_000);
  const navigation = createNavigationRuntime(bot);
  const falls = watchFalls(bot);
  const left = listenersAddedSince(bot);
  const request = { cells: targets.map(([x, y, z]) => ({ x, y, z, blockName: "air" })), removeWrongBlocks: true };
  const run = () => clock.settle(build(bot, {
    ...productionPhysics(bot, navigation, request),
    cells: targets.map((at) => ({ position: new Vec3(...at), blockName: "air" })),
    removeWrongBlocks: true,
  }), 600_000);
  const goTo = (at: At) => clock.settle(navigation.navigate({ goal: exactBlockGoal({ x: at[0], y: at[1], z: at[2] }),
    movements: createMovements(bot), signal: new AbortController().signal }), 120_000);
  const close = async () => {
    await clock.settle(navigation.close(), 10_000);
    timers[Symbol.dispose]();
  };
  return { bot, world, clock, navigation, falls, left, run, goTo, close };
}

/** The felled tree of incident 1501c4e5 (`dig-canopy-from-vines.yaml`, arena y + 124). */
function felledTree(): Site {
  const cells: Record<string, string> = { "0,64,1": "stone", "1,64,1": "stone", "1,65,1": "stone", "0,65,0": "oak_leaves", "1,65,0": "oak_leaves" };
  for (let x = -2; x <= 2; x += 1) for (let z = -1; z <= 3; z += 1) cells[`${x},78,${z}`] = "jungle_leaves";
  column(cells, 0, 0, 66, 77);
  column(cells, 1, 1, 67, 77);
  column(cells, -1, 1, 69, 77);
  column(cells, -2, 1, 64, 77);
  return { cells, start: [-0.5, 64, 1.5] };
}

/** A ladder on a stone wall ending eight blocks under its top, and a leaf five over the ladder's upper end. */
function ladderEnd(): Site {
  const cells: Record<string, string> = { "1,77,1": "oak_leaves" };
  for (let x = -2; x <= -1; x += 1) for (let z = -3; z <= 3; z += 1) for (let y = 64; y <= 80; y += 1) cells[`${x},${y},${z}`] = "stone";
  column(cells, 0, 0, 64, 72, "ladder");
  return { cells, start: [3.5, 64, 0.5] };
}

/** Nora's end: a ledge beside a vine that hangs over a fall, and a leaf in reach only from inside the vine. */
function ledgeByVine(): Site {
  const cells: Record<string, string> = { "0,72,0": "stone", "5,73,0": "oak_leaves", "1,77,0": "oak_leaves" };
  column(cells, 1, 0, 68, 76);
  return { cells, start: [0.5, 73, 0.5] };
}

const LAYER: At[] = [];
for (let x = -2; x <= 2; x += 1) for (let z = -1; z <= 3; z += 1) LAYER.push([x, 78, z]);

for (const ticksPerSecond of [20, 10]) {
  for (const { name, site, targets } of [
    { name: "the two canopy leaves of a felled tree", site: felledTree, targets: [[0, 78, 2], [1, 78, 2]] },
    { name: "the whole canopy layer of 25 leaves", site: felledTree, targets: LAYER },
    { name: "a leaf over the upper end of a ladder", site: ladderEnd, targets: [[1, 77, 1]] },
    { name: "a leaf in reach only from the vine beside the ledge", site: ledgeByVine, targets: [[5, 73, 0]] },
  ] satisfies { name: string; site: () => Site; targets: At[] }[]) {
    test(`${name}: dug from the climbables with no fall over 3 blocks, at ${ticksPerSecond} tps`, async () => {
      const scene = await siteBuild(site(), targets, ticksPerSecond);
      try {
        const result = await scene.run();
        assert.equal(result.status, "complete", result.reason ?? JSON.stringify(result.cells.filter((cell) => cell.state.kind !== "correct")));
        assert.equal(result.dug, targets.length);
        assert.ok(scene.falls.longest <= 3, `fell ${scene.falls.longest}`);
        assert.equal(scene.bot.getControlState("sneak"), false);
        assert.equal(scene.left("physicsTick"), 0);
      } finally {
        await scene.close();
      }
    });
  }

  test(`after a dig from a ladder, a climb down, a walk and a second dig each finish, at ${ticksPerSecond} tps`, async () => {
    const site = ladderEnd();
    site.cells["3,64,3"] = "oak_leaves";
    const scene = await siteBuild(site, [[1, 77, 1]], ticksPerSecond);
    try {
      assert.equal((await scene.run()).status, "complete");
      assert.equal((await scene.goTo([3, 64, 0])).status, "completed", "down and across");
      assert.equal(Math.floor(scene.bot.entity.position.y), 64, "on the floor");
      const second = await scene.clock.settle(build(scene.bot, {
        ...productionPhysics(scene.bot, scene.navigation, { cells: [{ x: 3, y: 64, z: 3, blockName: "air" }], removeWrongBlocks: true }),
        cells: [{ position: new Vec3(3, 64, 3), blockName: "air" }], removeWrongBlocks: true,
      }), 120_000);
      assert.equal(second.status, "complete", second.reason ?? "");
      assert.ok(scene.falls.longest <= 3, `fell ${scene.falls.longest}`);
    } finally {
      await scene.close();
    }
  });
}
