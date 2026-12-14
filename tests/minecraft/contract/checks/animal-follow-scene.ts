// What the animal-follow trials share: reading the server, tracing a follower, holding the food and owning one fresh animal.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import { observeMobAge } from "../../../../src/world/mob-age.ts";
import type { FakeCell } from "../../../../src/test-support/fake-bot/index.ts";
import { answerArrivesWhileMoving, serverQuiet } from "../server-answer.ts";
import type { ContractSubject, LocalPoint } from "../subject.ts";
import { createMeasureReader } from "./combat-data-measure.ts";
import { holdInHand } from "./combat-scene.ts";
import type { Point } from "./animal-pen-geometry.ts";
import { AGE_STALE, type Reading, type Sample } from "./animal-follow-analysis.ts";

export const FLOOR = -60;
/** Animals of the trial this near the spawn point, not known to the client before it, are the trial's own strays. */
const STRAY_RADIUS = 16;

/** What the server says about the bot and one follower at one tick; `held` tells whether the bot's main hand holds that item on the server. */
export type ServerReading = Reading & { readonly held: boolean | null };
export interface Probes {
  read(mob: Entity, held?: string): Promise<ServerReading>;
}

const copy = ({ x, y, z }: Point): Point => ({ x, y, z });

/** Read the game time, the bot's feet and the follower's position in one batch: the server runs the commands of one batch in the same tick or a neighbouring one (`READING_TICKS`). */
export function serverProbes(subject: ContractSubject): Probes {
  const reader = createMeasureReader(subject);
  const position = (target: string) => [0, 1, 2].map((axis) => `run data get entity ${target} Pos[${axis}] 1000`);
  return {
    async read(mob, held) {
      assert.ok(mob.uuid, `entity ${mob.id} has no UUID to read on the server`);
      const answers = await reader.read([
        "run time query gametime", ...position("@s"), ...position(mob.uuid), ...(held === undefined ? [] : [`if items entity @s weapon.mainhand minecraft:${held}`]),
      ]);
      const [time, ...rest] = answers;
      assert.ok(time?.present && rest.slice(0, 6).every((answer) => answer.present), `the server has no position for the bot or ${mob.name} ${mob.uuid}`);
      const at = (from: number): Point => ({ x: rest[from]!.raw / 1000, y: rest[from + 1]!.raw / 1000, z: rest[from + 2]!.raw / 1000 });
      return { tick: time.raw, bot: at(0), mob: at(3), held: held === undefined ? null : rest[6]!.present };
    },
  };
}

export interface Trace { readonly samples: Sample[]; readonly lookOnly: () => number; stop(): void }

/** The follower's position at each packet that changed it, with the bot beside it; a packet that only turned its head is counted, never a sample (Mineflayer fires `entityMoved` for both). */
export function traceMob(subject: ContractSubject, mob: Entity): Trace {
  const { bot } = subject;
  const samples: Sample[] = [];
  let lookOnly = 0;
  const snapshot = (): Sample => ({ age: bot.time.age, mob: copy(mob.position), bot: copy(bot.entity.position) });
  const onMoved = (entity: Entity) => {
    if (entity !== mob) return;
    const last = samples.at(-1);
    if (last !== undefined && last.mob.x === mob.position.x && last.mob.y === mob.position.y && last.mob.z === mob.position.z) { lookOnly += 1; return; }
    samples.push(snapshot());
  };
  samples.push(snapshot());
  bot.on("entityMoved", onMoved);
  return { samples, lookOnly: () => lookOnly, stop: () => void bot.off("entityMoved", onMoved) };
}

/** The bot's feet at each client tick, to judge a walk. */
export function traceBot(subject: ContractSubject): { readonly points: Point[]; stop(): void } {
  const { bot } = subject;
  const points: Point[] = [copy(bot.entity.position)];
  const onTick = () => void points.push(copy(bot.entity.position));
  bot.on("physicsTick", onTick);
  return { points, stop: () => void bot.off("physicsTick", onTick) };
}

/** Whether `wanted` held within `provenTicks` server ticks of the call (the age packets are up to `AGE_STALE` old, so that many more are observed); false when it did not, never a throw. A server that stops ticking throws. */
export async function waitFor(subject: ContractSubject, wanted: () => boolean, provenTicks: number, label: string): Promise<boolean> {
  const start = subject.bot.time.age;
  const observed = provenTicks + AGE_STALE;
  await answerArrivesWhileMoving(subject, () => wanted() || subject.bot.time.age - start >= observed, () => subject.bot.time.age, label);
  return wanted();
}

