import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Vec3 } from "vec3";
import { temporaryBotData } from "../../test-support/bot-data.js";
import type { FakeCell, FakeHarness } from "../../test-support/fake-bot/index.js";
import { type HeldClaim, holdClaim } from "../../test-support/sign-claim-room.js";
import { crossByBoat, cutStep, launchBoat } from "./boat-crossing.js";
import { boatsCarried, farBankSea, seaHarness, settled, shoreSea, theBoat } from "./boat-fixtures.test.js";

const EAST = { x: 1, z: 0 };
const AHEAD = { x: 0, z: 1 };
const STANDING_SIGN: FakeCell = { name: "oak_sign", properties: { rotation: "0", waterlogged: "false" } };
const DOOR_LOWER: FakeCell = { name: "oak_door", properties: { facing: "east", half: "lower", hinge: "left", open: "false", powered: "false" } };
const DOOR_UPPER: FakeCell = { name: "oak_door", properties: { facing: "east", half: "upper", hinge: "left", open: "false", powered: "false" } };

/** A dig's start packet (`block_dig` status 0): the other block_dig packets are a use's release (status 5, a launch's) and a finish or abort. */
const DIG_START = 0;

/** Dig starts the client wrote, all cells. */
const digPackets = (world: FakeHarness) => world.server.packets.filter((packet) => packet.name === "block_dig" && (packet.data as { status: number }).status === DIG_START).length;

/** Dig starts the client wrote at one cell. */
function digsAt(world: FakeHarness, cell: Vec3): number {
  return world.server.packets.filter((packet) => {
    if (packet.name !== "block_dig") return false;
    const { location, status } = packet.data as { location: Vec3; status: number };
    return status === DIG_START && location.x === cell.x && location.y === cell.y && location.z === cell.z;
  }).length;
}

/** Theo's claim, with its sign and door, held by the bot of `world`. */
async function holdTheos(world: FakeHarness, t: TestContext, claim: HeldClaim): Promise<void> {
  await holdClaim(temporaryBotData({ closeAfter: t }), world.bot, "Theo", claim);
}

/** The bank of farBankSea(200) at x 41: its dirt from y 50 to 64, its water beside it; the cut looks along x from 39.5. */
const cutBank = (world: FakeHarness) => settled(world, cutStep(world.bot, { x: 39.5, z: 0.5 }, EAST, 62));

test("the step cut into a bank through another owner's chest is refused naming it: nothing dug, the chest stays", async (t) => {
  const world = farBankSea(200);
  world.world.setCell(new Vec3(41, 64, 0), "chest");
  world.world.setCell(new Vec3(41, 66, -1), STANDING_SIGN);
  await holdTheos(world, t, { sign: { x: 41, y: 66, z: -1 }, signBlock: "oak_sign", door: null, min: { x: 41, y: 63, z: -1 }, max: { x: 41, y: 66, z: 1 } });
  const cut = await cutBank(world);
  assert.equal(cut, `the bank ahead (chest) cannot be cut: (41, 64, 0) it is "Theo"'s chest: leave it; cross somewhere else`);
  assert.equal(digPackets(world), 0);
  assert.equal(world.bot.blockAt(new Vec3(41, 64, 0))?.name, "chest");
});

test("the step cut into a bank through another owner's door is refused naming it: nothing dug, the door stays", async (t) => {
  const world = farBankSea(200);
  world.world.setCell(new Vec3(41, 64, 0), DOOR_LOWER);
  world.world.setCell(new Vec3(41, 65, 0), DOOR_UPPER);
  await holdTheos(world, t, { sign: { x: 41, y: 66, z: -1 }, signBlock: "oak_sign", door: { x: 41, y: 64, z: 0 }, min: { x: 41, y: 63, z: -1 }, max: { x: 41, y: 66, z: 1 } });
  const cut = await cutBank(world);
  assert.equal(cut, `the bank ahead (oak_door) cannot be cut: (41, 64, 0) it is "Theo"'s oak_door: leave it; cross somewhere else`);
  assert.equal(digPackets(world), 0);
  assert.equal(world.bot.blockAt(new Vec3(41, 64, 0))?.name, "oak_door");
});

