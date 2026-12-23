/**
 * The fake bot's answers to food held in the main hand, as contract check `animal-tempt-follow` measured them on the real 1.21.4
 * server (facts `animal-farm.md` "Tempt and follow", 2026-12-14, 6 trials at 20 tps and 6 at 10): a grown cow 6, 9 and 10 blocks away came at both rates,
 * 11 and 12 in some trials only; a follower keeps 2.11 blocks from a bot that stands with the food; its pace is 0.102 to 0.134 blocks a server tick at
 * 20 tps and 0.087 to 0.151 at 10; a young chicken came for wheat seeds; the food swapped for dirt stopped it. The open gate: a cow entered
 * through it 18 of 18 at each rate from 3.0 blocks inside, and stood outside from 2.0 in 6 of 6 at each rate (facts `animal-farm.md` "The open gate",
 * arms A and B).
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { type FakeBotOptions, type FakeHarness, createFakeBot } from "./fake-bot.js";
import { listenersAddedSince } from "./listener-counts.js";

const COW_ID = 20;
const SECOND_COW_ID = 21;
const RATES = [20, 10] as const;
/** The facts' stand-off from a bot standing with the food (60 of 60 readings: 2.11). */
const STAND_OFF = 2.11;
/** The facts' pace in blocks a server tick: the widest span of both rates, 0.087 (10 tps) to 0.151 (10 tps); 20 tps is 0.102 to 0.134 inside it. */
const PACE_MIN = 0.087;
const PACE_MAX = 0.151;
/** The largest start gap that came in every trial at both rates (facts `animal-farm.md` "Tempt and follow": 10 blocks, 6 of 6 each rate); 11 and 12 came in some trials only (1 to 3 of 6), so the fake's bound sits just past 10. */
const CAME_AT = 10;
const JUST_PAST_CAME = 10.1;
const NEVER_CAME_AT = 12;
/** The facts' stop bound: 6 of 6 at 20 tps and 5 of 6 at 10 stopped within this many ticks of the food leaving the hand (one 10-tps trial came 3.45 nearer: not reproduced). */
const STOP_WITHIN_TICKS = 19;
const BOT_FEET = new Vec3(0.5, 64, 0.5);

const rateOf = new WeakMap<FakeHarness, number>();

/** A bot with dirt in hand and wheat, seeds and dirt in the pack; `entities` are the animals. */
function field(entities: FakeBotOptions["entities"], options: FakeBotOptions = {}): FakeHarness {
  const harness = createFakeBot({ position: BOT_FEET, carried: { dirt: 1, wheat: 5, wheat_seeds: 3 }, entities, ...options });
  rateOf.set(harness, options.server?.ticksPerSecond ?? 20);
  return harness;
}

const advanceTicks = (harness: FakeHarness, ticks: number) => harness.clock.advance((ticks * 1_000) / rateOf.get(harness)!);
const hold = (harness: FakeHarness, item: string) => harness.bot.equip(harness.bot.registry.itemsByName[item]!.id, "hand");
const cow = (harness: FakeHarness, id = COW_ID): Entity => harness.bot.entities[id]!;
const gapOf = (harness: FakeHarness, animal: Entity) => Math.hypot(animal.position.x - harness.bot.entity.position.x, animal.position.z - harness.bot.entity.position.z);
const cowAt = (blocks: number, z = 0.5) => ({ [COW_ID]: { name: "cow", position: new Vec3(BOT_FEET.x + blocks, 64, z) } });

