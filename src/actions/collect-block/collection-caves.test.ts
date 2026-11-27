import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, itemOf } from "../../test-support/fake-bot/index.js";
import { collectBlockResultSchema, parseCollectBlockRequest } from "./contract.js";
import { caveCollectionLines, cavePolicyFigures, createCollectionCaves, createCollectionSubstitutes } from "./collection-caves.js";

test("cave input bounds, exclusivity and defaults are enforced", () => {
  for (const cave_caution of [0, 1]) assert.equal(parseCollectBlockRequest({ block_name: "stone", cave_caution }).caveCaution, cave_caution);
  for (const cave_caution of [-0.01, 1.01]) assert.throws(() => parseCollectBlockRequest({ block_name: "stone", cave_caution }));
  for (const cave_boldness of ["cautious", "steady", "bold"]) assert.equal(parseCollectBlockRequest({ block_name: "stone", cave_boldness }).caveBoldness, cave_boldness);
  assert.throws(() => parseCollectBlockRequest({ block_name: "stone", cave_boldness: "invalid" }));
  assert.throws(() => parseCollectBlockRequest({ block_name: "stone", cave_boldness: "bold", cave_caution: 0 }));
  assert.equal(parseCollectBlockRequest({ block_name: "stone" }).allowSameNeed, true);
  assert.equal(parseCollectBlockRequest({ block_name: "stone", allow_same_need: false, for_item: "oak_planks" }).forItem, "oak_planks");
  assert.equal(parseCollectBlockRequest({ block_name: "stone", allow_same_need: false }).allowSameNeed, false);
  assert.throws(() => parseCollectBlockRequest({ block_name: "stone", allow_same_need: "false" }));
  assert.throws(() => parseCollectBlockRequest({ block_name: "stone", for_item: "not an item" }));
});

test("persona and numeric policies apply exposure once", () => {
  for (const [boldness, expected, cost] of [["cautious", 0.84, 53.76], ["steady", 0.68, 43.52], ["bold", 0.52, 33.28]] as const) {
    assert.equal(cavePolicyFigures({ caveBoldness: boldness }, 1).effectiveCaution, 1);
    assert.ok(Math.abs(cavePolicyFigures({ caveBoldness: boldness }, 0.52).effectiveCaution - expected) < 1e-9);
    assert.ok(Math.abs(cavePolicyFigures({ caveBoldness: boldness }, 0.52).effectiveCaution * 64 - cost) < 1e-9);
  }
  assert.equal(cavePolicyFigures({ caveCaution: 0.5 }, 0.52).effectiveCaution, 0.26);
  assert.ok(Math.abs(cavePolicyFigures({ caveCaution: 0.5 }, 0.52).effectiveCaution * 64 - 16.64) < 1e-9);
});

test("legacy request creates no cave policy", () => {
  assert.equal(createCollectionCaves(createFakeBot().bot, parseCollectBlockRequest({ block_name: "stone" })), undefined);
});

test("scan weighing follows daylight, thunder, difficulty, exact target and unknown conditions", async () => {
  const request = parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 });
  const { bot, server, clock } = createFakeBot();
  const caves = createCollectionCaves(bot, request)!;
  server.setDayTime(11_999);
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.enabled!(), true);
  server.setDayTime(12_000);
  caves.targetCost.beginScan();
  assert.deepEqual([caves.targetCost.enabled(), caves.receipt([]).weighed, caves.receipt([]).notWeighed], [false, false, "night"]);
  server.setDayTime(1_000);
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.enabled(), true);
  server.setWeather("thunder");
  await clock.advance(50);
  caves.targetCost.beginScan();
  assert.deepEqual([caves.targetCost.enabled(), caves.receipt([]).notWeighed], [false, "thunder"]);
  server.setWeather("clear");
  await clock.advance(50);
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.enabled(), true);
  const thunder = createFakeBot({ server: { weather: "thunder" } });
  thunder.server.setDayTime(1_000);
  const unknownWeather = createFakeBot().bot;
  Object.defineProperty(unknownWeather, "thunderState", { value: undefined });
  for (const [subject, reason] of [
    [createCollectionCaves(thunder.bot, request)!, "thunder"],
    [createCollectionCaves(createFakeBot({ difficulty: "peaceful" }).bot, request)!, "peaceful"],
    [createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 0 }))!, "caution 0"],
    [createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1, x: 0, y: 64, z: 0 }))!, "exact target"],
    [createCollectionCaves(createFakeBot({ server: { timePacketYet: false } }).bot, request)!, "unknown conditions"],
    [createCollectionCaves(unknownWeather, request)!, "unknown conditions"],
  ] as const) assert.deepEqual([subject.targetCost.enabled(), subject.receipt([]).weighed, subject.receipt([]).notWeighed], [false, false, reason]);
});

