/**
 * The zone pass (collaboration S1c, spec D3, D4, D7): from the claims, signs and stored rows a bot knows, the homes of
 * every signed zone to store as seen rows, and whose each is. The answer does not depend on where the bot stands; the
 * world is read only for the door beside a free-house sign.
 */
import type { Bot } from "mineflayer";
import type { PlotRegionRequest, RegionRequest } from "../bot-data/protected-regions.js";
import { isOwnClaim, type StoredClaim, type StoredSign } from "../bot-data/sign-claims.js";
import { cellKey } from "../utils/index.js";
import { PLOT_CONTACT, plotBox, plotGap, sameOwner, sharedSide, type PlotBox } from "./plots.js";
import { isOwnPlot, regionHolds, type BlockCorner, type ProtectedRegion, type ReleasedSeen } from "./protected-regions.js";
import { doorBeside } from "./sign-claim.js";

/** How far from the feet the farm and pen reads of a pass go, in blocks (spec D2). Claims and signs have no such limit. */
export const ZONE_REACH = 48;
/** The longest side a fence ring may span and still be a pen, in blocks (spec D3). */
export const MAX_PEN_SPAN = 13;

const SEEN_REASON = "a signed home seen here";

/** What a pass reads: the bot's name, its stored rows and releases, and every claim and sign it remembers. */
export interface ZonePassInput {
  readonly self: string;
  readonly regions: readonly ProtectedRegion[];
  readonly claims: readonly StoredClaim[];
  readonly signs: readonly StoredSign[];
  readonly released: readonly ReleasedSeen[];
}

/** What a pass asks of the store: rows to add in chain order, row ids to drop, village flags to set. */
export interface ZonePassResult {
  readonly add: (PlotRegionRequest | RegionRequest)[];
  readonly drop: number[];
  readonly village: { readonly regionId: number; readonly village: boolean }[];
}

/** What a home of a zone is written from: a claim, under its signer and with its box; or a free house. */
type ZoneHome =
  | { readonly kind: "claim"; readonly owner: string; readonly claimBox: PlotBox }
  | { readonly kind: "free" };

/** A plot a chain runs through: a signed door, a free house or a stored plot row. */
interface ZonePlot {
  readonly centre: BlockCorner;
  readonly box: PlotBox;
  /** The other player or bot whose sign names it; null where none does. */
  readonly signer: string | null;
  /** The bot's own home plot or a row it was told: its chain is the bot's village (spec D7). */
  readonly member: boolean;
  /** What to write for it; null where it only links: a stored row, or a home the bot signed for another. */
  readonly home: ZoneHome | null;
}

/** A chain of linked plots holding a signed home, in chain order; `owner`: the signer of its first plot. */
interface ZoneChain {
  readonly owner: string;
  readonly plots: readonly ZonePlot[];
}

/** A row to write for a home, without the fields every row of a pass shares. */
type HomeRow =
  | Pick<PlotRegionRequest, "kind" | "centre" | "owner" | "label">
  | Pick<RegionRequest, "min" | "max" | "door" | "owner" | "label">;

/** The order of two plots that nothing else tells apart: by x, then z, then height. */
const byPlace = (a: ZonePlot, b: ZonePlot): number => a.centre.x - b.centre.x || a.centre.z - b.centre.z || a.centre.y - b.centre.y;

/** The doors others' signs name (spec D3), one plot for each owner of a door. A home the bot signed for another is not written. */
function claimedHomes(claims: readonly StoredClaim[], self: string): ZonePlot[] {
  const homes = new Map<string, ZonePlot>();
  for (const claim of claims) {
    const { door, owner } = claim;
    if (door === null || sameOwner(owner, self)) continue;
    const home: ZoneHome | null = isOwnClaim(claim, self) ? null : { kind: "claim", owner, claimBox: { min: claim.min, max: claim.max } };
    homes.set(`${cellKey(door)},${owner.toLowerCase()}`, { centre: door, box: plotBox("home", door), signer: owner, member: false, home });
  }
  return [...homes.values()];
}

