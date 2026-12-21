// How a known farm shows to the models and whether a position reading is near it: moved out of `agent-memory.ts`, which is held under 600 lines.
import { describeTend, describeStage, GROWTH_REACH } from "../farming/growth.ts";
import type { KnownPlace } from "../mind.ts";
import type { KnownFarm } from "../memory.ts";
import { minutesAgo } from "../minutes-ago.ts";
import type { Position } from "../runtime-client.ts";

/** A position reading and the per-farm intervals since its last tend; never persisted across a restart. */
export interface FarmReading { readonly position: Position; readonly dimension: string; readonly at: number }

/** Growth reach is horizontal from the middle of the farm's chunk, including negative coordinates (T1 facts). */
export function isNearFarm(farm: KnownFarm, reading: FarmReading): boolean {
  const x = Math.floor(farm.centre.x / 16) * 16 + 8;
  const z = Math.floor(farm.centre.z / 16) * 16 + 8;
  return farm.dimension === reading.dimension && Math.hypot(reading.position.x - x, reading.position.z - z) <= GROWTH_REACH;
}

/** A known farm's observed state at its last tend and, for old notes, how to tend it again. */
export function farmPlace(farm: KnownFarm, at: number, explainDry: boolean): KnownPlace {
  const growth = describeStage(farm.state);
  const since = Math.max(0, Math.round((at - Date.parse(farm.tendedAt)) / 60_000));
  const dry = (farm.state.dry ?? 0) > 0 ? `; ${farm.state.dry} dry farmland${explainDry ? " (grows slower; water within 4 blocks hydrates it)" : ""}` : "";
  const counts = `${farm.state.planted} planted, ${farm.state.ripe} ripe, ${farm.state.empty} empty`;
  const detail = farm.state.stage === undefined
    ? `${counts}${growth === "" ? "" : `, ${growth}`} when you last tended it, ${minutesAgo(farm.tendedAt)}`
    : `${farm.state.planted} planted/${farm.state.ripe} ripe/${farm.state.empty} empty; ${describeTend(farm, since)}${dry}`;
  // Modern farms omit the repeated action guide: the work tier's farm skill already states it (master 2026-11-09).
  const action = farm.state.stage === undefined ? "; farming it again harvests what is ripe and replants it" : "";
  return {
    name: `your ${farm.crop} farm`,
    detail: `${farm.size}x${farm.size} around ${farm.centre.x} ${farm.centre.y} ${farm.centre.z}; ${detail}${action}`,
  };
}