test("source labels survive a dig and unknown is never counted as open", () => {
  const { bot, world } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
  const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 0 }))!;
  const position = { x: 1, y: 66, z: 0 };
  const target = { position };
  const scan = { candidates: [target], passedOver: [] };
  caves.targetCost.beginScan();
  caves.onScan(scan);
  assert.equal(caves.classOf(position), true);
  world.setCell(new Vec3(0, 64, 0), "stone");
  assert.equal(caves.classOf(position), true);
  const receipt = caves.receipt([position, { x: 900, y: 64, z: 900 }]);
  assert.deepEqual([receipt.brokeCave, receipt.brokeOpen, receipt.brokeUnknown], [1, 0, 1]);
});

test("the receipt counts the labels the attempt kept, not the scan's current classes", () => {
  const { bot, server } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
  server.setDayTime(1_000);
  const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }))!;
  const receipt = caves.receipt([{ x: 9, y: 66, z: 9 }], () => true);
  assert.deepEqual([receipt.brokeCave, receipt.brokeOpen, receipt.brokeUnknown], [1, 0, 0]);
});

test("a known cave target receives the numeric caution cost", () => {
  const { bot, server, inventory } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
  server.setDayTime(1_000);
  const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 0.5 }))!;
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.cost({ x: 1, y: 66, z: 0 }), 32);
  assert.deepEqual([caves.receipt([]).mode, caves.receipt([]).caution, caves.receipt([]).exposure, caves.receipt([]).effectiveCaution], ["numeric", 0.5, 1, 0.5]);
  inventory.updateSlot(36, itemOf(bot.registry, "wooden_sword"));
  const next = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 0.5 }))!;
  next.targetCost.beginScan();
  assert.deepEqual([next.receipt([]).mode, next.receipt([]).caution, next.receipt([]).exposure, next.receipt([]).effectiveCaution], ["numeric", 0.5, 0.98, 0.49]);
  assert.ok(Math.abs(next.targetCost.cost({ x: 1, y: 66, z: 0 })! - 31.36) < 1e-9);
  const inherited = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }))!;
  inherited.targetCost.beginScan();
  assert.deepEqual([inherited.receipt([]).mode, inherited.receipt([]).boldness, inherited.receipt([]).exposure], ["inherited", "steady", 0.98]);
  assert.ok(Math.abs(inherited.receipt([]).effectiveCaution - 0.9866666666666667) < 1e-9);
  assert.ok(Math.abs(inherited.targetCost.cost({ x: 1, y: 66, z: 0 })! - 63.14666666666667) < 1e-9);
});

test("a passed-over cave keeps its witness, and an unloaded source remains unknown", () => {
  const { bot, server } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
  server.setDayTime(1_000);
  const request = parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 });
  const caves = createCollectionCaves(bot, request)!;
  const target = { position: { x: 2, y: 66, z: 0 } };
  const scan = { candidates: [target], passedOver: [target] };
  caves.targetCost.beginScan();
  caves.onScan(scan);
  assert.equal(caves.receipt([]).caveInReach, true);
  assert.equal(caves.receipt([]).passedOverCave, 1);
  assert.deepEqual(caves.receipt([]).passedOverNearest, { ...target.position, distance: bot.entity.position.distanceTo(new Vec3(2.5, 66.5, 0.5)) });
  caves.onScan({ candidates: [], passedOver: [] });
  assert.equal(caves.receipt([]).passedOverCave, 1);
  assert.equal(caves.receipt([]).passedOverNearest?.x, 2);
  const second = { position: { x: 1, y: 66, z: 0 } };
  caves.onScan({ candidates: [target, second], passedOver: [target, second] });
  assert.equal(caves.receipt([]).passedOverCave, 2);
  assert.equal(caves.receipt([]).passedOverNearest?.x, 1);
  const unloaded = createCollectionCaves(createFakeBot({ loadedColumns: [] }).bot, request)!;
  unloaded.targetCost.beginScan();
  assert.equal(unloaded.targetCost.cost(target.position), null);
  unloaded.onScan(scan);
  assert.equal(unloaded.classOf(target.position), null);
  assert.equal(unloaded.receipt([target.position]).brokeUnknown, 1);
  assert.equal(unloaded.receipt([target.position]).openInReach, false);
});

test("cave result evidence rejects extra fields and invalid unknown counts", () => {
  const receipt = { mode: "numeric", caution: 1, exposure: 1, effectiveCaution: 1, weighed: true, notWeighed: null,
    brokeCave: 0, brokeOpen: 0, brokeUnknown: 1, openInReach: false, caveInReach: false,
    passedOverCave: 0, passedOverNearest: null };
  const collected = { requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 1,
    brokenAt: [{ x: 0, y: 64, z: 0, distanceFromStart: 1 }], caves: { ...receipt, sameNeed: null, runs: [receipt] } };
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected }).success, true);
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected: { ...collected, caves: { ...collected.caves, extra: 1 } } }).success, false);
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected: { ...collected, caves: { ...collected.caves, brokeUnknown: -1 } } }).success, false);
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected: { ...collected, brokenAt: [{ ...collected.brokenAt[0], extra: 1 }] } }).success, false);
});

