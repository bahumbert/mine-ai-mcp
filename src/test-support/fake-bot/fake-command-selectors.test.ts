// The fake's command selectors: what `parseSelector` reads and what `resolveSelector` picks from the fake's entities
// (the server's selector forms as the commands of contract checks write them; the fake answers only these).
import assert from "node:assert/strict";
import test from "node:test";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { type FakeHarness, createFakeBot } from "./fake-bot.js";
import { parseSelector, resolveSelector } from "./fake-command-selectors.js";

const BOT_SPOT = new Vec3(0.5, 64, 0.5);

/** The selector world of a harness, with the tags a test gives by entity id. */
function worldOf(harness: FakeHarness, tags: Map<number, Set<string>> = new Map()) {
  return { bot: harness.bot, tagsOf: (entity: Entity): ReadonlySet<string> => tags.get(entity.id) ?? new Set<string>() };
}

/** The context of a command from the bot's own place: its entity as the executor, its feet as the origin. */
function contextOf(harness: FakeHarness, origin: Vec3 = BOT_SPOT) {
  return { executor: harness.bot.entity, origin };
}

/** Parse `text` and resolve it; a text the fake does not parse fails the test. */
function pick(harness: FakeHarness, text: string, tags?: Map<number, Set<string>>, origin?: Vec3): number[] {
  const selector = parseSelector(text);
  assert.ok(selector !== undefined, `${text} parses`);
  return resolveSelector(worldOf(harness, tags), selector, contextOf(harness, origin)).map((entity) => entity.id);
}

test("bare forms parse", () => {
  const harness = createFakeBot();
  const { uuid } = harness.bot.entity;
  assert.equal(typeof uuid, "string");
  for (const text of ["@s", "@e", "@a", uuid ?? "", "TestBot"]) assert.notEqual(parseSelector(text), undefined, text);
});

test("@s with args", () => {
  const harness = createFakeBot();
  for (const text of ["@s[tag=x]", "@s[distance=..3]", "@s[x=0.5,y=64,z=0.5,distance=..3]"]) assert.notEqual(parseSelector(text), undefined, text);
  assert.deepEqual(pick(harness, "@s[tag=x]", new Map([[harness.bot.entity.id, new Set(["x"])]])), [harness.bot.entity.id]);
});

test("type and tag and not-tag, and @s with a tag: an untagged executor is no match", () => {
  const harness = createFakeBot({
    entities: {
      10: { name: "cow", position: new Vec3(1.5, 64, 0.5) },
      11: { name: "cow", position: new Vec3(2.5, 64, 0.5) },
      12: { name: "pig", position: new Vec3(3.5, 64, 0.5) },
    },
  });
  const tags = new Map([[10, new Set(["x"])]]);
  assert.deepEqual(pick(harness, "@e[type=minecraft:cow,tag=x]", tags), [10]);
  assert.deepEqual(pick(harness, "@e[type=minecraft:cow,tag=!x]", tags), [11]);
  assert.deepEqual(pick(harness, "@e[type=minecraft:pig]", tags), [12]);
  assert.deepEqual(pick(harness, "@s[tag=x]"), []);
  assert.deepEqual(pick(harness, "@s[tag=x]", new Map([[harness.bot.entity.id, new Set(["x"])]])), [harness.bot.entity.id]);
});

test("distance from x y z", () => {
  const harness = createFakeBot({
    entities: {
      10: { name: "cow", position: new Vec3(1.5, 64, 0.5) },
      11: { name: "cow", position: new Vec3(20.5, 64, 0.5) },
    },
  });
  // The origin is far off: only the x, y, z of the selector can pick the near cow.
  assert.deepEqual(pick(harness, "@e[type=minecraft:cow,x=0.5,y=64,z=0.5,distance=..5]", undefined, new Vec3(100, 64, 100)), [10]);
});

test("distance from the origin", () => {
  // The cow at 5 blocks is inside `..5` (the boundary), the one at 6 is outside.
  const harness = createFakeBot({
    entities: {
      10: { name: "cow", position: new Vec3(1.5, 64, 0.5) },
      11: { name: "cow", position: new Vec3(5.5, 64, 0.5) },
      12: { name: "cow", position: new Vec3(6.5, 64, 0.5) },
    },
  });
  assert.deepEqual(pick(harness, "@e[type=minecraft:cow,distance=..5]"), [10, 11]);
});

test("sort nearest with limit", () => {
  const harness = createFakeBot({
    entities: {
      10: { name: "cow", position: new Vec3(6.5, 64, 0.5) },
      11: { name: "cow", position: new Vec3(1.5, 64, 0.5) },
    },
  });
  assert.deepEqual(pick(harness, "@e[type=minecraft:cow,sort=nearest,limit=1]"), [11]);
  assert.deepEqual(pick(harness, "@e[type=minecraft:cow,sort=nearest,limit=2]"), [11, 10]);
});

test("@a has the bot once, and an animal is not @a", () => {
  // The bot is in `bot.players` with its own entity: the players are deduplicated by entity. A cow on the bot is no player.
  const harness = createFakeBot({ entities: { 10: { name: "cow", position: new Vec3(1.5, 64, 0.5) } } });
  assert.deepEqual(pick(harness, "@a"), [harness.bot.entity.id]);
});

test("gamemode matches the bot only", () => {
  const harness = createFakeBot({ gameMode: "survival" });
  assert.deepEqual(pick(harness, "@a[gamemode=survival]"), [harness.bot.entity.id]);
  assert.deepEqual(pick(harness, "@a[gamemode=creative]"), []);
});

test("an unknown argument is no selector", () => {
  for (const text of ["@e[nbt={Health:1}]", "@e[foo=bar]", "@e[type=minecraft:cow,limit=1,foo=1]", "@x", "@e[type=minecraft:cow"]) {
    assert.equal(parseSelector(text), undefined, text);
  }
});
