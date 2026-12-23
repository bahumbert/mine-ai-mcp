/** The `lead_animals` tool's contract: input, admission, result, limits and the texts of its answers (plan 2026-12-14-animal-farm-capture, task b4). */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { Bot } from "mineflayer";
import { z } from "zod";
import { carriedFood, foodTagOf, isFoodOf, tagsOfItemFor } from "../../world/animal-food.js";
import { STANDING_EYE_HEIGHT } from "../../world/block-visibility.js";
import { placeText } from "../../world/place-text.js";
import { isFarmAnimalName } from "../../world/protected-animals.js";
import { actionResultSchema } from "../action.js";
import { registryNameSchema } from "../registry-name.js";
import { GATE_REACH } from "../use-gate/contract.js";
import { FOLLOW_NEAR, FOLLOW_WAIT, LEAD_LEG, LEAD_PEN_MAX_INSIDE, TEMPT_RANGE } from "./lead-constants.js";

/**
 * The smallest inside, in blocks a side, a bring into a pen is admitted for: the owner's answer O12 (a) of plan 2026-12-14-animal-farm-capture-a2 (the 5 by 5 arms of
 * `animal-pen-exit.md` kept at both rates; a narrower inside has no lane clear of the first gate's column, where the way out passes the animals).
 */
export const PEN_MIN_INSIDE = 5;

export const LEAD_ANIMALS = "lead_animals" as const;
export const LEAD_ANIMALS_DESCRIPTION =
  `Lead farm animals of one kind to a cell by the food they eat: holds the food in your hand and walks in legs of ${LEAD_LEG} blocks with sprint off, waiting before the first leg and after each leg until every animal is within ${FOLLOW_NEAR} blocks or ${FOLLOW_WAIT} ticks pass. Followers are the loaded animals of that kind within ${TEMPT_RANGE} blocks of you; one that is gone, beyond that range or has made no progress over two waits is dropped. A route more than twice the straight way is refused: the animals cannot follow so far. It needs the food from your inventory (the kind's food tag, or name \`food\` to choose one). Without a pen it ends holding the food, so the animals keep coming until you hold something else: equip another item (or use another action) when you are done. With \`gates\` and \`box\` (a pen's gates and its inside, both) it leads them into the pen: to the first gate's outside cell, opens the gates, walks in and down the lane with the animals following, shuts the gates from inside, puts the food away, and walks out through the first gate alone, shutting it behind; \`to\` is then a cell inside the box and is not walked to. The pen's inside is ${PEN_MIN_INSIDE} by ${PEN_MIN_INSIDE} to ${LEAD_PEN_MAX_INSIDE} by ${LEAD_PEN_MAX_INSIDE}. It ends outside the shut pen with the food away; \`inside\` says how many followers came in, \`joined\` how many animals of the kind walked in on their own (not followers, not inside before the gates opened), and \`others\` the cells of the kind still outside the pen. Cancelled or taken over by a reflex it ends with what it has: the call is not resumable.`;

const cell = z.strictObject({
  x: z.number().int().describe("Absolute X cell."),
  y: z.number().int().describe("Absolute Y cell."),
  z: z.number().int().describe("Absolute Z cell."),
});
export type LeadCell = z.output<typeof cell>;

export const leadAnimalsInputSchema = z.strictObject({
  animal: registryNameSchema.describe("Animal kind, a registry name such as cow or chicken; view_status lists the animals near you."),
  to: cell.describe("The cell to lead them to; the walk ends within 1 block of it. With a pen: a cell inside the box (the call walks the animals in and leaves, not to this cell)."),
  gates: z.array(cell).min(1).max(2).optional().describe("A pen's gate: one cell, or two side by side on one side of the box's ring. With `box`: both or neither."),
  box: z.strictObject({ min: cell, max: cell }).optional().describe("A pen's inside, inclusive corners. With `gates`: both or neither."),
  food: registryNameSchema.optional().describe("Carried item to hold, a registry name of the kind's food tag. Optional: the first carried item of the tag."),
});
export type LeadAnimalsRequest = z.output<typeof leadAnimalsInputSchema>;

