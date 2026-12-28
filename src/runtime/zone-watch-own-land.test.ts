/** The bot's own land against another's rows (review 2026-12-28 B1): the zone pass's rows, and what stays open. */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { buildStructure, productionPhysics } from "../actions/build-structure/build-structure.js";
import { parseBuildStructureRequest } from "../actions/build-structure/contract.js";
import { createNavigationRuntime, type NavigationRuntime } from "../navigation/index.js";
import { createFakeClock } from "../test-support/fake-bot/index.js";
import { BOT, DIMENSION, doors, p, tellPlot, zoneScene, type Point, type Zone } from "../test-support/zone-watch-scene.js";
import { blockingRegionAt, regionChangeRefusal } from "../world/protected-regions.js";

const SERVER_ANSWER_MS = 5_000;
const HOME = p(0, 64, 0);
const FARM = p(17, 63, 0);
const HOME_ROW = "TestBot home 0 0";
const FARM_ROW = "TestBot farm 17 0";

/** Ayla's claim as the sign watch records it: its sign by the door, its box from `min` to `max`. */
interface Claim {
  readonly door: Point;
  readonly sign: Point;
  readonly kind: "area" | "structure";
  readonly min: Point;
  readonly max: Point;
}

/** An unclosed house: the area claims 9 blocks each way round its sign (`DEFAULT_SIGN_SETTINGS`). */
const openHouse = (door: Point, signX: number): Claim => {
  const sign = p(signX, door.y, door.z);
  return { door, sign, kind: "area", min: p(sign.x - 9, sign.y - 9, sign.z - 9), max: p(sign.x + 9, sign.y + 9, sign.z + 9) };
};

const BESIDE_HOME = openHouse(p(14, 64, 0), 15);
const BESIDE_FARM = openHouse(p(33, 64, 0), 32);
const ON_OWN_DOOR: Claim = { door: HOME, sign: p(1, 64, 0), kind: "structure", min: p(-3, 63, -4), max: p(3, 68, 4) };

/** `added`: Ayla's row, its box cut clear of the bot's land; none where her door is on that land. */
const CASES = [
  { name: "an open house beside the home", claim: BESIDE_HOME, farm: false, own: [p(8, 63, 0), p(10, 63, 0)], added: ["Ayla box 11 -9 seen village"], theirs: p(11, 63, 0) },
  { name: "an open house beside the farm", claim: BESIDE_FARM, farm: true, own: [p(23, 63, 0)], added: ["Ayla box 24 -9 seen village"], theirs: p(24, 63, 0) },
  { name: "a sign naming another beside the bot's own door", claim: ON_OWN_DOOR, farm: false, own: [p(0, 63, 1), p(4, 63, 0)], added: [], theirs: null },
] as const;

/** A bot standing at `beside` with cobblestone, its own home (and farm) stored, and Ayla's claim remembered. */
async function ownLand(t: TestContext, claim: Claim, beside: Point, farm: boolean): Promise<Zone> {
  const z = await zoneScene(t, {
    cells: doors(claim.door), feet: new Vec3(beside.x + 0.5, 64, beside.z - 1.5),
    carried: { cobblestone: 8 }, clock: createFakeClock({ mode: "mocked" }),
  });
  const mine = { dimension: DIMENSION, owner: BOT, reason: "own land", createdBy: BOT };
  await z.store.protectPlot({ ...mine, kind: "home", centre: HOME, label: "home" });
  if (farm) await z.store.protectPlot({ ...mine, kind: "farm", centre: FARM, label: "farm" });
  const { door, sign, kind, min, max } = claim;
  z.signs.record(
    { dimension: DIMENSION, position: sign, block: "oak_sign", front: ["Ayla", "", "", ""], back: ["", "", "", ""] },
    { owner: "Ayla", kind, pending: false, min, max, door }, new Date("2026-12-28T10:00:00.000Z"),
  );
  await z.signs.settled();
  return z;
}

