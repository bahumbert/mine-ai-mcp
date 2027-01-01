// The protected regions a route may not dig, place or step in, and the own-region escape of one policy.
import type { Bot } from "mineflayer";
import type { OwnRegionEscape, PolicyDecision } from "../movements/policy.js";
import { sameOwner } from "../../world/plots.js";
import { protectedRegionAt, readProtectedRegions, readWallCell, regionRefusalText, regionsLeftShut, routeRefusingRegion } from "../../world/protected-regions.js";
import type { MineflayerMovementPolicyOptions } from "./movement-policy-options.js";

/** Whether a route refuses the cell: its decision when a protected region owns it, else null. Not refused: rows of `ignoreRegionsOwnedBy`, the bot's own while the escape has them open, with `openOwnPlots` its own plots (not the boxes on them), and when the cell `isWallCell` a member's plot edge (`WallCell`). */
export type RegionRefusal = (x: number, y: number, z: number, isWallCell?: boolean) => PolicyDecision | null;

/**
 * The region refusal of one movement policy and its own-region escape. Called once per policy: two policies of one bot
 * do not share the once-per-run reopening of the bot's own regions (`ownRegionsOpen`).
 */
export function createRegionRefusal(
  bot: Bot,
  options: Pick<MineflayerMovementPolicyOptions, "ignoreRegionsOwnedBy" | "ownRegionsShut" | "openOwnPlots" | "openRegions">,
): { ownRegionEscape: OwnRegionEscape | undefined; regionRefusal: RegionRefusal } {
  // Read at each check rather than when the policy is made, like the navigation policy: a region protected while a
  // long action runs applies to its next search.
  let ownRegionsOpen = false;
  const ownRegionEscape: OwnRegionEscape | undefined = options.ignoreRegionsOwnedBy === undefined && options.ownRegionsShut !== true
    ? {
        inside: (x, y, z) => readProtectedRegions(bot).some((region) =>
          !region.peer && sameOwner(region.owner, bot.username) && protectedRegionAt([region], bot.game.dimension, x, y, z) !== null),
        open: () => { ownRegionsOpen = true; },
        close: () => { ownRegionsOpen = false; },
      }
    : undefined;
  const leftShut = options.openRegions === undefined ? null : regionsLeftShut(options.openRegions);
  const regionRefusal = (x: number, y: number, z: number, isWallCell?: boolean): PolicyDecision | null => {
    const regions = leftShut === null ? readProtectedRegions(bot) : leftShut(readProtectedRegions(bot));
    if (regions.length === 0) return null;
    const exemptOwner = options.ignoreRegionsOwnedBy ?? (ownRegionsOpen ? bot.username : undefined);
    const region = routeRefusingRegion(bot, regions, { x, y, z }, exemptOwner, options.openOwnPlots, isWallCell ? readWallCell(bot) : undefined);
    return region === null ? null : { kind: "prohibited", reason: regionRefusalText(region) };
  };
  return { ownRegionEscape, regionRefusal };
}
