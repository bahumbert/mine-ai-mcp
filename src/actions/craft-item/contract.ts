import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { actionResultSchema, type ActionOutput } from "../action.js";
import { BLOCK_USE_REACH } from "../block-in-sight.js";
import {
  craftPlanEvidenceSchema,
  craftingRequestInputSchema,
  parseCraftingRequest,
  type CraftMaterial,
  type CraftingRequest,
} from "../crafting.js";
import { blockedBeside, type OpeningAdvice } from "../opening-advice.js";
import { temporaryWorkstationInputSchema, workstationEvidenceSchema } from "../temporary-workstation.js";

export { craftMaterialSchema, craftPlanEvidenceSchema, craftStepSchema } from "../crafting.js";
export type { CraftMaterial, CraftPlanEvidence, CraftStep, RequestedCraftItem } from "../crafting.js";

export const CRAFT_ITEM = "craft_item" as const;
export const CRAFT_ITEM_DESCRIPTION =
  "Recursively craft every requested item from one shared inventory plan. When a recipe needs a crafting table and none is in reach, a carried one is placed on a cell chosen beside the bot. With temporary_workstation=true, while the bot stands in its home plot a crafting table standing there is used where it stands (nothing is placed); otherwise a batch that needs a table requires a carried one and recovers it after the whole batch (one set down inside your home plot stays there for later use). A batch that needs no table is crafted without one. Reports the selected recipe trees and missing leaf materials without gathering resources.";

/** craft_item's own text for the flag: a table is needed only when the batch needs one (`smelt_item` keeps the shared text). */
const craftTemporaryWorkstationInputSchema = temporaryWorkstationInputSchema.describe(
  "Use a crafting table for this call when the batch needs one. While the bot stands in its home plot, a crafting table already standing on the home plot is used where it stands, and nothing is placed. Otherwise a carried one is placed for this call and collected before returning; one set down inside your home plot stays there for later use. A batch that can be crafted without a table places none. Cancellation can leave the table behind. Fails if the batch needs a table and none is standing on the home plot or carried.",
);

export const craftItemInputSchema = craftingRequestInputSchema.extend({
  temporary_workstation: craftTemporaryWorkstationInputSchema,
});
export interface CraftItemRequest extends CraftingRequest {
  readonly temporaryWorkstation?: boolean;
}

export const craftedItemEvidenceSchema = z.strictObject({
  item: z.string(),
  requested: z.number().int().positive(),
  gained: z.number().int().nonnegative(),
  /** Previously carried items spent on workstation setup, separate from the original baseline. */
  usedForWorkstation: z.number().int().nonnegative(),
  inventoryBefore: z.number().int().nonnegative(),
  inventoryAfter: z.number().int().nonnegative(),
  /** Whether `inventoryAfter` is the count the action expected; false when the server had not sent it in time. */
  confirmed: z.boolean(),
});

