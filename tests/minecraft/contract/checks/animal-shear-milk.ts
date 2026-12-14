// The server's answers to using shears and buckets on animals.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { Item } from "prismarine-item";
import { entityMetadata } from "../../../../src/world/end-fight.ts";
import { observeMobAge } from "../../../../src/world/mob-age.ts";
import type { ContractCheck, ContractFixture } from "../checks.ts";
import { afterServerTicks, answerArrives } from "../server-answer.ts";
import type { ContractSubject } from "../subject.ts";
import { finishWithin, mobAt } from "./combat-scene.ts";
import { markNow, READING_TICKS, restTicksSince, tickOf, type Mark } from "./server-tick-marks.ts";

const SHEEP = [0.5, -60, 2.5] as const;
const RESPONSE_TICKS = 40;
const GRASS_SAMPLES = 12;
const GRASS_INTERVAL = 200;
const SHEARED_BIT = 0x10;

const fixture: ContractFixture = {
  cells: {
    "-1,-60,1": "oak_fence", "0,-60,1": "oak_fence", "1,-60,1": "oak_fence",
    "-1,-60,2": "oak_fence", "1,-60,2": "oak_fence",
    "-1,-60,3": "oak_fence", "0,-60,3": "oak_fence", "1,-60,3": "oak_fence",
  },
  carried: { shears: 1, bucket: 3 },
  position: [0.5, -60, 0.5],
  entities: [
    { name: "sheep", position: SHEEP, nbt: "{Color:0b}" },
    { name: "sheep", position: [-2.5, -60, 1.5], nbt: "{NoAI:1b,Age:-24000,Color:0b}" },
    { name: "cow", position: [2.5, -60, 0.5], nbt: "{NoAI:1b}" },
    { name: "cow", position: [-2.5, -60, -0.5], nbt: "{NoAI:1b,Age:-24000}" },
  ],
};

const regrowthFixture: ContractFixture = {
  cells: fixture.cells,
  carried: { shears: 1 },
  position: fixture.position,
  entities: [{ name: "sheep", position: SHEEP, nbt: "{Color:0b}" }],
};

interface HeardEvent {
  readonly kind: string;
  readonly mark: Mark;
  readonly value?: unknown;
}

interface Stack {
  readonly name: string;
  readonly count: number;
  readonly damage: number | null;
}

interface UseAnswer {
  readonly packet: Readonly<Record<string, unknown>>;
  readonly rawBefore: unknown;
  readonly before: unknown;
  readonly after: unknown;
  readonly items: readonly { readonly id: number; readonly item: Stack }[];
  readonly slotsBefore: readonly (Stack | null)[];
  readonly events: readonly { readonly kind: string; readonly ticks: number; readonly value?: unknown }[];
  readonly damageBefore: number | null;
  readonly damageAfter: number | null;
}

/** Read the damage component through Prismarine's durability accessor. */
function damageOf(item: Item | null): number | null {
  if (item === null || item.maxDurability == null) return null;
  return item.durabilityUsed;
}

/** Snapshot an item rather than retaining a mutable inventory or entity reference. */
function stackOf(item: Item | null | undefined): Stack | null {
  return item == null ? null : { name: item.name, count: item.count, damage: damageOf(item) };
}

/** The server omits the default white, unshorn wool byte from spawn metadata. */
function woolOf(subject: ContractSubject, entity: Entity): number | null {
  if (entity.name !== "sheep") return null;
  assert.ok(subject.bot.registry.entitiesByName.sheep?.metadataKeys?.includes("wool"), "registry has no sheep wool metadata");
  const raw = entityMetadata(subject.bot, entity, "wool");
  assert.ok(raw === undefined || typeof raw === "number", "sheep wool metadata is not a byte");
  return raw ?? 0;
}

/** Retire a pending look on timeout or disconnect so Mineflayer cannot send the interaction later. */
export async function activateSafely(subject: ContractSubject, target: Entity): Promise<void> {
  const { bot } = subject;
  const lookAt = bot.lookAt;
  let cancelLook: (() => void) | undefined;
  let onEnd: ((reason: string) => void) | undefined;
  try {
    bot.lookAt = (...args) => {
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancelLook = () => reject(new Error("animal activation retired"));
      });
      return Promise.race([lookAt.apply(bot, args), cancelled]);
    };
    const disconnected = new Promise<never>((_resolve, reject) => {
      onEnd = reason => reject(new Error(`activateEntity: disconnected: ${reason}`));
      bot.once("end", onEnd);
    });
    let activation: Promise<void>;
    try { activation = bot.activateEntity(target); }
    finally { bot.lookAt = lookAt; }
    await finishWithin(subject, Promise.race([activation, disconnected]), "activateEntity");
  } finally {
    cancelLook?.();
    if (onEnd !== undefined) bot.off("end", onEnd);
    bot.lookAt = lookAt;
  }
}

