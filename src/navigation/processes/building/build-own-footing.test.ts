// A build keeps the floor under its feet while another floor lies beside it (run vg5, 2026-12-27: 22 falls of 4 to 12 blocks).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { productionPhysics } from "../../../actions/build-structure/build-structure.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../../world/protected-regions.js";
import { createMovements, createNavigationRuntime, exactBlockGoal, packKey } from "../../index.js";
import { installNativeDigClock } from "../../mineflayer/native-dig-clock.js";
import { build, BuildProgress, BuildTargeting, type BuildRequest } from "./build-process.js";
import { takeScaffoldDown } from "./scaffold-takedown.js";

type At = readonly [number, number, number];
/** The regions a case holds, given the bot's own username (a case's own box or plot is the bot's). */
type Regions = (owner: string) => ProtectedRegion[];

/** The bot stands at (1.5,69,0.5) over (1,68,0); the ground is at y 63 and each case gives the blocks it digs. */
const START = new Vec3(1.5, 69, 0.5);

/** Blocks of one name down the column x 0, z 0, from `from` to `to` (both included). */
function column(name: string, from: number, to: number): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let y = from; y <= to; y += 1) cells[`0,${y},0`] = name;
  return cells;
}

function region(owner: string, min: At, max: At): ProtectedRegion {
  return { regionId: 1, dimension: "overworld", min: { x: min[0], y: min[1], z: min[2] }, max: { x: max[0], y: max[1], z: max[2] }, owner, label: "a test region" };
}

interface SiteOptions {
  /** Blocks the request asks to stay as they are (correct cells, so protected from the dig). */
  readonly correct?: readonly At[];
  readonly regions?: Regions;
  /** Where the bot stands at the start (the default is over the dirt at (1,68,0)). */
  readonly start?: Vec3;
}

async function siteBuild(cells: Record<string, string>, targets: readonly At[], ticksPerSecond: number, options: SiteOptions = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  // Nine chunks only: the mocked clock stops the search's time limits, so a search with no answer must run out of cells.
  const loadedColumns = [-1, 0, 1].flatMap((x) => [-1, 0, 1].map((z) => [x, z] as const));
  const { bot } = createFakeBot({ clock, simulatePhysics: true, position: options.start ?? START, groundY: 63, cells, loadedColumns, server: { ticksPerSecond } });
  if (options.regions) setProtectedRegionsProvider(bot, () => options.regions!(bot.username));
  installNativeDigClock(bot);
  await clock.advance(1_000);
  const navigation = createNavigationRuntime(bot);
  let lowest = bot.entity.position.y;
  bot.on("physicsTick", () => {
    lowest = Math.min(lowest, bot.entity.position.y);
  });
  const left = listenersAddedSince(bot);
  const asked = [
    ...targets.map((at) => ({ position: new Vec3(...at), blockName: "air" })),
    ...(options.correct ?? []).map((at) => ({ position: new Vec3(...at), blockName: "stone" })),
  ];
  const request = { cells: asked.map(({ position, blockName }) => ({ x: position.x, y: position.y, z: position.z, blockName })), removeWrongBlocks: true };
  const run = () => clock.settle(build(bot, {
    ...productionPhysics(bot, navigation, request),
    cells: asked,
    removeWrongBlocks: true,
  }), 600_000);
  const goTo = (at: At) => clock.settle(navigation.navigate({
    goal: exactBlockGoal({ x: at[0], y: at[1], z: at[2] }),
    movements: createMovements(bot),
    signal: new AbortController().signal,
  }), 120_000);
  const close = async () => {
    await clock.settle(navigation.close(), 10_000);
    timers[Symbol.dispose]();
  };
  // A body whose floor went under it falls after the build has answered: two seconds of game time let it land.
  const rest = () => clock.advance(2_000);
  // The take-down after a complete build: `scaffold` lists the blocks the build placed, and only the structure's cells
  // (the `correct` ones) are in the request, so the take-down digs the scaffold and never the structure.
  const takeDown = async (scaffold: readonly At[]) => {
    const progress = new BuildProgress();
    for (const at of scaffold) {
      const position = new Vec3(...at);
      progress.scaffold.set(packKey(at[0], at[1], at[2]), { position, stateId: bot.blockAt(position)!.stateId! });
    }
    const physics = productionPhysics(bot, navigation, request);
    const built = await run();
    return clock.settle(takeScaffoldDown(bot, { ...physics, cells: asked, removeWrongBlocks: true }, built, progress), 600_000);
  };
  return { bot, run, rest, goTo, close, left, takeDown, lowestFloor: () => Math.floor(lowest) };
}

interface Case {
  readonly name: string;
  readonly cells: Record<string, string>;
  readonly targets: At[];
  /** The lowest whole y the body reached while the build and the walk after it ran. */
  readonly lowest: number;
  readonly correct?: readonly At[];
  readonly regions?: Regions;
}

