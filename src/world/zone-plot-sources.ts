/** The plots a zone pass starts from: claimed homes, stored and released rows, signed and free houses, farms and pens. */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { isOwnClaim, type StoredClaim, type StoredSign } from "../bot-data/sign-claims.js";
import { cellKey } from "../utils/index.js";
import { boxClearOf, isGroundPlot, ownGroundBefore, PLOT_SIDE, plotBox, sameOwner, type PlotBox } from "./plots.js";
import { isOwnPlot, regionHolds, type BlockCorner, type ProtectedRegion, type ReleasedSeen } from "./protected-regions.js";
import { doorBeside, isDoorSearchLoaded, signOwner } from "./sign-claim.js";
import { farmWaters, penMiddles } from "./zone-ground.js";
import { FREE_HOUSE_LABEL, foundPlot, holds, isTold, seenBoxOfDoor, ZONE_REACH, type PlotWrite, type ZonePlot } from "./zone-plot.js";
import { doorSigner, isFreeHouseSign, type SignEvidence } from "./zone-row-evidence.js";

/** The longest side a fence ring may span and still be a pen, in blocks (spec D3). */
const MAX_PEN_SPAN = 13;

/** How far from the feet soil and gates are searched: no farm or pen beside a plot in reach lies farther. */
const GROUND_RADIUS = ZONE_REACH + PLOT_SIDE.home + PLOT_SIDE.pen;

/** The box with one block more on every side. */
const grownByOne = ({ min, max }: PlotBox): PlotBox =>
  ({ min: { x: min.x - 1, y: min.y - 1, z: min.z - 1 }, max: { x: max.x + 1, y: max.y + 1, z: max.z + 1 } });

/** A home of the bot's own or told as a village row meets found land as the normal home plot on its door does (small-homes D7). */
const homeContact = (region: ProtectedRegion | undefined, centre: BlockCorner, self: string): Pick<ZonePlot, "contact"> =>
  region !== undefined && region.plot?.kind === "home" && (isTold(region) || isOwnPlot(region, self)) ? { contact: plotBox("home", centre) } : {};

/**
 * The doors others' signs name (spec D3), one plot for each owner of a door: the home plot held on it, a small home's row
 * included, else a normal one. A home the bot signed for another is not written, whatever other sign of that owner names
 * its door, so the building goes on. A door a told plain box holds is a member's (spec D7).
 */
export function claimedHomes(claims: readonly StoredClaim[], self: string, regions: readonly ProtectedRegion[], warehouses: readonly ProtectedRegion[], own: readonly ProtectedRegion[]): ZonePlot[] {
  const toldBoxes = regions.filter((region) => isTold(region) && region.plot === undefined);
  const homes = new Map<string, ZonePlot>();
  for (const claim of claims) {
    const { door, owner } = claim;
    if (door === null || sameOwner(owner, self)) continue;
    const key = `${cellKey(door)},${owner.toLowerCase()}`;
    if (homes.get(key)?.write === null) continue;
    // A door in a warehouse plot derives no home plot (collaboration S3 D1): its claim links and writes no row.
    const inWarehouse = warehouses.some((region) => regionHolds(region, door.x, door.y, door.z));
    const older = ownGroundBefore(own, seenBoxOfDoor(regions, owner, door)?.regionId);
    const write: PlotWrite | null = isOwnClaim(claim, self) || inWarehouse
      ? null
      : { kind: "home", label: "home", claim: { owner, claimBox: boxClearOf({ min: claim.min, max: claim.max }, door, older), pending: claim.pending } };
    const member = toldBoxes.some((region) => regionHolds(region, door.x, door.y, door.z));
    const held = regions.find((region) => region.seen !== true && region.plot?.kind === "home" && sameOwner(region.owner, owner) && cellKey(region.plot.centre) === cellKey(door));
    const box = held === undefined ? plotBox("home", door) : { min: held.min, max: held.max };
    homes.set(key, { centre: door, box, ...homeContact(held, door, self), signer: owner, member, ground: false, write });
  }
  return [...homes.values()];
}

/**
 * The stored plots a chain may run through (spec D3): the bot's own, the told and seen ones, and another's holding a signed
 * door or whose owner's sign stands by it. A seen plain box stands for the home plot of its door.
 */
