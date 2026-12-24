/**
 * A gravel column three blocks high over a standing body's head: case (a) with no action running, then a walk; case (b)
 * the column put while a walk back runs, once the body is in the end cell's column. Every gravel block update in the trace
 * is kept with its world age, read from `bot.time.age`, which the server sends in 20-tick packets: the intervals are coarse
 * (to about 20 ticks), not the exact landing count Task 2 needs (see the report's landing line).
 */
import { Vec3 } from "vec3";
import { z } from "zod";
import { arenaActionInput } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { createGameTimeQueries } from "../contract/subject.ts";
import { observeDeaths } from "./deaths.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Server ticks a placed column gets to show in the bot's copy of the world before the scene counts it as not placed. */
const PLACE_CHECK_TICKS = 20;
/** Server ticks the back walk may take to reach the drop point (about 10 s): the walk's own timeout is the real bound. */
const DROP_REACH_TICKS = 200;

const destinationSchema = z.strictObject({
  x: z.number(), y: z.number(), z: z.number(), range: z.number().int().nonnegative(), dig: z.literal(false), scaffold: z.literal(false),
});

export function buriedCoordinates({ arena, scenario }: Pick<ScenarioContext, "arena" | "scenario">) {
  const point = arenaPoint(arena);
  const params = z.strictObject({
    head: point,
    column: z.number().int().positive(),
    settleTicks: z.number().int().positive(),
    dropAtX: z.number(),
    walk: destinationSchema,
    back: destinationSchema,
    // A measuring run only: the head cell is cleared after each landing and the server's game time read at each one.
    measureLandings: z.number().int().positive().optional(),
  }).parse(scenario.params);
  return { ...params, walk: arenaActionInput(params.walk, arena), back: arenaActionInput(params.back, arena) };
}

/**
 * Each gravel block update of the trace, with the server's world age at that update; and, for the head cell, every block
 * update (a dig shows as air) at the head's height, in any column, and every dig start and end and health change, each
 * with its world age: the timeline of each covered head (case (a)'s and case (b)'s column).
 */
function traceGravel(bot: ScenarioContext["bot"], headCell: Vec3) {
  const updates: { cell: string; age: number }[] = [];
  const headEvents: string[] = [];
  const onUpdate = (_previous: unknown, next: { position: Vec3; name: string } | null) => {
    if (next?.name === "gravel") updates.push({ cell: next.position.toString(), age: bot.time.age });
    if (next && next.position.y === headCell.y) headEvents.push(`${bot.time.age} ${next.position.toString()} ${next.name}`);
  };
  let lastHealth = bot.health;
  const onHealth = () => {
    if (bot.health !== lastHealth) headEvents.push(`${bot.time.age} health ${bot.health}`);
    lastHealth = bot.health;
  };
  const onDigDone = (block: { position: Vec3; name: string }, outcome: string) => {
    if (block.position.y === headCell.y) headEvents.push(`${bot.time.age} dig ${outcome} ${block.position.toString()} ${block.name}`);
  };
  const onCompleted = (block: { position: Vec3; name: string }) => onDigDone(block, "end completed");
  const onAborted = (block: { position: Vec3; name: string }) => onDigDone(block, "end aborted");
  // The reflex's dig start: the bot's own `dig` is wrapped for the head cell only, and restored on dispose.
  const originalDig = bot.dig;
  // `dig` is overloaded (a look option, then a face), so its arguments pass through as they came.
  bot.dig = ((...args: unknown[]) => {
    const block = args[0] as { position: Vec3; name: string };
    if (block.position.y === headCell.y) headEvents.push(`${bot.time.age} dig start ${block.position.toString()} ${block.name}`);
    return (originalDig as (...all: unknown[]) => Promise<void>).apply(bot, args);
  }) as typeof bot.dig;
  bot.on("blockUpdate", onUpdate);
  bot.on("health", onHealth);
  bot.on("diggingCompleted", onCompleted);
  bot.on("diggingAborted", onAborted);
  return {
    updates,
    headEvents,
    [Symbol.dispose]: () => {
      bot.off("blockUpdate", onUpdate);
      bot.off("health", onHealth);
      bot.off("diggingCompleted", onCompleted);
      bot.off("diggingAborted", onAborted);
      bot.dig = originalDig;
    },
  };
}

/** Server ticks between successive gravel updates of one cell: a landing and the next one into the same cell. */
function intervalsByCell(updates: readonly { cell: string; age: number }[]) {
  const ages = new Map<string, number[]>();
  for (const { cell, age } of updates) ages.set(cell, [...(ages.get(cell) ?? []), age]);
  return Object.fromEntries([...ages].map(([cell, list]) => [cell, list.slice(1).map((age, index) => age - list[index]!)]));
}

/**
 * The measuring run (`measureLandings` in the scene's params): the bot is made unkillable, the column is put over the head, and
 * after each gravel update of the head cell the server's game time is read and the head cleared, so the column falls in again.
 * The intervals between the reads are the landing interval the reflex's free count is taken from (Task 2, the constant's comment).
 */
