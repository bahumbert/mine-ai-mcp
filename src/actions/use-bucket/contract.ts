import type { Bot } from "mineflayer";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Vec3 } from "vec3";
import { LOADED_SEARCH_RADIUS } from "../../navigation/processes/mining/block-exploration.js";
import { observedEyeHeight } from "../../world/block-visibility.js";
import type { ItemUseResult } from "../../world/index.js";
import { isLiquidSource, LIQUIDS, type LiquidName } from "../../world/liquid.js";
import { SERVER_ANSWER_TICKS, serverPacedWallMs } from "../../world/world-age.js";
import { actionResultSchema, type ActionOutput } from "../action.js";

export const USE_BUCKET = "use_bucket" as const;
export const USE_BUCKET_DESCRIPTION =
  "Fill a carried bucket from a water or lava source, or pour a full bucket into one exact cell. A fill without a cell finds the nearest source the way mining finds ore: every loaded column is searched, and when nothing is loaded the bot explores outward for a bounded time before reporting that it found none. A fill without a cell leaves sources inside another owner's region or one of the bot's own built boxes (its own plots do not count); it also leaves a source that waters farmland (a farm's water). A fill that names a flowing cell scoops the source feeding it when one is within a few cells. Navigates into reach and verifies the bucket and the world changed. To obtain obsidian, ask collect_block for it while carrying a water bucket: the mining process pours onto lava itself.";

export const bucketLiquidSchema = z.enum(LIQUIDS);
export type BucketLiquid = LiquidName;

const coordinate = (axis: string) =>
  z.number().int().safe().describe(`Absolute ${axis} coordinate of the target cell.`);

export const useBucketInputSchema = z.strictObject({
  action: z
    .enum(["fill", "pour"])
    .describe("fill scoops a source into an empty bucket; pour empties a full bucket into the named cell."),
  liquid: bucketLiquidSchema
    .default("water")
    .describe("Which liquid to scoop, or which full bucket to pour. Defaults to water."),
  x: coordinate("X").optional(),
  y: coordinate("Y").optional(),
  z: coordinate("Z").optional(),
});

export interface BucketCell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type UseBucketRequest =
  | { readonly action: "fill"; readonly liquid: BucketLiquid; readonly cell: BucketCell | null }
  | { readonly action: "pour"; readonly liquid: BucketLiquid; readonly cell: BucketCell };

export function parseUseBucketRequest(input: unknown): UseBucketRequest {
  const value = useBucketInputSchema.parse(input ?? {});
  const named = [value.x, value.y, value.z].filter((part) => part !== undefined).length;
  if (named !== 0 && named !== 3) {
    throw new Error("A target cell needs all three of x, y, and z.");
  }
  const cell = named === 3 ? { x: value.x!, y: value.y!, z: value.z! } : null;
  if (value.action === "pour") {
    if (!cell) throw new Error("pour needs the x, y, and z of the cell the liquid should end up in.");
    return { action: "pour", liquid: value.liquid, cell };
  }
  return { action: "fill", liquid: value.liquid, cell };
}

const positionSchema = z.strictObject({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
});

const carriedBuckets = z.record(z.string(), z.number().int().nonnegative());

export const bucketUseEvidenceSchema = z.strictObject({
  dimension: z.string(),
  action: z.enum(["fill", "pour"]),
  liquid: bucketLiquidSchema,
  /** The source scooped from, or the cell poured into. */
  target: positionSchema.nullable(),
  targetBefore: z.string().nullable(),
  targetAfter: z.string().nullable(),
  /** The solid face a pour was aimed at. */
  aimedAt: positionSchema.optional(),
  heldBefore: z.string().nullable(),
  heldAfter: z.string().nullable(),
  /**
   * What the bot carries of the buckets this use trades, by item name: the empty bucket and the liquid's full one, when
   * the request began and now (any bucket use since the request began is in the difference, this one's or another's).
   * A fill from a stack of empty buckets leaves the hand on an empty bucket while the full one is in another slot.
   */
  carried: z.strictObject({ before: carriedBuckets, after: carriedBuckets }),
  /** The solid blocks a pour made out of liquid within ten blocks of it, by name (obsidian, cobblestone, stone...). */
  formed: z.record(z.string(), z.number().int().positive()),
  used: z.boolean(),
  /** Whether the fill had to explore beyond the loaded scan to find a source. */
  explored: z.boolean().optional(),
});

export const useBucketResultSchema = actionResultSchema({
  bucket: bucketUseEvidenceSchema,
});

export type BucketUseEvidence = z.output<typeof bucketUseEvidenceSchema>;
export type UseBucketResult = z.output<typeof useBucketResultSchema>;
export type UseBucketOutput = ActionOutput<typeof USE_BUCKET, UseBucketResult>;

export const useBucketAnnotations = {
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} satisfies ToolAnnotations;

