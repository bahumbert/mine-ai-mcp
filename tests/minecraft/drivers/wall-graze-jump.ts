/** A flat jump over a four-deep pit onto a landing level with the takeoff, a glass wall three above the landing in the jump's line: walked by navigate, or jumped and released on the first falling tick against the wall. */
import { Vec3 } from "vec3";
import { z } from "zod";
import { arenaActionInput } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { observeFall } from "./fall-rescue-observation.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** A falling tick: the body moves down faster than the gravity floor and meets a wall sideways. */
const FALLING = -0.1;

export function wallGrazeCoordinates({ arena, scenario }: Pick<ScenarioContext, "arena" | "scenario">) {
  const point = arenaPoint(arena);
  const params = z.strictObject({
    drive: z.enum(["walk", "release"]), takeoff: point, landing: point, gap: z.union([z.literal(1), z.literal(2)]),
    settleTicks: z.number().int().positive(), observeTicks: z.number().int().positive(),
    destination: z.strictObject({ x: z.number(), y: z.number(), z: z.number(), range: z.literal(0), dig: z.literal(false), scaffold: z.literal(false) }),
  }).parse(scenario.params);
  return { ...params, destination: arenaActionInput(params.destination, arena) };
}

export const run: ScenarioRun = async context => {
  if (!context.onSurvivalReceipt) throw new Error("Missing survival receipt observer");
  const { bot } = context;
  const { drive, takeoff, landing, gap, settleTicks, observeTicks, destination } = wallGrazeCoordinates(context);
  const takeoffCell = new Vec3(...takeoff), landingCell = new Vec3(...landing), wallCell = landingCell.offset(0, 3, 0);
  // The gap is four air cells down from the takeoff row in each column, over stone: a pit four deep, its landing level with the takeoff.
  const gapCells = Array.from({ length: gap * 4 }, (_, index) => takeoffCell.offset(Math.floor(index / 4) + 1, -(index % 4), 0));
  const floorCells = Array.from({ length: gap }, (_, column) => takeoffCell.offset(column + 1, -4, 0));
  if (landing[1] !== takeoff[1] || landing[0] - takeoff[0] !== gap + 1 || bot.blockAt(takeoffCell)?.name !== "stone" ||
    bot.blockAt(landingCell)?.name !== "stone" || bot.blockAt(wallCell)?.name !== "glass" ||
    !gapCells.every(cell => bot.blockAt(cell)?.name === "air") || !floorCells.every(cell => bot.blockAt(cell)?.name === "stone"))
    throw new Error("The wall graze needs stone at the takeoff and on the landing, level with it, glass three above the landing, air in a four-deep gap and stone under it.");
  using observation = observeFall(context);
  const { witness } = observation;
  const signal = AbortSignal.any([witness.death, ...(context.signal ? [context.signal] : [])]);
  // The pour is witnessed only once the fall is armed, so the bucket's use in the walk or the release counts.
  observation.drop();
  const settle = await waitServerTicks(bot, settleTicks, { signal, until: () => bot.entity.onGround });
  signal.throwIfAborted();
  if (!bot.entity.onGround || !bot.entity.position.floored().equals(takeoffCell.offset(0, 1, 0)))
    throw new Error(`The wall graze needs the body on its takeoff cell after ${settleTicks} ticks (${settle}).`);
  let count = 0, released = false, releasedOnFall = false;
  // Every airborne tick counts when it falls against the wall; the release drive lets go on the first such tick.
  const contact = () => {
    if (bot.entity.onGround) return;
    const falling = bot.entity.velocity.y < FALLING;
    const collided = Boolean(Reflect.get(bot.entity, "isCollidedHorizontally"));
    if (falling && collided) count++;
    if (drive === "release" && !released && falling && collided) {
      released = true;
      releasedOnFall = falling && collided;
      for (const control of ["forward", "sprint", "jump"] as const) bot.setControlState(control, false);
    }
  };
  bot.on("physicsTick", contact);
  try {
    let walked: Awaited<ReturnType<ScenarioContext["call"]>>["result"] | undefined;
    let waiting: unknown;
    if (drive === "walk") {
      walked = (await context.call("navigate", destination, { signal })).result;
    } else {
      bot.look(-Math.PI / 2, 0, true);
      bot.setControlState("forward", true);
      bot.setControlState("sprint", true);
      bot.setControlState("jump", true);
      waiting = await waitServerTicks(bot, observeTicks, { signal, until: () => released && bot.entity.onGround });
    }
    signal.throwIfAborted();
    const { fallHits, pour } = witness;
    const alive = bot.health > 0;
    const arrived = drive === "walk" ? walked?.status === "succeeded" : released;
    const saved = drive === "walk" ? arrived && count >= 3 && !pour
      : releasedOnFall && !!pour && fallHits === 0 && alive;
    const reason = drive === "walk"
      ? pour ? "water_bucket used during the walk"
        : !arrived ? `walk ${walked?.status ?? "not run"}`
          : count < 3 ? `falling count ${count} under 3` : "walk arrived with 3 or more falling ticks against the wall"
      : !released ? "no release on a falling tick against the wall"
        : !pour ? "no bucket pour after the release"
          : fallHits ? "a fall hit" : !alive ? "dead" : "released on a falling tick, poured, no fall hit";
    const detail = JSON.stringify({ drive, gap, takeoff, landing, settle, waiting, count, released, releasedOnFall, pour: !!pour,
      fallHits, alive, walked: walked?.status, reason });
    context.log?.(`WALL_GRAZE ${detail}`);
    return { status: saved ? "succeeded" as const : "failed" as const, detail };
  } finally {
    bot.off("physicsTick", contact);
    // Whatever ended the run (a refusal, an abort, a stop, a release that never came), no control stays held.
    bot.clearControlStates();
  }
};