/** Record the sent interaction and the target, slot and item events through the server's answer. */
async function useOn(subject: ContractSubject, target: Entity): Promise<UseAnswer> {
  const { bot } = subject;
  const rawBefore = target.name === "sheep" ? entityMetadata(bot, target, "wool") ?? null : null;
  const before = woolOf(subject, target);
  const slotsBefore = bot.inventory.slots.map(stackOf);
  const damageBefore = damageOf(bot.heldItem);
  const events: HeardEvent[] = [];
  const drops = new Map<number, { entity: Entity; item?: Stack }>();
  const packets: Record<string, unknown>[] = [];
  let sent: Mark | undefined;
  const stamp = (kind: string, value?: unknown) => {
    if (sent !== undefined) events.push({ kind, mark: markNow(subject), value });
  };
  const readDrop = (entity: Entity) => {
    const drop = drops.get(entity.id);
    const itemSlot = bot.registry.supportFeature("metadataIxOfItem") as number;
    if (entity.metadata[itemSlot] == null) return;
    const item = entity.getDroppedItem();
    if (drop !== undefined && drop.item === undefined && item != null) {
      drop.item = stackOf(item)!;
      stamp(`drop:${entity.id}`, drop.item);
    }
  };
  const onSpawn = (entity: Entity) => {
    if (sent === undefined || entity.name !== "item" || entity.position.distanceTo(target.position) > 3) return;
    drops.set(entity.id, { entity });
    stamp(`spawn:${entity.id}`, entity.position.toString());
    readDrop(entity);
  };
  const onUpdate = (entity: Entity) => {
    if (entity.id === target.id) stamp("metadata", { raw: entityMetadata(bot, target, "wool") ?? null, wool: woolOf(subject, target) });
    if (drops.has(entity.id)) {
      readDrop(entity);
    }
  };
  const onSlot = (slot: number) => stamp(`slot:${slot}`, stackOf(bot.inventory.slots[slot]));
  const onSetSlot = (packet: { windowId: number; slot: number }) => stamp("set_slot", { windowId: packet.windowId, slot: packet.slot });
  const onWindowItems = (packet: { windowId: number }) => stamp("window_items", { windowId: packet.windowId });
  const write = bot._client.write;
  bot._client.write = function (name, data) {
    if (name === "use_entity") {
      sent = markNow(subject);
      packets.push({ ...data });
    }
    return write.call(this, name, data);
  };
  bot.on("entitySpawn", onSpawn);
  bot.on("entityUpdate", onUpdate);
  bot.inventory.on("updateSlot", onSlot);
  bot._client.prependListener("set_slot", onSetSlot);
  bot._client.prependListener("window_items", onWindowItems);
  try {
    await activateSafely(subject, target);
    await afterServerTicks(subject, RESPONSE_TICKS, "animal use answer");
  } finally {
    bot._client.write = write;
    bot.off("entitySpawn", onSpawn);
    bot.off("entityUpdate", onUpdate);
    bot.inventory.off("updateSlot", onSlot);
    bot._client.off("set_slot", onSetSlot);
    bot._client.off("window_items", onWindowItems);
  }
  assert.equal(packets.length, 1, "activateEntity sent one interaction");
  assert.deepEqual(
    { target: packets[0]!.target, mouse: packets[0]!.mouse, hand: packets[0]!.hand },
    { target: target.id, mouse: 0, hand: 0 },
    "activateEntity sent a main-hand interaction at the target",
  );
  assert.ok(sent !== undefined, "activateEntity sent no interaction packet");
  const start = await tickOf(subject, sent);
  const trace = await Promise.all(events.map(async ({ kind, mark, value }) => ({ kind, ticks: (await tickOf(subject, mark)) - start, value })));
  const items = [...drops.values()].map(({ entity, item }) => {
    assert.ok(item !== undefined, `item ${entity.id} spawned without item metadata`);
    return { id: entity.id, item };
  });
  return { packet: packets[0]!, rawBefore, before, after: woolOf(subject, target), items, slotsBefore, events: trace, damageBefore, damageAfter: damageOf(bot.heldItem) };
}

