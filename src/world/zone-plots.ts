/**
 * The zone pass (collaboration S1c, spec D2-D4, D7): from the claims, signs and stored rows a bot knows, the homes, farms
 * and pens of every signed zone to store as seen rows, and whose each is. Claims, signs and rows count wherever the bot
 * stands; farms and pens are read from the world only beside a zone plot near its feet.
 */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { PlotRegionRequest, RegionRequest } from "../bot-data/protected-regions.js";
import { isOwnClaim, type StoredClaim, type StoredSign } from "../bot-data/sign-claims.js";
import { cellKey } from "../utils/index.js";
import { PLOT_CONTACT, PLOT_SIDE, plotBox, plotGap, sameOwner, sharedSide, type PlotBox, type PlotKind } from "./plots.js";
import { isOwnPlot, regionHolds, type BlockCorner, type ProtectedRegion, type ReleasedSeen } from "./protected-regions.js";
import { doorBeside } from "./sign-claim.js";
import { farmWaters, penMiddles } from "./zone-ground.js";

/** How far from the feet a plot may be for the farms and pens beside it to be read, in blocks (spec D2). */
export const ZONE_REACH = 48;
/** The longest side a fence ring may span and still be a pen, in blocks (spec D3). */
export const MAX_PEN_SPAN = 13;

/** How far from the feet soil and gates are searched: no farm or pen beside a plot in reach lies farther. */
const GROUND_RADIUS = ZONE_REACH + PLOT_SIDE.home + PLOT_SIDE.pen;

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

/** What a plot's row is written from. */
interface PlotWrite {
  readonly kind: PlotKind;
  readonly label: string;
  /** The claim naming the plot: its signer and box. Without one the world showed it, and it takes its chain's owner. */
  readonly claim?: { readonly owner: string; readonly claimBox: PlotBox };
}

