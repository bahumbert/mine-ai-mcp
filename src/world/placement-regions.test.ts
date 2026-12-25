import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, type FakeServer } from "../test-support/fake-bot/index.js";
import { placementAt } from "../test-support/placement-request.js";
import { protectedRegion } from "../test-support/protected-region.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { holdRoomClaim } from "../test-support/sign-claim-room.js";
import { pendingLifeSavingPlacements } from "./life-saving-placements.js";
import { placeBlock, placeSolidBlockInto, type InventoryItem } from "./placement.js";
import { regionRefusalText, setProtectedRegionsProvider, type ProtectedRegion } from "./protected-regions.js";

/** Protected regions at placements (plan 2026-11-07-p4-06a-threat T5a, ADR-012): others' regions refuse, the bot's own never. */
const STANDING = new Vec3(3.5, 64, 3.5);
const SERVER_ANSWER_MS = 50;
const CELL = new Vec3(0, 64, 0);
const regionOf = (owner: string, regionId = 7): ProtectedRegion => protectedRegion({
  regionId, dimension: "overworld", min: { x: -1, y: 63, z: -1 }, max: { x: 1, y: 66, z: 1 }, owner, label: "Tom's place",
});

function placer(regions: () => readonly ProtectedRegion[], carried: Record<string, number> = { cobblestone: 1 }) {
  const harness = createFakeBot({
    username: "Ayla",
    gameMode: "creative",
    position: STANDING,
    carried,
    clock: createFakeClock({ mode: "mocked" }),
  });
  setProtectedRegionsProvider(harness.bot, regions);
  const item: InventoryItem = harness.bot.inventory.items()[0]!;
  return { ...harness, item };
}

const placePackets = (server: FakeServer) => server.packets.filter((packet) => packet.name === "block_place").length;

test("a placement into another owner's region is refused with cause policy, naming the region, and sends no packet", async () => {
  const region = regionOf("Tom");
  const { bot, clock, server, world, item } = placer(() => [region]);
  using _timers = clock.install();
  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, CELL)), SERVER_ANSWER_MS);
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") {
    assert.equal(result.cause, "policy");
    assert.ok(result.error.includes(regionRefusalText(region)), result.error);
    assert.match(result.error, /\(0, 64, 0\)/u, "names the cell");
  }
  assert.equal(placePackets(server), 0);
  assert.equal(world.blockAt(CELL)?.name, "air");
  assert.deepEqual(pendingLifeSavingPlacements(bot), []);
});

test("a placement in the bot's own region proceeds (its house build), whatever the owner name's case", async () => {
  const { bot, clock, server, item } = placer(() => [regionOf("ayla")]);
  using _timers = clock.install();
  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, CELL)), SERVER_ANSWER_MS);
  assert.equal(result.kind, "placed");
  assert.equal(placePackets(server), 1);
  assert.deepEqual(pendingLifeSavingPlacements(bot), [], "only a life-saving placement is recorded");
});

test("a region added after the action started refuses its next placement, and the next one outside it proceeds", async () => {
  let regions: readonly ProtectedRegion[] = [];
  const { bot, clock, server, item } = placer(() => regions);
  using _timers = clock.install();
  assert.equal((await clock.settle(placeBlock(bot, placementAt(bot, item, CELL)), SERVER_ANSWER_MS)).kind, "placed");
  regions = [regionOf("Tom")];
  const refused = await clock.settle(placeBlock(bot, placementAt(bot, item, new Vec3(1, 64, 0))), SERVER_ANSWER_MS);
  assert.equal(refused.kind, "failed");
  assert.equal(placePackets(server), 1);
  // The refusal leaves nothing held: the bot's next placement, outside the region, works.
  const outside = await clock.settle(placeBlock(bot, placementAt(bot, item, new Vec3(3, 64, 0))), SERVER_ANSWER_MS);
  assert.equal(outside.kind, "placed");
});

