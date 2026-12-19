/** The `lead_animals` tool's contract: input, admission, result, limits and the texts of its answers (plan 2026-12-14-animal-farm-capture, task b4). */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { Bot } from "mineflayer";
import { z } from "zod";
import { carriedFood, foodTagOf, isFoodOf, tagsOfItemFor } from "../../world/animal-food.js";
import { isFarmAnimalName } from "../../world/protected-animals.js";
import { actionResultSchema } from "../action.js";
import { registryNameSchema } from "../registry-name.js";
import { FOLLOW_NEAR, FOLLOW_WAIT, LEAD_LEG, TEMPT_RANGE } from "./lead-constants.js";

export const LEAD_ANIMALS = "lead_animals" as const;
export const LEAD_ANIMALS_DESCRIPTION =
  `Lead farm animals of one kind to a cell by the food they eat: holds the food in your hand and walks in legs of ${LEAD_LEG} blocks with sprint off, waiting after each leg until every animal is within ${FOLLOW_NEAR} blocks or ${FOLLOW_WAIT} ticks pass. Followers are the loaded animals of that kind within ${TEMPT_RANGE} blocks of you; one that is gone, beyond that range or has made no progress over two waits is dropped. A route more than twice the straight way is refused: the animals cannot follow so far. It needs the food from your inventory (the kind's food tag, or name \`food\` to choose one). It ends holding the food, so the animals keep coming until you hold something else: equip another item (or use another action) when you are done. Cancelled or taken over by a reflex it ends with what it has: the call is not resumable. \`gates\` and \`box\` (a pen's inside and its gates) are checked but leading into a pen is not available yet.`;

const cell = z.strictObject({
  x: z.number().int().describe("Absolute X cell."),
  y: z.number().int().describe("Absolute Y cell."),
  z: z.number().int().describe("Absolute Z cell."),
});
export type LeadCell = z.output<typeof cell>;

export const leadAnimalsInputSchema = z.strictObject({
  animal: registryNameSchema.describe("Animal kind, a registry name such as cow or chicken; view_status lists the animals near you."),
  to: cell.describe("The cell to lead them to; the walk ends within 1 block of it."),
  gates: z.array(cell).min(1).max(2).optional().describe("A pen's gate: one cell, or two side by side on one side of the box's ring. With `box`: both or neither."),
  box: z.strictObject({ min: cell, max: cell }).optional().describe("A pen's inside, inclusive corners. With `gates`: both or neither."),
  food: registryNameSchema.optional().describe("Carried item to hold, a registry name of the kind's food tag. Optional: the first carried item of the tag."),
});
export type LeadAnimalsRequest = z.output<typeof leadAnimalsInputSchema>;

const at = ({ x, y, z }: LeadCell): string => `${x} ${y} ${z}`;

/** The cells of the box's ring (one cell outside each side) that are corners, and those that are not. */
function ringOf(box: NonNullable<LeadAnimalsRequest["box"]>, gate: LeadCell): "off" | "corner" | "side" {
  const { min, max } = box;
  if (gate.y < min.y || gate.y > max.y || gate.x < min.x - 1 || gate.x > max.x + 1 || gate.z < min.z - 1 || gate.z > max.z + 1) return "off";
  const onX = gate.x === min.x - 1 || gate.x === max.x + 1;
  const onZ = gate.z === min.z - 1 || gate.z === max.z + 1;
  if (onX && onZ) return "corner";
  return onX || onZ ? "side" : "off";
}

/** Whether two ring cells are neighbours along one side of the ring (the same fixed coordinate, the other differing by 1). */
function sideBySide(first: LeadCell, second: LeadCell): boolean {
  if (first.y !== second.y) return false;
  return (first.z === second.z && Math.abs(first.x - second.x) === 1) || (first.x === second.x && Math.abs(first.z - second.z) === 1);
}

const insideBox = (box: NonNullable<LeadAnimalsRequest["box"]>, point: LeadCell): boolean =>
  point.x >= box.min.x && point.x <= box.max.x && point.y >= box.min.y && point.y <= box.max.y && point.z >= box.min.z && point.z <= box.max.z;

/** The pen part of the input: both or neither, a sound box, each gate on its ring and not a corner, two gates side by side, `to` outside. Throws the refusal. */
function checkPen(request: LeadAnimalsRequest): void {
  const { gates, box, to } = request;
  if ((gates === undefined) !== (box === undefined)) throw new Error("[LEAD_BAD_PEN] gates and box go together: name both or neither");
  if (gates === undefined || box === undefined) return;
  if (box.min.x > box.max.x || box.min.y > box.max.y || box.min.z > box.max.z) throw new Error(`[LEAD_BAD_PEN] box min ${at(box.min)} exceeds its max ${at(box.max)} on an axis`);
  for (const gate of gates) {
    const place = ringOf(box, gate);
    if (place === "off") throw new Error(`[LEAD_BAD_PEN] the gate at ${at(gate)} is not on the box's ring (the cells one outside each side of the box)`);
    if (place === "corner") throw new Error(`[LEAD_BAD_PEN] the gate at ${at(gate)} is on a corner of the box's ring: a gate stands on a side`);
  }
  if (gates.length === 2 && !sideBySide(gates[0]!, gates[1]!)) {
    throw new Error(`[LEAD_BAD_PEN] two gates must be side by side on one side of the box's ring; ${at(gates[0]!)} and ${at(gates[1]!)} are not`);
  }
  if (insideBox(box, to)) throw new Error(`[LEAD_BAD_PEN] to ${at(to)} is inside the box: lead them to a cell outside it`);
  throw new Error("[LEAD_PEN_UNAVAILABLE] leading animals through a gate into a pen is not available yet; lead them to a point outside the pen");
}

