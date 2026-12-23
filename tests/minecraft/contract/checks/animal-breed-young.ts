// Contract observations of a young animal after feeding a pair.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import { waitServerTicksOrStall } from "../../drivers/server-commands.ts";
import type { ContractCheck } from "../checks.ts";
import type { ContractSubject } from "../subject.ts";
import { createMeasureReader } from "./combat-data-measure.ts";
import {
  acceptedFeed, ageWindow, animalFixture, animalFoods, removeAnimal, summonAnimal, watchAnimals, type AnimalEvent,
} from "./animal-feed-love.ts";

const fenceLine = Array.from({ length: 11 }, (_, index) => index - 5);
export const pairFixture = {
  ...animalFixture,
  cells: Object.fromEntries([
    ...fenceLine.flatMap(x => [[`${x},-60,-5`, "oak_fence"], [`${x},-60,5`, "oak_fence"]]),
    ...fenceLine.slice(1, -1).flatMap(z => [[`-5,-60,${z}`, "oak_fence"], [`5,-60,${z}`, "oak_fence"]]),
  ]),
};

interface EntityReading {
  readonly id: number;
  readonly uuid: string;
  readonly name: string;
  readonly age: string;
  readonly distances: readonly number[];
  readonly position: readonly number[];
}

/** Classify each newborn by its own conservative timing window, not a later observation. */
export function youngSeen(events: readonly AnimalEvent[], baseline: ReadonlySet<number>, animal: string, heart: AnimalEvent) {
  const found = new Map<number, { event: AnimalEvent; entity: EntityReading; ticks: { min: number; max: number } }>();
  const start = events.indexOf(heart);
  assert.ok(start >= 0, "missing first heart");
  for (const event of events.slice(start + 1)) {
    if (event.kind !== "spawn" && event.kind !== "metadata") continue;
    const entity = event.value as EntityReading;
    if (entity.name !== animal || baseline.has(entity.id) || entity.age !== "baby" || found.has(entity.id)) continue;
    const ticks = ageWindow(heart.age, event.age);
    if (ticks.min > 600) continue;
    assert.ok(ticks.max <= 600, `baby ${entity.id}: cannot prove birth within 600 ticks: ${JSON.stringify(ticks)}`);
    assert.ok(entity.distances.some(distance => distance <= 8), `baby ${entity.id}: not near either parent`);
    found.set(entity.id, { event, entity, ticks });
  }
  assert.ok(found.size <= 1, `expected at most one baby, observed ${found.size}`);
  return [...found.values()];
}

/** Only a single newborn following a parent's birth status in an isolated pair is attributable to this trial. */
export function ownedNewborns(events: readonly AnimalEvent[], releaseIndex: number, baseline: ReadonlySet<number>,
  animal: string, parents: readonly number[]): number[] {
  const birthIndex = events.findIndex((event, index) => {
    if (index < releaseIndex || event.kind !== "status") return false;
    const packet = event.value as { entityId: number; entityStatus: number };
    return parents.includes(packet.entityId) && packet.entityStatus === 18;
  });
  if (birthIndex < 0) return [];
  const found = new Set<number>();
  for (const event of events.slice(birthIndex + 1)) {
    if (event.kind !== "spawn" && event.kind !== "metadata") continue;
    const entity = event.value as EntityReading;
    if (entity.name === animal && !baseline.has(entity.id) && entity.age === "baby" &&
        entity.distances.some(distance => distance <= 8)) found.add(entity.id);
  }
  return found.size === 1 ? [...found] : [];
}

/** Exclude other animals of this kind from the pen and its immediate surroundings. */
export async function confirmIsolatedPair(subject: ContractSubject, animal: string, parents: readonly Entity[]) {
  const reader = createMeasureReader(subject);
  const tag = `breeding_${subject.bot.username}_${parents[0]!.id}_${parents[1]!.id}`;
  for (const parent of parents) reader.send(`tag ${parent.uuid} add ${tag}`);
  const center = subject.world([0.5, -60, 0.5]);
  const answers = await reader.read([
    ...parents.map(parent => `as ${parent.uuid} if entity @s[tag=${tag}]`),
    `if entity @e[type=minecraft:${animal},tag=!${tag},x=${center.x},y=${center.y},z=${center.z},distance=..16]`,
  ]);
  assert.ok(answers[0]!.present && answers[1]!.present, "pair ownership tags not confirmed");
  assert.ok(!answers[2]!.present, "another animal could breed near the pair");
}

/** Verify food is stowed and release both still-in-love animals on the server. */
export async function releasePair(subject: ContractSubject, parents: readonly Entity[], food: string) {
  const { bot } = subject;
  const empty = Array.from({ length: 9 }, (_, slot) => slot).find(slot => bot.inventory.slots[bot.inventory.hotbarStart + slot] == null);
  assert.ok(empty !== undefined, "no empty hotbar slot for releasing the pair");
  bot.setQuickBarSlot(empty);
  const [first, second] = parents;
  const reader = createMeasureReader(subject);
  reader.send(`data merge entity ${first!.uuid} {NoAI:0b}`);
  reader.send(`data merge entity ${second!.uuid} {NoAI:0b}`);
  const commands = [
    `if entity ${first!.uuid}`, `if entity ${second!.uuid}`,
    `if data entity ${first!.uuid} {NoAI:1b}`, `if data entity ${second!.uuid} {NoAI:1b}`,
    `run data get entity ${first!.uuid} InLove`, `run data get entity ${second!.uuid} InLove`,
    `if items entity @s weapon.mainhand minecraft:${food}`,
    ...parents.flatMap(parent => [0, 1, 2].map(axis => `run data get entity ${parent.uuid} Pos[${axis}] 1000`)),
  ];
  const answers = await reader.read(commands);
  assert.ok(answers[0]!.present && answers[1]!.present, "parent missing on server");
  assert.ok(!answers[2]!.present && !answers[3]!.present, "pair AI release not confirmed");
  assert.ok(answers[4]!.present && answers[4]!.raw > 0 && answers[5]!.present && answers[5]!.raw > 0, "pair not in love at release");
  assert.ok(!answers[6]!.present, "food not stowed on server");
  assert.ok(answers.slice(7).every(answer => answer.present), "pair position not confirmed");
  const positions = [answers.slice(7, 10), answers.slice(10, 13)].map(values => values.map(value => value.raw / 1000));
  const distance = Math.hypot(...positions[0]!.map((value, axis) => value - positions[1]![axis]!));
  assert.ok(first!.isValid && second!.isValid, "parent missing on release");
  return { distance, positions, love: [answers[4]!.raw, answers[5]!.raw] };
}