/** build_structure of one cobblestone on each of the cells, through the production physics. */
async function build(z: Zone, cells: readonly Point[]) {
  using _timers = z.harness.clock.install();
  const request = parseBuildStructureRequest({ blocks: cells.map((cell) => ({ ...cell, block_name: "cobblestone" })) });
  const physics = productionPhysics(z.harness.bot, {} as NavigationRuntime, request);
  return z.harness.clock.settle(buildStructure(z.harness.bot, request, {}, physics), SERVER_ANSWER_MS);
}

/** Every change on the bot's own ground is free, and a build of the cell above it succeeds. */
async function assertOwnGroundFree(z: Zone, cells: readonly Point[]): Promise<void> {
  for (const cell of cells) {
    assert.equal(z.refusal(cell), null, `dig ${cell.x} ${cell.z}`);
    assert.equal(regionChangeRefusal(z.harness.bot, cell, "placement"), null, `placement ${cell.x} ${cell.z}`);
  }
  const above = p(cells[0]!.x, 64, cells[0]!.z);
  const built = await build(z, [above]);
  assert.equal(built.status, "succeeded", JSON.stringify(built));
}

for (const { name, claim, farm, own, added, theirs } of CASES) {
  test(`${name} stores no row over the bot's own ground, and the ground stays open`, async (t) => {
    const z = await ownLand(t, claim, own[0], farm);
    const rows = [HOME_ROW, ...(farm ? [FARM_ROW] : []), ...added];
    await z.zones.passNow();
    assert.deepEqual(z.rows(), rows);
    if (theirs !== null) assert.match(z.refusal(theirs) ?? "", /owner "Ayla"/, "the house keeps the ground outside the bot's land");
    for (const cell of own) assert.equal(blockingRegionAt(z.harness.bot, cell), null, `bucket or animal ${cell.x} ${cell.z}`);
    await assertOwnGroundFree(z, own);
    await z.zones.passNow();
    assert.deepEqual(z.rows(), rows, "a second pass adds and drops nothing");
  });
}

/**
 * A closed house over or under the home plot's own columns (rows 60..74): only shared blocks cut it (review 2026-12-28
 * F1). `theirs` stays refused, `open` is the bot's own block nearest the house.
 */
const OVER_AND_UNDER = [
  { name: "on a hill over the home", door: p(6, 90, 0), min: p(2, 89, -4), max: p(10, 95, 4), rows: [89, 95], theirs: p(6, 91, 2), open: p(6, 74, 2) },
  { name: "partly at the home's heights", door: p(6, 76, 0), min: p(2, 72, -4), max: p(10, 81, 4), rows: [75, 81], theirs: p(6, 75, 2), open: p(6, 74, 2) },
  { name: "in a cellar under the home", door: p(6, 56, 0), min: p(2, 55, -4), max: p(10, 62, 4), rows: [55, 59], theirs: p(6, 59, 2), open: p(6, 60, 2) },
] as const;

for (const { name, door, min, max, rows, theirs, open } of OVER_AND_UNDER) {
  test(`a neighbour's house ${name} keeps its box over the bot's own columns`, async (t) => {
    const z = await ownLand(t, { door, sign: p(door.x + 1, door.y, door.z), kind: "structure", min, max }, p(8, 63, 0), false);
    await z.zones.passNow();
    assert.deepEqual(z.rows(), [HOME_ROW, "Ayla box 2 -4 seen village"]);
    const box = z.store.list()[1]!;
    assert.deepEqual([box.min.y, box.max.y], rows);
    assert.match(z.refusal(theirs) ?? "", /owner "Ayla"/);
    await assertOwnGroundFree(z, [open]);
    await z.zones.passNow();
    assert.deepEqual([z.rows(), z.store.list()[1]!.regionId], [[HOME_ROW, "Ayla box 2 -4 seen village"], box.regionId], "a second pass adds and drops nothing");
  });
}

test("a neighbour's house partly beside the home and higher keeps its ground beside the home at every height", async (t) => {
  // The home plot reaches x 10, rows 60..74; the room x 8..16, rows 72..81.
  const claim: Claim = { door: p(14, 76, 0), sign: p(15, 76, 0), kind: "structure", min: p(8, 72, -4), max: p(16, 81, 4) };
  const z = await ownLand(t, claim, p(8, 63, 0), false);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), [HOME_ROW, "Ayla box 11 -4 seen village"]);
  assert.match(z.refusal(p(13, 73, 0)) ?? "", /owner "Ayla"/);
});