for (const ticksPerSecond of RATES) {
  test(`a held food pulls a cow within range and it stops at the measured stand-off at ${ticksPerSecond} tps`, async () => {
    const h = field(cowAt(6), { server: { ticksPerSecond } });
    await hold(h, "wheat");
    await advanceTicks(h, 100);
    assert.ok(Math.abs(gapOf(h, cow(h)) - STAND_OFF) < 0.05, `the cow stands ${gapOf(h, cow(h)).toFixed(2)} from the bot, measured ${STAND_OFF}`);
    await advanceTicks(h, 40);
    assert.ok(Math.abs(gapOf(h, cow(h)) - STAND_OFF) < 0.05, "it keeps its distance while the food is held");
  });

  test(`the client hears the cow's moves as the game's position packets, one per server tick, at ${ticksPerSecond} tps`, async () => {
    const h = field(cowAt(6), { server: { ticksPerSecond } });
    const packets: { name: string; tick: number }[] = [];
    for (const name of ["rel_entity_move", "entity_move_look", "sync_entity_position"]) h.bot._client.on(name, (data: { entityId: number }) => { if (data.entityId === COW_ID) packets.push({ name, tick: h.server.gameTime }); });
    const moved: number[] = [];
    h.bot.on("entityMoved", (entity) => { if (entity.id === COW_ID) moved.push(entity.position.x); });
    await hold(h, "wheat");
    await advanceTicks(h, 60);
    assert.ok(packets.length > 10, `${packets.length} position packets`);
    assert.equal(moved.length, packets.length);
    assert.ok(moved.at(-1)! < moved[0]!, "the client's cow position came nearer by those packets");
    const ticks = packets.map(({ tick }) => tick);
    assert.ok(ticks.every((tick, index) => index === 0 || tick - ticks[index - 1]! <= 1), "one packet each server tick while it walks");
  });

  test(`its pace is the measured blocks a server tick at ${ticksPerSecond} tps`, async () => {
    const h = field(cowAt(8), { server: { ticksPerSecond } });
    const start = cow(h).position.clone();
    await hold(h, "wheat");
    const before = h.server.gameTime;
    await advanceTicks(h, 20);
    const pace = start.distanceTo(cow(h).position) / (h.server.gameTime - before);
    assert.ok(pace >= PACE_MIN && pace <= PACE_MAX, `${pace.toFixed(3)} blocks a server tick, measured ${PACE_MIN} to ${PACE_MAX}`);
  });

  test(`a young chicken comes for wheat seeds and a young cow for wheat at ${ticksPerSecond} tps`, async () => {
    const h = field({ 30: { name: "chicken", position: new Vec3(6.5, 64, 0.5), baby: true }, 31: { name: "cow", position: new Vec3(0.5, 64, 6.5), baby: true } }, { server: { ticksPerSecond } });
    await hold(h, "wheat_seeds");
    await advanceTicks(h, 150);
    assert.ok(gapOf(h, h.bot.entities[30]!) < 3, "the young chicken came");
    assert.equal(gapOf(h, h.bot.entities[31]!), 6, "the young cow does not eat seeds");
    await hold(h, "wheat");
    await advanceTicks(h, 150);
    assert.ok(gapOf(h, h.bot.entities[31]!) < 3, "the young cow came for wheat");
  });

  test(`not held it stops: the food swapped for dirt ends the walk at ${ticksPerSecond} tps`, async () => {
    const h = field(cowAt(8), { server: { ticksPerSecond } });
    await hold(h, "wheat");
    await advanceTicks(h, 20);
    await hold(h, "dirt");
    await advanceTicks(h, STOP_WITHIN_TICKS);
    const stoppedAt = cow(h).position.clone();
    await advanceTicks(h, 100);
    assert.ok(stoppedAt.distanceTo(cow(h).position) < 0.001, `it walked on more than ${STOP_WITHIN_TICKS} ticks after the food left the hand`);
    assert.ok(gapOf(h, cow(h)) > 3, "it had not arrived");
  });
}

