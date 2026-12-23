import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { serverSeatWatchOf, watchServerSeat } from "./server-seat-watch.js";
import { NO_TELEPORT } from "./vehicle-sync.js";

/** A bot standing at `at`, with the boat she left at (100.5, 62.5, 100.5); Mineflayer's own position handler moves her client. */
function botAt(at: Vec3) {
  const { bot } = createFakeBot({ position: at, entities: { 7: { name: "oak_boat", position: { x: 100.5, y: 62.5, z: 100.5 } } } });
  return { bot, raw: bot, client: bot._client, boat: bot.entities[7]! };
}

const serverPosition = (x: number, z: number, teleportId = 3) => ({ x, y: 63, z, yaw: 0, pitch: 0, flags: { x: false, y: false, z: false, yaw: false, pitch: false }, teleportId });

test("no seat is held before a get-off", () => {
  const { bot } = botAt(new Vec3(100.5, 63, 160.5));
  assert.equal(watchServerSeat(bot).heldAt(), null);
});

test("after a get-off, a client that crossed 2 chunk borders with no server chunk centre is held where the boat was", () => {
  const { bot, raw, boat } = botAt(new Vec3(100.5, 63, 100.5));
  const watch = watchServerSeat(bot);
  raw.emit("dismount", boat);
  assert.equal(watch.heldAt(), null, "still at the boat");
  raw.entity.position = new Vec3(100.5, 63, 100.5 + 16);
  assert.equal(watch.heldAt(), null, "one border: the server's chunk centre would have moved too");
  raw.entity.position = new Vec3(100.5, 63, 100.5 + 40);
  assert.deepEqual(watch.heldAt()?.toArray(), [100.5, 62.5, 100.5]);
});

test("a chunk centre update from the server says it let her off", () => {
  const { bot, raw, client, boat } = botAt(new Vec3(100.5, 63, 100.5));
  const watch = watchServerSeat(bot);
  raw.emit("dismount", boat);
  client.emit("update_view_position", { chunkX: 6, chunkZ: 7 });
  raw.entity.position = new Vec3(100.5, 63, 200.5);
  assert.equal(watch.heldAt(), null);
});

test("a portal teleport far from the boat is not a held seat", () => {
  const { bot, raw, client, boat } = botAt(new Vec3(100.5, 63, 100.5));
  const watch = watchServerSeat(bot);
  raw.emit("dismount", boat);
  client.emit("position", serverPosition(-800.5, 40.5));
  raw.entity.position = new Vec3(-800.5, 63, 200.5);
  assert.equal(watch.heldAt(), null);
});

test("the client's own physics-resuming position is not the server speaking", () => {
  const { bot, raw, client, boat } = botAt(new Vec3(100.5, 63, 100.5));
  const watch = watchServerSeat(bot);
  raw.emit("dismount", boat);
  client.emit("position", serverPosition(100.5, 100.5, NO_TELEPORT));
  raw.entity.position = new Vec3(100.5, 63, 200.5);
  assert.notEqual(watch.heldAt(), null);
});

test("a server position back at the boat while her client is 16+ blocks away is a held seat (moved too quickly)", () => {
  const { bot, raw, client, boat } = botAt(new Vec3(100.5, 63, 100.5));
  const watch = watchServerSeat(bot);
  raw.emit("dismount", boat);
  raw.entity.position = new Vec3(100.5, 63, 130.5);
  client.emit("position", serverPosition(100.5, 101.5));
  // Mineflayer's handler has moved her client to the snapped place by now; the watch read it before.
  assert.deepEqual(raw.entity.position.toArray(), [100.5, 63, 101.5]);
  assert.notEqual(watch.heldAt(), null);
});

test("a server position back at the boat with her client close is just the server putting her down", () => {
  const { bot, raw, client, boat } = botAt(new Vec3(100.5, 63, 100.5));
  const watch = watchServerSeat(bot);
  raw.emit("dismount", boat);
  raw.entity.position = new Vec3(100.5, 63, 108.5);
  client.emit("position", serverPosition(100.5, 101.5));
  assert.equal(watch.heldAt(), null);
});

test("a death, a respawn and a new mount each clear the watch", () => {
  for (const event of ["death", "respawn", "mount"] as const) {
    const { bot, raw, boat } = botAt(new Vec3(100.5, 63, 100.5));
    const watch = watchServerSeat(bot);
    raw.emit("dismount", boat);
    raw.entity.position = new Vec3(100.5, 63, 200.5);
    assert.notEqual(watch.heldAt(), null, event);
    raw.emit(event);
    assert.equal(watch.heldAt(), null, event);
  }
});

