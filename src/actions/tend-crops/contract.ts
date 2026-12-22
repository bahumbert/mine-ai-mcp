import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { actionResultSchema, type ActionOutput } from "../action.js";
import { registryNameSchema } from "../registry-name.js";

export const TEND_CROPS = "tend_crops" as const;
export const TEND_CROPS_DESCRIPTION =
  "Farm a rectangle of soil the way a player does, cell by cell, walking into reach: harvest ripe crops (ripe by the game's loot tables) and pick up what they drop, break the ground cover standing on the soil (grass, ferns, flowers, snow layers; a torch, a sapling or any other block is left and reported `occupied by <name>`), till soil with the best carried hoe, and plant empty farmland with `plant`, or, without it, a cell harvested in this call with that crop's own seed when carried. Unripe crops are left growing. Water, leveling and fences are the caller's: a cell that is not soil is reported, not changed. Its own routes never dig farmland or crops. Reports what each cell became, the cells skipped and why, and the plot afterwards: crops by age, empty and dry farmland, water. A run where no cell changes for 3 600 world ticks (180 s at 20 tps) stops and says so.";

/** At most 16 x 16 cells per call, like `build_structure`'s 256. */
export const MAX_TEND_SIDE = 16;
/** How long a run may go without changing any cell before it settles with what it did. */
export const TEND_STALL_TICKS = 3_600;

const coordinate = (axis: string) => z.number().int().safe().describe(`Absolute ${axis} coordinate of a plot corner.`);

export const tendCropsInputSchema = z.strictObject({
  x1: coordinate("X"),
  z1: coordinate("Z"),
  x2: coordinate("X"),
  z2: coordinate("Z"),
  y: z.number().int().safe().describe("The water's row: each cell's soil is at y, or at y - 1 when the block at y is open and the one under it is soil. Crops grow one above their soil."),
  water: z.strictObject({ x: z.number().int().safe().describe("Absolute world x of the water cell."), z: z.number().int().safe().describe("Absolute world z of the water cell.") }).optional().describe("The plot's water cell, at y: it and its four side cells keep their soil at y. Without it no cell is a side cell."),
  plant: registryNameSchema.optional().describe("Item to plant on empty farmland, such as wheat_seeds, carrot or potato."),
  harvest: z.boolean().default(true).describe("Harvest ripe crops (false leaves them standing)."),
  till: z.boolean().default(true).describe("Till soil into farmland with a carried hoe."),
});

export interface TendCell {
  readonly x: number;
  readonly z: number;
}

export interface TendCropsRequest {
  readonly min: TendCell;
  readonly max: TendCell;
  /** The water's row: the soil of each cell is here, or one row under it (`soilRowOf`). */
  readonly y: number;
  /** The water cell of the plot, when the caller names it: its four side cells keep their soil at `y`. */
  readonly water?: TendCell;
  readonly plant: string | null;
  readonly harvest: boolean;
  readonly till: boolean;
}

export function parseTendCropsRequest(input: unknown): TendCropsRequest {
  const value = tendCropsInputSchema.parse(input ?? {});
  const min = { x: Math.min(value.x1, value.x2), z: Math.min(value.z1, value.z2) };
  const max = { x: Math.max(value.x1, value.x2), z: Math.max(value.z1, value.z2) };
  const width = max.x - min.x + 1;
  const depth = max.z - min.z + 1;
  if (width > MAX_TEND_SIDE || depth > MAX_TEND_SIDE) throw new Error(tendCropsOutcomes.tooLarge(width, depth));
  return {
    min, max, y: value.y, ...(value.water === undefined ? {} : { water: value.water }),
    plant: value.plant ?? null, harvest: value.harvest, till: value.till,
  };
}

const cellSchema = z.strictObject({ x: z.number().int(), z: z.number().int() });

export const tendEvidenceSchema = z.strictObject({
  cells: z.number().int().nonnegative(),
  harvested: z.number().int().nonnegative(),
  cleared: z.number().int().nonnegative(),
  tilled: z.number().int().nonnegative(),
  /** Cells tilled, by the block name the soil had before (dirt, coarse_dirt...): which soils a hoe really turned. */
  tilledSoil: z.record(z.string(), z.number().int().positive()),
  /** Cells a hoe was used on and the block did not change, by block name: the only failures that say a block is not soil. */
  untillable: z.record(z.string(), z.array(cellSchema)),
  planted: z.number().int().nonnegative(),
  /** Items the inventory gained during the call (harvest drops picked up), less what was planted. */
  gained: z.record(z.string(), z.number().int()),
  /** Cells left as they were, by reason. */
  skipped: z.record(z.string(), z.array(cellSchema)),
  /** Drops left on the ground it could not pick up (a full inventory, no route), by item name. */
  dropsLeft: z.array(z.string()),
  /** The plot as the call found it, read once at the start and kept across a reflex's resumed attempts: what was standing, so a harvest tend can be told from a plant-only one. */
  before: z.strictObject({
    /** Crops standing then, keyed as `after.crops`. */
    crops: z.record(z.string(), z.number().int().nonnegative()),
    /** Cells whose soil held tillable soil (`isSoilName`) that was not farmland then: the dirt a hoe has yet to turn. */
    untilled: z.number().int().nonnegative(),
  }),
  after: z.strictObject({
    /** Crops standing on the plot, by `<block> age <n>` (`ripe` appended when ripe). */
    crops: z.record(z.string(), z.number().int().nonnegative()),
    /** The age each standing crop block is ripe at, by block name (the loot table's age, else the last age); `{}` with no crop. */
    ripeAge: z.record(z.string(), z.number().int().nonnegative()),
    emptyFarmland: z.number().int().nonnegative(),
    /** Farmland on the lower row (one under the water's row, a2 D2): the cells the walk-in rule reaches. */
    lower: z.number().int().nonnegative(),
    /** Farmland not hydrated (moisture below 7): crops on it grow slowly and bare farmland turns back to dirt. */
    dryFarmland: z.number().int().nonnegative(),
    water: z.number().int().nonnegative(),
  }),
});

export const tendCropsResultSchema = actionResultSchema({ tended: tendEvidenceSchema });

export type TendEvidence = z.output<typeof tendEvidenceSchema>;
export type TendCropsResult = z.output<typeof tendCropsResultSchema>;
export type TendCropsOutput = ActionOutput<typeof TEND_CROPS, TendCropsResult>;

export const tendCropsAnnotations = {
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} satisfies ToolAnnotations;

export const tendCropsOutcomes = {
  tooLarge: (width: number, depth: number) =>
    `[TEND_TOO_LARGE] The plot is ${width} x ${depth}; at most ${MAX_TEND_SIDE} x ${MAX_TEND_SIDE} cells per call.`,
  stalled: (seconds: number, ticks: number | null, walked: number) =>
    `[TEND_STALLED] No cell changed for ${seconds} s and ${ticks ?? "unknown"} world ticks (walked ${walked} blocks meanwhile). Tend the farm again for what is left.`,
  incomplete: (skipped: number) =>
    `[TEND_INCOMPLETE] ${skipped} cell${skipped === 1 ? "" : "s"} could not be farmed; see skipped.`,
} as const;
