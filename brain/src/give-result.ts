// Readers of a `drop_item` action result for a hand-over to a player (`drop.droppedAt`, `drop.recipient`).
import type { Position } from "./runtime-client.ts";

/** A cell and the dimension it is in: the same numbers name another place in another dimension. */
export type Spot = Position & { readonly dimension: string };

/** Where the giver stood when it tossed (the action's `drop.droppedAt`); null when the result names no such spot. */
export function tossSpot(result: Readonly<Record<string, unknown>> | undefined): Position | null {
  const at = (result?.drop as { droppedAt?: { x?: unknown; y?: unknown; z?: unknown } } | undefined)?.droppedAt;
  return typeof at?.x === "number" && typeof at.y === "number" && typeof at.z === "number" ? { x: at.x, y: at.y, z: at.z } : null;
}

/** Whether the runtime's answer to a hand-over is final (`drop.recipient.settled`); true when it names no such field. */
export function recipientSettled(result: Readonly<Record<string, unknown>> | undefined): boolean {
  const settled = ((result?.drop as { recipient?: { settled?: unknown } | null } | undefined)?.recipient)?.settled;
  return typeof settled === "boolean" ? settled : true;
}

/** How many items the recipient picked up (the action's `drop.recipient.collectedCount`); null when the result names no recipient. */
export function recipientTook(result: Readonly<Record<string, unknown>> | undefined): number | null {
  const counted = ((result?.drop as { recipient?: { collectedCount?: unknown } | null } | undefined)?.recipient)?.collectedCount;
  return typeof counted === "number" ? counted : null;
}

/** The other players who picked up some of the toss (the action's `drop.recipient.takenByOthers`); empty when the result names none. */
export function othersWhoTook(result: Readonly<Record<string, unknown>> | undefined): readonly string[] {
  const names = ((result?.drop as { recipient?: { takenByOthers?: unknown } | null } | undefined)?.recipient)?.takenByOthers;
  return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
}

/**
 * What of the tossed `item` lies at the recipient's feet, and where: what left the bag (`drop.dropped`) less what the
 * recipient took, at the recipient's position at the toss (else where the giver stood). Null when it took all, when
 * another player picked some up (nothing is known to lie there), or when the result names no recipient or spot.
 */
export function leftAtFeet(result: Readonly<Record<string, unknown>> | undefined, item: string): { readonly count: number; readonly at: Position } | null {
  const drop = result?.drop as { dropped?: readonly { item?: unknown; dropped?: unknown }[]; recipient?: { position?: { x?: unknown; y?: unknown; z?: unknown } } | null } | undefined;
  const took = recipientTook(result);
  if (took === null || othersWhoTook(result).length > 0) return null;
  const tossed = drop?.dropped?.reduce((sum, entry) => sum + (entry.item === item && typeof entry.dropped === "number" ? entry.dropped : 0), 0) ?? 0;
  const feet = drop?.recipient?.position;
  const at = typeof feet?.x === "number" && typeof feet.y === "number" && typeof feet.z === "number" ? { x: feet.x, y: feet.y, z: feet.z } : tossSpot(result);
  if (tossed <= took || at === null) return null;
  return { count: tossed - took, at: { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) } };
}

/** Whether the recipient picked the toss up (the action's `drop.recipient.collected`); null when the result says nothing. */
export function handedOver(result: Readonly<Record<string, unknown>> | undefined): boolean | null {
  const collected = ((result?.drop as { recipient?: { collected?: unknown } | null } | undefined)?.recipient)?.collected;
  return typeof collected === "boolean" ? collected : null;
}
