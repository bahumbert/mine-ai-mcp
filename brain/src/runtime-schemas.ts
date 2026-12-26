// The zod schemas of the runtime's replies and the parse of a place_sign result; runtime-client.ts imports them.
import { z } from "zod";
import { blockKindSchema } from "./runtime-blocks.ts";
import { errorCode } from "./runtime-errors.ts";
import { PLOT_KINDS } from "../../src/world/plots.ts";
import { positionSchema } from "./status-schema.ts";

/** The part of a tool's JSON input schema that tells the values a property accepts. */
export const toolSchemaSchema = z.object({ properties: z.record(z.string(), z.object({ enum: z.array(z.string()).optional() })).optional() });

export const policyEditSchema = z.object({ result: z.object({ status: z.string() }) });

export const craftingRequirementsSchema = z.object({ result: z.object({
    status: z.string(), error: z.string().optional(),
    requirements: z.object({ plan: z.object({
        status: z.enum(["ready", "missing_materials", "uncraftable", "planner_failed"]), missingMaterials: z.array(z.object({ item: z.string(), count: z.number() })),
        requiredMaterials: z.array(z.object({ item: z.string() })).default([]),
        ingredients: z.array(z.string()).optional(),
        steps: z.array(z.object({ item: z.string().optional(), ingredients: z.array(z.object({ item: z.string(), count: z.number().optional() })).optional() })).optional(),
      }).optional() }).optional(),
  }) });

export const smeltingRecipesSchema = z.object({
  result: z.object({
    status: z.string(),
    smelting: z.object({
      items: z.array(z.object({ item: z.string(), recipes: z.array(z.object({ output: z.string(), count: z.number(), inputs: z.array(z.string()) })) })),
      fuels: z.array(z.object({ item: z.string(), itemsSmelted: z.number() })),
    }).optional(),
  }),
});

export const viewBoxSchema = z.object({
  result: z.object({
    blocks: z.object({
      box: z.object({
        layers: z.array(z.object({ y: z.number(), rows: z.array(z.object({ z: z.number(), blocks: z.array(z.string()) })) })),
        kinds: z.record(z.string(), blockKindSchema).default({}),
      }).nullable(),
      find: z.array(z.object({ listed: z.array(positionSchema.extend({ name: z.string(), situation: z.enum(["under_water", "roofed"]).optional() })) })).nullable(),
      kinds: z.record(z.string(), blockKindSchema).optional(),
      cells: z.array(positionSchema.extend({ name: z.string(), holds_water: z.literal(true).optional(), open: z.boolean().optional() })).default([]),
      /** The columns of a surface read, one row per z: [groundY, surfaceY, topY, flags] or null (chunk not loaded). */
      surface: z.object({
        min: z.object({ x: z.number(), z: z.number() }),
        max: z.object({ x: z.number(), z: z.number() }),
        rows: z.array(z.object({ z: z.number(), columns: z.array(z.tuple([z.number(), z.number(), z.number(), z.array(z.string())]).nullable()) })),
      }).optional(),
    }).optional(),
  }),
});

/** A protected row as the store answers it; `plot`, `landId` and `dimension` are absent on an old row (ADR-035). */
const areaSchema = z.object({
  regionId: z.number(),
  label: z.string(),
  owner: z.string(),
  min: positionSchema,
  max: positionSchema,
  dimension: z.string().optional(),
  plot: z.object({ kind: z.enum(PLOT_KINDS), centre: positionSchema }).optional(),
  landId: z.number().nullish(),
  /** A village row (collaboration S1): the store sends the flag only when it is set. */
  village: z.boolean().optional(),
  /** A seen row (collaboration S1c): the store sends the flag only when it is set. */
  seen: z.boolean().optional(),
});
export const regionResultSchema = z.object({
  result: z.object({
    status: z.string(),
    error: z.string().optional(),
    region: areaSchema.nullable().optional(),
    /** False when the same plot or box was already protected for the same owner. */
    created: z.boolean().optional(),
  }),
});

export const sayResultSchema = z.object({
  result: z.object({ status: z.enum(["succeeded", "partial", "failed", "cancelled"]), error: z.string().optional() }),
});

export const itemFamilySchema = z.object({ result: z.object({ members: z.array(z.string()) }) });

const signLinesSchema = z.tuple([z.string(), z.string(), z.string(), z.string()]);
const signReadingSchema = z.object({ position: positionSchema, block: z.string(), known: z.boolean(), front: signLinesSchema, back: signLinesSchema });
export type SignReading = z.output<typeof signReadingSchema>;
export const readSignsSchema = z.object({ result: z.object({ status: z.enum(["succeeded", "partial", "failed", "cancelled"]), error: z.string().optional(), signs: z.array(signReadingSchema) }) });
const animalGroupSchema = z.object({ name: z.string(), age: z.enum(["adult", "young", "unknown"]), inside: z.number().int().nonnegative(), near: z.number().int().nonnegative() });
export const viewAnimalsSchema = z.object({
  result: z.discriminatedUnion("status", [
    z.object({ status: z.literal("succeeded"), loaded: z.boolean(), groups: z.array(animalGroupSchema) }),
    z.object({ status: z.enum(["failed", "partial", "cancelled"]), error: z.string().optional() }),
  ]),
});
export type AnimalGroup = z.output<typeof animalGroupSchema>;
export type AnimalsRead = { readonly loaded: boolean; readonly groups: readonly AnimalGroup[] };
const signEvidenceSchema = z.object({ target: positionSchema, block: z.string().nullable(), facing: z.enum(["north", "south", "east", "west"]), attach: z.enum(["ground", "wall"]), lines: signLinesSchema, confirmed: z.boolean(), placed: z.boolean() });
const placeSignSchema = z.object({ status: z.enum(["succeeded", "partial", "failed", "cancelled"]), error: z.string().optional(), sign: signEvidenceSchema.optional(), members: z.array(z.string()).optional(), existing: z.object({ block: z.string(), front: signLinesSchema.optional(), back: signLinesSchema.optional() }).optional() });
export type PlaceSignOutcome = Omit<z.output<typeof placeSignSchema>, "error"> & { readonly error: string | null; readonly code: string | null };

/** Decode the action evidence returned through the body. */
export function parsePlaceSign(result: unknown): PlaceSignOutcome {
  const parsed = placeSignSchema.parse(result);
  const error = parsed.error ?? null;
  return { ...parsed, error, code: errorCode(error) };
}

const actionOutputSchema = z.object({
  result: z.looseObject({ status: z.enum(["succeeded", "partial", "failed", "cancelled"]), error: z.string().optional() }),
  /** The request's own evidence as the action ended; one that cannot be read must not cost the result. */
  request: z.object({ evidence: z.object({ checkpoint: z.looseObject({}) }) }).optional().catch(undefined),
});

export const foregroundDataSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("accepted"), actionId: z.string() }),
  z.object({ state: z.literal("pending"), actionId: z.string() }),
  z.object({ state: z.literal("settled"), actionId: z.string(), output: actionOutputSchema }),
  z.object({ state: z.literal("storage_failed"), actionId: z.string(), error: z.string(), output: actionOutputSchema }),
  z.object({
    state: z.literal("refused"),
    code: z.string(),
    error: z.string(),
    activeActionId: z.string().optional(),
    unretrievedActionId: z.string().optional(),
  }),
]);

export const jsonReplySchema = z.object({ response: z.object({ format: z.literal("json"), data: z.unknown() }) });
