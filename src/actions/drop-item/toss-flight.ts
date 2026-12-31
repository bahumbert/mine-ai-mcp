// Whether the solid things between a giver and a recipient let a tossed item get to them: the flight is followed tick by
// tick against the world's block shapes. A stance by distance alone tossed the stack against a shut door (live
// 2026-12-27, 6 of 6; facts/relations-hand-off-2026-11.md "Toss flight").
import { boxEntry, obstaclesOf, type CollisionBox, type WorldView } from "../../navigation/index.js";
import { reaches, tossRestAt } from "./hand-over-clearance.js";
import { PLAYER_EYE_HEIGHT, tossAimHeight } from "./hand-over.js";

interface Point {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * Vanilla's toss, scatter left out. `LivingEntity.createItemStackToDrop`: the item leaves 0.3 under the eyes at 0.3 blocks
 * a tick along the look, 0.1 up added. `ItemEntity.tick`: each tick it loses 0.04 of rise, moves, and keeps 0.98 of its speed.
 */
const SPAWN_BELOW_EYES = 0.3;
const TOSS_SPEED = 0.3;
const TOSS_LIFT = 0.1;
const GRAVITY = 0.04;
const DRAG = 0.98;

/** Half the width of a dropped item: its side edges are followed beside its middle. */
const ITEM_HALF_WIDTH = 0.125;

/** A box of this much reach below its cell: a fence, a wall and a gate stand half a block into the cell above. */
const TALLEST_OVERHANG = 1;

/** Slack on a box's top, and how far above a floor a landed item slides, so the floor itself is not in its way. */
const SURFACE_SLACK = 1e-3;

/** What the item meets on a straight piece of its way: the share of the piece done, and whether it came down on a top. */
interface Hit {
  readonly at: number;
  readonly onTop: boolean;
}

/** The whole numbers of the cells from `a` to `b`, with `below` more under the lower one. */
function cellsBetween(a: number, b: number, below = 0): number[] {
  const low = Math.floor(Math.min(a, b)) - below;
  return Array.from({ length: Math.floor(Math.max(a, b)) - low + 1 }, (_, index) => low + index);
}

/** The first box on the piece from `from` to `to`; an unloaded cell counts as a side at its start. */
function firstHit(read: WorldView["blockAt"], from: Point, to: Point): Hit | null {
  const along = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z };
  const ys = cellsBetween(from.y, to.y, TALLEST_OVERHANG);
  const zs = cellsBetween(from.z, to.z);
  const cells = cellsBetween(from.x, to.x).flatMap((x) => ys.flatMap((y) => zs.map((z) => ({ x, y, z }))));
  let first: Hit | null = null;
  for (const cell of cells) {
    const boxes = obstaclesOf(read(cell.x, cell.y, cell.z), cell.x, cell.z);
    if (boxes === null) return { at: 0, onTop: false };
    for (const box of boxes) first = earlier(first, hitOf(box, cell, from, along));
  }
  return first;
}

function hitOf(box: CollisionBox, cell: Point, from: Point, along: Point): Hit | null {
  const at = boxEntry([box], cell, from, along);
  if (at === null || at > 1) return null;
  return { at, onTop: along.y < 0 && Math.abs(from.y + along.y * at - (cell.y + box.maxY)) <= SURFACE_SLACK };
}

/** The earlier of two hits; a side wins a tie, as an item that meets a corner is not sure to land. */
function earlier(first: Hit | null, next: Hit | null): Hit | null {
  if (next === null) return first;
  if (first === null || next.at < first.at - SURFACE_SLACK) return next;
  return next.at <= first.at + SURFACE_SLACK && !next.onTop ? next : first;
}

const between = (from: Point, to: Point, share: number): Point => ({
  x: from.x + (to.x - from.x) * share,
  y: from.y + (to.y - from.y) * share,
  z: from.z + (to.z - from.z) * share,
});

/**
 * Where an item thrown from `start` with `velocity` lands: on the first top it comes down on, or at `floor`, the
 * recipient's height. Null when it meets a side or an unloaded cell first.
 */
function landing(read: WorldView["blockAt"], start: Point, velocity: Point, floor: number): Point | null {
  const speed = { ...velocity };
  let at = start;
  // Gravity brings it down to any floor within a few dozen ticks: the loop ends at the floor or at a box.
  while (at.y > floor) {
    speed.y -= GRAVITY;
    let next = { x: at.x + speed.x, y: at.y + speed.y, z: at.z + speed.z };
    const lands = next.y <= floor;
    if (lands) next = between(at, next, (at.y - floor) / (at.y - next.y));
    const hit = firstHit(read, at, next);
    if (hit !== null) return hit.onTop ? between(at, next, hit.at) : null;
    at = next;
    speed.x *= DRAG;
    speed.y *= DRAG;
    speed.z *= DRAG;
  }
  return at;
}

/** The speed of a toss from feet at `giver`, looking at the aim point of a hand-over (`tossAimHeight`). */
function tossVelocity(giver: Point, recipient: Point, aimDistance: number): Point {
  const dx = recipient.x - giver.x;
  const dz = recipient.z - giver.z;
  const distance = Math.hypot(dx, dz);
  const rise = recipient.y + tossAimHeight(distance, aimDistance) - (giver.y + PLAYER_EYE_HEIGHT);
  const pitch = Math.atan2(rise, distance);
  const across = distance === 0 ? 0 : (TOSS_SPEED * Math.cos(pitch)) / distance;
  return { x: dx * across, y: TOSS_SPEED * Math.sin(pitch) + TOSS_LIFT, z: dz * across };
}

/** Whether one line of the item, offset sideways by `side` from its middle, gets through: to where it lands and on as it slides. */
function lineGetsThrough(read: WorldView["blockAt"], giver: Point, recipient: Point, aimDistance: number, side: Point): boolean {
  const offset = (point: Point) => ({ x: point.x + side.x, y: point.y, z: point.z + side.z });
  const start = offset({ x: giver.x, y: giver.y + PLAYER_EYE_HEIGHT - SPAWN_BELOW_EYES, z: giver.z });
  const landed = landing(read, start, tossVelocity(giver, recipient, aimDistance), recipient.y);
  if (landed === null) return false;
  const middle = tossRestAt(giver, recipient, aimDistance);
  if (!reaches({ position: recipient }, { ...middle, y: landed.y })) return false;
  // It slides forward only: an item that landed past the rest has nothing to slide back through.
  const rest = offset(middle);
  const forward = (rest.x - landed.x) * (recipient.x - giver.x) + (rest.z - landed.z) * (recipient.z - giver.z) > 0;
  const height = landed.y + SURFACE_SLACK;
  return !forward || firstHit(read, { ...landed, y: height }, { x: rest.x, y: height, z: rest.z }) === null;
}

/**
 * Whether a toss thrown by a giver with feet at `giver`, aimed for `aimDistance` toward a recipient with feet at
 * `recipient`, gets to where the recipient picks it up: its middle and both side edges meet no side of a block, and it
 * comes to rest in their reach.
 */
export function tossFlight(read: WorldView["blockAt"], giver: Point, recipient: Point, aimDistance: number): boolean {
  const distance = Math.hypot(recipient.x - giver.x, recipient.z - giver.z);
  const edge = distance === 0 ? { x: 0, z: 0 } : { x: (-(recipient.z - giver.z) / distance) * ITEM_HALF_WIDTH, z: ((recipient.x - giver.x) / distance) * ITEM_HALF_WIDTH };
  return [0, 1, -1].every((side) => lineGetsThrough(read, giver, recipient, aimDistance, { x: edge.x * side, y: 0, z: edge.z * side }));
}
