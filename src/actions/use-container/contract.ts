import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ActionOutput } from "../action.js";
import { BLOCK_USE_REACH } from "../block-in-sight.js";
import { SIGN_LINE_MAX } from "../place-sign/contract.js";
import { registryNameSchema } from "../registry-name.js";

export const USE_CONTAINER = "use_container" as const;
export const USE_CONTAINER_DESCRIPTION =
  "Inspect, deposit or withdraw multiple item quantities, or compact and order every item in one location-owned storage container. Verifies the observed result and records the complete slot layout for later SQL queries.";

const requestedItemInputSchema = z.strictObject({
  item_name: registryNameSchema.describe("Exact Minecraft registry item name."),
  count: z.number().int().positive().safe().describe("Requested item quantity."),
});

export const useContainerInputSchema = z
  .strictObject({
    operation: z
      .enum(["inspect", "deposit", "withdraw", "organize"])
      .default("inspect")
      .describe("Inspect, transfer item quantities, or compact and order the container contents."),
    x: z.number().int().safe().describe("Container block X coordinate."),
    y: z.number().int().safe().describe("Container block Y coordinate."),
    z: z.number().int().safe().describe("Container block Z coordinate."),
    items: z.array(requestedItemInputSchema).min(1).optional().describe("Item quantities to deposit or withdraw."),
    item_order: z
      .array(registryNameSchema)
      .optional()
      .describe("Every distinct item in the container, once, in the desired packed order."),
  })
  .superRefine((value, context) => {
    if (value.operation === "inspect") {
      if (value.items !== undefined) {
        context.addIssue({ code: "custom", path: ["items"], message: "Inspect does not accept items." });
      }
      if (value.item_order !== undefined) {
        context.addIssue({ code: "custom", path: ["item_order"], message: "Inspect does not accept item_order." });
      }
      return;
    }

    if (value.operation === "organize") {
      if (value.items !== undefined) {
        context.addIssue({ code: "custom", path: ["items"], message: "Organize accepts item_order, not items." });
      }
      if (value.item_order === undefined) {
        context.addIssue({ code: "custom", path: ["item_order"], message: "Organize requires item_order." });
      } else if (new Set(value.item_order).size !== value.item_order.length) {
        context.addIssue({ code: "custom", path: ["item_order"], message: "Organize requires each item once." });
      }
      return;
    }

    if (value.items === undefined) {
      context.addIssue({ code: "custom", path: ["items"], message: `${value.operation} requires items.` });
    } else {
      const totals = new Map<string, number>();
      for (const item of value.items) {
        const total = (totals.get(item.item_name) ?? 0) + item.count;
        if (!Number.isSafeInteger(total)) {
          context.addIssue({
            code: "custom",
            path: ["items"],
            message: "Combined item counts must remain safe integers.",
          });
          break;
        }
        totals.set(item.item_name, total);
      }
    }
    if (value.item_order !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["item_order"],
        message: `${value.operation} accepts items, not item_order.`,
      });
    }
  });