async function measureHeadLandings(context: ScenarioContext, headCell: Vec3, column: number, count: number): ReturnType<ScenarioRun> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const gameTime = createGameTimeQueries(bot);
  const reads: Promise<number>[] = [];
  const onUpdate = (_previous: unknown, next: { position: Vec3; name: string } | null) => {
    if (next?.name === "gravel" && next.position.equals(headCell) && reads.length < count) reads.push(gameTime.ask());
  };
  bot.on("blockUpdate", onUpdate);
  try {
    bot.chat("/effect give @s minecraft:resistance 300 255 true");
    bot.chat(`/fill ${headCell.x} ${headCell.y} ${headCell.z} ${headCell.x} ${headCell.y + column - 1} ${headCell.z} minecraft:gravel`);
    for (let landing = 0; landing < count; landing++) {
      await waitServerTicks(bot, 20, { signal, until: () => reads.length > landing });
      await reads[landing];
      bot.chat(`/setblock ${headCell.x} ${headCell.y} ${headCell.z} minecraft:air`);
    }
    const ticks = await Promise.all(reads);
    const intervals = ticks.slice(1).map((tick, index) => tick - ticks[index]!);
    const detail = JSON.stringify({ measure: "landings", gameTime: ticks, intervals, head: headCell.toString() });
    context.log?.(`BURIED_IN_GRAVEL ${detail}`);
    return { status: "succeeded" as const, detail };
  } finally {
    bot.off("blockUpdate", onUpdate);
  }
}

export const run: ScenarioRun = async context => {
  const { bot } = context;
  const { head, column, settleTicks, dropAtX, walk, back, measureLandings } = buriedCoordinates(context);
  const headCell = new Vec3(...head);
  if (measureLandings !== undefined) return measureHeadLandings(context, headCell, column, measureLandings);
  const death = new AbortController();
  const onDeath = () => death.abort(new Error("the bot died"));
  bot.on("death", onDeath);
  const observed = observeDeaths(bot);
  using trace = traceGravel(bot, headCell);
  const signal = AbortSignal.any([death.signal, ...(context.signal ? [context.signal] : [])]);
  const placeColumn = (cell: Vec3) =>
    bot.chat(`/fill ${cell.x} ${cell.y} ${cell.z} ${cell.x} ${cell.y + column - 1} ${cell.z} minecraft:gravel`);
  // The back walk is aborted and awaited on any exit, so a throw in case (b) never leaves it running into the next step.
  const walkStop = new AbortController();
  const walkSignal = AbortSignal.any([signal, walkStop.signal]);
  let walkingB: Promise<Awaited<ReturnType<typeof context.call>>> | undefined;
  try {
    // Case (a): the column is put over the head with no action running; the walk starts only after the settle.
    placeColumn(headCell);
    const placedA = await waitServerTicks(bot, PLACE_CHECK_TICKS, { signal, until: () => bot.blockAt(headCell)?.name === "gravel" });
    if (bot.blockAt(headCell)?.name !== "gravel")
      throw new Error(`The gravel column was not placed at ${headCell} (${placedA}): the actor needs op for /fill.`);
    const settleA = await waitServerTicks(bot, settleTicks, { signal });
    signal.throwIfAborted();
    const walkA = await context.call("navigate", walk, { signal });
    // Case (b): the walk back runs; the column is put over the body's head once it stands in the end cell's column.
    const walkState = { ended: false };
    walkingB = context.call("navigate", back, { signal: walkSignal }).finally(() => { walkState.ended = true; });
    walkingB.catch(() => undefined); // a rejection is read at the await below; this keeps it from counting as unhandled
    const reachedDrop = await waitServerTicks(bot, DROP_REACH_TICKS, {
      signal, until: () => walkState.ended || bot.entity.position.x <= dropAtX,
    });
    if (reachedDrop !== "until" || bot.entity.position.x > dropAtX) {
      const backEnd = await walkingB.then(
        (outcome) => `${outcome.result.status} ${outcome.summary}`,
        (error: unknown) => `rejected ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new Error(`The back walk ended (${reachedDrop}) at x ${bot.entity.position.x.toFixed(2)} before the drop point x ${dropAtX}: the column could not be put on the body. Back walk: ${backEnd}`);
    }
    const dropCell = new Vec3(Math.floor(bot.entity.position.x), Math.floor(bot.entity.position.y) + 1, Math.floor(bot.entity.position.z));
    placeColumn(dropCell);
    const landedB = await waitServerTicks(bot, PLACE_CHECK_TICKS, { signal, until: () => bot.blockAt(dropCell)?.name === "gravel" });
    if (bot.blockAt(dropCell)?.name !== "gravel")
      throw new Error(`The column missed the body: not placed at ${dropCell} (${landedB}).`);
    const walkB = await walkingB;
    const settledB = await waitServerTicks(bot, settleTicks, { signal });
    const detail = JSON.stringify({
      clock: "bot.time.age, cached on 20-tick packets: intervals are coarse", head, column, settleA, reachedDrop, dropAtX,
      dropCell: dropCell.toString(), settledB, health: bot.health, dead: observed.deaths.length,
      walkA: { status: walkA.result.status, summary: walkA.summary }, walkB: { status: walkB.result.status, summary: walkB.summary },
      gravelUpdates: trace.updates, intervals: intervalsByCell(trace.updates), headEvents: trace.headEvents,
    });
    context.log?.(`BURIED_IN_GRAVEL ${detail}`);
    const passed = walkA.result.status === "succeeded" && walkB.result.status === "succeeded" && bot.health > 0;
    return { status: passed ? "succeeded" as const : "failed" as const, detail };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const detail = JSON.stringify({ stopped: reason, head, column, dead: observed.deaths.length, health: bot.health,
      gravelUpdates: trace.updates, intervals: intervalsByCell(trace.updates), headEvents: trace.headEvents });
    context.log?.(`BURIED_IN_GRAVEL ${detail}`);
    return { status: "failed" as const, detail: `buried-in-gravel stopped: ${reason}; ${detail}` };
  } finally {
    walkStop.abort();
    if (walkingB) await Promise.allSettled([walkingB]);
    bot.off("death", onDeath);
    observed.dispose();
  }
};
