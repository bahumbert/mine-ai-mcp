/** Cave observations across sampling, life changes, storage failures and teardown. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Vec3 } from "vec3";
import { unreadEventsPageQuery } from "../actions/read-recent-events/read-recent-events.js";
import { querySqlQuery } from "../bot-data/index.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeBotOptions } from "../test-support/fake-bot/index.js";
import { captureStderr, settleWrites } from "../test-support/stderr.js";
import { caveReader } from "../world/cave.js";
import { watchCaves } from "./cave-watch.js";

const ownedEvents = ["death", "spawn", "respawn", "forcedMove"] as const;

/** Prewarm bot-lifetime revision listeners before measuring watcher-owned resources. */
function fixture(t: TestContext, options: FakeBotOptions = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, groundY: 63, ...options });
  caveReader(harness.bot);
  const added = listenersAddedSince(harness.bot);
  const data = temporaryBotData({ botId: harness.bot.username });
  const events = () => querySqlQuery(data, unreadEventsPageQuery.bind({ botId: harness.bot.username, readThroughEventId: 0, limit: 100 }));
  const watchers: ReturnType<typeof watchCaves>[] = [];
  const watcher = () => {
    const watched = watchCaves(harness.bot, data);
    watchers.push(watched);
    return watched;
  };
  t.after(() => { try { for (const watched of watchers) watched.stop(); } finally { data.close(); } });
  return { ...harness, data, events, added, watcher };
}

/** Arrival uses the shared fake's position packet handler, including its forcedMove event. */
function arrive(bot: ReturnType<typeof fixture>["bot"], x: number, y: number, z: number) {
  bot._client.emit("position", { x, y, z, teleportId: 1 });
}

for (const health of [0, 1]) {
  test(`initial health ${health} gates observations until alive`, async (t) => {
    const f = fixture(t, { health, cells: { "0,70,0": "stone" } });
    using _timers = f.clock.install();
    const timers = f.clock.pendingGlobalTimers();
    const watched = f.watcher();
    const expected = health === 0 ? [] : ["cave_entered"];
    assert.deepEqual((await f.events()).map((event) => event.type), expected);
    await f.clock.advance(5000);
    assert.deepEqual((await f.events()).map((event) => event.type), expected);
    watched.stop();
    for (const event of ownedEvents) assert.equal(f.added(event), 0, event);
    assert.equal(f.clock.pendingGlobalTimers(), timers);
    const count = (await f.events()).length;
    await f.clock.advance(10000);
    assert.equal((await f.events()).length, count);
    assert.equal(f.clock.pendingGlobalTimers(), timers);
  });
}

test("initial open clears stale state, entering and leaving are sampled once at 5000 ms", async (t) => {
  const f = fixture(t, { position: { x: -0.2, y: 64.9, z: 0.8 } });
  using _timers = f.clock.install();
  const watched = f.watcher();
  assert.deepEqual((await f.events()).map((event) => event.type), ["cave_left"]);
  assert.deepEqual((await f.events())[0]!.payload, { position: { x: -1, y: 64, z: 0 }, dimension: "overworld" });
  f.world.setCell(new Vec3(-1, 70, 0), "stone");
  await f.clock.advance(4999);
  assert.equal((await f.events()).length, 1);
  await f.clock.advance(1);
  assert.equal((await f.events())[1]!.type, "cave_entered");
  assert.equal((await f.events())[1]!.observedAt, "1970-01-01T00:00:05.000Z");
  await f.clock.advance(5000);
  assert.equal((await f.events()).length, 2, "a repeated true does not start another stay");
  f.world.setCell(new Vec3(-1, 70, 0), "air");
  await f.clock.advance(5000);
  assert.deepEqual((await f.events()).map((event) => event.type), ["cave_left", "cave_entered", "cave_left"]);
  watched.stop();
});

