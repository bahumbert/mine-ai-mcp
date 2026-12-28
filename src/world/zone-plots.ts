/**
 * The zone pass (collaboration S1c, spec D2-D5, D7): from the claims, signs, stored rows and releases a bot knows, the
 * homes, farms and pens of every signed zone to store as seen rows, the seen rows that are no longer there, and the
 * village flag of the others. Claims, signs and rows count wherever the bot stands, and who signs is read from the
 * remembered signs too, since a broken or unloaded door leaves no claim; new farms and pens are read from the world only
 * beside a zone plot near its feet, and a stored row is dropped only with every chunk of its box loaded.
 */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { PlotRegionRequest, RegionRequest } from "../bot-data/protected-regions.js";
import { isOwnClaim, type StoredClaim, type StoredSign } from "../bot-data/sign-claims.js";
import { cellKey } from "../utils/index.js";
import { boxClearOf, isGroundPlot, PLOT_CONTACT, PLOT_SIDE, plotBox, plotGap, sameOwner, sharedSide, standsBeside, type PlotBox, type PlotKind } from "./plots.js";
import { isOwnPlot, ownRows, regionHolds,type BlockCorner, type ProtectedRegion, type ReleasedSeen } from "./protected-regions.js";
import { doorBeside, isDoorSearchLoaded, signOwner, signStandsBeside } from "./sign-claim.js";
import { farmWaters, holdsPenRing, holdsTilledSoil, isAreaLoaded, penMiddles } from "./zone-ground.js";

/** How far from the feet a plot may be for the farms and pens beside it to be read, in blocks (spec D2). */
export const ZONE_REACH = 48;
/** The longest side a fence ring may span and still be a pen, in blocks (spec D3). */
export const MAX_PEN_SPAN = 13;

/** How far from the feet soil and gates are searched: no farm or pen beside a plot in reach lies farther. */
const GROUND_RADIUS = ZONE_REACH + PLOT_SIDE.home + PLOT_SIDE.pen;

const SEEN_REASON = "a signed home seen here";
/** The label of a free house's row: what tells it from a claimed home's (spec D3). */
const FREE_HOUSE_LABEL = "house";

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

/** What a plot's row is written from. */
interface PlotWrite {
  readonly kind: PlotKind;
  readonly label: string;
  /** The claim naming the plot: signer and box, cut clear of the bot's own rows (null: its door is on them). Without one the world showed it, and it takes its chain's owner. */
  readonly claim?: { readonly owner: string; readonly claimBox: PlotBox | null; readonly pending: boolean };
}

