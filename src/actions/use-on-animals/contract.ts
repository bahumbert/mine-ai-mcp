/** The `use_on_animals` tool's contract: input, result, checkpoint, limits and the texts of its refusals. */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { actionResultSchema } from "../action.js";
import { registryNameSchema } from "../registry-name.js";
import { nearestGrownClause, type NearestGrownAnimal } from "../../world/nearest-grown-animal.js";

export const USE_ON_ANIMALS = "use_on_animals" as const;
export const USE_ON_ANIMALS_DESCRIPTION =
  "Use one carried item on grown animals of one kind near you, nearest first: walk up to each, hold the item, use it on the animal, and report what the game gave back. Shears on a sheep give wool and wear the shears; a bucket on a cow gives a milk bucket. No table says which item works on which animal: each use is reported as observed (items gained and picked up, an item swapped for another, wear on the item), and an animal that gave nothing is counted as unchanged and not tried again in the call. Young animals, hostile mobs and animals inside another owner's region or one of the bot's own built boxes (its own plots do not count) are left alone (an animal in your own pen only when `within` names the pen's inside box). At most `count` animals within 16 blocks per call. Feeding animals is breed_animals, killing them is collect_mob_drop. The call stops with what it has when the item breaks or leaves your hands.";

/** Animals are looked for within this many blocks of where the call started. */
export const USE_RANGE = 16;
/** The body must stand this close to an animal before the item is used on it. */
export const USE_REACH = 2;
/** World ticks the server gets to answer one use, as for every server answer (`code-changes.md`). */
export const USE_ANSWER_TICKS = 40;
/** A drop of a use is credited to it only when it spawned this close to the animal. */
export const DROP_RADIUS = 2;
export const DEFAULT_USE_COUNT = 4;
export const MAX_USE_COUNT = 16;

const coordinate = (axis: string) => z.number().int().describe(`Absolute ${axis} coordinate of a box corner.`);
const corner = z.strictObject({ x: coordinate("X"), y: coordinate("Y"), z: coordinate("Z") });

export const useOnAnimalsInputSchema = z.strictObject({
  animal: registryNameSchema.describe("Animal kind, a registry name such as sheep or cow; view_status lists the animals near you."),
  item: registryNameSchema.describe("Carried item to use on each animal, a registry name such as shears or bucket."),
  within: z
    .strictObject({ min: corner, max: corner })
    .optional()
    .describe("Only animals standing inside this box (inclusive, absolute coordinates; the box is grown by half a block on x and z, a fence's centre line), such as the inside of your pen."),
  count: z
    .number()
    .int()
    .min(1)
    .max(MAX_USE_COUNT)
    .default(DEFAULT_USE_COUNT)
    .describe(`Most animals to use the item on in this call (1-${MAX_USE_COUNT}).`),
});

export type UseOnAnimalsRequest = z.output<typeof useOnAnimalsInputSchema>;

export function parseUseOnAnimalsRequest(input: unknown): UseOnAnimalsRequest {
  const request = useOnAnimalsInputSchema.parse(input ?? {});
  const { within } = request;
  if (within && (within.min.x > within.max.x || within.min.y > within.max.y || within.min.z > within.max.z))
    throw new Error("within needs min at or below max on every axis.");
  return request;
}

const stackSchema = z.strictObject({ item: z.string(), count: z.number().int().positive() });
export type UseStack = z.output<typeof stackSchema>;

export const useOnAnimalsResultSchema = actionResultSchema({
  animal: z.string(),
  item: z.string(),
  /** Animals the item was used on: a use was sent to the server. */
  used: z.number().int().nonnegative(),
  /** What those uses gave, as confirmed in the inventory: picked-up drops, and an item swapped for another. */
  gained: z.array(stackSchema),
  /** Items a use dropped that still lie on the ground (the inventory was full, or the pickup did not finish). */
  onGround: z.number().int().nonnegative(),
  /** Animals whose use changed nothing observed; none of them is tried again in the call. */
  unchanged: z.number().int().nonnegative(),
  /** Damage points the used item took. */
  worn: z.number().int().nonnegative(),
  /** Uses sent whose answer was not seen (the call stopped first): they may have given something. */
  unknown: z.number().int().nonnegative(),
  /** Only for a food of the animal kind: true when the call ended with the food still in the hand (no hotbar slot could take it). Absent for other items. */
  foodHeld: z.boolean().optional(),
});

/** What a running call shows: how many animals it has used the item on and what that gave so far. */
export const useOnAnimalsCheckpointSchema = z.strictObject({
  phase: z.string(),
  used: z.number(),
  requested: z.number(),
  unchanged: z.number(),
  worn: z.number(),
  gained: z.number(),
});

export type UseOnAnimalsResult = z.output<typeof useOnAnimalsResultSchema>;
export type UseOnAnimalsReceipt = Omit<Extract<UseOnAnimalsResult, { status: "succeeded" }>, "status">;

export const useOnAnimalsAnnotations = {
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} satisfies ToolAnnotations;

/** `1 white_wool, 1 milk_bucket`, or `nothing`. */
export function describeStacks(stacks: readonly UseStack[]): string {
  return stacks.length === 0 ? "nothing" : stacks.map(({ count, item }) => `${count} ${item}`).join(", ");
}

export const useOnAnimalsOutcomes = {
  notAnAnimal: (animal: string) =>
    `[USE_NOT_AN_ANIMAL] ${animal} is not a farm animal kind (a registry animal that is not hostile); name the kind view_status shows near you.`,
  notCarried: (item: string) => `[USE_NOT_CARRIED] you carry no ${item}`,
  noneNear: (animal: string, boxed: boolean, found: NearestGrownAnimal) =>
    `[USE_NONE_NEAR] no grown ${animal} within ${USE_RANGE} blocks${boxed ? " inside the box" : ""}${nearestGrownClause(animal, found, boxed)}`,
  allSkipped: (animal: string, reason: string) =>
    `[USE_SKIPPED] none of the ${animal} near could be used on: ${reason}; call again`,
  unreachable: (animal: string, at: { x: number; y: number; z: number }, reason: string, used: number) =>
    `[USE_UNREACHABLE] could not reach the ${animal} at ${at.x} ${at.y} ${at.z}: ${reason}; used ${used}`,
  itemGone: (item: string, uses: number, gained: readonly UseStack[]) =>
    `[USE_ITEM_GONE] the ${item} broke or left your hands after ${uses} uses; gained ${describeStacks(gained)}`,
  noAnswer: (item: string, animal: string, ticks: number) =>
    `[USE_NO_ANSWER] the server gave no sign of an answer to the ${item} used on the ${animal} within ${ticks} ticks; what it gave is unknown: look at your inventory and the ground`,
  cancelled: (reason: string, unknown: number) =>
    `${reason}${unknown > 0 ? "; the answer to the last use was not seen and may have given something: look at your inventory and the ground" : ""}`,
  done: (item: string, animal: string, used: number, gained: readonly UseStack[]) =>
    gained.length === 0
      ? `used ${item} on ${used} ${animal}: nothing came of it`
      : `used ${item} on ${used} ${animal}: got ${describeStacks(gained)}`,
} as const;