test("a claim's box stored over the bot's own ground before is dropped by the next pass", async (t) => {
  const z = await ownLand(t, BESIDE_HOME, p(8, 63, 0), false);
  const { min, max, door } = BESIDE_HOME;
  await z.store.protect({ dimension: DIMENSION, min, max, door, owner: "Ayla", label: "home", reason: "seen", createdBy: BOT, seen: true });
  await z.zones.passNow();
  assert.deepEqual(z.rows(), [HOME_ROW, "Ayla box 11 -9 seen village"]);
});

/** Ayla's closed house 14 east of the home, over x 11..18: clear of the home plot (to x 10). */
const CLOSED: Claim = { door: p(14, 64, 0), sign: p(15, 64, 0), kind: "structure", min: p(11, 63, -4), max: p(18, 68, 4) };

/** A plain box of the bot's own from `minX` to `maxX` (`protect_region`), over part of that house. */
const ownBox = (z: Zone, minX: number, maxX: number) =>
  z.store.protect({ dimension: DIMENSION, min: p(minX, 60, -2), max: p(maxX, 66, 2), owner: BOT, label: "stone wall", reason: "own build", createdBy: BOT });

/** Ayla's claim on the closed house again, its room now reaching to `maxX`. */
async function claimGrownTo(z: Zone, maxX: number): Promise<void> {
  const { door, sign, kind, min, max } = CLOSED;
  z.signs.record(
    { dimension: DIMENSION, position: sign, block: "oak_sign", front: ["Ayla", "", "", ""], back: ["", "", "", ""] },
    { owner: "Ayla", kind, pending: false, min, max: p(maxX, max.y, max.z), door }, new Date("2026-12-28T11:00:00.000Z"),
  );
  await z.signs.settled();
}

/** Each stored row as `owner min.x max.x`. */
const spans = (z: Zone) => z.store.list().map((row) => `${row.owner} ${row.min.x} ${row.max.x}`);

test("a box of the bot's own stored after a neighbour's seen box neither drops nor cuts it, until the box is rewritten (review 2026-12-28 F3)", async (t) => {
  const z = await ownLand(t, CLOSED, p(8, 63, 0), false);
  await z.zones.passNow();
  await ownBox(z, 16, 20);
  const stored = z.store.list().map((row) => row.regionId);
  for (const pass of ["first", "second"]) {
    await z.zones.passNow();
    assert.deepEqual(z.store.list().map((row) => row.regionId), stored, `${pass} pass`);
    assert.match(z.refusal(p(17, 66, 2)) ?? "", /owner "Ayla"/, `${pass} pass`);
  }
  // A grown room's new box is cut by what was older than the row it replaces. Its row is younger than the bot's box, so
  // the pass after cuts it (known limit, `land-plots.md`).
  await claimGrownTo(z, 19);
  await z.zones.passNow();
  assert.deepEqual(spans(z), ["TestBot -10 10", "TestBot 16 20", "Ayla 11 19"]);
  await z.zones.passNow();
  assert.deepEqual(spans(z), ["TestBot -10 10", "TestBot 16 20", "Ayla 11 15"]);
});

test("a box of the bot's own stored before a neighbour's seen box drops it, and the claim is written cut clear", async (t) => {
  const z = await ownLand(t, CLOSED, p(8, 63, 0), false);
  await ownBox(z, 16, 20);
  const { min, max, door } = CLOSED;
  await z.store.protect({ dimension: DIMENSION, min, max, door, owner: "Ayla", label: "home", reason: "seen", createdBy: BOT, seen: true });
  await z.zones.passNow();
  assert.deepEqual(spans(z), ["TestBot -10 10", "TestBot 16 20", "Ayla 11 15"]);
});