export function storedPlots(regions: readonly ProtectedRegion[], evidence: SignEvidence): ZonePlot[] {
  const { self, signed } = evidence;
  return regions.flatMap((region) => {
    const centre = region.plot?.centre ?? region.door;
    if (centre === undefined) return [];
    const own = isOwnPlot(region, self);
    const told = isTold(region);
    const signer = region.plot === undefined || region.plot.kind === "home" ? doorSigner(centre, region.owner, evidence) : null;
    const holdsDoor = !sameOwner(region.owner, self) && signed.some((home) => regionHolds(region, home.centre.x, home.centre.y, home.centre.z));
    if (!own && !told && region.seen !== true && !holdsDoor && signer === null) return [];
    const member = told || (own && region.plot?.kind === "home");
    const box = region.plot === undefined ? plotBox("home", centre) : { min: region.min, max: region.max };
    const ground = isGroundPlot(region.plot?.kind);
    return [{ centre, box, ...homeContact(region, centre, self), signer, member, ground, write: null, ...(region.seen === true ? { seenRow: region } : {}) }];
  });
}

/** The released plots (spec D5): each still links its chain, from its record, with no world read; a plain box as its house. */
export function releasedPlots(released: readonly ReleasedSeen[], evidence: SignEvidence): ZonePlot[] {
  return released.map(({ kind, centre, owner }) => {
    const signer = kind === null || kind === "home" ? doorSigner(centre, owner, evidence) : null;
    return { centre, box: plotBox(kind ?? "home", centre), signer, member: false, ground: isGroundPlot(kind), write: null };
  });
}

/**
 * The homes others' signs give with no claim and no door known (spec D7): a sign this bot placed, one whose door may be
 * in an unloaded cell, and one by a told box of its owner, which keeps no door. They count for drops and village flags only.
 */
export function looseSignHomes(bot: Bot, toldBoxes: readonly ProtectedRegion[], { claims, signs, self }: SignEvidence): ZonePlot[] {
  const claimedSigns = new Set(claims.map(({ sign }) => cellKey(sign)));
  return signs.flatMap((sign) => {
    const owner = signOwner(sign.front);
    if (owner === null || sameOwner(owner, self) || claimedSigns.has(cellKey(sign.position))) return [];
    const member = toldBoxes.some((box) => sameOwner(box.owner, owner) && holds(grownByOne(box), sign.position));
    if (!member && sign.placedBy !== self && isDoorSearchLoaded(bot, sign.position)) return [];
    // One block wider than a home plot: it holds the plot of any door beside the sign.
    return [{ centre: sign.position, box: grownByOne(plotBox("home", sign.position)), signer: owner, member, ground: false, write: null, loose: true }];
  });
}

/** The free houses: a door beside a free sign that no claim names. */
export function freeHouses(bot: Bot, signs: readonly StoredSign[], claims: readonly StoredClaim[]): ZonePlot[] {
  const namedDoors = new Set(claims.flatMap(({ door }) => (door === null ? [] : [cellKey(door)])));
  return signs.filter(isFreeHouseSign).flatMap((sign) => {
    const door = doorBeside(bot, sign.position);
    if (door === null || namedDoors.has(cellKey(door))) return [];
    return [foundPlot("home", FREE_HOUSE_LABEL, { x: door.x, y: door.y, z: door.z })];
  });
}

/** The farms and pens the world shows around the feet: each water cell beside soil, each rounding of each ring's middle. */
function groundPlots(bot: Bot, feet: Vec3): ZonePlot[] {
  const farms = farmWaters(bot, feet, GROUND_RADIUS).map((water) => foundPlot("farm", "farm", water));
  const pens = penMiddles(bot, feet, GROUND_RADIUS, MAX_PEN_SPAN).flatMap((middles) => {
    const roundings: ZonePlot[] = [];
    roundings.push(...middles.map((middle) => ({ ...foundPlot("pen", "pen", middle), roundings })));
    return roundings;
  });
  return [...farms, ...pens];
}

/** The farms and pens around the feet: the world is read at the first call and kept, not at all without one. */
export function groundReader(bot: Bot): () => readonly ZonePlot[] {
  let plots: ZonePlot[] | undefined;
  return () => (plots ??= groundPlots(bot, bot.entity.position.floored()));
}