test("walking into a cave starts immediately there and leaving records the new feet", async (t) => {
  const f = fixture(t, { cells: { "0,70,0": "stone" } });
  using _timers = f.clock.install();
  const watched = f.watcher();
  assert.equal((await f.events())[0]!.type, "cave_entered");
  f.bot.entity.position.set(2.8, 64, 0.3);
  await f.clock.advance(5000);
  assert.deepEqual((await f.events())[1]!.payload, { position: { x: 2, y: 64, z: 0 }, dimension: "overworld" });
  watched.stop();
});

test("unloaded feet stay unknown, including between a known cave and recovery", async (t) => {
  const f = fixture(t, { loadedColumns: [] });
  using _timers = f.clock.install();
  const watched = f.watcher();
  assert.equal((await f.events()).length, 0);
  f.world.setCell(new Vec3(0, 70, 0), "stone");
  await f.clock.advance(5000);
  assert.equal((await f.events())[0]!.type, "cave_entered");
  f.bot._client.emit("unload_chunk", { chunkX: 0, chunkZ: 0 });
  f.world.setCell(new Vec3(0, 64, 0), "void");
  await f.clock.advance(5000);
  assert.equal((await f.events()).length, 1, "unknown never closes the stay");
  f.world.setCell(new Vec3(0, 64, 0), "air");
  await f.clock.advance(5000);
  assert.equal((await f.events()).length, 1, "recovered true continues the stay");
  watched.stop();
  assert.equal((await f.events())[1]!.type, "cave_left");
});

test("sampling continues when physics and server ticks stop", async (t) => {
  const f = fixture(t);
  using _timers = f.clock.install();
  const watched = f.watcher();
  f.bot.physicsEnabled = false;
  f.server.stop();
  const age = f.bot.time.age;
  f.world.setCell(new Vec3(0, 70, 0), "stone");
  await f.clock.advance(5000);
  assert.equal(f.bot.time.age, age);
  assert.equal((await f.events())[1]!.type, "cave_entered");
  watched.stop();
});

test("respawn closes old coordinates and waits for arrival before reading new geometry", async (t) => {
  const f = fixture(t, { cells: { "0,70,0": "stone", "5,80,0": "stone" } });
  using _timers = f.clock.install();
  const watched = f.watcher();
  f.bot.game.dimension = "the_nether";
  f.bot.emit("respawn");
  assert.deepEqual((await f.events())[1]!.payload, { position: { x: 0, y: 64, z: 0 }, dimension: "overworld" });
  f.bot.emit("spawn");
  await f.clock.advance(5000);
  assert.equal((await f.events()).length, 2, "spawn cannot bypass the arrival gate");
  arrive(f.bot, 5.9, 74, 0.3);
  assert.deepEqual((await f.events())[2]!.payload, { position: { x: 5, y: 74, z: 0 }, dimension: "the_nether" });
  assert.equal((await f.events())[2]!.type, "cave_entered");
  f.bot.emit("respawn");
  arrive(f.bot, 8, 74, 0);
  assert.equal((await f.events())[4]!.type, "cave_left", "same-dimension respawn resets geometry too");
  watched.stop();
});

for (const arrivalFirst of [false, true]) {
  test(`death and arrival gates stay independent with arrival first=${arrivalFirst}`, async (t) => {
    const f = fixture(t, { cells: { "0,70,0": "stone", "5,80,0": "stone" } });
    using _timers = f.clock.install();
    const watched = f.watcher();
    f.bot.emit("death");
    assert.equal((await f.events())[1]!.type, "cave_left");
    f.bot.game.dimension = "the_end";
    f.bot.emit("respawn");
    if (arrivalFirst) arrive(f.bot, 5, 74, 0);
    else f.bot.emit("spawn");
    await f.clock.advance(5000);
    assert.equal((await f.events()).length, 2);
    if (arrivalFirst) f.bot.emit("spawn");
    else arrive(f.bot, 5, 74, 0);
    assert.equal((await f.events())[2]!.type, "cave_entered");
    watched.stop();
  });
}