/** A plot a chain runs through: a signed door, a free house, farm or pen, or a stored plot row. */
interface ZonePlot {
  readonly centre: BlockCorner;
  readonly box: PlotBox;
  /** The other player or bot whose sign names it; null where none does. */
  readonly signer: string | null;
  /** The bot's own home plot or a row it was told: its chain is the bot's village (spec D7). */
  readonly member: boolean;
  /** What to write for it; null where it only links: a stored row, or a home the bot signed for another. */
  readonly write: PlotWrite | null;
  /** A pen's roundings of one ring, the lower first: the first of them that links is the pen. */
  readonly roundings?: readonly ZonePlot[];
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

/** A plot the world showed, not a sign claim: it links on a shared side only, and gives way to an overlap. */
const isFound = ({ write }: ZonePlot): boolean => write !== null && write.claim === undefined;

/** A free house, farm or pen: nobody signs it. */
function foundPlot(kind: PlotKind, label: string, centre: BlockCorner): ZonePlot {
  return { centre, box: plotBox(kind, centre), signer: null, member: false, write: { kind, label } };
}

/** A row the bot was told as a village row, not one it saw (spec D7). */
const isTold = (region: ProtectedRegion): boolean => region.village === true && region.seen !== true;

/**
 * The doors others' signs name (spec D3), one plot for each owner of a door. A home the bot signed for another is not
 * written, whatever other sign of that owner names its door, so the building goes on. A door a told plain box holds is a
 * member's (spec D7).
 */
function claimedHomes(claims: readonly StoredClaim[], self: string, toldBoxes: readonly ProtectedRegion[]): ZonePlot[] {
  const homes = new Map<string, ZonePlot>();
  for (const claim of claims) {
    const { door, owner } = claim;
    if (door === null || sameOwner(owner, self)) continue;
    const key = `${cellKey(door)},${owner.toLowerCase()}`;
    if (homes.get(key)?.write === null) continue;
    const write: PlotWrite | null = isOwnClaim(claim, self)
      ? null
      : { kind: "home", label: "home", claim: { owner, claimBox: { min: claim.min, max: claim.max } } };
    const member = toldBoxes.some((region) => regionHolds(region, door.x, door.y, door.z));
    homes.set(key, { centre: door, box: plotBox("home", door), signer: owner, member, write });
  }
  return [...homes.values()];
}

/** The stored plots a chain may run through (spec D3): the bot's own, the told and seen ones, and another's holding a signed door. */
function storedPlots(regions: readonly ProtectedRegion[], signed: readonly ZonePlot[], self: string): ZonePlot[] {
  return regions.flatMap((region) => {
    if (region.plot === undefined) return [];
    const own = isOwnPlot(region, self);
    const told = isTold(region);
    const holdsDoor = !sameOwner(region.owner, self) && signed.some(({ centre }) => regionHolds(region, centre.x, centre.y, centre.z));
    if (!own && !told && region.seen !== true && !holdsDoor) return [];
    const member = told || (own && region.plot.kind === "home");
    return [{ centre: region.plot.centre, box: { min: region.min, max: region.max }, signer: null, member, write: null }];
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
    return [foundPlot("home", "house", { x: door.x, y: door.y, z: door.z })];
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

/** Whether two plots are of one zone: a shared side; two signed or stored plots also on an overlap (spec D3). */
function linked(a: ZonePlot, b: ZonePlot): boolean {
  if (sharedSide(a.box, b.box) >= PLOT_CONTACT) return true;
  return !isFound(a) && !isFound(b) && plotGap(a.box, b.box) === -1;
}

/** The farms and pens around the feet: the world is read at the first call and kept, not at all without one. */
function groundReader(bot: Bot): () => readonly ZonePlot[] {
  let plots: ZonePlot[] | undefined;
  return () => (plots ??= groundPlots(bot, bot.entity.position.floored()));
}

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
 * The plot a chain takes next: the nearest to a plot it links to, ties by place; of a pen's roundings the lowest. A found
 * plot overlapping one a chain holds is none: it leaves both sets and links nothing, so every pass builds the same chains.
 */
function nextPlot(reached: Map<ZonePlot, number>, rest: Set<ZonePlot>, held: readonly PlotBox[]): ZonePlot | undefined {
  const fits = (plot: ZonePlot): boolean => !isFound(plot) || !overlaps(plot.box, held);
  for (const [plot] of [...reached].sort(([a, near], [b, far]) => near - far || byPlace(a, b))) {
    if (fits(plot)) return plot.roundings?.find((rounding) => reached.has(rounding) && fits(rounding)) ?? plot;
    reached.delete(plot);
    rest.delete(plot);
  }
  return undefined;
}

/** What the chains of a pass share: the farms and pens beside a plot, and the boxes of the found plots already chained. */
interface ZoneGround {
  readonly reveal: (plot: ZonePlot) => ZonePlot[];
  readonly held: PlotBox[];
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
    if (isFound(next)) held.push(next.box);
    for (const plot of rest) reach(next, plot);
    for (const plot of reveal(next)) {
      rest.add(plot);
      for (const link of chain) reach(link, plot);
    }
    next = nextPlot(reached, rest, held);
  }
  return chain;
}

/** The chains holding a signed home, each from its signed home first by place, so that every pass builds the same. */
function zoneChains(plots: readonly ZonePlot[], reveal: (plot: ZonePlot) => ZonePlot[]): ZoneChain[] {
  const rest = new Set(plots);
  const ground: ZoneGround = { reveal, held: [] };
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
 * house's. A claimed house also stays out for a record at any door its claim's room holds.
 */
function isReleased(released: readonly ReleasedSeen[], owner: string, centre: BlockCorner, { kind, claim }: PlotWrite): boolean {
  return released.some((row) => (row.kind ?? "home") === kind && sameOwner(row.owner, owner)
    && (cellKey(row.centre) === cellKey(centre) || (claim !== undefined && holds(claim.claimBox, row.centre))));
}

/**
 * The row to write for a plot of a chain, with the box it takes: the plot, or the claim's box where a claimed home's
 * columns are taken (spec D3). Null where it only links, is stored or released, or is a found plot with no room.
 */
function plotRow(
  plot: ZonePlot,
  chainOwner: string,
  known: { readonly regions: readonly ProtectedRegion[]; readonly released: readonly ReleasedSeen[] },
  taken: readonly PlotBox[],
): { row: PlotRow; box: PlotBox } | null {
  const { write, centre, box } = plot;
  if (write === null) return null;
  const { kind, label, claim } = write;
  const owner = claim?.owner ?? chainOwner;
  if (isReleased(known.released, owner, centre, write) || isStored(known.regions, owner, box)) return null;
  if (!overlaps(box, taken)) return { box, row: { kind, centre, owner, label } };
  if (claim === undefined || isBoxStored(known.regions, owner, claim.claimBox, centre)) return null;
  const { min, max } = claim.claimBox;
  return { box: claim.claimBox, row: { min, max, door: centre, owner, label } };
}

/** The seen rows of the chains, in chain order. A free house, farm or pen takes its chain's owner (spec D4). */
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
      const found = plotRow(plot, chain.owner, known, taken);
      if (found === null) continue;
      add.push({ ...found.row, dimension, reason: SEEN_REASON, createdBy: self, seen: true, ...village });
      taken.push(found.box);
    }
  }
  return add;
}

/**
 * The rows to add for the zones of `plots`. A claim's box written as a plain box takes its ground, as a stored row does on
 * the next pass: the chains are built again until no free house, farm or pen lies on one, so every pass links the same.
 */
function zoneRows(
  bot: Bot,
  plots: { readonly signed: readonly ZonePlot[]; readonly stored: readonly ZonePlot[]; readonly houses: readonly ZonePlot[] },
  known: Parameters<typeof zoneAdds>[1],
): ZonePassResult["add"] {
  const ground = groundReader(bot);
  const feet = bot.entity.position.floored();
  // A plot the world shows is signed for nobody: it gives way to every stored row and every signed home.
  const taken: PlotBox[] = [...known.regions, ...plots.signed.map((plot) => plot.box)];
  for (;;) {
    const houses = plots.houses.filter((plot) => !overlaps(plot.box, taken));
    const chains = zoneChains([...plots.signed, ...plots.stored, ...houses], groundReveal(feet, ground, taken));
    const add = zoneAdds(chains, known);
    const newBoxes = add.flatMap((row) => ("min" in row && !taken.some((box) => isSameBox(box, row)) ? [row] : []));
    if (newBoxes.length === 0) return add;
    taken.push(...newBoxes);
  }
}

/** The seen rows of this dimension's signed zones, for the store to write; the pass itself writes nothing. */
export function zonePass(bot: Bot, input: ZonePassInput): ZonePassResult {
  const dimension = bot.game.dimension;
  const here = <Row extends { readonly dimension: string }>(rows: readonly Row[]): Row[] => rows.filter((row) => row.dimension === dimension);
  const claims = here(input.claims);
  const regions = here(input.regions);
  const signed = claimedHomes(claims, input.self, regions.filter((region) => region.plot === undefined && isTold(region)));
  // With no home signed by another there is no zone, and nothing of the world is read (spec D2, D3).
  if (signed.length === 0) return { add: [], drop: [], village: [] };
  const plots = { signed, stored: storedPlots(regions, signed, input.self), houses: freeHouses(bot, here(input.signs), claims) };
  const add = zoneRows(bot, plots, { regions, released: here(input.released), self: input.self, dimension });
  return { add, drop: [], village: [] };
}
