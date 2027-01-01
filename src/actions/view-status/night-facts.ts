// The night facts a connection keeps for the brain: how many sleepers the server needs to end a night, from its
// action-bar line `sleep.players_sleeping`, and how long the past nights were, from the bed window the clock samples show.
// The server's numbers as this connection heard them: a join or a leave forgets the count, and a night that began before
// the connection is not recorded.
import type { Bot } from "mineflayer";
import {
  BEDTIME_END_TICK,
  BEDTIME_START_TICK,
  DAY_LENGTH_TICKS,
  type DayPhase,
  dayPhase,
  ticksToMinutes,
} from "../../world/daylight.js";

/** The past nights kept, newest first. */
export const NIGHTS_KEPT = 3;
/** The server's action-bar line while players lie in beds: "{0}/{1} players sleeping"; the second argument is the number needed. */
const SLEEP_COUNT_KEY = "sleep.players_sleeping";
/** A server sends its time every 20 ticks: a sample shows the window's end at most this many ticks after it. Later than that, the clock jumped (a sleep's skip). */
const MAX_SAMPLE_LAG_TICKS = 40;
/** Minutes are shown to one decimal place. */
const MINUTE_DECIMALS = 10;

export interface NightFacts {
  /** Sleepers the server needs to end a night, from the last sleep line heard; absent until one is heard, and after a join or leave. */
  readonly sleepersNeeded?: number;
  /** Minutes from the first tick of the bed window to its end, for the past nights this connection saw both ends of; newest first. */
  readonly lastNightsMinutes: number[];
}

export interface NightFactsWatch {
  read(): NightFacts;
  dispose(): void;
}

/** The action-bar line as Mineflayer emits it: its translation key and the arguments the server filled in. */
interface ActionBarLine {
  readonly translate?: string;
  readonly with?: readonly unknown[];
}

const watches = new WeakMap<Bot, NightFactsWatch>();

/** The night facts of the bot's connection, or undefined when no watch was attached to it. */
export function nightFactsOf(bot: Bot): NightFacts | undefined {
  return watches.get(bot)?.read();
}

/** The second argument of a sleep line, as a whole number of at least 1; undefined for any other line. */
function sleepersNeededOf(line: ActionBarLine): number | undefined {
  if (line.translate !== SLEEP_COUNT_KEY) return undefined;
  const text = String(line.with?.[1] ?? "");
  if (!/^\d+$/u.test(text)) return undefined;
  const needed = Number(text);
  return needed >= 1 ? needed : undefined;
}

/**
 * The end of the bed window as the sample shows it: the ticks since the window's last tick, or 0 when the clock jumped
 * past it (a skipped night ends where the sleep's skip is seen).
 */
function windowEndLag(timeOfDay: number): number {
  const lag = (timeOfDay - BEDTIME_END_TICK + DAY_LENGTH_TICKS) % DAY_LENGTH_TICKS;
  return lag <= MAX_SAMPLE_LAG_TICKS ? lag : 0;
}

/**
 * The world age of the window's first tick, from a night sample: the sample's age less its lag past the first tick. Null
 * when the sample is further past it than a sample lags, which is a clock jump (a `time set`), not a window seen opening.
 */
function windowStartAt(age: number, timeOfDay: number): number | null {
  const lag = timeOfDay - BEDTIME_START_TICK;
  return lag <= MAX_SAMPLE_LAG_TICKS ? age - lag : null;
}

/** Start watching the bot's night facts on its connection; `dispose` stops it. */
export function watchNightFacts(bot: Bot): NightFactsWatch {
  let sleepersNeeded: number | undefined;
  const lastNights: number[] = [];
  // The phase as the samples last showed it, and the world age of the window's first tick: known only when the window
  // opened in a sample seen after a day sample (a connection that joined mid-night has no start and records nothing).
  // Before the first time packet the time of day is unknown (`time.js`): the phase is unknown too, and a night first seen then has no start.
  const firstTime = bot.time?.timeOfDay;
  let phase: DayPhase | null = typeof firstTime === "number" ? dayPhase(firstTime) : null;
  let openedAt: number | null = null;

  const recordNight = (endedAt: number): void => {
    if (openedAt === null) return;
    const ticks = endedAt - openedAt;
    if (ticks <= 0) return;
    const minutes = Math.round(ticksToMinutes(ticks) * MINUTE_DECIMALS) / MINUTE_DECIMALS;
    lastNights.unshift(minutes);
    lastNights.splice(NIGHTS_KEPT);
  };

  const onTime = (): void => {
    const { age, timeOfDay } = bot.time;
    const now = dayPhase(timeOfDay);
    if (now === phase) return;
    if (now === "night") {
      openedAt = phase === "day" ? windowStartAt(age, timeOfDay) : null;
    } else {
      recordNight(age - windowEndLag(timeOfDay));
      openedAt = null;
    }
    phase = now;
  };

  const onActionBar = (line: ActionBarLine): void => {
    const needed = sleepersNeededOf(line);
    if (needed !== undefined) sleepersNeeded = needed;
  };

  const forget = (): void => {
    sleepersNeeded = undefined;
  };

  bot.on("time", onTime);
  bot.on("actionBar", onActionBar);
  bot.on("playerJoined", forget);
  bot.on("playerLeft", forget);

  const watch: NightFactsWatch = {
    read: () => ({
      ...(sleepersNeeded === undefined ? {} : { sleepersNeeded }),
      lastNightsMinutes: [...lastNights],
    }),
    dispose: () => {
      bot.off("time", onTime);
      bot.off("actionBar", onActionBar);
      bot.off("playerJoined", forget);
      bot.off("playerLeft", forget);
      watches.delete(bot);
    },
  };
  watches.set(bot, watch);
  return watch;
}
