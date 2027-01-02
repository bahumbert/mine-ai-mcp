// Where a hand-over is tossed from when other players stand about: a tossed item belongs to whoever reaches it first once its
// pickup delay ends, so the giver throws it where the recipient reaches it and nobody else does (live 2026-12-22, trading in a
// 17x17 room: 3 of 5 lost tosses went to a player standing beside the recipient, facts/relations-swaps-and-chests.md
// "Hand-over clearance").
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { withinItemPickupReach, type StanceCondition } from "../../navigation/index.js";
import { HANDOVER_RANGE } from "./hand-over-stance.js";
import { waterSurfaceOver } from "./recipient-still.js";

interface Point {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface OtherPlayer {
  readonly name: string;
  readonly position: Vec3;
}

/** A toss that rests where only the recipient reaches it. */
export interface TossPlan {
  /** The distance `tossAimHeight` aims for: the recipient's, or less for a toss thrown short of them. */
  readonly aimDistance: number;
  /** Where the item comes to rest. */
  readonly rest: Point;
}

/**
 * How far a toss aimed at a distance (`tossAimHeight`) rests from the giver, as a share of that distance: a simulated vanilla toss
 * rests at 0.67 for 1 block, 1.02 for 1.5 and 1.40 for 2; measured 1.25-1.57 from the 2-block reach (`barter/toss-rest-distance`).
 */
const REST_SHARE = 0.7;

/** The random part of a vanilla toss: 9 in 10 rest within this of the middle (the same simulation, 4000 tosses each). */
const REST_SCATTER = 0.2;

/** The farthest from the recipient a toss may be thrown short: with the scatter still inside their pickup box (1.425 each way). */
const SHORT_OF_RECIPIENT_MAX = 1.1;

/** A dropped item's box: 0.25 blocks each way. */
const ITEM_SIZE = 0.25;

/** A player's `gamemode` in the player list: a spectator picks nothing up. */
const SPECTATOR = 3;

/** Players farther than this from the recipient reach no toss to them (1.1 short of the recipient, plus a pickup box's corner). */
const OTHERS_RADIUS = 5;

/** The other players who can pick an item up near the recipient (seen now, not a spectator). */
export function otherPlayers(bot: Bot, recipientName: string): OtherPlayer[] {
  const recipient = bot.players[recipientName]?.entity;
  if (!recipient) return [];
  return Object.entries(bot.players).flatMap(([name, player]) =>
    !player.entity || player.entity === recipient || player.entity === bot.entity || player.gamemode === SPECTATOR || player.entity.position.distanceTo(recipient.position) > OTHERS_RADIUS
      ? []
      : [{ name, position: player.entity.position.clone() }],
  );
}

/** The sides of the recipient a giver can toss from, for the walk up to them: those with a toss no other player reaches. */
export function clearOfOthers(bot: Bot, recipientName: string): StanceCondition {
  const others = otherPlayers(bot, recipientName);
  return {
    holds: (giver, recipient) => planToss(giver, recipient, others, waterSurfaceOver(bot, recipient)) !== null,
    revision: others.map(({ name, position }) => `${name}@${position.x.toFixed(1)},${position.y.toFixed(1)},${position.z.toFixed(1)}`).join(";"),
  };
}

/** Whether a player could pick up an item resting there, its scatter counted in. */
export function reaches(player: { readonly position: Point }, rest: Point): boolean {
  return withinItemPickupReach(player.position, { position: rest, width: ITEM_SIZE + 2 * REST_SCATTER, height: ITEM_SIZE });
}

/** Where a toss aimed for `aimDistance` toward the recipient comes to rest on open floor at the recipient's height. */
export function tossRestAt(giver: Point, recipient: Point, aimDistance: number): Point {
  const reach = Math.hypot(recipient.x - giver.x, recipient.z - giver.z);
  const share = reach === 0 ? 0 : (REST_SHARE * aimDistance) / reach;
  return { x: giver.x + (recipient.x - giver.x) * share, y: recipient.y, z: giver.z + (recipient.z - giver.z) * share };
}

function tossAimedAt(giver: Point, recipient: Point, aimDistance: number): TossPlan {
  return { aimDistance, rest: tossRestAt(giver, recipient, aimDistance) };
}

/** Whether a player picks up a toss resting at `rest`: at that height, and over water (`surfaceY`) also at the surface the item floats at. */
function reachesToss(player: OtherPlayer, rest: Point, surfaceY: number | null): boolean {
  return reaches(player, rest) || (surfaceY !== null && reaches(player, { ...rest, y: surfaceY }));
}

/**
 * The toss from the giver's feet that no other player reaches: at the recipient's feet, else thrown short of them; null when both are in someone's reach.
 * `surfaceY`: the water surface over the recipient when they stand over water, else null.
 */
export function planToss(giver: Point, recipient: Point, others: readonly OtherPlayer[], surfaceY: number | null = null): TossPlan | null {
  const reach = Math.hypot(recipient.x - giver.x, recipient.z - giver.z);
  const plans = [tossAimedAt(giver, recipient, reach)];
  if (reach > SHORT_OF_RECIPIENT_MAX) plans.push(tossAimedAt(giver, recipient, (reach - SHORT_OF_RECIPIENT_MAX) / REST_SHARE));
  return plans.find(({ rest }) => !others.some((player) => reachesToss(player, rest, surfaceY))) ?? null;
}

/** Directions and distances looked at around the recipient for a spot to toss from. */
const DIRECTIONS = 24;
const DISTANCES = [0.5, 1, 1.5, HANDOVER_RANGE];

/** Whether any spot in reach of the recipient, walls apart, has a toss only they reach: with none, no route is worth searching. */
export function anyClearSpot(recipient: Point, others: readonly OtherPlayer[], surfaceY: number | null = null): boolean {
  return DISTANCES.some((distance) =>
    Array.from({ length: DIRECTIONS }, (_, index) => (index * 2 * Math.PI) / DIRECTIONS).some((angle) => {
      const giver = { x: recipient.x + Math.cos(angle) * distance, y: recipient.y, z: recipient.z + Math.sin(angle) * distance };
      return planToss(giver, recipient, others, surfaceY) !== null;
    }),
  );
}

/** The names of the players who would reach a toss at the recipient's feet from here, for a refusal the model reads. */
export function playersInTheWay(giver: Point, recipient: Point, others: readonly OtherPlayer[], surfaceY: number | null = null): string[] {
  const reach = Math.hypot(recipient.x - giver.x, recipient.z - giver.z);
  const rest = tossRestAt(giver, recipient, reach);
  return others.filter((player) => reachesToss(player, rest, surfaceY) || reachesToss(player, recipient, surfaceY)).map(({ name }) => name);
}
