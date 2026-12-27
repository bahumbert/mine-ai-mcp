/**
 * A covered head whose block stays: lava the dig would let in (final review s2 B1, plan 2026-12-24-level6-f-fixes T6) or
 * another owner's guarded block (plan 2026-12-25-collab-after-trust Task 1c). The bot digs one side's head and feet cell
 * and steps there. The bot stands at (0.5, 64, 0.5), its head cell
 * is (0, 65, 0) and its floor y 63. The fake's lava flows as the game's does, so each lava cell is walled with stone on
 * its open sides: a pocket in rock, which only a dig lets out.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Vec3 } from "vec3";
import { z } from "zod";
import { BodyAbort } from "../../session/abort.js";
import { actionResultSchema, defineAction } from "../../actions/action.js";
import { createNavigateAction } from "../../actions/navigate/navigate.js";
import { createPlaceBlockAction } from "../../actions/place-block/place-block.js";
import { createNavigationRuntime } from "../../navigation/index.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { advanceUntil, buriedBody, type BuriedBody, type BuriedBodyOptions, HEAD, reflexRun } from "../../test-support/buried-body.js";
import { claimsHeldBy, THEO_SIGN } from "../../test-support/chest-grant-scene.js";
import { sendCellStates } from "../../test-support/fake-bot/fake-server-digging.js";
import { itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { setAir } from "../../test-support/water.js";
import { roomClaim } from "../../test-support/room-claim.js";
import { guardedBreak } from "../../world/chest-owner.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { attachBreathReflex } from "./breath.js";

type Cells = Record<string, string>;

const LAVA_PREMISE = /gravel at 0 65 0 fills the bot's head, and digging it would let lava in, and no side way out is safe.*Move out of this block\./;
const SIDE_COLUMNS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/** Sides of the bot's column, feet and head height, made of `block`. */
function sidesOf(block: string, columns: readonly (readonly [number, number])[] = SIDE_COLUMNS): Cells {
  return Object.fromEntries(columns.flatMap(([x, z]) => [[`${x},64,${z}`, block], [`${x},65,${z}`, block]]));
}

/** Every side but +x is bedrock: the way out to +x is the only one there is to judge. */
const ONLY_EAST = sidesOf("bedrock", SIDE_COLUMNS.slice(1));

/** A body with gravel at its eyes in the world `cells` give, moving as its controls say, with the positions it dug. */
function lavaBody(t: Parameters<typeof buriedBody>[0], cells: Cells, options: BuriedBodyOptions = {}) {
  const body = buriedBody(t, "gravel", { walks: true, ...options });
  setCells(body, cells);
  const dug: string[] = [];
  body.bot.on("diggingCompleted", (block) => void dug.push(`${block.position.x},${block.position.y},${block.position.z}`));
  return { ...body, dug };
}

/** The server's blocks at `cells`, told to the client; a lava cell's open sides and floor are walled with stone. */
function setCells(body: BuriedBody, cells: Cells): void {
  const { world } = body.harness;
  const at = Object.entries(cells).map(([key, name]) => {
    const [x, y, z] = key.split(",").map(Number) as [number, number, number];
    world.setCell(new Vec3(x, y, z), name);
    return new Vec3(x, y, z);
  });
  const walls = at
    .filter((cell) => world.blockAt(cell)?.name === "lava")
    .flatMap((cell) => [...SIDE_COLUMNS.map(([x, z]) => cell.offset(x, 0, z)), cell.offset(0, -1, 0)])
    .filter((cell) => world.blockAt(cell)?.name === "air");
  for (const cell of walls) world.setCell(cell, "stone");
  if (at.length > 0) sendCellStates(body.bot, world, [...at, ...walls]);
}

/** The column the body's centre is in, as `x,z`. */
const column = (body: BuriedBody) => `${Math.floor(body.entity.position.x)},${Math.floor(body.entity.position.z)}`;
const controlsHeld = (body: BuriedBody) => Object.entries(body.bot.controlState).filter(([, on]) => on).map(([name]) => name);

