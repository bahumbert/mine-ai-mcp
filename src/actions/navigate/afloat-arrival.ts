/** The arrival of a walk that ends on the water at its target (no ground there): the bot already floats in it, with no route. */
import type { Bot } from "mineflayer";
import { cellHoldsWater, liveBlockReader } from "../../navigation/index.js";
import { isInWater } from "../../survival/perception/body.js";
import { caveReader } from "../../world/cave.js";
import type { NavigateRequest, NavigateResult, NavigationEvidence } from "./contract.js";
import { isBoatEntity } from "./boat-entities.js";
import { landWithOpenFloor } from "./open-floor.js";
import { solidGroundFloor, landNear, SHORE_SEARCH_RADIUS, surfaceAt } from "./target-ground.js";
import { currentVehicle } from "./vehicle-sync.js";

/** The feet sit at most this many blocks under or over the surface block (a rider's sit over it: her boat floats at it). */
const MAX_FROM_SURFACE = 1;
/** The reach of an afloat arrival: the request's range, but never more than this many blocks. */
const MAX_AFLOAT_REACH = 4;

/**
 * In the water: Mineflayer says so, or the body is off the ground with water in its feet cell. An idle swimmer holds
 * jump and bobs, and at the top of a bob the client's water box (from 0.4 over the feet) is clear (2026-12-24).
 */
function isSwimming(bot: Bot, feetCell: ReturnType<ReturnType<typeof liveBlockReader>>): boolean {
  return isInWater(bot) || (!bot.entity.onGround && feetCell.kind === "loaded" && cellHoldsWater(feetCell));
}

/** The bot is on the water at the target: how far its feet are from the target's x and z. */
export interface AfloatArrival {
  readonly remaining: number;
}

/**
 * A walk to a column on open water ends here when the bot already floats there: in the water, or in her boat, at the
 * surface. The column has no shore within the search radius (the ground the walk would land on), so no route can end
 * on a floor of it (D3: a sea over two dry cave floors made the walk search the caves and fail). With a height given,
 * or no floor of the column near the target, or a bot off the water or beyond the reach, it is null.
 */
export function afloatAtTarget(bot: Bot, request: NavigateRequest): AfloatArrival | null {
  if (request.y !== null) return null;
  const feet = bot.entity.position;
  // The feet cell, as the route judges its arrival (a float feet at 4.5 is the cell 4: the reach is measured on it).
  const remaining = Math.hypot(request.x - Math.floor(feet.x), request.z - Math.floor(feet.z));
  if (remaining > Math.min(Math.max(request.range, 1), MAX_AFLOAT_REACH)) return null;
  const seated = isBoatEntity(currentVehicle(bot));
  const read = liveBlockReader(bot);
  const feetY = Math.floor(feet.y);
  if (!seated && !isSwimming(bot, read(Math.floor(feet.x), feetY, Math.floor(feet.z)))) return null;
  // The cell over the head: a swimmer's head sits in the water, so only the cell above it tells an air pocket from the sea.
  const over = read(Math.floor(feet.x), feetY + 2, Math.floor(feet.z));
  if (over.kind !== "loaded" || cellHoldsWater(over)) return null;
  const x = Math.floor(request.x);
  const z = Math.floor(request.z);
  const surface = surfaceAt(bot, x, z);
  if (surface === null) return null;
  // A column whose top block is solid (a pier, a waterlogged slab) has ground at the target: no arrival on the water.
  if (surface.kind === "surface" ? surface.solid : surface.topSolid) return null;
  const surfaceY = surface.kind === "surface" ? surface.y : surface.highest.y;
  const top = read(x, surfaceY, z);
  if (top.kind !== "loaded" || !cellHoldsWater(top)) return null;
  // At the surface: neither deep under it nor high over it (a waterfall beside the column).
  if (Math.abs(surfaceY - feetY) > MAX_FROM_SURFACE) return null;
  const floorOf = request.openFloor && bot.game.dimension === "overworld"
    ? landWithOpenFloor(bot, caveReader(bot), request.nearY ?? feetY)
    : solidGroundFloor(bot);
  if (landNear(bot, { x: request.x, z: request.z }, floorOf, SHORE_SEARCH_RADIUS) !== null) return null;
  return { remaining };
}

/**
 * The walk's result when it ends afloat at its target: the evidence as it stands, with the distance left and the
 * `afloat` mark. Null when the bot is not afloat there (`navigation` is read only then).
 */
export function afloatArrivalAt(bot: Bot, request: NavigateRequest, navigation: () => NavigationEvidence): NavigateResult | null {
  const floating = afloatAtTarget(bot, request);
  if (floating === null) return null;
  return { status: "succeeded", navigation: { ...navigation(), remainingDistance: floating.remaining, afloat: true } };
}

/**
 * A route that failed or stopped short of the target may still have floated the bot there: then that is the arrival.
 * A route of an `any_height` walk that completed may end on the water too (the sea is an arrival at any height), so it
 * takes the mark the same way. Not after a change of dimension: the target's x and z name another place there.
 */
export function afloatAfterRoute(bot: Bot, request: NavigateRequest, routed: NavigateResult): NavigateResult {
  const mayFloat = routed.status === "failed" || routed.status === "partial" || (routed.status === "succeeded" && request.anyHeight === true);
  if (!mayFloat) return routed;
  if (routed.navigation.endDimension !== routed.navigation.startDimension) return routed;
  return afloatArrivalAt(bot, request, () => routed.navigation) ?? routed;
}