/** Keep readings near the boundary ambiguous rather than extending the game's response budget. */
function assertWithinResponse(answer: UseAnswer, kind: string, value: unknown): void {
  const event = answer.events.find(entry => entry.kind === kind && JSON.stringify(entry.value) === JSON.stringify(value));
  assert.ok(event !== undefined, `no ${kind} ${JSON.stringify(value)} event in ${JSON.stringify(answer.events)}`);
  assert.ok(event.ticks <= RESPONSE_TICKS - READING_TICKS, `${kind} read at +${event.ticks} ticks: late or ambiguous (clock estimate ${READING_TICKS}); ${JSON.stringify(answer.events)}`);
}

/** Wait for the penned adult even if it has moved before its spawn was read. */
async function adultSheep(subject: ContractSubject): Promise<Entity> {
  const center = subject.world(SHEEP);
  const find = () => Object.values(subject.bot.entities).find(entity => entity.name === "sheep" && entity.position.distanceTo(center) < 1);
  await answerArrives(subject, () => find() !== undefined, "penned adult sheep");
  return find()!;
}

/** Observe, but do not assert, wool regrowth and the block under the sheep every 200 server ticks. */
async function observeRegrowth(subject: ContractSubject, sheep: Entity): Promise<string> {
  const grass = subject.world([0, -61, 2]);
  await subject.setBlock(grass, "grass_block");
  assert.ok(await subject.blockIs(grass, "grass_block"), "grass was not confirmed on the server");
  assert.equal(subject.bot.blockAt(sheep.position.offset(0, -1, 0))?.name, "grass_block", "sheep is not standing on grass");
  const start = markNow(subject);
  const readings: string[] = [];
  for (let sample = 1; sample <= GRASS_SAMPLES; sample++) {
    await restTicksSince(subject, start, sample * GRASS_INTERVAL, "sheep wool regrowth");
    const elapsed = (await tickOf(subject, markNow(subject))) - (await tickOf(subject, start));
    const block = subject.bot.blockAt(sheep.position.offset(0, -1, 0));
    readings.push(`${elapsed}:${String(entityMetadata(subject.bot, sheep, "wool") ?? "absent")}:${String(woolOf(subject, sheep))}:${block?.name ?? "unloaded"}`);
  }
  return `regrowth tick:raw-wool:effective-wool:block ${readings.join(",")}`;
}

/** Assert an interaction left the targeted sheep and held shears unchanged. */
function assertUnchangedSheep(answer: UseAnswer, what: string): void {
  assert.deepEqual(answer.items, [], `${what}: item spawned`);
  assert.equal(answer.after, answer.before, `${what}: wool changed`);
  assert.equal(answer.damageAfter, answer.damageBefore, `${what}: shears wore`);
  assertUnchangedEvents(answer, what);
}

/** Unchanged final state is not enough if any intermediate update changed it. */
function assertUnchangedEvents(answer: UseAnswer, what: string): void {
  for (const event of answer.events) {
    if (event.kind === "metadata" && answer.before !== null) {
      assert.equal((event.value as { wool: number }).wool, answer.before, `${what}: transient wool change`);
    }
    if (event.kind.startsWith("slot:")) {
      const slot = Number(event.kind.slice("slot:".length));
      assert.deepEqual(event.value, answer.slotsBefore[slot], `${what}: transient slot ${slot} change`);
    }
  }
}

/** Use three stacked buckets, including a second use on the cow and the final one in the held slot. */
async function milkCow(subject: ContractSubject, cow: Entity, youngCow: Entity): Promise<string[]> {
  const { bot } = subject;
  bot.setQuickBarSlot(1);
  const inventoryBefore = bot.inventory.items().map(item => [item.slot, item.name, item.count]);
  const young = await useOn(subject, youngCow);
  assert.deepEqual(young.items, [], "young cow spawned an item");
  assertUnchangedEvents(young, "young cow");
  assert.deepEqual(bot.inventory.items().map(item => [item.slot, item.name, item.count]), inventoryBefore, "young cow changed the inventory");
  assert.equal(bot.heldItem?.name, "bucket");
  assert.equal(bot.heldItem?.count, 3, "young cow changed the bucket stack");
  const traces = [`young cow ${JSON.stringify(young)}`];
  for (let remaining = 2; remaining >= 0; remaining--) {
    const previousMilk = new Set(bot.inventory.items().filter(item => item.name === "milk_bucket").map(item => item.slot));
    const answer = await useOn(subject, cow);
    assert.deepEqual(answer.items, [], "milking spawned an item");
    const milk = bot.inventory.items().filter(item => item.name === "milk_bucket");
    assert.equal(milk.length, previousMilk.size + 1, "each bucket gave milk");
    const newMilk = milk.find(item => !previousMilk.has(item.slot));
    assert.ok(newMilk !== undefined, "milk appeared in a new slot");
    assert.equal(newMilk.count, 1, "exactly one filled bucket appeared");
    assertWithinResponse(answer, `slot:${newMilk.slot}`, stackOf(newMilk));
    const selected = bot.inventory.hotbarStart + 1;
    assert.deepEqual(answer.slotsBefore[selected], { name: "bucket", count: remaining + 1, damage: null }, "the selected empty stack before milking");
    const selectedStack = stackOf(bot.inventory.slots[selected]);
    assert.equal(selectedStack?.name, remaining === 0 ? "milk_bucket" : "bucket", "the held slot after milking");
    assert.equal(selectedStack?.count, remaining === 0 ? 1 : remaining);
    assertWithinResponse(answer, `slot:${selected}`, selectedStack);
    traces.push(`cow ${JSON.stringify(answer)}`);
  }
  return traces;
}

