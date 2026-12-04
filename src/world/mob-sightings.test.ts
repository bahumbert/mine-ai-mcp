import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { createMobSightings, mobSightingsOf } from "./mob-sightings.js";

test("a dying neighbour is not counted in a living herd", () => {
  const h = createFakeBot();
  const sightings = createMobSightings(h.bot);
  const entityType = h.bot.registry.entitiesByName.cow!.id;
  const dying = h.entities.spawn({ name: "cow", entityType, position: new Vec3(10, 64, 0) });
  const living = h.entities.spawn({ name: "cow", entityType, position: new Vec3(11, 64, 0) });
  h.bot.emit("entityDead", dying);
  h.entities.remove(living.id);
  assert.equal(sightings.lastSeen("cow", h.bot.time.age)?.count, 1);
  h.entities.remove(dying.id);
  assert.equal(sightings.lastSeen("cow", h.bot.time.age)?.count, 1);
  sightings.dispose();
});

test("sightings are isolated, dimension scoped and disposed", () => {
  const first = createFakeBot();
  const second = createFakeBot();
  const before = first.bot.listenerCount("entityGone");
  const beforeDead = first.bot.listenerCount("entityDead");
  const a = createMobSightings(first.bot);
  const b = createMobSightings(second.bot);
  assert.equal(first.bot.listenerCount("entityGone"), before + 1);
  const cow = first.entities.spawn({ name: "cow", entityType: first.bot.registry.entitiesByName.cow!.id, position: new Vec3(10, 64, 0) });
  first.entities.remove(cow.id);
  assert.equal(a.lastSeen("cow", first.bot.time.age)?.count, 1);
  assert.equal(b.lastSeen("cow", second.bot.time.age), null);
  first.bot.game.dimension = "the_nether";
  assert.equal(a.lastSeen("cow", first.bot.time.age), null);
  a.dispose(); b.dispose();
  assert.equal(first.bot.listenerCount("entityGone"), before);
  assert.equal(first.bot.listenerCount("entityDead"), beforeDead);
  assert.equal(mobSightingsOf(first.bot), undefined);
  const after = first.entities.spawn({ name: "pig", entityType: first.bot.registry.entitiesByName.pig!.id, position: new Vec3(0, 64, 0) });
  first.entities.remove(after.id);
  assert.equal(a.lastSeen("pig", first.bot.time.age), null);
});

test("death writes nothing and distant departures replace the earlier location", () => {
  const h = createFakeBot(); const sightings = createMobSightings(h.bot);
  const spawn = (name: string, x: number) => h.entities.spawn({ name, entityType: h.bot.registry.entitiesByName[name]!.id, position: new Vec3(x, 64, 0) });
  const pig = spawn("pig", 20); h.bot.emit("entityDead", pig); h.entities.remove(pig.id);
  const first = spawn("cow", 10); const second = spawn("cow", 50);
  h.entities.remove(first.id); h.entities.remove(second.id);
  assert.equal(sightings.lastSeen("pig", h.bot.time.age), null);
  const last = sightings.lastSeen("cow", h.bot.time.age)!;
  assert.equal(last.x, 50); assert.equal(last.count, 1);
  sightings.dispose();
});

test("herd radius and age boundaries preserve only nearby recent counts", async () => {
  for (const rate of [20, 10]) for (const distance of [15, 16, 17]) for (const ticks of [1180, 1200, 1220]) {
    const h = createFakeBot({ server: { ticksPerSecond: rate, startAge: 1000 } });
    const sightings = createMobSightings(h.bot);
    const entityType = h.bot.registry.entitiesByName.cow!.id;
    const spawn = (x: number) => h.entities.spawn({ name: "cow", entityType, position: new Vec3(x, 64, 0) });
    const first = spawn(0); const neighbour = spawn(0);
    h.entities.remove(first.id);
    h.entities.remove(neighbour.id);
    await h.clock.advance(ticks * 1000 / rate);
    const later = spawn(distance);
    h.entities.remove(later.id);
    const result = sightings.lastSeen("cow", h.bot.time.age)!;
    assert.equal(result.x, distance);
    assert.equal(result.count, distance <= 16 && ticks < 1200 ? 2 : 1, `${rate} tps, ${distance} blocks, ${ticks} ticks`);
    sightings.dispose();
  }
  for (const distance of [15, 16, 17]) {
    const h = createFakeBot(); const sightings = createMobSightings(h.bot);
    const entityType = h.bot.registry.entitiesByName.cow!.id;
    const first = h.entities.spawn({ name: "cow", entityType, position: new Vec3(0, 64, 0) });
    h.entities.spawn({ name: "cow", entityType, position: new Vec3(distance, 64, 0) });
    h.entities.remove(first.id);
    assert.equal(sightings.lastSeen("cow", h.bot.time.age)?.count, distance <= 16 ? 2 : 1);
    sightings.dispose();
  }
  const h = createFakeBot(); const sightings = createMobSightings(h.bot);
  const cow = h.entities.spawn({ name: "cow", entityType: h.bot.registry.entitiesByName.cow!.id, position: new Vec3(0, 64, 0) });
  h.entities.remove(cow.id);
  h.server.stop(); await h.clock.advance(240_000);
  assert.equal(sightings.lastSeen("cow", h.bot.time.age)?.minutesAgo, 0);
  sightings.dispose();
});
