import type {SqlBotData, SqlBotDataRow} from './sql-bot-data.js';
import { deathPileCheckedPayloadSchema, playerDeathPayloadSchema, type HostileGroup } from './event-log.js';
import { readDeathRowsOp, type DeathRows } from './operations/deaths.js';
import type { z } from 'zod';
import type { Position3 } from '../utils/geometry.js';

/** The hostile mobs the game shows around a death's place now; null when that place is not loaded or not in this dimension. */
export type HostilesNow = (dimension: string, position: Position3) => HostileGroup[] | null;

/** Two dimension names are one dimension when they differ only by the `minecraft:` namespace. */
export function sameDimension(left: string, right: string): boolean {
  return left.replace(/^minecraft:/u, '') === right.replace(/^minecraft:/u, '');
}

export type RecentDeath = z.infer<typeof playerDeathPayloadSchema> & { readonly observedAt: string };

/** Read the newest valid death events, including old payloads. */
export async function readRecentDeaths(data: SqlBotData, botId: string, limit = 8): Promise<RecentDeath[]> {
  if (limit <= 0) return [];
  const rows = await data.run(readDeathRowsOp, { botId });
  return parseRecentDeaths(rows.deaths, limit);
}

/** Parse the death event rows, newest first, skipping corrupt or invalid ones, up to `limit` deaths. */
function parseRecentDeaths(rows: readonly SqlBotDataRow[], limit: number): RecentDeath[] {
  const deaths: RecentDeath[] = [];
  for (const row of rows) {
    try {
      const parsed = playerDeathPayloadSchema.safeParse(JSON.parse(String(row.payload_json)));
      if (parsed.success) deaths.push({ ...parsed.data, observedAt: String(row.observed_at) });
    } catch { /* A corrupt historical row must not hide valid deaths. */ }
    if (deaths.length >= limit) break;
  }
  return deaths;
}

/** Project durable death events into status facts using the current server age. */
export function deathStatus(death: RecentDeath, now: number | null | undefined) {
  const age = typeof now === 'number' && Number.isSafeInteger(now) && now >= 0 && death.worldAge !== undefined
    ? now - death.worldAge : -1;
  const round = (n: number) => Math.round(n * 100) / 100;
  return { dimension: death.dimension, position: { x: round(death.position.x), y: round(death.position.y), z: round(death.position.z) },
    cause: death.cause, observedAt: death.observedAt, worldTicksAgo: age >= 0 ? age : null,
    ...(death.context?.carried !== undefined && { carried: death.context.carried }),
    ...(death.context?.place !== undefined && { place: death.context.place }) };
}

/**
 * Read the legacy last-death row and attach details only from its matching event; `hostilesNow` only when `around` is
 * given. The three row sets come from one bot-data operation (`readDeathRowsOp`), so the read is one store round trip.
 */
export async function readDeathStatus(data: SqlBotData, botId: string, now: number | null | undefined, around?: HostilesNow) {
  const rows = await data.run(readDeathRowsOp, { botId });
  return deathStatusFromRows(rows, now, around);
}

/** Project the three row sets of a death read into the status facts; a pure function of the rows. */
export function deathStatusFromRows(rows: DeathRows, now: number | null | undefined, around?: HostilesNow) {
  const last = parseLastDeath(rows.last);
  const events = parseRecentDeaths(rows.deaths, 8);
  const checkedDeaths = parseCheckedDeathTimes(rows.checked);
  const recentDeaths = events.map((death) => withHostilesNow(withPileChecked(deathStatus(death, now), checkedDeaths), around));
  const newest = events[0];
  const matches = last && newest && last.observedAt === newest.observedAt && last.dimension === newest.dimension
    && last.cause === newest.cause && last.position.x === newest.position.x && last.position.y === newest.position.y
    && last.position.z === newest.position.z;
  const projected = matches ? recentDeaths[0] : undefined;
  const lastDeath = projected ?? (last ? withHostilesNow(withPileChecked(deathStatus(last, now), checkedDeaths), around) : null);
  return { lastDeath, recentDeaths };
}

/** A death with the hostile mobs the game shows around its place now (`hostilesNow`), when a reader is given. */
function withHostilesNow<T extends { readonly dimension: string; readonly position: Position3 }>(
  death: T,
  around: HostilesNow | undefined,
): T & { readonly hostilesNow?: HostileGroup[] | null } {
  return around ? { ...death, hostilesNow: around(death.dimension, death.position) } : death;
}

/** The `observedAt` of each death whose site a recovery visit checked (`death_pile_checked`, spec D2). */
function parseCheckedDeathTimes(rows: readonly SqlBotDataRow[]): ReadonlySet<string> {
  const checked = new Set<string>();
  for (const row of rows) {
    try {
      const parsed = deathPileCheckedPayloadSchema.safeParse(JSON.parse(String(row.payload_json)));
      if (parsed.success) checked.add(parsed.data.deathObservedAt);
    } catch { /* A corrupt historical row must not hide the other visits. */ }
  }
  return checked;
}

/** Mark a death `pileChecked` only when a visit checked it; an unchecked death omits the field. */
function withPileChecked<T extends { readonly observedAt: string }>(
  death: T,
  checkedDeaths: ReadonlySet<string>,
): T & { readonly pileChecked?: true } {
  return checkedDeaths.has(death.observedAt) ? { ...death, pileChecked: true as const } : death;
}

export interface LastDeath {
  readonly botId: string;
  readonly dimension: string;
  readonly position: {readonly x: number; readonly y: number; readonly z: number};
  readonly observedAt: string;
  readonly cause: string|null;
}

/** Parse the legacy last-death row (`bot_last_death`, read by `readDeathRowsOp`); null when there is none. */
export function parseLastDeath(row: SqlBotDataRow | undefined): LastDeath|null {
  return row ? {
    botId: String(row.bot_id),
    dimension: String(row.dimension),
    position: {x: Number(row.x), y: Number(row.y), z: Number(row.z)},
    observedAt: String(row.observed_at),
    cause: row.cause === null ? null : String(row.cause),
  } :
               null;
}
