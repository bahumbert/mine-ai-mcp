import { describeActivity, type Activity } from "./activities.ts";

/** One finished step's work: its activity, what it was for, when it ended, how long it took. */
export interface ActivityTime {
  /** The kind of work the body did (spec 2026-10-03): chopping, walking, placing. */
  readonly activity: Activity;
  /**
   * What the objective it belonged to was for (spec 2026-10-09-activity-draw): the walks and gathering of a house count
   * for building. Absent: the objective had no kind of work, or the record is from before purposes (it counts its own
   * activity).
   */
  readonly purpose?: Activity;
  /** ISO time the step ended. */
  readonly ended: string;
  readonly minutes: number;
}

export interface ActivityTotal {
  readonly activity: Activity;
  readonly minutes: number;
}

/**
 * The window the goal tier sees: what it did in its last hour of play, so older work drops out as it plays on. Play,
 * not the clock (spec 2026-10-04-activity-time-travel-terraforming): a restart carries on from where it left off.
 */
export const RECENT_MINUTES = 60;

/**
 * The records of the last `minutes` of play, oldest first: summed back from the newest; the oldest one kept is cut to
 * its part inside. Time between steps and offline is not play.
 */
export function lastOfPlay(records: readonly ActivityTime[], minutes = RECENT_MINUTES): ActivityTime[] {
  const kept: ActivityTime[] = [];
  let left = minutes;
  for (let index = records.length - 1; index >= 0 && left > 0; index -= 1) {
    const record = records[index]!;
    const part = Math.min(record.minutes, left);
    kept.unshift(part === record.minutes ? record : { ...record, minutes: part });
    left -= part;
  }
  return kept;
}

/**
 * Minutes per activity spent after `since` (epoch ms), most first: a step that started before `since` counts only its
 * part after it. Steps with no activity were never recorded.
 */
export function minutesByActivity(records: readonly ActivityTime[], since = Number.NEGATIVE_INFINITY): ActivityTotal[] {
  return minutesBy(records, since, (record) => record.activity);
}

/**
 * Like {@link minutesByActivity}, but by what the time was for: a record with no purpose counts its own activity. The
 * share of time trading took reads it (`relations/trading.ts`); the goal draw reads {@link minutesForDraw}.
 */
export function minutesByPurpose(records: readonly ActivityTime[], since = Number.NEGATIVE_INFINITY): ActivityTotal[] {
  return minutesBy(records, since, (record) => record.purpose ?? record.activity);
}

/**
 * The minutes the goal draw sees (spec 2026-12-16-l6-explore-enough D4, amending 2026-10-09-activity-draw): a minute
 * counts for the work done and for what it was for, once when they are the same. The walks and gathering of a house
 * count for building as well as for their own kind. A record with no purpose counts its activity only.
 */
export function minutesForDraw(records: readonly ActivityTime[]): ActivityTotal[] {
  const totals = new Map<Activity, number>();
  for (const record of records) {
    const counted = record.purpose !== undefined && record.purpose !== record.activity ? [record.activity, record.purpose] : [record.activity];
    for (const activity of counted) totals.set(activity, (totals.get(activity) ?? 0) + record.minutes);
  }
  return [...totals].map(([activity, minutes]) => ({ activity, minutes })).sort((a, b) => b.minutes - a.minutes);
}

function minutesBy(records: readonly ActivityTime[], since: number, key: (record: ActivityTime) => Activity): ActivityTotal[] {
  const totals = new Map<Activity, number>();
  for (const record of records) {
    const ended = Date.parse(record.ended);
    if (!Number.isFinite(ended) || ended <= since) continue;
    const minutes = Math.min(record.minutes, (ended - since) / 60_000);
    totals.set(key(record), (totals.get(key(record)) ?? 0) + minutes);
  }
  return [...totals].map(([activity, minutes]) => ({ activity, minutes })).sort((a, b) => b.minutes - a.minutes);
}

/** `25 min`, `under a minute`: the minutes as the time line of the goal prompt words them. */
export function describeMinutes(minutes: number): string {
  return minutes < 1 ? "under a minute" : `${Math.round(minutes)} min`;
}

/** `farming 25 min, building 10 min, exploring under a minute`; `nothing yet` when empty. */
export function describeTime(totals: readonly ActivityTotal[]): string {
  if (totals.length === 0) return "nothing yet";
  return totals.map(({ activity, minutes }) => `${describeActivity(activity)} ${describeMinutes(minutes)}`).join(", ");
}
