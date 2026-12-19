/** The `use_gate` tool's contract: input, result, limits and the texts of its answers (plan 2026-12-14-animal-farm-pen, task a5). */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { USE_RAY_REACH } from "../../world/liquid.js";
import { actionResultSchema } from "../action.js";

export const USE_GATE = "use_gate" as const;
export const USE_GATE_DESCRIPTION =
  "Open or shut one fence gate at a cell within 4.5 blocks of your eyes, and report the state the server answered with. A gate already in the asked state is left alone (nothing is sent). A gate is shut whatever animal stands in it; only your own body in its cell stops you shutting it. The reply says the gate's `open` state as read after the server's block update, or `null` with GATE_STATE_UNKNOWN when no update came: read the gate again before using it, and never send the same use twice to find out. To walk to the gate first, use navigate.";

/** Block interaction reach, eye to the centre of the cell (the survival reach `navigation` uses for a doorway, `opened-passages.ts`). */
export const GATE_REACH = USE_RAY_REACH;
/** World ticks the server gets to answer a use, as for every server answer (`code-changes.md`). */
export const GATE_ANSWER_TICKS = 40;

const coordinate = z.number().int();
export const useGateInputSchema = z.strictObject({
  x: coordinate.describe("Absolute X cell of the fence gate."),
  y: coordinate.describe("Absolute Y cell of the fence gate."),
  z: coordinate.describe("Absolute Z cell of the fence gate."),
  open: z.boolean().describe("true leaves the gate open, false leaves it shut."),
});
export type UseGateRequest = z.output<typeof useGateInputSchema>;

/** Parse before taking the body (an unknown key or a fractional cell is refused here). */
export function parseUseGateRequest(input: unknown): UseGateRequest {
  return useGateInputSchema.parse(input);
}

const position = z.strictObject({ x: coordinate, y: coordinate, z: coordinate });
/** What the call knows of the gate: `open` is what was read (`null` when unknown), `changed` is true only when the server's update showed a different state than before the use. */
const receiptShape = { open: z.boolean().nullable(), changed: z.boolean(), position } as const;
export const useGateResultSchema = actionResultSchema(receiptShape);
export type UseGateResult = z.output<typeof useGateResultSchema>;
/** The gate's state as the call read it; stage b's `lead_animals` and the pen mend read this, never a repeated boolean. */
export type GateReceipt = Pick<UseGateResult, "open" | "changed" | "position">;

/** What a running call shows: how far it got. `sent` is the moment a second look at the gate, not a second use, is the only safe next step. */
export const useGateCheckpointSchema = z.strictObject({
  phase: z.enum(["checking", "looking", "sent", "answered"]),
  position,
  asked: z.boolean(),
});

export const useGateAnnotations = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} satisfies ToolAnnotations;

type Cell = { readonly x: number; readonly y: number; readonly z: number };
const at = ({ x, y, z }: Cell) => `${x} ${y} ${z}`;

export const useGateOutcomes = {
  notAGate: (cell: Cell, block: string) => `[GATE_NOT_A_GATE] the block at ${at(cell)} is ${block}, not a fence gate`,
  notLoaded: (cell: Cell) => `[GATE_NOT_LOADED] the cell at ${at(cell)} is not loaded; move closer and try again`,
  outOfReach: (cell: Cell, distance: number) =>
    `[GATE_OUT_OF_REACH] the gate at ${at(cell)} is ${distance.toFixed(1)} blocks away; within ${GATE_REACH} is needed`,
  doorwayOccupied: (cell: Cell) => `[GATE_DOORWAY_OCCUPIED] you stand in the gate at ${at(cell)}; step out of its cell first`,
  unknown: (cell: Cell) => `[GATE_STATE_UNKNOWN] the gate at ${at(cell)} did not answer; read it again before using it`,
  unknownCancelled: (cell: Cell, reason: string) =>
    `[GATE_STATE_UNKNOWN] ${reason}; the gate at ${at(cell)} did not answer before then: read it again before using it`,
  differs: (cell: Cell, now: boolean, asked: boolean) =>
    `[GATE_STATE_DIFFERS] the server's update left the gate at ${at(cell)} ${now ? "open" : "shut"}, not ${asked ? "open" : "shut"} as asked; read it again before using it`,
  failed: (cell: Cell, cause: string) => `[GATE_FAILED] ${cause}; read the gate at ${at(cell)} before trying again`,
  done: (cell: Cell, state: "opened" | "shut" | "already open" | "already shut") => `gate at ${at(cell)} ${state}`,
} as const;
