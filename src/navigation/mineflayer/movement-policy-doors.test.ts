// The movement policy's refusal to break another owner's door: which doors make one double door, and whose claim holds it.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, type FakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { ROOM_FRAME_CELLS, holdDoorClaims, holdRoomClaim, type DoorClaim } from "../../test-support/sign-claim-room.js";
import { flatWorld } from "../../test-support/navigation.js";
import type { DoorHinge } from "../../world/block-states.js";
import type { Position3 } from "../../world/chest-owner.js";
import type { HorizontalFacing } from "../../world/facing.js";
import { createMovements } from "../runtime.js";
import { observeMineflayerBlock } from "./world.js";

/** Air around the origin: no liquid beside any cell these tests break. */
const world = flatWorld();

const EARLIER = "2026-12-23T10:00:00.000Z";
const LATER = "2026-12-23T11:00:00.000Z";

const doorHalf = (half: "lower" | "upper", facing: HorizontalFacing = "north", hinge: DoorHinge = "right"): FakeCell =>
  ({ name: "oak_door", properties: { facing, half, hinge, open: "false", powered: "false" } });
const wallSign = (facing: HorizontalFacing): FakeCell => ({ name: "oak_wall_sign", properties: { facing, waterlogged: "false" } });
const key = ({ x, y, z }: Position3): string => `${x},${y},${z}`;

/** A door at height 64 standing on stone: the three cells a guard of it holds, lowest first. */
const doorCells = (lower: Position3): Position3[] => [-1, 0, 1].map((dy) => ({ x: lower.x, y: lower.y + dy, z: lower.z }));
function standingDoor(lower: Position3, facing: HorizontalFacing, hinge: DoorHinge): Record<string, FakeCell> {
  const [under, foot, top] = doorCells(lower) as [Position3, Position3, Position3];
  return { [key(under)]: "stone", [key(foot)]: doorHalf("lower", facing, hinge), [key(top)]: doorHalf("upper", facing, hinge) };
}

/** The movement policy's decision to break the block standing at a cell, every break requested. */
function breakDecision(bot: FakeBot, { x, y, z }: Position3) {
  const at = new Vec3(x, y, z);
  return createMovements(bot, { isRequestedBreak: () => true }).evaluateBreak(observeMineflayerBlock(bot.blockAt(at)!), at, world).decision;
}

function assertTheos(bot: FakeBot, cell: Position3, what: string): void {
  assert.deepEqual(breakDecision(bot, cell), { kind: "prohibited", reason: `it is "Theo"'s ${bot.blockAt(new Vec3(cell.x, cell.y, cell.z))!.name}: leave it` }, what);
}

function assertBreakable(bot: FakeBot, cell: Position3, what: string): void {
  assert.equal(breakDecision(bot, cell).kind, "penalized", what);
}

/** Door A of the layouts, facing north and hinged left, with its sign on the stone to the north. */
const A = { x: 0, y: 64, z: -1 };
const A_SIGN = { x: 0, y: 65, z: -2 };
const A_CELLS: Record<string, FakeCell> = { ...standingDoor(A, "north", "left"), "0,65,-2": wallSign("south"), "0,65,-3": "stone" };

/** Door B beside door A without making a double door with it: where it stands, its states and its own sign. */
const SEPARATE_DOORS: readonly { name: string; door: Position3; facing: HorizontalFacing; hinge: DoorHinge; sign: Position3; signFacing: HorizontalFacing; support: Position3 }[] = [
  { name: "side by side with one facing and hinge", door: { x: 1, y: 64, z: -1 }, facing: "north", hinge: "left",
    sign: { x: 1, y: 65, z: -2 }, signFacing: "south", support: { x: 1, y: 65, z: -3 } },
  { name: "side by side with their hinges together", door: { x: -1, y: 64, z: -1 }, facing: "north", hinge: "right",
    sign: { x: -1, y: 65, z: -2 }, signFacing: "south", support: { x: -1, y: 65, z: -3 } },
  { name: "front to back", door: { x: 0, y: 64, z: 0 }, facing: "north", hinge: "right",
    sign: { x: 0, y: 65, z: 1 }, signFacing: "north", support: { x: 0, y: 65, z: 2 } },
  { name: "at right angles", door: { x: 1, y: 64, z: -1 }, facing: "east", hinge: "right",
    sign: { x: 1, y: 65, z: -2 }, signFacing: "south", support: { x: 1, y: 65, z: -3 } },
];

