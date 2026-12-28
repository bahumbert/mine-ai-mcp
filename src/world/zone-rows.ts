/** What a zone pass asks of the store: the seen rows to add for its chains, those no chain keeps, and the village flags. */
import type { Bot } from "mineflayer";
import type { PlotRegionRequest, RegionRequest } from "../bot-data/protected-regions.js";
import { cellKey } from "../utils/index.js";
import { sameOwner, type PlotBox } from "./plots.js";
import { regionHolds, type BlockCorner, type ProtectedRegion, type ReleasedSeen } from "./protected-regions.js";
import { nearestSigner } from "./zone-chains.js";
import { isAreaLoaded } from "./zone-ground.js";
import { boxesOf, FREE_HOUSE_LABEL, holds, isSameBox, overlaps, takenBy, type PlotWrite, type TakenBoxes, type ZoneChain, type ZonePlot } from "./zone-plot.js";

const SEEN_REASON = "a signed home seen here";

/** What a pass asks of the store: rows to add in chain order, row ids to drop, village flags to set. */
export interface ZonePassResult {
  readonly add: (PlotRegionRequest | RegionRequest)[];
  readonly drop: number[];
  readonly village: { readonly regionId: number; readonly village: boolean }[];
}

/** A row to write for a plot, without the fields every row of a pass shares. */
type PlotRow =
  | Pick<PlotRegionRequest, "kind" | "centre" | "owner" | "label">
  | Pick<RegionRequest, "min" | "max" | "door" | "owner" | "label">;

/** Whether the store holds a row of `owner` over exactly that box, which it would answer as existing. */
function isStored(regions: readonly ProtectedRegion[], owner: string, box: PlotBox): boolean {
  return regions.some((region) => sameOwner(region.owner, owner) && isSameBox(region, box));
}

/** Whether the store holds the box of this door: the claim's very box, or a seen one an earlier claim of the door left. */
function isBoxStored(regions: readonly ProtectedRegion[], owner: string, claimBox: PlotBox, door: BlockCorner): boolean {
  return isStored(regions, owner, claimBox) || regions.some(
    (region) => region.seen === true && region.plot === undefined && sameOwner(region.owner, owner) && regionHolds(region, door.x, door.y, door.z),
  );
}

/**
 * Whether that owner released this plot (spec D5): the record of its kind at its middle, a plain box's record being a
 * house's. An even pen is one ring under two middles: a record at either keeps it out. A claimed house also stays out for a
 * record at any door its claim's room holds.
 */
function isReleased(released: readonly ReleasedSeen[], owner: string, plot: ZonePlot, { kind, claim }: PlotWrite): boolean {
  const middles = new Set((plot.roundings ?? [plot]).map(({ centre }) => cellKey(centre)));
  return released.some((row) => (row.kind ?? "home") === kind && sameOwner(row.owner, owner)
    && (middles.has(cellKey(row.centre)) || (claim?.claimBox != null && holds(claim.claimBox, row.centre))));
}

/**
 * The row to write for a plot of a chain, with the box it takes: the plot, or the claim's box where a claimed home's
 * columns are taken (spec D3). Null where it only links, is stored or released, or has no room.
 */
function plotRow(
  plot: ZonePlot,
  chainOwner: string,
  known: { readonly regions: readonly ProtectedRegion[]; readonly released: readonly ReleasedSeen[] },
  taken: TakenBoxes,
): { row: PlotRow; box: PlotBox } | null {
  const { write, centre, box } = plot;
  if (write === null) return null;
  const { kind, label, claim } = write;
  const owner = claim?.owner ?? chainOwner;
  if (isReleased(known.released, owner, plot, write) || isStored(known.regions, owner, box)) return null;
  if (!overlaps(box, boxesOf(taken, plot.ground))) return { box, row: { kind, centre, owner, label } };
  if (!claim?.claimBox || isBoxStored(known.regions, owner, claim.claimBox, centre)) return null;
  const { min, max } = claim.claimBox;
  return { box: claim.claimBox, row: { min, max, door: centre, owner, label } };
}

