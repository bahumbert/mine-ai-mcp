/** Distances and rounding the status report shares: a point's distance from the bot, and the digits the report prints. */
import type { Position3 } from "../../utils/index.js";

export function distanceBetween(origin: Position3, target: Position3): number {
  return round(Math.hypot(target.x - origin.x, target.y - origin.y, target.z - origin.z), 1);
}

export function roundedPosition(position: Position3): Position3 {
  return { x: round(position.x, 2), y: round(position.y, 2), z: round(position.z, 2) };
}

export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