/** Where a cell sits on the box's ring (one cell outside each side): off the ring, on a corner of it, or on a side. */
function ringPlaceOf(box: NonNullable<LeadAnimalsRequest["box"]>, gate: LeadCell): "off" | "corner" | "side" {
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

/** The floor cell of a position: the block the position stands in. */
export const cellOf = (point: { readonly x: number; readonly y: number; readonly z: number }): LeadCell => ({ x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) });

/** Whether a cell lies inside a pen's box (its corners inclusive). */
export const insideLeadBox = (box: NonNullable<LeadAnimalsRequest["box"]>, point: LeadCell): boolean =>
  point.x >= box.min.x && point.x <= box.max.x && point.y >= box.min.y && point.y <= box.max.y && point.z >= box.min.z && point.z <= box.max.z;

type PenBox = NonNullable<LeadAnimalsRequest["box"]>;
type Axis = "x" | "z";

/** Columns between the first gate's column and the lane's at least: the lane is where the bot stands clear of the animals while it shuts the gates (`animal-pen-exit.md`, arm lanes of 2, 3 and 4 columns). */
const PEN_LANE_OFFSET_MIN = 2;

/**
 * A pen's geometry as the walk reads it: the doorway axis `along` (the gates stand on one side of the box, the walk in goes along it, `inward` +1 or -1), the rows
 * from the gate's (`firstRow` the one next to the gates, `farRow` the last), the columns across it (`gateColumn` of the first gate, `laneColumn` the lane's) and the
 * lane cell, the cell in the row next to the gates at the lane column, where the bot shuts the gates from. The lane is the inside's far column on the second gate's side
 * (with one gate: on the wider side, the high one when equal), where the walk to the far corner is longest from the animals' way in.
 */
export interface PenFrame {
  readonly along: Axis;
  readonly across: Axis;
  readonly inward: 1 | -1;
  readonly y: number;
  readonly box: PenBox;
  readonly gates: readonly LeadCell[];
  /** The cell beyond the first gate, away from the box: where the lead ends before the gates open. */
  readonly outside: LeadCell;
  readonly firstRow: number;
  readonly farRow: number;
  readonly gateColumn: number;
  readonly laneColumn: number;
  readonly lane: LeadCell;
  /** Blocks of the inside across the gates' side, and along the doorway axis. */
  readonly width: number;
  readonly depth: number;
}

/** A cell of the pen's frame: the row along the doorway axis and the column across it, at the pen's floor. */
export function penCell(frame: Pick<PenFrame, "along" | "across" | "y">, row: number, column: number): LeadCell {
  return frame.along === "x" ? { x: row, y: frame.y, z: column } : { x: column, y: frame.y, z: row };
}

/** The eye's distance from the lane cell to the middle of the gate's cell (standing eye height 1.62, the reach `use_gate` measures from). */
export function penReach(frame: PenFrame, gate: LeadCell): number {
  const { lane } = frame;
  return Math.hypot(gate.x - lane.x, gate.y + 0.5 - (lane.y + STANDING_EYE_HEIGHT), gate.z - lane.z);
}