/** A plot a chain runs through: a signed door, a free house, farm or pen, a stored row or a release record. */
interface ZonePlot {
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
interface ZoneChain {
  readonly owner: string;
  readonly plots: readonly ZonePlot[];
}

/** A row to write for a plot, without the fields every row of a pass shares. */
type PlotRow =
  | Pick<PlotRegionRequest, "kind" | "centre" | "owner" | "label">
  | Pick<RegionRequest, "min" | "max" | "door" | "owner" | "label">;

/** The order of two plots that nothing else tells apart: by x, then z, then height. */
const byPlace = (a: ZonePlot, b: ZonePlot): number => a.centre.x - b.centre.x || a.centre.z - b.centre.z || a.centre.y - b.centre.y;

/** Whether the columns of the box overlap one of the others. */
const overlaps = (box: PlotBox, others: readonly PlotBox[]): boolean => others.some((other) => plotGap(other, box) === -1);

/** Whether the box holds the cell. */
const holds = ({ min, max }: PlotBox, { x, y, z }: BlockCorner): boolean =>
  x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z;

/** The box with one block more on every side. */
const grownByOne = ({ min, max }: PlotBox): PlotBox =>
  ({ min: { x: min.x - 1, y: min.y - 1, z: min.z - 1 }, max: { x: max.x + 1, y: max.y + 1, z: max.z + 1 } });

/** A plot the world showed, not a sign claim: it gives way to an overlap of its own sort. */
const isFound = ({ write }: ZonePlot): boolean => write !== null && write.claim === undefined;

/** A free house, farm or pen: nobody signs it. */
function foundPlot(kind: PlotKind, label: string, centre: BlockCorner): ZonePlot {
  return { centre, box: plotBox(kind, centre), signer: null, member: false, ground: isGroundPlot(kind), write: { kind, label } };
}

/** A row the bot was told as a village row, not one it saw (spec D7). */
const isTold = (region: ProtectedRegion): boolean => region.village === true && region.seen !== true;

/** A home of the bot's own or told as a village row meets found land as the normal home plot on its door does (small-homes D7). */
const homeContact = (region: ProtectedRegion | undefined, centre: BlockCorner, self: string): Pick<ZonePlot, "contact"> =>
  region !== undefined && region.plot?.kind === "home" && (isTold(region) || isOwnPlot(region, self)) ? { contact: plotBox("home", centre) } : {};

/**
 * The doors others' signs name (spec D3), one plot for each owner of a door: the home plot held on it, a small home's row
 * included, else a normal one. A home the bot signed for another is not written, whatever other sign of that owner names
 * its door, so the building goes on. A door a told plain box holds is a member's (spec D7).
 */
function claimedHomes(claims: readonly StoredClaim[], self: string, regions: readonly ProtectedRegion[], warehouses: readonly ProtectedRegion[]): ZonePlot[] {
  const toldBoxes = regions.filter((region) => isTold(region) && region.plot === undefined);
  const homes = new Map<string, ZonePlot>();
  for (const claim of claims) {
    const { door, owner } = claim;
    if (door === null || sameOwner(owner, self)) continue;
    const key = `${cellKey(door)},${owner.toLowerCase()}`;
    if (homes.get(key)?.write === null) continue;
    // A door in a warehouse plot derives no home plot (collaboration S3 D1): its claim links and writes no row.
    const inWarehouse = warehouses.some((region) => regionHolds(region, door.x, door.y, door.z));
    const write: PlotWrite | null = isOwnClaim(claim, self) || inWarehouse
      ? null
      : { kind: "home", label: "home", claim: { owner, claimBox: boxClearOf({ min: claim.min, max: claim.max }, door, ownRows(regions, self)), pending: claim.pending } };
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
function storedPlots(regions: readonly ProtectedRegion[], evidence: SignEvidence): ZonePlot[] {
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
function releasedPlots(released: readonly ReleasedSeen[], evidence: SignEvidence): ZonePlot[] {
  return released.map(({ kind, centre, owner }) => {
    const signer = kind === null || kind === "home" ? doorSigner(centre, owner, evidence) : null;
    return { centre, box: plotBox(kind ?? "home", centre), signer, member: false, ground: isGroundPlot(kind), write: null };
  });
}

/**
 * The homes others' signs give with no claim and no door known (spec D7): a sign this bot placed, one whose door may be
 * in an unloaded cell, and one by a told box of its owner, which keeps no door. They count for drops and village flags only.
 */
function looseSignHomes(bot: Bot, toldBoxes: readonly ProtectedRegion[], { claims, signs, self }: SignEvidence): ZonePlot[] {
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

/** A free house's sign: line 1 empty, another line written (spec D3). */
function isFreeHouseSign({ front }: StoredSign): boolean {
  const [first = "", ...rest] = front;
  return first.trim() === "" && rest.some((line) => line.trim() !== "");
}

/** The free houses: a door beside a free sign that no claim names. */
function freeHouses(bot: Bot, signs: readonly StoredSign[], claims: readonly StoredClaim[]): ZonePlot[] {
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

/**
 * Whether a plot nobody signs, off a home's own box, lies in or beside the normal plot the home meets land as (`contact`):
 * a farm, pen or free house, found or stored, so a row one pass wrote is reached by the next.
 */
function meetsContact({ box, contact }: ZonePlot, unsigned: ZonePlot): boolean {
  if (contact === undefined || unsigned.signer !== null || plotGap(box, unsigned.box) === -1) return false;
  return plotGap(contact, unsigned.box) === -1 || sharedSide(contact, unsigned.box) >= PLOT_CONTACT;
}

/**
 * Whether two plots touch, as a farm or pen takes its owner (spec D4): a shared side; two signed or stored houses also on
 * an overlap; a plot nobody signs also by the normal plot of a small home of the bot's own or told as a village row. The
 * same for a farm or pen just found and for its stored row, so no overlap of one counts here.
 */
function touches(a: ZonePlot, b: ZonePlot): boolean {
  if (sharedSide(a.box, b.box) >= PLOT_CONTACT || meetsContact(a, b) || meetsContact(b, a)) return true;
  return !a.ground && !b.ground && !isFound(a) && !isFound(b) && plotGap(a.box, b.box) === -1;
}

/** Whether they touch, or a farm or pen lies under a house's square. */
const touchesOrLiesUnder = (a: ZonePlot, b: ZonePlot): boolean => touches(a, b) || (a.ground !== b.ground && plotGap(a.box, b.box) === -1);

/** Whether two plots are of one zone (spec D3): the above, or two signed or stored plots that overlap. */
function linked(a: ZonePlot, b: ZonePlot): boolean {
  return touchesOrLiesUnder(a, b) || (!isFound(a) && !isFound(b) && plotGap(a.box, b.box) === -1);
}

/** The farms and pens around the feet: the world is read at the first call and kept, not at all without one. */
function groundReader(bot: Bot): () => readonly ZonePlot[] {
  let plots: ZonePlot[] | undefined;
  return () => (plots ??= groundPlots(bot, bot.entity.position.floored()));
}

/** The boxes a plot of each sort gives way to (spec D3): those of its own sort, and the bot's own rows. */
interface TakenBoxes {
  readonly ground: PlotBox[];
  readonly house: PlotBox[];
}

/** What the stored rows take: every row but one a plot the pass read would stand beside (`standsBeside`). */
function takenBy(regions: readonly ProtectedRegion[], self: string): TakenBoxes {
  const of = (kind: PlotKind): PlotBox[] => regions.filter((row) => !standsBeside(row, { kind, self, seen: true }));
  return { ground: of("farm"), house: of("home") };
}

const boxesOf = (taken: TakenBoxes, ground: boolean): PlotBox[] => (ground ? taken.ground : taken.house);

/**
 * The farms and pens linked to a chain plot within ZONE_REACH of the feet, each given once (spec D2). One overlapping a
 * box of `taken` is none.
 */
function groundReveal(feet: Vec3, ground: () => readonly ZonePlot[], taken: readonly PlotBox[]): (plot: ZonePlot) => ZonePlot[] {
  let unread: Set<ZonePlot> | undefined;
  return (plot) => {
    if (Math.hypot(plot.centre.x - feet.x, plot.centre.z - feet.z) > ZONE_REACH) return [];
    unread ??= new Set(ground().filter((found) => !overlaps(found.box, taken)));
    const beside = [...unread].filter((found) => linked(plot, found));
    for (const found of beside) unread.delete(found);
    return beside;
  };
}

/**
 * The plot a chain takes next: the nearest to a plot it links to, ties by place. A found plot overlapping one of its sort
 * a chain holds is none: it leaves both sets and links nothing, so every pass builds the same chains. Of a pen's roundings
 * it takes the lowest that touches the chain, else the lowest (under a house's square).
 */
function nextPlot(chain: readonly ZonePlot[], reached: Map<ZonePlot, number>, rest: Set<ZonePlot>, held: TakenBoxes): ZonePlot | undefined {
  const fits = (plot: ZonePlot): boolean => !isFound(plot) || !overlaps(plot.box, boxesOf(held, plot.ground));
  // At one place, a plot to write goes before the record or row that only links, so its neighbours follow it.
  const linksOnly = (plot: ZonePlot): number => Number(plot.write === null);
  for (const [plot] of [...reached].sort(([a, near], [b, far]) => near - far || byPlace(a, b) || linksOnly(a) - linksOnly(b))) {
    if (fits(plot)) {
      const open = plot.roundings?.filter((rounding) => reached.has(rounding) && fits(rounding)) ?? [];
      return open.find((rounding) => chain.some((link) => touches(link, rounding))) ?? open[0] ?? plot;
    }
    reached.delete(plot);
    rest.delete(plot);
  }
  return undefined;
}

/** What the chains of a pass share: the farms and pens beside a plot, and the boxes of the found plots already chained. */
interface ZoneGround {
  readonly reveal: (plot: ZonePlot) => ZonePlot[];
  readonly held: TakenBoxes;
}

/** The chain from `start`: each time the next plot linked to it. Takes its plots out of `rest`. */
function chainFrom(start: ZonePlot, rest: Set<ZonePlot>, { reveal, held }: ZoneGround): ZonePlot[] {
  const chain: ZonePlot[] = [];
  /** The plots linked to the chain, each with its distance to the nearest plot it links to. */
  const reached = new Map<ZonePlot, number>();
  const reach = (from: ZonePlot, plot: ZonePlot): void => {
    if (!linked(from, plot)) return;
    const distance = Math.hypot(from.centre.x - plot.centre.x, from.centre.z - plot.centre.z);
    reached.set(plot, Math.min(reached.get(plot) ?? Infinity, distance));
  };
  let next: ZonePlot | undefined = start;
  while (next !== undefined) {
    chain.push(next);
    rest.delete(next);
    reached.delete(next);
    if (isFound(next)) boxesOf(held, next.ground).push(next.box);
    for (const plot of rest) reach(next, plot);
    for (const plot of reveal(next)) {
      rest.add(plot);
      for (const link of chain) reach(link, plot);
    }
    next = nextPlot(chain, reached, rest, held);
  }
  return chain;
}

/** The chains holding a signed home, each from its signed home first by place, so that every pass builds the same. */
function zoneChains(plots: readonly ZonePlot[], reveal: (plot: ZonePlot) => ZonePlot[]): ZoneChain[] {
  const rest = new Set(plots);
  const ground: ZoneGround = { reveal, held: { ground: [], house: [] } };
  const chains: ZoneChain[] = [];
  for (const start of [...plots].sort(byPlace)) {
    if (start.signer !== null && rest.has(start)) chains.push({ owner: start.signer, plots: chainFrom(start, rest, ground) });
  }
  return chains;
}

const isSameBox = (a: PlotBox, b: PlotBox): boolean => cellKey(a.min) === cellKey(b.min) && cellKey(a.max) === cellKey(b.max);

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
 * The owner of a farm or pen of a chain (spec D4): the signed home it touches, through the chain; with none, one whose
 * square it lies under; with neither, the chain's owner. So a square read off a sign takes no farm from the home beside it.
 * The loose sign homes are walked through only last: the chains that write rows do not hold them, so both read alike.
 */
function nearestSigner(plot: ZonePlot, chain: ZoneChain): string {
  const written: ZoneChain = { ...chain, plots: chain.plots.filter((other) => other.loose !== true) };
  return signerThrough(touches, plot, written) ?? signerThrough(touchesOrLiesUnder, plot, written)
    ?? signerThrough(touchesOrLiesUnder, plot, chain) ?? chain.owner;
}

/** The signer of the signed home fewest steps of `joins` away from the plot, ties by place; a loose sign home gives none. */
function signerThrough(joins: (a: ZonePlot, b: ZonePlot) => boolean, plot: ZonePlot, chain: ZoneChain): string | null {
  const reached = new Set<ZonePlot>([plot]);
  let level: readonly ZonePlot[] = [plot];
  while (level.length > 0) {
    // A loose home is skipped: handOver also runs on the judged chains, which hold loose homes (spec D7), and a farm
    // touching only a loose home must go on to the signed home beyond it, not take the loose home's signer.
    const signed = level.filter((next) => next.signer !== null && next.loose !== true).sort(byPlace)[0];
    if (signed?.signer) return signed.signer;
    const next = chain.plots.filter((candidate) => !reached.has(candidate) && level.some((from) => joins(from, candidate))).sort(byPlace);
    for (const candidate of next) reached.add(candidate);
    level = next;
  }
  return null;
}

/**
 * A seen free house, farm or pen whose owner is not the one it should have (spec D7, D4) is written again from its own row,
 * with no world read: a free house for a signed home of its chain, a farm or pen for its nearest signer. While its box is not
 * all loaded the row stays, so nothing is written over it.
 */
function handOver(chain: ZoneChain): ZoneChain {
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
function unkeptRows(bot: Bot, chains: readonly ZoneChain[], regions: readonly ProtectedRegion[]): Set<number> {
  const kept = new Set(chains.flatMap(({ plots }) =>
    plots.flatMap(({ seenRow, write }) => (seenRow !== undefined && write === null ? [seenRow.regionId] : []))));
  const unkept = regions.filter((row) => row.seen === true && holdsByChain(row) && !kept.has(row.regionId) && isAreaLoaded(bot, row));
  return new Set(unkept.map((row) => row.regionId));
}

/** The village flags to set: each seen row a chain keeps takes its chain's (spec D7). */
function villageFlags(chains: readonly ZoneChain[], dropped: ReadonlySet<number>): ZonePassResult["village"] {
  return chains.flatMap((chain) => {
    const village = isVillage(chain);
    return chain.plots.flatMap(({ seenRow }) => {
      if (seenRow === undefined || dropped.has(seenRow.regionId) || (seenRow.village === true) === village) return [];
      return [{ regionId: seenRow.regionId, village }];
    });
  });
}

/** What the seen rows' homes and boxes are judged against. */
interface SignEvidence {
  readonly claims: readonly StoredClaim[];
  readonly signs: readonly StoredSign[];
  readonly signed: readonly ZonePlot[];
  readonly self: string;
}

/** Whether a remembered sign passing `names` stands beside the door, its claim naming no other door. */
function signStandsAt(door: BlockCorner, { claims, signs }: SignEvidence, names: (sign: StoredSign) => boolean): boolean {
  const namesAnotherDoor = ({ position }: StoredSign): boolean =>
    claims.some((claim) => claim.door !== null && cellKey(claim.sign) === cellKey(position) && cellKey(claim.door) !== cellKey(door));
  return signs.some((sign) => names(sign) && signStandsBeside(door, sign.position) && !namesAnotherDoor(sign));
}

/** Whether the sign's front names that owner. */
const frontNames = ({ front }: StoredSign, owner: string): boolean => sameOwner(signOwner(front) ?? "", owner);

/** The other owner a home at this door is signed for: one whose remembered sign stands beside it, claim or not (spec D7). */
function doorSigner(door: BlockCorner, owner: string, evidence: SignEvidence): string | null {
  const signed = !sameOwner(owner, evidence.self) && signStandsAt(door, evidence, (sign) => frontNames(sign, owner));
  return signed ? owner : null;
}

/** Whether the claim the pass would write for a box's door, not pending, has other corners: the room changed (spec D5). */
function isBoxOutgrown(row: ProtectedRegion, door: BlockCorner, signed: readonly ZonePlot[]): boolean {
  const home = signed.find((plot) => cellKey(plot.centre) === cellKey(door) && plot.signer !== null && sameOwner(plot.signer, row.owner));
  const claim = home?.write?.claim;
  return claim?.claimBox != null && !claim.pending && !isSameBox(row, claim.claimBox);
}

/** Whether the signs and claims no longer give a seen home, free house or plain box its row (spec D5). */
function isSignLost(row: ProtectedRegion, door: BlockCorner, evidence: SignEvidence): boolean {
  // A sign of the bot's own on the door naming the owner: it is building there for them (spec D3).
  const ownSign = evidence.claims.some((claim) =>
    claim.door !== null && cellKey(claim.door) === cellKey(door) && sameOwner(claim.owner, row.owner) && isOwnClaim(claim, evidence.self));
  if (ownSign) return true;
  if (row.label === FREE_HOUSE_LABEL) return !signStandsAt(door, evidence, isFreeHouseSign);
  // A sign read again (read_signs) has its new text before its claim is computed again. The adds come from the claim, so
  // the row stays while either names the owner: dropping it would add it back on every pass.
  const namesOwner = (sign: StoredSign): boolean =>
    frontNames(sign, row.owner)
    || evidence.claims.some((claim) => cellKey(claim.sign) === cellKey(sign.position) && sameOwner(claim.owner, row.owner));
  if (!signStandsAt(door, evidence, namesOwner)) return true;
  return row.plot === undefined && isBoxOutgrown(row, door, evidence.signed);
}

/** Whether a seen row is no longer there (spec D5): a farm or pen by the world, a home or box by its signs. */
function isGone(bot: Bot, row: ProtectedRegion, evidence: SignEvidence): boolean {
  if (row.plot?.kind === "farm") return !holdsTilledSoil(bot, row, row.plot.centre.y);
  if (row.plot?.kind === "pen") return !holdsPenRing(bot, row, row.plot.centre.y);
  const door = row.plot?.centre ?? row.door;
  // A plain box that kept no door has nothing to be judged by.
  return door !== undefined && isSignLost(row, door, evidence);
}

/**
 * The seen rows of the chains, in chain order. A free house, farm or pen takes its chain's owner (spec D4). A row is a
 * village row where the chain that judges the stored rows holding its plots is one (spec D7).
 */
function zoneAdds(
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

/** The plots of a pass: claimed homes, stored and released rows, free houses, and the homes of signs with no claim. */
interface ZonePlotSources {
  readonly signed: readonly ZonePlot[];
  readonly stored: readonly ZonePlot[];
  readonly houses: readonly ZonePlot[];
  readonly loose: readonly ZonePlot[];
}

/**
 * The rows to add for the zones of `plots`, with the chains that judge the stored rows and the rows those do not keep.
 * The loose sign homes are in the judging chains only: no row is written for them or under their name. A claim's box
 * written as a plain box takes its ground from free houses, as a stored row does on the next pass: the chains are built
 * again until no free house lies on one, so every pass links the same. A farm or pen and another's house keep each other
 * out nowhere (`standsBeside`).
 */
function zoneRows(
  bot: Bot,
  plots: ZonePlotSources,
  known: Parameters<typeof zoneAdds>[2],
): { add: ZonePassResult["add"]; judged: ZoneChain[]; unkept: Set<number> } {
  const ground = groundReader(bot);
  const feet = bot.entity.position.floored();
  // A plot the world shows is signed for nobody: it gives way to what the stored rows take from its sort, a free house
  // also to every home signed at its door, by a claim or by a sign alone.
  const signedHomes = [...plots.signed, ...plots.stored.filter((plot) => plot.signer !== null)];
  const taken = takenBy(known.regions, known.self);
  taken.house.push(...signedHomes.map((plot) => plot.box));
  for (;;) {
    const houses = plots.houses.filter((plot) => !overlaps(plot.box, taken.house));
    const chainsWith = (more: readonly ZonePlot[]): ZoneChain[] =>
      zoneChains([...plots.signed, ...plots.stored, ...houses, ...more], groundReveal(feet, ground, taken.ground)).map(handOver);
    const chains = chainsWith([]);
    const judged = plots.loose.length === 0 ? chains : chainsWith(plots.loose);
    const unkept = unkeptRows(bot, judged, known.regions);
    const add = zoneAdds(chains, judged, { ...known, regions: known.regions.filter((row) => !unkept.has(row.regionId)) });
    const newBoxes = add.flatMap((row) => ("min" in row && !taken.house.some((box) => isSameBox(box, row)) ? [row] : []));
    if (newBoxes.length === 0) return { add, judged, unkept };
    taken.house.push(...newBoxes);
  }
}

/** What the store is to write for this dimension's signed zones; the pass itself writes nothing. */
export function zonePass(bot: Bot, input: ZonePassInput): ZonePassResult {
  const dimension = bot.game.dimension;
  const here = <Row extends { readonly dimension: string }>(rows: readonly Row[]): Row[] => rows.filter((row) => row.dimension === dimension);
  const claims = here(input.claims);
  const regions = here(input.regions);
  const toldBoxes = regions.filter((region) => region.plot === undefined && isTold(region));
  const signed = claimedHomes(claims, input.self, regions, regions.filter((region) => region.plot?.kind === "warehouse"));
  // With no home signed by another and no seen row there is no zone to find or to keep: nothing is read (spec D2, D3).
  if (signed.length === 0 && !regions.some((region) => region.seen === true)) return { add: [], drop: [], village: [] };
  const signs = here(input.signs);
  const released = here(input.released);
  const evidence: SignEvidence = { claims, signs, signed, self: input.self };
  // A claim's box stored over the bot's own ground goes too, loaded or not (spec D9).
  const isStale = (row: ProtectedRegion) => (row.plot === undefined && overlaps(row, ownRows(regions, input.self))) || (isAreaLoaded(bot, row) && isGone(bot, row, evidence));
  const gone = new Set(regions.flatMap((row) => (row.seen === true && isStale(row) ? [row.regionId] : [])));
  const left = regions.filter((row) => !gone.has(row.regionId));
  const stored = [...storedPlots(left, evidence), ...releasedPlots(released, evidence)];
  const plots = { signed, stored, houses: freeHouses(bot, signs, claims), loose: looseSignHomes(bot, toldBoxes, evidence) };
  const { add, judged, unkept } = zoneRows(bot, plots, { regions: left, released, self: input.self, dimension });
  const drop = regions.flatMap(({ regionId }) => (gone.has(regionId) || unkept.has(regionId) ? [regionId] : []));
  return { add, drop, village: villageFlags(judged, unkept) };
}
