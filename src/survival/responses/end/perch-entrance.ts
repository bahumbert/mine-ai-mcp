// Observed supported surface entrances for the dragon's strafe sightline.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { WorldView } from "../../../navigation/index.js";
import { cloudExposure, type DragonCloud } from "../../../world/dragon-hazards.js";
import { standingCell } from "../../positioning/combat/geometry.js";

/** Selection and the owned route require the same standing clearance and breath predicate. */
export function perchEntranceIsClear(world: WorldView, cell: Vec3, clouds: readonly DragonCloud[]): boolean {
  return standingCell(world, cell) && clouds.every(cloud => cloudExposure(cloud, cell.offset(0.5, 0, 0.5)) === 0);
}

/** The first physical floor stops this column even when its standing cell is rejected. */
function perchColumnEntrance(bot: Bot, world: WorldView, floor: Vec3, pocketY: number, clouds: readonly DragonCloud[]): Vec3 | null {
  for (; floor.y > pocketY; floor.y--) {
    if (bot.blockAt(floor)?.boundingBox !== "block") continue;
    const cell = floor.offset(0, 1, 0);
    return perchEntranceIsClear(world, cell, clouds) ? cell : null;
  }
  return null;
}

/** Keep the nearest clear column top beside the existing pocket, without looking below a rejected surface. */
export function selectPerchEntrance(bot: Bot, world: WorldView, pocket: Vec3, clouds: readonly DragonCloud[]): Vec3 | null {
  const candidates: Vec3[] = [];
  // An excavated shaft has no surface at its centre; keep the original adjoining-lip search (T25bh, 2026-11-29).
  for (let x = pocket.x - 2; x <= pocket.x + 2; x++)
    for (let z = pocket.z - 2; z <= pocket.z + 2; z++) {
      const cell = perchColumnEntrance(bot, world, new Vec3(x, pocket.y + 16, z), pocket.y, clouds);
      if (cell) candidates.push(cell);
    }
  candidates.sort((a, b) => a.offset(0.5, 0, 0.5).distanceTo(bot.entity.position) - b.offset(0.5, 0, 0.5).distanceTo(bot.entity.position));
  return candidates[0] ?? null;
}
