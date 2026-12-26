/**
 * What a sign by a door claims (spec 2026-11-25-sign-claims D2, D3): line 1 names the owner, the door beside the sign
 * leads into a room, claimed with the 9 x 9 home plot on the door; a room the fill cannot close (an open window, no
 * roof, too big) gives an area around the sign instead. Position only: no player-name check, a forged name stays a claim.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { SIGN_LINE_MAX } from "../actions/place-sign/contract.js";
import type { SignReading } from "../actions/read-signs/contract.js";
import { MAX_REGION_SIDE } from "../bot-data/protected-regions.js";
import { floodRoom, type RoomFill } from "../navigation/index.js";
import { facingVector, HORIZONTAL_FACINGS, type HorizontalFacing } from "./facing.js";
import { blockFamilyStates } from "./item-families.js";
import { plotBox } from "./plots.js";

export interface ClaimSettings {
  /** Half side of the area claimed around a sign whose door leads into no closed room. */
  readonly radius: number;
  /** How far from the door, on each axis, the room fill may go. */
  readonly scanSide: number;
  /** The most cells the room fill counts before it calls the room too big. */
  readonly scanCells: number;
}

export interface Vec3Like { readonly x: number; readonly y: number; readonly z: number }

export interface SignClaim {
  owner: string;
  kind: "structure" | "area";
  /** An unloaded cell stopped the room fill: an area for now, computed again at the next sighting. */
  pending: boolean;
  min: Vec3Like;
  max: Vec3Like;
  door: Vec3Like | null;
}

type RoomSide = { readonly start: Vec3; readonly fill: RoomFill };

/** The owner a sign's front names: line 1, trimmed and cut to `SIGN_LINE_MAX` characters; null when blank. */
export function signOwner(front: readonly string[]): string | null {
  const owner = Array.from((front[0] ?? "").trim()).slice(0, SIGN_LINE_MAX).join("").trim();
  return owner === "" ? null : owner;
}

/** Whether a sign stands beside a door (spec D2): within one block of its foot on x and z, from that height to two above. */
export function signStandsBeside(door: Vec3Like, sign: Vec3Like): boolean {
  const height = sign.y - door.y;
  return Math.abs(sign.x - door.x) <= 1 && Math.abs(sign.z - door.z) <= 1 && height >= 0 && height <= 2;
}

/**
 * The lower cell of the door beside a sign: a door cell within one block sideways whose two cells the sign stands beside,
 * or one above the top (a sign over the door). The nearest by Chebyshev distance, then the lowest; null when none.
 */
export function doorBeside(bot: Bot, sign: Vec3Like): Vec3 | null {
  let best: { cell: Vec3; distance: number } | null = null;
  for (const offset of DOOR_SEARCH_OFFSETS) {
    const lower = doorFootAt(bot, searchCell(sign, offset));
    // Beside the door's two cells or one above its top (spec D2's prose; its formula read on the upper cell also let a
    // sign one below the door's foot in).
    if (!lower || !signStandsBeside(lower, sign)) continue;
    const distance = Math.max(Math.abs(offset.x), Math.abs(offset.y), Math.abs(offset.z));
    if (!best || distance < best.distance || (distance === best.distance && lower.y < best.cell.y)) best = { cell: lower, distance };
  }
  return best?.cell ?? null;
}

/** The cells around a sign a door cell beside it can be in: one block sideways, from one below to two above. */
const DOOR_SEARCH_OFFSETS: readonly Vec3Like[] = [-1, 0, 1, 2].flatMap((y) => [-1, 0, 1].flatMap((x) => [-1, 0, 1].map((z) => ({ x, y, z }))));

const searchCell = (sign: Vec3Like, offset: Vec3Like): Vec3 => new Vec3(sign.x + offset.x, sign.y + offset.y, sign.z + offset.z);

/** Whether every cell `doorBeside` reads around the sign is loaded: only then does finding no door mean there is none. */
export function isDoorSearchLoaded(bot: Bot, sign: Vec3Like): boolean {
  return DOOR_SEARCH_OFFSETS.every((offset) => bot.blockAt(searchCell(sign, offset)) !== null);
}

/** The lower cell of the door whose half fills `cell`, or null when no door is there. */
function doorFootAt(bot: Bot, cell: Vec3): Vec3 | null {
  const block = bot.blockAt(cell);
  if (!block || !blockFamilyStates(bot, "door").has(block.stateId)) return null;
  return block.getProperties().half === "upper" ? cell.offset(0, -1, 0) : cell;
}

