/**
 * What a navigate route says of its goal in words, and the goal refused before a search when every cell in its range
 * needs a dig that a protected region refuses (plan 2026-12-26-l7-find-words-a2, Task 10).
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { cellsWithin, isHeadPassable, isLiquid, isPassable, liveBlockReader, type BlockPosition, type NavigationResult } from "../../navigation/index.js";
import { isOpenablePanel, navigationFeet } from "../../navigation/world/block-geometry.js";
import { sameOwner } from "../../world/plots.js";
import { describeProtectedRegion, protectedRegionAt, readProtectedRegions, routeRefusingRegion, type ProtectedRegion } from "../../world/protected-regions.js";
import { navigateOutcomes, type NavigateRequest, type NavigateResult, type NavigationEvidence } from "./contract.js";

/**
 * The region that refuses the dig of one cell: null when the cell needs no dig (passable for the part, a door, a liquid)
 * or no region refuses it, "unloaded" when the cell is not loaded.
 */
function digRefusal(
  bot: Bot,
  regions: readonly ProtectedRegion[],
  cell: BlockPosition,
  head: boolean,
  exemptOwner: string | undefined,
  openOwnPlots: boolean | undefined,
): ProtectedRegion | null | "unloaded" {
  const block = liveBlockReader(bot)(cell.x, cell.y, cell.z);
  if (block.kind !== "loaded") return "unloaded";
  if ((head ? isHeadPassable(block) : isPassable(block)) || isOpenablePanel(block) || isLiquid(block)) return null;
  return routeRefusingRegion(bot, regions, cell, exemptOwner, openOwnPlots);
}

/**
 * The region over the first dig of a goal, when every cell within `range` of the target is blocked: its feet or its
 * head needs a dig that a region refuses. Null when a cell is open, not loaded, or refused by nothing, or with no `y`.
 */
export function protectedGoal(
  bot: Bot,
  request: Pick<NavigateRequest, "x" | "y" | "z" | "range" | "openOwnPlots">,
  exemptOwner?: string,
): ProtectedRegion | null {
  if (request.y === null) return null;
  const regions = readProtectedRegions(bot);
  if (regions.length === 0) return null;
  let first: ProtectedRegion | null = null;
  for (const feet of cellsWithin(new Vec3(request.x, request.y, request.z), request.range)) {
    const head = { x: feet.x, y: feet.y + 1, z: feet.z };
    const parts = [
      digRefusal(bot, regions, feet, false, exemptOwner, request.openOwnPlots),
      digRefusal(bot, regions, head, true, exemptOwner, request.openOwnPlots),
    ];
    if (parts.includes("unloaded")) return null;
    const refusing = parts.find((part): part is ProtectedRegion => typeof part === "object" && part !== null);
    if (refusing === undefined) return null;
    first ??= refusing;
  }
  return first;
}

/** Whether the bot's feet cell lies in one of its own regions (a region it stored for itself, not a peer's). */
function feetInOwnRegion(bot: Bot): boolean {
  const feet = navigationFeet(bot.entity.position, bot.entity.onGround);
  return readProtectedRegions(bot).some((region) =>
    !region.peer && sameOwner(region.owner, bot.username) && protectedRegionAt([region], bot.game.dimension, feet.x, feet.y, feet.z) !== null);
}

/**
 * The refusal of a goal behind protected blocks, before any search: when the bot's feet lie in none of its own regions,
 * or when a dig stays refused even with its own regions opened (`exemptOwner`). Null: searched as today.
 */
export function protectedTargetRefusal(bot: Bot, request: NavigateRequest, navigation: () => NavigationEvidence): NavigateResult | null {
  const region = protectedGoal(bot, request);
  if (region === null || request.y === null) return null;
  const target = { x: request.x, y: request.y, z: request.z };
  if (!feetInOwnRegion(bot)) {
    return { status: "failed", error: navigateOutcomes.targetProtected(target, request.range, describeProtectedRegion(region)), navigation: navigation() };
  }
  const stillRefused = protectedGoal(bot, request, bot.username);
  return stillRefused === null
    ? null
    : { status: "failed", error: navigateOutcomes.targetProtected(target, request.range, describeProtectedRegion(stillRefused)), navigation: navigation() };
}

/**
 * What a route that ran out of search adds about the goal: every cell in range needs a dig in a protected region (the
 * route cannot dig it). Empty for any other stop, or a goal no region protects.
 */
export function stoppedWords(leg: { readonly bot: Bot; readonly request: NavigateRequest }, route: NavigationResult): string {
  if (route.status !== "stopped" || route.calculationFailed !== true) return "";
  const region = protectedGoal(leg.bot, leg.request);
  return region === null ? "" : `; every cell in range needs a dig in ${describeProtectedRegion(region)}`;
}
