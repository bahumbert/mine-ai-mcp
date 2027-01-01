// The one warning before a walk or a build into a place this bot was hurt or died at (spec 2027-01-01-p5-orders D6).
import type { Step } from "../actions.ts";
import { dangerAt, dangerClause, type Danger } from "../danger-places.ts";
import type { HomeRecord } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";

/** A hurt this long after the telling is news; a death is news at once. */
const HURT_RETOLD_MS = 30 * 60_000;

/** An area the bot was already warned about: the destination told, the record's reach and the wall time of the telling. */
export interface ToldDanger {
  readonly x: number;
  readonly z: number;
  readonly reach: number;
  readonly at: number;
}

/** Where a step takes the bot; a walk is not held from inside the danger, a build is. */
interface Destination {
  readonly x: number;
  readonly z: number;
  readonly dimension: string;
  readonly walk: boolean;
}

function atHome(home: HomeRecord | null, walk: boolean): Destination | null {
  return home === null ? null : { x: home.door.x, z: home.door.z, dimension: home.dimension, walk };
}

/** The place a step goes to or builds at, null for a step with none of its own. */
function destinationOf(step: Step, snapshot: BotSnapshot, home: HomeRecord | null): Destination | null {
  const { dimension, position } = snapshot;
  switch (step.skill) {
    case "go_to": return { x: step.x, z: step.z, dimension, walk: true };
    case "sleep": return step.home === true ? atHome(home, true) : null;
    case "store_items": return step.to === "warehouse" ? null : atHome(home, true);
    case "improve_house": return atHome(home, false);
    case "build": return step.x !== undefined && step.z !== undefined
      ? { x: step.x, z: step.z, dimension, walk: false }
      : { x: Math.floor(position.x), z: Math.floor(position.z), dimension, walk: false };
    default: return null;
  }
}

/** Whether a record speaks for `place` that is news since the telling at `toldAt`. */
function newsSince(dangers: readonly Danger[], place: Destination, toldAt: number, nowMs: number): boolean {
  return dangers.some((danger) => Date.parse(danger.at) > toldAt + (danger.died ? 0 : HURT_RETOLD_MS)
    && dangerAt([danger], place, place.dimension, nowMs) !== undefined);
}

/**
 * The words that answer `step` instead of running it: it goes into a place where this bot was hurt or died and was not
 * told yet; null when it runs. The telling is kept in `told`, so the same step sent again starts.
 */
export function dangerHold(step: Step, snapshot: BotSnapshot, home: HomeRecord | null, told: ToldDanger[], nowMs: number): string | null {
  const place = destinationOf(step, snapshot, home);
  if (place === null) return null;
  const dangers = snapshot.dangers ?? [];
  const danger = dangerAt(dangers, place, place.dimension, nowMs);
  if (danger === undefined) return null;
  if (place.walk && dangerAt([danger], snapshot.position, snapshot.dimension, nowMs) !== undefined) return null;
  const known = told.findLastIndex((area) => (area.x - place.x) ** 2 + (area.z - place.z) ** 2 <= area.reach ** 2);
  if (known >= 0) {
    if (!newsSince(dangers, place, told[known]!.at, nowMs)) return null;
    told.splice(known, 1);
  }
  told.push({ x: place.x, z: place.z, reach: danger.reach, at: nowMs });
  return `not started: at ${place.x} ${place.z}${dangerClause(dangers, place, place.dimension, nowMs)}; this step sent again starts`;
}
