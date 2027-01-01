import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { MAX_REGION_SIDE } from "../../bot-data/protected-regions.js";
import { MAX_LANDS, PLOT_CONTACT, PLOT_KINDS, plotBox, type PlotKind } from "../../world/plots.js";
import type { BlockCorner, ProtectedRegion } from "../../world/protected-regions.js";
import { actionResultSchema } from "../action.js";

export const PROTECT_REGION = "protect_region" as const;
/** A centre and radius must still fit the side limit. */
export const MAX_REGION_RADIUS = Math.floor((MAX_REGION_SIDE - 1) / 2);

export const PROTECT_REGION_DESCRIPTION =
  "Protect a box of blocks in the current dimension from this bot's own digging and scaffolding. Every route " +
  "(navigate, collect_block, explore_frontier, collect_mob_drop, automatic survival responses) refuses to break or place " +
  "a block inside it and collect_block never takes a block inside it; walking through and opening doors stay allowed. " +
  "build_structure still works inside regions this bot owns, and refuses cells in regions someone else owns. " +
  `Give corner_a and corner_b, or center and radius; each side is at most ${MAX_REGION_SIDE} blocks. ` +
  "Or give plot {kind: home, farm, pen or warehouse, center}: a plot is a land's start (a home) or an extension of it (a farm, " +
  `pen or warehouse, touching a plot of your land); at most ${MAX_LANDS} lands are kept, a land being a home with its farm, pen, warehouse and ` +
  "built boxes. A built box (corners plus land: a plot's region id) must lie inside that plot. " +
  "Protecting the same box for the same owner again returns the existing region. " +
  "Regions persist with bot data (main.protected_regions); remove one with unprotect_region. Runs beside the foreground action.";

const blockSchema = z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() });

/** One line of text: no control character and no line or paragraph separator. A function, not a `pattern`: the published schema keeps none. */
const isOneLine = (text: string): boolean => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text);

export const protectRegionInputSchema = z.strictObject({
  corner_a: blockSchema.optional().describe("One corner of the box, inclusive; give corner_b with it."),
  corner_b: blockSchema.optional().describe("The opposite corner, inclusive."),
  center: blockSchema.optional().describe("The box's centre block; give radius with it instead of corners."),
  radius: z
    .number()
    .int()
    .min(0)
    .max(MAX_REGION_RADIUS)
    .optional()
    .describe(`Blocks from the centre to each face, 0-${MAX_REGION_RADIUS}.`),
  plot: z
    .strictObject({
      kind: z
        .enum(PLOT_KINDS)
        .describe("home: the house; farm or pen: a plot of the same land; warehouse: the village's shared store, beside a plot of your land."),
      center: blockSchema.describe(
        "The plot's centre block: a home and a warehouse take the block at its door (the feet block the bot stands on there, the warehouse's door), a farm the water, a pen the middle of its ground; the plot's rows run from the centre's row.",
      ),
      small: z
        .literal(true)
        .optional()
        .describe("A home only: a 9 x 9 plot round its door, for a small home, instead of 21 x 21."),
    })
    .optional()
    .describe("A plot of a land; give it alone, with no corners, centre, radius or land."),
  land: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("With corner_a and corner_b: the region id of a plot of your land that the box lies inside (a built box)."),
  owner: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .refine(isOneLine, "owner must be one line of text, with no control characters: send the player's name as the game spells it")
    .optional()
    .describe("Whose build this is: a player's name. Omit it for this bot's own build."),
  village: z
    .literal(true)
    .optional()
    .describe("True for another member's village: its farm plot is open ground to the village. Give owner with it."),
  label: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine(isOneLine, "label must be one line of text, with no control characters: send the name without line breaks")
    .describe("A short name, e.g. \"Tom's house\"."),
  reason: z.string().trim().min(1).max(240).describe("Why, in your own words. Stored with the region."),
});

export interface ProtectRegionRequest {
  readonly min: BlockCorner;
  readonly max: BlockCorner;
  /** Null: the bot's own. */
  readonly owner: string | null;
  readonly label: string;
  readonly reason: string;
  /** Set for a plot: its kind and centre (its box is `min`..`max`); `small`: a home's 9 x 9 plot. */
  readonly plot?: { readonly kind: PlotKind; readonly centre: BlockCorner; readonly small?: true };
  /** Set for a built box: the region id of the plot it lies in. */
  readonly land?: number;
  /** Set when the region is another member's village (collaboration S1); absent otherwise. */
  readonly village?: boolean;
}

