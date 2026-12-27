// The chest_access tool: an owner's grant of items to the bot, its revoke, and the owner's report of a chest it owns.
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type ContainerContent } from "../../bot-data/container-observations.js";
import { actionResultSchema } from "../action.js";
import { SIGN_LINE_MAX } from "../place-sign/contract.js";
import { registryNameSchema } from "../registry-name.js";
import { containerContentSchema } from "../use-container/contract.js";

export const CHEST_ACCESS = "chest_access" as const;
/** The MCP client capability a brain declares: only a client that declares it may call this tool (spec D3). */
export const CHEST_GRANTS_CAPABILITY = "mine-ai/chest-grants" as const;
export const CHEST_ACCESS_DESCRIPTION =
  "Chest access between this bot and another owner. operation grant: record that owner lets this bot, for minutes (1-60), " +
  "take the named items from the owner's chests (kind take: 1-2 items, 1-64 each) or leave them there (kind put: 1-4 items, 1-256 each). " +
  "operation revoke: end the grants this bot holds from owner, of kind only when given. operation report: store what a chest " +
  "of this bot holds, as another bot (by) saw it; refused on another owner's chest, and unless this bot's claim holds the " +
  "chest or this bot placed it. Runs beside the foreground action.";

const OPERATIONS = ["grant", "revoke", "report"] as const;
type Operation = (typeof OPERATIONS)[number];
const KINDS = ["take", "put"] as const;

/** How many items a grant names at most: a loan is 1-2, a put is one side of a trade (4 entries). */
const MAX_ITEMS: Readonly<Record<(typeof KINDS)[number], number>> = { take: 2, put: 4 };

/** How many of an item a grant allows at most: a put row holds a whole side of one item, its 4 entries of 64 summed. */
const MAX_COUNT: Readonly<Record<(typeof KINDS)[number], number>> = { take: 64, put: 256 };

/** Fields each operation needs: any field it neither needs nor allows is refused, so a grant cannot carry a report's fields. */
const FIELDS: Readonly<Record<Operation, readonly string[]>> = {
  grant: ["owner", "kind", "items", "minutes"],
  revoke: ["owner"],
  report: ["dimension", "x", "y", "z", "block_name", "slot_count", "contents", "by", "observed_at"],
};
const OPTIONAL_FIELDS: Readonly<Record<Operation, readonly string[]>> = { grant: [], revoke: ["kind"], report: [] };
const ALL_FIELDS = [...new Set(Object.values(FIELDS).flat())];

export const chestAccessInputSchema = z
  .strictObject({
    operation: z.enum(OPERATIONS).describe("grant, revoke or report."),
    owner: z.string().trim().min(1).max(64).optional().describe("grant and revoke: the other owner's name."),
    kind: z.enum(KINDS).optional().describe("grant: take (this bot takes items from the owner's chests) or put (it leaves items there). revoke: the only kind ended; none ends both."),
    items: z
      .array(z.strictObject({
        item_name: registryNameSchema.describe("A registry item name, e.g. cobblestone."),
        count: z.number().int().min(1).max(MAX_COUNT.put).describe("Whole items: 1 to 64 for take, 1 to 256 for put."),
      }))
      .min(1)
      .max(MAX_ITEMS.put)
      .optional()
      .describe("grant: the items this bot may take or leave, one row each, each named once: 1-2 for take, 1-4 for put."),
    minutes: z.number().int().min(1).max(60).optional().describe("grant: how long the grant stays open, 1 to 60 minutes."),
    dimension: z.string().min(1).optional().describe("report: the chest's dimension, e.g. overworld."),
    x: z.number().int().optional().describe("Absolute world x of the reported chest's block."),
    y: z.number().int().optional().describe("report: the chest's block y."),
    z: z.number().int().optional().describe("Absolute world z of the reported chest's block."),
    block_name: registryNameSchema.optional().describe("report: the container's block name, e.g. chest."),
    slot_count: z.number().int().min(0).optional().describe("report: the container's slot count."),
    contents: z.array(containerContentSchema).max(200).optional().describe("report: the stacks the chest held."),
    by: z.string().trim().min(1).max(64).optional().describe("report: the bot that saw the chest."),
    observed_at: z.iso.datetime().optional().describe("report: when the chest was seen, ISO 8601 UTC."),
  })
  .superRefine((input, context) => {
    // Every field an operation reads is required by it, and no other operation's field is allowed.
    for (const field of FIELDS[input.operation]) {
      if (input[field as keyof typeof input] === undefined) {
        context.addIssue({ code: "custom", path: [field], message: `${field} is required for ${input.operation}` });
      }
    }
    for (const field of ALL_FIELDS) {
      if (FIELDS[input.operation].includes(field) || OPTIONAL_FIELDS[input.operation].includes(field)) continue;
      if (input[field as keyof typeof input] !== undefined) {
        context.addIssue({ code: "custom", path: [field], message: `${field} is not a ${input.operation} field` });
      }
    }
    // A grant names each item once: the store keeps one row per item (chest-grants.ts refuses a repeat by throwing).
    if (input.operation === "grant" && input.items !== undefined) {
      const names = input.items.map((item) => item.item_name);
      if (new Set(names).size !== names.length) context.addIssue({ code: "custom", path: ["items"], message: "items: each item is named once" });
      const max = MAX_ITEMS[input.kind ?? "take"];
      if (names.length > max) context.addIssue({ code: "custom", path: ["items"], message: `items: at most ${max} for ${input.kind}` });
      const most = MAX_COUNT[input.kind ?? "take"];
      if (input.items.some((item) => item.count > most)) context.addIssue({ code: "custom", path: ["items"], message: `items: at most ${most} each for ${input.kind}` });
    }
  });