/** A leveling margin of the bot's own, left behind by a killed job, clear of its home plot (to x 10). */
async function leftMargin(z: Zone, minX: number, maxX: number): Promise<void> {
  await z.store.protect({ dimension: DIMENSION, min: p(minX, 56, -12), max: p(maxX, 70, 12), owner: BOT, label: "leveling 9x9", reason: "margin", createdBy: BOT });
}

/** A margin over the door of the open house beside the home, left before the first pass or after the house was stored. */
const OVER_THEIR_DOOR = [
  { name: "cuts no part of their house's box", stored: false, rows: [HOME_ROW, "TestBot box 13 -12", "Ayla box 11 -9 seen village"] },
  { name: "drops no box stored before it", stored: true, rows: [HOME_ROW, "Ayla box 11 -9 seen village", "TestBot box 13 -12"] },
] as const;

for (const { name, stored, rows } of OVER_THEIR_DOOR) test(`a leveling margin over a neighbour's door ${name}`, async (t) => {
  const z = await ownLand(t, BESIDE_HOME, p(8, 63, 0), false);
  if (stored) await z.zones.passNow();
  await leftMargin(z, 13, 30);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), rows);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), rows, "a second pass adds and drops nothing");
});

test("a leveling margin takes no ground of a neighbour's home plot: it is stored whole, not as the claim's box", async (t) => {
  const claim = openHouse(p(30, 64, 0), 31);
  const z = await ownLand(t, claim, p(8, 63, 0), false);
  await leftMargin(z, 34, 44);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), [HOME_ROW, "TestBot box 34 -12", "Ayla home 30 0 seen"]);
});

test("a member's told home plot written over the bot's own built box leaves the box open and keeps the rest", async (t) => {
  const own = p(10, 63, 0);
  const theirs = p(15, 63, 0);
  const z = await zoneScene(t, { cells: {}, feet: new Vec3(own.x + 0.5, 64, own.z - 1.5), clock: createFakeClock({ mode: "mocked" }) });
  await z.store.protect({ dimension: DIMENSION, min: p(8, 60, -2), max: p(12, 66, 2), owner: BOT, label: "stone wall", reason: "own build", createdBy: BOT });
  const told = await tellPlot(z.store, "Ayla", "home", p(14, 64, 0)); // the village stores it over the box (village run H5)
  assert.equal(told.kind, "created", JSON.stringify(told));
  assert.match(z.refusal(theirs) ?? "", /owner "Ayla"/, "the plot keeps the ground outside the bot's box");
  await using navigation = createNavigationRuntime(z.harness.bot);
  using _timers = z.harness.clock.install();
  const request = parseBuildStructureRequest({ blocks: [{ ...own, block_name: "air" }] });
  const physics = productionPhysics(z.harness.bot, navigation, request);
  const dug = await z.harness.clock.settle(buildStructure(z.harness.bot, request, {}, physics), 60_000); // a real dig by hand, not one placement
  assert.equal(dug.status, "succeeded", JSON.stringify(dug));
  assert.equal(z.harness.bot.blockAt(new Vec3(own.x, own.y, own.z))?.name, "air");
});

test("a box of the bot's own stored after a member's plot opens nothing of that plot", async (t) => {
  const z = await zoneScene(t, { cells: {} });
  const told = await tellPlot(z.store, "Ayla", "home", p(0, 64, 0));
  assert.equal(told.kind, "created", JSON.stringify(told));
  // A `protect_region` over a member's house: the store takes a box over any row.
  await z.store.protect({ dimension: DIMENSION, min: p(7, 56, -8), max: p(23, 70, 8), owner: BOT, label: "stone wall", reason: "own build", createdBy: BOT });
  assert.match(z.refusal(p(8, 64, 0)) ?? "", /owner "Ayla"/);
});

test("a house handed over takes the newcomer's claim once the bot's own row at its door is gone", async (t) => {
  const z = await ownLand(t, ON_OWN_DOOR, p(4, 63, 0), false);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), [HOME_ROW]);
  await z.store.unprotect(z.store.list()[0]!.regionId);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), ["Ayla home 0 0 seen"]);
  assert.match(z.refusal(p(4, 63, 0)) ?? "", /owner "Ayla"/);
});
