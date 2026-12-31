/** Loaded terrain and crowd geometry for a creeper escape. No controls or policy. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isHostile } from "../../perception/combat/threats.js";
import type { CreeperObservation } from "../../perception/combat/creepers.js";
import { hasSelfExplosion } from "../../../world/combat-data.js";
import { liveBlockReader } from "../../../navigation/mineflayer/world.js";
import {
  GEOMETRY_FULL_CUBE,
  isDry,
  isHeadPassable,
  isLiquid,
  isPassable,
  isSafeSupport,
  isSolid,
  isStandableTop,
  navigationFeet,
} from "../../../navigation/world/block-geometry.js";
import type { WorldView } from "../../../navigation/world/world.js";
type Entity = Bot["entity"];
type Read = WorldView["blockAt"];

/** The headings tried, in order: the away direction first, then these angles either side of the fuse's away. */
const RETREAT_HEADING_ANGLES = [0, 22.5, -22.5, 45, -45, 67.5, -67.5, 90, -90];
/** How far ahead of the body, in blocks, the escape sweeps for a wall, a drop, liquid or a one-block step. */
const SWEEP_DISTANCES = [0.3, 0.6, 0.9, 1.2];
/** Blocks past a step that must be flat ground at the step's top, so the landing is not a fall. */
const LANDING_BLOCKS = 3;

export type CreeperRetreatPlan = {
  /** The heading to run, or null when every heading is refused. */
  readonly heading: Vec3 | null;
  /** Hold jump while the body passes a one-block step; released otherwise. */
  readonly jump: boolean;
  /** Why each heading was refused, each heading counted once, in this order of checks. */
  readonly refused: { readonly toward: number; readonly wall: number; readonly ground: number; readonly crowd: number };
};

type CellVerdict = "clear" | "step" | "wall" | "ground";

/**
 * A cell the body stands in at feet level `y`: dry, passable, with a head room cell above and a floor under it. A drop
 * (no floor at `y - 1`, support two below) counts as flat only when `allowDrop` (the sweep), not for a landing.
 */
function flatCell(read: Read, x: number, y: number, z: number, allowDrop: boolean): "clear" | "wall" | "ground" {
  const feet = read(x, y, z);
  const head = read(x, y + 1, z);
  const floor = read(x, y - 1, z);
  const below = read(x, y - 2, z);
  if (feet.kind !== "loaded" || head.kind !== "loaded" || floor.kind !== "loaded" || below.kind !== "loaded") return "ground";
  if (isLiquid(feet) || isLiquid(head) || isLiquid(floor)) return "ground";
  // A low ceiling is a wall as much as a block at feet height.
  if (!isPassable(feet) || !isHeadPassable(head)) return "wall";
  if (!isDry(feet) || !isDry(head)) return "ground";
  // A landing needs safe support (not a damaging block such as magma); the sweep keeps the plain solid-or-top test.
  const standsOn = (block: typeof floor) => (allowDrop ? isSolid(block) || isStandableTop(block) : isSafeSupport(block));
  const supported = standsOn(floor) || (allowDrop && standsOn(below));
  return supported ? "clear" : "ground";
}

/** One swept cell at feet level `y`: flat, a one-block step (full block at `y`, two dry passable cells above), or refused. */
function sweptCell(read: Read, x: number, y: number, z: number): CellVerdict {
  const feet = read(x, y, z);
  if (feet.kind !== "loaded") return "ground";
  if (isLiquid(feet)) return "ground";
  if (isPassable(feet)) return flatCell(read, x, y, z, true);
  if ((feet.bits & GEOMETRY_FULL_CUBE) === 0) return "wall";
  const body = read(x, y + 1, z);
  const head = read(x, y + 2, z);
  if (body.kind !== "loaded" || head.kind !== "loaded") return "ground";
  if (!isPassable(body) || !isPassable(head)) return "wall";
  if (!isDry(body) || !isDry(head)) return "ground";
  return "step";
}

type Sweep = { readonly blocked: "wall" | "ground" | null; readonly jump: boolean };

