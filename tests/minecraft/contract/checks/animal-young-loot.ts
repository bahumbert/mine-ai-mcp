// Compare the drops from the bot's kills of young and grown animals.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import { observeMobAge } from "../../../../src/world/mob-age.ts";
import type { ContractCheck } from "../checks.ts";
import { afterServerTicks, answerArrives } from "../server-answer.ts";
import type { ContractSubject } from "../subject.ts";
import { listenToFight } from "./combat-scene.ts";
import { markNow, READING_TICKS, tickOf, type Mark } from "./server-tick-marks.ts";

const RESPONSE_TICKS = 40;
const HIT_GAP_TICKS = 21;
const DROP_RADIUS = 4;
const KINDS = [
  { name: "cow", position: [0.5, -60, -2] as const, loot: ["beef", "leather"] },
  { name: "sheep", position: [2.665, -60, 1.75] as const, loot: ["mutton", "white_wool"] },
  { name: "chicken", position: [-1.665, -60, 1.75] as const, loot: ["chicken", "feather"] },
] as const;
type AnimalTrial = (typeof KINDS)[number];

interface Drop {
  readonly id: number;
  readonly mark: Mark;
  readonly position: string;
  name?: string;
}

/** Kill one animal and record every nearby item spawn, including one preceding the death packet. */
async function killAndWatchDrops(subject: ContractSubject, mob: Entity): Promise<{ death: Mark; drops: Drop[] }> {
  const { bot } = subject;
  await afterServerTicks(subject, HIT_GAP_TICKS, "sword cooldown before the hit");
  const drops = new Map<number, Drop>();
  let death: Mark | undefined;
  const onDeath = (entity: Entity) => {
    if (entity.id === mob.id) death = markNow(subject);
  };
  const onUpdate = (entity: Entity) => {
    const drop = drops.get(entity.id);
    const itemSlot = bot.registry.supportFeature("metadataIxOfItem") as number;
    if (drop !== undefined && entity.metadata[itemSlot] != null) drop.name = entity.getDroppedItem()?.name;
  };
  const onSpawn = (entity: Entity) => {
    if (entity.name === "item" && entity.position.distanceTo(mob.position) <= DROP_RADIUS) {
      drops.set(entity.id, { id: entity.id, mark: markNow(subject), position: entity.position.toString() });
      onUpdate(entity);
    }
  };
  const fight = listenToFight(subject, mob);
  bot.on("entityDead", onDeath);
  bot.on("entitySpawn", onSpawn);
  bot.on("entityUpdate", onUpdate);
  try {
    bot.attack(mob);
    await answerArrives(subject, () => death !== undefined, `${mob.name} ${mob.id} did not die from the hit`);
    assert.ok(fight.heard.hurts.some(({ source }) => source?.id === bot.entity.id), `${mob.name} ${mob.id} died without a bot-sourced hurt`);
    await afterServerTicks(subject, RESPONSE_TICKS, `${mob.name} loot after death`);
    assert.ok(death !== undefined);
    return { death, drops: [...drops.values()] };
  } finally {
    bot.off("entityDead", onDeath);
    bot.off("entitySpawn", onSpawn);
    bot.off("entityUpdate", onUpdate);
    fight.stop();
  }
}

/** Compare each spawn's server-time reading with the observed death. */
async function lootTrial(subject: ContractSubject, trial: AnimalTrial, young: boolean): Promise<string> {
  const { name, position, loot } = trial;
  const age = young ? ",Age:-24000" : "";
  const color = name === "sheep" ? ",Color:0b" : "";
  const mob = await subject.summonMob(name, subject.world(position), `{NoAI:1b,Health:1.0f${age}${color}}`);
  const expectedAge = young ? "baby" : "adult";
  await answerArrives(subject, () => observeMobAge(subject.bot, mob) === expectedAge, `${name} ${expectedAge} metadata`);
  const { death, drops } = await killAndWatchDrops(subject, mob);
  const deathTick = await tickOf(subject, death);
  const readings = await Promise.all(drops.map(async ({ mark, ...drop }) => ({ ...drop, ticks: (await tickOf(subject, mark)) - deathTick })));
  const uncertainty = 2 * READING_TICKS;
  const certain = readings.filter(({ ticks }) => ticks < RESPONSE_TICKS - uncertainty);
  const ambiguous = readings.filter(({ ticks }) => ticks >= RESPONSE_TICKS - uncertainty && ticks <= RESPONSE_TICKS + uncertainty);
  if (young) {
    assert.deepEqual(certain, [], `young ${name} dropped an item within ${RESPONSE_TICKS} ticks: ${JSON.stringify(readings)}`);
    assert.deepEqual(ambiguous, [], `young ${name} item timing is ambiguous at ${RESPONSE_TICKS} ticks: ${JSON.stringify(readings)}`);
  } else {
    const isLoot = ({ name: item }: { name?: string }) => (loot as readonly string[]).includes(item ?? "");
    assert.ok(certain.some(isLoot), `grown ${name} yielded no identified loot certainly within ${RESPONSE_TICKS} ticks; ambiguous ${JSON.stringify(ambiguous)}; all ${JSON.stringify(readings)}`);
  }
  return `${name} ${expectedAge}: death ${deathTick}, drops ${JSON.stringify(readings)}`;
}

export const animalYoungLoot: ContractCheck = {
  name: "animal-young-loot",
  fixture: { cells: {}, carried: { iron_sword: 1 }, position: [0.5, -60, 0.5] },
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  async run(subject) {
    assert.equal(subject.bot.heldItem?.name, "iron_sword", "the bot holds the sword");
    const readings: string[] = [];
    for (const trial of KINDS) {
      readings.push(await lootTrial(subject, trial, true));
      readings.push(await lootTrial(subject, trial, false));
    }
    return readings.join("; ");
  },
};
