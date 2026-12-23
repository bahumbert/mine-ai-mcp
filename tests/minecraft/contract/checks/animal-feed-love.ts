// Contract observations of feeding animals and the events the server sends.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import { observeMobAge } from "../../../../src/world/mob-age.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "../../drivers/server-commands.ts";
import type { ContractCheck, ContractFixture } from "../checks.ts";
import { afterServerTicks } from "../server-answer.ts";
import type { ContractSubject } from "../subject.ts";
import { holdInHand, type PacketListening } from "./combat-scene.ts";
import { activateSafely } from "./animal-shear-milk.ts";

export const animalFixture: ContractFixture = {
  cells: {}, carried: { wheat: 2, wheat_seeds: 2 }, position: [0.5, -60, 0.5],
};
export const animalFoods = [
  { animal: "cow", food: "wheat" },
  { animal: "chicken", food: "wheat_seeds" },
] as const;

export interface AnimalEvent {
  readonly kind: string;
  readonly age: number;
  readonly value: unknown;
}

/** The 20-tick time-packet cadence bounds, but does not timestamp, a client event. */
export function ageWindow(start: number, end: number): { min: number; max: number } {
  return { min: Math.max(0, end - start - 19), max: Math.max(0, end - start + 19) };
}

/** Observe raw statuses, entity metadata and inventory changes without sending clock queries. */
export function watchAnimals(subject: ContractSubject, parents: readonly Entity[] = []) {
  const { bot } = subject;
  const events: AnimalEvent[] = [];
  const record = (kind: string, value: unknown): void => { events.push({ kind, age: bot.time.age, value }); };
  const onStatus = (packet: { entityId: number; entityStatus: number }) => record("status", { ...packet });
  const entityEvent = (kind: string, entity: Entity) => record(kind, {
    id: entity.id, uuid: entity.uuid, name: entity.name, age: observeMobAge(bot, entity), metadata: [...entity.metadata],
    position: entity.position.clone().toArray(), distances: parents.map(parent => parent.position.distanceTo(entity.position)),
  });
  const onSpawn = (entity: Entity) => entityEvent("spawn", entity);
  const onUpdate = (entity: Entity) => entityEvent("metadata", entity);
  const onSlot = (slot: number) => record("slot", { slot, item: bot.inventory.slots[slot]?.name ?? null, count: bot.inventory.slots[slot]?.count ?? 0 });
  const client = bot._client as unknown as PacketListening;
  client.on("entity_status", onStatus);
  bot.on("entitySpawn", onSpawn);
  bot.on("entityUpdate", onUpdate);
  bot.inventory.on("updateSlot", onSlot);
  return {
    events,
    stop() {
      client.off("entity_status", onStatus);
      bot.off("entitySpawn", onSpawn);
      bot.off("entityUpdate", onUpdate);
      bot.inventory.off("updateSlot", onSlot);
    },
  };
}

/** Summon and observe a fixture entity with a server-clock stall bound. */
export async function summonAnimal(subject: ContractSubject, animal: string, position: ReturnType<ContractSubject["world"]>): Promise<Entity> {
  const { bot } = subject;
  let spawned: Entity | undefined;
  const onSpawn = (entity: Entity) => {
    if (entity.name === animal && entity.position.distanceTo(position) < 0.5) spawned = entity;
  };
  bot.on("entitySpawn", onSpawn);
  try {
    bot.chat(`/summon ${animal} ${position.x} ${position.y} ${position.z} {NoAI:1b,PersistenceRequired:1b}`);
    assert.equal(await waitServerTicksOrStall(subject, 60, () => spawned !== undefined), "until", `${animal} summon not observed`);
    return spawned!;
  } finally {
    bot.off("entitySpawn", onSpawn);
  }
}

/** Remove the exact entity created by this trial, never a positional neighbour; the server keeps a killed one until its death animation ends. */
export async function removeAnimal(subject: ContractSubject, entity: Entity): Promise<void> {
  const { bot } = subject;
  assert.ok(entity.uuid, `entity ${entity.id} has no UUID`);
  bot.chat(`/kill ${entity.uuid}`);
  assert.equal(await waitServerTicksOrStall(subject, 60, () => bot.entities[entity.id] === undefined), "until", `entity ${entity.id} removal not observed`);
  assert.ok(await acknowledgedCommand(subject, [], `unless entity ${entity.uuid}`), `entity ${entity.id} not removed on server`);
}

