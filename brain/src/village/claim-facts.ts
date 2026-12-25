// What a claim of a free house is offered on, gathered from what a bot keeps and the signs it has read (collaboration S3
// D6): the free houses it was told of, the claim it began, the signs that name it and its own houses on the village land.
import { plotBox, sameOwner } from "../../../src/world/plots.ts";
import type { AgentMemory } from "../agent/agent-memory.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { isTemporaryHouse } from "../building/house-facts.ts";
import { sameCentre } from "../land/plots.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import { namingDoorsQuery } from "../runtime-signs.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import { isVillagePlot, isWarehouseDoor, landRows, meetsPlot, onVillageLand, villageMembers, warehousePlots } from "./land.ts";
import type { ClaimFacts } from "./offer.ts";

export interface ClaimSources {
  readonly memory: Pick<AgentMemory, "areas" | "home" | "places" | "building" | "villageFree" | "villageClaim">;
  readonly self: string;
  /** The dimension the bot is in: only its doors are offered. */
  readonly dimension: string;
  /** A move it agreed as the mover and has not made. */
  readonly pendingMover: boolean;
  readonly query: BotRuntime["queryBotData"];
  readonly log: (line: string) => void;
}

const here = (place: { readonly dimension?: string }, dimension: string): boolean =>
  place.dimension === undefined || sameDimension(place.dimension, dimension);

/** The village plots it can see in `dimension`. */
const villagePlots = (areas: ClaimSources["memory"]["areas"], self: string, dimension: string) =>
  landRows(areas, self, dimension).filter((plot) => isVillagePlot(areas, plot));

/** Whether the ground of a home plot at `door` meets one of those plots: the land a sign naming the bot is offered on. */
const meetsVillageLand = (door: Position, plots: ReturnType<typeof villagePlots>) => plots.some((plot) => meetsPlot(plotBox("home", door), plot));

/** The facts `claimOffered` and `mayClaim` judge. The signs are read only when they can add an offer. Never rejects. */
export async function readClaimFacts(sources: ClaimSources): Promise<ClaimFacts> {
  const { memory, self, dimension, pendingMover } = sources;
  const begun = memory.villageClaim;
  const claimDoor = begun !== null && here(begun, dimension) ? begun.door : null;
  const plots = villagePlots(memory.areas, self, dimension);
  return {
    pendingMover,
    // A mover holds its host's rows before its own house is on the land: no member yet.
    member: !pendingMover && villageMembers(memory.areas, self).length > 0,
    freeDoors: memory.villageFree.houses.filter((house) => !sameOwner(house.builder, self) && here(house, dimension)).map((house) => house.door),
    // A house whose home plot the store refused has no row at its door: its ground on the village land counts too, or
    // a bot that has just claimed it would be offered a second one.
    realHouseOnLand: ownHousesOf(memory.places, memory.home).some(({ house }) =>
      house !== undefined && here(house, dimension) && !isTemporaryHouse(house) && (onVillageLand(memory.areas, self, dimension, house.door) || meetsVillageLand(house.door, plots))),
    claimDoor,
    namedDoors: claimDoor === null ? await namedDoors(sources) : [],
  };
}

/**
 * The doors on the village land where a sign names the bot and that are no house it knows: not its home, one it built or
 * one it left unfinished, and not the warehouse (its builder's name is on that sign). None with no village row, and none
 * when the signs cannot be read.
 */
async function namedDoors({ memory, self, dimension, query, log }: ClaimSources): Promise<Position[]> {
  const land = villagePlots(memory.areas, self, dimension);
  if (land.length === 0) return [];
  let doors: Position[];
  try {
    doors = (await query(namingDoorsQuery(self, dimension))).map(([x, y, z]) => ({ x: Number(x), y: Number(y), z: Number(z) }));
  } catch (error) {
    log(`could not read the signs that name it: ${String(error)}`);
    return [];
  }
  const { unfinished } = memory.building;
  const known = [
    ...memory.places.flatMap((place) => place.house?.door ?? []),
    ...[memory.home?.door, unfinished?.site.door, unfinished?.previous?.site.door].filter((door) => door !== undefined),
  ];
  const warehouses = warehousePlots(memory.areas, dimension);
  return doors.filter((door) => !known.some((mine) => sameCentre(mine, door)) && !isWarehouseDoor(door, warehouses) &&
    meetsVillageLand(door, land));
}