for (const layout of SEPARATE_DOORS) {
  test(`two doors ${layout.name} are two doors: each claim guards its own`, async (t) => {
    const cells = { ...A_CELLS, ...standingDoor(layout.door, layout.facing, layout.hinge), [key(layout.sign)]: wallSign(layout.signFacing), [key(layout.support)]: "stone" };
    for (const [order, ownAt, theirsAt] of [["the bot's claim older", EARLIER, LATER], ["Theo's claim older", LATER, EARLIER]] as const) {
      const bot = createFakeBot({ cells }).bot;
      await holdDoorClaims(temporaryBotData({ closeAfter: t }), bot, [[bot.username, ownAt, A_SIGN, A], ["Theo", theirsAt, layout.sign, layout.door]]);
      for (const cell of [...doorCells(layout.door), layout.sign]) assertTheos(bot, cell, `${order}: Theo's door or sign at ${key(cell)}`);
      for (const cell of doorCells(A)) assertBreakable(bot, cell, `${order}: the bot's own door at ${key(cell)}`);
    }
  });
}

test("of three doors in a row with one hinge, the middle one belongs to neither end's claim", async (t) => {
  const middle = { x: 1, y: 64, z: -1 };
  const far = { x: 2, y: 64, z: -1 };
  const farSign = { x: 2, y: 65, z: -2 };
  const cells = { ...A_CELLS, ...standingDoor(middle, "north", "left"), ...standingDoor(far, "north", "left"), "2,65,-2": wallSign("south"), "2,65,-3": "stone" };
  for (const [order, ownAt, theirsAt] of [["the bot's claim older", EARLIER, LATER], ["Theo's claim older", LATER, EARLIER]] as const) {
    const bot = createFakeBot({ cells }).bot;
    await holdDoorClaims(temporaryBotData({ closeAfter: t }), bot, [[bot.username, ownAt, A_SIGN, A], ["Theo", theirsAt, farSign, far]]);
    for (const cell of doorCells(middle)) assertBreakable(bot, cell, `${order}: the middle door at ${key(cell)}`);
    for (const cell of doorCells(A)) assertBreakable(bot, cell, `${order}: the bot's own door at ${key(cell)}`);
    for (const cell of [...doorCells(far), farSign]) assertTheos(bot, cell, `${order}: Theo's door or sign at ${key(cell)}`);
  }
});

/** Where the second leaf of a door at A stands: away from its hinge, by the door's facing and hinge. */
const SECOND_LEAVES: readonly (readonly [HorizontalFacing, DoorHinge, dx: number, dz: number])[] = [
  ["north", "left", 1, 0], ["north", "right", -1, 0],
  ["east", "left", 0, 1], ["east", "right", 0, -1],
  ["south", "left", -1, 0], ["south", "right", 1, 0],
  ["west", "left", 0, -1], ["west", "right", 0, 1],
];

/** A claim's sign cell away from every leaf of the table. */
const FAR_SIGN = { x: 0, y: 70, z: -1 };

test("the second leaf is guarded on the side away from the claimed door's hinge, for each facing and hinge", async (t) => {
  for (const [facing, hinge, dx, dz] of SECOND_LEAVES) {
    const leaf = { x: A.x + dx, y: A.y, z: A.z + dz };
    const bot = createFakeBot({ cells: { ...standingDoor(A, facing, hinge), ...standingDoor(leaf, facing, hinge === "left" ? "right" : "left") } }).bot;
    await holdDoorClaims(temporaryBotData({ closeAfter: t }), bot, [["Theo", EARLIER, FAR_SIGN, A]]);
    for (const cell of doorCells(leaf)) assertTheos(bot, cell, `facing ${facing}, hinge ${hinge}: the second leaf at ${key(cell)}`);
  }
});