for (const ticksPerSecond of [20, 10]) {
  for (const [where, cells] of [
    ["over the head", { "0,66,0": "lava" }],
    ["on the falling column", { "0,66,0": "gravel", "0,67,0": "lava" }],
    ["beside the falling column", { "0,66,0": "gravel", "1,66,0": "lava" }],
  ] as const) {
    test(`lava ${where}: the head block stays and the bot steps to an open side (${ticksPerSecond} tps)`, async (t) => {
      // The bot's own feet cell holds gravel too, as a column that fell on it does.
      using body = lavaBody(t, { "0,64,0": "gravel", ...cells }, { ticksPerSecond });
      await reflexRun(body, 20_000);
      assert.equal(body.outcomes[0]?.kind, "freed");
      assert.deepEqual(body.starts, [], "an open side is walked into, nothing is dug");
      assert.notEqual(column(body), "0,0");
      assert.equal(body.bot.blockAt(HEAD)?.name, "gravel");
      assert.deepEqual(controlsHeld(body), []);
    });
  }

  test(`lava beside the head: one side's head cell then feet cell are dug, and the bot steps there (${ticksPerSecond} tps)`, async (t) => {
    using body = lavaBody(t, { "0,64,0": "gravel", ...sidesOf("dirt"), "1,65,0": "lava" }, { ticksPerSecond });
    await reflexRun(body, 30_000);
    assert.equal(body.outcomes[0]?.kind, "freed");
    assert.equal(body.dug.length, 2, body.dug.join(" "));
    const [x, , z] = body.dug[0]!.split(",");
    assert.deepEqual(body.dug, [`${x},65,${z}`, `${x},64,${z}`], "head cell first, so nothing above the feet cell drops");
    assert.notEqual(`${x},${z}`, "1,0", "the lava's own cell is no way out");
    assert.equal(column(body), `${x},${z}`);
    assert.equal(body.bot.blockAt(HEAD)?.name, "gravel");
  });

  test(`lava that arrives after the first dig stops the next one: the bot steps aside instead (${ticksPerSecond} tps)`, async (t) => {
    using body = lavaBody(t, {}, { ticksPerSecond });
    body.bot.on("diggingCompleted", () => {
      if (body.dug.length === 1) setCells(body, { "0,65,0": "gravel", "0,66,0": "lava" });
    });
    await reflexRun(body, 20_000);
    assert.equal(body.outcomes[0]?.kind, "freed");
    assert.deepEqual(body.dug, ["0,65,0"]);
    assert.notEqual(column(body), "0,0");
  });

  // Stone by hand takes 150 ticks: longer than the window the head's own gravel would give (100).
  test(`a side dig longer than the head's is not cut by the no-progress limit (${ticksPerSecond} tps)`, async (t) => {
    using body = lavaBody(t, { ...ONLY_EAST, "1,64,0": "stone", "0,66,0": "lava" }, { ticksPerSecond });
    await reflexRun(body, 40_000);
    assert.deepEqual([body.outcomes[0]?.kind, body.outcomes[0]?.limit], ["freed", undefined]);
    assert.deepEqual(body.dug, ["1,64,0"]);
  });
}

test("the control of the refusals below: a clean side to the east is taken", async (t) => {
  using body = lavaBody(t, { ...ONLY_EAST, "1,64,0": "dirt", "1,65,0": "dirt", "0,66,0": "lava" });
  await reflexRun(body, 20_000);
  assert.equal(body.outcomes[0]?.kind, "freed");
  assert.deepEqual(body.dug, ["1,65,0", "1,64,0"]);
});

/** A safe way out the health left does not cover: the premise says so, never that no side is safe. */
const SLOW_PREMISE = /digging it would let lava in, and every safe side way out takes longer to dig than the health left lasts.*Move out of this block\./;

