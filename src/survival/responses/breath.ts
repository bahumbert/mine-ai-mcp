import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { horizontalControlsToward, liveBlockReader, longestBreakDurationMs, nativeDigTicks, SWIM_UP_TICKS } from "../../navigation/index.js";
import { selectHarvestTool } from "../../navigation/mineflayer/movement-policy.js";
import { swimCellsOf } from "../../navigation/world/swimming.js";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import { airSupplyTicks } from "../../world/air-supply.js";
import { guardedBreak } from "../../world/chest-owner.js";
import { foreignRegionAt } from "../../world/protected-regions.js";
import { airSupplyPoints, FULL_AIR_POINTS, isInWater } from "../perception/body.js";
import { breathesByRising, routeVerticalControls, swimmingRoof } from "../positioning/swim-escape.js";
import type { Budgets } from "../state/budgets.js";
import { AirRoute } from "../positioning/air-route.js";
import { SIDES, solid } from "./shelter-cells.js";
import { digLetsLavaIn } from "./unbury.js";

const TICK_MS = 50;
/** The wall clock allows this many times the tick budget, so a stopped physics clock cannot hold the body. */
const WALL_CLOCK_FACTOR = 2;
/** Minecraft's drowning: once the air passes -20 the body takes 2 damage and the air starts over from 0. */
const DROWNING_DAMAGE_INTERVAL_TICKS = 20;
const DROWNING_DAMAGE = 2;

/**
 * What became of the roof over a drowning swimmer in one surfacing: none to dig, dug, too slow to start, or inside another
 * owner's protected region or a block another owner guards (`guardedBreak`: a chest, sign, door or its sign's block) (ADR-012:
 * not dug; the stalled ways are tried again, as after a slow roof).
 */
export type RoofDig = "none" | "dug" | "too_slow" | "refused";

type Roof = NonNullable<ReturnType<typeof swimmingRoof>>;

/**
 * Rise for air: swim the nearest way to a breathable cell (an air pocket or an open column, up and down included,
 * cell by cell), give up a way that stalls for the next, and with none left dig up through the roof when the dig can
 * end in time, until the bar is full or the time (ticks, and the wall clock beside them) is up.
 */
export async function surface(bot: Bot, signal: AbortSignal, budgets: Budgets, maximumTicks: number) {
  let dug = 0;
  let roofDig: RoofDig = "none";
  let ticks = 0;
  using budget = budgets.attempt({
    name: "surface.rise",
    scope: "surface",
    unit: "ticks",
    limit: maximumTicks,
    measure: () => ticks,
    exhaustion: "stuck",
  });
  const route = new AirRoute();
  let jumping = true;
  let sneaking = false;
  signal.throwIfAborted();
  // The wall clock, the tick budget and a death end the attempt even mid-dig, and even when physics ticks have stopped.
  const ended = new AbortController();
  const end = () => ended.abort();
  const tick = () => {
    ticks++;
    if (budget.exhausted) end();
  };
  const stop = AbortSignal.any([signal, ended.signal]);
  const wallClock = setTimeout(end, maximumTicks * TICK_MS * WALL_CLOCK_FACTOR);
  bot.once("death", end);
  bot.once("respawn", end);
  bot.on("physicsTick", tick);
  bot.setControlState("jump", true);
  try {
    while (!budget.exhausted && !ended.signal.aborted) {
      signal.throwIfAborted();
      const air = airSupplyPoints(bot);
      // Respawn can replace the body's metadata. Unknown air cannot retain
      // ownership on the strength of an old oxygenLevel value.
      if (air === null || air >= FULL_AIR_POINTS) break;
      if (bot.health <= 0) break;
      const { roof, target } = wayToAir(bot, route);
      const horizontal = target ? horizontalControlsToward(bot.entity, target, 0.05) : null;
      for (const control of ["forward", "back", "left", "right"] as const)
        bot.setControlState(control, horizontal?.[control] ?? false);
      const vertical = target ? routeVerticalControls(bot, target, route.onLastCell) : { jump: true, sneak: false };
      if (vertical.jump !== jumping) bot.setControlState("jump", (jumping = vertical.jump));
      if (vertical.sneak !== sneaking) bot.setControlState("sneak", (sneaking = vertical.sneak));
      // No way to air within reach (or each tried one stalled): dig up through the roof, with the best tool carried.
      // The reflex digs by the body in the water, never by the route policy, so its rule against mining under water
      // does not apply here. A dig that cannot end in time is not started: the stalled ways are tried once more.
      if (roof?.diggable && route.none) {
        const chosen = roofToDig(bot, roof);
        const result = await digRoof(bot, chosen, stop);
        if (result === "dug") {
          dug += 1;
          roofDig = "dug";
        } else if ((result === "too_slow" || result === "refused") && roofDig === "none") {
          roofDig = result;
          route.reopenClosedWays();
        }
        // A ceiling beside the bot opens a way the ways closed so far did not know: ask for it.
        if (result === "dug" && chosen !== roof) route.reopenClosedWays();
        signal.throwIfAborted();
      }
      try {
        await waitForPhysicsTicks(bot, 1, stop);
      } catch {
        signal.throwIfAborted();
      }
    }
  } finally {
    clearTimeout(wallClock);
    bot.off("death", end);
    bot.off("respawn", end);
    bot.off("physicsTick", tick);
    for (const control of ["jump", "sneak", "forward", "back", "left", "right"] as const) bot.setControlState(control, false);
  }

  return surfaced(bot, dug, roofDig);
}