/**
 * Parse the input and refuse, before the body is taken: a kind the game does not know or that is no farm animal, a kind with no food tag, a food that is not the
 * kind's (an item the game does not know too), and a pen input that is malformed. A tempt answers only to the game's food tag (facts `animal-farm.md`).
 */
export function parseLeadAnimalsRequest(bot: Bot, input: unknown): LeadAnimalsRequest {
  const request = leadAnimalsInputSchema.parse(input ?? {});
  if (!bot.registry.entitiesByName[request.animal]) throw new Error(`Unknown entity type ${request.animal}.`);
  if (!isFarmAnimalName(bot, request.animal)) throw new Error(`${request.animal} is not a farm animal kind (a registry animal that is not hostile); name the kind view_status shows near you.`);
  if (request.food !== undefined && !bot.registry.itemsByName[request.food]) throw new Error(`Unknown item ${request.food}.`);
  const registryItems = Object.keys(bot.registry.itemsByName);
  const tagsOfItem = tagsOfItemFor(bot);
  if (foodTagOf(request.animal, registryItems, tagsOfItem) === null) throw new Error(`[LEAD_NO_FOOD_TAG] no item tag says what ${request.animal} eats: the animals follow only the game's food of their kind`);
  if (request.food !== undefined && !isFoodOf(request.animal, request.food, registryItems, tagsOfItem)) {
    const foods = carriedFood(request.animal, [], registryItems, tagsOfItem);
    throw new Error(`[LEAD_NOT_THE_FOOD] ${request.food} is not food ${request.animal} eats (${foods.kind === "none_carried" ? foods.foods.join(", ") : request.food})`);
  }
  checkPen(request);
  return request;
}

const positionSchema = z.strictObject({ x: z.number(), y: z.number(), z: z.number() });

/** The receipt on every status: what the call led and where the bot stands, so a failure still says what it did. */
export const leadAnimalsResultSchema = actionResultSchema({
  animal: z.string(),
  /** The food held for the walk; null when none was carried. */
  food: z.string().nullable(),
  /** Followers still following at the end. */
  followed: z.number().int().nonnegative(),
  /** Followers inside the pen's box at the end; 0 with no pen. */
  inside: z.number().int().nonnegative(),
  /** Followers dropped: gone, beyond the range or no longer following. */
  lost: z.number().int().nonnegative(),
  /** A pen gate read open at the end; null with no pen (the gate is not part of this call). */
  gateOpen: z.boolean().nullable(),
  /** Where the bot stands. */
  at: positionSchema,
});
export type LeadAnimalsResult = z.output<typeof leadAnimalsResultSchema>;
export type LeadAnimalsReceipt = Omit<Extract<LeadAnimalsResult, { status: "succeeded" }>, "status">;

/** What a running call shows: its phase, the leg it is on and the followers it counts. */
export const leadAnimalsCheckpointSchema = z.strictObject({
  phase: z.string(),
  leg: z.number(),
  followed: z.number(),
  lost: z.number(),
});

export const leadAnimalsAnnotations = {
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} satisfies ToolAnnotations;

export const leadAnimalsOutcomes = {
  noFood: (animal: string, foods: readonly string[]) => `[LEAD_NO_FOOD] you carry no food ${animal} eats (${foods.join(", ")})`,
  foodGone: (food: string, followed: number, lost: number) => `[LEAD_NO_FOOD] the ${food} left your inventory; ${followed} following, ${lost} lost`,
  noneNear: (animal: string, nearest: number | null, protectedCount: number) =>
    `[LEAD_NONE_NEAR] no ${animal} within ${TEMPT_RANGE} blocks; ${nearest === null ? "none loaded" : `the nearest is ${nearest.toFixed(1)} away`}${protectedCount > 0 ? ` (${protectedCount} inside protected areas)` : ""}`,
  allLost: (animal: string, where: LeadCell, lost: number) => `[LEAD_ALL_LOST] the ${animal} stopped following at ${at(where)}; ${lost} lost`,
  unreachable: (goal: LeadCell, reason: string, followed: number, lost: number) => `[LEAD_UNREACHABLE] could not walk to ${at(goal)}: ${reason}; ${followed} following, ${lost} lost`,
  detour: (goal: LeadCell, blocks: number) => `[LEAD_DETOUR] the way to ${at(goal)} is ${blocks.toFixed(1)} blocks round; the animals cannot follow so far`,
  stalled: (where: LeadCell, followed: number) => `[LEAD_SERVER_STALLED] the server's clock stopped at ${at(where)}; ${followed} following`,
  cancelled: (reason: string, followed: number) => `${reason}; ${followed} following`,
  done: (animal: string, followed: number, where: LeadCell, lost: number) => `led ${followed} ${animal} to ${at(where)} (${lost} lost)`,
} as const;
