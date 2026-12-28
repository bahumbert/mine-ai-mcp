/**
 * Protected regions (ADR-012): boxes of blocks no route of this bot may dig or scaffold in, such as a house it is
 * building or a player's build it was asked to respect. The store lives in bot-data; navigation reads it through this
 * per-bot provider, like the navigation policy, so every route, collect and automatic response obeys the same list.
 */
import type { Bot } from "mineflayer";
import { readSignClaims } from "./claim-provider.js";
import { isLevelingMargin } from "./leveling-margin.js";
import { plotBox, sameOwner, type PlotKind } from "./plots.js";
import { isRecordedLifeSavingBlock } from "./life-saving-placements.js";
import type { Box, PlotBoxes } from "./chest-owner.js";
import { SIGN_LINE_MAX } from "../actions/place-sign/contract.js";

export interface BlockCorner {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** One protected box, inclusive on every side. */
export interface ProtectedRegion {
  readonly regionId: number;
  readonly dimension: string;
  readonly min: BlockCorner;
  readonly max: BlockCorner;
  /** Whose build it is: the bot's own username or a player's name. */
  readonly owner: string;
  readonly label: string;
  /** The bot that stored it (`created_by_bot_id`). Optional so that fixtures built without it need no edit; the store sets it. */
  readonly heldBy?: string;
  /**
   * True for a region this bot did not store: written by another host of a shared file. Ids belong to one file, so a
   * peer's `regionId` means nothing here, and "own" is `!peer`, never a name.
   */
  readonly peer?: boolean;
  /** Set for a plot of a land (ADR-035); absent for a built box and a plain box. */
  readonly plot?: { readonly kind: PlotKind; readonly centre: BlockCorner };
  /**
   * The land's id (the region_id of its first plot). Null: the row is its own land. Optional so that fixtures built
   * before lands need no edit; the store always sets it.
   */
  readonly landId?: number | null;
  /** Set for a village row (collaboration S1): another member's village, whose farm plot is open ground to its members. Absent when not. */
  readonly village?: boolean;
  /**
   * Set for a row the zone pass saw (collaboration S1c) and this bot holds: a plot or a plain box, never a built box.
   * Absent when not seen, and for a peer's row.
   */
  readonly seen?: true;
  /**
   * The sign door of a seen plain box, which has no plot middle: the zone pass judges it there (collaboration S1c). Set on
   * no other row.
   */
  readonly door?: BlockCorner;
}

/** A plot or plain box the zone pass released (`released_seen`): the pass does not store it again. */
export interface ReleasedSeen {
  readonly dimension: string;
  /** The plot's kind; null for a plain box. */
  readonly kind: PlotKind | null;
  readonly centre: BlockCorner;
  readonly owner: string;
}

const providers = new WeakMap<Bot, () => readonly ProtectedRegion[]>();

export function setProtectedRegionsProvider(bot: Bot, provider: () => readonly ProtectedRegion[]): void {
  providers.set(bot, provider);
}

/** The regions as they stand now; none for a bot whose runtime set no provider (tests, embedded tools). */
export function readProtectedRegions(bot: Bot): readonly ProtectedRegion[] {
  return providers.get(bot)?.() ?? [];
}

/**
 * A plot of the land of the bot named `self` (ADR-035): its own ground to level and to dig a shelter in. The boxes built
 * on a plot are rows of their own, with no plot, and are not one. A bot whose name is unknown owns none, and a row
 * another host wrote (`peer`) is not its own.
 */
export function isOwnPlot(area: Pick<ProtectedRegion, "owner" | "plot" | "peer">, self: string | undefined): boolean {
  return area.plot !== undefined && self !== undefined && !area.peer && sameOwner(area.owner, self);
}

/**
 * A village's farm plot (collaboration S1): open ground any member of the village may tend, so no other bot's refusal
 * or safe zone covers it. Wave 1 opens the farm only; a village pen is refused as any other row.
 */
export function isCommunity(area: Pick<ProtectedRegion, "village" | "plot">): boolean {
  return area.village === true && area.plot?.kind === "farm";
}

/**
 * A village's home plot of another member (collaboration S3 D6): open only to a sign claim (`place_sign` `claim_free`,
 * `RegionReadOptions.claimFree`). Every other row on the cell still refuses.
 */
export function isVillageHome(area: Pick<ProtectedRegion, "village" | "plot">): boolean {
  return area.village === true && area.plot?.kind === "home";
}

/**
 * A village's warehouse of another member (collaboration S3 D5): open to its members for a storage placement only
 * (`RegionReadOptions.storage`); a dig or any other placement still refuses it.
 */
export function isVillageWarehouse(area: Pick<ProtectedRegion, "village" | "plot">): boolean {
  return area.village === true && area.plot?.kind === "warehouse";
}

/**
 * The plot boxes the chest judge reads (collaboration S3 D4): `open` holds the village farms and village warehouses, and
 * `stores` every warehouse. A plain warehouse of one's own is stored, and opens nothing.
 */
export function plotBoxesFor(rows: readonly Pick<ProtectedRegion, "min" | "max" | "village" | "plot">[]): PlotBoxes {
  const boxOf = (row: Pick<ProtectedRegion, "min" | "max">): Box => ({ min: row.min, max: row.max });
  return {
    open: rows.filter((row) => isCommunity(row) || isVillageWarehouse(row)).map(boxOf),
    stores: rows.filter((row) => row.plot?.kind === "warehouse").map(boxOf),
  };
}

/** The plot boxes of one dimension (the bot's own unless named), from the regions it reads now. */
export function plotBoxesAt(bot: Bot, dimension: string = bot.game.dimension): PlotBoxes {
  return plotBoxesFor(readProtectedRegions(bot).filter((row) => row.dimension === dimension));
}

/**
 * Options of the readers that refuse a change at a cell. `claimFree` opens a village home (`isVillageHome`) to a claim;
 * `storage` opens a village warehouse (`isVillageWarehouse`) to a storage-family placement (a chest, a barrel), and to no
 * other change.
 */
export interface RegionReadOptions {
  claimFree?: boolean;
  storage?: boolean;
}

/** The areas that still keep the bot named `self` from levelling or digging: all but the plots of its own land. */
export function withoutOwnPlots<Area extends Pick<ProtectedRegion, "owner" | "plot" | "peer">>(areas: readonly Area[], self: string | undefined): Area[] {
  return areas.filter((area) => !isOwnPlot(area, self));
}

/**
 * The areas for the bot named `self`, in three lists that hold each area once, order kept: its own plots (`isOwnPlot`), the
 * village farm plots of the others (`isCommunity`: shared land it may farm), and the rest (the protected list).
 */
export function areasByHolder<Area extends Pick<ProtectedRegion, "owner" | "plot" | "peer" | "village">>(
  areas: readonly Area[],
  self: string | undefined,
): { land: Area[]; community: Area[]; others: Area[] } {
  const land: Area[] = [];
  const community: Area[] = [];
  const others: Area[] = [];
  for (const area of areas) {
    if (isOwnPlot(area, self)) land.push(area);
    else if (isCommunity(area)) community.push(area);
    else others.push(area);
  }
  return { land, community, others };
}

/** Past this many regions the lookup goes through a chunk-column index instead of walking the array. */
export const REGION_INDEX_THRESHOLD = 16;

/**
 * A region covering more chunk columns than this is not indexed: `protect` keeps a region within 64 blocks (at most 25
 * columns), but a row read from a shared file is not bound by it, and indexing a huge box would hang or exhaust memory.
 * Such regions are checked one by one.
 */
const MAX_INDEXED_COLUMNS = 64;

/** One dimension: the regions by chunk column (`chunkX * 2^26 + chunkZ`), and the too-large ones; both list array positions in order. */
interface DimensionIndex {
  readonly columns: Map<number, number[]>;
  readonly large: number[];
}
type RegionIndex = ReadonlyMap<string, DimensionIndex>;

const indexes = new WeakMap<readonly ProtectedRegion[], RegionIndex>();

const chunkOf = (coordinate: number) => Math.floor(coordinate / 16);
const chunkKey = (chunkX: number, chunkZ: number) => chunkX * 0x4000000 + chunkZ;

/** Built once per array: the provider's arrays are frozen and replaced when they change, never edited. */
function indexOf(regions: readonly ProtectedRegion[]): RegionIndex {
  const known = indexes.get(regions);
  if (known !== undefined) return known;
  const byDimension = new Map<string, DimensionIndex>();
  regions.forEach((region, position) => {
    let dimension = byDimension.get(region.dimension);
    if (dimension === undefined) byDimension.set(region.dimension, (dimension = { columns: new Map(), large: [] }));
    const firstX = chunkOf(region.min.x);
    const lastX = chunkOf(region.max.x);
    const firstZ = chunkOf(region.min.z);
    const lastZ = chunkOf(region.max.z);
    if ((lastX - firstX + 1) * (lastZ - firstZ + 1) > MAX_INDEXED_COLUMNS) {
      dimension.large.push(position);
      return;
    }
    for (let chunkX = firstX; chunkX <= lastX; chunkX += 1) {
      for (let chunkZ = firstZ; chunkZ <= lastZ; chunkZ += 1) {
        const key = chunkKey(chunkX, chunkZ);
        const positions = dimension.columns.get(key);
        if (positions === undefined) dimension.columns.set(key, [position]);
        else positions.push(position);
      }
    }
  });
  indexes.set(regions, byDimension);
  return byDimension;
}

/** The number of chunk columns and large regions indexed for these regions; null when they are walked one by one. */
export function regionIndexSize(regions: readonly ProtectedRegion[]): number | null {
  if (regions.length <= REGION_INDEX_THRESHOLD) return null;
  let size = 0;
  for (const dimension of indexOf(regions).values()) size += dimension.columns.size + dimension.large.length;
  return size;
}

/**
 * The owner's own region is skipped, by owner name, case-insensitive. Only a region this bot stored is its own: a peer's
 * region made "for" it is not its to dig.
 */
const exempt = (region: ProtectedRegion, exemptOwner: string | undefined) =>
  exemptOwner !== undefined && !region.peer && sameOwner(region.owner, exemptOwner);

/** The bot's own ground among the rows: the plots and boxes it holds as its own, a leveling margin left out. */
export const ownGroundRows = (regions: readonly ProtectedRegion[], self: string): ProtectedRegion[] =>
  regions.filter((row) => exempt(row, self) && !isLevelingMargin(row));

/** Whether the region's box holds the cell (its dimension and owner not asked). */
export const regionHolds = (region: ProtectedRegion, x: number, y: number, z: number): boolean => {
  const { min, max } = region;
  return x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z;
};

/**
 * A cell a build names as part of a village wall (`village_wall`): another member's village plot does not refuse it on the
 * plot's outer columns, except in a column of `houses` (a member's house is private, owner 2026-12-23).
 */
export interface WallCell {
  readonly houses: readonly Pick<ProtectedRegion, "min" | "max">[];
}

/** A sign claim as a wall reads it (`SignClaim`; a claim of the brain has no door rather than a null one). */
interface ClaimedRoom {
  readonly kind: "structure" | "area";
  readonly door?: BlockCorner | null;
  readonly min: BlockCorner;
  readonly max: BlockCorner;
}

/**
 * The box of a claimed house a wall keeps out of: a closed room's own box; for a house still open (an `area` claim,
 * review 2026-12-28 W3) the 9 x 9 plot on its door, which every closed room's box holds too, since the area is only a
 * reach round the sign, up to the edge of the owner's plot (owner 2026-12-23: the rest of a plot is village ground).
 */
export function claimedHouseBox(claim: ClaimedRoom): Pick<ProtectedRegion, "min" | "max"> {
  return claim.kind === "area" && claim.door ? plotBox("home", claim.door, true) : claim;
}

/** What a wall cell keeps out of as the bot knows it now: the houses others' sign claims give in this dimension. */
export function readWallCell(bot: Bot): WallCell {
  const claims = readSignClaims(bot)?.all(bot.game.dimension) ?? [];
  return { houses: claims.filter((claim) => !claim.own).map(claimedHouseBox) };
}

/**
 * Whether the row is a village plot this bot stored for a member and the cell lies on its outer columns, where the
 * village wall stands. A village row with no plot is a house box.
 */
export function onVillageRing(region: Pick<ProtectedRegion, "village" | "plot" | "peer" | "min" | "max">, cell: Pick<BlockCorner, "x" | "z">): boolean {
  const { min, max } = region;
  return region.village === true && region.plot !== undefined && !region.peer
    && (cell.x === min.x || cell.x === max.x || cell.z === min.z || cell.z === max.z);
}

/** Whether a wall cell passes this row at the cell's column; false for a cell that is no wall cell. */
function opensToWall(region: ProtectedRegion, x: number, z: number, wallCell: WallCell | undefined): boolean {
  return wallCell !== undefined && onVillageRing(region, { x, z })
    && !wallCell.houses.some(({ min, max }) => x >= min.x && x <= max.x && z >= min.z && z <= max.z);
}

/**
 * Whether a village row gives way at the cell to ground of `self`'s own (review 2026-12-28 B1): a member's told plot is
 * stored over the bot's own box (village run H5, both rows stay), so own ground stays own there and the village row keeps
 * what lies outside it. A leveling margin is no ground (`isLevelingMargin`). Only a row stored before the village row
 * counts: the store takes a box over any row, so a later one (a `protect_region` over a member's house) opens nothing.
 */
function givesWayToOwn(region: ProtectedRegion, regions: readonly ProtectedRegion[], self: string | undefined, cell: BlockCorner): boolean {
  return region.village === true && self !== undefined && regionHolds(region, cell.x, cell.y, cell.z)
    && firstRegionAt(regions, region.dimension, cell.x, cell.y, cell.z,
      (row) => !exempt(row, self) || isLevelingMargin(row) || row.regionId >= region.regionId) !== null;
}

/**
 * The first region of this dimension holding the cell, in array order, skipping the regions of `exemptOwner` that this
 * bot stored itself, a village row where one of those holds the cell (`givesWayToOwn`) and, for a `wallCell`, a village
 * plot's outer columns. Above `REGION_INDEX_THRESHOLD` regions a per-array chunk-column index answers it (the same region
 * as the linear walk).
 */
export function protectedRegionAt(
  regions: readonly ProtectedRegion[],
  dimension: string,
  x: number,
  y: number,
  z: number,
  exemptOwner?: string,
  wallCell?: WallCell,
): ProtectedRegion | null {
  return firstRegionAt(regions, dimension, x, y, z, (region) =>
    exempt(region, exemptOwner) || givesWayToOwn(region, regions, exemptOwner, { x, y, z }) || opensToWall(region, x, z, wallCell));
}

/**
 * Every region that refuses `self` at one of the cells, each judged beside the other rows as `protectedRegionAt` judges
 * it: its own rows never, nor a village row where its own ground holds the cell (`givesWayToOwn`).
 */
export function regionsRefusingAt(regions: readonly ProtectedRegion[], dimension: string, cells: readonly BlockCorner[], self: string): ProtectedRegion[] {
  return regions.filter((region) => region.dimension === dimension && !exempt(region, self)
    && cells.some((cell) => regionHolds(region, cell.x, cell.y, cell.z) && !givesWayToOwn(region, regions, self, cell)));
}

/** The first region of this dimension holding the cell that `skip` does not skip: the one walk behind every reader. */
function firstRegionAt(
  regions: readonly ProtectedRegion[],
  dimension: string,
  x: number,
  y: number,
  z: number,
  skip: (region: ProtectedRegion) => boolean,
): ProtectedRegion | null {
  if (regions.length > REGION_INDEX_THRESHOLD) {
    const entry = indexOf(regions).get(dimension);
    if (entry === undefined) return null;
    const matches = (position: number) => !skip(regions[position]!) && regionHolds(regions[position]!, x, y, z);
    const inColumn = (entry.columns.get(chunkKey(chunkOf(x), chunkOf(z))) ?? []).find(matches);
    // The first in array order, as the linear walk: a large region counts only when it comes before the column's match.
    const before = entry.large.find((position) => (inColumn === undefined || position < inColumn) && matches(position));
    const found = before ?? inColumn;
    return found === undefined ? null : regions[found]!;
  }
  for (const region of regions) {
    if (region.dimension !== dimension || skip(region)) continue;
    if (regionHolds(region, x, y, z)) return region;
  }
  return null;
}

/** A region's key in a movement policy's `openRegions`: its holder and its id, since ids belong to one bot's file. */
export function openRegionKey(region: Pick<ProtectedRegion, "heldBy" | "regionId">): string {
  return `${region.heldBy}:${region.regionId}`;
}

/**
 * The regions a policy with `open` still refuses: one frozen array per provider array (the provider replaces its array
 * when the regions change), so priced breaks neither filter again nor rebuild the chunk index built on the array.
 */
export function regionsLeftShut(open: ReadonlySet<string>): (regions: readonly ProtectedRegion[]) => readonly ProtectedRegion[] {
  let source: readonly ProtectedRegion[] | null = null;
  let shut: readonly ProtectedRegion[] = Object.freeze([]);
  return (regions) => {
    if (regions !== source) {
      source = regions;
      shut = Object.freeze(regions.filter((region) => !open.has(openRegionKey(region))));
    }
    return shut;
  };
}

/** Sign text as a prompt quotes it: cut to the sign's line length in characters, then JSON-quoted (it is untrusted). */
export function quotedSignText(text: string): string {
  return JSON.stringify(Array.from(text).slice(0, SIGN_LINE_MAX).join(""));
}

/** The owner of a row as a text quotes it: a sign's text (a `seen` or a village row) is `quotedSignText`, else as stored. */
export function ownerWords(row: Pick<ProtectedRegion, "owner" | "seen" | "village">): string {
  return row.seen === true || row.village === true ? quotedSignText(row.owner) : row.owner;
}

/**
 * A row's label and owner as a text quotes them (collaboration S1c). A `seen` or a village row's owner is a sign's
 * text, so it is `quotedSignText`. A village row's label is too; any other label comes back in single quotes,
 * `'<label>'`, as the descriptions quote it.
 */
export function areaWords(region: Pick<ProtectedRegion, "label" | "owner" | "seen" | "village">): { label: string; owner: string } {
  return {
    label: region.village === true ? quotedSignText(region.label) : `'${region.label}'`,
    owner: ownerWords(region),
  };
}

/** What a description needs; a tool result's region carries no `peer` or `heldBy` and is always this bot's own. */
export type DescribedRegion = Pick<ProtectedRegion, "regionId" | "label" | "owner"> & Partial<Pick<ProtectedRegion, "peer" | "heldBy" | "seen" | "village">>;

/** An own region keeps its id (the model may release it); a peer's is named by its holder, never by an id of another file. */
export function describeProtectedRegion(region: DescribedRegion): string {
  const { label, owner } = areaWords(region);
  return region.peer === true
    ? `${region.heldBy ?? "another bot"}'s protected area ${label} (owner ${owner})`
    : `protected region #${region.regionId} ${label} (owner ${owner})`;
}

/**
 * A region of someone else holding the cell, or null; the bot's own regions never refuse, nor a village farm plot
 * (`isCommunity`), nor a village home of another member when `claimFree` (`isVillageHome`), nor for a `wallCell` a village
 * plot's outer columns. A wall cell is never a claim's cell: with a `wallCell` the claim's pass does not apply, so a
 * wall cell stays refused in another owner's house, a free one included. Read at each call.
 */
export function foreignRegionAt(bot: Bot, cell: BlockCorner, options: RegionReadOptions = {}, wallCell?: WallCell): ProtectedRegion | null {
  const claimOpens = (region: ProtectedRegion) => options.claimFree === true && wallCell === undefined && isVillageHome(region);
  const storageOpens = (region: ProtectedRegion) => options.storage === true && wallCell === undefined && isVillageWarehouse(region);
  const regions = readProtectedRegions(bot);
  return firstRegionAt(regions, bot.game.dimension, cell.x, cell.y, cell.z,
    (region) => exempt(region, bot.username) || givesWayToOwn(region, regions, bot.username, cell)
      || isCommunity(region) || claimOpens(region) || storageOpens(region) || opensToWall(region, cell.x, cell.z, wallCell));
}

/** Any region (own included) holding the cell: for choosers that prefer cells outside every region. */
export function anyRegionAt(bot: Bot, cell: BlockCorner): ProtectedRegion | null {
  return protectedRegionAt(readProtectedRegions(bot), bot.game.dimension, cell.x, cell.y, cell.z);
}

/**
 * The first row holding the cell that is a bed's safe zone: any row but the bot's own farm, pen and warehouse plots, whose open
 * ground is no shelter (review 2026-12-22 SF1), and a village farm plot (`isCommunity`). Their built boxes, the home
 * plot and other owners' rows still count.
 */
export function safeZoneRegionAt(bot: Bot, cell: BlockCorner): ProtectedRegion | null {
  return firstRegionAt(readProtectedRegions(bot), bot.game.dimension, cell.x, cell.y, cell.z,
    (region) => (isOwnPlot(region, bot.username) && region.plot?.kind !== "home") || isCommunity(region));
}

/**
 * The first row holding the cell that blocks the bot there: another owner's row of any kind except a village farm plot
 * (`isCommunity`), or the bot's own row with no plot (a built box). The bot's own plot never blocks, so its animals and
 * its water are free on its own land.
 */
export function blockingRegionAt(bot: Bot, cell: BlockCorner): ProtectedRegion | null {
  return firstRegionAt(readProtectedRegions(bot), bot.game.dimension, cell.x, cell.y, cell.z,
    (region) => isOwnPlot(region, bot.username) || isCommunity(region));
}

/**
 * The region that refuses a route's dig or placement at the cell: the first not owned by `exemptOwner`. With
 * `openOwnPlots` and no owner exempt, the first that blocks the bot (`blockingRegionAt`: its own plots do not). A
 * `wallCell` also passes a village plot's outer columns.
 */
export function routeRefusingRegion(
  bot: Bot,
  regions: readonly ProtectedRegion[],
  cell: BlockCorner,
  exemptOwner: string | undefined,
  openOwnPlots: boolean | undefined,
  wallCell?: WallCell,
): ProtectedRegion | null {
  return firstRegionAt(regions, bot.game.dimension, cell.x, cell.y, cell.z, (region) =>
    (openOwnPlots && exemptOwner === undefined ? isOwnPlot(region, bot.username) : exempt(region, exemptOwner))
    || givesWayToOwn(region, regions, exemptOwner, cell) || opensToWall(region, cell.x, cell.z, wallCell));
}

/** The bot's own home plot holding the cell, or null. */
export function homePlotAt(bot: Bot, cell: BlockCorner): ProtectedRegion | null {
  return readProtectedRegions(bot).find((region) => region.plot?.kind === "home"
    && isOwnPlot(region, bot.username) && region.dimension === bot.game.dimension
    && regionHolds(region, cell.x, cell.y, cell.z)) ?? null;
}

/** Why a placement or dig was refused here, without the action's own words around it. */
export function regionRefusalText(region: ProtectedRegion): string {
  return `inside ${describeProtectedRegion(region)}`;
}

/** How a placement refused for another's region ends: a caller tells that refusal, which stays, from one a retry may pass. */
export const PLACEMENT_REFUSED_END = ": build elsewhere or ask its owner.";

/**
 * The refusal text for a dig or a placement at a cell inside someone else's region, or null when the cell is free to
 * change (outside every region, in the bot's own, or in a village farm plot). The one wording every world change outside navigation's routes
 * uses (plan 2026-11-07-p4-06a-threat T5b), so a model reads the same words wherever the change was refused.
 */
export function regionChangeRefusal(
  bot: Bot,
  cell: BlockCorner,
  change: "dig" | "placement",
  options: RegionReadOptions = {},
  wallCell?: WallCell,
): string | null {
  if (change === "dig" && isRecordedLifeSavingBlock(bot, cell)) return null;
  const region = foreignRegionAt(bot, cell, options, wallCell);
  if (region === null) return null;
  const where = `(${cell.x}, ${cell.y}, ${cell.z}) is ${regionRefusalText(region)}`;
  return change === "dig"
    ? `Dig cell ${where}: dig elsewhere or ask its owner.`
    : `Placement cell ${where}${PLACEMENT_REFUSED_END}`;
}

/**
 * The cells in the order a chooser should try them: outside every region, then in the bot's own, then in someone
 * else's (which the placement core refuses). Stable inside each group.
 */
export function cellsOutsideRegionsFirst<T extends BlockCorner>(bot: Bot, cells: readonly T[]): T[] {
  const regions = readProtectedRegions(bot);
  const rank = (cell: BlockCorner): number => {
    if (protectedRegionAt(regions, bot.game.dimension, cell.x, cell.y, cell.z) === null) return 0;
    return protectedRegionAt(regions, bot.game.dimension, cell.x, cell.y, cell.z, bot.username) === null ? 1 : 2;
  };
  return cells
    .map((cell, index) => ({ cell, index, rank: rank(cell) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ cell }) => cell);
}
