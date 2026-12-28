// The partner's land as the mover of a village agreement holds it (collaboration S1, spec D6): its plots and their
// owners, the names they are told by, the places beside them with room for a home, and whether a door is beside it.
import { meetsPlot, plotBox, plotGap, sameOwner, type PlotBox } from "../../../src/world/plots.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { namesPlot, plotName, plotPlaces } from "../land/places.ts";
import { FREE_PLOT_LABEL, plotOf, sameDimension, type Plot, type PlotPlace } from "../land/plots.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { isWarehouseDoor, villageLand, warehousePlots } from "./land.ts";
import type { PendingVillageMove } from "./move.ts";

/** What the partner's land is read from. */
export interface MoveFacts {
  readonly areas: readonly ProtectedArea[];
  readonly claims: readonly SignClaimFact[];
  readonly self: string;
  readonly dimension: string;
}

/** The partner's land as the mover holds it: its plots with each one's owner. */
export interface PartnerLand {
  readonly partner: string;
  readonly plots: readonly Plot[];
  readonly owners: ReadonlyMap<number, string>;
  /** The partner's home when no row holds it (a temporary house is not written): a new home plot must not overlap it. */
  readonly keptClear: readonly PlotBox[];
}

/** The region id of the stand-in plot of a partner's home that has no row (no stored row has it). */
const UNWRITTEN_HOME = 0;

/**
 * The partner's land: the village land of its home row, else its plots and a stand-in for its home (on the door of its
 * claim, or of the agreement while no row of the partner lies in another dimension). Null when nothing tells where it is.
 */
export function partnerLand(move: PendingVillageMove, known: MoveFacts): PartnerLand | null {
  const { areas, claims, self, dimension } = known;
  const { partner } = move;
  const owners = new Map(areas.map((area) => [area.regionId, area.owner]));
  const theirs = areas.filter((area) => area.village === true && sameOwner(area.owner, partner) && area.plot !== undefined);
  const here = theirs.filter((area) => sameDimension(area, dimension));
  // A free house it built is no home of its own.
  const home = here.find((area) => area.plot?.kind === "home" && area.label !== FREE_PLOT_LABEL)?.plot;
  if (home !== undefined) {
    const plots = villageLand(areas, self, dimension, home.centre).filter((plot) => !sameOwner(owners.get(plot.regionId) ?? "", self));
    return { partner, plots, owners, keptClear: [] };
  }
  // The agreement's door is their home, whatever else they signed; it is not read in another dimension.
  const agreed = theirs.length === here.length && (move.dimension === undefined || sameDimensionName(move.dimension, dimension)) ? move.door : null;
  const door = agreed ?? claims.find((claim) => claim.door !== undefined && sameOwner(claim.owner, partner) && sameDimensionName(claim.dimension, dimension) && !isWarehouseDoor(claim.door, warehousePlots(areas, dimension)))?.door ?? null;
  const plots = here.flatMap((area) => plotOf(area) ?? []);
  if (door === null) return plots.length === 0 ? null : { partner, plots, owners, keptClear: [] };
  const standIn: Plot = { regionId: UNWRITTEN_HOME, kind: "home", centre: door, landId: UNWRITTEN_HOME, ...plotBox("home", door) };
  return { partner, plots: [standIn, ...plots], owners: owners.set(UNWRITTEN_HOME, partner), keptClear: [standIn] };
}

/** The plots of the land that have the owner of `plot`. */
function sameOwnerPlots(land: PartnerLand, plot: Plot): Plot[] {
  const owner = land.owners.get(plot.regionId) ?? land.partner;
  return land.plots.filter((other) => sameOwner(land.owners.get(other.regionId) ?? land.partner, owner));
}

/**
 * `Ayla's home`, `"Theo"'s farm 2`: the owner and the plot's name among that owner's plots. The partner is a bot of the
 * village board; another member's name is a sign's first line, so it is quoted.
 */
export function theirPlotName(land: PartnerLand, plot: Plot): string {
  const owner = land.owners.get(plot.regionId) ?? land.partner;
  return `${sameOwner(owner, land.partner) ? land.partner : JSON.stringify(owner)}'s ${plotName(plot, sameOwnerPlots(land, plot))}`;
}

/** Whether a `beside` names this plot, with its owner, quoted or not ("Ayla's farm 2"), or without ("farm 2"); "your ..." is the mover's own, never one of theirs. */
export function namesTheirPlot(land: PartnerLand, plot: Plot, beside: string): boolean {
  const name = beside.trim();
  if (/^your /iu.test(name)) return false;
  const owner = land.owners.get(plot.regionId) ?? land.partner;
  const lead = [`${owner}'s `, `${JSON.stringify(owner)}'s `].find((words) => name.toLowerCase().startsWith(words.toLowerCase()));
  return namesPlot(plot, sameOwnerPlots(land, plot), lead === undefined ? name : name.slice(lead.length));
}

/** The places with room for a home plot touching the land, none over a home that is kept clear. */
export function homePlaces(land: PartnerLand, known: MoveFacts, standing: Position): PlotPlace[] {
  return plotPlaces("home", land.plots, known.areas.filter((area) => sameDimension(area, known.dimension)), standing, known.self)
    .map((place) => ({ ...place, spots: place.spots.filter((spot) => !land.keptClear.some((box) => plotGap(box, plotBox("home", spot)) === -1)) }))
    .filter((place) => place.spots.length > 0);
}

/** The dimension the partner's land is known to be in: of a village row of theirs, of a claim, or of the agreement's door. */
export function landDimension(move: PendingVillageMove, known: MoveFacts): string | undefined {
  // The agreement's door comes before a sign: a partner that moved has a sign on its old house too.
  return known.areas.find((area) => area.village === true && sameOwner(area.owner, move.partner))?.dimension
    ?? move.dimension
    ?? known.claims.find((claim) => claim.door !== undefined && sameOwner(claim.owner, move.partner))?.dimension;
}

/** Whether a home plot on `door` touches the partner's land, or lies over it. */
export function besideLand(move: PendingVillageMove, known: MoveFacts, door: Position): boolean {
  const box = plotBox("home", door);
  return partnerLand(move, known)?.plots.some((plot) => meetsPlot(box, plot)) === true;
}
