// Whose container a cell is (spec 2026-12-23-collab-s2a-chests D1): the one rule the runtime refuses by and the brain
// filters by. Pure: the claims, the cells and this bot's placement are read by the caller.
import type { Bot } from "mineflayer";
import { facingVector, type HorizontalFacing } from "./facing.js";
import { plotBox } from "./plots.js";

export interface Position3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** A claim as the judge reads it: `own` is the owner line naming this bot (never the placer), `door` null for none. */
export interface OwnedBox {
  readonly owner: string;
  readonly kind: "structure" | "area";
  readonly own: boolean;
  readonly claimedAt: string;
  readonly min: Position3;
  readonly max: Position3;
  readonly door: Position3 | null;
}

interface Box {
  readonly min: Position3;
  readonly max: Position3;
}

function holds(box: Box, cell: Position3): boolean {
  return cell.x >= box.min.x && cell.x <= box.max.x && cell.y >= box.min.y && cell.y <= box.max.y && cell.z >= box.min.z && cell.z <= box.max.z;
}

/** The owner of the oldest claim of `claims` (ISO times compare as text); null when that claim is the bot's own. */
function ownerOfOldest(claims: readonly OwnedBox[]): string | null {
  const oldest = claims.reduce((first, claim) => (claim.claimedAt < first.claimedAt ? claim : first));
  return oldest.own ? null : oldest.owner;
}

/**
 * The owner of one cell: among the structures holding it the oldest decides (a later second sign does not take a room
 * over); with none, a container this bot placed is its own, so a neighbour's area never locks it out. Then the areas and
 * the home plots of the doors (`plotBox("home", door)`, the plot counts for containers only) together, oldest first.
 */
function ownerAt(claims: readonly OwnedBox[], cell: Position3, placedBySelf: boolean): string | null {
  const structures = claims.filter((claim) => claim.kind === "structure" && holds(claim, cell));
  if (structures.length > 0) return ownerOfOldest(structures);
  if (placedBySelf) return null;
  const covering = claims.filter(
    (claim) => (claim.kind === "area" && holds(claim, cell)) || (claim.door !== null && holds(plotBox("home", claim.door), cell)),
  );
  return covering.length > 0 ? ownerOfOldest(covering) : null;
}

/**
 * The other owner's name for a container, or null when it is the bot's own or nobody's. `cells` are the container's
 * cells (two for a double chest: either half is another's); `above` are the cells above it that hold a container, so a
 * hopper put below another's chest is theirs too. `above` is judged as placed by no one: `placedBySelf` is the
 * container's own.
 */
export function chestOwnerOf(
  claims: readonly OwnedBox[],
  cells: readonly Position3[],
  above: readonly Position3[],
  placedBySelf: boolean,
): string | null {
  for (const cell of cells) {
    const owner = ownerAt(claims, cell, placedBySelf);
    if (owner !== null) return owner;
  }
  for (const cell of above) {
    const owner = ownerAt(claims, cell, false);
    if (owner !== null) return owner;
  }
  return null;
}

/** The side a chest's other half lies on: a `left` half's partner is clockwise of its facing, a `right` half's counter-clockwise (unverified: vanilla ChestBlock, not measured on the server yet). */
const CLOCKWISE: Readonly<Record<HorizontalFacing, HorizontalFacing>> = { north: "east", east: "south", south: "west", west: "north" };
const COUNTER_CLOCKWISE: Readonly<Record<HorizontalFacing, HorizontalFacing>> = { north: "west", west: "south", south: "east", east: "north" };

/** The cells a container occupies: its own, and the other half of a double chest from its `type` and `facing`. */
export function containerCells(block: NonNullable<ReturnType<Bot["blockAt"]>>): Position3[] {
  const here = { x: block.position.x, y: block.position.y, z: block.position.z };
  const { type, facing } = block.getProperties();
  if (type !== "left" && type !== "right") return [here];
  if (typeof facing !== "string" || !(facing in CLOCKWISE)) return [here];
  const side = type === "left" ? CLOCKWISE[facing as HorizontalFacing] : COUNTER_CLOCKWISE[facing as HorizontalFacing];
  const way = facingVector(side);
  return [here, { x: here.x + way.x, y: here.y, z: here.z + way.z }];
}
