// Whose container a cell is (spec 2026-12-23-collab-s2a-chests D1): the one rule the runtime refuses by and the brain
// filters by. `chestOwnerOf` is pure: the claims, the cells and this bot's placement are read by the caller.
// `guardedBreak` reads the bot (its claims and blocks) and is the break refusal built on it.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { OwnedClaim } from "../bot-data/sign-claims.js";
import type { DoorHinge } from "./block-states.js";
import { readSignClaims } from "./claim-provider.js";
import { isLocationOwnedContainer } from "./containers.js";
import { hingeSideOffset } from "./door-hinge.js";
import { facingVector, HORIZONTAL_FACINGS, type HorizontalFacing } from "./facing.js";
import { familyIndexOf } from "./item-families.js";
import { plotBox } from "./plots.js";
import { plotBoxesAt } from "./protected-regions.js";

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

/** A box of cells, inclusive on every side. */
export interface Box {
  readonly min: Position3;
  readonly max: Position3;
}

/**
 * The village plot boxes the judge reads (collaboration S3 D4; `plotBoxesFor` in protected-regions builds them): `open`
 * holds the village farms and warehouses, whose chests are nobody's; `stores` holds every warehouse, whose door derives no
 * home plot. Without it (`NO_PLOTS`) every judgement is the S2a one.
 */
export interface PlotBoxes {
  readonly open: readonly Box[];
  readonly stores: readonly Box[];
}

export const NO_PLOTS: PlotBoxes = { open: [], stores: [] };

