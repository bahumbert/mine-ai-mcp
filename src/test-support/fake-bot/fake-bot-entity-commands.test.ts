// The fake's entity commands (`fake-bot-entity-commands.ts`): summon, kill, tag and NoAI sent through `bot.chat`, answered
// one server tick later, at 20 and 10 server ticks a second (the world age counts the ticks at both rates).
import assert from "node:assert/strict";
import test from "node:test";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { observeMobAge } from "../../world/mob-age.js";
import { type FakeBotOptions, type FakeHarness, createFakeBot } from "./fake-bot.js";
import { installEntityCommands } from "./fake-bot-entity-commands.js";

const RATES = [20, 10] as const;
const BOT_SPOT = new Vec3(0.5, 64, 0.5);
/** The stall that a server of 20 ticks a second drops past 2 s (`fake-server.ts`): the clock goes well past it. */
const PAST_STALL_MS = 10_000;
/** The death animation of a killed animal (`DEATH_ANIMATION_TICKS`): 20 server ticks after the answer. */
const DEATH_TICKS = 20;

type Spec = NonNullable<FakeBotOptions["entities"]>[number];

/** A fake bot on a server of `ticksPerSecond` at the spot, with the entities given. */
function farm(ticksPerSecond: number, entities: Record<number, Spec> = {}): FakeHarness {
  return createFakeBot({ position: BOT_SPOT, entities, server: { ticksPerSecond } });
}

/** Advance the clock by `count` server ticks of a server at `ticksPerSecond`. */
async function ticks(harness: FakeHarness, ticksPerSecond: number, count: number): Promise<void> {
  await harness.clock.advance((count * 1_000) / ticksPerSecond);
}

/** The entity with `id` on the bot, failing the test when the server has removed it. */
function entityOn(harness: FakeHarness, id: number): Entity {
  const entity = harness.bot.entities[id];
  assert.ok(entity !== undefined, `entity ${id} is on the bot`);
  return entity;
}