/** Feed one live, in-reach animal and record the actual packet send. */
export async function feedAnimal(subject: ContractSubject, target: Entity, food: string, events: AnimalEvent[]) {
  const { bot } = subject;
  {
    using _still = subject.holdBodyStill();
    await subject.teleportFeet(target.position.offset(0, 0, -1.5));
  }
  await holdInHand(subject, food);
  const before = bot.heldItem?.count;
  assert.ok(before !== undefined && bot.heldItem?.name === food, `not holding ${food}`);
  assert.ok(await acknowledgedCommand(subject, [], `as ${target.uuid} at @s if entity @a[name=${bot.username},distance=..3,gamemode=survival] if items entity ${bot.username} weapon.mainhand minecraft:${food}[count=${before}]`), "feed preconditions not confirmed on server");
  let sent: AnimalEvent | undefined;
  const write = bot._client.write;
  bot._client.write = function (name, data) {
    if (name === "use_entity" && data.target === target.id) {
      assert.equal(bot.entities[target.id], target, "feed target was unloaded");
      assert.ok(target.isValid, "feed target is no longer valid");
      assert.equal(observeMobAge(bot, target), "adult", "feed target is not adult");
      assert.ok(bot.entity.position.distanceTo(target.position) <= 3, "feed target moved out of reach");
      assert.equal(bot.heldItem?.name, food, "held food changed before feed");
      assert.equal(bot.heldItem?.count, before, "held count changed before feed");
      sent = { kind: "feed", age: bot.time.age, value: { target: target.id, food, count: before, slot: bot.heldItem!.slot } };
      events.push(sent);
    }
    return write.call(this, name, data);
  };
  try { await activateSafely(subject, target); }
  finally { bot._client.write = write; }
  assert.ok(sent !== undefined, `no feed packet sent to ${target.name}`);
  return { sent, before, slot: bot.inventory.hotbarStart + bot.quickBarSlot };
}

/** Assert the observed feed response or an unchanged refusal, within conservative age bounds. */
export function feedAnswer(events: readonly AnimalEvent[], sent: AnimalEvent, target: number, slot: number, before: number, accepted: boolean) {
  const start = events.indexOf(sent);
  assert.ok(start >= 0, "missing feed send");
  const after = events.slice(start + 1);
  const food = (sent.value as { food: string }).food;
  const status = after.filter(event => {
    if (event.kind !== "status") return false;
    const packet = event.value as { entityId: number; entityStatus: number };
    return packet.entityId === target && packet.entityStatus === 18;
  });
  const changes = after.filter(event => {
    if (event.kind !== "slot") return false;
    const stack = event.value as { slot: number; count: number; item: string | null };
    return stack.slot === slot && (stack.count !== before || stack.item !== food);
  });
  if (!accepted) {
    assert.equal(status.length, 0, "refused feed sent hearts");
    assert.equal(changes.length, 0, "refused feed changed the held slot");
    return undefined;
  }
  assert.equal(status.length, 1, "expected one heart after feed");
  assert.equal(changes.length, 1, "expected one held-slot change after feed");
  assert.equal((changes[0]!.value as { count: number }).count, before - 1, "wrong food decrement");
  assert.equal((changes[0]!.value as { item: string | null }).item, before === 1 ? null : food, "held food changed");
  for (const event of [status[0]!, changes[0]!]) {
    const range = ageWindow(sent.age, event.age);
    assert.ok(range.max <= 40, `${event.kind}: cannot prove response within 40 ticks: ${JSON.stringify(range)}`);
  }
  return status[0]!;
}

/** Require one heart and one consumed item within the server's response window. */
export async function acceptedFeed(subject: ContractSubject, target: Entity, food: string, events: AnimalEvent[]): Promise<AnimalEvent> {
  const { sent, before, slot } = await feedAnimal(subject, target, food, events);
  await afterServerTicks(subject, 40, `feed ${target.name}`);
  assert.equal(subject.bot.heldItem?.count ?? 0, before - 1, `${target.name}: food count`);
  return feedAnswer(events, sent, target.id, slot, before, true)!;
}

export const animalFeedLove: ContractCheck = {
  name: "animal-feed-love",
  fixture: animalFixture,
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  async run(subject) {
    const start = subject.bot.time.age;
    const watch = watchAnimals(subject);
    const responses: { animal: string; first: ReturnType<typeof ageWindow>; second: ReturnType<typeof ageWindow> }[] = [];
    try {
      for (const { animal, food } of animalFoods) {
        const target = await summonAnimal(subject, animal, subject.world([2.5, -60, 0.5]));
        const firstStart = watch.events.length;
        const first = await acceptedFeed(subject, target, food, watch.events);
        const firstSend = watch.events.slice(firstStart).find(event => event.kind === "feed")!;
        const remaining = Math.max(0, 660 - (subject.bot.time.age - first.age));
        if (remaining > 0) await waitServerTicksOrStall(subject, remaining);
        const secondStart = watch.events.length;
        const second = await acceptedFeed(subject, target, food, watch.events);
        const secondSend = watch.events.slice(secondStart).find(event => event.kind === "feed")!;
        responses.push({ animal, first: ageWindow(firstSend.age, first.age), second: ageWindow(secondSend.age, second.age) });
        await removeAnimal(subject, target);
      }
      const duration = ageWindow(start, subject.bot.time.age);
      return JSON.stringify({ duration, responses, events: watch.events });
    } catch (error) {
      throw new Error(JSON.stringify({ invalid: String(error), responses, events: watch.events }));
    } finally { watch.stop(); }
  },
};