export const useBucketOutcomes = {
  pourReachesBody: (who: string, cell: Vec3) =>
    `[BUCKET_POUR_REACHES_BODY] Lava could reach ${who}'s body at (${cell.x}, ${cell.y}, ${cell.z}); choose a pour cell farther from players.`,
  pourInProtectedRegion: (region: string) =>
    `[BUCKET_POUR_PROTECTED_REGION] The pour could reach ${region}; pour elsewhere or ask its owner.`,
  noBucket: (name: string) => `[BUCKET_MISSING] Bot inventory holds no ${name}.`,
  onlyProtectedSources: (liquid: string, region: string, explored: boolean) =>
    `[BUCKET_SOURCE_PROTECTED] Every ${liquid} source found ${explored ? "on the way" : "loaded around you"} is inside a protected region (nearest: ${region}): walk more than ${LOADED_SEARCH_RADIUS} blocks away from them and fill again, or ask the region's owner.`,
  onlyFarmSources: (liquid: string, nearest: Vec3, explored: boolean) =>
    `[BUCKET_SOURCE_FARM] Every ${liquid} source found ${explored ? "on the way" : "loaded around you"} waters farmland (a farm's water; nearest: ${nearest.x} ${nearest.y} ${nearest.z}): walk more than ${LOADED_SEARCH_RADIUS} blocks away from these sources and fill again, or name its cell if that farm is yours`,
  protectedOrFarmSources: (liquid: string, region: string, farm: Vec3, explored: boolean) =>
    `[BUCKET_SOURCE_PROTECTED_OR_FARM] Every ${liquid} source found ${explored ? "on the way" : "loaded around you"} is inside a protected region (nearest: ${region}) or waters farmland (a farm's water; nearest: ${farm.x} ${farm.y} ${farm.z}): walk more than ${LOADED_SEARCH_RADIUS} blocks away from these sources and fill again, or name its cell if that farm or region is yours`,
  chosenSourceProtected: (liquid: string, region: string) =>
    `[BUCKET_SOURCE_PROTECTED] The ${liquid} source chosen is now inside a protected region (${region}); nothing was scooped. Fill again to look for another.`,
  noSource: (liquid: string, explored: string | null) =>
    `[BUCKET_NO_SOURCE] No ${liquid} source in any loaded column` +
    (explored ? `, and exploring found none (${explored})` : "") +
    "; explore the frontier, or move, and try again.",
  notASource: (liquid: string, found: string) =>
    `[BUCKET_NOT_A_SOURCE] The named cell holds ${found}, not a ${liquid} source; a bucket only scoops sources.`,
  routeStopped: (reason: string) => `[BUCKET_UNREACHABLE] Pathfinder could not reach the target: ${reason}.`,
  targetUnloaded: "[BUCKET_TARGET_UNLOADED] The target cell was not loaded after navigation.",
  targetOccupied: (name: string) =>
    `[BUCKET_TARGET_OCCUPIED] The target cell holds ${name}; a bucket pours only into air or something a liquid replaces.`,
  noFace: "[BUCKET_NO_FACE] No solid block beside the target cell faces the bot, so there is nothing to pour against.",
  failed: (reason: string) => `[BUCKET_FAILED] The bucket use did not take effect: ${reason}`,
  /** Appended to a failed fill whose source is still a source: the server's answer carries no reason. */
  sourceNotTaken: (liquid: string, cell: BucketCell, distance: number) =>
    `The ${liquid} at (${cell.x}, ${cell.y}, ${cell.z}) is still a source, ${distance.toFixed(1)} blocks from your eyes; the server gave no reason. A fill from another place or of another source may take.`,
  noLineOfSight:
    "[BUCKET_NO_LINE_OF_SIGHT] After navigation, no source was visible within bucket reach from supported dry ground above it. No bucket use was attempted.",
} as const;

/**
 * A fill's wait for the server's answer: server ticks, so a slow server gets the same game time as a fast one.
 * Its wall backstop ends a wait the server stopped answering as `timedOut`.
 */
export const FILL_SERVER_WAIT = { ticks: SERVER_ANSWER_TICKS, wallMs: serverPacedWallMs(SERVER_ANSWER_TICKS) } as const;

/**
 * The error of a use the server did not confirm. A fill whose source is still a source says so, with the eyes' distance
 * from the source's centre: the server's answer carries no reason. No sentence when the wait ended on the wall clock
 * (no answer came), or when no use went out (`serverTicksWaited` is set only once a use was sent).
 */
export function unconfirmedUseError(
  bot: Bot,
  request: UseBucketRequest,
  target: Vec3 | null,
  use: Extract<ItemUseResult, { kind: "failed" }>,
): string {
  if (request.action !== "fill" || target === null || use.timedOut === true || use.serverTicksWaited === undefined) {
    return use.error;
  }
  if (!isLiquidSource(bot, bot.blockAt(target), request.liquid)) return use.error;
  const distance = bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0).distanceTo(target.offset(0.5, 0.5, 0.5));
  const cell = { x: target.x, y: target.y, z: target.z };
  return `${use.error} ${useBucketOutcomes.sourceNotTaken(request.liquid, cell, distance)}`;
}