/** The stored plots a chain may run through (spec D3): the bot's own, the told and seen ones, and another's holding a signed door. */
function storedPlots(regions: readonly ProtectedRegion[], signed: readonly ZonePlot[], self: string): ZonePlot[] {
  return regions.flatMap((region) => {
    if (region.plot === undefined) return [];
    const own = isOwnPlot(region, self);
    const told = region.village === true && region.seen !== true;
    const holdsDoor = !sameOwner(region.owner, self) && signed.some(({ centre }) => regionHolds(region, centre.x, centre.y, centre.z));
    if (!own && !told && region.seen !== true && !holdsDoor) return [];
    const member = told || (own && region.plot.kind === "home");
    return [{ centre: region.plot.centre, box: { min: region.min, max: region.max }, signer: null, member, home: null }];
  });
}

/** A free house's sign: line 1 empty, another line written (spec D3). */
function isFreeHouseSign({ front }: StoredSign): boolean {
  const [first = "", ...rest] = front;
  return first.trim() === "" && rest.some((line) => line.trim() !== "");
}

/** The free houses: a door beside a free sign that no claim names, whose home plot overlaps none of `taken`. */
function freeHouses(bot: Bot, signs: readonly StoredSign[], claims: readonly StoredClaim[], taken: readonly PlotBox[]): ZonePlot[] {
  const namedDoors = new Set(claims.flatMap(({ door }) => (door === null ? [] : [cellKey(door)])));
  return signs.filter(isFreeHouseSign).flatMap((sign) => {
    const door = doorBeside(bot, sign.position);
    if (door === null || namedDoors.has(cellKey(door))) return [];
    const centre = { x: door.x, y: door.y, z: door.z };
    const box = plotBox("home", centre);
    if (taken.some((other) => plotGap(other, box) === -1)) return [];
    return [{ centre, box, signer: null, member: false, home: { kind: "free" as const } }];
  });
}

/** Whether two plots are of one zone: a shared side; two signed or stored plots also on an overlap (spec D3). */
function linked(a: ZonePlot, b: ZonePlot): boolean {
  if (sharedSide(a.box, b.box) >= PLOT_CONTACT) return true;
  return a.home?.kind !== "free" && b.home?.kind !== "free" && plotGap(a.box, b.box) === -1;
}

/** The chain from `start`: each time the plot nearest to one it links to, ties by place. Takes its plots out of `rest`. */
function chainFrom(start: ZonePlot, rest: Set<ZonePlot>): ZonePlot[] {
  const chain: ZonePlot[] = [];
  /** The plots linked to the chain, each with its distance to the nearest plot it links to. */
  const reached = new Map<ZonePlot, number>();
  let next: ZonePlot | undefined = start;
  while (next !== undefined) {
    chain.push(next);
    rest.delete(next);
    reached.delete(next);
    for (const plot of rest) {
      if (!linked(next, plot)) continue;
      const distance = Math.hypot(next.centre.x - plot.centre.x, next.centre.z - plot.centre.z);
      reached.set(plot, Math.min(reached.get(plot) ?? Infinity, distance));
    }
    next = [...reached].sort(([a, near], [b, far]) => near - far || byPlace(a, b))[0]?.[0];
  }
  return chain;
}

/** The chains holding a signed home, each from its signed home first by place, so that every pass builds the same. */
function zoneChains(plots: readonly ZonePlot[]): ZoneChain[] {
  const rest = new Set(plots);
  const chains: ZoneChain[] = [];
  for (const start of [...plots].sort(byPlace)) {
    if (start.signer !== null && rest.has(start)) chains.push({ owner: start.signer, plots: chainFrom(start, rest) });
  }
  return chains;
}

/** Whether the store holds a row of `owner` over exactly that box, which it would answer as existing. */
function isStored(regions: readonly ProtectedRegion[], owner: string, box: PlotBox): boolean {
  return regions.some((region) => sameOwner(region.owner, owner) && cellKey(region.min) === cellKey(box.min) && cellKey(region.max) === cellKey(box.max));
}