/** One defect each on the control's only way out; the first row has no way out at all. */
const REFUSED_SIDES: ReadonlyArray<{ readonly name: string; readonly cells: Cells; readonly arrange?: (body: BuriedBody) => void; readonly premise?: RegExp }> = [
  { name: "every side bedrock, this one too", cells: sidesOf("bedrock") },
  { name: "no solid floor", cells: { "1,63,0": "air" } },
  { name: "a gravel floor over air", cells: { "1,63,0": "gravel", "1,62,0": "air" } },
  { name: "a magma floor", cells: { "1,63,0": "magma_block" } },
  { name: "fire in its feet cell", cells: { "1,64,0": "fire" } },
  { name: "a cobweb in its head cell", cells: { "1,65,0": "cobweb" } },
  { name: "lava in its feet cell", cells: { "1,64,0": "lava" } },
  { name: "lava beside its head cell", cells: { "2,65,0": "lava" } },
  { name: "lava beside its feet cell", cells: { "1,64,1": "lava" } },
  { name: "lava above its head cell", cells: { "1,66,0": "lava" } },
  { name: "a falling block above its head cell", cells: { "1,66,0": "gravel" } },
  // The same stopgap as `dropNextBlock`: the entity's name is the registry's, unmeasured above a head.
  { name: "a block still falling over it", cells: {}, arrange: (body) => void body.harness.entities.spawn({ name: "falling_block", position: new Vec3(1.5, 66.5, 0.5) }) },
  { name: "an unloaded cell beside it", cells: { "2,65,0": "void" } },
  {
    name: "another owner's region",
    cells: {},
    arrange: (body) => setProtectedRegionsProvider(body.bot, () => [
      protectedRegion({ regionId: 1, dimension: "overworld", min: new Vec3(1, 64, 0), max: new Vec3(1, 64, 0), owner: "Alice", label: "house" }),
    ]),
  },
  { name: "digs longer than the bot lives (stone by hand, twice)", cells: { "1,64,0": "stone", "1,65,0": "stone" }, premise: SLOW_PREMISE },
  { name: "too little health left for the digs", cells: {}, arrange: (body) => void (body.bot.health = 2), premise: SLOW_PREMISE },
];

for (const { name, cells, arrange, premise = LAVA_PREMISE } of REFUSED_SIDES) {
  test(`a side way out is refused for ${name}: the reflex stands down and names the lava`, async (t) => {
    using body = lavaBody(t, { ...ONLY_EAST, "1,64,0": "dirt", "1,65,0": "dirt", "0,66,0": "lava", ...cells });
    arrange?.(body);
    await reflexRun(body, 2_000, () => false);
    assert.deepEqual(body.claims, []);
    assert.deepEqual(body.starts, []);
    assert.match(body.decisions.at(-1) ?? "", premise);
  });
}

// A block another owner guards is refused as a protected region's is (`guardedBreak`, as the roof dig and the shaft ask).
// Theo's room (x 0..2, y 63..66, z 0..2) is a sign claim, in no protected region.
for (const [where, chest] of [["feet", "1,64,0"], ["head", "1,65,0"]] as const) {
  test(`a side way out is refused for another owner's guarded chest in its ${where} cell: nothing is dug and the reflex names the lava`, async (t) => {
    using body = lavaBody(t, { ...ONLY_EAST, "1,64,0": "dirt", "1,65,0": "dirt", "0,66,0": "lava", [chest]: "chest" });
    await claimsHeldBy(temporaryBotData({ closeAfter: t }), body.bot, "Theo");
    await reflexRun(body, 2_000, () => false);
    assert.deepEqual([body.claims, body.starts, body.dug], [[], [], []]);
    assert.match(body.decisions.at(-1) ?? "", LAVA_PREMISE);
  });
}

test("a side way out is taken on the other side when the quicker one holds another owner's chest", async (t) => {
  // East is one dig (the chest), west two logs: east would be the quicker side.
  using body = lavaBody(t, { ...sidesOf("bedrock", SIDE_COLUMNS.slice(2)), "1,64,0": "chest", "-1,64,0": "oak_log", "-1,65,0": "oak_log", "0,66,0": "lava" });
  await claimsHeldBy(temporaryBotData({ closeAfter: t }), body.bot, "Theo");
  await reflexRun(body, 20_000);
  assert.equal(body.outcomes[0]?.kind, "freed");
  assert.deepEqual([body.dug, column(body)], [["-1,65,0", "-1,64,0"], "-1,0"]);
});

/** A claimed door above the head: the block under a door is its owner's, whatever it is, so the head's gravel is Theo's. */
async function headUnderTheosDoor(t: TestContext, body: BuriedBody): Promise<void> {
  await claimsHeldBy(temporaryBotData({ closeAfter: t }), body.bot, "Theo", { ...roomClaim("Theo"), door: { x: 0, y: 66, z: 0 } });
}

// The decision is JSON: the owner's name is quoted inside it.
const THEOS_GRAVEL = String.raw`it is \\"Theo\\"'s gravel: leave it`;
const GUARDED_HEAD = String.raw`gravel at 0 65 0 fills the bot's head, and `;

