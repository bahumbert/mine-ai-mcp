/** The `breed_animals` tool's contract: input, result, limits and the texts of its refusals (spec `2026-12-14-animal-breeding` D1). */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { Bot } from "mineflayer";
import { z } from "zod";
import { nearestGrownClause, type NearestGrownAnimal } from "../../world/nearest-grown-animal.js";
import { isFarmAnimalName } from "../../world/protected-animals.js";
import { actionResultSchema } from "../action.js";
import { registryNameSchema } from "../registry-name.js";
import { BREED_RANGE, PAIR_RANGE } from "./breed-pair.js";

export const BREED_ANIMALS = "breed_animals" as const;
export const BREED_ANIMALS_DESCRIPTION =
  `Feed two grown animals of one kind near you the food the game says they eat, so they make a young. Picks the two nearest grown ones of that kind (within ${BREED_RANGE} blocks of you, within ${PAIR_RANGE} blocks of each other) that have not just bred, nor been refused or fed in the last 30 seconds, walks to each, holds the food and feeds it, then watches for the young for up to 30 seconds. The food is an item of the kind's food tag from your inventory; name \`food\` for a kind with no tag, or to choose one of several. Needs 2 of the food. A fed animal is in love for 30 seconds, so both feeds must come inside that span; each parent then rests about 5 minutes and takes no food. A young is seen near the pair, not proven theirs. Feeding is not killing: collect_mob_drop does that and spares young ones. Cancelled or taken over by a reflex it ends with what it has fed so far, and a new call picks the pair again.`;

export { BREED_RANGE };
/** The food a pair takes: one feed each. */
export const BREED_FOOD_MIN = 2;
/** Where the bot's feet may stand from an animal when the food is held out: the tempted animal keeps 2.11 blocks (contract check `animal-tempt-follow`, 60 of 60), the walk aims at 2. */
export const BREED_REACH = 2.5;
/** The walk to an animal ends this close (blocks), as `barter` walks to a piglin. */
export const BREED_WALK_GOAL = 2;
/** World ticks the server gets to answer one feed (hearts and one food less), as for every server answer (`code-changes.md`). */
export const BREED_ANSWER_TICKS = 40;
/** World ticks an animal stays in love after a feed: the second feed must be sent inside it (unverified past the re-feed bound of about 660 measured, facts `animals-breeding.md`). */
export const BREED_LOVE_TICKS = 600;

const coordinate = (axis: string) => z.number().int().describe(`Absolute ${axis} coordinate of a box corner.`);
const corner = z.strictObject({ x: coordinate("X"), y: coordinate("Y"), z: coordinate("Z") });

export const breedAnimalsInputSchema = z.strictObject({
  animal: registryNameSchema.describe("Animal kind, a registry name such as cow or chicken; view_status lists the animals near you."),
  food: registryNameSchema
    .optional()
    .describe("Carried item to feed, a registry name. Optional: the first carried item of the kind's food tag. Needed for a kind with no food tag."),
  within: z
    .strictObject({ min: corner, max: corner })
    .optional()
    .describe("Only animals standing inside this box (the box of whole cells, corners included, grown by half a block on x and z: a fence's centre line; absolute coordinates), such as the inside of your pen. Both of the pair stay inside it, the counts are of the box, and the food is put away when the call ends so the herd does not follow you out."),
});
export type BreedAnimalsRequest = z.output<typeof breedAnimalsInputSchema>;
export type BreedWithin = NonNullable<BreedAnimalsRequest["within"]>;

/** Parse the input and refuse, before the body is taken, a kind the game does not know, one that is no farm animal, an item it does not know and an upside-down box. */
export function parseBreedAnimalsRequest(bot: Bot, input: unknown): BreedAnimalsRequest {
  const request = breedAnimalsInputSchema.parse(input ?? {});
  const { within } = request;
  if (within && (within.min.x > within.max.x || within.min.y > within.max.y || within.min.z > within.max.z))
    throw new Error("within needs min at or below max on every axis.");
  if (!bot.registry.entitiesByName[request.animal]) throw new Error(`Unknown entity type ${request.animal}.`);
  if (!isFarmAnimalName(bot, request.animal)) throw new Error(`${request.animal} is not a farm animal kind (a registry animal that is not hostile); name the kind view_status shows near you.`);
  if (request.food !== undefined && !bot.registry.itemsByName[request.food]) throw new Error(`Unknown item ${request.food}.`);
  return request;
}

const positionSchema = z.strictObject({ x: z.number(), y: z.number(), z: z.number() });
export type BreedPosition = z.output<typeof positionSchema>;