/** Whether the chain is the bot's village: it holds a home of its own or a row it was told (spec D7). */
const isVillage = (chain: ZoneChain): boolean => chain.plots.some((plot) => plot.member);

/** A free house, farm or pen: nobody signs it, so its row holds only while a chain of signed land reaches it. */
const holdsByChain = ({ plot, label }: ProtectedRegion): boolean => plot !== undefined && (plot.kind !== "home" || label === FREE_HOUSE_LABEL);

/**
 * A seen free house, farm or pen whose owner is not the one it should have (spec D7, D4) is written again from its own row,
 * with no world read: a free house for a signed home of its chain, a farm or pen for its nearest signer. While its box is not
 * all loaded the row stays, so nothing is written over it.
 */
export function handOver(chain: ZoneChain): ZoneChain {
  const signers = new Set(chain.plots.flatMap(({ signer }) => (signer === null ? [] : [signer.toLowerCase()])));
  const plots = chain.plots.map((plot) => {
    const row = plot.seenRow;
    if (row?.plot === undefined || !holdsByChain(row)) return plot;
    const right = row.plot.kind === "home" ? signers.has(row.owner.toLowerCase()) : sameOwner(row.owner, nearestSigner(plot, chain));
    if (right) return plot;
    return { ...plot, write: { kind: row.plot.kind, label: row.label } };
  });
  return { ...chain, plots };
}

/** The seen free houses, farms and pens that no chain keeps as they are: unreached, or handed to another owner. */
export function unkeptRows(bot: Bot, chains: readonly ZoneChain[], regions: readonly ProtectedRegion[]): Set<number> {
  const kept = new Set(chains.flatMap(({ plots }) =>
    plots.flatMap(({ seenRow, write }) => (seenRow !== undefined && write === null ? [seenRow.regionId] : []))));
  const unkept = regions.filter((row) => row.seen === true && holdsByChain(row) && !kept.has(row.regionId) && isAreaLoaded(bot, row));
  return new Set(unkept.map((row) => row.regionId));
}

/** The village flags to set: each seen row a chain keeps takes its chain's (spec D7). */
export function villageFlags(chains: readonly ZoneChain[], dropped: ReadonlySet<number>): ZonePassResult["village"] {
  return chains.flatMap((chain) => {
    const village = isVillage(chain);
    return chain.plots.flatMap(({ seenRow }) => {
      if (seenRow === undefined || dropped.has(seenRow.regionId) || (seenRow.village === true) === village) return [];
      return [{ regionId: seenRow.regionId, village }];
    });
  });
}

/**
 * The seen rows of the chains, in chain order. A free house, farm or pen takes its chain's owner (spec D4). A row is a
 * village row where the chain that judges the stored rows holding its plots is one (spec D7).
 */
export function zoneAdds(
  chains: readonly ZoneChain[],
  judged: readonly ZoneChain[],
  known: { readonly regions: readonly ProtectedRegion[]; readonly released: readonly ReleasedSeen[]; readonly self: string; readonly dimension: string },
): ZonePassResult["add"] {
  const { regions, self, dimension } = known;
  const add: ZonePassResult["add"] = [];
  const taken = takenBy(regions, self);
  const villagePlots = new Set(judged.filter(isVillage).flatMap(({ plots }) => plots));
  for (const chain of chains) {
    const village = chain.plots.some((plot) => villagePlots.has(plot)) ? { village: true } : {};
    for (const plot of chain.plots) {
      const owner = plot.write !== null && plot.write.kind !== "home" ? nearestSigner(plot, chain) : chain.owner;
      const found = plotRow(plot, owner, known, taken);
      if (found === null) continue;
      add.push({ ...found.row, dimension, reason: SEEN_REASON, createdBy: self, seen: true, ...village });
      boxesOf(taken, plot.ground).push(found.box);
    }
  }
  return add;
}
