/** The zone chains (spec D3, D4): which plots link, the order a chain takes them in, and the signer a plot of it takes. */
import type { Vec3 } from "vec3";
import { PLOT_CONTACT, plotGap, sharedSide, type PlotBox } from "./plots.js";
import { boxesOf, byPlace, isFound, overlaps, ZONE_REACH, type TakenBoxes, type ZoneChain, type ZonePlot } from "./zone-plot.js";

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

/**
 * The farms and pens linked to a chain plot within ZONE_REACH of the feet, each given once (spec D2). One overlapping a
 * box of `taken` is none.
 */
export function groundReveal(feet: Vec3, ground: () => readonly ZonePlot[], taken: readonly PlotBox[]): (plot: ZonePlot) => ZonePlot[] {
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
export function zoneChains(plots: readonly ZonePlot[], reveal: (plot: ZonePlot) => ZonePlot[]): ZoneChain[] {
  const rest = new Set(plots);
  const ground: ZoneGround = { reveal, held: { ground: [], house: [] } };
  const chains: ZoneChain[] = [];
  for (const start of [...plots].sort(byPlace)) {
    if (start.signer !== null && rest.has(start)) chains.push({ owner: start.signer, plots: chainFrom(start, rest, ground) });
  }
  return chains;
}

/**
 * The owner of a farm or pen of a chain (spec D4): the signed home it touches, through the chain; with none, one whose
 * square it lies under; with neither, the chain's owner. So a square read off a sign takes no farm from the home beside it.
 * The loose sign homes are walked through only last: the chains that write rows do not hold them, so both read alike.
 */
export function nearestSigner(plot: ZonePlot, chain: ZoneChain): string {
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
