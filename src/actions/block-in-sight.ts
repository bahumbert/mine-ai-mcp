/**
 * Walking a bot to a place where a block is in sight before it uses the block.
 *
 * A use of a container, a furnace or a table is aimed through air: a closed door or a wall on the line stops it, so a
 * block behind one is not used from where the bot stands. `approachInSight` takes the bot there in at most two walks:
 * the usual near walk when the block is far, then one walk with no digging to a standing place that sees it. A block no
 * standing place sees is refused before any walk. The aim is the one `visibleBlockAim` gives, read from the live world.
 */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import {
  blockInSightGoal,
  cellsWithin,
  liveBlockReader,
  nearGoal,
  seesBlockFrom,
  standingSpotSees,
  standsOnDryGround,
  type BlockPosition,
  type Goal,
  type Navigate,
  type NavigationResult,
  type createMovements,
} from "../navigation/index.js";
import type { Position3 } from "../navigation/world/world.js";
import { observedEyeHeight } from "../world/block-visibility.js";
import { USE_RAY_REACH } from "../world/liquid.js";
import { describeNavigation } from "./navigation-result.js";

/** The reach of a block use, measured from the eye to the aim point. */
export const BLOCK_USE_REACH = USE_RAY_REACH;

/** The near walk stops this far from the block, and a far block is walked to first. */
const NEAR_WALK_RANGE = 2;

/** Standing cells are searched this far beyond the reach: a cell's centre may sit a block further than its aim. */
const SIGHT_CELL_MARGIN = 2;

/** A walk of the action's own: it takes a goal and whether it may dig, and answers how the route ended. */
export type SightWalk = (goal: Goal, options: { readonly allowDigging: boolean }) => Promise<NavigationResult>;

/** What a sight walk runs on: the navigation of the action and the movements it is built with. */
export interface SightWalkParts {
  readonly navigate: Navigate;
  readonly createMovements: typeof createMovements;
}

/** The one sight walk every action uses: a walk with digging, or without when the goal asks for it, on the action's navigation. */
export function sightWalkWith(bot: Bot, parts: SightWalkParts, signal?: AbortSignal): SightWalk {
  return (goal, { allowDigging }) =>
    parts.navigate({ movements: parts.createMovements(bot, allowDigging ? undefined : { allowDigging: false }), goal, signal });
}

export type SightApproach =
  | { readonly kind: "in_sight" }
  | { readonly kind: "absent" }
  | { readonly kind: "unloaded" }
  | { readonly kind: "not_in_sight"; readonly from: Position3 }
  | { readonly kind: "walk_failed"; readonly from: Position3; readonly route: string }
  | { readonly kind: "route_stopped"; readonly route: string };

/** Whether the block at `target` is in sight of the bot's eye, from where it stands. */
export function seenFromHere(bot: Bot, target: Vec3, reach = BLOCK_USE_REACH): boolean {
  return seesBlockFrom(liveBlockReader(bot), bot.entity.position, target, reach, observedEyeHeight(bot.entity));
}

/** Whether some standing place within reach of `target` sees it: a dry, supported cell whose sight line is clear. */
export function anyStandingCellSees(bot: Bot, target: Vec3, reach = BLOCK_USE_REACH): boolean {
  const read = liveBlockReader(bot);
  const centre = { x: target.x, y: target.y, z: target.z };
  const eyeHeight = observedEyeHeight(bot.entity);
  return cellsWithin(centre, reach + SIGHT_CELL_MARGIN).some(
    (cell) =>
      standsOnDryGround(read, cell) &&
      standingSpotSees(read, { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }, centre, reach, eyeHeight),
  );
}

/**
 * Walk the bot to see the block at `target`, then report what it found. A throw from `walk` (an abort, a route error)
 * passes through unchanged.
 */
export async function approachInSight(bot: Bot, target: Vec3, walk: SightWalk): Promise<SightApproach> {
  const read = liveBlockReader(bot);
  const cell: BlockPosition = { x: target.x, y: target.y, z: target.z };
  if (read(cell.x, cell.y, cell.z).kind === "unloaded" || isFar(bot, target)) {
    const route = await walk(nearGoal(cell, NEAR_WALK_RANGE), { allowDigging: true });
    if (isFar(bot, target)) return { kind: "route_stopped", route: describeNavigation(route) };
  }
  const block = read(cell.x, cell.y, cell.z);
  if (block.kind === "unloaded") return { kind: "unloaded" };
  if (block.kind === "loaded" && block.collisionShapes.length === 0) return { kind: "absent" };
  if (seenFromHere(bot, target)) return { kind: "in_sight" };

  const from = { ...bot.entity.position };
  if (!anyStandingCellSees(bot, target)) return { kind: "not_in_sight", from };
  const route = await walk(blockInSightGoal(cell, BLOCK_USE_REACH), { allowDigging: false });
  if (seenFromHere(bot, target)) return { kind: "in_sight" };
  return { kind: "walk_failed", from, route: describeNavigation(route) };
}

function isFar(bot: Bot, target: Vec3): boolean {
  return bot.entity.position.distanceTo(target) > BLOCK_USE_REACH + NEAR_WALK_RANGE;
}