/** Run one fresh pair and remove only its observed entities before the next row. */
export async function breedPair(subject: ContractSubject, animal: string, food: string, distance: number,
  onBirth?: (parent: Entity, birth: AnimalEvent, events: AnimalEvent[]) => Promise<void>) {
  const { bot } = subject;
  const start = bot.time.age;
  const parents: Entity[] = [];
  const owned = new Map<number, Entity>();
  const watch = watchAnimals(subject, parents);
  const baseline = new Set(Object.keys(bot.entities).map(Number));
  let firstHeart: AnimalEvent | undefined;
  let releaseIndex: number | undefined;
  try {
    for (const x of [-3.5, -3.5 + distance]) {
      const parent = await summonAnimal(subject, animal, subject.world([x, -60, 0.5]));
      parents.push(parent);
      owned.set(parent.id, parent);
    }
    assert.equal(parents[0]!.position.distanceTo(parents[1]!.position), distance, `${animal}: initial pair distance`);
    await confirmIsolatedPair(subject, animal, parents);
    const firstStart = watch.events.length;
    firstHeart = await acceptedFeed(subject, parents[0]!, food, watch.events);
    const firstSend = watch.events.slice(firstStart).find(event => event.kind === "feed")!;
    const secondStart = watch.events.length;
    const secondHeart = await acceptedFeed(subject, parents[1]!, food, watch.events);
    const secondSend = watch.events.slice(secondStart).find(event => event.kind === "feed")!;
    releaseIndex = watch.events.length;
    const release = await releasePair(subject, parents, food);
    const remaining = Math.max(0, 620 - (bot.time.age - firstHeart.age));
    let callbackCalled = false;
    if (onBirth !== undefined && remaining > 0) {
      const result = await waitServerTicksOrStall(subject, remaining, () =>
        youngSeen(watch.events, baseline, animal, firstHeart!).length > 0);
      if (result === "until") {
        const birth = youngSeen(watch.events, baseline, animal, firstHeart)[0]!;
        await onBirth(parents[0]!, birth.event, watch.events);
        callbackCalled = true;
      }
    } else if (remaining > 0) await waitServerTicksOrStall(subject, remaining);
    const babies = youngSeen(watch.events, baseline, animal, firstHeart);
    if (onBirth !== undefined) assert.ok(callbackCalled, "no birth observed for rest trial");
    const duration = ageWindow(start, bot.time.age);
    const feeds = [ageWindow(firstSend.age, firstHeart.age), ageWindow(secondSend.age, secondHeart.age)];
    return { animal, distance, release, feeds, babies, duration, events: [...watch.events] };
  } catch (error) {
    throw new Error(JSON.stringify({ animal, distance, invalid: String(error), events: watch.events }));
  } finally {
    watch.stop();
    if (releaseIndex !== undefined) {
      for (const id of ownedNewborns(watch.events, releaseIndex, baseline, animal, parents.map(parent => parent.id))) {
        const event = watch.events.find(entry => (entry.kind === "spawn" || entry.kind === "metadata") &&
          (entry.value as EntityReading).id === id);
        const live = bot.entities[id];
        if (live !== undefined && live.uuid === (event?.value as EntityReading | undefined)?.uuid) owned.set(id, live);
      }
    }
    try {
      for (const entity of owned.values()) {
        if (bot.entities[entity.id] === entity) await removeAnimal(subject, entity);
      }
    } catch (error) {
      throw new Error(JSON.stringify({ animal, distance, cleanup: String(error), events: watch.events }));
    }
  }
}

/** Run every matrix row, preserving misses and invalid trials for the final report. */
export async function runBreedingMatrix<T extends { readonly babies: readonly unknown[] }>(
  run: (animal: string, food: string, distance: number) => Promise<T>,
) {
  const rows: T[] = [];
  const failures: string[] = [];
  for (const { animal, food } of animalFoods) {
    for (const distance of [2, 8]) {
      try {
        const row = await run(animal, food, distance);
        rows.push(row);
        if (distance === 2 && row.babies.length !== 1) failures.push(`${animal}: 2-block control had no baby`);
      } catch (error) {
        failures.push(`${animal}/${distance}: invalid trial: ${String(error)}`);
      }
    }
  }
  return { rows, failures };
}

export const animalBreedYoung: ContractCheck = {
  name: "animal-breed-young",
  fixture: { ...pairFixture, carried: { wheat: 4, wheat_seeds: 4 } },
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  async run(subject) {
    const started = subject.bot.time.age;
    const { rows, failures } = await runBreedingMatrix((animal, food, distance) => breedPair(subject, animal, food, distance));
    const report = JSON.stringify({ duration: ageWindow(started, subject.bot.time.age), rows, failures });
    assert.deepEqual(failures, [], report);
    return report;
  },
};