const COLUMN = column("stone", 64, 68);
const STONE_LOW = column("stone", 64, 67);
const DIRT_TARGET: At[] = [[1, 68, 0]];
const ENTIRE_COLUMN_AT: readonly At[] = [[0, 64, 0], [0, 65, 0], [0, 66, 0], [0, 67, 0], [0, 68, 0]];
const OTHER_OWNS_COLUMN: Regions = () => [region("Other", [0, 64, 0], [0, 67, 0])];
const OWN_HOME_PLOT: Regions = (owner) => [{ ...region(owner, [0, 64, 0], [0, 68, 0]), plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } } }];

const CASES: Case[] = [
  { name: "a column under the dirt the feet stand over: dug from aside, the body keeps y 69", cells: { ...COLUMN, "1,68,0": "dirt" }, targets: DIRT_TARGET, lowest: 69 },
  { name: "the column's five cells also correct (protected): dug from on top, the body falls to y 64", cells: { ...COLUMN, "1,68,0": "dirt" }, targets: DIRT_TARGET, lowest: 64, correct: ENTIRE_COLUMN_AT },
  { name: "the column inside another owner's region: dug from on top, the body falls to y 64", cells: { ...COLUMN, "1,68,0": "dirt" }, targets: DIRT_TARGET, lowest: 64, regions: OTHER_OWNS_COLUMN },
  { name: "dirt (0,68,0) on a column and dirt (1,68,0), both asked air: both dug, the body stands on the column's top at y 68", cells: { ...STONE_LOW, "0,68,0": "dirt", "1,68,0": "dirt" }, targets: [[0, 68, 0], [1, 68, 0]], lowest: 68 },
  { name: "a column in the bot's own home plot: dug from on top, the body falls to y 64", cells: { ...COLUMN, "1,68,0": "dirt" }, targets: DIRT_TARGET, lowest: 64, regions: OWN_HOME_PLOT },
  { name: "a crafting table (0,68,0) on a column: dug from on top, the body falls to y 64", cells: { ...STONE_LOW, "0,68,0": "crafting_table", "1,68,0": "dirt" }, targets: DIRT_TARGET, lowest: 64 },
  { name: "a column with one air cell under the floor beside: dug from on top, the body falls to y 64", cells: { ...column("stone", 64, 66), "0,68,0": "stone", "1,68,0": "dirt" }, targets: DIRT_TARGET, lowest: 64 },
  { name: "a column with two air cells under the floor beside: dug from on top, the body falls to y 64", cells: { ...column("stone", 64, 65), "0,68,0": "stone", "1,68,0": "dirt" }, targets: DIRT_TARGET, lowest: 64 },
];

for (const ticksPerSecond of [20, 10]) {
  for (const { name, cells, targets, lowest, correct, regions } of CASES) {
    test(`${name}, at ${ticksPerSecond} tps`, async () => {
      const scene = await siteBuild(cells, targets, ticksPerSecond, { correct, regions });
      try {
        const result = await scene.run();
        assert.equal(result.status, "complete", result.reason ?? JSON.stringify(result.cells.filter((cell) => cell.state.kind !== "correct")));
        assert.equal(result.dug, targets.length);
        await scene.rest();
        assert.equal(scene.lowestFloor(), lowest, "the lowest floor the body reached");
        assert.equal(scene.left("physicsTick"), 0);
        // The next action from the state the build leaves: the walk to the ground at y 64 completes.
        assert.equal((await scene.goTo([3, 64, 0])).status, "completed", "the walk to the ground, from where the build left the body");
      } finally {
        await scene.close();
      }
    });
  }

  test(`two blocks under and beside the feet, both asked air, are both dug at ${ticksPerSecond} tps`, async () => {
    const scene = await siteBuild({ "0,68,0": "dirt", "1,68,0": "dirt" }, [[0, 68, 0], [1, 68, 0]], ticksPerSecond);
    try {
      const result = await scene.run();
      assert.equal(result.status, "complete", result.reason ?? "");
      assert.equal(result.dug, 2);
    } finally {
      await scene.close();
    }
  });
}

test("the identity of a build's targets is one set whatever order the bot sees them in", () => {
  const { bot } = createFakeBot({ position: new Vec3(-2.5, 64, 0.5), groundY: 63, cells: { "-3,64,0": "dirt", "3,64,0": "dirt" } });
  const cells = [
    { position: new Vec3(-3, 64, 0), blockName: "air" },
    { position: new Vec3(3, 64, 0), blockName: "air" },
  ];
  const targeting = new BuildTargeting(bot, { ...({} as BuildRequest), cells, removeWrongBlocks: true, canSeeDig: () => true });
  targeting.refresh();
  const before = targeting.identity();
  assert.equal(targeting.targets().length, 2, "both cells are targets from the first place");
  bot.entity.position.set(2.5, 64, 0.5);
  targeting.refresh();
  assert.equal(targeting.targets()[0]!.position.x, 3, "the nearer cell is first from the second place");
  assert.equal(targeting.identity(), before);
});