/** The frame of a pen from its inside and its gates (each gate already on the box's ring and not a corner, two side by side), or the refusal text. */
export function penAdmission(box: PenBox, gates: readonly LeadCell[]): { readonly frame: PenFrame } | { readonly error: string } {
  const first = gates[0]!;
  const along: Axis = first.x === box.min.x - 1 || first.x === box.max.x + 1 ? "x" : "z";
  const across: Axis = along === "x" ? "z" : "x";
  const inward = first[along] === box.min[along] - 1 ? 1 : -1;
  const width = box.max[across] - box.min[across] + 1;
  const depth = box.max[along] - box.min[along] + 1;
  const refused = { error: leadAnimalsOutcomes.penTooSmall(width, depth) };
  if (width < PEN_MIN_INSIDE || depth < PEN_MIN_INSIDE) return refused;
  // The size cap comes before the lane and the reach: a pen of 10 or more is refused for its size, not for a lane out of reach (plan b5b, review note N1 of b5a).
  if (width > LEAD_PEN_MAX_INSIDE || depth > LEAD_PEN_MAX_INSIDE) return { error: leadAnimalsOutcomes.penTooLarge(width, depth) };
  const towardSecond = gates.length === 2 ? Math.sign(gates[1]![across] - first[across]) : first[across] - box.min[across] > box.max[across] - first[across] ? -1 : 1;
  const laneColumn = towardSecond > 0 ? box.max[across] : box.min[across];
  if (Math.abs(laneColumn - first[across]) < PEN_LANE_OFFSET_MIN) return refused;
  const firstRow = first[along] + inward;
  const base = { along, across, y: first.y };
  const frame: PenFrame = {
    ...base, inward, box, gates, firstRow, laneColumn, width, depth,
    outside: penCell(base, first[along] - inward, first[across]),
    farRow: inward > 0 ? box.max[along] : box.min[along],
    gateColumn: first[across],
    lane: penCell(base, firstRow, laneColumn),
  };
  return gates.every((gate) => penReach(frame, gate) <= GATE_REACH) ? { frame } : refused;
}

