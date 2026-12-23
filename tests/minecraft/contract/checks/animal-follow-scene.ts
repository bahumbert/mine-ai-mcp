// What the animal-follow trials share: reading the server, tracing a follower, holding the food and owning one fresh animal.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import { observeMobAge } from "../../../../src/world/mob-age.ts";
import type { FakeCell } from "../../../../src/test-support/fake-bot/index.ts";
import { ANSWER_WALL_MS, answerArrivesWhileMoving, serverQuiet } from "../server-answer.ts";
import { type ContractSubject, type LocalPoint, settleWithin } from "../subject.ts";
import { createMeasureReader } from "./combat-data-measure.ts";
import { holdInHand } from "./combat-scene.ts";
import type { Point } from "./animal-pen-geometry.ts";
import { AGE_STALE, type Box, type Reading, type Sample } from "./animal-follow-analysis.ts";

export const FLOOR = -60;
/** Plan task b1: a cow, chicken or catch-up must come within `LIMIT` ticks. */
export const LIMIT = 400;
/** Server ticks a follower is given to settle at its stand-off while the bot holds the food. */
export const SETTLE_TICKS = 20;
/** Server ticks one cleanup takes at most: the kill's answer, the food put away and the server quiet. */
export const CLEANUP_TICKS = 60;
/** The block the bot stands in at a local point: the scene's stillness guard counts a bot that stays in one block. */
export const botBlock = (point: LocalPoint) => `${Math.floor(point[0])},${Math.floor(point[2])}`;
/** What a trial needs: the subject and the readings of the server (or of the fake). */
export interface Rig { readonly subject: ContractSubject; readonly probes: Probes }
/** Animals of the trial this near the spawn point, not known to the client before it, are the trial's own strays. */
const STRAY_RADIUS = 16;

/** What the server says about the bot and one follower at one tick; `held` tells whether the bot's main hand holds that item on the server. */
export type ServerReading = Reading & { readonly held: boolean | null };
export interface Probes {
  read(mob: Entity, held?: string): Promise<ServerReading>;
  /** Put the follower back at `at` on the server (a `tp` by UUID); the next `read` is after it, the server runs commands in order. */
  place(mob: Entity, at: Vec3): void;
}

const copy = ({ x, y, z }: Point): Point => ({ x, y, z });

/** The prepared floor of the scene, in the world's frame (the samples are world positions, the arena's cells are local): an animal that leaves it is not following (it may fall or wander off the course). */
export function floorBox(subject: ContractSubject): Box {
  const low = subject.world([-6, FLOOR, -6]);
  const high = subject.world([7, FLOOR, 7]);
  return { minX: low.x, maxX: high.x, minZ: low.z, maxZ: high.z };
}

/** The pen of the pen checks, moved 2 blocks south so the cow 5 blocks north of its gate plane is still on the floor of the scene (cells -6..6). */
export const PEN_SHIFT_Z = 2;
export const shifted = ([x, y, z]: readonly [number, number, number]): LocalPoint => [x, y, z + PEN_SHIFT_Z];

/** The server's tick count: the answer comes with time passing (on the fake the answer runs on the clock, so a bare `await` of it never settles). */
export async function serverTick(subject: ContractSubject): Promise<number> {
  const answer = await settleWithin(subject, subject.serverGameTime(), ANSWER_WALL_MS);
  assert.ok(answer?.value !== undefined, `the server's game time was not answered${answer?.error ? `: ${answer.error.message}` : ""}`);
  return answer.value;
}

/** The fake's readings: the same fields the real server's command batch gives, from the fake bot's own state (the fake has no server to ask; the bot and the follower are where the client has them, the held item is its main hand). */
export function fakeProbes(subject: ContractSubject): Probes {
  return {
    async read(mob, held) {
      const tick = await serverTick(subject);
      return { tick, bot: copy(subject.bot.entity.position), mob: copy(mob.position), held: held === undefined ? null : subject.bot.heldItem?.name === held };
    },
    place(mob, at) {
      mob.position.set(at.x, at.y, at.z);
      subject.bot.emit("entityMoved", mob);
    },
  };
}

/** Read the game time, the bot's feet and the follower's position in one batch: the server runs the commands of one batch in the same tick or a neighbouring one (`READING_TICKS`). */
export function serverProbes(subject: ContractSubject): Probes {
  const reader = createMeasureReader(subject);
  const position = (target: string) => [0, 1, 2].map((axis) => `run data get entity ${target} Pos[${axis}] 1000`);
  return {
    place(mob, at) {
      assert.ok(mob.uuid, `entity ${mob.id} has no UUID to place on the server`);
      reader.send(`tp ${mob.uuid} ${at.x} ${at.y} ${at.z}`);
    },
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

/** The bot lifts the key this far before the end of a walk: it glides on. */
const STOP_SHORT = 0.2;

/**
 * Walk the bot along one axis to the point, never sprinting; the key is lifted a little before the end and always lifted on the way out.
 * True when the bot got there within `provenTicks` server ticks (a discovery arm's walk may be stopped by what it measures, so the caller decides what a miss is).
 */
export async function walkAlong(subject: ContractSubject, target: LocalPoint, axis: "x" | "z", provenTicks: number): Promise<boolean> {
  const { bot } = subject;
  const destination = subject.world(target);
  const sign = Math.sign(destination[axis] - bot.entity.position[axis]);
  await bot.lookAt(destination, true);
  bot.setControlState("sprint", false);
  bot.setControlState("forward", true);
  try {
    return await waitFor(subject, () => sign * (bot.entity.position[axis] - destination[axis]) >= -STOP_SHORT, provenTicks, `walking along ${axis}`);
  } finally { bot.setControlState("forward", false); }
}

export type Problems = { problems: string[] };
export type Matrix = { name: string; run: () => Promise<Problems> }[];

/** Run every trial even when one fails, so one run gives every row it can; three trials in a row that threw (a stopped server) end the run. */
export async function runMatrix(matrix: Matrix) {
  const results: Record<string, unknown> = {};
  const failures: string[] = [];
  let thrown = 0;
  for (const { name, run } of matrix) {
    if (thrown >= 3) { failures.push(`${name}: not run after three trials threw`); continue; }
    try {
      const result = await run();
      thrown = 0;
      results[name] = result;
      failures.push(...result.problems.map((problem) => `${name}: ${problem}`));
    } catch (error) {
      thrown += 1;
      results[name] = { threw: String(error) };
      failures.push(`${name}: threw ${error instanceof AggregateError ? error.errors.map(String).join(" | ") : String(error)}`);
    }
  }
  return { results, failures };
}
