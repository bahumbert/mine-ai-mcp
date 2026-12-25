// A free house seen by its sign (collaboration S3 D5): a player offers one by leaving line 1 empty. Which of the signs a bot
// has read stand by a door whose home plot meets its village land, and the work line with their words. The words are a
// player's: the model judges whether they offer the house; code only checks that the sign names no one.
import { placeText } from "../../../src/world/place-text.ts";
import { plotBox } from "../../../src/world/plots.ts";
import { quotedSignText } from "../../../src/world/protected-regions.ts";
import { signOwner, signStandsBeside } from "../../../src/world/sign-claim.ts";
import type { AgentMemory } from "../agent/agent-memory.ts";
import { sameCentre } from "../land/plots.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import { freeSignsQuery } from "../runtime-signs.ts";
import { DOORS_TAG } from "../skills/house-parts.ts";
import { isHeldByAnother, isVillagePlot, isWarehouseDoor, landRows, meetsPlot, warehousePlots } from "./land.ts";

/** The signs shown and offered at once: each is one more line of the work prompt. */
const SIGNS_SHOWN = 2;

export interface FreeSign {
  /** The lower cell of the door beside the sign. */
  readonly door: Position;
  /** The sign's lines 2 to 4 as written, the blank ones left out. */
  readonly words: readonly string[];
}

export interface FreeSignSources {
  readonly memory: Pick<AgentMemory, "areas" | "claims" | "home" | "places" | "building" | "villageFree">;
  readonly self: string;
  /** The dimension the bot is in: only its signs are read. */
  readonly dimension: string;
  readonly query: BotRuntime["queryBotData"];
  readonly world: Pick<BotRuntime, "blocksIn" | "status">;
  readonly log: (line: string) => void;
}

/** A sign that names no one and says something, as read from the store. */
interface BlankSign {
  readonly sign: Position;
  readonly words: readonly string[];
}

/** The free houses the bot's signs offer on its village land, nearest first. Never rejects. */
export async function readFreeSigns(sources: FreeSignSources): Promise<FreeSign[]> {
  const { memory, self, dimension } = sources;
  const land = landRows(memory.areas, self, dimension).filter((plot) => isVillagePlot(memory.areas, plot));
  const nearLand = (door: Position, slack = 0) => {
    const { min, max } = plotBox("home", door);
    const box = { min: { ...min, x: min.x - slack, z: min.z - slack }, max: { ...max, x: max.x + slack, z: max.z + slack } };
    return land.some((plot) => meetsPlot(box, plot));
  };
  if (land.length === 0) return [];
  try {
    const signs = await blankSigns(sources);
    const taken = knownDoors(sources);
    const found: FreeSign[] = [];
    for (const { sign, words } of signs) {
      if (found.length === SIGNS_SHOWN) break;
      // Asked before the world is read: the door stands a block off its sign at most.
      if (!nearLand(sign, 1)) continue;
      const door = await doorBy(sources.world, sign);
      // A village home of another at the door: the house is that one's now, whatever an old sign says (S3 D6).
      if (door === null || !nearLand(door) || isHeldByAnother(memory.areas, door, self, dimension) ||
        taken.some((known) => sameCentre(known, door)) || found.some((other) => sameCentre(other.door, door))) continue;
      found.push({ door, words });
    }
    return found;
  } catch (error) {
    sources.log(`could not read the signs of free houses: ${String(error)}`);
    return [];
  }
}

/** The signs of the dimension that name no one on line 1 and say something on another, nearest to the bot first. */
async function blankSigns({ self, dimension, query, world }: FreeSignSources): Promise<BlankSign[]> {
  const { position } = await world.status();
  const rows = await query(freeSignsQuery(self, { position, dimension }));
  return rows.flatMap(([x, y, z, front]) => {
    const lines = JSON.parse(String(front)) as string[];
    const words = lines.slice(1).filter((line) => line.trim() !== "");
    return signOwner(lines) !== null || words.length === 0 ? [] : [{ sign: { x: Number(x), y: Number(y), z: Number(z) }, words }];
  });
}

/** The doors that are no free house a sign offers: told as free already, its own, claimed by a sign, or the warehouse's. */
function knownDoors({ memory, dimension }: FreeSignSources): Position[] {
  const { unfinished } = memory.building;
  const warehouses = warehousePlots(memory.areas, dimension);
  return [
    ...memory.villageFree.houses.map((house) => house.door),
    ...memory.places.flatMap((place) => place.house?.door ?? []),
    ...[memory.home?.door, unfinished?.site.door, unfinished?.previous?.site.door].filter((door) => door !== undefined),
    ...memory.claims.flatMap((claim) => claim.door ?? []),
    ...memory.areas.flatMap((area) => (area.plot !== undefined && isWarehouseDoor(area.plot.centre, warehouses) ? [area.plot.centre] : [])),
  ];
}

/**
 * The lower cell of the door beside a sign (`signStandsBeside`): the door cells are those of the game's door tag, as the
 * world read says it. The nearest across the ground, then the lowest; null when none.
 */
async function doorBy(world: FreeSignSources["world"], sign: Position): Promise<Position | null> {
  const { blocks, kinds } = await world.blocksIn({ x: sign.x - 1, y: sign.y - 3, z: sign.z - 1 }, { x: sign.x + 1, y: sign.y + 1, z: sign.z + 1 });
  const isDoor = (x: number, y: number, z: number) => kinds[blocks.get(`${x},${y},${z}`) ?? ""]?.tags?.includes(DOORS_TAG) === true;
  const feet = [...blocks.keys()].flatMap((key) => {
    const [x = 0, y = 0, z = 0] = key.split(",").map(Number);
    return isDoor(x, y, z) && !isDoor(x, y - 1, z) && signStandsBeside({ x, y, z }, sign) ? [{ x, y, z }] : [];
  });
  const across = (door: Position) => Math.max(Math.abs(door.x - sign.x), Math.abs(door.z - sign.z));
  return feet.sort((a, b) => across(a) - across(b) || a.y - b.y)[0] ?? null;
}

/** A sign's words as a prompt quotes them: they are a player's, each line cut to its length and JSON-quoted. */
const quotedWords = (words: FreeSign["words"]): string => words.map(quotedSignText).join(" ");

/** The work line of each free house a sign offers, its words quoted; undefined with none. */
export function freeSignLine(signs: readonly FreeSign[]): string | undefined {
  if (signs.length === 0) return undefined;
  return signs.map(({ door, words }) =>
    `- A sign on your village land names no owner, at the door ${placeText(door)}: ${quotedWords(words)}. claim_house takes that house: only if these words offer it.`).join("\n");
}

/**
 * What a pending mover's move goal says of the signs, beside building: each sign's door and words, and what `claim_house`
 * takes; undefined with none. Whether the words offer the house is the model's to judge.
 */
export function freeSignFact(signs: readonly FreeSign[]): string | undefined {
  if (signs.length === 0) return undefined;
  const said = signs.map(({ door, words }) => `a sign at the door ${placeText(door)} says ${quotedWords(words)}`);
  return `${said.join("; ")}; claim_house takes a house whose sign offers it`;
}