// The take-down digs from a floor beside the scaffold where that floor is a way down, and falls where it would strand the body.
for (const ticksPerSecond of [20, 10]) {
  test(`take-down: the dirt beside a column that is a way down is dug from the column, the body never falls, at ${ticksPerSecond} tps`, async () => {
    // The structure cell far away (-3,64,0) keeps the request non-empty; the column beside the dirt is not protected.
    const scene = await siteBuild({ ...COLUMN, "1,68,0": "dirt", "-3,64,0": "stone" }, [], ticksPerSecond, { correct: [[-3, 64, 0]] });
    try {
      const taken = await scene.takeDown([[1, 68, 0]]);
      assert.equal(taken.scaffold?.removed, 1, "the scaffold block dug");
      assert.deepEqual(taken.scaffold?.left, [], "nothing left standing");
      await scene.rest();
      assert.equal(scene.lowestFloor(), 69, "the lowest floor the body reached");
      assert.equal(scene.left("physicsTick"), 0);
      assert.equal((await scene.goTo([3, 64, 0])).status, "completed", "the walk to the ground, from where the take-down left the body");
    } finally {
      await scene.close();
    }
  });

  test(`take-down: a bridge 10 up is dug from the hill it starts at, the body never falls, at ${ticksPerSecond} tps`, async () => {
    const bridge: At[] = [[1, 73, 0], [2, 73, 0], [3, 73, 0], [4, 73, 0]];
    const cells = { ...column("stone", 64, 73), ...Object.fromEntries(bridge.map((at) => [at.join(","), "dirt"])), "-3,64,0": "stone" };
    const scene = await siteBuild(cells, [], ticksPerSecond, { correct: [[-3, 64, 0]], start: new Vec3(4.5, 74, 0.5) });
    try {
      const taken = await scene.takeDown(bridge);
      assert.deepEqual(taken.scaffold?.left, [], "nothing left standing");
      await scene.rest();
      assert.equal(scene.lowestFloor(), 74, "the lowest floor the body reached");
      assert.equal((await scene.goTo([3, 64, 0])).status, "completed", "the walk to the ground, from where the take-down left the body");
    } finally {
      await scene.close();
    }
  });

  for (const [fall, dug] of [[15, true], [16, false]] as const) {
    test(`the one block that carries the body ${fall} up is ${dug ? "dug, and the body walks on" : "kept, and the next walk ends"}, at ${ticksPerSecond} tps`, async () => {
      const only: At = [1, 63 + fall, 0];
      const scene = await siteBuild({ [only.join(",")]: "dirt" }, [only], ticksPerSecond, { start: new Vec3(1.5, 64 + fall, 0.5) });
      try {
        assert.equal((await scene.run()).status, dug ? "complete" : "stopped");
        await scene.rest();
        assert.equal(scene.lowestFloor(), dug ? 64 : 64 + fall, "the lowest floor the body reached");
        assert.equal(scene.left("physicsTick"), 0);
        assert.equal((await scene.goTo([3, 64, 0])).status, dug ? "completed" : "stopped");
      } finally {
        await scene.close();
      }
    });
  }

  test(`take-down: a bridge and a pillar under a roof the bot owns are all dug, the body ends on the ground, at ${ticksPerSecond} tps`, async () => {
    const roof: At[] = [];
    for (let x = -4; x <= 0; x += 1) for (let z = -2; z <= 2; z += 1) roof.push([x, 68, z]);
    const ROOF: Regions = (owner) => [region(owner, [-4, 68, -2], [0, 68, 2])];
    const cells: Record<string, string> = { "1,68,0": "dirt", "2,64,0": "dirt", "2,65,0": "dirt", "2,66,0": "dirt", "2,67,0": "dirt", "2,68,0": "dirt" };
    for (const [x, y, z] of roof) cells[`${x},${y},${z}`] = "stone";
    const scene = await siteBuild(cells, [], ticksPerSecond, { correct: roof, regions: ROOF, start: new Vec3(1.5, 69, 0.5) });
    try {
      const taken = await scene.takeDown([[1, 68, 0], [2, 64, 0], [2, 65, 0], [2, 66, 0], [2, 67, 0], [2, 68, 0]]);
      assert.equal(taken.scaffold?.removed, 6, JSON.stringify(taken.scaffold));
      assert.deepEqual(taken.scaffold?.left, [], "no scaffold left on the roof");
      await scene.rest();
      assert.equal(scene.lowestFloor(), 64, "the lowest floor the body reached");
      assert.equal(scene.left("physicsTick"), 0);
      assert.equal((await scene.goTo([3, 64, 0])).status, "completed", "the walk to the ground, from where the take-down left the body");
    } finally {
      await scene.close();
    }
  });
}
