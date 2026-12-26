// Whether a small home can be shut for the night now: what its walls and doorway hold and who stands inside. The night
// menu, the goal prompt's door line, the cover check, the way out and the shut-in step all read it here, so none of them
// offers or trusts a home another refuses (review 2026-12-24 level6-fixes s6 F1, F2, s7 S7-1).
import { placeText } from "#src/world/place-text.js";
import { isAir, isLiquid } from "../../../src/world/block-classification.ts";
import { unusedItems } from "../building/small-home.ts";
import type { BlockCell, BlockKind, BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import { DOORS_TAG } from "../skills/house-parts.ts";
import { cellOf } from "./flow-basics.ts";
import type { HomeLayout } from "./home-shelter.ts";
import { roofKinds } from "./spot.ts";

/** What a doorway cell holds: `other` is neither a full block nor a door (a torch, snow), `unknown` is not loaded. */
export type DoorwayHold = "open" | "full" | "door" | "other" | "unknown";

export interface DoorwayCell {
  readonly cell: Position;
  readonly name: string;
  readonly hold: DoorwayHold;
  /** A door's state as the read gives it; absent is unknown, never shut. */
  readonly open?: boolean;
}

/** The home's cells as one read finds them. */
export interface HomeRead {
  /** Lower first. */
  readonly doorway: readonly DoorwayCell[];
  /** The first wall, floor or roof cell read as air; null when none is (one not loaded is unknown, no breach). */
  readonly breach: Position | null;
  /** The game data of the doorway's blocks and of the names asked for beside them. */
  readonly kinds: Readonly<Record<string, BlockKind>>;
}

/** Why the home cannot be shut now; `door`: one hangs in the doorway, so the home is hung and is never shut with blocks. */
export type ShutRefusal =
  | { readonly why: "wall"; readonly at: Position; readonly door: boolean }
  | { readonly why: "door" }
  | { readonly why: "occupied"; readonly who: string }
  | { readonly why: "blocks"; readonly short: number };

/** Whether a position stands in the cell. */
export const isAt = (position: Position, cell: Position) => Math.floor(position.x) === cell.x && Math.floor(position.y) === cell.y && Math.floor(position.z) === cell.z;

/** Whether the position is in a block of the home's room or doorway. */
export function inHome(layout: Pick<HomeLayout, "room" | "doorway">, at: Position): boolean {
  return [...layout.room, ...layout.doorway].some((cell) => isAt(at, cell));
}

/** A player, or a hostile mob, in the room or the doorway, named; null when there is none. */
export function homeOccupant(layout: Pick<HomeLayout, "room" | "doorway">, snapshot: Pick<BotSnapshot, "players" | "mobs" | "hostiles">): string | null {
  const inside = (position: Position | null | undefined) => position !== null && position !== undefined && inHome(layout, position);
  const player = snapshot.players.find((candidate) => inside(candidate.position));
  if (player !== undefined) return `player ${player.username}`;
  // `mobs` keeps the nearest of each species only: one behind it is in the hostiles list.
  const mob = [...(snapshot.hostiles ?? []), ...snapshot.mobs.filter((candidate) => candidate.hostile)].find((candidate) => inside(candidate.position));
  return mob === undefined ? null : `hostile ${mob.name}`;
}

function holdOf(read: BlockCell, kind: BlockKind | undefined): DoorwayHold {
  if (!read.loaded) return "unknown";
  // A block placed into water or lava takes its place (`isReplaceableForPlacement`): nothing to dig first.
  if (isAir({ name: read.name }) || isLiquid({ name: read.name })) return "open";
  if (kind?.tags?.includes(DOORS_TAG) === true) return "door";
  return kind?.fullCube === true ? "full" : "other";
}

function doorwayCell(cell: Position, read: BlockCell, kind: BlockKind | undefined): DoorwayCell {
  return { cell, name: read.name, hold: holdOf(read, kind), ...(read.open !== undefined && { open: read.open }) };
}

/** Reads the doorway and the walls in one `view_blocks` call (28 cells, under its 32), and `also`'s game data with the doorway's. */
export async function readHome(runtime: Pick<BotRuntime, "cellsAt" | "blockKinds">, layout: Pick<HomeLayout, "doorway" | "walls">, also: readonly string[] = []): Promise<HomeRead> {
  const cells = await runtime.cellsAt([...layout.doorway, ...layout.walls]);
  const doorway = cells.slice(0, layout.doorway.length);
  const kinds = await runtime.blockKinds([...new Set([...doorway.map((read) => read.name), ...also])]);
  const breach = layout.walls.find((_, index) => {
    const read = cells[layout.doorway.length + index];
    return read?.loaded === true && isAir({ name: read.name });
  });
  return { doorway: layout.doorway.map((cell, index) => doorwayCell(cell, doorway[index]!, kinds[doorway[index]!.name])), breach: breach ?? null, kinds };
}

/** The doorway's cells alone, lower first: for a dig or a way out, which leave the walls be. */
export async function readDoorway(runtime: Pick<BotRuntime, "cellsAt" | "blockKinds">, layout: Pick<HomeLayout, "doorway">): Promise<readonly DoorwayCell[]> {
  return (await readHome(runtime, { doorway: layout.doorway, walls: [] })).doorway;
}

/** Whether a doorway cell has something a dig opens: a door is left as it hangs. */
export const isShut = ({ hold }: DoorwayCell) => hold !== "open" && hold !== "door";

/** Whether a doorway cell read holds a door. */
export const hasDoor = ({ doorway }: Pick<HomeRead, "doorway">): boolean => doorway.some(({ hold }) => hold === "door");

/** Whether the home's door is shut: a door cell is read and every door cell reads shut. A state not told is never shut. */
export const doorShut = (home: Pick<HomeRead, "doorway">): boolean => hasDoor(home) && home.doorway.every(({ hold, open }) => hold !== "door" || open === false);

/** Whether every doorway cell is loaded and none holds a door: a home recorded hung has lost its door. */
export const doorGone = ({ doorway }: Pick<HomeRead, "doorway">): boolean => doorway.every(({ hold }) => hold !== "door" && hold !== "unknown");

/**
 * Null when the home can be shut now with what `inventory` holds, less the `reserved` kinds; else the first cause. Every
 * cell that is no full block needs one, an unloaded one too. `onRead` is given the read the answer comes from.
 */
export async function shutRefusal(runtime: Pick<BotRuntime, "cellsAt" | "blockKinds" | "itemFamily">, layout: Pick<HomeLayout, "room" | "doorway" | "walls">, snapshot: Pick<BotSnapshot, "players" | "mobs" | "hostiles">, inventory: BotSnapshot["inventory"], reserved: ReadonlySet<string>, onRead?: (home: HomeRead) => void): Promise<ShutRefusal | null> {
  const home = await readHome(runtime, layout, inventory.map((stack) => stack.name));
  onRead?.(home);
  const door = hasDoor(home);
  if (home.breach !== null) return { why: "wall", at: home.breach, door };
  if (door) return { why: "door" };
  const who = homeOccupant(layout, snapshot);
  if (who !== null) return { why: "occupied", who };
  const open = home.doorway.filter(({ hold }) => hold !== "full").length;
  // The same blocks the small home's build leaves out of its doorway (its station and storage), through the build's own filter.
  const carried = roofKinds(inventory, home.kinds, reserved, await unusedItems(runtime)).reduce((sum, kind) => sum + kind.count, 0);
  return carried >= open ? null : { why: "blocks", short: open - carried };
}

/** The plain dig's step: by day it is refused without minutes. */
export const plainDigStep = (byDay: boolean): string => (byDay ? '{"skill":"dig_shelter","minutes":<1-15>}' : '{"skill":"dig_shelter"}');

/** The end of a doorless home's shut-in that finds a door in the doorway: the same step, sent again, stays behind it. */
export function hungHomeRefusal(door: Position, byDay: boolean): string {
  const step = byDay ? '{"skill":"dig_shelter","home":true,"minutes":<1-15>}' : '{"skill":"dig_shelter","home":true}';
  return `my small home at ${placeText(door)} has a door: ${step} stays in it behind the door`;
}

/**
 * An open wall, floor or roof cell and the build that fills it, in two halves: the shut-in's ends, the night question and
 * the goal prompt's door line all say these words.
 */
export function breachWords(layout: Pick<HomeLayout, "doorway" | "template">, breach: Position): { readonly open: string; readonly fill: string } {
  const [{ x, y, z }] = layout.doorway;
  return { open: `the wall at ${cellOf(breach)} is open`, fill: `${JSON.stringify({ skill: "build", template: layout.template, own: true, x, y, z })} fills the wall` };
}
