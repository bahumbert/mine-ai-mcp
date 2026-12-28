// The site search of a village move (collaboration S1, spec D6): where the mover's house goes beside its partner's
// land, and the refusal that says why it goes nowhere.
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { groundedDoor, siteBox } from "../building/house-site.ts";
import type { HousePlan } from "../building/plan.ts";
import { placesLine, ROOM_PLACES, unreadWork } from "../land/places.ts";
import { horizontal, landOutOfReach, nearestPlot, sameDimension, spotKey, type PlotPlace, type PlotSide } from "../land/plots.ts";
import { claimsOver, describeClaimBlocker, ignoreClaimsClause, overlapsOf, type Box } from "../protected-areas.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { areaNamed } from "../skills/protected-areas.ts";
import { walkKeeping } from "../walks.ts";
import { placeText } from "../../../src/world/place-text.ts";
import type { PendingVillageMove } from "./move.ts";
import { homePlaces, landDimension, namesTheirPlot, partnerLand, theirPlotName, type MoveFacts, type PartnerLand } from "./partner-land.ts";
import { columnsOf, firstLoaded } from "./site-spots.ts";

/** Where the model wants the house beside the partner: a plot of their land and a side of it; each part optional. */
export interface MoveWish {
  readonly beside?: string;
  readonly side?: PlotSide;
}

/** How close to a plot of the partner's land the walk there goes. */
const LAND_WALK_RANGE = 8;

const OTHER_WAY = `build elsewhere with "x","y","z" (the move stays agreed)`;

/** The areas and sign claims of the dimension that overlap `box`. */
function blockersOf(known: MoveFacts, box: Box): { readonly areas: readonly ProtectedArea[]; readonly claims: readonly SignClaimFact[] } {
  return {
    areas: overlapsOf(known.areas.filter((area) => sameDimension(area, known.dimension)), box),
    claims: claimsOver(known.claims.filter((claim) => sameDimensionName(claim.dimension, known.dimension)), box),
  };
}

/** The box a house of `plan` and its levelled ground take with the door moved to `door`. */
function siteAtDoor(plan: HousePlan, door: Position): Box {
  const { min, max } = siteBox(plan);
  const from = plan.site.door;
  const moved = (cell: Position) => ({ x: cell.x + door.x - from.x, y: cell.y + door.y - from.y, z: cell.z + door.z - from.z });
  return { min: moved(min), max: moved(max) };
}

/** The spots of the places, each once, nearest to `standing` first. */
function spotsNearestFirst(places: readonly PlotPlace[], standing: Position): Position[] {
  const spots = new Map(places.flatMap((place) => place.spots.map((spot): [string, Position] => [spotKey(spot), spot])));
  return [...spots.values()].sort((left, right) => horizontal(left, standing) - horizontal(right, standing) || left.x - right.x || left.z - right.z);
}

/** Walks to the plot of the land nearest the bot, keeping the house's materials; the refusal when it cannot get there. */
async function walkToLand(context: SkillContext, land: PartnerLand, plan: HousePlan): Promise<string | null> {
  const status = await context.runtime.status();
  const target = nearestPlot(land.plots, status.position)!.centre;
  context.progress?.(`walking to ${land.partner}'s land to find a site for your house`);
  const bill = plan.bill.map((entry) => entry.item);
  const outcome = await walkKeeping(context, target, `Walk to ${land.partner}'s land to find a site for my house.`, { items: bill, reserve: [], scaffold: [] }, plan.bill, LAND_WALK_RANGE);
  return outcome.status === "succeeded" ? null : `could not reach ${land.partner}'s land at ${placeText(target)}: ${outcome.error ?? outcome.status}; send build again to try`;
}

/**
 * The grounded door on the nearest of the places' spots that is loaded, walking to the land first when it is far or none
 * is; null when none is loaded even then. The spots are already clear of every area and claim at every height.
 */
async function firstDoor(context: SkillContext, search: { land: PartnerLand; places: readonly PlotPlace[]; plan: HousePlan }): Promise<{ readonly door: Position | null } | { readonly refused: string }> {
  const { land, places, plan } = search;
  const status = await context.runtime.status();
  const far = landOutOfReach(land.plots, status, "") !== null;
  let spot = far ? undefined : await firstLoaded(context, spotsNearestFirst(places, status.position));
  if (spot === undefined) {
    const refused = await walkToLand(context, land, plan);
    if (refused !== null || context.signal.aborted) return { refused: refused ?? "stopped" };
    spot = await firstLoaded(context, spotsNearestFirst(places, (await context.runtime.status()).position));
  }
  const door = spot === undefined ? null : await groundedDoor(context.runtime, spot);
  return context.signal.aborted ? { refused: "stopped" } : { door };
}

