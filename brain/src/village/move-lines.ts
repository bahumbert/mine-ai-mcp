// The lines of the work prompt about a village move to be made (collaboration S1, spec D5): the room line's places and
// its ready `build` step, the usage line's end, and the village's other room lines beside them.
import { plotBox, sameOwner } from "../../../src/world/plots.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { lineOrder, placesLine, unreadWork } from "../land/places.ts";
import type { PlotSide } from "../land/plots.ts";
import { claimsOver } from "../protected-areas.ts";
import type { KnownPlace } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import type { UnfinishedHouse } from "../skills.ts";
import type { WarehouseLines } from "./build-as.ts";
import { moveHouse } from "./move-house.ts";
import type { VillageMoveState } from "./move.ts";
import { besideLand, homePlaces, partnerLand, theirPlotName, type MoveFacts } from "./partner-land.ts";

/** What the work prompt says of a move to be made: whom it is beside, and the room line's places (null: none to name). */
export interface MoveLines {
  readonly partner: string;
  readonly room: string | null;
  /** The partner's own house is begun here, not built as a warehouse: a `build` for them goes on with it when near its door or inside it (build-house.ts `resumable`; plan 2026-12-23-collab-s1-move-in Task 9p). */
  readonly partnerBegun?: true;
}

/** The move's end of the `build` usage line, only while a move is pending with places to name (spec 2026-12-23-collab-s1-move-in D5). */
export function moveUsage(move: MoveLines | undefined): string {
  return move === undefined || move.room === null ? "" : ` Your own house beside ${move.partner}: "own":true, "beside", "side" of a room line, no x y z or go_to.`;
}

/**
 * The move's room line lead: a `build` step ready to send on its first place. The answers walked to the partner or to a
 * spot first, or gave x y z (bench 2026-12-24); the line is shed before the facts, so it can say more than the usage line.
 * The step holds no placeholder (`template` is a list of ids): without one `build` takes the persona's own small house.
 */
export function moveRoomLead(partner: string, beside: string, side: PlotSide): string {
  const step = JSON.stringify({ skill: "build", own: true, beside, side });
  return `room for your house, your own home beside "${partner}" as you agreed (one "build" step from here walks there itself: ${step}; "template" picks another of your houses; or take "beside" and "side" from another of these places)`;
}

/** The work input with the move's places (D5) and the warehouse's and free house's (S3) after the room line it has; unchanged with none to name. */
export function withVillageRooms<T extends { readonly room?: string; readonly villageMove?: MoveLines; readonly villageWarehouse?: WarehouseLines; readonly villageFree?: WarehouseLines }>(input: T): T {
  const rooms = [input.room, input.villageMove?.room, input.villageWarehouse?.room, input.villageFree?.room].filter((room) => typeof room === "string");
  const room = rooms.join("; ");
  return room === (input.room ?? "") ? input : { ...input, room };
}

/**
 * The places the work prompt names while a move is to be made: "room for your house, your own home beside "<partner>" as you agreed (one "build" step from here walks there itself: <step>; ...): south of Ayla's
 * home, ..." (places with no row and no claim in them; the ground is judged by the build). Undefined with no move to show: none pending,
 * the partner away, the house already standing, or begun (`unfinished`: a `build` then goes back to it).
 */
export function villageMoveLines(state: VillageMoveState | undefined, facts: MoveFacts & { readonly position: Position; readonly houses: readonly KnownPlace[]; readonly unfinished?: UnfinishedHouse | null | undefined }): MoveLines | undefined {
  const move = state?.pendingMove() ?? null;
  if (move === null || !move.partnerOnline || moveHouse(move, facts, facts.houses) !== null) return undefined;
  const begun = facts.unfinished;
  if (begun?.owner !== undefined && begun.as === undefined && sameOwner(begun.owner, facts.self) &&begun.dimension !== undefined && sameDimensionName(begun.dimension, facts.dimension) && besideLand(move, facts, begun.site.door)) return undefined;
  const partnerBegun = begun?.owner !== undefined && sameOwner(begun.owner, move.partner) && begun.as === undefined && begun.dimension !== undefined && sameDimensionName(begun.dimension, facts.dimension) ? { partnerBegun: true as const } : {};
  const land = partnerLand(move, facts);
  if (land === null) return { partner: move.partner, room: null, ...partnerBegun };
  const places = homePlaces(land, facts, facts.position)
    .map((place) => ({ ...place, spots: place.spots.filter((spot) => claimsOver(facts.claims.filter((claim) => sameDimensionName(claim.dimension, facts.dimension)), plotBox("home", spot)).length === 0) }))
    .filter((place) => place.spots.length > 0);
  const work = unreadWork(places);
  // The ready step names the partner's own plot when one has a place: another member's name is a sign's text.
  const ordered = lineOrder(work);
  const first = ordered.find((place) => sameOwner(land.owners.get(place.beside.regionId) ?? land.partner, land.partner)) ?? ordered[0];
  const room = first === undefined ? null : placesLine(moveRoomLead(move.partner, theirPlotName(land, first.beside), first.side), work, (plot) => theirPlotName(land, plot), () => "");
  return { partner: move.partner, room, ...partnerBegun };
}