/** The horizontal offset a door's `facing` points along: its two sides are the door cell plus and minus it. */
function doorAxis(bot: Bot, door: Vec3): Vec3 | null {
  const facing = bot.blockAt(door)?.getProperties().facing;
  if (!HORIZONTAL_FACINGS.includes(facing as HorizontalFacing)) return null;
  const way = facingVector(facing as HorizontalFacing);
  return new Vec3(way.x, 0, way.z);
}

/** The fill of the room on one side of the door, started one cell up when furniture fills the cell behind the door. */
function fillSide(bot: Bot, side: Vec3, door: Vec3, settings: ClaimSettings): RoomSide {
  const bounds = { min: door.offset(-settings.scanSide, -settings.scanSide, -settings.scanSide), max: door.offset(settings.scanSide, settings.scanSide, settings.scanSide) };
  // A door obstructs shut or open (prismarine-block gives one bounding box per block, not per state): the fill needs no
  // door rule to treat the doorway as a wall.
  const fill = floodRoom(bot, side, bounds, settings.scanCells);
  if (fill.kind !== "blocked") return { start: side, fill };
  const above = side.offset(0, 1, 0);
  return { start: above, fill: floodRoom(bot, above, bounds, settings.scanCells) };
}

/** The room a claim covers: the one enclosed side, or of two the one away from the sign (same distance: the smaller). */
function claimedRoom(sides: readonly RoomSide[], sign: Vec3): (RoomFill & { kind: "enclosed" }) | null {
  const enclosed = sides.filter((side): side is RoomSide & { fill: RoomFill & { kind: "enclosed" } } => side.fill.kind === "enclosed");
  if (enclosed.length === 0) return null;
  if (enclosed.length === 1) return enclosed[0]!.fill;
  const [a, b] = enclosed as [typeof enclosed[number], typeof enclosed[number]];
  const away = a.start.distanceSquared(sign) - b.start.distanceSquared(sign);
  if (away !== 0) return (away > 0 ? a : b).fill;
  return (a.fill.cells <= b.fill.cells ? a : b).fill;
}

/** Cut a box to `MAX_REGION_SIDE` per axis: a full-width window inside the box, centred on the door where it fits. */
function clampAroundDoor(min: Vec3, max: Vec3, door: Vec3): { min: Vec3Like; max: Vec3Like } {
  const half = Math.floor(MAX_REGION_SIDE / 2);
  const axis = (low: number, high: number, at: number): [number, number] => {
    if (high - low + 1 <= MAX_REGION_SIDE) return [low, high];
    const from = Math.min(Math.max(low, at - half + 1), high - MAX_REGION_SIDE + 1);
    return [from, from + MAX_REGION_SIDE - 1];
  };
  const [x0, x1] = axis(min.x, max.x, door.x);
  const [y0, y1] = axis(min.y, max.y, door.y);
  const [z0, z1] = axis(min.z, max.z, door.z);
  return { min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 } };
}

const plain = (cell: Vec3Like): Vec3Like => ({ x: cell.x, y: cell.y, z: cell.z });

/**
 * The claim of a sign: null unless its known line 1 names an owner and a door stands beside it. The room behind the
 * door, walls, floor and roof included, united with the 9 x 9 home plot on the door, is a `structure`; else the cube
 * of `radius` around the sign is an `area`, `pending` when an unloaded cell kept the room fill from deciding.
 */
export function claimOfSign(bot: Bot, reading: SignReading, settings: ClaimSettings): SignClaim | null {
  const owner = reading.known ? signOwner(reading.front) : null;
  if (owner === null) return null;
  const sign = new Vec3(reading.position.x, reading.position.y, reading.position.z);
  const door = doorBeside(bot, sign);
  if (!door) return null;
  const axis = doorAxis(bot, door);
  const sides = axis ? [door.plus(axis), door.minus(axis)].map((side) => fillSide(bot, side, door, settings)) : [];
  const room = claimedRoom(sides, sign);
  if (room) {
    const wall = room.min.offset(-1, -1, -1);
    const roof = room.max.offset(1, 1, 1);
    const zone = plotBox("home", door, true);
    const min = new Vec3(Math.min(wall.x, zone.min.x), Math.min(wall.y, zone.min.y), Math.min(wall.z, zone.min.z));
    const max = new Vec3(Math.max(roof.x, zone.max.x), Math.max(roof.y, zone.max.y), Math.max(roof.z, zone.max.z));
    const box = clampAroundDoor(min, max, door);
    return { owner, kind: "structure", pending: false, ...box, door: plain(door) };
  }
  const pending = sides.some((side) => side.fill.kind === "unloaded");
  const r = settings.radius;
  return { owner, kind: "area", pending, min: plain(sign.offset(-r, -r, -r)), max: plain(sign.offset(r, r, r)), door: plain(door) };
}
