// Summon a zombie outside a wall, make it chase the stand-in by hurting it, and judge it by whether it enters the ring's interior box.
import assert from "node:assert/strict";
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { z } from "zod";
import { arenaPoint } from "../arena/params.ts";
import { type ContractSubject, serverContractSubject } from "../contract/subject.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** A zombie that does not burn or despawn, as the contract checks summon it. */
const MOB_NBT = "{PersistenceRequired:1b,IsBaby:0b,HandItems:[{},{}],ArmorItems:[{},{},{},{}]}";
/** Server ticks between progress reports: well under the trial's 520-tick still watchdog. */
const PROGRESS_TICKS = 100;
/** Half a heart is enough to make the zombie chase, and a whole run of hits leaves its 20 health. */
const PROVOKE_DAMAGE = 0.5;

/** The interior box holds the zombie when its feet centre is in [from, to) on x and z. */
export function insideBox(position: Vec3, from: readonly number[], to: readonly number[]): boolean {
  return position.x >= from[0]! && position.x < to[0]! && position.z >= from[2]! && position.z < to[2]!;
}

/** What the client saw of one zombie: whether it was ever hurt or inside the box, and how far (level) it was, closest and last. */
function watchZombie(bot: Bot, id: number, from: readonly number[], to: readonly number[]) {
  const seen = { heardHurt: false, cameIn: false, closest: Number.POSITIVE_INFINITY, distance: Number.NaN };
  const look = (zombie: Entity) => {
    seen.distance = Math.hypot(zombie.position.x - bot.entity.position.x, zombie.position.z - bot.entity.position.z);
    seen.closest = Math.min(seen.closest, seen.distance);
    seen.cameIn ||= insideBox(zombie.position, from, to);
  };
  // Every move the client hears is looked at, so a zombie that goes in and out between two waits still counts.
  const moved = (entity: Entity) => { if (entity.id === id) look(entity); };
  const hurt = (entity: Entity) => { seen.heardHurt ||= entity.id === id; };
  bot.on("entityMoved", moved);
  bot.on("entityHurt", hurt);
  return {
    seen,
    look,
    [Symbol.dispose]: () => {
      bot.off("entityMoved", moved);
      bot.off("entityHurt", hurt);
    },
  };
}

/**
 * A zombie summoned at `summonAt` (outside the wall). The stand-in hurts it at the summon and every `provokeEveryTicks`,
 * so it chases even a stand-in it cannot see. The wait ends at the first time the zombie's feet are in the interior box,
 * else after `serverTicks` server ticks. A run proves nothing when the zombie was never heard hurt, and a zombie that
 * stayed out proves nothing unless it ends within `chaseWithin` blocks of the stand-in.
 */
export async function run(context: ScenarioContext, subject: ContractSubject = serverContractSubject(context.bot, context.arena)): Promise<ClientCompletion> {
  const { summonAt, serverTicks, interiorFrom, interiorTo, provokeEveryTicks, chaseWithin, expect } = z.strictObject({
    summonAt: arenaPoint(context.arena),
    serverTicks: z.number().int().positive(),
    interiorFrom: arenaPoint(context.arena),
    interiorTo: arenaPoint(context.arena),
    provokeEveryTicks: z.number().int().positive(),
    chaseWithin: z.number().positive(),
    expect: z.enum(["outside", "inside"]),
  }).parse(context.scenario.params);
  const { bot, signal } = context;
  // One time packet first, so the start age is one the server has sent.
  const first = await waitServerTicks(bot, 1, { signal });
  assert.equal(first, "moved", `wall zombie clock: ${first}; check the server clock`);
  const start = bot.time.age;
  const zombie = await subject.summonMob("zombie", new Vec3(...summonAt), MOB_NBT);
  using watch = watchZombie(bot, zombie.id, interiorFrom, interiorTo);
  let elapsed = 0;
  let provokedAt = Number.NEGATIVE_INFINITY;
  let reportedAt = 0;
  while (elapsed < serverTicks && !watch.seen.cameIn) {
    if (elapsed - provokedAt >= provokeEveryTicks) {
      provokedAt = elapsed;
      bot.chat(`/damage ${zombie.uuid} ${PROVOKE_DAMAGE} minecraft:player_attack by ${bot.username}`);
    }
    const waited = await waitServerTicks(bot, 1, { signal });
    assert.equal(waited, "moved", `wall zombie wait: ${waited}; check the server clock`);
    elapsed = bot.time.age - start;
    // Once it has been inside, the verdict is settled: a stand-in it then kills respawns, and the client drops the zombie.
    if (watch.seen.cameIn) break;
    const now = bot.entities[zombie.id];
    if (!now) return { status: "failed", detail: `wall zombie gone after ${elapsed} server ticks before it came in: no distance to read` };
    watch.look(now);
    if (elapsed - reportedAt >= PROGRESS_TICKS) {
      reportedAt = elapsed;
      context.log?.(`wall_zombie_track ${JSON.stringify({ tick: elapsed, distance: watch.seen.distance })}`);
      context.progress(`wall zombie: ${elapsed} of ${serverTicks} server ticks`);
    }
  }
  const { heardHurt, cameIn: came, closest, distance } = watch.seen;
  context.log?.(`wall_zombie ${JSON.stringify({ came, elapsed, closest, distance, heardHurt, serverTicks, expect })}`);
  if (!heardHurt) return { status: "failed", detail: `wall zombie never heard hurt after ${elapsed} server ticks: /damage by the stand-in did not reach it, so it may not be chasing; check that the stand-in is op` };
  const reading = came
    ? `zombie came inside the interior ${elapsed} server ticks after the summon`
    : `zombie stayed outside the interior after ${elapsed} server ticks; closest ${closest.toFixed(2)} blocks to the stand-in, ${distance.toFixed(2)} at the end`;
  // The distance at the end, not the closest: a wandering zombie passes near the stand-in, a chasing one stays at the wall.
  if (!came && distance > chaseWithin) return { status: "failed", detail: `the zombie did not chase (it ends farther than ${chaseWithin} blocks from the stand-in), so its staying out proves nothing: ${reading}` };
  if ((expect === "inside") === came) return { status: "succeeded", detail: reading };
  return { status: "failed", detail: `expected ${expect}: ${reading}` };
}
