// A route and the village wall cells: the build's digs pass a member's plot edge, its scaffold and every other route do not.
import assert from "node:assert/strict";
import test from "node:test";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { flatWorld } from "../../test-support/navigation.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { holdRoomClaim } from "../../test-support/sign-claim-room.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import type { BlockPosition } from "../world/world.js";
import { packKey } from "../world/world.js";
import { createMovements } from "../runtime.js";
import { blockClass, observeMineflayerBlock } from "./world.js";
import type { MineflayerMovementPolicyOptions } from "./movement-policy-options.js";

/** Tom's village home plot: its edge columns are x -2 and x 0, z -2 and z 2. */
const tomsVillageHome: ProtectedRegion = protectedRegion({
  regionId: 5, dimension: "overworld", min: { x: -2, y: 60, z: -2 }, max: { x: 0, y: 70, z: 2 }, owner: "Tom", label: "Tom's home",
  plot: { kind: "home", centre: { x: -1, y: 64, z: 0 } }, village: true,
});
const EDGE: BlockPosition = { x: 0, y: 64, z: 1 };
const OTHER_EDGE: BlockPosition = { x: 0, y: 64, z: -1 };
const INWARD: BlockPosition = { x: -1, y: 64, z: 1 };

/** The production policy of a bot named Ayla among `regions`, whose build names `named` as village wall cells. */
function wallPolicy(regions: readonly ProtectedRegion[], named: readonly BlockPosition[], options: MineflayerMovementPolicyOptions = {}) {
  const { bot } = createFakeBot({ username: "Ayla", carried: { dirt: 10 } });
  setProtectedRegionsProvider(bot, () => regions);
  const policy = createMovements(bot, {
    ignoreRegionsOwnedBy: bot.username,
    ...(named.length > 0 && { villageWallCells: new Set(named.map(({ x, y, z }) => packKey(x, y, z))) }),
    ...options,
  });
  const world = flatWorld();
  const stone = observeMineflayerBlock(blockClass(bot).fromStateId(bot.registry.blocksByName.stone!.defaultState, 0));
  return {
    bot,
    digs: (cell: BlockPosition) => policy.evaluateBreak(stone, cell, world).decision.kind !== "prohibited",
    confirms: (cell: BlockPosition) => policy.confirmBreak(stone, cell, world).kind !== "prohibited",
    scaffolds: (cell: BlockPosition) => policy.decidePlace(cell.x, cell.y, cell.z, world).kind !== "prohibited",
  };
}

test("a route digs the named wall cell on a member's plot edge and puts no scaffold in it", () => {
  const { digs, confirms, scaffolds } = wallPolicy([tomsVillageHome], [EDGE]);
  assert.equal(digs(EDGE), true);
  assert.equal(confirms(EDGE), true);
  assert.equal(scaffolds(EDGE), false);
});

test("a route digs no edge cell the build does not name, nor a named cell inside the plot, nor any with no wall cells", () => {
  const { digs, confirms } = wallPolicy([tomsVillageHome], [EDGE, INWARD]);
  assert.equal(digs(OTHER_EDGE), false);
  assert.equal(confirms(OTHER_EDGE), false);
  assert.equal(digs(INWARD), false);
  assert.equal(wallPolicy([tomsVillageHome], []).digs(EDGE), false, "a collect's route");
});

test("a named wall cell in a column of another's signed room stays refused", async (t) => {
  const { bot, digs } = wallPolicy([tomsVillageHome], [EDGE]);
  assert.equal(digs(EDGE), true, "before the sign is known");
  await holdRoomClaim(temporaryBotData({ closeAfter: t }), bot, "Theo"); // the room is x 0-2, y 63-66, z 0-2
  assert.equal(digs(EDGE), false);
});