for (const ticksPerSecond of RATES) {
  test(`at the largest start gap that came in every trial the cow comes, just past it stays, at ${ticksPerSecond} tps`, async () => {
    const h = field({
      ...cowAt(CAME_AT),
      [SECOND_COW_ID]: { name: "cow", position: new Vec3(BOT_FEET.x, 64, BOT_FEET.z + JUST_PAST_CAME) },
      22: { name: "cow", position: new Vec3(BOT_FEET.x, 64, BOT_FEET.z - NEVER_CAME_AT) },
    }, { server: { ticksPerSecond } });
    await hold(h, "wheat");
    await advanceTicks(h, 200);
    assert.ok(gapOf(h, cow(h)) < 3, `the cow at ${CAME_AT} blocks came`);
    assert.equal(gapOf(h, cow(h, SECOND_COW_ID)), JUST_PAST_CAME, `the cow at ${JUST_PAST_CAME} blocks stays: the fake's bound is just past the largest gap every trial came from`);
    assert.equal(gapOf(h, cow(h, 22)), NEVER_CAME_AT, `the cow at ${NEVER_CAME_AT} blocks stays: 11 and 12 blocks came in some trials only`);
  });
}

test("a food that is not the kind's stays: a cow does not come for seeds, and a named food replaces the tag", async () => {
  const h = field(cowAt(6), { temptFoods: { cow: ["dirt"] } });
  await hold(h, "wheat");
  await advanceTicks(h, 100);
  assert.equal(gapOf(h, cow(h)), 6, "the option replaces the tag: wheat is no food for the cow here");
  await hold(h, "dirt");
  await advanceTicks(h, 100);
  assert.ok(gapOf(h, cow(h)) < 3, "the named food pulls it");
  const plain = field(cowAt(6));
  await hold(plain, "wheat_seeds");
  await advanceTicks(plain, 100);
  assert.equal(gapOf(plain, cow(plain)), 6, "wheat_seeds is not in cow_food");
});

test("a zombie and an item entity do not follow the food", async () => {
  const h = field({ 40: { name: "zombie", position: new Vec3(6.5, 64, 0.5) }, 41: { name: "pig", position: new Vec3(0.5, 64, -5.5) } });
  await hold(h, "wheat");
  await advanceTicks(h, 100);
  assert.equal(gapOf(h, h.bot.entities[40]!), 6);
  assert.equal(gapOf(h, h.bot.entities[41]!), 6, "wheat is no food of a pig");
});

/** The ring of fence cells around `centre` (cell units): the 8 neighbours at `radius` cells. */
function ring(centreX: number, centreZ: number, radius: number, gate?: { x: number; z: number; open: boolean }): Record<string, string | { name: string; properties: Record<string, string | boolean> }> {
  const cells: Record<string, string | { name: string; properties: Record<string, string | boolean> }> = {};
  for (let x = -radius; x <= radius; x += 1) {
    for (let z = -radius; z <= radius; z += 1) {
      if (Math.abs(x) !== radius && Math.abs(z) !== radius) continue;
      const here = { x: centreX + x, z: centreZ + z };
      cells[`${here.x},64,${here.z}`] = gate !== undefined && here.x === gate.x && here.z === gate.z ? { name: "oak_fence_gate", properties: { facing: "west", open: gate.open } } : "oak_fence";
    }
  }
  return cells;
}

test("a fence ring around the cow stops it and a closed gate stops it", async () => {
  const closedRing = field(cowAt(7), { cells: ring(7, 0, 1) });
  await hold(closedRing, "wheat");
  await advanceTicks(closedRing, 200);
  assert.equal(gapOf(closedRing, cow(closedRing)), 7, "a cow in a closed ring stays");
  const closedGate = field(cowAt(7), { cells: ring(7, 0, 1, { x: 6, z: 0, open: false }) });
  await hold(closedGate, "wheat");
  await advanceTicks(closedGate, 200);
  assert.equal(gapOf(closedGate, cow(closedGate)), 7, "a closed gate holds it");
});

test("an open gate lets a cow out of its ring and it follows the bot out (facts animal-farm.md \"The open gate\", arm D)", async () => {
  const opened = field(cowAt(7), { cells: ring(7, 0, 1, { x: 6, z: 0, open: true }) });
  await hold(opened, "wheat");
  await advanceTicks(opened, 200);
  assert.ok(gapOf(opened, cow(opened)) < 3, "it left the ring by the open gate and came");
});