/** The pen part of the input: both or neither, a sound box, each gate on its ring and not a corner, two gates side by side, `to` inside, a size the walk is measured for. Throws the refusal. */
function checkPen(request: LeadAnimalsRequest): void {
  const { gates, box, to } = request;
  if ((gates === undefined) !== (box === undefined)) throw new Error("[LEAD_BAD_PEN] gates and box go together: name both or neither");
  if (gates === undefined || box === undefined) return;
  if (box.min.x > box.max.x || box.min.y > box.max.y || box.min.z > box.max.z) throw new Error(`[LEAD_BAD_PEN] box min ${placeText(box.min)} exceeds its max ${placeText(box.max)} on an axis`);
  for (const gate of gates) {
    const place = ringPlaceOf(box, gate);
    if (place === "off") throw new Error(`[LEAD_BAD_PEN] the gate at ${placeText(gate)} is not on the box's ring (the cells one outside each side of the box)`);
    if (place === "corner") throw new Error(`[LEAD_BAD_PEN] the gate at ${placeText(gate)} is on a corner of the box's ring: a gate stands on a side`);
  }
  if (gates.length === 2 && !sideBySide(gates[0]!, gates[1]!)) {
    throw new Error(`[LEAD_BAD_PEN] two gates must be side by side on one side of the box's ring; ${placeText(gates[0]!)} and ${placeText(gates[1]!)} are not`);
  }
  if (!insideLeadBox(box, to)) throw new Error(`[LEAD_BAD_PEN] to ${placeText(to)} is outside the box: with a pen the walk ends inside it, lead them to a cell inside the box`);
  const admitted = penAdmission(box, gates);
  if ("error" in admitted) throw new Error(admitted.error);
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
  /** A pen gate read open at the end (the bot stands outside after a whole bring); null with no pen or when a gate was not read. */
  gateOpen: z.boolean().nullable(),
  /** Where the bot stands. */
  at: positionSchema,
  /** The cell of the nearest loaded animal of the kind when none is within the range (a none-near refusal); null otherwise. Optional: an older runtime sends none. */
  nearest: positionSchema.nullable().optional(),
  /** The group of the none-near refusal: the cell of the unprotected animal with the most of the kind within its range (itself counted) and that count, when two or more stand together; null otherwise. Optional: an older runtime sends none. */
  group: z.strictObject({ size: z.number().int().positive(), at: positionSchema }).nullable().optional(),
  /** Animals of the kind that walked into the pen without being followers: inside the pen's fence line at the end, not noted inside before the gates first opened. 0 with no pen or a stop before the gates. Optional: an older runtime sends none. */
  joined: z.number().int().nonnegative().optional(),
  /** The cells of the animals of the kind outside the pen's fence line at the end, not followers and not protected; null when none, with no pen or a stop before the gates. Optional: an older runtime sends none. */
  others: z.array(positionSchema).nullable().optional(),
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

/** The clause of a bring's answer for the animals that walked in without being followers: `, 2 more walked in`, or "" for none. One text for the runtime's answer and the brain's. */
export const joinedText = (joined: number): string => (joined > 0 ? `, ${joined} more walked in` : "");

export const leadAnimalsOutcomes = {
  noFood: (animal: string, foods: readonly string[]) => `[LEAD_NO_FOOD] you carry no food ${animal} eats (${foods.join(", ")})`,
  foodGone: (food: string, followed: number, lost: number) => `[LEAD_NO_FOOD] the ${food} left your inventory; ${followed} following, ${lost} lost`,
  /** The refusal when no animal of the kind is near. `group` names the cell where two or more stand together: the nearest's own (`atNearest`) or another one's. */
  noneNear: (
    animal: string,
    nearest: { readonly distance: number; readonly at: LeadCell } | null,
    protectedCount: number,
    group: { readonly size: number; readonly at: LeadCell; readonly atNearest: boolean } | null = null,
  ) => {
    const where = nearest === null ? "none loaded" : `the nearest is ${nearest.distance.toFixed(1)} away at ${placeText(nearest.at)}`;
    const protectedText = protectedCount > 0 ? ` (${protectedCount} inside protected areas)` : "";
    if (nearest === null || group === null) {
      return `[LEAD_NONE_NEAR] no ${animal} within ${TEMPT_RANGE} blocks; ${where}${nearest === null ? protectedText : `: walk within ${TEMPT_RANGE} blocks of it, then call again${protectedText}`}`;
    }
    if (group.atNearest) {
      return `[LEAD_NONE_NEAR] no ${animal} within ${TEMPT_RANGE} blocks; ${where}, ${group.size} standing within ${TEMPT_RANGE} blocks of it: walk within ${TEMPT_RANGE} blocks of it, then call again${protectedText}`;
    }
    return `[LEAD_NONE_NEAR] no ${animal} within ${TEMPT_RANGE} blocks; ${where}: walk within ${TEMPT_RANGE} blocks of it, then call again${protectedText}; ${group.size} stand within ${TEMPT_RANGE} blocks of ${placeText(group.at)}`;
  },
  /** The stop when every follower is lost: where the bot stands, and the nearest loaded animal of the kind (`nearest`, null when none is loaded), which the next step walks to. */
  allLost: (animal: string, where: LeadCell, lost: number, nearest: { readonly distance: number; readonly at: LeadCell } | null) => {
    const after = `[LEAD_ALL_LOST] the ${animal} did not keep following; ${lost} lost. You are at ${placeText(where)}`;
    return nearest === null
      ? `${after}; no ${animal} to lead is loaded near`
      : `${after}; the nearest ${animal} is ${nearest.distance.toFixed(1)} away at ${placeText(nearest.at)}: walk up to it, then call again`;
  },
  unreachable: (goal: LeadCell, reason: string, followed: number, lost: number) => `[LEAD_UNREACHABLE] could not walk to ${placeText(goal)}: ${reason}; ${followed} following, ${lost} lost`,
  detour: (goal: LeadCell, blocks: number) => `[LEAD_DETOUR] the way to ${placeText(goal)} is ${blocks.toFixed(1)} blocks round; the animals cannot follow so far`,
  stalled: (where: LeadCell, followed: number) => `[LEAD_SERVER_STALLED] the server's clock stopped at ${placeText(where)}; ${followed} following`,
  /** Added last to a stalled stop, after the pen state a pen stop carries (`lead-animals.ts` waitForLeg, `lead-pen.ts` settleStop). */
  stalledNext: "; the server is lagging: wait a moment, then lead again",
  penTooSmall: (width: number, depth: number) =>
    `[LEAD_PEN_TOO_SMALL] the pen's inside is ${width} by ${depth}; leading animals in and out of a pen needs at least ${PEN_MIN_INSIDE} by ${PEN_MIN_INSIDE} with the gate in the middle of a side (in a narrower one the way out passes the animals)`,
  penTooLarge: (width: number, depth: number) =>
    `[LEAD_PEN_TOO_LARGE] the pen's inside is ${width} by ${depth}; leading animals into a pen is measured up to ${LEAD_PEN_MAX_INSIDE} by ${LEAD_PEN_MAX_INSIDE}`,
  penBlocked: (where: LeadCell, target: LeadCell, followed: number, lost: number) =>
    `[LEAD_PEN_BLOCKED] the walk into the pen stopped at ${placeText(where)}, short of ${placeText(target)}; ${followed} following, ${lost} lost`,
  penRowBlocked: (where: LeadCell, target: LeadCell, followed: number, lost: number) =>
    `[LEAD_PEN_BLOCKED] the walk along the pen's row to its gate stopped at ${placeText(where)}, short of ${placeText(target)}; ${followed} following, ${lost} lost`,
  /** A stop or a cancel with the gates read open, the bot not yet out (the pen's steps leave them open until the way out). */
  gatesOpen: "the gates read open: shut each with use_gate once you stand outside the pen",
  /** The same with the food still in the hand: the animals follow through the open gates while it is (a stop or a cancel between the gates' opening and the food away). */
  gatesOpenFoodHeld: "the gates read open and the food is still in your hand, so the animals follow: put it away or equip another item, shut each gate with use_gate once you stand outside the pen",
  /** A stop or a cancel inside the pen after the inside shut and before the gate opens for the way out. */
  insideShut: "you are inside your pen with the gates shut; walking out opens a gate",
  /** The same, with the food still in the hand: the animals follow while it is (a cancel or a stop between the shut and the food away). */
  insideShutFoodHeld: "you are inside your pen with the gates shut and the food still in your hand, so the animals follow: put it away or equip another item, then walk out (it opens a gate)",
  /** A stop or a cancel with a gate use of the call still unanswered: the server may yet turn that gate, so no gate is said to be shut. */
  gateUnanswered: "a gate use got no answer yet, so a gate may still turn: once you stand outside the pen, shut each with use_gate",
  /** The same, with the food still in the hand: the animals follow while it is. */
  gateUnansweredFoodHeld: "a gate use got no answer yet, so a gate may still turn, and the food is still in your hand, so the animals follow: put it away or equip another item, and once you stand outside the pen, shut each gate with use_gate",
  foodHeld: (food: string) =>
    `[LEAD_FOOD_HELD] you are inside your pen with the gates shut and the ${food} still in your hand: no slot is free and none holds another item; free a slot, then walk out (it opens a gate)`,
  gateStuck: (gate: LeadCell) => `[LEAD_GATE_OPEN] the gate at ${placeText(gate)} is open: you could not step clear of it; step out of its cell, then shut it with use_gate`,
  cancelled: (reason: string, followed: number) => `${reason}; ${followed} following`,
  done: (animal: string, followed: number, where: LeadCell, lost: number) => `led ${followed} ${animal} to ${placeText(where)} (${lost} lost)`,
  /** A bring into a pen that ran to its end: the followers inside, the ones that stayed outside, and what the gates read. */
  donePen: (animal: string, inside: number, outside: number, lost: number, gateOpen: boolean, joined: number) =>
    `led ${inside} ${animal} into the pen (${lost} lost${outside > 0 ? `, ${outside} outside` : ""})${joinedText(joined)}; ${gateOpen ? "a gate of the pen reads open: shut it with use_gate" : "the gates read shut"}`,
} as const;
