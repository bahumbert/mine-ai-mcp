// Observed surface entrances beside the prepared passage, for the strafing dragon's sightline.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { WorldView } from "../../../navigation/index.js";
import { cloudExposure, type DragonCloud } from "../../../world/dragon-hazards.js";
import { observedEyeHeight } from "../../../world/block-visibility.js";
import { clearPlannedRay, standingCell } from "../../positioning/combat/geometry.js";

/** Loaded support, body and head room, and no breath at the standing centre the route itself judges. */
export function perchEntranceIsClear(world: WorldView, cell: Vec3, clouds: readonly DragonCloud[]): boolean {
  return standingCell(world, cell) && clouds.every(cloud => cloudExposure(cloud, cell.offset(0.5, 0, 0.5)) === 0);
}

/** A column offers only its highest block's top: a rejected surface never sends the search underground. */
function columnEntrance(bot: Bot, world: WorldView, top: Vec3, pocketY: number, clouds: readonly DragonCloud[]): Vec3 | null {
  for (let y = top.y; y > pocketY; y--) {
    if (bot.blockAt(new Vec3(top.x, y, top.z))?.boundingBox !== "block") continue;
    const cell = new Vec3(top.x, y + 1, top.z);
    return perchEntranceIsClear(world, cell, clouds) ? cell : null;
  }
  return null;
}

/** Prefer a local column top, then the occupied surface with positive visibility; null without safe evidence. */
export function selectPerchEntrance(bot: Bot, world: WorldView, pocket: Vec3, clouds: readonly DragonCloud[], sightlineTarget?: Vec3): Vec3 | null {
  const candidates: Vec3[] = [];
  // Preparation can leave an open vertical shaft. Its centre no longer has a surface block, so the adjoining lip
  // is searched too, instead of accepting the underground pocket as its own entrance.
  for (let x = pocket.x - 2; x <= pocket.x + 2; x++)
    for (let z = pocket.z - 2; z <= pocket.z + 2; z++) {
      const cell = columnEntrance(bot, world, new Vec3(x, pocket.y + 16, z), pocket.y, clouds);
      if (cell) candidates.push(cell);
    }
  const distance = (cell: Vec3) => cell.offset(0.5, 0, 0.5).distanceTo(bot.entity.position);
  // The stable sort keeps the x then z scan order between equally near cells.
  candidates.sort((a, b) => distance(a) - distance(b));
  return candidates[0] ?? (sightlineTarget ? currentSurfaceEntrance(bot, world, pocket, clouds, sightlineTarget) : null);
}

/** Admit only the occupied surface, with the inherited column bounds and a loaded ray to the selected dragon. */
function currentSurfaceEntrance(bot: Bot, world: WorldView, pocket: Vec3, clouds: readonly DragonCloud[], target: Vec3): Vec3 | null {
  const feet = bot.entity.position.floored();
  if (!bot.entity.onGround || feet.y <= pocket.y || !perchEntranceIsClear(world, feet, clouds)) return null;
  const surface = columnEntrance(bot, world, new Vec3(feet.x, pocket.y + 16, feet.z), pocket.y, clouds);
  if (!surface?.equals(feet)) return null;
  const eye = feet.offset(0.5, observedEyeHeight(bot.entity), 0.5);
  return clearPlannedRay(world, [], eye, target) ? feet : null;
}