/** The receipt on every status: what was fed and seen, so a failure still says what the call did. */
export const breedAnimalsResultSchema = actionResultSchema({
  animal: z.string(),
  /** The food the call fed or would have fed; null when the kind has no food tag and none was named. */
  food: z.string().nullable(),
  /** Animals fed: the answer to the feed was seen, or the call was stopped after the send. */
  fed: z.number().int().nonnegative(),
  /** Feeds whose hearts or whose one food less was not both seen (another player's pickup can move a count). */
  foodUnconfirmed: z.number().int().nonnegative(),
  /** The young seen near the pair; null when none was. */
  young: z.strictObject({ entityId: z.number().int(), position: positionSchema }).nullable(),
  /** Where each fed parent stood when it was fed. */
  parents: z.array(positionSchema),
  dimension: z.string(),
  /** Grown and young animals of the kind within 16 blocks of the first parent after the young was seen (of the bot when none was). */
  adultsNear: z.number().int().nonnegative(),
  youngNear: z.number().int().nonnegative(),
  /** True when the call ended with the food still in the hand: it was put away on every ending, and no hotbar slot could take it (every slot held food of the kind). The herd still follows a bot holding food. Absent when the call ended before the pair was chosen, and from an older runtime. */
  foodHeld: z.boolean().optional(),
});
export type BreedAnimalsResult = z.output<typeof breedAnimalsResultSchema>;
export type BreedAnimalsReceipt = Omit<Extract<BreedAnimalsResult, { status: "succeeded" }>, "status">;

/** What a running call shows: the feeds so far. */
export const breedAnimalsCheckpointSchema = z.strictObject({
  phase: z.string(),
  fed: z.number(),
  carried: z.number(),
});

export const breedAnimalsAnnotations = {
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} satisfies ToolAnnotations;

const whereOf = (at: BreedPosition): string => `${Math.floor(at.x)} ${Math.floor(at.y)} ${Math.floor(at.z)}`;

export const breedAnimalsOutcomes = {
  noFoodTag: (animal: string) => `[BREED_NO_FOOD_TAG] no item tag says what ${animal} eats; name the food with "food"`,
  noFood: (animal: string, foods: readonly string[]) => `[BREED_NO_FOOD] ${animal} eats ${foods.join(", ")}; you carry fewer than 2`,
  foodGone: (animal: string, food: string, fed: number) => `[BREED_NO_FOOD] the ${food} left your inventory before the ${animal} could be fed; fed ${fed}`,
  /** `nearest` is given only when no grown one is in range: the clause then names the nearest grown one the call may use. */
  noPair: (animal: string, adults: number, young: number, within?: BreedWithin, nearest?: NearestGrownAnimal) =>
    (within === undefined
      ? `[BREED_NO_PAIR] ${adults} grown and ${young} young ${animal} within ${BREED_RANGE} blocks; two grown ones within ${PAIR_RANGE} blocks of each other that have not just bred, nor been refused or fed in the last 30 seconds, are needed`
      : `[BREED_NO_PAIR] ${adults} grown and ${young} young ${animal} inside the box ${whereOf(within.min)} to ${whereOf(within.max)}, within ${BREED_RANGE} blocks of you; two grown ones inside it within ${PAIR_RANGE} blocks of each other that have not just bred, nor been refused or fed in the last 30 seconds, are needed`)
    + (nearest === undefined ? "" : nearestGrownClause(animal, nearest, within !== undefined)),
  unreachable: (animal: string, at: BreedPosition, reason: string, fed: number) =>
    `[BREED_UNREACHABLE] could not reach the ${animal} at ${whereOf(at)}: ${reason}; fed ${fed}`,
  notAccepted: (animal: string, food: string, at: BreedPosition, fed: number) =>
    `[BREED_NOT_ACCEPTED] the ${animal} at ${whereOf(at)} took no ${food}: it rests after breeding, is in love already, or does not take it; fed ${fed}`,
  loveEnded: (animal: string) => `[BREED_LOVE_ENDED] the first ${animal} was no longer in love when the second could be fed; fed 1`,
  noAnswer: (animal: string, food: string, fed: number) =>
    `[BREED_NO_ANSWER] the server gave no sign of an answer to the ${food} fed to the ${animal} within ${BREED_ANSWER_TICKS} ticks; it may have taken it: look at your inventory; fed ${fed}`,
  noYoungSeen: (animal: string) => `[BREED_NO_YOUNG_SEEN] fed 2 ${animal}, no young seen near them within 30 s; they rest up to 5 min`,
  done: (animal: string, food: string, young: BreedPosition, foodUnconfirmed: number, foodHeld = false) =>
    `fed 2 ${animal} ${food}: a young ${animal} at ${whereOf(young)}${foodUnconfirmed > 0 ? `; food use of ${foodUnconfirmed} unconfirmed` : ""}${foodHeld ? FOOD_STILL_HELD : ""}`,
  outsideBox: "it is outside the box you named",
  otherDimension: "you are in another dimension now",
} as const;

/** What a call adds to its summary when no hotbar slot could take the food: the herd still follows the bot. */
export const FOOD_STILL_HELD = "; food still held";