/** The wish as a refusal says it: "south of Ayla's home", "on the south side of Ayla's land", "beside Ayla's land". */
function wishWords(land: PartnerLand, wish: MoveWish): string {
  const named = wish.beside === undefined ? [] : land.plots.filter((plot) => namesTheirPlot(land, plot, wish.beside!)).map((plot) => theirPlotName(land, plot));
  const plots = named.length > 0 ? named.join(" or ") : wish.beside;
  if (plots !== undefined) return wish.side === undefined ? `beside ${plots}` : `${wish.side} of ${plots}`;
  return wish.side === undefined ? `beside ${land.partner}'s land` : `on the ${wish.side} side of ${land.partner}'s land`;
}

/** What stands on the spots of the places: each area and claim once, and the way past claims when they alone are there. */
function inTheWay(known: MoveFacts, plan: HousePlan, places: readonly PlotPlace[]): string {
  const found = places.flatMap((place) => place.spots).map((spot) => blockersOf(known, columnsOf(siteAtDoor(plan, spot))));
  const areas = [...new Set(found.flatMap((blockers) => blockers.areas))];
  const claims = [...new Set(found.flatMap((blockers) => blockers.claims))];
  const named = [...areas.map((area) => areaNamed(area, known.self)), ...claims.map(describeClaimBlocker)];
  if (named.length === 0) return "";
  const more = named.length > ROOM_PLACES ? `, and ${named.length - ROOM_PLACES} more` : "";
  return `; in the way: ${named.slice(0, ROOM_PLACES).join(", ")}${more}${areas.length === 0 ? ignoreClaimsClause("build") : ""}`;
}

/** The refusal of a wish with no site: why, then the free places not read yet, else the other way on. */
function noSite(land: PartnerLand, wish: MoveWish, open: readonly PlotPlace[], why: string): string {
  const room = placesLine("room for your house", unreadWork(open), (plot) => theirPlotName(land, plot), () => " (unread)");
  return `no site for your house ${wishWords(land, wish)}: ${why}; ${room ?? `${OTHER_WAY}, or ask ${land.partner} to make room`}`;
}

/** Why the land of a pending move cannot be told from here. */
function unknownLand(move: PendingVillageMove, known: MoveFacts): string {
  const there = landDimension(move, known);
  if (there !== undefined && !sameDimensionName(there, known.dimension)) return `${move.partner}'s land is in ${there}: go there first, or ${OTHER_WAY}`;
  return `you do not know where ${move.partner}'s land is: it comes with what ${move.partner} says to you, so talk to them first, or ${OTHER_WAY}`;
}

/**
 * The door of the mover's house beside its partner's land (spec D6): of the places the wish names (none: every place),
 * the nearest spot, grounded, whose house is clear of every area and claim; a named place with no spot takes no other.
 * Walks there first when the ground cannot be read from where the bot stands. Else why not, with the places for a house.
 */
export async function moveSite(context: SkillContext, wish: MoveWish, plan: HousePlan, areas: readonly ProtectedArea[], claims: readonly SignClaimFact[]): Promise<{ readonly door: Position } | { readonly refused: string }> {
  const move = context.villageMove?.pendingMove() ?? null;
  if (move === null) return { refused: "you have no move to make" };
  const status = await context.runtime.status();
  const known: MoveFacts = { areas, claims, self: context.self ?? "", dimension: status.dimension };
  const land = partnerLand(move, known);
  if (land === null) return { refused: unknownLand(move, known) };
  const places = homePlaces(land, known, status.position);
  const names = [...land.plots].map((plot) => theirPlotName(land, plot)).join(", ");
  if (wish.beside !== undefined && !land.plots.some((plot) => namesTheirPlot(land, plot, wish.beside!))) {
    return { refused: `"${wish.beside}" is no plot of ${move.partner}'s land, only ${names}` };
  }
  const isWanted = (place: PlotPlace) => (wish.side === undefined || place.side === wish.side) && (wish.beside === undefined || namesTheirPlot(land, place.beside, wish.beside));
  // A spot with a row or a claim in its columns is judged without the ground.
  const isFree = (spot: Position) => {
    const { areas: over, claims: claimed } = blockersOf(known, columnsOf(siteAtDoor(plan, spot)));
    return over.length + claimed.length === 0;
  };
  const open = places.map((place) => ({ ...place, spots: place.spots.filter(isFree) })).filter((place) => place.spots.length > 0);
  if (!open.some(isWanted)) return { refused: noSite(land, wish, open, `every place there is taken or claimed${inTheWay(known, plan, places.filter(isWanted))}`) };
  const found = await firstDoor(context, { land, places: open.filter(isWanted), plan });
  if ("refused" in found) return found;
  return found.door === null ? { refused: noSite(land, wish, open, "the ground there is not loaded") } : { door: found.door };
}