// a pen of 3x3 inside (ring at 2 cells of z 8 to 12, the open gate in the z 8 row), the cow 4 blocks outside the gate: where the bot stands decides whether the 2.11 stand-off ends inside the doorway
for (const [where, botZ, enters] of [["the pen's far inner cell, 3 blocks from the gate plane", 11.5, true], ["the pen's centre cell, 2 blocks from the gate plane", 10.5, false]] as const) {
  test(`with the bot at ${where} the cow ${enters ? "enters by the doorway" : "stops outside it"} (facts animal-farm.md "The open gate", arm ${enters ? "A" : "B"})`, async () => {
    const pen = field({ [COW_ID]: { name: "cow", position: new Vec3(0.5, 64, 4.5) } }, { position: new Vec3(0.5, 64, botZ), cells: ring(0, 10, 2, { x: 0, z: 8, open: true }) });
    const seen: Vec3[] = [];
    pen.bot.on("entityMoved", (entity) => { if (entity.id === COW_ID) seen.push(entity.position.clone()); });
    await hold(pen, "wheat");
    await advanceTicks(pen, 300);
    assert.ok(Math.abs(gapOf(pen, cow(pen)) - STAND_OFF) < 0.05, "it keeps the stand-off");
    assert.equal(cow(pen).position.z > 8.5, enters, `the cow stands at z ${cow(pen).position.z.toFixed(2)}, the gate plane is at z 8.5`);
    assert.ok(seen.every(({ x, z }) => z < 8 || z > 9 || (x > 0 && x < 1)), "it crossed the fence row only inside the doorway");
  });
}

/** A 5x5 pen (ring at 2 cells of z 8 to 12, the bot inside at 10.5) whose z 8 row is open at the x cells given: 1 cell is a 1-wide doorway, 2 a 2-wide one. */
function doorwayPen(openXs: readonly number[]) {
  const cells = ring(0, 10, 2);
  for (const x of openXs) cells[`${x},64,8`] = { name: "oak_fence_gate", properties: { facing: "west", open: true } };
  return cells;
}
/** Two grown cows 1.5 blocks apart side by side, 6 blocks outside the pen's doorway row, and the bot inside it. */
const PAIR_START = { [COW_ID]: { name: "cow", position: new Vec3(0.5, 64, 4.5) }, [SECOND_COW_ID]: { name: "cow", position: new Vec3(2.0, 64, 4.5) } };
const INSIDE_POSITION = new Vec3(0.5, 64, 10.5);

for (const ticksPerSecond of RATES) {
  test(`two cows side by side stop outside a 1-wide open doorway, one cow alone comes in, at ${ticksPerSecond} tps`, async () => {
    const pair = field(PAIR_START, { position: INSIDE_POSITION, cells: doorwayPen([0]), server: { ticksPerSecond } });
    await hold(pair, "wheat");
    await advanceTicks(pair, 300);
    assert.ok(cow(pair).position.z < 8, `the first cow stands at z ${cow(pair).position.z.toFixed(2)}, outside the gate cell (z 8 to 9)`);
    assert.ok(cow(pair, SECOND_COW_ID).position.z < 8, `the second cow stands at z ${cow(pair, SECOND_COW_ID).position.z.toFixed(2)}, outside the gate cell`);
    const alone = field({ [COW_ID]: PAIR_START[COW_ID] }, { position: INSIDE_POSITION, cells: doorwayPen([0]), server: { ticksPerSecond } });
    await hold(alone, "wheat");
    await advanceTicks(alone, 300);
    assert.ok(cow(alone).position.z > 8, "one cow alone comes through the same doorway: the stop is the pair's");
  });

  test(`two cows side by side pass a 2-wide open doorway at ${ticksPerSecond} tps`, async () => {
    const pair = field(PAIR_START, { position: INSIDE_POSITION, cells: doorwayPen([0, 1]), server: { ticksPerSecond } });
    await hold(pair, "wheat");
    await advanceTicks(pair, 300);
    assert.ok(cow(pair).position.z > 8, `the first cow came in: it stands at z ${cow(pair).position.z.toFixed(2)}`);
    assert.ok(cow(pair, SECOND_COW_ID).position.z > 8, `the second cow came in: it stands at z ${cow(pair, SECOND_COW_ID).position.z.toFixed(2)}`);
  });
}

