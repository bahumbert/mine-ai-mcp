/**
 * The zone watch (collaboration S1c, spec D2, D5-D7): runs the zone pass (`world/zone-plots.ts`) and writes what it
 * answers to the bot's own store, so every refusal of a protected row holds on a signed land's plots. Passive: no action,
 * no body claim. A pass runs on a body tick after a sign scan, and every ZONE_RESCAN_TICKS of world age while a plot the
 * bot knows is within ZONE_REACH (a farm may be tilled while it stands still). One pass at a time; a dispose or a
 * dimension change stops its further writes.
 */
import type { Bot } from "mineflayer";
import type { ProtectedRegionStore } from "../bot-data/protected-regions.js";
import type { SignMemory } from "../bot-data/sign-claims.js";
import { monotonicNow } from "../utils/index.js";
import { sameOwner } from "../world/plots.js";
import type { BlockCorner } from "../world/protected-regions.js";
import { ZONE_REACH } from "../world/zone-plot.js";
import { zonePass, type ZonePassResult } from "../world/zone-plots.js";
import { onBodyTick } from "./body-ticks.js";
import { errorText, oncePerMinute } from "./sign-watch.js";

/** World ticks between two passes of a bot that stands near a known plot: ten seconds of a server on time. */
export const ZONE_RESCAN_TICKS = 200;
/** A pass that computes longer than this, in real time, is logged (at most once a minute). */
export const ZONE_SLOW_MS = 20;

export type ZoneWatch = Disposable & {
  /** Run a pass now, after the one that runs if any; its failure is logged, never thrown. */
  passNow(): Promise<void>;
  /** The sign watch scanned: a pass is due at the next body tick. */
  signsScanned(): void;
};

interface Zone {
  readonly bot: Bot;
  readonly store: ProtectedRegionStore;
  readonly signs: SignMemory;
}

/** Whether there is anything to find or to keep in this dimension: another's claim, or a seen row. */
function hasZone({ bot, store, signs }: Zone, dimension: string): boolean {
  return signs.claims().some((claim) => claim.dimension === dimension && !sameOwner(claim.owner, bot.username))
    || store.list().some((row) => row.dimension === dimension && row.seen === true);
}

/** Whether a claimed door, or the middle of a stored plot or seen box, lies within ZONE_REACH of the feet. */
function isPlotInReach({ bot, store, signs }: Zone): boolean {
  const feet = bot.entity.position.floored();
  const dimension = bot.game.dimension;
  const near = (cell: BlockCorner | null | undefined): boolean => cell != null && Math.hypot(cell.x - feet.x, cell.z - feet.z) <= ZONE_REACH;
  return signs.claims().some((claim) => claim.dimension === dimension && near(claim.door))
    || store.list().some((row) => row.dimension === dimension && near(row.plot?.centre ?? row.door));
}

/** Write a pass's answer in its order: drops, village flags, adds. A refused add is skipped. */
async function writeZone(store: ProtectedRegionStore, { drop, village, add }: ZonePassResult, stopped: () => boolean): Promise<void> {
  const writes = [
    ...drop.map((regionId) => () => store.removeSeen(regionId)),
    ...village.map((flag) => () => store.setSeenVillage(flag.regionId, flag.village)),
    ...add.map((row) => () => ("kind" in row ? store.protectPlot(row) : store.protect(row))),
  ];
  for (const write of writes) {
    if (stopped()) return;
    await write();
  }
}

/** What a pass takes of its watch: the monotonic clock, whether the watch is disposed, and the slow-pass log. */
interface PassWatch {
  readonly clock: { now(): number };
  disposed(): boolean;
  slow(ms: number, result: ZonePassResult): void;
}

/**
 * One pass: read what the bot holds, run the zone pass over it and write its answer. It writes nothing once the watch is
 * disposed or the bot changed dimension, and reads no store with no zone to find or keep.
 */
async function runZonePass(zone: Zone, { clock, disposed, slow }: PassWatch): Promise<void> {
  const { bot, store, signs } = zone;
  const dimension = bot.game.dimension;
  const stopped = () => disposed() || bot.game.dimension !== dimension;
  await signs.settled();
  // A memory never loaded holds no sign: a pass would drop every seen row.
  if (stopped() || !bot.entity || !signs.loaded || !hasZone(zone, dimension)) return;
  const released = await store.released();
  if (stopped()) return;
  const started = clock.now();
  const result = zonePass(bot, {
    self: bot.username, regions: store.list(), claims: signs.claims(), released,
    signs: signs.signsNear(dimension, bot.entity.position, Infinity, Infinity),
  });
  const ms = clock.now() - started;
  if (ms > ZONE_SLOW_MS) slow(ms, result);
  await writeZone(store, result, stopped);
}

/** Watch the zones around `bot` and store them; the sign watch tells it of each scan (`signsScanned`). */
export function attachZoneWatch(
  bot: Bot,
  store: ProtectedRegionStore,
  signs: SignMemory,
  clock: { now(): number } = { now: monotonicNow },
  log: (line: string) => void = (line) => console.warn(line),
): ZoneWatch {
  const zone: Zone = { bot, store, signs };
  const slowLogDue = oncePerMinute();
  const failureLogDue = oncePerMinute();
  let disposed = false;
  let scanned = false;
  let lastAge: number | null = null;
  let running: Promise<void> | null = null;

  const watch: PassWatch = {
    clock,
    disposed: () => disposed,
    slow: (ms, { add, drop }) => {
      if (!slowLogDue(clock.now())) return;
      log(`[zone-watch] pass took ${Math.round(ms)} ms (${store.list().length} rows stored, ${add.length} to add, ${drop.length} to drop)`);
    },
  };

  const passNow = (): Promise<void> => {
    if (running !== null) return running.then(passNow);
    if (disposed) return Promise.resolve();
    scanned = false;
    lastAge = bot.time?.age ?? null;
    running = runZonePass(zone, watch)
      .catch((error: unknown) => {
        if (!disposed && failureLogDue(clock.now())) log(`[zone-watch] pass failed: ${errorText(error)}`);
      })
      .finally(() => { running = null; });
    return running;
  };

  const due = (): boolean => {
    if (scanned) return true;
    const age = bot.time?.age;
    if (typeof age !== "number" || !bot.entity) return false;
    if (lastAge !== null && age >= lastAge && age - lastAge < ZONE_RESCAN_TICKS) return false;
    return isPlotInReach(zone);
  };
  const stopTicks = onBodyTick(bot, () => {
    if (running === null && due()) void passNow();
  });

  return {
    passNow,
    signsScanned: () => { scanned = true; },
    [Symbol.dispose]: () => {
      disposed = true;
      stopTicks();
    },
  };
}