test("the step cut into the dirt under another owner's standing sign is refused naming it: nothing dug, the sign and the dirt stay", async (t) => {
  const world = farBankSea(200);
  world.world.setCell(new Vec3(41, 65, 0), STANDING_SIGN);
  await holdTheos(world, t, { sign: { x: 41, y: 65, z: 0 }, signBlock: "oak_sign", door: null, min: { x: 41, y: 63, z: -1 }, max: { x: 41, y: 66, z: 1 } });
  const cut = await cutBank(world);
  assert.equal(cut, `the bank ahead (dirt) cannot be cut: (41, 64, 0) it is "Theo"'s dirt: leave it; cross somewhere else`);
  assert.equal(digPackets(world), 0);
  assert.equal(world.bot.blockAt(new Vec3(41, 64, 0))?.name, "dirt");
  assert.equal(world.bot.blockAt(new Vec3(41, 65, 0))?.name, "oak_sign");
});

test("both cells of a bank column are judged before the first dig: plain dirt below another owner's chest is not dug", async (t) => {
  const world = farBankSea(200);
  world.world.setCell(new Vec3(41, 65, 0), "chest");
  await holdTheos(world, t, { sign: { x: 41, y: 67, z: 0 }, signBlock: "oak_sign", door: null, min: { x: 41, y: 63, z: -1 }, max: { x: 41, y: 66, z: 1 } });
  const cut = await cutBank(world);
  assert.equal(cut, `the bank ahead (chest) cannot be cut: (41, 65, 0) it is "Theo"'s chest: leave it; cross somewhere else`);
  assert.equal(digPackets(world), 0);
  assert.equal(world.bot.blockAt(new Vec3(41, 64, 0))?.name, "dirt");
});

test("the step cut into a chest of the bot's own claim is dug as before", async (t) => {
  const world = farBankSea(200);
  world.world.setCell(new Vec3(41, 64, 0), "chest");
  await holdClaim(temporaryBotData({ closeAfter: t }), world.bot, world.bot.username, { sign: { x: 41, y: 66, z: -1 }, signBlock: "oak_sign", door: null, min: { x: 41, y: 63, z: -1 }, max: { x: 41, y: 66, z: 1 } });
  assert.equal(await cutBank(world), "");
  assert.equal(world.bot.blockAt(new Vec3(41, 64, 0))?.name, "air");
});

test("the step cut into a chest in no claim is dug as before", async () => {
  const world = farBankSea(200);
  world.world.setCell(new Vec3(41, 64, 0), "chest");
  assert.equal(await cutBank(world), "");
  assert.equal(world.bot.blockAt(new Vec3(41, 64, 0))?.name, "air");
});

// The crossing to a bank whose step is another owner's chest, at both server rates: the ride stops, rides back to
// where the boat went in, and says why (no dig of the chest).
for (const ticksPerSecond of [20, 10]) {
  test(`a crossing whose bank step is another owner's chest is failed, rode back, at ${ticksPerSecond} tps`, async (t) => {
    const world = seaHarness({ landFromZ: 20, bankRise: 2, ticksPerSecond });
    world.world.setCell(new Vec3(0, 64, 20), "chest");
    await holdTheos(world, t, { sign: { x: -1, y: 66, z: 19 }, signBlock: "oak_sign", door: null, min: { x: -1, y: 63, z: 19 }, max: { x: 1, y: 66, z: 22 } });
    using _timers = world.clock.install();
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
    assert.equal(result.status, "failed", result.detail);
    assert.match(result.detail, /the bank ahead \(chest\) cannot be cut: \(0, 64, 20\) it is "Theo"'s chest: leave it; cross somewhere else; rode back to where the boat went in/u);
    assert.equal(digPackets(world), 0);
    assert.equal(world.bot.blockAt(new Vec3(0, 64, 20))?.name, "chest");
  });
}

test("after a crossing stopped by another owner's chest the bot rides a boat back out to open water", async (t) => {
  const world = seaHarness({ landFromZ: 20, bankRise: 2 });
  world.world.setCell(new Vec3(0, 64, 20), "chest");
  await holdTheos(world, t, { sign: { x: -1, y: 66, z: 19 }, signBlock: "oak_sign", door: null, min: { x: -1, y: 63, z: 19 }, max: { x: 1, y: 66, z: 22 } });
  using _timers = world.clock.install();
  assert.equal((await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100))).status, "failed");
  const back = await settled(world, crossByBoat(world.bot, { x: 0, z: -1 }, undefined, 100));
  assert.ok(back.blocks > 0, back.detail);
});