for (const ticksPerSecond of [20, 10]) {
  test(`a covering block another owner guards is not dug: the bot digs a side column and steps there (${ticksPerSecond} tps)`, async (t) => {
    using body = lavaBody(t, { ...ONLY_EAST, "1,64,0": "dirt", "1,65,0": "dirt" }, { ticksPerSecond });
    await headUnderTheosDoor(t, body);
    await reflexRun(body, 20_000);
    assert.equal(body.outcomes[0]?.kind, "freed");
    assert.deepEqual([body.dug, column(body), body.bot.blockAt(HEAD)?.name], [["1,65,0", "1,64,0"], "1,0", "gravel"]);
    assert.match(body.decisions[0] ?? "", new RegExp(`${THEOS_GRAVEL}, so it leaves that block and moves its head clear of it`));
    assert.deepEqual(controlsHeld(body), []);
  });
}

const GUARDED_WITHOUT_A_WAY: ReadonlyArray<{ readonly name: string; readonly cells: Cells; readonly health?: number; readonly why: string }> = [
  { name: "no safe side", cells: sidesOf("bedrock"), why: "no side way out is safe" },
  { name: "too little health left for the side digs", cells: { ...ONLY_EAST, "1,64,0": "dirt", "1,65,0": "dirt" }, health: 2, why: "every safe side way out takes longer to dig than the health left lasts" },
];

for (const { name, cells, health, why } of GUARDED_WITHOUT_A_WAY) {
  test(`a guarded covering block and ${name}: the reflex stands down and says whose the block is, never lava`, async (t) => {
    using body = lavaBody(t, cells);
    await headUnderTheosDoor(t, body);
    if (health !== undefined) body.bot.health = health;
    await reflexRun(body, 2_000, () => false);
    assert.deepEqual([body.claims, body.starts], [[], []]);
    assert.match(body.decisions.at(-1) ?? "", new RegExp(`${GUARDED_HEAD}${THEOS_GRAVEL}, and ${why}: the head stays covered. Move out of this block.`));
    assert.doesNotMatch(body.decisions.join(" "), /lava/);
  });
}