for (const rate of RATES) {
  test(`summon appears after one tick at ${rate} tps`, async () => {
    const harness = farm(rate);
    const spawned: Entity[] = [];
    harness.bot.on("entitySpawn", (entity: Entity) => {
      spawned.push(entity);
    });
    harness.bot.chat("/summon cow 3 64 3 {NoAI:1b}");
    assert.equal(spawned.length, 0, "nothing before the server's tick");
    await ticks(harness, rate, 1);
    assert.equal(spawned.length, 1, "one entity announced");
    const [cow] = spawned;
    assert.equal(cow!.name, "cow");
    assert.deepEqual([cow!.position.x, cow!.position.y, cow!.position.z], [3, 64, 3]);
    assert.equal(harness.commands.noAIOf(cow!), true);
    assert.equal(harness.bot.entities[cow!.id], cow);
  });

  test(`summon Age: a negative one is young, zero is adult, at ${rate} tps`, async () => {
    const harness = farm(rate);
    const cases = [
      { age: -24000, form: "baby" },
      { age: -1, form: "baby" },
      { age: 0, form: "adult" },
    ] as const;
    // One cow per case, each on its own x so it is found by its position.
    cases.forEach(({ age }, index) => harness.bot.chat(`/summon cow ${3 + index * 2} 64 3 {Age:${age}}`));
    await ticks(harness, rate, 2);
    const cows = Object.values(harness.bot.entities).filter((entity) => entity.name === "cow");
    assert.equal(cows.length, cases.length, "every summon is answered");
    cases.forEach(({ form }, index) => {
      const cow = cows.find((entity) => entity.position.x === 3 + index * 2);
      assert.ok(cow !== undefined, `the cow of case ${index}`);
      assert.equal(observeMobAge(harness.bot, cow), form, `Age case ${index}`);
    });
  });

  test(`an Age on a name with no baby form is not summoned at ${rate} tps`, async () => {
    const harness = farm(rate);
    const summoned: Entity[] = [];
    harness.bot.on("entitySpawn", (entity: Entity) => {
      summoned.push(entity);
    });
    harness.bot.chat("/summon creeper 3 64 3 {Age:-5}");
    await ticks(harness, rate, 2);
    assert.deepEqual(summoned, [], "a creeper has no baby form: no answer, no throw");
  });

  test(`an unknown entity or key is not summoned at ${rate} tps`, async () => {
    const harness = farm(rate);
    const before = Object.keys(harness.bot.entities).length;
    harness.bot.chat("/summon item 3 64 3");
    harness.bot.chat("/summon cow 3 64 3 {Motion:[0d]}");
    harness.bot.chat("/summon not_an_entity 3 64 3");
    await ticks(harness, rate, 3);
    assert.equal(Object.keys(harness.bot.entities).length, before);
  });

  test(`every entity has a distinct uuid at ${rate} tps`, async () => {
    const harness = farm(rate, { 10: { name: "cow", position: new Vec3(1.5, 64, 0.5) }, 11: { name: "cow", position: new Vec3(2.5, 64, 0.5) } });
    harness.bot.chat("/summon cow 3 64 3");
    await ticks(harness, rate, 2);
    const uuids = Object.values(harness.bot.entities).map((entity) => entity.uuid);
    assert.ok(uuids.every((uuid) => typeof uuid === "string"));
    assert.equal(new Set(uuids).size, uuids.length);
    assert.equal(harness.bot.entity.uuid, harness.bot.players[harness.bot.username]?.uuid);
  });

  test(`kill removes after 20 ticks at ${rate} tps`, async () => {
    const harness = farm(rate, { 10: { name: "cow", position: new Vec3(1.5, 64, 0.5) } });
    const cow = entityOn(harness, 10);
    harness.bot.chat(`/kill ${cow.uuid}`);
    await ticks(harness, rate, 1);
    assert.equal(harness.bot.entities[10], cow, "still on the bot at the answer");
    await ticks(harness, rate, DEATH_TICKS - 1);
    assert.equal(harness.bot.entities[10], cow, "still on the bot 19 ticks after the answer");
    await ticks(harness, rate, 1);
    assert.equal(harness.bot.entities[10], undefined, "gone 20 ticks after the answer");
  });

  test(`kill twice and kill of a gone uuid do not throw at ${rate} tps`, async () => {
    const harness = farm(rate, { 10: { name: "cow", position: new Vec3(1.5, 64, 0.5) } });
    const { uuid } = entityOn(harness, 10);
    harness.bot.chat(`/kill ${uuid}`);
    harness.bot.chat(`/kill ${uuid}`);
    await ticks(harness, rate, DEATH_TICKS + 1);
    assert.equal(harness.bot.entities[10], undefined);
    harness.bot.chat(`/kill ${uuid}`);
    await ticks(harness, rate, 2);
    assert.equal(harness.bot.entities[10], undefined);
  });

  test(`kill never takes the bot at ${rate} tps`, async () => {
    const harness = farm(rate);
    harness.bot.chat(`/kill ${harness.bot.entity.uuid}`);
    await ticks(harness, rate, DEATH_TICKS + 2);
    assert.equal(harness.bot.entities[1], harness.bot.entity);
  });

  test(`tag and data merge set the maps at ${rate} tps`, async () => {
    const harness = farm(rate, { 10: { name: "cow", position: new Vec3(1.5, 64, 0.5) } });
    const cow = entityOn(harness, 10);
    assert.equal(harness.commands.noAIOf(cow), undefined);
    assert.equal(harness.commands.tagsOf(cow).size, 0);
    harness.bot.chat(`/tag ${cow.uuid} add shorn`);
    harness.bot.chat(`/data merge entity ${cow.uuid} {NoAI:1b}`);
    await ticks(harness, rate, 2);
    assert.ok(harness.commands.tagsOf(cow).has("shorn"));
    assert.equal(harness.commands.noAIOf(cow), true);
    harness.bot.chat(`/data merge entity ${cow.uuid} {NoAI:0b}`);
    await ticks(harness, rate, 2);
    assert.equal(harness.commands.noAIOf(cow), false);
  });

  test(`a setter with an @e selector goes to the previous handler at ${rate} tps`, async () => {
    const harness = farm(rate, { 10: { name: "cow", position: new Vec3(1.5, 64, 0.5) } });
    const cow = entityOn(harness, 10);
    // The previous handler is a recorder: installed first, the entity commands sit on top of it.
    const seen: string[] = [];
    harness.bot.chat = (command: string) => void seen.push(command);
    const commands = installEntityCommands({ bot: harness.bot, server: harness.server, entities: harness.entities });
    harness.bot.chat("/tag @e[type=minecraft:cow,limit=1] add x");
    harness.bot.chat("/data merge entity @e[type=minecraft:cow,limit=1] {NoAI:1b}");
    harness.bot.chat("/kill @e[tag=x]");
    await ticks(harness, rate, DEATH_TICKS + 2);
    assert.deepEqual(seen, ["/tag @e[type=minecraft:cow,limit=1] add x", "/data merge entity @e[type=minecraft:cow,limit=1] {NoAI:1b}", "/kill @e[tag=x]"]);
    assert.equal(commands.tagsOf(cow).size, 0);
    assert.equal(commands.noAIOf(cow), undefined);
    assert.equal(harness.bot.entities[10], cow);
  });

  test(`a stopped server gives no entity and no removal at ${rate} tps`, async () => {
    const harness = farm(rate, { 10: { name: "cow", position: new Vec3(1.5, 64, 0.5) } });
    const cow = entityOn(harness, 10);
    harness.server.stop();
    harness.bot.chat("/summon cow 3 64 3");
    harness.bot.chat(`/kill ${cow.uuid}`);
    await harness.clock.advance(PAST_STALL_MS);
    assert.equal(Object.keys(harness.bot.entities).length, 2, "no summon while stopped");
    assert.equal(harness.bot.entities[10], cow, "no removal while stopped");
    harness.server.resume();
    await ticks(harness, rate, 2);
    assert.equal(Object.keys(harness.bot.entities).length, 3, "the summon appears once the server runs");
  });

  test(`no tick listener is left after a batch at ${rate} tps`, async () => {
    const harness = farm(rate, { 10: { name: "cow", position: new Vec3(1.5, 64, 0.5) } });
    const cow = entityOn(harness, 10);
    // Count the listeners the entity commands add to the server's ticks from here on.
    let live = 0;
    const onTick = harness.server.onTick.bind(harness.server);
    harness.server.onTick = (listener: () => void) => {
      live += 1;
      const off = onTick(listener);
      return () => {
        live -= 1;
        off();
      };
    };
    harness.bot.chat("/summon cow 3 64 3");
    harness.bot.chat(`/kill ${cow.uuid}`);
    await ticks(harness, rate, DEATH_TICKS + 3);
    assert.equal(harness.bot.entities[10], undefined);
    assert.equal(live, 0);
  });
}