test("the launch digs the plant at the head, and never the other owner's sign at the feet", async (t) => {
  const world = shoreSea({ feet: new Vec3(8.5, 63, 0.5), carried: { oak_boat: 1 }, mocked: true, cells: { "8,63,0": STANDING_SIGN, "8,64,0": "short_grass" } });
  await holdTheos(world, t, { sign: { x: 8, y: 63, z: 0 }, signBlock: "oak_sign", door: null, min: { x: 7, y: 63, z: -1 }, max: { x: 9, y: 64, z: 1 } });
  using _timers = world.clock.install();
  await settled(world, launchBoat(world.bot, world.bot.inventory.items()[0]!, EAST));
  assert.equal(digsAt(world, new Vec3(8, 63, 0)), 0, "the sign was not dug");
  assert.equal(world.bot.blockAt(new Vec3(8, 63, 0))?.name, "oak_sign");
  assert.equal(world.bot.blockAt(new Vec3(8, 64, 0))?.name, "air", "the grass at the head was dug");
});

test("the launch leaves another owner's chest at the feet standing, not dug, and the detail names it", async (t) => {
  const world = shoreSea({ feet: new Vec3(8.5, 63, 0.5), carried: { oak_boat: 1 }, mocked: true, cells: { "8,63,0": "chest" } });
  await holdTheos(world, t, { sign: { x: 6, y: 65, z: 0 }, signBlock: "oak_sign", door: null, min: { x: 7, y: 63, z: -1 }, max: { x: 9, y: 64, z: 1 } });
  using _timers = world.clock.install();
  world.server.stop();
  const result = await settled(world, crossByBoat(world.bot, EAST));
  assert.equal(result.status, "failed");
  assert.equal(result.detail, `could not put the boat in the water here: (8, 63, 0) it is "Theo"'s chest: leave it; step a block aside and cross again`);
  assert.equal(digsAt(world, new Vec3(8, 63, 0)), 0);
  assert.equal(world.bot.blockAt(new Vec3(8, 63, 0))?.name, "chest");
});

test("a launch that tried to place the boat, with another owner's sign at the feet and no boat, says which cell kept it", async (t) => {
  const world = shoreSea({ feet: new Vec3(8.5, 63, 0.5), carried: { oak_boat: 1 }, mocked: true, cells: { "8,63,0": STANDING_SIGN } });
  await holdTheos(world, t, { sign: { x: 8, y: 63, z: 0 }, signBlock: "oak_sign", door: null, min: { x: 7, y: 63, z: -1 }, max: { x: 9, y: 64, z: 1 } });
  using _timers = world.clock.install();
  world.server.stop();
  const result = await settled(world, crossByBoat(world.bot, EAST));
  assert.equal(result.status, "failed");
  assert.equal(result.detail, `could not put the boat in the water here: (8, 63, 0) it is "Theo"'s oak_sign: leave it; step a block aside and cross again`);
  assert.equal(digsAt(world, new Vec3(8, 63, 0)), 0);
});

test("a failed launch with no guarded cell at the feet keeps the detail as it was", async (t) => {
  const world = shoreSea({ feet: new Vec3(8.5, 63, 0.5), carried: { oak_boat: 1 }, mocked: true });
  await holdTheos(world, t, { sign: { x: 6, y: 65, z: 0 }, signBlock: "oak_sign", door: null, min: { x: 7, y: 63, z: -1 }, max: { x: 9, y: 64, z: 1 } });
  using _timers = world.clock.install();
  world.server.stop();
  const result = await settled(world, crossByBoat(world.bot, EAST));
  assert.equal(result.detail, "could not put the boat in the water here");
});

