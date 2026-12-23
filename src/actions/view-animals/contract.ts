/** Contract for reading the animals inside and around a box: kinds, grown or young, and whether the box is loaded. */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { actionResultSchema } from "../action.js";

export const VIEW_ANIMALS = "view_animals" as const;
/** Each side of the box, in cells (both corners count), and the box's volume. */
export const MAX_VIEW_ANIMALS_SIDE = 32;
export const MAX_VIEW_ANIMALS_VOLUME = MAX_VIEW_ANIMALS_SIDE * MAX_VIEW_ANIMALS_SIDE * 16;
export const MAX_VIEW_ANIMALS_MARGIN = 16;
/** The farthest corner of the box, margin included, must lie this close to the bot (tracking reach). */
export const VIEW_ANIMALS_REACH = 32;

export const VIEW_ANIMALS_DESCRIPTION =
  "List the farm animals (not hostile) inside a box of blocks and within `margin` blocks of it, grouped by name and " +
  "age (adult, young or unknown), with how many stand inside and how many just outside. An animal counts as inside when " +
  "its position is within the box grown by half a block on x and z (a fence's centre line); otherwise as near when the " +
  "block its feet stand in is within the margin. `loaded` is true only when every chunk of the box and its margin is loaded and the box lies within " +
  `${VIEW_ANIMALS_REACH} blocks of the bot: only then is the count the whole herd. Give min and max as inclusive corners, ` +
  `min no greater than max on any axis; each side is at most ${MAX_VIEW_ANIMALS_SIDE} blocks and the volume at most ` +
  `${MAX_VIEW_ANIMALS_SIDE} x ${MAX_VIEW_ANIMALS_SIDE} x 16. Changes nothing in the world.`;

const cornerSchema = z.strictObject({
  x: z.number().int().describe("Absolute X of the corner."),
  y: z.number().int(),
  z: z.number().int().describe("Absolute Z of the corner."),
});

export const viewAnimalsInputSchema = z.strictObject({
  min: cornerSchema.describe("One corner of the box, inclusive: the lowest x, y and z."),
  max: cornerSchema.describe("The opposite corner, inclusive: the highest x, y and z."),
  margin: z
    .number()
    .int()
    .min(0)
    .max(MAX_VIEW_ANIMALS_MARGIN)
    .optional()
    .describe(`Blocks beyond the box on every side that count as near, 0-${MAX_VIEW_ANIMALS_MARGIN}. Defaults to 0.`),
});

export interface ViewAnimalsBox {
  readonly min: { readonly x: number; readonly y: number; readonly z: number };
  readonly max: { readonly x: number; readonly y: number; readonly z: number };
  readonly margin: number;
}

export type ViewAnimalsRequest = ViewAnimalsBox;

/** Refuses reversed bounds and an oversize box; never swaps corners. */
export function parseViewAnimalsRequest(input: unknown): ViewAnimalsRequest {
  const value = viewAnimalsInputSchema.parse(input);
  for (const axis of ["x", "y", "z"] as const) {
    if (value.min[axis] > value.max[axis]) {
      throw new Error(`[VIEW_ANIMALS_REVERSED] min.${axis} is ${value.min[axis]}, above max.${axis} ${value.max[axis]}: give the corners in order.`);
    }
  }
  const sides = (["x", "y", "z"] as const).map((axis) => value.max[axis] - value.min[axis] + 1);
  if (sides.some((side) => side > MAX_VIEW_ANIMALS_SIDE) || sides[0]! * sides[1]! * sides[2]! > MAX_VIEW_ANIMALS_VOLUME) {
    throw new Error(
      `[VIEW_ANIMALS_TOO_LARGE] The box is ${sides.join(" x ")} cells; each side is at most ${MAX_VIEW_ANIMALS_SIDE} and the volume at most ` +
        `${MAX_VIEW_ANIMALS_SIDE} x ${MAX_VIEW_ANIMALS_SIDE} x 16. Read it in smaller boxes.`,
    );
  }
  return { min: value.min, max: value.max, margin: value.margin ?? 0 };
}

export const ANIMAL_AGES = ["adult", "young", "unknown"] as const;
export type AnimalAge = (typeof ANIMAL_AGES)[number];

export const viewAnimalsGroupSchema = z.strictObject({
  name: z.string(),
  age: z.enum(ANIMAL_AGES),
  inside: z.number().int().min(0),
  near: z.number().int().min(0),
});
export type ViewAnimalsGroup = z.output<typeof viewAnimalsGroupSchema>;

export const viewAnimalsResultSchema = actionResultSchema({
  loaded: z.boolean(),
  groups: z.array(viewAnimalsGroupSchema),
});
export type ViewAnimalsResult = z.output<typeof viewAnimalsResultSchema>;

export const viewAnimalsAnnotations = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} satisfies ToolAnnotations;