/** What stands in the column east of Theo's room door, where a second leaf would be, and is none. */
const NON_LEAVES: readonly (readonly [name: string, cells: Record<string, FakeCell>])[] = [
  ["a plain block", { "1,63,-1": "stone", "1,64,-1": "stone" }],
  // A door one block lower, with a door on top of it ((unverified): only commands stack doors).
  ["an upper door half, even under another door", { "1,63,-1": doorHalf("lower"), "1,64,-1": doorHalf("upper"), "1,65,-1": doorHalf("lower"), "1,66,-1": doorHalf("upper") }],
  ["a lower door half with no upper half above it", { "1,63,-1": "stone", "1,64,-1": doorHalf("lower") }],
];

for (const [name, cells] of NON_LEAVES) {
  test(`beside Theo's door, ${name} is no second leaf`, async (t) => {
    const { bot } = createFakeBot({ cells: { ...ROOM_FRAME_CELLS, ...cells } });
    await holdRoomClaim(temporaryBotData({ closeAfter: t }), bot, "Theo");
    assertBreakable(bot, { x: 1, y: 64, z: -1 }, "the cell beside Theo's door");
    assertBreakable(bot, { x: 1, y: 63, z: -1 }, "the block under it");
  });
}

/** The bot and Theo each claim the room's door, from their own sign cells, in the order given by the times. */
async function twoClaimsOfOneDoor(t: TestContext, cells: Record<string, FakeCell>, ownAt: string, theirs: Position3, theirsAt: string): Promise<FakeBot> {
  const bot = createFakeBot({ cells }).bot;
  const claims: DoorClaim[] = [[bot.username, ownAt, A_SIGN, A], ["Theo", theirsAt, theirs, A]];
  await holdDoorClaims(temporaryBotData({ closeAfter: t }), bot, claims);
  return bot;
}

test("a sign another player sets beside the bot's own door leaves the door to the older claim", async (t) => {
  // Theo's sign at (1,65,-1) faces west on the stone at (2,65,-1): beside the door's upper half, with the door at (0,64,-1).
  const theirSign = { x: 1, y: 65, z: -1 };
  const cells: Record<string, FakeCell> = { ...ROOM_FRAME_CELLS, "1,65,-1": wallSign("west"), "2,65,-1": "stone", "0,63,-1": "stone" };
  const ownOlder = await twoClaimsOfOneDoor(t, cells, EARLIER, theirSign, LATER);
  for (const cell of doorCells(A)) assertBreakable(ownOlder, cell, `${key(cell)}: the older own claim keeps its door`);
  assertTheos(ownOlder, theirSign, "Theo's sign is still guarded");
  const theirsOlder = await twoClaimsOfOneDoor(t, cells, EARLIER, theirSign, "2026-12-23T09:00:00.000Z");
  assertTheos(theirsOlder, A, "the older claim of Theo's door is Theo's, however late the bot's own sign");
});

test("on a double door, another's later sign at the other leaf leaves the bot's own door to the bot", async (t) => {
  // The bot's sign (0,65,-2) claims the door at x 0; Theo's sign (1,65,-2) claims the other leaf at x 1, a later claim.
  const leaf = { x: 1, y: 64, z: -1 };
  const theirSign = { x: 1, y: 65, z: -2 };
  const { bot } = createFakeBot({ cells: { ...ROOM_FRAME_CELLS, "1,64,-1": doorHalf("lower"), "1,65,-1": doorHalf("upper"), "1,65,-2": wallSign("south"), "1,65,-3": "stone" } });
  await holdDoorClaims(temporaryBotData({ closeAfter: t }), bot, [[bot.username, EARLIER, A_SIGN, A], ["Theo", LATER, theirSign, leaf]]);
  for (const x of [0, 1]) {
    for (const y of [64, 65]) assertBreakable(bot, { x, y, z: -1 }, `the leaf at x ${x}, y ${y}: the older own claim keeps the double door`);
  }
  assertTheos(bot, theirSign, "Theo's sign is still guarded");
});
