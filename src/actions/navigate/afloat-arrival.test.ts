/** A walk to a column on open water has arrived when the bot floats there (plan 2026-12-24-r64-body T4, spec D3): what is an arrival, what is not, and the next order from it. */
import assert from "node:assert/strict";
import test from "node:test";
import type { createMovements, NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { attachIdleWaterControl } from "../../survival/baseline/idle-water.js";
import { cellsIn } from "../../test-support/cell-box.js";
import { createFakeBot, createFakeClock, type FakeCell, type FakeHarness } from "../../test-support/fake-bot/index.js";
import { createNavigateAction, formatNavigateResult, type NavigateDependencies } from "./navigate.js";

/**
 * A sea (water y 51-62, air above) over two dry hollow floors (air 41-43 and 45-49 between stone), 12 blocks each way of
 * (0, 0): the fake's ground (stone to y 63) starts past it, further than the 8-block shore search.
 */
const SEA: Readonly<Record<string, FakeCell>> = {
  ...cellsIn([-12, 0, -12], [12, 40, 12], "stone"),
  ...cellsIn([-12, 41, -12], [12, 43, 12], "air"),
  ...cellsIn([-12, 44, -12], [12, 44, 12], "stone"),
  ...cellsIn([-12, 45, -12], [12, 49, 12], "air"),
  ...cellsIn([-12, 50, -12], [12, 50, 12], "stone"),
  ...cellsIn([-12, 51, -12], [12, 62, 12], "water"),
  ...cellsIn([-12, 63, -12], [12, 63, 12], "air"),
};

interface SeaScene {
  readonly ticksPerSecond?: number;
  /** Cells written over the sea. */
  readonly cells?: Readonly<Record<string, FakeCell>>;
  readonly carried?: Readonly<Record<string, number>>;
  /** Where the bot's feet are; (0.5, 62, 0.5), the surface at the column, when not given. */
  readonly feet?: readonly [number, number, number];
  /** Not in the water (a rider, a walker). */
  readonly dry?: boolean;
  readonly physics?: boolean;
}

/** A bot swimming at the surface of {@link SEA} on a mocked clock the caller installs. */
function seaOverHollows(scene: SeaScene = {}): FakeHarness {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  const harness = createFakeBot({
    groundY: 63,
    clock,
    cells: { ...SEA, ...scene.cells },
    carried: scene.carried,
    server: { ticksPerSecond: scene.ticksPerSecond },
    simulatePhysics: scene.physics,
  });
  harness.bot.entity.position.set(...(scene.feet ?? [0.5, 62, 0.5]));
  Object.assign(harness.bot.entity, { isInWater: scene.dry !== true });
  return harness;
}

/** Seats the bot of `harness` in a boat floating where it is, the mount confirmed by the server. */
async function seatInBoat(harness: FakeHarness): Promise<void> {
  harness.entities.spawn({ id: BOAT_ID, name: "oak_boat", position: harness.bot.entity.position.clone() });
  harness.bot.mount(harness.bot.entities[BOAT_ID]!);
  await harness.clock.advance(100);
  assert.equal(harness.bot.vehicle?.id, BOAT_ID, "the bot is seated before the walk");
}

const BOAT_ID = 10;
const fakeNavigation = { cancel: () => undefined, onEvent: () => () => {} } as unknown as NavigationRuntime;
/** The walk explore sends: to the column (0, 0), the floor nearest the sea's surface, a cave never taken. */
const TO_COLUMN = { x: 0, z: 0, near_y: 62, open_floor: true, range: 4 };

/** One navigate call; `route` answers each route it asks for (no path when not given), counted in `routes`. */
async function walk(harness: FakeHarness, input: Record<string, unknown> = TO_COLUMN, route?: NavigateDependencies["navigate"]) {
  let routes = 0;
  const dependencies: NavigateDependencies = {
    createMovements: (() => ({ name: "standard" })) as unknown as typeof createMovements,
    navigate: async (...args) => {
      routes += 1;
      return route ? route(...args) : { status: "stopped", reason: "no route", elapsedMs: 1 };
    },
  };
  const output = await harness.clock.settle(new ActionRunner().run(createNavigateAction(harness.bot, fakeNavigation, dependencies), input), 180_000);
  const result = output.result;
  if (!("navigation" in result)) throw new Error(`expected navigation evidence: ${JSON.stringify(result)}`);
  return { result, routes, afloat: result.navigation.afloat === true };
}

// An idle swimmer holds jump and bobs: at the top of a bob Mineflayer's water box (from 0.4 over the feet) is clear.
test("a swimmer bobbing at the surface, read as out of the water at the top of its bob, has arrived with no route", async () => {
  const harness = seaOverHollows({ physics: true, feet: [0.5, 62.1, 0.5] });
  using _installed = harness.clock.install();
  using _idle = attachIdleWaterControl(harness.bot, { active: false, steering: false }, new ActionRunner());
  await harness.clock.advance(2_000);
  const inWater = () => Reflect.get(harness.bot.entity, "isInWater") === true;
  for (let tick = 0; tick < 100 && inWater(); tick += 1) await harness.clock.advance(50);
  assert.equal(inWater(), false, `the top of a bob, feet at ${harness.bot.entity.position.y}`);
  const { routes, afloat } = await walk(harness);
  assert.equal(afloat, true);
  assert.equal(routes, 0);
});

for (const [ticksPerSecond, carried] of [[20, {}], [10, { oak_boat: 1 }]] as const) {
  test(`a swimmer at a column on open water has arrived, with no route (${"oak_boat" in carried ? "a boat carried" : "no boat"}, ${ticksPerSecond} tps)`, async () => {
    const harness = seaOverHollows({ ticksPerSecond, carried });
    using _installed = harness.clock.install();
    const { result, routes, afloat } = await walk(harness);
    assert.equal(result.status, "succeeded");
    assert.equal(afloat, true);
    assert.equal(routes, 0);
    assert.match(formatNavigateResult(result), /- Arrived, on the water at 0 0: no ground to stand on there/);
  });
}

test("a bot seated in a boat on the column has arrived and stays in the boat: no route, no get-off", async () => {
  const harness = seaOverHollows({ dry: true });
  using _installed = harness.clock.install();
  await seatInBoat(harness);
  const { result, routes, afloat } = await walk(harness);
  assert.equal(result.status, "succeeded");
  assert.equal(afloat, true);
  assert.equal(routes, 0);
  assert.equal(harness.bot.vehicle?.id, BOAT_ID, "still seated: nothing got off");
});

// A wall of ground across the sea at z 5, up to the surface: a shore 5 blocks from the column, within the shore search.
const SHORES = {
  "plain ground": cellsIn([-12, 0, 5], [12, 62, 5], "stone"),
  "ground over a cave": cellsIn([-12, 50, 5], [12, 62, 5], "stone"),
  "ground under a canopy": { ...cellsIn([-12, 0, 5], [12, 62, 5], "stone"), ...cellsIn([-12, 66, 5], [12, 66, 5], "oak_leaves") },
};
for (const [shore, cells] of Object.entries(SHORES)) {
  test(`a column with a shore 5 blocks off (${shore}) is no arrival on the water: the walk takes a route`, async () => {
    const harness = seaOverHollows({ cells });
    using _installed = harness.clock.install();
    const { routes, afloat } = await walk(harness);
    assert.ok(routes >= 1);
    assert.equal(afloat, false);
  });
}

// The reach is the range, at least 1 block and at most 4, measured on the feet cell (as the route does): a float feet
// at 4.5 is the cell 4, in reach; at 5.5 the cell 5, out.
for (const [x, z, range, arrived] of [[-3.5, 0, 12, true], [-4.5, 0, 12, false], [-1.5, 0, 1, false], [0.5, 0, 1, true], [0.5, 0, 0, true], [4.5, 0, 12, true], [0.5, 4.5, 12, true], [3.5, 2.5, 12, true], [0.5, 5.5, 12, false]] as const) {
  test(`a swimmer at x ${x} z ${z} from the column, range ${range}: arrived ${arrived}`, async () => {
    const harness = seaOverHollows({ feet: [x, 62, z] });
    using _installed = harness.clock.install();
    const { routes, afloat } = await walk(harness, { ...TO_COLUMN, range });
    assert.equal(afloat, arrived);
    assert.equal(routes === 0, arrived);
  });
}

// The surface is y 62: the feet at most one block under it.
for (const [feetY, arrived] of [[62, true], [61, true], [60, false]] as const) {
  test(`a swimmer with its feet at y ${feetY} on the column: arrived ${arrived}`, async () => {
    const harness = seaOverHollows({ feet: [0.5, feetY, 0.5] });
    using _installed = harness.clock.install();
    const { routes, afloat } = await walk(harness);
    assert.equal(afloat, arrived);
    assert.equal(routes === 0, arrived);
  });
}

const NO_ARRIVAL: readonly (readonly [string, SeaScene, Record<string, unknown>])[] = [
  ["a swimmer in a flooded cave 20 down under the column", { cells: cellsIn([-12, 41, -12], [12, 43, 12], "water"), feet: [0.5, 42, 0.5] }, TO_COLUMN],
  ["a swimmer high in a waterfall beside the column", { cells: cellsIn([3, 63, 0], [3, 71, 0], "water"), feet: [3.5, 70, 0.5] }, TO_COLUMN],
  ["a swimmer with its head under the water of a higher column beside it", { cells: cellsIn([3, 63, 0], [3, 64, 0], "water"), feet: [3.5, 62, 0.5] }, TO_COLUMN],
  ["a column whose top is lava",{ cells: { "0,62,0": "lava" }, feet: [2.5, 62, 0.5] }, TO_COLUMN],
  ["a column whose top is a waterlogged slab", { cells: { "0,62,0": { name: "oak_slab", properties: { type: "bottom", waterlogged: true } } }, feet: [2.5, 62, 0.5] }, TO_COLUMN],
  ["a walk that names a height", {}, { x: 0, y: 62, z: 0, range: 4 }],
  ["a walker dry on a bridge beside the column", { cells: { "2,63,0": "stone" }, feet: [2.5, 64, 0.5], dry: true }, { ...TO_COLUMN, open_floor: false }],
];
for (const [name, scene, input] of NO_ARRIVAL) {
  test(`${name} is no arrival on the water`, async () => {
    const harness = seaOverHollows(scene);
    using _installed = harness.clock.install();
    assert.equal((await walk(harness, input)).afloat, false);
  });
}

test("a route that carries the bot to the target over the water ends succeeded and afloat", async () => {
  const harness = seaOverHollows({ feet: [-10.5, 62, 0.5] });
  using _installed = harness.clock.install();
  const { result, routes, afloat } = await walk(harness, TO_COLUMN, async () => {
    // The route floats the bot to the target and then stops short of it: the walk ends there.
    harness.bot.entity.position.set(0.5, 62, 0.5);
    return { status: "stopped", reason: "no route", elapsedMs: 1 };
  });
  assert.ok(routes >= 1);
  assert.equal(result.status, "succeeded");
  assert.equal(afloat, true);
});

// An any_height walk's route can complete on the water itself (the sea is an arrival at any height): the mark is still due.
for (const ticksPerSecond of [20, 10]) {
  test(`a route of an any_height walk that completes swimming at its column has arrived afloat (${ticksPerSecond} tps)`, async () => {
    const harness = seaOverHollows({ ticksPerSecond, feet: [-10.5, 62, 0.5] });
    using _installed = harness.clock.install();
    const { result, routes, afloat } = await walk(harness, { ...TO_COLUMN, any_height: true }, async () => {
      harness.bot.entity.position.set(0.5, 62, 0.5);
      return { status: "completed", elapsedMs: 5 };
    });
    assert.ok(routes >= 1);
    assert.equal(result.status, "succeeded");
    assert.equal(afloat, true);
  });
}

test("a route of an any_height walk that completes on dry ground at its column is no afloat arrival", async () => {
  const harness = seaOverHollows({ cells: cellsIn([-12, 51, -12], [12, 62, 12], "air"), feet: [0.5, 51, 0.5], dry: true });
  using _installed = harness.clock.install();
  const { result, afloat } = await walk(harness, { ...TO_COLUMN, any_height: true }, async () => {
    harness.bot.entity.position.set(0.5, 51, 0.5);
    return { status: "completed", elapsedMs: 5 };
  });
  assert.equal(result.status, "succeeded");
  assert.equal(afloat, false);
});

test("a route that stops 10 blocks short of a column on open water fails, not afloat", async () => {
  const harness = seaOverHollows({ feet: [-10.5, 62, 0.5] });
  using _installed = harness.clock.install();
  const { result, afloat } = await walk(harness);
  assert.equal(result.status, "failed");
  assert.equal(afloat, false);
});

test("a route that ends in another dimension stays failed, whatever water is under the target's x z there", async () => {
  const harness = seaOverHollows({ feet: [-10.5, 62, 0.5] });
  using _installed = harness.clock.install();
  const { result, afloat } = await walk(harness, TO_COLUMN, async () => {
    harness.bot.game.dimension = "the_end";
    harness.bot.entity.position.set(0.5, 62, 0.5);
    return { status: "stopped", reason: "dimension changed to the_end", elapsedMs: 1 };
  });
  assert.equal(result.status, "failed");
  assert.equal(afloat, false);
  assert.equal(result.navigation.remainingDistance, null);
});

test("next action from an afloat arrival: the swimmer's next navigate swims to land first, then takes its route", async () => {
  const harness = seaOverHollows();
  using _installed = harness.clock.install();
  assert.equal((await walk(harness)).afloat, true);
  let legs = 0;
  const next = await walk(harness, { x: 20, y: 64, z: 0, range: 2 }, async () => {
    legs += 1;
    harness.bot.entity.position.set(legs === 1 ? 13.5 : 20.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  });
  assert.equal(next.result.status, "succeeded", JSON.stringify(next.result));
  assert.equal(next.routes, 2, "one swim to the shore, then the asked route");
  assert.equal(next.afloat, false);
});

// Land east of the sea with its top at the water's level, so the boat's rider gets off onto it.
const EAST_BANK = cellsIn([13, 63, -12], [24, 63, 12], "air");
for (const ticksPerSecond of [20, 10]) {
  test(`next action from an afloat arrival in a boat: the next navigate to land rows there from the seat (${ticksPerSecond} tps)`, async () => {
    const harness = seaOverHollows({ ticksPerSecond, cells: EAST_BANK, dry: true, physics: true });
    using _installed = harness.clock.install();
    await seatInBoat(harness);
    assert.equal((await walk(harness)).afloat, true);
    const next = await walk(harness, { x: 18, y: 63, z: 0, range: 2 }, async () => {
      harness.bot.entity.position.set(18.5, 63, 0.5);
      return { status: "completed", elapsedMs: 5 };
    });
    assert.equal(next.result.status, "succeeded", JSON.stringify(next.result));
    assert.ok((next.result.navigation.boatBlocks ?? 0) >= 8, `rowed ${next.result.navigation.boatBlocks} blocks`);
    assert.equal(next.afloat, false);
    assert.equal(harness.bot.vehicle, null, "off the boat at the bank");
    assert.equal(harness.server.packets.filter((packet) => packet.name === "use_item").length, 0, "no second boat was put in");
  });
}