interface ContainerPositionRequest {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface RequestedContainerItem {
  readonly itemName: string;
  readonly count: number;
}

export type UseContainerRequest =
  | (ContainerPositionRequest & { readonly operation: "inspect" })
  | (ContainerPositionRequest & {
      readonly operation: "deposit" | "withdraw";
      readonly items: readonly RequestedContainerItem[];
    })
  | (ContainerPositionRequest & {
      readonly operation: "organize";
      readonly itemOrder: readonly string[];
    });

export function parseUseContainerRequest(input: unknown): UseContainerRequest {
  const value = useContainerInputSchema.parse(input ?? {});
  const position = { x: value.x, y: value.y, z: value.z };
  if (value.operation === "inspect") return { operation: "inspect", ...position };
  if (value.operation === "organize") {
    return {
      operation: "organize",
      itemOrder: value.item_order!,
      ...position,
    };
  }

  const combined = new Map<string, number>();
  for (const item of value.items!) {
    combined.set(item.item_name, (combined.get(item.item_name) ?? 0) + item.count);
  }
  return {
    operation: value.operation,
    items: [...combined].map(([itemName, count]) => ({ itemName, count })),
    ...position,
  };
}

const containerPositionSchema = z.strictObject({
  dimension: z.string(),
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
});

const requestedItemSchema = z.strictObject({
  item: z.string(),
  requested: z.number().int().positive(),
});

export const containerContentSchema = z.strictObject({
  slot: z.number().int().nonnegative(),
  item: z.string(),
  count: z.number().int().positive(),
});

const inspectTargetSchema = containerPositionSchema.extend({ operation: z.literal("inspect") });
const transferTargetSchema = containerPositionSchema.extend({
  operation: z.enum(["deposit", "withdraw"]),
  items: z.array(requestedItemSchema).min(1),
});
const organizeTargetSchema = containerPositionSchema.extend({
  operation: z.literal("organize"),
  itemOrder: z.array(z.string()),
});

export const containerTargetSchema = z.discriminatedUnion("operation", [
  inspectTargetSchema,
  transferTargetSchema,
  organizeTargetSchema,
]);

const containerObservationEvidenceShape = {
  blockName: z.string(),
  slotCount: z.number().int().nonnegative(),
  contents: z.array(containerContentSchema),
  observedAt: z.string(),
};

export const containerTransferResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("succeeded"),
    item: z.string(),
    requested: z.number().int().positive(),
    transferred: z.number().int().positive(),
  }),
  z.strictObject({
    status: z.literal("partial"),
    item: z.string(),
    requested: z.number().int().positive(),
    transferred: z.number().int().positive(),
    error: z.string(),
  }),
  z.strictObject({
    status: z.literal("failed"),
    item: z.string(),
    requested: z.number().int().positive(),
    transferred: z.literal(0),
    error: z.string(),
  }),
]);

const inspectEvidenceSchema = inspectTargetSchema.extend(containerObservationEvidenceShape);
const transferEvidenceSchema = transferTargetSchema.extend({
  ...containerObservationEvidenceShape,
  transfers: z.array(containerTransferResultSchema).min(1),
});
const organizeEvidenceSchema = organizeTargetSchema.extend({
  ...containerObservationEvidenceShape,
  plannedContents: z.array(containerContentSchema),
  matchedSlots: z.number().int().nonnegative(),
  contentsPreserved: z.boolean(),
  playerInventoryPreserved: z.boolean(),
  cursorEmpty: z.boolean(),
});

export const containerUseEvidenceSchema = z.discriminatedUnion("operation", [
  inspectEvidenceSchema,
  transferEvidenceSchema,
  organizeEvidenceSchema,
]);

export type ContainerTarget = z.output<typeof containerTargetSchema>;
export type ContainerTransferResult = z.output<typeof containerTransferResultSchema>;
export type ContainerUseEvidence = z.output<typeof containerUseEvidenceSchema>;

export const useContainerResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("succeeded"), container: containerUseEvidenceSchema }),
  z.strictObject({ status: z.literal("partial"), error: z.string(), container: containerUseEvidenceSchema }),
  z.strictObject({
    status: z.literal("failed"),
    error: z.string(),
    target: containerTargetSchema,
    container: containerUseEvidenceSchema.optional(),
    /** On the refusal of a deposit a reflex cut and resumed: what the earlier attempts put in, empty for nothing. */
    alreadyPut: z.array(z.strictObject({ item: z.string(), transferred: z.number().int().positive() })).optional(),
  }),
]);

export type UseContainerResult = z.output<typeof useContainerResultSchema>;
export type UseContainerOutput = ActionOutput<typeof USE_CONTAINER, UseContainerResult>;

export const useContainerAnnotations = {
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} satisfies ToolAnnotations;

function itemList(items: readonly string[]): string {
  return items.join(", ");
}

/** A block or a standing cell, printed as whole numbers in the outcome texts. */
type Coordinates = { readonly x: number; readonly y: number; readonly z: number };

/** One item of a batch as the batch text names it: its count, then its own error in brackets when it did not move everything. */
function batchItemText(result: ContainerTransferResult): string {
  const count = `${result.item} ${result.transferred}/${result.requested}`;
  return result.status === "succeeded" ? count : `${count} (${result.error})`;
}