test("death closes at last sampled feet and no timer or forced move reopens until spawn", async (t) => {
  const f = fixture(t, { cells: { "0,70,0": "stone", "1,70,0": "stone" } });
  using _timers = f.clock.install();
  const watched = f.watcher();
  f.bot.entity.position.set(1.5, 64, 0.5);
  await f.clock.advance(5000);
  f.bot.entity.position.set(7, 64, 0);
  f.bot.emit("death");
  assert.deepEqual((await f.events())[1]!.payload, { position: { x: 1, y: 64, z: 0 }, dimension: "overworld" });
  arrive(f.bot, 0, 64, 0);
  await f.clock.advance(5000);
  assert.equal((await f.events()).length, 2);
  f.bot.emit("spawn");
  assert.equal((await f.events())[2]!.type, "cave_entered");
  watched.stop();
});

for (const pending of ["death", "respawn"] as const) {
  test(`stop during ${pending} is final and removes every owned listener and timer`, async (t) => {
    const f = fixture(t, { cells: { "0,70,0": "stone" } });
    using _timers = f.clock.install();
    const timers = f.clock.pendingGlobalTimers();
    const watched = f.watcher();
    f.bot.emit(pending);
    watched.stop();
    watched.stop();
    assert.equal((await f.events()).length, 2);
    for (const event of ownedEvents) assert.equal(f.added(event), 0, event);
    assert.equal(f.clock.pendingGlobalTimers(), timers);
    f.data.close();
    f.bot.emit("spawn");
    f.bot.emit("forcedMove");
    f.bot.emit("death");
    f.bot.emit("respawn");
    await f.clock.advance(10000);
    assert.equal(f.clock.pendingGlobalTimers(), timers);
  });
}

test("a failed sample is lost without retry, later transitions recover and failures deduplicate", async (t) => {
  const f = fixture(t);
  using _timers = f.clock.install();
  const stderr = captureStderr(t);
  let fail = true;
  let attempts = 0;
  // A post runs through the store's `run`; a failed write rejects there and the store writes its line.
  const run = f.data.run.bind(f.data);
  t.mock.method(f.data, "run", (...args: Parameters<typeof run>) => {
    if (args[0].name !== "recordEvent") return run(...args);
    attempts++;
    if (fail) return Promise.reject(new Error("cave test storage unavailable"));
    return run(...args);
  });
  const watched = f.watcher();
  f.world.setCell(new Vec3(0, 70, 0), "stone");
  await f.clock.advance(5000);
  assert.equal(stderr.length, 1);
  assert.match(stderr[0]!, /^\[minecraft-bot-data\] recordEvent failed: cave test storage unavailable/);
  fail = false;
  await f.clock.advance(5000);
  assert.equal(attempts, 2, "failed transitions advance observed state");
  assert.equal((await f.events()).length, 0);
  f.world.setCell(new Vec3(0, 70, 0), "air");
  await f.clock.advance(5000);
  assert.equal((await f.events())[0]!.type, "cave_left");
  fail = true;
  f.world.setCell(new Vec3(0, 70, 0), "stone");
  await f.clock.advance(5000);
  assert.equal(stderr.length, 2, "successful write resets failure deduplication");
  fail = false;
  watched.stop();
  assert.equal((await f.events())[1]!.type, "cave_left");
});

test("failed closing write and throwing remover still finish cleanup once", async (t) => {
  const f = fixture(t, { cells: { "0,70,0": "stone" } });
  using _timers = f.clock.install();
  const timers = f.clock.pendingGlobalTimers();
  const stderr = captureStderr(t);
  const watched = f.watcher();
  let closingWrites = 0;
  const run = f.data.run.bind(f.data);
  t.mock.method(f.data, "run", (...args: Parameters<typeof run>) => {
    if (args[0].name !== "recordEvent") return run(...args);
    closingWrites++;
    return Promise.reject(new Error("closing write failed"));
  });
  const off = f.bot.off.bind(f.bot);
  t.mock.method(f.bot, "off", (event, listener) => {
    off(event, listener);
    if (event === "death") throw new Error("remover failed");
    return f.bot;
  });
  assert.throws(() => watched.stop(), /remover failed/);
  assert.doesNotThrow(() => watched.stop());
  assert.equal(closingWrites, 1);
  await settleWrites();
  assert.equal(stderr.length, 1);
  for (const event of ownedEvents) assert.equal(f.added(event), 0, event);
  assert.equal(f.clock.pendingGlobalTimers(), timers);
  f.bot.emit("spawn");
  f.bot.emit("forcedMove");
  await f.clock.advance(10000);
  assert.equal(closingWrites, 1);
});