test("a wall between them is walked round by its end, never through it", async () => {
  const wall: Record<string, string> = {};
  for (let z = -3; z <= 1; z += 1) wall[`3,64,${z}`] = "oak_fence";
  const h = field({ [COW_ID]: { name: "cow", position: new Vec3(7.5, 64, 0.5) } }, { cells: wall });
  const path: Vec3[] = [];
  h.bot.on("entityMoved", (entity) => { if (entity.id === COW_ID) path.push(entity.position.clone()); });
  await hold(h, "wheat");
  await advanceTicks(h, 300);
  assert.ok(gapOf(h, cow(h)) < 3, "it came round the wall");
  assert.ok(path.every(({ x, z }) => !(x > 3 && x < 4 && z > -3 && z < 2)), "it never stood in the wall");
  const walked = path.slice(1).reduce((sum, point, index) => sum + point.distanceTo(path[index]!), 0);
  const straight = 7 - STAND_OFF;
  assert.ok(walked > straight && walked < straight * 1.6, `a path of ${walked.toFixed(1)} blocks round a wall for a straight ${straight.toFixed(1)}`);
});

test("a cow that was moved by the test is followed from where the client sees it, and a removed cow ends its walk quietly", async () => {
  const h = field(cowAt(6));
  await hold(h, "wheat");
  await advanceTicks(h, 10);
  cow(h).position.set(0.5, 64, 7.5);
  await advanceTicks(h, 200);
  assert.ok(gapOf(h, cow(h)) < 3, "it came from its new place");
  const id = cow(h).id;
  h.entities.remove(id);
  await advanceTicks(h, 20);
  assert.equal(h.bot.entities[id], undefined);
});

for (const ticksPerSecond of RATES) {
  test(`a cow with NoAI stands still for the held food and walks again when its AI is back, at ${ticksPerSecond} tps`, async () => {
    const h = field(cowAt(6), { server: { ticksPerSecond } });
    const start = cow(h).position.clone();
    h.bot.chat(`/data merge entity ${cow(h).uuid} {NoAI:1b}`);
    await advanceTicks(h, 5);
    await hold(h, "wheat");
    await advanceTicks(h, 100);
    assert.equal(cow(h).position.distanceTo(start), 0, "a NoAI animal does not walk to the food");
    h.bot.chat(`/data merge entity ${cow(h).uuid} {NoAI:0b}`);
    await advanceTicks(h, 100);
    assert.ok(Math.abs(gapOf(h, cow(h)) - STAND_OFF) < 0.05, "with its AI back it comes to the stand-off");
  });
}

test("it leaves no listener of the bot behind", async () => {
  const h = field(cowAt(6));
  const added = listenersAddedSince(h.bot);
  await hold(h, "wheat");
  await advanceTicks(h, 100);
  assert.equal(added("entityMoved"), 0);
  assert.equal(added("blockUpdate"), 0);
});

test("a stopped server moves nothing, and the walk goes on at the resume", async () => {
  const h = field(cowAt(8));
  await hold(h, "wheat");
  h.server.stop();
  await h.clock.advance(5_000);
  assert.equal(gapOf(h, cow(h)), 8);
  h.server.resume();
  await advanceTicks(h, 100);
  assert.ok(gapOf(h, cow(h)) < 3);
});
