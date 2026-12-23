/**
 * `use_on_animals` on the shared fake bot: a carried item used on grown animals, and what the game gave back
 * (contract check `animal-shear-milk`, facts `animal-shear-and-milk.md` "Shearing and milking (G8)": shears on a grown white sheep drop
 * 1 to 3 white wool and shear it, an empty bucket on a grown cow becomes a milk bucket, a shorn sheep and a young animal give
 * nothing). The fake gives 2 wool a shearing. A walk is a navigation double that stands the bot where the test says.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime, type NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createNavigateAction } from "../navigate/navigate.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import { carriedCount } from "../../world/inventory-count.js";
import { parseUseOnAnimalsRequest, useOnAnimalsResultSchema } from "./contract.js";
import { createUseOnAnimalsAction } from "./use-on-animals.js";
import {
  ANSWER_TICKS,
  BESIDE_SHEEP_B,
  COW,
  DEFAULT_ENTITIES,
  FAR_SHEEP,
  HOSTILE_ZOMBIE,
  ON_GROUND,
  SHEEP_A,
  SHEEP_B,
  WOOL_SHORN,
  YOUNG_SHEEP,
  animalOf,
  assertNothingLeft,
  breakOnUse,
  dropsOf,
  failingPickupWalk,
  type Farm,
  farm,
  listening,
  shear,
  sticksFill,
  total,
  woolOf,
} from "./use-on-fixtures.test.js";

for (const tps of [20, 10]) {
  const at = `at ${tps} tps`;

  test(`shears on two sheep: the wool is picked up, both sheep counted, the shears worn twice ${at}`, async () => {
    using f = farm({ tps });
    const added = listening(f);
    f.stances.push(BESIDE_SHEEP_B);
    const result = await f.run({ animal: "sheep", item: "shears", count: 4 });
    assert.equal(result.status, "succeeded");
    assert.equal(result.used, 2);
    assert.equal(result.unchanged, 0);
    assert.equal(result.worn, 2);
    assert.equal(result.unknown, 0);
    assert.equal(result.onGround, 0);
    assert.equal(createUseOnAnimalsAction(f.harness.bot, f.navigation).formatResult(result), `used shears on 2 sheep: got ${total(result, "white_wool")} white_wool`);
    // f1: 1 to 3 wool a shearing.
    assert.ok(total(result, "white_wool") >= 2 && total(result, "white_wool") <= 6, `gained ${JSON.stringify(result.gained)}`);
    assert.equal(total(result, "white_wool"), carriedCount(f.harness.bot, "white_wool"));
    assert.equal(woolOf(f, SHEEP_A), WOOL_SHORN);
    assert.equal(woolOf(f, SHEEP_B), WOOL_SHORN);
    assert.deepEqual(f.sent().sort(), [SHEEP_A, SHEEP_B]);
    const { error: _noError, ...schemaResult } = result; // `run` adds an empty `error` to a result that has none
    useOnAnimalsResultSchema.parse(schemaResult);
    assertNothingLeft(f, added);
  });

  test(`the answer is waited for 40 server ticks after the send, never less ${at}`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
    let sentAt: number | null = null;
    f.harness.server.onPacket("use_entity", () => { sentAt = f.harness.server.gameTime; });
    const result = await f.run({ animal: "sheep", item: "shears", count: 1 });
    assert.equal(result.used, 1);
    assert.ok(sentAt !== null);
    const waited = f.harness.server.gameTime - sentAt!;
    assert.ok(waited >= ANSWER_TICKS, `waited ${waited} server ticks`);
  });

  test(`a young animal is never walked to or used on, the grown one is ${at}`, async () => {
    using f = farm({ tps, entities: { [YOUNG_SHEEP]: DEFAULT_ENTITIES[YOUNG_SHEEP]!, [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
    const result = await f.run({ animal: "sheep", item: "shears" });
    assert.equal(result.used, 1);
    assert.deepEqual(f.sent(), [SHEEP_A]);
    assert.equal(f.walks(), 0);
    assert.equal(woolOf(f, YOUNG_SHEEP), undefined);
  });

  test(`a bucket on a cow: the milk bucket is a gain, the bucket it replaced is no loss ${at}`, async () => {
    using f = farm({ tps });
    const result = await f.run({ animal: "cow", item: "bucket" });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.gained, [{ item: "milk_bucket", count: 1 }]);
    assert.equal(result.used, 1);
    assert.equal(result.worn, 0);
    assert.equal(result.unchanged, 0);
    assert.equal(carriedCount(f.harness.bot, "bucket"), 2);
    assert.equal(carriedCount(f.harness.bot, "milk_bucket"), 1);
  });

  test(`the last bucket swaps to milk and the call is done, not an item gone ${at}`, async () => {
    using f = farm({ tps, carried: { shears: 1, bucket: 1 } });
    const result = await f.run({ animal: "cow", item: "bucket" });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.gained, [{ item: "milk_bucket", count: 1 }]);
    assert.equal(carriedCount(f.harness.bot, "bucket"), 0);
  });

  test(`a sheep sheared before the call: one try, unchanged, no second send ${at}`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
    shear(f, SHEEP_A);
    const result = await f.run({ animal: "sheep", item: "shears", count: 4 });
    assert.equal(result.status, "succeeded");
    assert.equal(result.used, 1);
    assert.equal(result.unchanged, 1);
    assert.deepEqual(result.gained, []);
    assert.equal(result.worn, 0);
    assert.deepEqual(f.sent(), [SHEEP_A]);
    // The plan's done line for a use that gave nothing, and what the model is told about it.
    assert.equal(
      createUseOnAnimalsAction(f.harness.bot, f.navigation).formatResult(result),
      "used shears on 1 sheep: nothing came of it\n1 of them gave nothing and were not tried again",
    );
  });

  test(`the answer is not a gain when the drop was taken by another before the bot got there ${at}`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]!, [HOSTILE_ZOMBIE]: DEFAULT_ENTITIES[HOSTILE_ZOMBIE]! } });
    const other = animalOf(f, HOSTILE_ZOMBIE);
    f.harness.bot.on("entitySpawn", (entity) => {
      if (entity.name === "item") f.harness.entities.takenBy(other, entity, 1);
    });
    const result = await f.run({ animal: "sheep", item: "shears" });
    assert.equal(result.used, 1);
    assert.deepEqual(result.gained, []);
    assert.equal(result.onGround, 0);
    assert.equal(carriedCount(f.harness.bot, "white_wool"), 0);
    assert.equal(result.worn, 1);
  });

  test(`a full inventory leaves the wool on the ground and says how much ${at}`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
    sticksFill(f.harness);
    const result = await f.run({ animal: "sheep", item: "shears" });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.gained, []);
    assert.equal(result.onGround, 2);
    assert.equal(dropsOf(f, "white_wool").length, 2);
    assert.match(createUseOnAnimalsAction(f.harness.bot, f.navigation).formatResult(result), /2 .*on the ground/);
  });

  test(`another item dropped near the bot is no gain ${at}`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
    // 3 blocks from the sheep (past the drop radius), beside the bot: the server hands it over, and it is not the sheep's.
    f.harness.bot.on("entitySpawn", (entity) => {
      if (entity.name !== "item" || entity.getDroppedItem()?.name !== "white_wool") return;
      f.harness.entities.spawn({ name: "item", position: new Vec3(-0.5, 64, 0.5), item: { name: "stick", count: 3 }, pickupDelayTicks: 0 });
    });
    const result = await f.run({ animal: "sheep", item: "shears" });
    assert.equal(total(result, "white_wool") > 0, true);
    assert.equal(total(result, "stick"), 0);
    assert.deepEqual(result.gained.map(({ item }) => item), ["white_wool"]);
  });

  test(`a metadata update with no drop and no swap is a use, no gain ${at}`, async () => {
    const animalUses = { sheep: [{ item: "shears", metadata: { key: "wool", value: WOOL_SHORN } }] };
    using f = farm({ tps, animalUses, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
    const result = await f.run({ animal: "sheep", item: "shears" });
    assert.equal(result.used, 1);
    assert.deepEqual(result.gained, []);
    assert.equal(result.unchanged, 0);
    assert.equal(result.onGround, 0);
    assert.equal(woolOf(f, SHEEP_A), WOOL_SHORN);
  });

  test(`shears that break on the second use: the call stops with what the first gave ${at}`, async () => {
    using f = farm({ tps });
    const { bot } = f.harness;
    // What is tested for real is that the call stops on the vanished item with what the first use gave (`breakOnUse`, ASSUMPTION).
    breakOnUse(f, 2);
    f.stances.push(BESIDE_SHEEP_B);
    const result = await f.run({ animal: "sheep", item: "shears", count: 4 });
    assert.equal(result.status, "partial");
    assert.equal(result.used, 2);
    assert.match(result.error, /^\[USE_ITEM_GONE\] the shears broke or left your hands after 2 uses; gained \d+ white_wool$/);
    assert.equal(total(result, "white_wool"), carriedCount(bot, "white_wool"));
    assert.ok(total(result, "white_wool") >= 3);
    assert.equal(carriedCount(bot, "shears"), 0);
    assert.match(createUseOnAnimalsAction(bot, f.navigation).formatResult(result), new RegExp(`\\ngained ${total(result, "white_wool")} white_wool$`));
  });

  // Goal met reads done (plan 2026-12-20-goal-met-reads-done-a2, item 5): the item gone on the last asked use is what came after the goal.
  test(`the shears break on the last asked use: succeeded, the item-gone text is afterGoal, not partial ${at}`, async () => {
    using f = farm({ tps });
    const added = listening(f);
    // ASSUMPTION (unmeasured): the use that wears the shears out to nothing still drops the wool; the same stand-in as the test above.
    breakOnUse(f, 2);
    f.stances.push(BESIDE_SHEEP_B);
    const result = await f.run({ animal: "sheep", item: "shears", count: 2 });
    assert.equal(result.status, "succeeded");
    assert.equal(result.used, 2);
    assert.equal(result.error, "");
    assert.match(String(result.afterGoal), /^\[USE_ITEM_GONE\] the shears broke or left your hands after 2 uses; gained \d+ white_wool$/);
    assert.equal(total(result, "white_wool"), carriedCount(f.harness.bot, "white_wool"));
    assert.equal(carriedCount(f.harness.bot, "shears"), 0);
    assert.equal(createUseOnAnimalsAction(f.harness.bot, f.navigation).formatResult(result), `used shears on 2 sheep: got ${total(result, "white_wool")} white_wool`);
    // Next action: the same item is refused at once, before any walk or packet.
    const sent = f.sent().length;
    const walks = f.walks();
    const next = await f.run({ animal: "sheep", item: "shears", count: 2 });
    assert.equal(next.status, "failed");
    assert.equal(next.error, "[USE_NOT_CARRIED] you carry no shears");
    assert.equal(f.sent().length, sent);
    assert.equal(f.walks(), walks);
    assertNothingLeft(f, added);
  });

  test(`the shears break on the only asked use: succeeded with the same text after 1 use ${at}`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
    breakOnUse(f, 1);
    const result = await f.run({ animal: "sheep", item: "shears", count: 1 });
    assert.equal(result.status, "succeeded");
    assert.equal(result.used, 1);
    assert.match(String(result.afterGoal), /^\[USE_ITEM_GONE\] the shears broke or left your hands after 1 uses; gained \d+ white_wool$/);
  });

  test(`the shears break on the second of three asked uses: partial, the item-gone text is the error ${at}`, async () => {
    using f = farm({ tps });
    breakOnUse(f, 2);
    f.stances.push(BESIDE_SHEEP_B);
    const result = await f.run({ animal: "sheep", item: "shears", count: 3 });
    assert.equal(result.status, "partial");
    assert.equal(result.used, 2);
    assert.match(result.error, /^\[USE_ITEM_GONE\] the shears broke or left your hands after 2 uses; gained \d+ white_wool$/);
  });

  test(`a route error on the pickup after the only asked use: succeeded with the error as afterGoal ${at}`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! }, navigate: failingPickupWalk });
    const result = await f.run({ animal: "sheep", item: "shears", count: 1 });
    assert.equal(result.status, "succeeded");
    assert.equal(result.used, 1);
    assert.equal(result.error, "");
    assert.equal(result.afterGoal, "route failed");
  });

  test(`a route error on the pickup after one of two asked uses: partial with the route error ${at}`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! }, navigate: failingPickupWalk });
    const result = await f.run({ animal: "sheep", item: "shears", count: 2 });
    assert.equal(result.status, "partial");
    assert.equal(result.used, 1);
    assert.equal(result.error, "route failed");
  });

  test(`a target that died between the aim and the send gets no packet, the next animal is used ${at}`, async () => {
    using f = farm({ tps });
    const { bot } = f.harness;
    const lookAt = bot.lookAt.bind(bot);
    let removed = false;
    bot.lookAt = async (...args: Parameters<typeof lookAt>) => {
      await lookAt(...args);
      if (!removed) {
        removed = true;
        f.harness.entities.remove(SHEEP_A);
      }
    };
    const result = await f.run({ animal: "sheep", item: "shears", count: 1 });
    assert.equal(result.used, 1);
    assert.deepEqual(f.sent(), [SHEEP_B]);
    assert.equal(result.status, "succeeded");
  });

  test(`the server stopped after the send: the call ends on the stall backstop and says the answer is unknown ${at}`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
    const added = listening(f);
    f.harness.server.onPacket("use_entity", () => f.harness.server.stop());
    const result = await f.run({ animal: "sheep", item: "shears" });
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[USE_NO_ANSWER\] /);
    assert.equal(result.used, 1);
    assert.equal(result.unknown, 1);
    assertNothingLeft(f, added);
  });
}

test("the item is not carried: refused before any walk or packet, with its code", async () => {
  using f = farm({ carried: { stick: 1 } });
  const result = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(result.status, "failed");
  assert.equal(result.error, "[USE_NOT_CARRIED] you carry no shears");
  assert.deepEqual(f.sent(), []);
  assert.equal(f.walks(), 0);
  assert.equal(result.used, 0);
});

test("no grown animal of the kind near: the text names the range, and the box when one was given", async () => {
  using f = farm({ entities: { [YOUNG_SHEEP]: DEFAULT_ENTITIES[YOUNG_SHEEP]!, [COW]: DEFAULT_ENTITIES[COW]! } });
  const open = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(open.status, "failed");
  assert.equal(open.error, "[USE_NONE_NEAR] no grown sheep within 16 blocks; none loaded");
  const boxed = await f.run({ animal: "cow", item: "shears", within: { min: { x: 20, y: 60, z: 20 }, max: { x: 24, y: 70, z: 24 } } });
  assert.equal(boxed.error, "[USE_NONE_NEAR] no grown cow within 16 blocks inside the box; 1 grown cow loaded, none that this call may use");
  assert.deepEqual(f.sent(), []);
});

test("a grown sheep 38 blocks off: the refusal names it with its distance and cell; a use from that cell (a position set, no walk run) then uses it", async () => {
  using f = farm({ entities: { [FAR_SHEEP]: { name: "sheep", position: new Vec3(38.5, 64, 0.5) } } });
  const refused = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(refused.status, "failed");
  assert.equal(refused.error, "[USE_NONE_NEAR] no grown sheep within 16 blocks; the nearest grown sheep loaded is 38 blocks away at x=38 y=64 z=0");
  assert.deepEqual(f.sent(), []);
  // Next action (not a walk: the test moves the bot itself): from the named cell the same call now uses the sheep.
  f.harness.bot.entity.position.set(38, 64, 0);
  assert.equal((await f.run({ animal: "sheep", item: "shears" })).used, 1);
  assert.deepEqual(f.sent(), [FAR_SHEEP]);
});

test("a grown sheep loaded 30 blocks away outside the box is reported as none this call may use, not as none loaded", async () => {
  using f = farm({ entities: { [FAR_SHEEP]: { name: "sheep", position: new Vec3(30.5, 64, 0.5) } } });
  const result = await f.run({ animal: "sheep", item: "shears", within: { min: { x: 20, y: 60, z: 20 }, max: { x: 24, y: 70, z: 24 } } });
  assert.equal(
    result.error,
    "[USE_NONE_NEAR] no grown sheep within 16 blocks inside the box; 1 grown sheep loaded, none that this call may use",
  );
  assert.deepEqual(f.sent(), []);
});

test("no grown sheep loaded at all, only a young one: the refusal says none is loaded", async () => {
  using f = farm({ entities: { [YOUNG_SHEEP]: DEFAULT_ENTITIES[YOUNG_SHEEP]! } });
  const result = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(result.error, "[USE_NONE_NEAR] no grown sheep within 16 blocks; none loaded");
});

test("grown sheep loaded but none this call may use: the count is named, in the pen's own region and in a stranger's", async () => {
  const region = (owner: string, minX: number, maxX: number): ProtectedRegion => ({
    regionId: 1, dimension: "overworld", min: { x: minX, y: 60, z: -2 }, max: { x: maxX, y: 70, z: 4 }, owner, label: "pen",
  });
  using f = farm({ entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]!, [SHEEP_B]: DEFAULT_ENTITIES[SHEEP_B]! } });
  setProtectedRegionsProvider(f.harness.bot, () => [region("Alex", 2, 3), region(f.harness.bot.username, -1, 1)]);
  const open = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(open.error, "[USE_NONE_NEAR] no grown sheep within 16 blocks; 2 grown sheep loaded, none that this call may use");
  assert.deepEqual(f.sent(), []);
});

test("a box given with no grown sheep in it: the count of the sheep out of the box is named as not usable", async () => {
  using f = farm();
  const result = await f.run({ animal: "sheep", item: "shears", within: { min: { x: 20, y: 60, z: 20 }, max: { x: 24, y: 70, z: 24 } } });
  assert.equal(result.error, "[USE_NONE_NEAR] no grown sheep within 16 blocks inside the box; 2 grown sheep loaded, none that this call may use");
  assert.deepEqual(f.sent(), []);
});

test("a grown sheep inside the box beyond 16 blocks: the refusal names it as inside the box", async () => {
  using f = farm({ entities: { [FAR_SHEEP]: { name: "sheep", position: new Vec3(21.5, 64, 22.5) } } });
  const result = await f.run({ animal: "sheep", item: "shears", within: { min: { x: 20, y: 60, z: 20 }, max: { x: 24, y: 70, z: 24 } } });
  assert.equal(
    result.error,
    "[USE_NONE_NEAR] no grown sheep within 16 blocks inside the box; the nearest grown sheep loaded inside the box is 30 blocks away at x=21 y=64 z=22",
  );
  assert.deepEqual(f.sent(), []);
});

test("a sheep exactly 16 blocks off is within the range", async () => {
  using f = farm({ entities: { [FAR_SHEEP]: { name: "sheep", position: new Vec3(16.5, 64, 0.5) } } });
  f.stances.push(new Vec3(15.5, 64, 0.5));
  assert.equal((await f.run({ animal: "sheep", item: "shears" })).used, 1);
});

test("a sheep 16.5 blocks off is past the range", async () => {
  using f = farm({ entities: { [FAR_SHEEP]: { name: "sheep", position: new Vec3(17, 64, 0.5) } } });
  const result = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(result.status, "failed");
  assert.equal(result.error, "[USE_NONE_NEAR] no grown sheep within 16 blocks; the nearest grown sheep loaded is 17 blocks away at x=17 y=64 z=0");
});

test("within the box only: the sheep outside it gets no walk and no packet", async () => {
  using f = farm();
  const result = await f.run({ animal: "sheep", item: "shears", within: { min: { x: 2, y: 63, z: 0 }, max: { x: 3, y: 66, z: 1 } } });
  assert.equal(result.used, 1);
  assert.deepEqual(f.sent(), [SHEEP_A]);
});

for (const tps of [20, 10]) {
  test(`a sheep against the fence inside the box is used: x 1.6 is short of the cell edge at 2 but past the box's fence line (1.5) at ${tps} tps`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: { name: "sheep", position: new Vec3(1.6, 64, 0.5) } } });
    const result = await f.run({ animal: "sheep", item: "shears", within: { min: { x: 2, y: 63, z: 0 }, max: { x: 3, y: 66, z: 1 } } });
    assert.equal(result.used, 1);
    assert.deepEqual(f.sent(), [SHEEP_A]);
  });

  test(`a sheep against the same fence from outside (x 1.4, past the fence line) is not used at ${tps} tps`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: { name: "sheep", position: new Vec3(1.4, 64, 0.5) } } });
    const result = await f.run({ animal: "sheep", item: "shears", within: { min: { x: 2, y: 63, z: 0 }, max: { x: 3, y: 66, z: 1 } } });
    assert.equal(result.error, "[USE_NONE_NEAR] no grown sheep within 16 blocks inside the box; 1 grown sheep loaded, none that this call may use");
    assert.deepEqual(f.sent(), []);
  });
}

test("a route that stops sends no packet and says where and why", async () => {
  using f = farm({ entities: { [FAR_SHEEP]: DEFAULT_ENTITIES[FAR_SHEEP]! } });
  f.stances.push("stuck");
  const result = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(result.status, "failed");
  assert.equal(result.error, "[USE_UNREACHABLE] could not reach the sheep at 8 64 0: no path; used 0");
  assert.deepEqual(f.sent(), []);
});

test("a route that stops after a first use is partial and keeps the first gain", async () => {
  using f = farm({ entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]!, [FAR_SHEEP]: DEFAULT_ENTITIES[FAR_SHEEP]! } });
  f.stances.push("stuck");
  const result = await f.run({ animal: "sheep", item: "shears", count: 2 });
  assert.equal(result.status, "partial");
  assert.equal(result.used, 1);
  assert.ok(total(result, "white_wool") > 0);
  assert.match(result.error, /^\[USE_UNREACHABLE\] could not reach the sheep at 8 64 0: no path; used 1$/);
});

test("a name that is not a farm animal is refused before the body: a hostile mob, a hoglin, an unknown name", async () => {
  using f = farm({ entities: { ...DEFAULT_ENTITIES, 16: { name: "hoglin", position: new Vec3(0.5, 64, 3.5) } } });
  for (const animal of ["zombie", "hoglin", "not_a_mob"]) {
    const result = await f.run({ animal, item: "shears" });
    assert.equal(result.status, "failed", animal);
    assert.match(result.error, /^\[USE_NOT_AN_ANIMAL\] /, animal);
  }
  assert.deepEqual(f.sent(), []);
  assert.equal(f.walks(), 0);
});

test("an animal in another player's region is never used on; one in the bot's own only when `within` lies inside that region (the pen's inside box)", async () => {
  const region = (owner: string, minX: number, maxX: number): ProtectedRegion => ({
    regionId: 1, dimension: "overworld", min: { x: minX, y: 60, z: -2 }, max: { x: maxX, y: 70, z: 4 }, owner, label: "pen",
  });
  using f = farm({ entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]!, [SHEEP_B]: DEFAULT_ENTITIES[SHEEP_B]! } });
  const username = f.harness.bot.username;
  // SHEEP_A (x 2.5) in a stranger's pen (x 2-3), SHEEP_B (x 0.5) in the bot's own (x -1 to 1).
  setProtectedRegionsProvider(f.harness.bot, () => [region("Alex", 2, 3), region(username, -1, 1)]);
  const open = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(open.error, "[USE_NONE_NEAR] no grown sheep within 16 blocks; 2 grown sheep loaded, none that this call may use");
  // A box wider than the own region is not the pen's inside: the own animal stays closed, the stranger's too.
  const wider = await f.run({ animal: "sheep", item: "shears", within: { min: { x: -1, y: 63, z: -2 }, max: { x: 4, y: 66, z: 4 } } });
  assert.equal(wider.error, "[USE_NONE_NEAR] no grown sheep within 16 blocks inside the box; 2 grown sheep loaded, none that this call may use");
  assert.deepEqual(f.sent(), []);
  const inside = await f.run({ animal: "sheep", item: "shears", within: { min: { x: 0, y: 63, z: 0 }, max: { x: 1, y: 66, z: 3 } } });
  assert.equal(inside.used, 1);
  assert.deepEqual(f.sent(), [SHEEP_B]);
});

test("an animal on the bot's own home plot is used; one under the bot's own built box on that plot is not", async () => {
  using f = farm({ entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]!, [SHEEP_B]: DEFAULT_ENTITIES[SHEEP_B]! } });
  const username = f.harness.bot.username;
  const dimension = f.harness.bot.game.dimension;
  const home: ProtectedRegion = {
    regionId: 1, dimension, min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 74, z: 10 }, owner: username, label: "home",
    plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } }, landId: null,
  };
  // SHEEP_A (x 2.5) stands under the house box; SHEEP_B (x 0.5, z 2.5) on the plot's open ground.
  const house: ProtectedRegion = { regionId: 2, dimension, min: { x: 2, y: 60, z: 0 }, max: { x: 3, y: 70, z: 1 }, owner: username, label: "house", landId: 1 };
  setProtectedRegionsProvider(f.harness.bot, () => [home, house]);
  const result = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(result.used, 1);
  assert.deepEqual(f.sent(), [SHEEP_B]);
});

test("a walk cancelled before the use ends with the receipt so far, no packet, nothing left; the next call works", async () => {
  // The first route waits for its abort; the next call's walk arrives at once.
  let routes = 0;
  const waiting: NavigationRuntime["navigate"] = ({ signal }) => {
    routes += 1;
    if (routes > 1) return Promise.resolve({ status: "completed", elapsedMs: 0 });
    return new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ status: "stopped", reason: "cancelled", elapsedMs: 0 }), { once: true }));
  };
  using f = farm({ entities: { [FAR_SHEEP]: DEFAULT_ENTITIES[FAR_SHEEP]! }, navigate: waiting });
  const added = listening(f);
  const cancel = new AbortController();
  const pending = f.run({ animal: "sheep", item: "shears" }, cancel.signal);
  await new Promise((resolve) => setImmediate(resolve));
  cancel.abort(new Error("cancelled by the model"));
  const result = await pending;
  assert.equal(result.status, "cancelled");
  assert.equal(result.used, 0);
  assert.equal(result.unknown, 0);
  assert.deepEqual(f.sent(), []);
  assertNothingLeft(f, added);
  // The next action from here: the same call again, the bot standing beside the sheep this time.
  f.harness.bot.entity.position.set(7.5, 64, 0.5);
  const next = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(next.status, "succeeded");
  assert.equal(next.used, 1);
});

// A reflex takeover and a death are the same abort of the call (only its reason differs): one case, at both rates, since the cut wait is server-paced.
for (const tps of [20, 10]) {
  const cause = "the bot died";
  test(`${cause} after the second send: the first gain is kept, the unseen answer is unknown, the next call finishes at ${tps} tps`, async () => {
    using f = farm({ tps });
    const added = listening(f);
    const stop = new AbortController();
    let sends = 0;
    f.harness.server.onPacket("use_entity", () => {
      sends += 1;
      if (sends === 2) stop.abort(new Error(cause));
    });
    f.stances.push(BESIDE_SHEEP_B);
    const result = await f.run({ animal: "sheep", item: "shears", count: 4 }, stop.signal);
    assert.equal(result.status, "cancelled");
    assert.equal(result.used, 2);
    assert.equal(result.unknown, 1);
    assert.ok(total(result, "white_wool") > 0, "the first use's wool is kept");
    assert.match(result.error, new RegExp(cause));
    assert.match(result.error, /not seen/);
    assert.match(createUseOnAnimalsAction(f.harness.bot, f.navigation).formatResult(result), /\nthe answer to the last use was not seen: look at your inventory and the ground/);
    assertNothingLeft(f, added);
    // The next action from here: the same call again, now on sheep that are shorn already (the bot stands beside B, and walks to A).
    f.stances.push(new Vec3(1.5, 64, 0.5));
    const next = await f.run({ animal: "sheep", item: "shears", count: 4 });
    assert.equal(next.status, "succeeded");
    assert.equal(next.used, 2);
    // A was shorn by the first call. B's answer to the cancelled send lands in this call's window, so its wool is counted here.
    assert.equal(next.unchanged, 1);
    assert.equal(woolOf(f, SHEEP_A), WOOL_SHORN);
    assert.equal(woolOf(f, SHEEP_B), WOOL_SHORN);
  });
}

for (const tps of [20, 10]) {
  test(`a stopped server does not hold a cancel: the abort ends the wait at once at ${tps} tps`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
    f.harness.server.onPacket("use_entity", () => f.harness.server.stop());
    const cancel = new AbortController();
    const pending = f.run({ animal: "sheep", item: "shears" }, cancel.signal);
    await f.harness.clock.advance(3_000);
    cancel.abort(new Error("reflex"));
    const result = await pending;
    assert.equal(result.status, "cancelled");
    assert.equal(result.unknown, 1);
  });
}

test("the item swapped out of the hand before the send is held again, not used as another", async () => {
  using f = farm({ entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! }, carried: { shears: 1, stick: 1, bucket: 1 } });
  const { bot } = f.harness;
  const lookAt = bot.lookAt.bind(bot);
  let swapped = false;
  bot.lookAt = async (...args: Parameters<typeof lookAt>) => {
    await lookAt(...args);
    if (!swapped) {
      swapped = true;
      bot.setQuickBarSlot(1);
    }
  };
  const result = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(result.status, "succeeded");
  assert.equal(result.used, 1);
  assert.equal(bot.heldItem?.name, "shears");
  assert.equal(woolOf(f, SHEEP_A), WOOL_SHORN);
});

test("next action: navigate after a done use runs to its end, the shears still in the hand", async () => {
  let real: NavigationRuntime | null = null;
  using f = farm({ ...ON_GROUND, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! }, navigate: (options) => real!.navigate(options) });
  await using navigation = createNavigationRuntime(f.harness.bot);
  real = navigation;
  const done = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  const output = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), { x: 6, y: 64, z: 6 }), 60_000);
  assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
  assert.ok(f.harness.bot.entity.position.distanceTo(new Vec3(6.5, 64, 6.5)) < 2, `stopped at ${f.harness.bot.entity.position}`);
  assert.equal(f.harness.bot.heldItem?.name, "shears");
});

test("a far sheep is walked to by the real navigation, then sheared and its wool picked up", async () => {
  let real: NavigationRuntime | null = null;
  using f = farm({
    ...ON_GROUND,
    entities: { [FAR_SHEEP]: DEFAULT_ENTITIES[FAR_SHEEP]! },
    navigate: (options) => real!.navigate(options),
  });
  await using navigation = createNavigationRuntime(f.harness.bot);
  real = navigation;
  const result = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.used, 1);
  assert.ok(total(result, "white_wool") > 0, JSON.stringify(result));
  assert.ok(f.harness.bot.entity.position.distanceTo(animalOf(f, FAR_SHEEP).position) < 3);
});

test("the only sheep dies between the aim and the send: no packet, and the call says none was there to use", async () => {
  using f = farm({ entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
  const { bot } = f.harness;
  const lookAt = bot.lookAt.bind(bot);
  bot.lookAt = async (...args: Parameters<typeof lookAt>) => {
    await lookAt(...args);
    f.harness.entities.remove(SHEEP_A);
  };
  const result = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(result.status, "failed");
  assert.equal(result.used, 0);
  // Animals were near and none could be used on: not "none near", and the text names why and what to do.
  assert.match(result.error, /^\[USE_SKIPPED\] none of the sheep near could be used on: it died, moved off or is not grown any more; call again/);
  assert.deepEqual(f.sent(), []);
});

test("an aim that never finishes is not reported as no animal near", async () => {
  using f = farm({ entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
  f.harness.bot.lookAt = () => new Promise(() => {}); // the look never ends: the real-time bound of the aim ends it
  const result = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(result.status, "failed");
  assert.match(result.error, /^\[USE_SKIPPED\] none of the sheep near could be used on: the aim did not finish; call again/);
  assert.deepEqual(f.sent(), []);
});

/** A farm whose pickup walk (the only one with an arrival handoff) is where the reflex takes the body, on `cancel`. */
function pickupCutFarm(cancel: AbortController, tps: number): Farm {
  return farm({
    tps,
    entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]!, [SHEEP_B]: DEFAULT_ENTITIES[SHEEP_B]! },
    navigate: async (options) => {
      if (options.onArrival !== undefined) {
        cancel.abort(new Error("reflex"));
        options.signal?.throwIfAborted();
      }
      return { status: "completed", elapsedMs: 0 };
    },
  });
}