/** Whether `cell` lies in `box` (both corners included). */
export function holds(box: Box, cell: Position3): boolean {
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
 * the home plots of the doors (`plotBox("home", door)`, the plot counts for containers only) together, oldest first. A cell
 * in an open village box is nobody's first (collaboration S3 D4); a door in a store box derives no home plot (D4).
 */
function ownerAt(claims: readonly OwnedBox[], cell: Position3, placedBySelf: boolean, plots: PlotBoxes): string | null {
  if (plots.open.some((box) => holds(box, cell))) return null;
  const structures = claims.filter((claim) => claim.kind === "structure" && holds(claim, cell));
  if (structures.length > 0) return ownerOfOldest(structures);
  if (placedBySelf) return null;
  const covering = claims.filter(
    (claim) =>
      (claim.kind === "area" && holds(claim, cell))
      || (claim.door !== null && !plots.stores.some((box) => holds(box, claim.door!)) && holds(plotBox("home", claim.door), cell)),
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
  plots: PlotBoxes = NO_PLOTS,
): string | null {
  for (const cell of cells) {
    const owner = ownerAt(claims, cell, placedBySelf, plots);
    if (owner !== null) return owner;
  }
  for (const cell of above) {
    const owner = ownerAt(claims, cell, false, plots);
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

const shifted = (cell: Position3, dy: number): Position3 => ({ x: cell.x, y: cell.y + dy, z: cell.z });
const sameCell = (a: Position3, b: Position3): boolean => a.x === b.x && a.y === b.y && a.z === b.z;

/** Whether two cells touch face to face: the support of a sign is always one block from it. */
const adjacent = (a: Position3, b: Position3): boolean => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z) === 1;

/**
 * The block a sign stands on or hangs on, from its states: a wall sign (a `facing`, no `rotation`) hangs on the block
 * behind it; a standing sign (`rotation`) stands on the block below. Hanging signs are not in the `sign` family, so they
 * claim nothing and get no rule here. (unverified: vanilla sign states, not measured on the server yet.)
 */
function supportOf(bot: Bot, sign: Position3): Position3 | null {
  const block = bot.blockAt(new Vec3(sign.x, sign.y, sign.z));
  if (!block || !familyIndexOf(bot).blockFamilies(block.name).includes("sign")) return null;
  const { facing, rotation } = block.getProperties();
  if (typeof facing === "string" && rotation === undefined && HORIZONTAL_FACINGS.includes(facing as HorizontalFacing)) {
    const way = facingVector(facing as HorizontalFacing);
    return { x: sign.x - way.x, y: sign.y, z: sign.z - way.z };
  }
  return rotation === undefined ? null : shifted(sign, -1);
}

/** The location-owned containers standing directly above the given cells: the containers an owner of these cells reaches too. */
export function containersAbove(bot: Bot, cells: readonly Position3[]): Position3[] {
  const families = familyIndexOf(bot);
  return cells.flatMap((cell) => {
    const upper = bot.blockAt(new Vec3(cell.x, cell.y + 1, cell.z));
    return upper && isLocationOwnedContainer(families, upper.name) ? [upper.position] : [];
  });
}

/** Whether this bot placed the container at a cell: the store's answer, given to the judge as a function. */
export type PlacedHere = (cell: Position3) => boolean;

/**
 * The owner of a container from its cells, the containers above them and the placement answer (spec D1): the one judge
 * of the runtime's gate, report and break guard (brain/src/chest-facts.ts calls chestOwnerOf directly). A container above
 * counts only when another owns it, judged with its own placement (a chest this bot placed on a neighbour's area does
 * not make the chest below it a neighbour's).
 */
export function judgeContainerOwner(
  claims: readonly OwnedBox[],
  cells: readonly Position3[],
  above: readonly Position3[],
  placedHere: PlacedHere,
  plots: PlotBoxes = NO_PLOTS,
): string | null {
  const placedBySelf = cells.every(placedHere);
  const covering = above.filter((upper) => chestOwnerOf(claims, [upper], [], placedHere(upper), plots) !== null);
  return chestOwnerOf(claims, cells, covering, placedBySelf, plots);
}

/** The bot's own claim holds one of the cells: a room or an area of its own, or the home plot of its own door. */
export function ownClaimHolds(claims: readonly OwnedBox[], cells: readonly Position3[]): boolean {
  return claims.some((claim) => claim.own && cells.some((cell) => holds(claim, cell) || (claim.door !== null && holds(plotBox("home", claim.door), cell))));
}

/** The break guard reads no store: a container is judged as not placed by this bot (plan 2026-12-23-collab-s2a-chests Task 2, synchronous). */
const NOT_PLACED_HERE: PlacedHere = () => false;

/** The owner of a container of another's: judged by the one judge, with the containers above it counted too. */
function containerOwner(bot: Bot, claims: readonly OwnedClaim[], block: NonNullable<ReturnType<Bot["blockAt"]>>): string | null {
  if (!isLocationOwnedContainer(familyIndexOf(bot), block.name)) return null;
  const cells = containerCells(block);
  // The break guard opens no village box (spec D1: `plots.open` is for routes and use only); a warehouse door derives no plot.
  return judgeContainerOwner(claims, cells, containersAbove(bot, cells), NOT_PLACED_HERE, { open: [], stores: plotBoxesAt(bot).stores });
}

/** The states of the door half `half` standing at a cell, or null (the game's door tag, read from the block the bot sees). */
function doorHalfStates(bot: Bot, cell: Position3, half: "lower" | "upper") {
  const block = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
  if (!block || !familyIndexOf(bot).blockFamilies(block.name).includes("door")) return null;
  const states = block.getProperties();
  return states.half === half ? states : null;
}

/**
 * The lower cells of a claimed door and of its double door. The second leaf is the door away from the claimed one's hinge
 * with the same facing and the other hinge, both its halves standing; any other door beside it is a door of its own. Two
 * owners' doors set that way read as one double door: their states tell nothing apart.
 */
function doubleDoorLowers(bot: Bot, door: Position3): Position3[] {
  const claimed = doorHalfStates(bot, door, "lower");
  if (!claimed) return [door];
  const hingeSide = hingeSideOffset(claimed.facing as HorizontalFacing, claimed.hinge as DoorHinge);
  const leaf = { x: door.x - hingeSide.x, y: door.y, z: door.z - hingeSide.z };
  const lower = doorHalfStates(bot, leaf, "lower");
  const paired = lower !== null && lower.facing === claimed.facing && lower.hinge !== claimed.hinge && doorHalfStates(bot, shifted(leaf, 1), "upper") !== null;
  return paired ? [door, leaf] : [door];
}

/**
 * Whether a cell is part of a claim's door: the block under the door or under any leaf of its double door (whatever block
 * it is), and, for a door block (the door family), the lower and upper halves of a leaf. Only cells within one block of
 * the door are read, so the world is read near a door alone.
 */
function isDoorPart(bot: Bot, door: Position3, cell: Position3, families: readonly string[]): boolean {
  if (Math.abs(cell.x - door.x) + Math.abs(cell.z - door.z) > 1 || Math.abs(cell.y - door.y) > 1) return false;
  return doubleDoorLowers(bot, door).some(
    (lower) => sameCell(shifted(lower, -1), cell) || (families.includes("door") && (sameCell(lower, cell) || sameCell(shifted(lower, 1), cell))),
  );
}

/** Whether a cell is a claim's sign, or the block that sign stands on or hangs on. */
function isSignPart(bot: Bot, claim: OwnedClaim, cell: Position3, families: readonly string[]): boolean {
  if (families.includes("sign") && sameCell(claim.sign, cell)) return true;
  if (!adjacent(claim.sign, cell)) return false;
  const support = supportOf(bot, claim.sign);
  return support !== null && sameCell(support, cell);
}

/**
 * The owner of a double door, judged by the oldest claim holding any of its leaves: an own claim older than another's
 * keeps the door, and a later sign beside it by another (on the other leaf) does not take it over. Null when no claim
 * holds the door or the oldest is the bot's own.
 */
function doorOwnerAt(bot: Bot, claims: readonly OwnedClaim[], door: Position3): string | null {
  const leaves = doubleDoorLowers(bot, door);
  const holding = claims.filter((claim) => {
    const held = claim.door;
    return held !== null && leaves.some((leaf) => sameCell(held, leaf));
  });
  return holding.length === 0 ? null : ownerOfOldest(holding);
}

/**
 * The owner of a claim's sign or the block it stands on, or of a claim's door part (a half, the block under it, a second
 * leaf) by the door's oldest claim, at a cell. Null when no other owner's part holds it.
 */
function partOwner(bot: Bot, claims: readonly OwnedClaim[], cell: Position3, families: readonly string[]): string | null {
  for (const claim of claims) {
    if (!claim.own && isSignPart(bot, claim, cell, families)) return claim.owner;
    if (claim.door !== null && isDoorPart(bot, claim.door, cell, families)) {
      const owner = doorOwnerAt(bot, claims, claim.door);
      if (owner !== null) return owner;
    }
  }
  return null;
}

/**
 * The refusal of a break of one cell that another owner guards (spec 2026-12-23-collab-s2a-chests D2): a location-owned
 * container of theirs (either half of a double chest, or one set on theirs), a claim's sign and the block it stands on
 * or hangs on, and a claim's door: its halves, the block under it, and for a double door each leaf and the block under
 * it. A door is judged by the oldest claim holding any of its leaves (an own older claim keeps it). Null when no other
 * owner guards the cell, which is the common case: judged
 * first from the claims alone. Synchronous: this bot's own placements are not read here, so `placedBySelf` is false and
 * a chest it placed on a neighbour's plot reads as theirs for breaks (conservative).
 */
export function guardedBreak(bot: Bot, cell: Position3): string | null {
  const claims = readSignClaims(bot)?.all(bot.game.dimension) ?? [];
  if (!claims.some((claim) => !claim.own)) return null;
  const block = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
  if (!block) return null;
  const owner = containerOwner(bot, claims, block) ?? partOwner(bot, claims, cell, familyIndexOf(bot).blockFamilies(block.name));
  return owner === null ? null : `it is ${JSON.stringify(owner)}'s ${block.name}: leave it`;
}
