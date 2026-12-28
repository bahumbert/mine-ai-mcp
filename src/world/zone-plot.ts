/** What the zone pass works on: a plot, a chain of them, the boxes already taken, and the tests of one plot or box. */
import { cellKey } from "../utils/index.js";
import { isGroundPlot, isLevelingMargin, plotBox, plotGap, sameOwner, standsBeside, type PlotBox, type PlotKind } from "./plots.js";
import type { BlockCorner, ProtectedRegion } from "./protected-regions.js";

/** How far from the feet a plot may be for the farms and pens beside it to be read, in blocks (spec D2). */
export const ZONE_REACH = 48;
/** The label of a free house's row: what tells it from a claimed home's (spec D3). */
export const FREE_HOUSE_LABEL = "house";

/** What a plot's row is written from. */
export interface PlotWrite {
  readonly kind: PlotKind;
  readonly label: string;
  /** The claim naming the plot: signer and box, cut clear of the bot's own rows (null: door on them). None: the world showed it. */
  readonly claim?: { readonly owner: string; readonly claimBox: PlotBox | null; readonly pending: boolean };
}

/** A plot a chain runs through: a signed door, a free house, farm or pen, a stored row or a release record. */
export interface ZonePlot {
  readonly centre: BlockCorner;
  readonly box: PlotBox;
  /** The normal home plot on the door of a home of the bot's own or a told one: a small home meets found land as it does. */
  readonly contact?: PlotBox;
  /** The other player or bot whose sign names it; null where none does. */
  readonly signer: string | null;
  /** The bot's own home plot or a row it was told: its chain is the bot's village (spec D7). */
  readonly member: boolean;
  /** What to write for it; null where it only links: a stored row, a release, or a home the bot signed for another. */
  readonly write: PlotWrite | null;
  /** A pen's roundings of one ring, the lower first: of those that link, the lowest touching the chain, else the lowest. */
  readonly roundings?: readonly ZonePlot[];
  /** The seen row stored for this plot: its village flag follows its chain (spec D7). */
  readonly seenRow?: ProtectedRegion;
  /** A loose sign home (spec D7): it judges the rows of its chain but gives no owner to a farm or pen (spec D4). */
  readonly loose?: boolean;
  /** A farm or pen (`isGroundPlot`); every other plot is a house, and the two sorts keep each other out nowhere. */
  readonly ground: boolean;
}

/** A chain of linked plots holding a signed home, in chain order; `owner`: the signer of its first plot. */
export interface ZoneChain {
  readonly owner: string;
  readonly plots: readonly ZonePlot[];
}

/** The order of two plots that nothing else tells apart: by x, then z, then height. */
export const byPlace = (a: ZonePlot, b: ZonePlot): number => a.centre.x - b.centre.x || a.centre.z - b.centre.z || a.centre.y - b.centre.y;

/** Whether the columns of the box overlap one of the others. */
export const overlaps = (box: PlotBox, others: readonly PlotBox[]): boolean => others.some((other) => plotGap(other, box) === -1);

/** Whether the box holds the cell. */
export const holds = ({ min, max }: PlotBox, { x, y, z }: BlockCorner): boolean =>
  x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z;

/** The seen plain box stored for the house of that owner at this door: the claim's very box, or one an earlier claim left. */
export const seenBoxOfDoor = (regions: readonly ProtectedRegion[], owner: string, door: BlockCorner): ProtectedRegion | undefined =>
  regions.find((region) => region.seen === true && region.plot === undefined && sameOwner(region.owner, owner) && holds(region, door));

/** Whether two boxes have the same corners. */
export const isSameBox =(a: PlotBox, b: PlotBox): boolean => cellKey(a.min) === cellKey(b.min) && cellKey(a.max) === cellKey(b.max);

/** A plot the world showed, not a sign claim: it gives way to an overlap of its own sort. */
export const isFound = ({ write }: ZonePlot): boolean => write !== null && write.claim === undefined;

/** A free house, farm or pen: nobody signs it. */
export function foundPlot(kind: PlotKind, label: string, centre: BlockCorner): ZonePlot {
  return { centre, box: plotBox(kind, centre), signer: null, member: false, ground: isGroundPlot(kind), write: { kind, label } };
}

/** A row the bot was told as a village row, not one it saw (spec D7). */
export const isTold = (region: ProtectedRegion): boolean => region.village === true && region.seen !== true;

/** The boxes a plot of each sort gives way to (spec D3): those of its own sort, and the bot's own rows. */
export interface TakenBoxes {
  readonly ground: PlotBox[];
  readonly house: PlotBox[];
}

/**
 * What the stored rows take: every row but one a plot the pass read would stand beside (`standsBeside`), and no leveling
 * margin, which is no ground.
 */
export function takenBy(regions: readonly ProtectedRegion[], self: string): TakenBoxes {
  const of = (kind: PlotKind): PlotBox[] => regions.filter((row) => !isLevelingMargin(row) && !standsBeside(row, { kind, self, seen: true }));
  return { ground: of("farm"), house: of("home") };
}

export const boxesOf = (taken: TakenBoxes, ground: boolean): PlotBox[] => (ground ? taken.ground : taken.house);