// A goal met reads done (plan 2026-12-20-goal-met-reads-done, Task 4): the one use asked for was answered, then the reflex cut the pickup.
for (const tps of [20, 10]) {
  // The one use asked for, then the two uses of which the second was never made: the goal read first tells them apart.
  for (const [count, status] of [[1, "succeeded"], [2, "cancelled"]] as const) {
    test(`a cancel during the pickup of the first use, ${count} asked, answers ${status}, with the wear and what arrived counted, at ${tps} tps`, async () => {
      const cancel = new AbortController();
      using f = pickupCutFarm(cancel, tps);
      const added = listening(f);
      const result = await f.run({ animal: "sheep", item: "shears", count }, cancel.signal);
      assert.equal(result.status, status);
      assert.match(result.status === "succeeded" ? String(result.afterGoal) : result.error, /reflex/);
      assert.equal(result.used, 1);
      assert.equal(result.unknown, 0, "the server's answer was seen");
      assert.equal(result.worn, 1);
      assert.equal(result.onGround, 2, "both wool drops still lie there");
      assertNothingLeft(f, added);
    });
  }

  // The boundary: the count equals the sends, but the last answer was not seen, so the goal is not met.
  test(`a cancel while the answer to the only asked use is awaited stays cancelled with the answer unknown, at ${tps} tps`, async () => {
    using f = farm({ tps, entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
    const added = listening(f);
    const cancel = new AbortController();
    f.harness.server.onPacket("use_entity", () => cancel.abort(new Error("reflex")));
    const result = await f.run({ animal: "sheep", item: "shears", count: 1 }, cancel.signal);
    assert.equal(result.status, "cancelled");
    assert.equal(result.unknown, 1);
    assert.match(result.error, /reflex/);
    assertNothingLeft(f, added);
  });
}

test("a use that throws before the packet is no sent use and no unknown answer, and says why", async () => {
  using f = farm({ entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]! } });
  f.harness.bot.activateEntity = async () => { throw new Error("the look was refused"); };
  const result = await f.run({ animal: "sheep", item: "shears" });
  assert.equal(result.status, "failed");
  assert.equal(result.used, 0);
  assert.equal(result.unknown, 0);
  assert.equal(result.error, "the look was refused");
});

