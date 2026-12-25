// Who lives on a land a stranger sees (collaboration S4 D7). Two sign claims with a door are one land when their homes
// (`plotBox("home", door)`) meet as S1's land does, or lie no farther apart than two community plots while one of the
// two signs names the other's owner. Joining is followed from house to house; a claim shows the other owners of its land.
import { PLOT_SIDE, plotBox, plotGap, sameOwner, type PlotBox } from "../../../src/world/plots.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { namesWord } from "../chat-addressing.ts";
import type { ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { isWarehouseDoor, meetsPlot, warehousePlots } from "./land.ts";

/** A claim that has a door, with the home plot its door stands for. */
interface Home {
  readonly claim: SignClaimFact;
  readonly box: PlotBox;
}

/** How far apart two homes may lie when a sign names the other's owner: twice the widest community plot of PLOT_SIDE
 * (every kind but the home; a mover may build beyond two plots in line). A kind added to PLOT_SIDE, the warehouse, is
 * counted with no change here. */
const REACH = 2 * Math.max(...Object.entries(PLOT_SIDE).flatMap(([kind, side]) => (kind === "home" ? [] : [side])));

/** Whether one of the lines names `owner` as a word. */
function namesOwner(lines: readonly string[], owner: string): boolean {
  return lines.some((line) => namesWord(line, owner));
}

/** Whether two homes are one land: they meet as S1 says, or lie within REACH and one sign names the other's owner. */
function sameLand(a: Home, b: Home): boolean {
  if (!sameDimension(a.claim.dimension, b.claim.dimension)) return false;
  if (meetsPlot(a.box, b.box)) return true;
  return plotGap(a.box, b.box) <= REACH && (namesOwner(a.claim.lines, b.claim.owner) || namesOwner(b.claim.lines, a.claim.owner));
}

/**
 * For each claim with a door, the other owners of its land, one each, in name order (none for a claim whose land has one
 * owner; names compare as `sameOwner` does, without case). A claim without a door has no entry, and neither has one whose
 * door lies in a warehouse plot of `areas` (a warehouse is no home, S3 D1).
 */
export function livesWith(claims: readonly SignClaimFact[], areas: readonly ProtectedArea[] = []): ReadonlyMap<SignClaimFact, readonly string[]> {
  const homes: Home[] = claims.flatMap((claim) => (claim.door === undefined || isWarehouseDoor(claim.door, warehousePlots(areas, claim.dimension))
    ? [] : [{ claim, box: plotBox("home", claim.door) }]));
  // Union-find over the homes: a land is the chain of joined homes.
  const parent = homes.map((_, index) => index);
  const landOf = (index: number): number => {
    let at = index;
    while (parent[at] !== at) at = parent[at] ?? at;
    return at;
  };
  for (const [i, a] of homes.entries()) {
    for (const [j, b] of homes.entries()) {
      if (i < j && sameLand(a, b)) parent[landOf(i)] = landOf(j);
    }
  }
  const lives = new Map<SignClaimFact, readonly string[]>();
  homes.forEach((home, index) => {
    const others = homes.flatMap((other, otherIndex) => (landOf(otherIndex) === landOf(index) && !sameOwner(other.claim.owner, home.claim.owner) ? [other.claim.owner] : []));
    lives.set(home.claim, others.filter((name, at) => others.findIndex((known) => sameOwner(known, name)) === at).sort());
  });
  return lives;
}