/**
 * This tick's roof over the swimming body and the next cell of `route` to other air. Where rising gives air (the eyes
 * already out included) there is neither: the body rises and breathes where it is, and nothing is dug.
 */
function wayToAir(bot: Bot, route: AirRoute): { roof: Roof | null; target: Vec3 | null } {
  if (isInWater(bot) && breathesByRising(bot)) return { roof: null, target: null };
  const roof = isInWater(bot) ? swimmingRoof(bot) : null;
  route.update(bot, roof !== null);
  return { roof, target: route.target };
}

/** What a surfacing came to, read from the body as it ends. */
function surfaced(bot: Bot, dug: number, roofDig: RoofDig) {
  const airAfter = airSupplyPoints(bot);
  return {
    kind:
      bot.health <= 0
        ? ("bot_died" as const)
        : airAfter === null
          ? ("air_unknown" as const)
          : airAfter >= FULL_AIR_POINTS
            ? ("air_full" as const)
            : ("stuck" as const),
    dug,
    roofDig,
    airAfter,
  };
}

/**
 * The ceiling to dig: `roof`, unless its dig would let lava in and the ceiling over water beside the bot is safe and
 * quick enough. With no such ceiling `roof` itself, lava or not: a swimmer under it drowns otherwise.
 */
function roofToDig(bot: Bot, roof: Roof): Roof {
  if (!digLetsLavaIn(bot, roof.position)) return roof;
  const column = bot.entity.position.floored();
  const waterAt = swimCellsOf(liveBlockReader(bot));
  for (const side of SIDES) {
    const ceiling = bot.blockAt(new Vec3(column.x + side.x, roof.position.y, column.z + side.z));
    if (ceiling === null || !solid(ceiling) || !ceiling.diggable) continue;
    const { x, y, z } = ceiling.position;
    if (waterAt(x, y - 1, z) !== "water" || foreignRegionAt(bot, ceiling.position) !== null || guardedBreak(bot, ceiling.position) !== null) continue;
    if (!digLetsLavaIn(bot, ceiling.position) && roofDigFits(bot, ceiling, selectHarvestTool(bot, ceiling)?.type ?? null)) return ceiling;
  }
  return roof;
}

/**
 * Digs the roof with the best tool carried when the dig can end in time (see {@link roofDigFits}); `stop` (the claim's
 * cancel, the attempt's wall clock, its tick budget, a death) stops the equip wait and the dig. "failed" is a dig the
 * server or Mineflayer refused or that `stop` cut: the loop yields a tick and looks again.
 */
async function digRoof(bot: Bot, roof: Roof, stop: AbortSignal): Promise<"dug" | "too_slow" | "refused" | "failed"> {
  if (foreignRegionAt(bot, roof.position) !== null || guardedBreak(bot, roof.position) !== null) return "refused";
  const tool = selectHarvestTool(bot, roof);
  if (!roofDigFits(bot, roof, tool?.type ?? null)) return "too_slow";
  let digging = false;
  const stopDigging = () => {
    if (digging) bot.stopDigging();
  };
  stop.addEventListener("abort", stopDigging, { once: true });
  try {
    if (tool && bot.heldItem?.name !== tool.name) await untilStopped(bot.equip(tool, "hand"), stop);
    stop.throwIfAborted();
    digging = true;
    await bot.dig(roof);
    return "dug";
  } catch {
    return "failed";
  } finally {
    digging = false;
    stop.removeEventListener("abort", stopDigging);
  }
}

/**
 * Whether the roof dig and the rise through it end before the body has drowned past half its health: the air left,
 * then one hit of drowning a second, for at most half the health (owner 2026-10-19, Q2; run 16 Yuki: a stone roof by
 * hand under water, about 190 s, was dug until she died). The dig time is the worst case for a body in water.
 */
export function roofDigFits(bot: Bot, roof: Roof, toolType: number | null): boolean {
  const digMs = longestBreakDurationMs(bot, roof.position, toolType);
  if (digMs === null) return false;
  const air = Math.max(0, airSupplyTicks(bot) ?? 0);
  const drowningHits = Math.floor(bot.health / 2 / DROWNING_DAMAGE);
  return nativeDigTicks(digMs) + SWIM_UP_TICKS <= air + drowningHits * DROWNING_DAMAGE_INTERVAL_TICKS;
}

/** `work`, or a rejection with `signal`'s reason as soon as it aborts; the listener goes either way. */
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  // Abandoned on a stop, `work` may still reject later: that rejection is no longer anyone's.
  work.catch(() => undefined);
  let onAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