/** The landing past a step at `stepDistance`: flat, level with the step's top, for `LANDING_BLOCKS` blocks. */
function landing(read: Read, level: number, cellsAt: (distance: number) => readonly { x: number; z: number }[], stepDistance: number): "wall" | "ground" | null {
  let ground = false;
  for (let blocks = 1; blocks <= LANDING_BLOCKS; blocks++) {
    for (const cell of cellsAt(stepDistance + blocks)) {
      const verdict = flatCell(read, cell.x, level + 1, cell.z, false);
      if (verdict === "wall") return "wall";
      if (verdict === "ground") ground = true;
    }
  }
  return ground ? "ground" : null;
}

/** Head room for the jump at a step at `firstStep`: a passable cell two above the feet, under the bot and under the sweep up to the step. */
function headroom(read: Read, level: number, cellsAt: (distance: number) => readonly { x: number; z: number }[], firstStep: number): "wall" | "ground" | null {
  let ground = false;
  for (const distance of [0, ...SWEEP_DISTANCES.filter((d) => d <= firstStep)]) {
    for (const cell of cellsAt(distance)) {
      const above = read(cell.x, level + 2, cell.z);
      if (above.kind !== "loaded") ground = true;
      else if (!isPassable(above)) return "wall";
    }
  }
  return ground ? "ground" : null;
}

/**
 * The body's swept width ahead along `heading`, at the corners of its footprint. A step found in the sweep needs flat ground
 * at the step's top for `LANDING_BLOCKS` blocks past it; the swept width is the body's, not the endpoint's, so a visible cell
 * beyond a corner does not admit a sprint.
 */
function sweep(bot: Bot, read: Read, heading: Vec3, half: number): Sweep {
  const origin = bot.entity.position;
  const onGround = bot.entity.onGround;
  const level = navigationFeet(origin, onGround).y;
  const cellsAt = (distance: number) => {
    const ahead = origin.plus(heading.scaled(distance));
    return [[-half, -half], [-half, half], [half, -half], [half, half]].map(([dx, dz]) => navigationFeet(ahead.offset(dx, 0, dz), onGround));
  };
  let wall = false;
  let ground = false;
  const stepDistances = new Set<number>();
  for (const distance of SWEEP_DISTANCES) {
    for (const cell of cellsAt(distance)) {
      const verdict = sweptCell(read, cell.x, cell.y, cell.z);
      if (verdict === "step") stepDistances.add(distance);
      else if (verdict === "wall") wall = true;
      else if (verdict === "ground") ground = true;
    }
  }
  for (const stepDistance of stepDistances) {
    const verdict = landing(read, level, cellsAt, stepDistance);
    if (verdict === "wall") wall = true;
    else if (verdict === "ground") ground = true;
  }
  if (stepDistances.size > 0) {
    const verdict = headroom(read, level, cellsAt, Math.min(...stepDistances));
    if (verdict === "wall") wall = true;
    else if (verdict === "ground") ground = true;
  }
  return { blocked: wall ? "wall" : ground ? "ground" : null, jump: stepDistances.size > 0 };
}

/** Rotate a horizontal heading about the vertical axis. */
function rotated(heading: Vec3, degrees: number): Vec3 {
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return new Vec3(heading.x * cos - heading.z * sin, 0, heading.x * sin + heading.z * cos);
}

/** Do not commit the next few sprint steps through another mob's body.
 * When already in contact, allow headings that increase separation. */
function clearsCrowd(bot: Bot, heading: Vec3, crowd: readonly Entity[]): boolean {
  return crowd.every((entity) => {
    if (Math.abs(entity.position.y - bot.entity.position.y) > 2) return true;
    const toward = entity.position.minus(bot.entity.position); toward.y = 0;
    const along = toward.dot(heading);
    if (along <= 1e-10) return true;
    const closest = toward.minus(heading.scaled(Math.min(along, 2.5)));
    return closest.norm() >= ((bot.entity.width ?? 0.6) + (entity.width ?? 0.6)) / 2 + 0.6;
  });
}