export type ChestAccessInput = z.input<typeof chestAccessInputSchema>;

export type ChestAccessRequest =
  | { readonly operation: "grant"; readonly owner: string; readonly kind: "take" | "put"; readonly items: readonly { readonly itemName: string; readonly count: number }[]; readonly minutes: number }
  | { readonly operation: "revoke"; readonly owner: string; readonly kind?: "take" | "put" }
  | {
    readonly operation: "report";
    readonly dimension: string;
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly blockName: string;
    readonly slotCount: number;
    readonly contents: readonly ContainerContent[];
    readonly by: string;
    readonly observedAt: string;
  };

/** Parse one chest_access call: the flat input, each operation's fields checked, the time in ms-precision ISO UTC. */
export function parseChestAccessRequest(input: unknown): ChestAccessRequest {
  const parsed = chestAccessInputSchema.parse(input);
  if (parsed.operation === "grant") {
    return {
      operation: "grant",
      owner: parsed.owner!,
      kind: parsed.kind!,
      items: parsed.items!.map((item) => ({ itemName: item.item_name, count: item.count })),
      minutes: parsed.minutes!,
    };
  }
  if (parsed.operation === "revoke") return { operation: "revoke", owner: parsed.owner!, ...(parsed.kind !== undefined && { kind: parsed.kind }) };
  return {
    operation: "report",
    dimension: parsed.dimension!,
    x: parsed.x!,
    y: parsed.y!,
    z: parsed.z!,
    blockName: parsed.block_name!,
    slotCount: parsed.slot_count!,
    contents: parsed.contents!,
    by: parsed.by!,
    observedAt: new Date(parsed.observed_at!).toISOString(),
  };
}

const itemEvidence = z.strictObject({ itemName: z.string(), count: z.number().int() });
const cellSchema = z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() });

export const chestAccessResultSchema = actionResultSchema({
  operation: z.enum(OPERATIONS),
  owner: z.string().nullable(),
  items: z.array(itemEvidence),
  expiresAt: z.string().nullable(),
  stored: z.array(cellSchema),
  keptNewer: z.array(cellSchema),
});

export type ChestAccessResult = z.output<typeof chestAccessResultSchema>;

export const chestAccessAnnotations = {
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} satisfies ToolAnnotations;

/** An owner's name as a result text shows it: quoted, cut to a sign line's length, so no name breaks the text. */
export const quotedName = (name: string): string => JSON.stringify(name.slice(0, SIGN_LINE_MAX));

export const chestAccessOutcomes = {
  /** A report refused: the chest is another owner's. */
  notOwnersChest: (position: { x: number; y: number; z: number }, owner: string) =>
    `the chest at ${position.x} ${position.y} ${position.z} is ${quotedName(owner)}'s: only its owner can report it`,
  /** A report refused: no claim of the bot's holds the chest, and the bot did not place it. */
  notHeld: (position: { x: number; y: number; z: number }) =>
    `no claim of yours holds the chest at ${position.x} ${position.y} ${position.z} and you did not place it: nothing reported`,
  /** The MCP call refused: the client did not declare the capability. */
  noCapability: `[CHEST_GRANTS_UNSUPPORTED] ${CHEST_ACCESS} is served only to a client that declares the ${CHEST_GRANTS_CAPABILITY} capability.`,
} as const;
