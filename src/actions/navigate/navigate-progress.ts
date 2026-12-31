/**
 * The progress a resumable `navigate` leg reports, and whether its body is there now. Moved out of `navigate.ts` by plan
 * 2026-12-26-l7-find-words-a2 Task 11 (that file stays under its line budget). Both read the arrival test of the leg's goal:
 * the destination's feet cell within range, or for an `any_height` leg the column test of `arrivesAtAnyHeight`, and the
 * remaining distance of such a leg is horizontal (x and z only).
 */
import { canOccupyWater } from "../../navigation/index.js";
import { navigationFeet } from "../../navigation/world/block-geometry.js";
import type { ObserveRequest } from "../../session/request.js";
import { asVec3 } from "../../utils/index.js";
import { caveReader } from "../../world/cave.js";
import type { NavigateLeg } from "./navigate.js";
import { arrivesAtAnyHeight } from "./open-floor.js";

/** The distance the leg has still to go: to its destination, or across x and z alone for an `any_height` leg; null when unknown. */
function remainingDistance(leg: NavigateLeg): number | null {
  const { bot, request, startDimension } = leg;
  if (bot.game.dimension !== startDimension) return null;
  if (leg.anyHeight) return Math.hypot(bot.entity.position.x - request.x, bot.entity.position.z - request.z);
  return leg.destination ? bot.entity.position.distanceTo(asVec3(leg.destination)) : null;
}

/** The progress a resumable navigate reports: its baseline, its current destination and whether it is there. */
export function observeNavigateProgress(leg: NavigateLeg, observe: ObserveRequest): void {
  const { bot, request, start, startDimension } = leg;
  observe(() => {
    const distance = remainingDistance(leg);
    const arrived = arrivedAt(leg);
    return {
      baseline: { dimension: startDimension, position: { ...start } },
      objective: distance === null ? null : { remaining: distance, tolerance: Math.max(1, request.range) },
      goalMet: arrived,
      checkpoint: {
        destination: leg.destination,
        remainingDistance: distance,
        dimension: bot.game.dimension,
        positionedDimension: startDimension,
        died: false,
        portal: null,
      },
      completion: {
        kind: "current",
        observed: arrived,
        owes: "Current destination distance and supported footing or admitted water.",
      },
    };
  });
}

/** Whether the leg's body stands at its arrival now: in the start dimension, on footing or admitted water, and within range of its destination (or the column test of an `any_height` leg). */
export function arrivedAt(leg: NavigateLeg): boolean {
  const { bot, request, startDimension } = leg;
  const feet = navigationFeet(bot.entity.position, bot.entity.onGround);
  if (bot.game.dimension !== startDimension || !(bot.entity.onGround || canOccupyWater(bot, feet))) return false;
  if (leg.anyHeight) return arrivesAtAnyHeight(bot, caveReader(bot), request, asVec3(feet));
  return leg.destination !== null && asVec3(feet).distanceTo(asVec3(leg.destination)) <= request.range;
}
