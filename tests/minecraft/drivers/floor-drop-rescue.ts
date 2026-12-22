/** A walk-off or a drop through one glass floor cell onto bare stone: the body's own fall, witnessed, with forward held or not. */
import { Vec3 } from "vec3";
import { z } from "zod";
import { arenaActionInput } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { navigateAfterHandBack, observeFall } from "./fall-rescue-observation.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** The body stands against the wall of the held form when its centre reaches the wall face less half its 0.6 width. */
const AGAINST_WALL_Z = 0.69;

export function floorDropCoordinates({ arena, scenario }: Pick<ScenarioContext, "arena" | "scenario">) {
  const point = arenaPoint(arena);
  const params = z.strictObject({
    floor: point, respawn: point, hold: z.boolean(), settleTicks: z.number().int().positive(), observeTicks: z.number().int().positive(),
    destination: z.strictObject({ x: z.number(), y: z.number(), z: z.number(), range: z.literal(0), dig: z.literal(false), scaffold: z.literal(false) }),
  }).parse(scenario.params);
  return { ...params, destination: arenaActionInput(params.destination, arena) };
}

export const run: ScenarioRun = async context => {
  if (!context.onSurvivalReceipt) throw new Error("Missing survival receipt observer");
  const { bot } = context;
  const { floor, respawn, hold, settleTicks, observeTicks, destination } = floorDropCoordinates(context);
  const floorCell = new Vec3(...floor);
  using observation = observeFall(context);
  const { witness } = observation;
  const signal = AbortSignal.any([witness.death, ...(context.signal ? [context.signal] : [])]);
  const scoped = { ...context, signal };
  const againstWall = () => bot.entity.position.z >= floor[2] + AGAINST_WALL_Z;
  if (bot.blockAt(floorCell)?.name !== "glass" || bot.blockAt(floorCell.offset(0, -1, 0))?.name !== "air" ||
    (hold && bot.blockAt(floorCell.offset(0, 1, 1))?.name !== "glass"))
    throw new Error("The floor drop requires one glass cell under the body, air under it and, when held, the glass wall beside it.");
  signal.throwIfAborted();
  bot.chat(`/spawnpoint @s ${respawn.join(" ")}`);
  const ready = await readResumeObservation(scoped,
    `entity @s[nbt={SpawnX:${respawn[0]},SpawnY:${respawn[1]},SpawnZ:${respawn[2]}}] if block ${respawn[0]} ${respawn[1] - 1} ${respawn[2]} minecraft:stone`, "ready");
  if (!ready.matched) throw new Error("Lane-local respawn was not confirmed.");
  signal.throwIfAborted();
  // The first airborne tick's forward control: the held form must still hold forward there, the plain form must not.
  // It is read before the water landing clears the controls (water-landing.ts:305), so this listener runs first.
  let firstAirborne: boolean | undefined, dropped = false;
  const airborne = () => { if (dropped && firstAirborne === undefined && !bot.entity.onGround) firstAirborne = bot.controlState.forward; };
  bot.prependListener("physicsTick", airborne);
  try {
    if (hold) {
      bot.look(Math.PI, 0, true);
      bot.setControlState("forward", true);
    }
    // The held form pushes forward into the wall, so the settle waits for the body to reach it (or for the tick bound).
    const heldAgainstWall = () => bot.controlState.forward && againstWall();
    const settle = await waitServerTicks(bot, settleTicks, { signal, until: () => bot.entity.onGround && (!hold || heldAgainstWall()) });
    signal.throwIfAborted();
    if (!bot.entity.onGround || (hold && !heldAgainstWall()))
      throw new Error(`The floor drop needs the body on its floor${hold ? " against the wall" : ""} after ${settleTicks} ticks (${settle}).`);
    dropped = true;
    observation.drop();
    bot.chat(`/setblock ${floor.join(" ")} minecraft:air`);
    const handedBack = () => !!(witness.recovered && witness.release) && !witness.water.size;
    const waiting = await waitServerTicks(bot, observeTicks, { signal, until: handedBack });
    signal.throwIfAborted();
    const { armed, recovered, release, wet, fallHits } = witness;
    const source = recovered && witness.sources.get(recovered.toString());
    const buckets = bot.inventory.items().filter(item => item.name === "water_bucket").reduce((count, item) => count + item.count, 0);
    const saved = armed && !fallHits && wet && bot.health > 0 && buckets === 1 && !!recovered && !!source?.closed && !!release &&
      firstAirborne === hold && handedBack();
    const next = saved ? await navigateAfterHandBack(scoped, destination) : undefined;
    const detail = JSON.stringify({ floor, respawn, hold, settleTicks, observeTicks, ready, settle, waiting, armed, recovered, release, source,
      wet, fallHits, buckets, firstAirborne, next, destination });
    context.log?.(`FLOOR_DROP ${detail}`);
    return { status: next?.succeeded ? "succeeded" as const : "failed" as const, detail };
  } finally {
    bot.off("physicsTick", airborne);
    // Whatever ended the run (a refusal, an abort, a stop), no control stays held.
    bot.setControlState("forward", false);
  }
};