export function creeperRetreatPlan(bot: Bot, nearby: readonly CreeperObservation[], committed: Vec3 | null, dead: ReadonlySet<number>): CreeperRetreatPlan {
  // Crowd separation ranks the headings that clear the fuses. Its weighted
  // sum can point toward an individual threat, so it cannot by itself
  // establish that a heading separates from a creeper.
  const read = liveBlockReader(bot);
  const half = (bot.entity.width ?? 0.6) / 2 - 0.01;
  const away = new Vec3(0, 0, 0);
  const threats = new Map<number, { id: number; position: Vec3 }>();
  const crowd = Object.values(bot.entities).filter(entity => entity.isValid && !dead.has(entity.id) && isHostile(entity) && !hasSelfExplosion(entity.name, bot.version) && entity.position.distanceTo(bot.entity.position) <= 16);
  for (const threat of [...nearby, ...crowd]) threats.set(threat.id, threat);
  for (const threat of threats.values()) {
    const separation = bot.entity.position.minus(threat.position);
    separation.y = 0;
    const distance = Math.max(separation.norm(), 0.5);
    away.add(separation.scaled(1 / (distance * distance)));
  }
  const swelling = nearby.filter((threat) => threat.swelling);
  const fuses = swelling.length > 0 ? swelling : nearby;
  const fuseAway = new Vec3(0, 0, 0);
  for (const threat of fuses) {
    const separation = bot.entity.position.minus(threat.position);
    separation.y = 0;
    const distance = Math.max(separation.norm(), 0.5);
    fuseAway.add(separation.scaled(1 / (distance * distance)));
  }
  const separatesFromFuses = (heading: Vec3) =>
    fuses.every((threat) => {
      const separation = bot.entity.position.minus(threat.position);
      separation.y = 0;
      // A perpendicular heading is valid; tolerate floating-point rotation error.
      return heading.dot(separation) >= -1e-10;
    });
  const candidates =
    fuseAway.norm() < 0.01
      ? []
      : RETREAT_HEADING_ANGLES.map((degrees) => rotated(fuseAway.normalize(), degrees));
  if (away.norm() >= 0.01) candidates.unshift(away.normalize());

  const refused = { toward: 0, wall: 0, ground: 0, crowd: 0 };
  // A heading that passes the sweep but fails the crowd rule is kept as a fallback, ranked behind the passing ones.
  const passing: { heading: Vec3; jump: boolean; crowdClear: boolean }[] = [];
  for (const heading of candidates) {
    if (!separatesFromFuses(heading)) { refused.toward++; continue; }
    const swept = sweep(bot, read, heading, half);
    if (swept.blocked === "wall") { refused.wall++; continue; }
    if (swept.blocked === "ground") { refused.ground++; continue; }
    passing.push({ heading, jump: swept.jump, crowdClear: clearsCrowd(bot, heading, crowd) });
  }
  passing.sort((a, b) => Number(b.crowdClear) - Number(a.crowdClear) || b.heading.dot(away) - a.heading.dot(away));

  // The committed heading holds while it still separates and sweeps clear, and it clears the crowd or no heading does:
  // without the second part a fallback heading would flip each tick as the creeper drifts.
  let kept: { heading: Vec3; jump: boolean } | null = null;
  if (committed && separatesFromFuses(committed)) {
    const swept = sweep(bot, read, committed, half);
    const crowdOk = clearsCrowd(bot, committed, crowd) || !passing.some((p) => p.crowdClear);
    if (swept.blocked === null && crowdOk) kept = { heading: committed, jump: swept.jump };
  }
  const chosen = kept ?? passing[0] ?? null;
  return { heading: chosen?.heading ?? null, jump: chosen?.jump ?? false, refused };
}

export function creeperRetreatHeading(bot: Bot, nearby: readonly CreeperObservation[], committed: Vec3 | null, dead: ReadonlySet<number>): Vec3 | null {
  return creeperRetreatPlan(bot, nearby, committed, dead).heading;
}