test("the cave line drops the nearest clause when no cave was passed over and rounds the caution to two decimals", () => {
  const receipt = { mode: "numeric" as const, caution: 0.9733333333333334, exposure: 1, effectiveCaution: 0.9733333333333334, weighed: true, notWeighed: null,
    brokeCave: 0, brokeOpen: 1, brokeUnknown: 0, openInReach: true, caveInReach: false,
    passedOverCave: 0, passedOverNearest: null };
  const [line] = caveCollectionLines({ ...receipt, sameNeed: null, runs: [] });
  assert.equal(line, "Cave caution 0.97, gear exposure 1: took 1 open blocks and 0 in caves; passed over 0 cave blocks.");
});

test("an inherited effective caution also prints with two decimals", () => {
  const receipt = { mode: "inherited" as const, boldness: "steady" as const, caution: 0.5, effectiveCaution: 0.9733333333333334, exposure: 1, weighed: true, notWeighed: null,
    brokeCave: 0, brokeOpen: 1, brokeUnknown: 0, openInReach: true, caveInReach: false,
    passedOverCave: 0, passedOverNearest: null };
  const [line] = caveCollectionLines({ ...receipt, sameNeed: null, runs: [] });
  assert.equal(line, "Cave caution 0.97, gear exposure 1: took 1 open blocks and 0 in caves; passed over 0 cave blocks. inherited from steady");
});

test("an open source is classified without adding cave cost", () => {
  const { bot } = createFakeBot({ groundY: 63 });
  const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }))!;
  const position = { x: 0, y: 63, z: 0 };
  const target = { position };
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.cost(position), 0);
  caves.onScan({ candidates: [target], passedOver: [] });
  assert.equal(caves.classOf(position), false);
  assert.equal(caves.receipt([position]).brokeOpen, 1);
  assert.equal(caves.receipt([]).openInReach, true);
});

test("same-need cell permission rejects palette entries and replacements, retaining only stable removal identity", () => {
  const { bot, world } = createFakeBot({ groundY: null, cells: { "9,78,0": "stone" } });
  const substitutes = createCollectionSubstitutes(bot, parseCollectBlockRequest({ block_name: "deepslate", cave_caution: 1 }), {
    blockNames: new Set(["deepslate"]), collectable: new Set(["deepslate", "cobbled_deepslate"]), withinRange: () => true,
  });
  const asked = [{ position: { x: 1, y: 66, z: 0 } }];
  substitutes.additionalTargets(asked, () => true);
  const before = bot.blockAt(new Vec3(9, 78, 0))!;
  assert.equal(substitutes.matches(before), true);
  const palette = bot.blockAt(new Vec3(9, 78, 0))!;
  palette.position = null!; // Mineflayer palette callbacks carry no cell (mine-process.ts MineRequest.matches).
  assert.equal(substitutes.matches(palette), false);
  world.setCell(new Vec3(8, 78, 0), "stone");
  assert.equal(substitutes.matches(bot.blockAt(new Vec3(8, 78, 0))!), false);
  world.setCell(before.position, "cobblestone");
  assert.equal(substitutes.matches(bot.blockAt(before.position)!), false);
  assert.equal(substitutes.matchesTracked(bot.blockAt(before.position)!, before), false);
  substitutes.clear();
  assert.equal(substitutes.matches(before), false);
  assert.equal(substitutes.matchesTracked(before, before), true);
});

test("same-need items are protected only after admission", () => {
  const { bot } = createFakeBot({ groundY: null, cells: { "9,78,0": "stone" } });
  const substitutes = createCollectionSubstitutes(bot, parseCollectBlockRequest({ block_name: "deepslate", cave_boldness: "steady" }), {
    blockNames: new Set(["deepslate"]), collectable: new Set(["deepslate", "cobbled_deepslate"]), withinRange: () => true,
  });
  assert.equal(substitutes.protectedItems.has("cobblestone"), false);
  substitutes.admit(bot.blockAt(new Vec3(9, 78, 0))!);
  assert.equal(substitutes.protectedItems.has("stone"), true);
  assert.equal(substitutes.protectedItems.has("cobblestone"), true);
});

test("unscoped same-need text names the recipe reason and tells the model to replan carried items", () => {
  const { bot } = createFakeBot();
  const receipt = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "deepslate", cave_caution: 1 }))!.receipt([]);
  const caves = { ...receipt, sameNeed: { asked: "cobbled_deepslate", took: ["cobblestone"], forItem: null }, runs: [] };
  const text = caveCollectionLines(caves, bot.registry).join("\n");
  assert.match(text, /took cobblestone for the same need as cobbled_deepslate \(brewing_stand and 6 other recipes\)/u);
  assert.match(text, /Replan with the carried items/u);
});
