// What a claim of a free house is offered on, gathered from what a bot keeps and the signs it has read (collaboration S3
// D6): the free houses it was told of or a sign offers, the claim it began, the signs that name it and its own houses on
// the village land.
import { meetsPlot, plotBox } from "../../../src/world/plots.ts";
import type { AgentMemory } from "../agent/agent-memory.ts";
import { sameCentre } from "../land/plots.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import { namingDoorsQuery } from "../runtime-signs.ts";
import { readFreeSigns } from "./free-signs.ts";
import { memoryClaimFacts } from "./knowledge.ts";
import { isVillagePlot, isWarehouseDoor, landRows, warehousePlots } from "./land.ts";
import type { ClaimFacts, ClaimVotes } from "./offer.ts";

export interface ClaimSources {
  readonly memory: Pick<AgentMemory, "areas" | "claims" | "home" | "places" | "building" | "villageFree" | "villageClaim">;
  readonly self: string;
  /** The dimension the bot is in: only its doors are offered. */
  readonly dimension: string;
  /** A move it agreed as the mover and has not made. */
  readonly pendingMover: boolean;
  readonly query: BotRuntime["queryBotData"];
  /** The doors beside the signs are read from the world (`free-signs.ts`). */
  readonly world: Pick<BotRuntime, "blocksIn" | "status">;
  readonly log: (line: string) => void;
  /** The village's votes as this claim reads them (collaboration S4); absent: none. */
  readonly votes?: ClaimVotes;
}

/** The village plots it can see in `dimension`. */
const villagePlots = (areas: ClaimSources["memory"]["areas"], self: string, dimension: string) =>
  landRows(areas, self, dimension).filter((plot) => isVillagePlot(areas, plot));

/** Whether the ground of a home plot at `door` meets one of those plots: the land a sign naming the bot is offered on. */
const meetsVillageLand = (door: Position, plots: ReturnType<typeof villagePlots>) => plots.some((plot) => meetsPlot(plotBox("home", door), plot));

/** The facts `claimOffered` and `claimRule` judge. The signs are read only when they can add an offer. Never rejects. */
export async function readClaimFacts(sources: ClaimSources): Promise<ClaimFacts> {
  const { memory, self, dimension, pendingMover, votes } = sources;
  const kept = memoryClaimFacts(memory, self, dimension, pendingMover);
  const facts: ClaimFacts = { ...kept, namedDoors: kept.claimDoor === null ? await namedDoors(sources) : [], ...(votes !== undefined && { votes }) };
  const signsAdd = facts.claimDoor === null && !facts.realHouseOnLand && (facts.pendingMover || facts.member);
  return signsAdd ? { ...facts, freeSigns: await readFreeSigns(sources) } : facts;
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