test("every expected cell is checked: a two-cell placement with one foreign cell is refused whole", async () => {
  const { bot, clock, server, item } = placer(() => [regionOf("Tom")]);
  using _timers = clock.install();
  const result = await clock.settle(
    placeBlock(bot, placementAt(bot, item, new Vec3(2, 64, 0), { expectedCells: [new Vec3(2, 64, 0), new Vec3(1, 64, 0)] })),
    SERVER_ANSWER_MS,
  );
  assert.equal(result.kind, "failed");
  assert.equal(placePackets(server), 0);
});

test("placeSolidBlockInto refuses a foreign cell with cause policy and sends no packet", async () => {
  const region = regionOf("Tom");
  const { bot, clock, server, item } = placer(() => [region]);
  using _timers = clock.install();
  const refused = await clock.settle(placeSolidBlockInto(bot, CELL, item), SERVER_ANSWER_MS);
  assert.equal(refused.kind, "failed");
  if (refused.kind === "failed") {
    assert.equal(refused.cause, "policy");
    assert.ok(refused.error.includes(regionRefusalText(region)), refused.error);
  }
  assert.equal(placePackets(server), 0);
});

test("a life-saving placement is refused without the option and placed with it in a foreign region, then recorded", async () => {
  const region = regionOf("Tom", 9);
  const { bot, clock, server, item } = placer(() => [region]);
  using _timers = clock.install();
  const refused = await clock.settle(placeBlock(bot, placementAt(bot, item, CELL)), SERVER_ANSWER_MS);
  assert.equal(refused.kind, "failed");
  assert.deepEqual(pendingLifeSavingPlacements(bot), []);

  const placed = await clock.settle(placeBlock(bot, placementAt(bot, item, CELL, { lifeSaving: true })), SERVER_ANSWER_MS);
  assert.equal(placed.kind, "placed");
  assert.equal(placePackets(server), 1);
  assert.deepEqual(
    pendingLifeSavingPlacements(bot).map(({ cell, block, regionId, kind }) => ({ cell: cell.toString(), block, regionId, kind })),
    [{ cell: CELL.toString(), block: "cobblestone", regionId: 9, kind: "block" }],
  );
});

test("a life-saving placement cut right after the packet left is recorded: the block may stand without the bot knowing", async () => {
  const { bot, clock, item } = placer(() => [regionOf("Tom", 3)]);
  using _timers = clock.install();
  const controller = new AbortController();
  const cut = clock.settle(
    placeBlock(bot, placementAt(bot, item, CELL, { lifeSaving: true, signal: controller.signal, onSent: () => controller.abort(new Error("died")) })),
    SERVER_ANSWER_MS,
  );
  await assert.rejects(cut, /died/u);
  assert.deepEqual(pendingLifeSavingPlacements(bot).map(({ cell, block, regionId }) => [cell.toString(), block, regionId]), [[CELL.toString(), "cobblestone", 3]]);
});

test("a life-saving placement that never left (cut before the send) is not recorded", async () => {
  const { bot, clock, item } = placer(() => [regionOf("Tom", 3)]);
  using _timers = clock.install();
  const controller = new AbortController();
  controller.abort(new Error("died"));
  await assert.rejects(clock.settle(placeBlock(bot, placementAt(bot, item, CELL, { lifeSaving: true, signal: controller.signal })), SERVER_ANSWER_MS), /died/u);
  assert.deepEqual(pendingLifeSavingPlacements(bot), []);
});

test("a life-saving placement in the bot's own region or in no region is not recorded", async () => {
  const { bot, clock, item } = placer(() => [regionOf("Ayla")]);
  using _timers = clock.install();
  assert.equal((await clock.settle(placeBlock(bot, placementAt(bot, item, CELL, { lifeSaving: true })), SERVER_ANSWER_MS)).kind, "placed");
  assert.equal(
    (await clock.settle(placeBlock(bot, placementAt(bot, item, new Vec3(3, 64, 0), { lifeSaving: true })), SERVER_ANSWER_MS)).kind,
    "placed",
  );
  assert.deepEqual(pendingLifeSavingPlacements(bot), []);
});