export const craftEvidenceSchema = z.strictObject({
  items: z.array(craftedItemEvidenceSchema).min(1),
  completedSteps: z.number().int().nonnegative(),
  plan: craftPlanEvidenceSchema.optional(),
  /** Where a carried crafting table was put down for this batch, when one had to be. */
  craftingTablePlaced: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() }).optional(),
  /** The crafting windows the table crafts opened, and their waits in server ticks (`TableWindowTally`); shown when a table craft opened one or timed out. */
  tableWindow: z
    .strictObject({
      opens: z.number().int().nonnegative(),
      waitTicksMax: z.number().int().nonnegative(),
      timedOutAfterTicks: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

export type CraftedItemEvidence = z.output<typeof craftedItemEvidenceSchema>;
export type CraftEvidence = z.output<typeof craftEvidenceSchema>;

export const craftItemResultSchema = actionResultSchema({
  craft: craftEvidenceSchema,
  workstation: workstationEvidenceSchema.optional(),
});
export type CraftItemResult = z.output<typeof craftItemResultSchema>;
export type CraftItemOutput = ActionOutput<typeof CRAFT_ITEM, CraftItemResult>;

export const craftItemAnnotations = {
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} satisfies ToolAnnotations;

function itemList(items: readonly string[]): string {
  return items.join(", ");
}

/** The cell of a crafting table, as a refusal names it. */
type CraftingTableCell = { readonly x: number; readonly y: number; readonly z: number };

export const craftItemOutcomes = {
  unknownItems: (items: readonly string[]) =>
    `[UNKNOWN_CRAFT_ITEMS] Minecraft has no registry items named: ${itemList(items)}.`,
  uncraftable: (items: readonly string[], smelted: readonly { readonly item: string; readonly from: readonly string[] }[] = []) =>
    `[ITEMS_NOT_CRAFTABLE] Minecraft has no crafting recipe for: ${itemList(items)}.` +
    (smelted.length === 0 ? "" : ` Smelted in a furnace instead: ${smelted.map(({ item, from }) => `${item} from ${from.join(" or ")}`).join("; ")}.`),
  missingMaterials: (materials: readonly CraftMaterial[]) =>
    `[CRAFT_MATERIALS_MISSING] Missing leaf materials: ${materials.map(({ item, count }) => `${item} x${count}`).join(", ")}.`,
  plannerFailed: (items: readonly string[]) =>
    `[CRAFT_PLAN_UNAVAILABLE] The recursive planner found recipes but could not produce concrete plans for: ${itemList(items)}.`,
  craftingTableRequired:
    `[CRAFTING_TABLE_REQUIRED] This recipe batch needs a crafting table within ${BLOCK_USE_REACH} blocks of the bot with a clear line from the eye. No table in reach is seen by the bot or can be walked to see, and no carried one could be placed beside the bot.`,
  /**
   * `advice.blocked`: the blocks beside are solid and none of them is the bot's to open, for the reason `blockedBeside`
   * gives (`openingAdvice`); `byHand`: a walk digs by hand. `atHome`: nothing there is to be dug.
   */
  noSeenCell: (advice: OpeningAdvice, atHome: boolean) => {
    const why = blockedBeside(advice);
    const way = atHome
      ? "No free cell beside the bot is in its sight: move to open ground or step inside"
      : advice.blocked
        ? `${why.charAt(0).toUpperCase()}${why.slice(1)}: walk to open ground first (go_to or explore${advice.byHand ? "; a walk digs by hand" : ""})`
        : "No free cell beside the bot is in its sight: dig a block beside it to open one, or move to open ground";
    return ` ${way}, then craft again. A carried table stays carried.`;
  },
  tableNotLoaded: (cell: { x: number; y: number; z: number }) =>
    `[CRAFTING_TABLE_NOT_LOADED] The crafting table this request placed at (${cell.x}, ${cell.y}, ${cell.z}) is in a chunk that is not loaded: go back near it (navigate to ${cell.x}, ${cell.y}, ${cell.z}), then call craft_item again.`,
  tableNotInSight: (cell: CraftingTableCell) =>
    `[CRAFTING_TABLE_NOT_IN_SIGHT] No clear line to the crafting table at (${cell.x}, ${cell.y}, ${cell.z}) from any place beside it: a wall or a closed door is in the way. Walk to it through a door, dig a block beside it, or use another crafting table.`,
  tableAbsent: (cell: CraftingTableCell) =>
    `[CRAFTING_TABLE_NOT_IN_SIGHT] No crafting table is at (${cell.x}, ${cell.y}, ${cell.z}), the cell the bot would craft on: it was broken or moved. Use another crafting table, or place a carried one.`,
  tableSightWalkFailed: (cell: CraftingTableCell, route: string) =>
    `[CRAFTING_TABLE_NOT_IN_SIGHT] The walk to a place that sees the crafting table at (${cell.x}, ${cell.y}, ${cell.z}) did not get there (${route}). Try again, open the way, or use another crafting table.`,
  executionFailed: (cause: unknown, unreadable = 0) =>
    `[CRAFT_EXECUTION_FAILED] Mineflayer stopped while executing the selected recipe batch: ${cause instanceof Error ? cause.message : String(cause)}` +
    // Live 2026-10-07 (NeoForge): with a modded item carried, the server's inventory updates cannot be read whole, and
    // the crafting result goes unseen; once the bot dropped them, every craft worked.
    (unreadable === 0 ? "" : ` The bot carries ${unreadable} item(s) this client cannot read (named "unknown"), a known cause of this: drop them (drop_item unknown), then craft again.`),
  resultNotObserved: (items: readonly CraftedItemEvidence[]) =>
    `[CRAFT_RESULTS_NOT_OBSERVED] The selected recipe batch finished without the requested gains: ${items.map(({ item, gained, requested }) => `${item} ${gained}/${requested}`).join(", ")}.`,
} as const;

export function parseCraftItemRequest(input: unknown): CraftItemRequest {
  const { temporary_workstation, ...crafting } = craftItemInputSchema.parse(input ?? {});
  return {
    ...parseCraftingRequest(crafting),
    ...(temporary_workstation !== undefined && { temporaryWorkstation: temporary_workstation }),
  };
}