/** Teleport to an exact point with the body held only for the teleport, so the walk and the follower's pace are never held. */
export async function stand(subject: ContractSubject, point: LocalPoint): Promise<void> {
  using _still = subject.holdBodyStill();
  await subject.teleportFeet(subject.world(point));
}

/** Put the item in the hand and let the server tell it is there: the answer is read in the same batch as the follower's position, so the tick is the server's. */
export async function intervene(subject: ContractSubject, probes: Probes, mob: Entity, item: string): Promise<{ age: number; reading: ServerReading }> {
  await holdInHand(subject, item);
  assert.equal(subject.bot.heldItem?.name, item, `the client does not hold ${item}`);
  const age = subject.bot.time.age;
  const reading = await probes.read(mob, item);
  assert.equal(reading.held, true, `the server does not see ${item} in the main hand`);
  return { age, reading };
}

/** Put the food away and wait for the server to have seen it. */
async function putFoodAway(subject: ContractSubject): Promise<void> {
  await holdInHand(subject, "dirt");
  await serverQuiet(subject, "held dirt");
}

/** An error of the trial and an error of its cleanup are both kept; one alone is rethrown as it is. */
function combine(errors: readonly unknown[]): unknown {
  return errors.length === 1 ? errors[0] : new AggregateError(errors, "animal trial failed and its cleanup failed");
}

export interface MobSpec { readonly name: string; readonly at: LocalPoint; readonly baby: boolean }

/** Animals the client holds now that it did not hold before, near `at`: what a summon whose answer was lost may have left. */
function strays(subject: ContractSubject, name: string, at: Vec3, baseline: ReadonlySet<number>, own?: Entity): Entity[] {
  return Object.values(subject.bot.entities).filter((entity) => entity.name === name && entity !== own && !baseline.has(entity.id) &&
    entity.position.distanceTo(at) <= STRAY_RADIUS);
}

/**
 * A trial owns one fresh animal. Whatever happens, the animal is removed, the food is put away and every error is kept: a summon whose
 * answer was lost may still spawn, so the trial waits for the server to be quiet and removes any new animal of the kind near the spawn.
 */
export async function withMob<T>(subject: ContractSubject, spec: MobSpec, run: (mob: Entity) => Promise<T>): Promise<T> {
  const at = subject.world(spec.at);
  const baseline = new Set(Object.keys(subject.bot.entities).map(Number));
  const errors: unknown[] = [];
  let mob: Entity | undefined;
  let result: T | undefined;
  try {
    mob = await subject.summonMob(spec.name, at, undefined, spec.baby ? { age: "baby" } : undefined);
    const wanted = spec.baby ? "baby" : "adult";
    assert.ok(await waitFor(subject, () => observeMobAge(subject.bot, mob!) === wanted, 40, `${spec.name} age metadata`), `${spec.name} is not observed ${wanted}`);
    result = await run(mob);
  } catch (error) { errors.push(error); }
  if (mob === undefined) {
    try { await serverQuiet(subject, `${spec.name} spawn after a lost answer`); } catch (error) { errors.push(error); }
  }
  for (const animal of [...(mob === undefined ? [] : [mob]), ...strays(subject, spec.name, at, baseline, mob)]) {
    try { await subject.removeMob(animal); } catch (error) { errors.push(error); }
  }
  try { await putFoodAway(subject); } catch (error) { errors.push(error); }
  if (errors.length > 0) throw combine(errors);
  return result as T;
}

/** Blocks the trial stands on or walks round: placed and each one confirmed by the server, and every one of them taken away afterwards even when another edit or the trial failed. */
export async function withBlocks<T>(subject: ContractSubject, edits: readonly { cell: Vec3; block: FakeCell }[], run: () => Promise<T>): Promise<T> {
  const errors: unknown[] = [];
  let result: T | undefined;
  try {
    for (const { cell, block } of edits) {
      await subject.setBlock(cell, block);
      const name = typeof block === "string" ? block : typeof block === "number" ? "" : block.name;
      assert.equal(await subject.blockIs(cell, name), true, `${name} at ${cell} is not on the server`);
    }
    result = await run();
  } catch (error) { errors.push(error); }
  for (const { cell } of edits) {
    try { await subject.setBlock(cell, "air"); } catch (error) { errors.push(error); }
  }
  if (errors.length > 0) throw combine(errors);
  return result as T;
}