test("placeSolidBlockInto with lifeSaving places in a foreign region and records the cell", async () => {
  const { bot, clock, item } = placer(() => [regionOf("Tom", 4)]);
  using _timers = clock.install();
  const placed = await clock.settle(placeSolidBlockInto(bot, CELL, item, { lifeSaving: true }), SERVER_ANSWER_MS);
  assert.equal(placed.kind, "placed");
  assert.deepEqual(pendingLifeSavingPlacements(bot).map((entry) => entry.regionId), [4]);
});

// A village wall on the edge of a member's plot (collaboration S5 Task 23): only a placement the build marks as a wall
// cell passes, and only on the plot's outer columns.
const tomsVillageHome: ProtectedRegion = {
  ...regionOf("Tom", 5), min: { x: -2, y: 60, z: -2 }, max: { x: 0, y: 70, z: 2 }, village: true,
  plot: { kind: "home", centre: { x: -1, y: 64, z: 0 } },
};

test("a wall-cell placement passes a village plot's outer column, not one block inward, and only when marked", async () => {
  const { bot, clock, server, item } = placer(() => [tomsVillageHome]);
  using _timers = clock.install();
  const place = (cell: Vec3, extra = {}) => clock.settle(placeBlock(bot, placementAt(bot, item, cell, extra)), SERVER_ANSWER_MS);
  const unmarked = await place(CELL);
  assert.equal(unmarked.kind === "failed" && unmarked.cause, "policy", "an ordinary placement on the edge is refused");
  const inward = await place(new Vec3(-1, 64, 0), { villageWall: true });
  assert.equal(inward.kind === "failed" && inward.cause, "policy", "a wall cell inside the plot is refused");
  assert.equal(placePackets(server), 0);
  assert.equal((await place(CELL, { villageWall: true })).kind, "placed");
});

test("a wall-cell placement on an edge column inside another's signed room is refused", async (t) => {
  const { bot, clock, server, item } = placer(() => [tomsVillageHome]);
  await holdRoomClaim(temporaryBotData({ closeAfter: t }), bot, "Theo"); // the room is x 0-2, y 63-66, z 0-2
  using _timers = clock.install();
  const refused = await clock.settle(placeBlock(bot, placementAt(bot, item, CELL, { villageWall: true })), SERVER_ANSWER_MS);
  assert.equal(refused.kind === "failed" && refused.cause, "policy");
  assert.equal(placePackets(server), 0);
});

// Collaboration S3 (D5): a village warehouse of another member opens to a storage placement (a chest) only.
const villageWarehouse = protectedRegion({
  regionId: 8, dimension: "overworld", min: { x: -1, y: 63, z: -1 }, max: { x: 1, y: 66, z: 1 }, owner: "Tom", label: "Tom's warehouse",
  village: true, plot: { kind: "warehouse", centre: { x: 0, y: 64, z: 0 } }, landId: null,
});

test("a village warehouse of another member lets a chest be placed in it", async () => {
  const { bot, clock, server, item } = placer(() => [villageWarehouse], { chest: 1 });
  using _timers = clock.install();
  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, CELL)), SERVER_ANSWER_MS);
  assert.equal(result.kind, "placed");
  assert.equal(placePackets(server), 1);
});

// Only a storage block goes in: a hopper, dropper or dispenser could drain or fill a member's chest.
for (const name of ["cobblestone", "hopper", "dropper", "dispenser"]) {
  test(`a village warehouse refuses a ${name}: it is no storage block`, async () => {
    const { bot, clock, server, item } = placer(() => [villageWarehouse], { [name]: 1 });
    using _timers = clock.install();
    const refused = await clock.settle(placeBlock(bot, placementAt(bot, item, CELL)), SERVER_ANSWER_MS);
    assert.equal(refused.kind === "failed" && refused.cause, "policy");
    assert.equal(placePackets(server), 0);
  });
}