export const useContainerOutcomes = {
  /** A deposit or organize in another owner's container. The ask that may open it to a deposit is the brain's to offer (`ask_chest` with `op: "put"`, after a store that found no room). */
  notYoursToPut: (block: string, position: { readonly x: number; readonly y: number; readonly z: number }, owner: string) =>
    `the ${block} at ${position.x} ${position.y} ${position.z} is ${JSON.stringify(owner)}'s, not yours: nothing is put in it or sorted; use a chest of your own, or give them the items`,
  /** Another owner's container (spec D2): the owner's name is JSON-quoted; a line that is not a player name ends at "not yours". */
  notYours: (block: string, position: { readonly x: number; readonly y: number; readonly z: number }, owner: string) =>
    `the ${block} at ${position.x} ${position.y} ${position.z} is ${JSON.stringify(owner)}'s, not yours${
      /^\w{3,16}$/.test(owner) ? ": ask them (ask_chest) and wait for their yes" : ""
    }`,
  unknownItems: (items: readonly string[]) =>
    `[UNKNOWN_CONTAINER_ITEMS] Minecraft has no item registry entries named: ${itemList(items)}.`,
  unavailable: (operation: "deposit" | "withdraw", item: string, available: number, requested: number) =>
    `[CONTAINER_${operation === "deposit" ? "DEPOSIT" : "WITHDRAW"}_SHORTAGE] Only ${item} x${available} was available; requested x${requested}.`,
  routeStopped: (reason: string) => `[CONTAINER_UNREACHABLE] Pathfinder could not reach the container: ${reason}.`,
  notInSight: (at: Coordinates, from: Coordinates) =>
    `[CONTAINER_NOT_IN_SIGHT] No place within ${BLOCK_USE_REACH} blocks of the container at ${at.x} ${at.y} ${at.z} that the bot can stand on (a doorway does not count) has a clear line to one of its faces: a wall, a closed door or another block covers them (the bot stands at ${from.x} ${from.y} ${from.z}). Walk to it through a door, dig a block beside it, or use another container.`,
  sightWalkFailed: (at: Coordinates, from: Coordinates, route: string) =>
    `[CONTAINER_NOT_IN_SIGHT] A place that sees the container at ${at.x} ${at.y} ${at.z} exists, but the walk there, from ${from.x} ${from.y} ${from.z}, ended without sight: ${route}. Try again, open the way, or use another container.`,
  blockUnloaded: "[CONTAINER_BLOCK_UNLOADED] The target block was not loaded after navigation; stored memory was retained.",
  unsupportedBlock: (blockName: string) =>
    `[CONTAINER_NOT_PRESENT] The loaded target block is ${blockName}, not a supported location-owned container.`,
  openFailed: (cause: unknown) =>
    `[CONTAINER_OPEN_FAILED] Mineflayer could not open the observed container: ${cause instanceof Error ? cause.message : String(cause)}`,
  transferFailed: (operation: "deposit" | "withdraw", cause: unknown) =>
    `[CONTAINER_TRANSFER_FAILED] Could not ${operation}: ${cause instanceof Error ? cause.message : String(cause)}`,
  transferIncomplete: (operation: "deposit" | "withdraw", transferred: number, requested: number) =>
    `[CONTAINER_TRANSFER_INCOMPLETE] Observed ${operation} transfer ${transferred}/${requested}.`,
  /** `got` lists the items ("64 bread, 3 torch"), or "nothing"; `listsOpening`: the result's contents are those read before the close. */
  windowClosed: (got: string, listsOpening: boolean) =>
    `[CONTAINER_WINDOW_CLOSED] the server closed the chest window during the withdraw: you got ${got}. ${
      listsOpening ? "The contents listed are from when it opened: look" : "Look"
    } at the chest again before taking more.`,
  /** `put` lists the items the deposit put in before the close, or "nothing"; `listsOpening` as for a withdraw. */
  windowClosedOnDeposit: (put: string, listsOpening: boolean) =>
    `[CONTAINER_WINDOW_CLOSED] the server closed the chest window during the deposit: you had put in ${put}. ${
      listsOpening ? "The contents listed are from when it opened: look" : "Look"
    } at the chest again (it may be gone) before putting more.`,
  /** `allowed` is what the grant let this attempt take of `item` (0: the grant does not name it). */
  overGrant: (taken: number, item: string, allowed: number, owner: string, why: string) => {
    const name = JSON.stringify(owner.slice(0, SIGN_LINE_MAX));
    const beyond = allowed > 0 ? `more than the ${allowed} ${name} let you take` : `which ${name} did not let you take`;
    return `[CONTAINER_OVER_GRANT] you got ${taken} ${item}, ${beyond}: ${why}. That grant is used up.`;
  },
  overGrantBecause: {
    serverClosedWithStack: "the window closed while a stack was in your hand, and the server gave it to you",
    noRoomToPutBack: "the chest had no room to take the rest back, so it went to your inventory when the window closed",
    inventoryGain: "that is what your inventory gained during the withdraw",
  },
  /** A deposit that left the bag with more than the put grant allowed (the chest's slot changed under a click). */
  overPut: (put: number, item: string, allowed: number, owner: string) =>
    `[CONTAINER_OVER_GRANT] you put ${put} ${item} in, more than the ${allowed} ${JSON.stringify(owner.slice(0, SIGN_LINE_MAX))} let you put: that is what your inventory gave up during the deposit. That grant is used up.`,
  /** No resend of the inventory after a close: the server's, or the bot's own with a stack in hand. */
  countUnknown: (closedByServer: boolean, operation: "deposit" | "withdraw") =>
    `[CONTAINER_COUNT_UNCONFIRMED] ${
      closedByServer
        ? `the server closed the chest window during the ${operation} and did not resend your inventory`
        : "the chest window was closed with a stack in your hand and the server did not resend your inventory"
    }: ${
      operation === "deposit"
        ? "how much you put in is unknown. Check what you carry before putting more."
        : "how much you got is unknown. Check what you carry before taking more."
    }`,
  unansweredClick:
    "[CONTAINER_COUNT_UNCONFIRMED] the server did not answer the last click, so what moved may differ from these counts: check what you carry before moving more.",
  /** Added to a later attempt's refusal: what the attempts before it got or put in (`moved` lists the items). */
  alreadyMoved: (operation: "deposit" | "withdraw", moved: string) =>
    operation === "deposit" ? `Before this stop the deposit had already put in ${moved}.` : `Before this stop the withdraw had already got you ${moved}.`,
  /**
   * The refusal of a deposit a reflex cut and the runtime resumed; `leaveUsed`: the cut attempt's reserve from a put grant
   * stays spent. The brain reads the code as the body being taken (`brain/src/skills/step-outcome.ts`).
   */
  putCut: (refusal: string, leaveUsed: boolean) =>
    `[CONTAINER_PUT_CUT] a reflex cut in on this deposit${leaveUsed ? ", and the leave it had set aside stays used" : ""}: ${refusal}`,
  /** Each item's count; an item that did not move everything carries its own error in brackets. */
  batchIncomplete: (items: readonly ContainerTransferResult[]) =>
    `[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: ${items.map(batchItemText).join(", ")}.`,
  itemWorn: (item: string, slot: string) =>
    `[CONTAINER_ITEM_WORN] ${item} is worn in the ${slot} slot, and a worn item is never stored: leave it out of this call.`,
  compactionFailed: (cause: unknown) =>
    `[CONTAINER_COMPACTION_FAILED] Mineflayer could not compact the remaining container stacks after withdrawal: ${cause instanceof Error ? cause.message : String(cause)}`,
  itemOrderMismatch: (observed: readonly string[], requested: readonly string[]) =>
    "[CONTAINER_ITEM_ORDER_MISMATCH] Organize requires every distinct observed item exactly once. " +
    `Observed ${JSON.stringify(observed)}; requested ${JSON.stringify(requested)}.`,
  organizeFailed: (cause: unknown) =>
    `[CONTAINER_ORGANIZE_FAILED] Mineflayer could not move a container stack: ${cause instanceof Error ? cause.message : String(cause)}`,
  organizeIncomplete: (
    matched: number,
    planned: number,
    contentsPreserved: boolean,
    playerInventoryPreserved: boolean,
    cursorEmpty: boolean,
  ) =>
    `[CONTAINER_ORGANIZE_INCOMPLETE] Observed ${matched}/${planned} planned occupied slots; ` +
    `container contents preserved=${contentsPreserved}, player inventory preserved=${playerInventoryPreserved}, cursor empty=${cursorEmpty}.`,
} as const;
