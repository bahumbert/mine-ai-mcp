import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import type { Bot } from "mineflayer";
import type { SleepResult } from "../../../src/actions/sleep/contract.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Server ticks a command this bot typed has to show on the client. */
const COMMAND_ANSWER_TICKS = 40;
/** The time of day the second call starts at: late in the night, so the dawn is near. */
const NIGHT_TIME = 22_400;

const requestSchema = z.strictObject({
  /** Offsets from where the bot stands, not arena coordinates. */
  moveBy: z.tuple([z.number().int(), z.number().int(), z.number().int()]),
});

function cellOf(bot: Bot): string {
  const { x, y, z } = bot.entity.position.floored();
  return `${x},${y},${z}`;
}

/** Type a server command and wait for what it changes to show; false when it never does. */
async function commandShows({ bot, signal }: ScenarioContext, command: string, shows: () => boolean): Promise<boolean> {
  bot.chat(command);
  await waitServerTicks(bot, COMMAND_ANSWER_TICKS, { until: shows, signal });
  return shows();
}

/** One `sleep` call, with the cell the bot stood in when it clicked a bed to sleep ("none": no night click). */
async function sleepNotingTheClick(context: ScenarioContext) {
  const { bot } = context;
  const click = bot.sleep;
  let clickedFrom = "none";
  bot.sleep = (bed) => {
    clickedFrom = cellOf(bot);
    return click.call(bot, bed);
  };
  try {
    const output = await context.call("sleep", {});
    return { output, clickedFrom };
  } finally {
    bot.sleep = click;
  }
}

/**
 * A bed `sleep` places by day, a move away from it, then a night `sleep` that has to walk back. It passes when the walk
 * fails as unreachable, or when the night ends in the morning with the bed taken back (spec 2026-12-07-l4b-shelter-bed D9).
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { moveBy: [dx, dy, dz] } = requestSchema.parse(context.scenario.params);
  const { bot } = context;
  const failed = (detail: string): ClientCompletion => ({ status: "failed", detail });

  const day = await context.call("sleep", {});
  if (day.result.status !== "succeeded" || (day.result as SleepResult).sleep?.placedBed !== true) {
    return failed(`precondition: the day sleep did not place the bed; ${day.summary}`);
  }
  const movedX = bot.entity.position.x + dx;
  if (!await commandShows(context, `/tp @s ~${dx} ~${dy} ~${dz}`, () => Math.abs(bot.entity.position.x - movedX) <= 0.5)) {
    return failed(`precondition: the teleport did not move the bot to x ${movedX}; it stands at ${cellOf(bot)}`);
  }
  if (!await commandShows(context, `/time set ${NIGHT_TIME}`, () => bot.time.timeOfDay >= NIGHT_TIME)) {
    return failed(`precondition: the time of day stayed ${bot.time.timeOfDay}`);
  }

  const movedTo = cellOf(bot);
  const startAge = bot.time.age;
  const { output, clickedFrom } = await sleepNotingTheClick(context);
  const result = output.result as SleepResult;
  const error = result.status === "succeeded" ? undefined : result.error;
  const takeBack = result.sleep?.bedTakeBack;
  const read = [
    `status=${result.status}`,
    `error=${JSON.stringify(error)}`,
    `observation=${JSON.stringify(result.sleep?.observation)}`,
    `morning=${String(result.sleep?.morning)}`,
    `outcome=${takeBack?.outcome ?? "none"}`,
    `detail=${JSON.stringify(takeBack?.detail)}`,
    `moved to ${movedTo}`,
    `clicked from ${clickedFrom}`,
    `returned at ${cellOf(bot)}`,
    `after ${bot.time.age - startAge} server ticks`,
  ].join(" ");
  context.log?.(read);
  const unreachable = result.status === "failed" && result.error.includes("[BED_UNREACHABLE]");
  const taken = result.status === "succeeded" && result.sleep.morning && takeBack?.outcome === "taken";
  return { status: unreachable || taken ? "succeeded" : "failed", detail: read };
}