test("the item leaves the hands during the walk to the next animal: the call stops with what the first gave", async () => {
  using f = farm({
    entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]!, [FAR_SHEEP]: DEFAULT_ENTITIES[FAR_SHEEP]! },
    navigate: async (options) => {
      // A pickup walk (it has an arrival handoff) leaves the wool lying; the walk to the far sheep is where the shears go.
      if (options.onArrival === undefined) {
        f.harness.inventory.toss(f.harness.bot.registry.itemsByName.shears!.id, 1);
        f.harness.bot.entity.position.set(7.5, 64, 0.5);
      }
      return { status: "completed", elapsedMs: 0 };
    },
  });
  const result = await f.run({ animal: "sheep", item: "shears", count: 2 });
  assert.equal(result.status, "partial");
  assert.equal(result.used, 1);
  assert.match(result.error, /^\[USE_ITEM_GONE\] the shears broke or left your hands after 1 uses; gained /);
  assert.deepEqual(f.sent(), [SHEEP_A]);
});

test("the input is strict: an unknown key, a count out of 1-16, a backwards box", () => {
  assert.throws(() => parseUseOnAnimalsRequest({ animal: "sheep", item: "shears", extra: 1 }));
  assert.throws(() => parseUseOnAnimalsRequest({ animal: "sheep", item: "shears", count: 0 }));
  assert.throws(() => parseUseOnAnimalsRequest({ animal: "sheep", item: "shears", count: 17 }));
  assert.equal(parseUseOnAnimalsRequest({ animal: "sheep", item: "shears", count: 16 }).count, 16);
  assert.equal(parseUseOnAnimalsRequest({ animal: "sheep", item: "shears" }).count, 4);
  assert.throws(() => parseUseOnAnimalsRequest({ animal: "sheep", item: "shears", within: { min: { x: 3, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } } }));
  assert.equal(parseUseOnAnimalsRequest({ animal: "Minecraft:Sheep", item: "shears" }).animal, "sheep");
});

test("the action is a foreground body action that a bad key never reaches", async () => {
  using f = farm();
  const action = createUseOnAnimalsAction(f.harness.bot, f.navigation);
  assert.equal(action.name, "use_on_animals");
  assert.equal(action.execution.kind, "task");
  assert.throws(() => action.parse({ animal: "sheep", item: "shears", surprise: true }));
  assert.deepEqual(f.sent(), []);
});