// `guardedBreak` is a break rule: a cell the way out does not dig is only walked into.
for (const [where, y] of [["feet", 64], ["head", 65]] as const) {
  test(`another owner's sign in the side column's ${where} cell, not dug, does not refuse that column`, async (t) => {
    using body = lavaBody(t, { ...ONLY_EAST, "0,66,0": "lava", [`1,${y},0`]: "oak_wall_sign" });
    const sign = { ...THEO_SIGN, position: { x: 1, y, z: 0 }, block: "oak_wall_sign" };
    await claimsHeldBy(temporaryBotData({ closeAfter: t }), body.bot, "Theo", roomClaim("Theo"), sign);
    assert.match(guardedBreak(body.bot, sign.position) ?? "", /^it is "Theo"'s oak_wall_sign: leave it$/u, "the sign cell is guarded");
    await reflexRun(body, 20_000);
    assert.equal(body.outcomes[0]?.kind, "freed");
    assert.deepEqual([body.dug, column(body)], [[], "1,0"]);
  });
}

// A protected region keeps main's rule: it is asked of both cells, dug or not.
test("another owner's region over an open side cell still refuses that column", async (t) => {
  using body = lavaBody(t, { ...ONLY_EAST, "0,66,0": "lava" });
  setProtectedRegionsProvider(body.bot, () => [
    protectedRegion({ regionId: 1, dimension: "overworld", min: new Vec3(1, 65, 0), max: new Vec3(1, 65, 0), owner: "Alice", label: "house" }),
  ]);
  await reflexRun(body, 2_000, () => false);
  assert.deepEqual(body.claims, []);
  assert.match(body.decisions.at(-1) ?? "", LAVA_PREMISE);
});

// Only another owner's block is the way out: the reflex leaves the body to the model (the end a protected region has).
for (const ticksPerSecond of [20, 10]) {
  test(`after the stand-down on a guarded block the body is free: one decision, a block placed elsewhere, a navigate that ends (${ticksPerSecond} tps)`, async (t) => {
    // Bedrock at the feet of every side, the east head cell open: no column to stand in, one cell to place into.
    const cells = { ...sidesOf("bedrock"), "1,65,0": "air" };
    using body = lavaBody(t, cells, { ticksPerSecond });
    await headUnderTheosDoor(t, body);
    body.harness.inventory.updateSlot(38, itemOf(body.bot.registry, "cobblestone", 4));
    await using navigation = createNavigationRuntime(body.bot);
    const control = attachBreathReflex(body.bot, body.reflex);
    await body.clock.advance(body.ticksMs(200));
    assert.deepEqual([body.claims, body.decisions.length, body.reflex.runner.status().owner], [[], 1, "idle"]);
    const place = createPlaceBlockAction(body.bot, navigation, temporaryBotData({ closeAfter: t }));
    const placed = await body.clock.settle(body.reflex.runner.run(place, { block_name: "cobblestone", x: 1, y: 65, z: 0 }, new AbortController().signal), 10_000);
    assert.equal(placed.result.status, "succeeded", JSON.stringify(placed.result));
    const walk = createNavigateAction(body.bot, navigation);
    const walked = await body.clock.settle(body.reflex.runner.run(walk, { x: 4, y: 64, z: 0, range: 0 }, new AbortController().signal), 60_000);
    assert.equal(walked.result.status, "failed", JSON.stringify(walked.result));
    assert.deepEqual([body.claims, body.decisions.length, body.bot.blockAt(HEAD)?.name], [[], 1, "gravel"]);
    assert.equal(body.reflex.runner.status().owner, "idle");
    await control[Symbol.asyncDispose]();
  });
}

// The health budget holds the digs' own time, not the answer margin a dig's wait carries (about 20 ticks a dig).
test("a side whose two digs take a few ticks is taken with three hearts left", async (t) => {
  using body = lavaBody(t, { ...ONLY_EAST, "1,64,0": "dirt", "1,65,0": "dirt", "0,66,0": "lava" });
  body.bot.health = 6;
  await reflexRun(body, 20_000);
  assert.equal(body.outcomes[0]?.kind, "freed");
  assert.deepEqual(body.dug, ["1,65,0", "1,64,0"]);
});

test("an open side is walked into with half a heart left: there is nothing to dig", async (t) => {
  using body = lavaBody(t, { "0,66,0": "lava" });
  body.bot.health = 1;
  await reflexRun(body, 20_000);
  assert.equal(body.outcomes[0]?.kind, "freed");
  assert.notEqual(column(body), "0,0");
});

for (const ticksPerSecond of [20, 10]) {
  // Eyes inside a block are not under water: the air does not fall, so the surfacing is never sensed.
  test(`in water with full air and no side way out the reflex stands down and names the lava (${ticksPerSecond} tps)`, async (t) => {
    using body = lavaBody(t, { ...sidesOf("bedrock"), "0,66,0": "lava" }, { walks: false, ticksPerSecond });
    body.entity.isInWater = true;
    setAir(body.bot, 20);
    await reflexRun(body, 2_000, () => false);
    assert.deepEqual(body.claims, []);
    assert.match(body.decisions.at(-1) ?? "", LAVA_PREMISE);
  });
}

for (const ticksPerSecond of [20, 10]) {
  test(`an eye box reaching a lava-backed block in the next column: the bot centres on its own open column (${ticksPerSecond} tps)`, async (t) => {
    using body = lavaBody(t, {}, { ticksPerSecond });
    setCells(body, { "0,65,0": "air", "1,65,0": "gravel", "1,66,0": "lava" });
    body.entity.position.set(0.8, 64, 0.5);
    await reflexRun(body, 10_000);
    assert.equal(body.outcomes[0]?.kind, "freed");
    assert.deepEqual(body.starts, []);
    assert.ok(Math.abs(body.entity.position.x - 0.5) <= 0.2, `ended at x ${body.entity.position.x}`);
    // True for the bot's own column too: the reason never says it goes to a side.
    assert.match(body.decisions[0] ?? "", /digging it would let lava in, so it leaves that block and moves its head clear of it/);
  });

  // The new end state (the bot in another column than it was): the interrupted action runs again from there.
  test(`after the step aside the interrupted action runs again from the new column (${ticksPerSecond} tps)`, async (t) => {
    using body = buriedBody(t, "air", { ticksPerSecond, walks: true });
    let attempts = 0;
    const action = defineAction({
      name: "walk_on", description: "Waits, then succeeds when run again.",
      inputSchema: z.object({}), resultSchema: actionResultSchema({}), formatResult: (result) => result.status,
      execution: { kind: "resumable_task" }, parse: () => ({}),
      begin: () => async (context) => {
        if (++attempts > 1) return { status: "succeeded" as const };
        await new Promise<void>((resolve) => context.signal?.addEventListener("abort", () => resolve(), { once: true }));
        throw context.signal?.reason;
      },
    });
    const running = body.reflex.runner.run(action, {}, new AbortController().signal);
    const control = attachBreathReflex(body.bot, body.reflex);
    await body.clock.advance(100);
    setCells(body, { "0,65,0": "gravel", "0,66,0": "lava" });
    await advanceUntil(body.clock, () => body.outcomes.length > 0, 20_000);
    assert.equal((await body.clock.settle(running, 5_000)).result.status, "succeeded");
    assert.equal(attempts, 2, "the interrupted action ran again");
    assert.deepEqual(body.claims, ["unbury"]);
    assert.notEqual(column(body), "0,0");
    assert.deepEqual(controlsHeld(body), []);
    assert.equal(body.reflex.runner.status().owner, "idle");
    await control[Symbol.asyncDispose]();
  });

  test(`a step aside the body cannot make ends the claim as stuck after three tries, with no control left (${ticksPerSecond} tps)`, async (t) => {
    // Without the physics engine the controls move nothing.
    using body = lavaBody(t, { "0,66,0": "lava" }, { walks: false, ticksPerSecond });
    const added = listenersAddedSince(body.bot);
    await reflexRun(body, 30_000);
    assert.equal(body.outcomes[0]?.kind, "stuck");
    assert.match(body.outcomes[0]?.why ?? "", /digging it would let lava in, and the step aside did not get there/);
    assert.deepEqual(controlsHeld(body), []);
    assert.deepEqual([added("diggingCompleted"), body.clock.pendingGlobalTimers()], [0, 0]);
  });

  test(`a cancel in the middle of the step aside releases the controls and leaves nothing behind (${ticksPerSecond} tps)`, async (t) => {
    using body = lavaBody(t, { "0,66,0": "lava" }, { walks: false, ticksPerSecond });
    const control = attachBreathReflex(body.bot, body.reflex);
    // Taken once attached: the driver's own tick pacer stays until the driver closes, the step's listeners do not.
    const added = listenersAddedSince(body.bot);
    await advanceUntil(body.clock, () => controlsHeld(body).length > 0, 5_000);
    assert.ok(controlsHeld(body).length > 0, "the step is under way");
    void body.reflex.cancel("breath_reflex", new BodyAbort({ kind: "cancelled", by: "runtime" }, "Stopped by the test."));
    await body.clock.advance(50);
    assert.deepEqual(controlsHeld(body), []);
    assert.equal(body.reflex.runner.status().owner, "idle");
    await control[Symbol.asyncDispose]();
    // Past the step's own bound.
    await body.clock.advance(5_000);
    assert.deepEqual([added("diggingCompleted"), added("physicsTick"), body.clock.pendingGlobalTimers()], [0, 0, 0]);
    assert.deepEqual(controlsHeld(body), []);
  });

  test(`a server that stops as the step aside begins: the claim ends within its bounds, with no control left (${ticksPerSecond} tps)`, async (t) => {
    using body = lavaBody(t, { "0,66,0": "lava" }, { ticksPerSecond });
    const control = attachBreathReflex(body.bot, body.reflex);
    await advanceUntil(body.clock, () => controlsHeld(body).length > 0, 5_000);
    body.harness.server.stop();
    await advanceUntil(body.clock, () => body.outcomes.length > 0, 60_000);
    assert.ok(body.outcomes.length > 0, "the claim ended");
    assert.notEqual(body.outcomes[0]?.kind, "freed", "a head is not confirmed free on a stopped clock");
    assert.deepEqual(controlsHeld(body), []);
    assert.equal(body.reflex.runner.status().owner, "idle");
    await control[Symbol.asyncDispose]();
  });

  test(`in water with low air and no side way out the bot surfaces (${ticksPerSecond} tps)`, async (t) => {
    using body = lavaBody(t, { ...sidesOf("bedrock"), "0,66,0": "lava" }, { walks: false, ticksPerSecond });
    body.entity.isInWater = true;
    setAir(body.bot, 4);
    const control = attachBreathReflex(body.bot, body.reflex);
    await advanceUntil(body.clock, () => body.claims.length > 0, 2_000);
    assert.deepEqual(body.claims, ["surface"]);
    // The clock goes on while the surfacing stops: its roof dig may still be turning to look.
    await body.clock.settle(Promise.resolve(control[Symbol.asyncDispose]()), 30_000);
  });
}