test("a long walk keeps the memo of one column and the walk back records the same stays", async (t) => {
  const cells: Record<string, string> = {};
  for (let x = 0; x <= 18; x += 2) cells[`${x},70,0`] = "stone";
  const f = fixture(t, { cells });
  using _timers = f.clock.install();
  const clientAdded = listenersAddedSince(f.bot._client);
  const watched = f.watcher();
  const walk = (x: number, z: number) => {
    arrive(f.bot, x, 64, z);
    assert.equal(watched.columnsHeld, 1, `memo size at x ${x} z ${z}`);
  };
  for (let x = 1; x <= 59; x++) walk(x, 0);
  f.world.setCell(new Vec3(4, 70, 0), "air");
  for (let x = 58; x >= 0; x--) walk(x, 0);
  for (let z = 1; z <= 5; z++) walk(0, z);
  const events = (await f.events()).map((event) => {
    const position = (event.payload as { position: { x: number; z: number } }).position;
    return [event.type, position.x, position.z];
  });
  assert.deepEqual(events, [
    ["cave_entered", 0, 0], ["cave_left", 1, 0], ["cave_entered", 2, 0], ["cave_left", 3, 0], ["cave_entered", 4, 0],
    ["cave_left", 5, 0], ["cave_entered", 6, 0], ["cave_left", 7, 0], ["cave_entered", 8, 0], ["cave_left", 9, 0],
    ["cave_entered", 10, 0], ["cave_left", 11, 0], ["cave_entered", 12, 0], ["cave_left", 13, 0], ["cave_entered", 14, 0],
    ["cave_left", 15, 0], ["cave_entered", 16, 0], ["cave_left", 17, 0], ["cave_entered", 18, 0], ["cave_left", 19, 0],
    ["cave_entered", 18, 0], ["cave_left", 17, 0], ["cave_entered", 16, 0], ["cave_left", 15, 0], ["cave_entered", 14, 0],
    ["cave_left", 13, 0], ["cave_entered", 12, 0], ["cave_left", 11, 0], ["cave_entered", 10, 0], ["cave_left", 9, 0],
    ["cave_entered", 8, 0], ["cave_left", 7, 0], ["cave_entered", 6, 0], ["cave_left", 5, 0], ["cave_entered", 2, 0],
    ["cave_left", 1, 0], ["cave_entered", 0, 0], ["cave_left", 0, 1],
  ]);
  assert.equal(events.length, 38);
  assert.equal(f.added("blockUpdate"), 0);
  assert.equal(clientAdded("unload_chunk"), 0);
  watched.stop();
  assert.equal(f.added("respawn"), 0);
});

test("a column taller than one scan is finished over several samples while the bot stands still", async (t) => {
  const f = fixture(t);
  Object.assign(f.bot.game, { height: 1024 });
  f.world.setCell(new Vec3(0, 900, 0), "oak_leaves");
  f.world.setCell(new Vec3(0, 70, 0), "stone");
  using _timers = f.clock.install();
  const watched = f.watcher();
  assert.equal((await f.events()).length, 0);
  await f.clock.advance(5000);
  assert.deepEqual((await f.events()).map((event) => event.type), ["cave_entered"]);
  await f.clock.advance(5000);
  assert.equal((await f.events()).length, 1);
  watched.stop();
});