export function parseProtectRegionRequest(input: unknown): ProtectRegionRequest {
  const parsed = protectRegionInputSchema.parse(input);
  const cornered = parsed.corner_a !== undefined || parsed.corner_b !== undefined;
  const centred = parsed.center !== undefined || parsed.radius !== undefined;
  if (parsed.plot !== undefined) {
    if (cornered || centred || parsed.land !== undefined) {
      throw new Error("protect_region with plot takes no corners, center, radius or land: the plot's box follows from its kind and center.");
    }
    const { kind, center, small } = parsed.plot;
    if (small === true && kind !== "home") {
      throw new Error("protect_region with plot small takes kind home only: a farm and a pen have one size.");
    }
    const box = plotBox(kind, center, small);
    return {
      min: box.min, max: box.max, owner: parsed.owner ?? null, label: parsed.label, reason: parsed.reason,
      plot: small === true ? { kind, centre: center, small: true } : { kind, centre: center },
      ...(parsed.village === true ? { village: true } : {}),
    };
  }
  if (cornered === centred) throw new Error("protect_region needs either corner_a and corner_b, or center and radius.");
  if (parsed.land !== undefined && !cornered) throw new Error("protect_region takes land with corner_a and corner_b only.");
  let a: BlockCorner;
  let b: BlockCorner;
  if (cornered) {
    if (parsed.corner_a === undefined || parsed.corner_b === undefined) {
      throw new Error("protect_region needs both corner_a and corner_b.");
    }
    a = parsed.corner_a;
    b = parsed.corner_b;
  } else {
    if (parsed.center === undefined || parsed.radius === undefined) {
      throw new Error("protect_region needs both center and radius.");
    }
    const { center, radius } = parsed;
    a = { x: center.x - radius, y: center.y - radius, z: center.z - radius };
    b = { x: center.x + radius, y: center.y + radius, z: center.z + radius };
  }
  return {
    min: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) },
    max: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) },
    owner: parsed.owner ?? null,
    label: parsed.label,
    reason: parsed.reason,
    ...(parsed.land === undefined ? {} : { land: parsed.land }),
    ...(parsed.village === true ? { village: true } : {}),
  };
}

export const protectedRegionSchema = z.strictObject({
  regionId: z.number().int().positive(),
  dimension: z.string().min(1),
  min: blockSchema,
  max: blockSchema,
  owner: z.string().min(1),
  label: z.string().min(1),
  plot: z.strictObject({ kind: z.enum(PLOT_KINDS), centre: blockSchema }).optional(),
  /** The land's id (the region id of its first plot); null when the region is its own land. */
  landId: z.number().int().positive().nullish(),
  /** Set only on another member's village region (collaboration S1); absent on an ordinary one. */
  village: z.literal(true).optional(),
  /** Set only on a region the zone pass saw and this bot holds (collaboration S1c); absent otherwise. protect_region does not take it. */
  seen: z.literal(true).optional(),
});

/** A stored region as a tool result: the box, its owner and its land, without any holder bookkeeping (`heldBy`, `peer`). */
export function regionResult(region: ProtectedRegion): z.input<typeof protectedRegionSchema> {
  const { regionId, dimension, min, max, owner, label, plot, landId, village, seen } = region;
  return {
    regionId, dimension, min, max, owner, label,
    ...(plot === undefined ? {} : { plot }),
    ...(landId === undefined ? {} : { landId }),
    ...(village === true ? { village: true as const } : {}),
    ...(seen === true ? { seen: true as const } : {}),
  };
}

export const protectRegionResultSchema = actionResultSchema({
  region: protectedRegionSchema.nullable(),
  /** False when the same box was already protected for the same owner. */
  created: z.boolean(),
});
export type ProtectRegionResult = z.output<typeof protectRegionResultSchema>;

export const protectRegionAnnotations = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} satisfies ToolAnnotations;

export const protectRegionOutcomes = {
  /** A protect cut before its write answered: the store keeps the write, so the region may exist. */
  maybeStored: "The region may have been stored: check before you protect it again.",
  tooLarge: (side: number) => `[REGION_TOO_LARGE] A side of ${side} blocks is over the ${MAX_REGION_SIDE}-block limit.`,
  landLimitReached: () =>
    `[LAND_LIMIT_REACHED] ${MAX_LANDS} lands are already protected; first release an area that is no part of your own land ` +
    `(another player's, or a box on its own).`,
  /** A village is another member's land: the bot's own name as its owner is refused (`self` is this bot's name). */
  villageOwnName: (self: string) =>
    `[VILLAGE_OWN_NAME] A village region is another member's land: ${self} is this bot, so give the other member's name, or leave village out.`,
  /** `blocking` names the region it overlaps (`describeProtectedRegion`); `isPlot` tells a plot from a box. */
  plotOverlap: (plotKind: PlotKind, blocking: string, isPlot: boolean, owner: string) =>
    `[PLOT_OVERLAP] The ${plotKind} plot would overlap ${blocking}: ` +
    (isPlot ? "choose another side or place." : `it belongs to ${owner}.`),
  plotNotTouching: (plotKind: PlotKind) =>
    `[PLOT_NOT_TOUCHING] A ${plotKind} plot must touch a plot of your land along at least ${PLOT_CONTACT} blocks of a side: ` +
    "build a house first, or choose a side of your land.",
  builtBoxOutsidePlot: (plotRegionId: number) =>
    `[BUILT_BOX_OUTSIDE_PLOT] The box is not inside plot #${plotRegionId}: keep its x and z inside the plot, or leave land out.`,
  landNotPlot: (regionId: number) =>
    `[BUILT_BOX_OUTSIDE_PLOT] #${regionId} is not a plot of your land: give the region id of a home, farm, pen or warehouse plot, or leave land out.`,
} as const;
