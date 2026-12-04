import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type ActionOutput } from "../action.js";
import { sqlActionResultSchema } from "../sql-action.js";
import { registryNameSchema } from "../registry-name.js";

export const VIEW_BLOCK_DROPS = "view_block_drops" as const;
export const VIEW_BLOCK_DROPS_DESCRIPTION =
  "List which blocks an ordinary break by hand gathers each requested item from (with how often one break yields it, wild blocks before crops someone planted) and which mobs drop it when killed (hostile ones marked), and everything each requested block drops (with the tool or block state a drop needs, such as shears, silk touch, or a crop's ripe age). Drops come from the game's own loot tables for this version; reads loaded mobs, the frontier and the bot's gear, and changes nothing.";

/** How many names one call looks up, per list. */
export const MAX_DROP_NAMES = 16;

export const viewBlockDropsInputSchema = z.strictObject({
  items: z
    .array(registryNameSchema)
    .max(MAX_DROP_NAMES)
    .optional()
    .describe("Item registry names to find the blocks of, such as wheat_seeds or raw_iron."),
  blocks: z
    .array(registryNameSchema)
    .max(MAX_DROP_NAMES)
    .optional()
    .describe("Block registry names to list the drops of, such as gravel or wheat."),
});

export interface ViewBlockDropsRequest {
  readonly items: readonly string[];
  readonly blocks: readonly string[];
}

export function parseViewBlockDropsRequest(input: unknown): ViewBlockDropsRequest {
  const value = viewBlockDropsInputSchema.parse(input ?? {});
  const request = { items: [...new Set(value.items ?? [])], blocks: [...new Set(value.blocks ?? [])] };
  if (request.items.length + request.blocks.length === 0) throw new Error("Give items or blocks to look up.");
  return request;
}

const dropSchema = z.strictObject({
  item: z.string(),
  chance: z.number().positive().max(1),
  tool: z.string().optional(),
  state: z.record(z.string(), z.string()).optional(),
});

const sourceSchema = z.strictObject({
  block: z.string(),
  chance: z.number().positive().max(1),
  planted: z.boolean(),
  seed: z.string().optional(),
});

const mobSourceSchema = z.strictObject({
  mob: z.string(),
  chance: z.number().positive().max(1),
  /** The game counts the species as hostile (a fight, not a hunt). */
  hostile: z.boolean(),
  /** The species spawns naturally in the bot's dimension (worldgen biome spawners). */
  spawnsInDimension: z.boolean(),
  /** How many of that species are loaded now; sources with some loaded come first. */
  loaded: z.number().int().nonnegative(),
  lastSeen: z.strictObject({ x: z.number(), y: z.number(), z: z.number(), distance: z.number(), minutesAgo: z.number(), count: z.number().int().nonnegative() }).nullable().optional().describe("Where a mob of this kind was last loaded alive, when none is loaded now; a past sighting."),
  spawnData: z.boolean(),
  biomes: z.array(z.string()),
  elsewhere: z.array(z.string()),
  explored: z.strictObject({ biome: z.string(), x: z.number(), z: z.number(), distance: z.number() }).nullable(),
  fight: z.strictObject({ margin: z.number().nullable(), fightMargin: z.number(), estimate: z.literal("species") }).optional(),
});

export const blockDropsEvidenceSchema = z.strictObject({
  version: z.string(),
  /** The shipped data version used, which may be an older one than the server's; null when none fits. */
  dataVersion: z.string().nullable(),
  items: z.array(z.strictObject({ item: z.string(), sources: z.array(sourceSchema), mobs: z.array(mobSourceSchema) })),
  blocks: z.array(z.strictObject({ block: z.string(), drops: z.array(dropSchema) })),
});

export const viewBlockDropsResultSchema = sqlActionResultSchema({
  drops: blockDropsEvidenceSchema,
});

export type BlockDropsEvidence = z.output<typeof blockDropsEvidenceSchema>;
export type ViewBlockDropsResult = z.output<typeof viewBlockDropsResultSchema>;
export type ViewBlockDropsOutput = ActionOutput<typeof VIEW_BLOCK_DROPS, ViewBlockDropsResult>;

export const viewBlockDropsAnnotations = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} satisfies ToolAnnotations;

export const viewBlockDropsOutcomes = {
  unknownNames: (names: readonly string[]) =>
    `[UNKNOWN_DROP_NAMES] Minecraft has no registry items or blocks named: ${names.join(", ")}.`,
  dataUnavailable: (version: string) =>
    `[DROP_DATA_UNAVAILABLE] No block drop data ships for Minecraft ${version} or any older version.`,
} as const;