export const animalShearMilk: ContractCheck = {
  name: "animal-shear-milk",
  fixture,
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  waitsForFake: "f2 installs the animal use answers",
  async run(subject) {
    const { bot } = subject;
    const sheep = await adultSheep(subject);
    const youngSheep = await mobAt(subject, "sheep", -2.5, 1.5);
    const cow = await mobAt(subject, "cow", 2.5, 0.5);
    const youngCow = await mobAt(subject, "cow", -2.5, -0.5);
    await answerArrives(subject, () => observeMobAge(bot, youngSheep) === "baby" && observeMobAge(bot, youngCow) === "baby", "the animals' baby metadata");
    assert.equal(observeMobAge(bot, sheep), "adult", "penned sheep is adult");
    assert.equal(observeMobAge(bot, cow), "adult", "cow is adult");
    assert.equal(woolOf(subject, sheep), 0, "adult sheep starts white and unshorn");
    assert.equal(woolOf(subject, youngSheep), 0, "young sheep starts white and unshorn");
    assert.equal(bot.heldItem?.name, "shears");
    const shorn = await useOn(subject, sheep);
    assert.equal(shorn.after, SHEARED_BIT, "shearing sets the sheared bit without changing the colour");
    const wool = shorn.items.filter(({ item }) => item.name === "white_wool").reduce((sum, { item }) => sum + item.count, 0);
    assert.ok(wool >= 1 && wool <= 3, `shearing spawned ${wool} white wool`);
    assert.equal(shorn.items.reduce((sum, { item }) => sum + item.count, 0), wool, "shearing spawned only white wool");
    assert.notEqual(shorn.damageBefore, null, "shears have durability");
    assert.equal(shorn.damageAfter, shorn.damageBefore! + 1, "shears wore by one");
    assertWithinResponse(shorn, "metadata", { raw: SHEARED_BIT, wool: SHEARED_BIT });
    for (const { id, item } of shorn.items) {
      const spawn = shorn.events.find(event => event.kind === `spawn:${id}`);
      assert.ok(spawn !== undefined, `drop ${id} has no spawn event`);
      assertWithinResponse(shorn, spawn.kind, spawn.value);
      assertWithinResponse(shorn, `drop:${id}`, item);
    }
    assertWithinResponse(shorn, `slot:${bot.inventory.hotbarStart}`, stackOf(bot.heldItem));
    const refusals: string[] = [];
    for (const [what, target] of [["a second shear", sheep], ["a young sheep", youngSheep]] as const) {
      const answer = await useOn(subject, target);
      assertUnchangedSheep(answer, what);
      refusals.push(`${what} ${JSON.stringify(answer)}`);
    }
    const milk = await milkCow(subject, cow, youngCow);
    return [`sheep ${JSON.stringify(shorn)}`, ...refusals, ...milk].join("; ");
  },
};

export const animalSheepRegrowth: ContractCheck = {
  name: "animal-sheep-regrowth",
  fixture: regrowthFixture,
  withoutRuntime: true,
  waitsForFake: "real only: random",
  async run(subject) {
    const sheep = await adultSheep(subject);
    assert.equal(observeMobAge(subject.bot, sheep), "adult", "penned sheep is adult");
    assert.equal(woolOf(subject, sheep), 0, "sheep starts white and unshorn");
    assert.equal(subject.bot.heldItem?.name, "shears");
    const shorn = await useOn(subject, sheep);
    assert.equal(shorn.after, SHEARED_BIT, "sheep was shorn before the grass observation");
    const observation = await observeRegrowth(subject, sheep);
    return `sheep ${JSON.stringify(shorn)}; ${observation}`;
  },
};