/** Whether the store holds the box of this door: the claim's very box, or a seen one an earlier claim of the door left. */
function isBoxStored(regions: readonly ProtectedRegion[], owner: string, claimBox: PlotBox, door: BlockCorner): boolean {
  return isStored(regions, owner, claimBox) || regions.some(
    (region) => region.seen === true && region.plot === undefined && sameOwner(region.owner, owner) && regionHolds(region, door.x, door.y, door.z),
  );
}

/** Whether that owner released the house at this door (spec D5): the record of a home plot or of a plain box. */
function isReleased(released: readonly ReleasedSeen[], owner: string, door: BlockCorner): boolean {
  return released.some((row) => (row.kind === null || row.kind === "home") && sameOwner(row.owner, owner) && cellKey(row.centre) === cellKey(door));
}

/**
 * The row to write for a plot of a chain, with the box it takes: the home plot, or the claim's box where the plot's
 * columns are taken (spec D3). Null where it only links, is stored or released, or is a free house with no room.
 */
function homeRow(
  plot: ZonePlot,
  chainOwner: string,
  known: { readonly regions: readonly ProtectedRegion[]; readonly released: readonly ReleasedSeen[] },
  taken: readonly PlotBox[],
): { row: HomeRow; box: PlotBox } | null {
  const { home, centre, box } = plot;
  if (home === null) return null;
  const owner = home.kind === "claim" ? home.owner : chainOwner;
  if (isReleased(known.released, owner, centre) || isStored(known.regions, owner, box)) return null;
  const label = home.kind === "claim" ? "home" : "house";
  if (!taken.some((other) => plotGap(other, box) === -1)) return { box, row: { kind: "home", centre, owner, label } };
  if (home.kind !== "claim" || isBoxStored(known.regions, owner, home.claimBox, centre)) return null;
  const { min, max } = home.claimBox;
  return { box: home.claimBox, row: { min, max, door: centre, owner, label } };
}

/** The seen rows of the chains, in chain order. A free house takes its chain's owner (spec D4). */
function zoneAdds(
  chains: readonly ZoneChain[],
  known: { readonly regions: readonly ProtectedRegion[]; readonly released: readonly ReleasedSeen[]; readonly self: string; readonly dimension: string },
): ZonePassResult["add"] {
  const { regions, self, dimension } = known;
  const add: ZonePassResult["add"] = [];
  const taken: PlotBox[] = [...regions];
  for (const chain of chains) {
    const village = chain.plots.some((plot) => plot.member) ? { village: true } : {};
    for (const plot of chain.plots) {
      const found = homeRow(plot, chain.owner, known, taken);
      if (found === null) continue;
      add.push({ ...found.row, dimension, reason: SEEN_REASON, createdBy: self, seen: true, ...village });
      taken.push(found.box);
    }
  }
  return add;
}

/** The seen rows of this dimension's signed zones, for the store to write; the pass itself writes nothing. */
export function zonePass(bot: Bot, input: ZonePassInput): ZonePassResult {
  const dimension = bot.game.dimension;
  const here = <Row extends { readonly dimension: string }>(rows: readonly Row[]): Row[] => rows.filter((row) => row.dimension === dimension);
  const claims = here(input.claims);
  const signed = claimedHomes(claims, input.self);
  // With no home signed by another there is no zone, and nothing of the world is read (spec D2, D3).
  if (signed.length === 0) return { add: [], drop: [], village: [] };
  const regions = here(input.regions);
  // A free house is found, not signed for anyone: it gives way to every stored row and every signed home.
  const taken = [...regions, ...signed.map((plot) => plot.box)];
  const plots = [...signed, ...storedPlots(regions, signed, input.self), ...freeHouses(bot, here(input.signs), claims, taken)];
  const add = zoneAdds(zoneChains(plots), { regions, released: here(input.released), self: input.self, dimension });
  return { add, drop: [], village: [] };
}
