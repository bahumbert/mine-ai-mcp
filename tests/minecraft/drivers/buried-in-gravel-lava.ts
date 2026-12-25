/**
 * A gravel column over a standing body's head with lava on top of it, walled in by dirt: nothing is called, the breath
 * reflex has to dig a side way out and step there. Passes when the body left the column with the head block still gravel
 * and is alive after the lava would have come down; the detail lists each block dug, for the report.
 */
import { Vec3 } from "vec3";
import { z } from "zod";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { observeDeaths } from "./deaths.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Server ticks the placed column and lava get to show in the bot's copy of the world. */
const PLACE_CHECK_TICKS = 20;

/** The scene's params with the head cell moved into the lane; the column and lava commands are built from it. */
export function lavaColumnParams({ arena, scenario }: Pick<ScenarioContext, "arena" | "scenario">) {
  return z.strictObject({
    head: arenaPoint(arena),
    freedWithinTicks: z.number().int().positive(),
    settleTicks: z.number().int().positive(),
  }).parse(scenario.params);
}

export const run: ScenarioRun = async context => {
  const { bot } = context;
  const { head, freedWithinTicks, settleTicks } = lavaColumnParams(context);
  const headCell = new Vec3(...head);
  const signal = context.signal ?? new AbortController().signal;
  const dug: string[] = [];
  const onDug = (block: { position: Vec3; name: string }) => void dug.push(`${block.name} ${block.position}`);
  const observed = observeDeaths(bot);
  bot.on("diggingCompleted", onDug);
  try {
    const feet = headCell.offset(0, -1, 0);
    const over = headCell.offset(0, 1, 0);
    const lava = headCell.offset(0, 2, 0);
    bot.chat(`/fill ${feet.x} ${feet.y} ${feet.z} ${over.x} ${over.y} ${over.z} minecraft:gravel`);
    bot.chat(`/setblock ${lava.x} ${lava.y} ${lava.z} minecraft:lava`);
    const inColumn = () => Math.floor(bot.entity.position.x) === headCell.x && Math.floor(bot.entity.position.z) === headCell.z;
    const placed = () => bot.blockAt(headCell)?.name === "gravel" && bot.blockAt(lava)?.name === "lava";
    // The reflex may be on its way out before the copy of the world is read: a body that left counts as placed.
    await waitServerTicks(bot, PLACE_CHECK_TICKS, { signal, until: () => placed() || !inColumn() });
    if (!placed() && inColumn()) throw new Error(`The column and lava were not placed at ${headCell}: the actor needs op for /fill.`);
    const left = await waitServerTicks(bot, freedWithinTicks, { signal, until: () => !inColumn() });
    await waitServerTicks(bot, settleTicks, { signal });
    const detail = JSON.stringify({
      left, health: bot.health, dead: observed.deaths.length, position: bot.entity.position.toString(),
      head: bot.blockAt(headCell)?.name, over: bot.blockAt(over)?.name, dug,
    });
    context.log?.(`BURIED_IN_GRAVEL_LAVA ${detail}`);
    const passed = !inColumn() && bot.blockAt(headCell)?.name === "gravel" && observed.deaths.length === 0;
    return { status: passed ? "succeeded" as const : "failed" as const, detail };
  } finally {
    bot.off("diggingCompleted", onDug);
    observed.dispose();
  }
};