test("a failed launch with no water in reach, beside another owner's sign, tries no placement and keeps the detail as it was", async (t) => {
  const world = shoreSea({ feet: new Vec3(0.5, 63, 0.5), carried: { oak_boat: 1 }, mocked: true, cells: { "0,63,0": STANDING_SIGN } });
  await holdTheos(world, t, { sign: { x: 0, y: 63, z: 0 }, signBlock: "oak_sign", door: null, min: { x: -1, y: 63, z: -1 }, max: { x: 1, y: 64, z: 1 } });
  using _timers = world.clock.install();
  const result = await settled(world, crossByBoat(world.bot, EAST));
  assert.equal(result.detail, "could not put the boat in the water here");
  assert.equal(digsAt(world, new Vec3(0, 63, 0)), 0);
});

test("after a launch at another owner's sign that put no boat in, the launch one cell aside puts the boat in and digs nothing", async (t) => {
  // Stone east of the sign blocks the first launch's placement with the server running, so no placement is left queued.
  const world = shoreSea({ feet: new Vec3(8.5, 63, 0.5), carried: { oak_boat: 1 }, mocked: true, cells: { "8,63,0": STANDING_SIGN, "9,63,0": "stone", "9,64,0": "stone" } });
  await holdTheos(world, t, { sign: { x: 8, y: 63, z: 0 }, signBlock: "oak_sign", door: null, min: { x: 7, y: 63, z: -1 }, max: { x: 9, y: 64, z: 1 } });
  using _timers = world.clock.install();
  await settled(world, launchBoat(world.bot, world.bot.inventory.items()[0]!, EAST));
  assert.equal(boatsCarried(world), 1, "the first launch put no boat in: nothing is left to answer");
  world.bot.entity.position.set(8.5, 63, 1.5);
  const boat = await settled(world, launchBoat(world.bot, world.bot.inventory.items()[0]!, EAST));
  assert.notEqual(boat, null);
  assert.equal(theBoat(world).id, boat?.id);
  assert.equal(boatsCarried(world), 0);
  assert.equal(digsAt(world, new Vec3(8, 63, 0)), 0);
  assert.equal(world.bot.blockAt(new Vec3(8, 63, 0))?.name, "oak_sign");
});

test("a launch that tried to place the boat, with another owner's sign at the head and no boat, says which cell kept it", async (t) => {
  const world = shoreSea({ feet: new Vec3(8.5, 63, 0.5), carried: { oak_boat: 1 }, mocked: true, cells: { "8,64,0": STANDING_SIGN } });
  await holdTheos(world, t, { sign: { x: 8, y: 64, z: 0 }, signBlock: "oak_sign", door: null, min: { x: 7, y: 63, z: -1 }, max: { x: 9, y: 64, z: 1 } });
  using _timers = world.clock.install();
  world.server.stop();
  const result = await settled(world, crossByBoat(world.bot, EAST));
  assert.equal(result.status, "failed");
  assert.equal(result.detail, `could not put the boat in the water here: (8, 64, 0) it is "Theo"'s oak_sign: leave it; step a block aside and cross again`);
  assert.equal(digsAt(world, new Vec3(8, 64, 0)), 0);
});

test("the launch leaves another owner's door at the feet standing, both halves, not dug, and the detail names it", async (t) => {
  const world = shoreSea({ feet: new Vec3(8.5, 63, 0.5), carried: { oak_boat: 1 }, mocked: true, cells: { "8,63,0": DOOR_LOWER, "8,64,0": DOOR_UPPER } });
  await holdTheos(world, t, { sign: { x: 6, y: 65, z: 0 }, signBlock: "oak_sign", door: { x: 8, y: 63, z: 0 }, min: { x: 7, y: 63, z: -1 }, max: { x: 9, y: 64, z: 1 } });
  using _timers = world.clock.install();
  world.server.stop();
  const result = await settled(world, crossByBoat(world.bot, EAST));
  assert.equal(result.status, "failed");
  assert.equal(result.detail, `could not put the boat in the water here: (8, 63, 0) it is "Theo"'s oak_door: leave it; step a block aside and cross again`);
  assert.equal(digsAt(world, new Vec3(8, 63, 0)), 0);
  assert.equal(digsAt(world, new Vec3(8, 64, 0)), 0);
  assert.equal(world.bot.blockAt(new Vec3(8, 63, 0))?.name, "oak_door");
});