test("release forgets the held seat once the server answered", () => {
  const { bot, raw, boat } = botAt(new Vec3(100.5, 63, 100.5));
  const watch = watchServerSeat(bot);
  raw.emit("dismount", boat);
  raw.entity.position = new Vec3(100.5, 63, 200.5);
  watch.release();
  assert.equal(watch.heldAt(), null);
});

/** Seats her in the boat on the client (Mineflayer keeps `vehicle` on the bot and on her entity). */
function seated(entry: ReturnType<typeof botAt>): void {
  Object.assign(entry.raw, { vehicle: entry.boat });
  Object.assign(entry.raw.entity, { vehicle: entry.boat });
}

test("a real server position far from her boat while she is seated, then the dismount that follows, is the server moving her: no seat is recorded", () => {
  const entry = botAt(new Vec3(100.5, 63, 100.5));
  const { bot, raw, client, boat } = entry;
  const watch = watchServerSeat(bot);
  seated(entry);
  client.emit("position", serverPosition(-800.5, 40.5));
  raw.emit("dismount", boat);
  raw.entity.position = new Vec3(-800.5, 63, 200.5);
  assert.equal(watch.heldAt(), null, "her client is 2 or more chunks from the boat, and the server did speak: not held");
});

test("a real server position at her own seat while she is seated (the mount's) leaves the next dismount recorded", () => {
  const entry = botAt(new Vec3(100.5, 63, 100.5));
  const { bot, raw, client, boat } = entry;
  const watch = watchServerSeat(bot);
  seated(entry);
  client.emit("position", serverPosition(100.5, 101.5));
  raw.emit("dismount", boat);
  raw.entity.position = new Vec3(100.5, 63, 200.5);
  assert.notEqual(watch.heldAt(), null);
});

test("the client's own physics-resuming position while she is seated is not the server moving her", () => {
  const entry = botAt(new Vec3(100.5, 63, 100.5));
  const { bot, raw, client, boat } = entry;
  const watch = watchServerSeat(bot);
  seated(entry);
  client.emit("position", serverPosition(-800.5, 40.5, NO_TELEPORT));
  raw.emit("dismount", boat);
  raw.entity.position = new Vec3(100.5, 63, 200.5);
  assert.notEqual(watch.heldAt(), null);
});

test("a new mount clears the move the server made, and the move counts for one dismount only", () => {
  const entry = botAt(new Vec3(100.5, 63, 100.5));
  const { bot, raw, client, boat } = entry;
  const watch = watchServerSeat(bot);
  seated(entry);
  client.emit("position", serverPosition(-800.5, 40.5));
  raw.emit("mount");
  raw.emit("dismount", boat);
  raw.entity.position = new Vec3(100.5, 63, 200.5);
  assert.notEqual(watch.heldAt(), null, "the mount cleared it");
  watch.release();
  seated(entry);
  client.emit("position", serverPosition(-800.5, 40.5));
  raw.emit("dismount", boat);
  assert.equal(watch.heldAt(), null);
  seated(entry);
  raw.emit("dismount", boat);
  raw.entity.position = new Vec3(100.5, 63, 200.5);
  assert.notEqual(watch.heldAt(), null, "the dismount after it is recorded as always");
});

test("each bot has its own watch and stop leaves no listener behind", () => {
  const first = botAt(new Vec3(0, 63, 0));
  const second = botAt(new Vec3(0, 63, 0));
  const added = (entry: ReturnType<typeof botAt>) => {
    const onBot = listenersAddedSince(entry.raw);
    const onClient = listenersAddedSince(entry.client);
    return () => (["dismount", "mount", "death", "respawn"] as const).reduce((sum, name) => sum + onBot(name), 0) + onClient("update_view_position") + onClient("position");
  };
  // Mineflayer's own plugins listen for some of these too (its position handler among them).
  const leftByFirst = added(first);
  const watch = watchServerSeat(first.bot);
  const other = watchServerSeat(second.bot);
  assert.equal(serverSeatWatchOf(first.bot), watch);
  assert.equal(serverSeatWatchOf(second.bot), other);
  first.raw.emit("dismount", first.boat);
  first.raw.entity.position = new Vec3(0, 63, 100);
  assert.notEqual(watch.heldAt(), null);
  assert.equal(other.heldAt(), null, "the other bot never got off");
  watch.stop();
  assert.equal(serverSeatWatchOf(first.bot), undefined);
  assert.equal(leftByFirst(), 0, "only Mineflayer's own listeners remain");
});
