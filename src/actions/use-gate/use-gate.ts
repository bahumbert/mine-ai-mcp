/**
 * `use_gate`: open or shut one fence gate, and say the state the server's block update gave (plan 2026-12-14-animal-farm-pen, task a5).
 *
 * A use toggles, it never asks for a state (contract check `gate-open-shut`, facts `animal-farm.md` "Pen and gate"): so one packet is
 * sent at most per call, only when the gate reads the other state, and the answer is the next server block change at the cell, whoever
 * caused it. The call never sends a second use to find out.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { centerBodyOnCell, setSneaking, type NavigationRuntime } from "../../navigation/index.js";
import { changeCovers, subscribeServerBlockChanges } from "../../navigation/mineflayer/server-block-changes.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { waitForServerPaced } from "../../world/server-paced.js";
import { tagsOf as blockTagsOf } from "../../world/block-tags.js";
import { observedEyeHeight } from "../../world/block-visibility.js";
import { serverTagsOf } from "../../world/server-tags.js";
import { cellIntersectsPlayerBody, raceSignal } from "../../utils/index.js";
import { defineAction, type ActionContext } from "../action.js";
import {
  GATE_ANSWER_TICKS,
  GATE_REACH,
  USE_GATE,
  USE_GATE_DESCRIPTION,
  parseUseGateRequest,
  useGateAnnotations,
  useGateCheckpointSchema,
  useGateInputSchema,
  useGateOutcomes,
  useGateResultSchema,
  type GateReceipt,
  type UseGateRequest,
  type UseGateResult,
} from "./contract.js";

/** The game's block tag of every wood's gate: no name in code (`CLAUDE.md` rule #0). */
const FENCE_GATES_TAG = "fence_gates";

/** What the cell reads now: a gate with its `open` (null when the block carries none), a block that is no gate, or no loaded block. */
type CellRead = { readonly kind: "gate"; readonly open: boolean | null } | { readonly kind: "block"; readonly name: string } | { readonly kind: "unloaded" };

function readCell(bot: Bot, cell: Vec3): CellRead {
  const block = bot.blockAt(cell);
  if (block === null) return { kind: "unloaded" };
  const tags = serverTagsOf(bot)?.tagsOf("block", block.name) ?? blockTagsOf(block.name, bot.version);
  if (!tags.includes(FENCE_GATES_TAG)) return { kind: "block", name: block.name };
  const open: unknown = block.getProperties().open;
  return { kind: "gate", open: typeof open === "boolean" ? open : null };
}

/** Centres the body on a cell at its height, no path and no dig (navigation's `centerOnCell`); resolves false when it could not. */
export type GateCentring = (cell: Vec3, signal: AbortSignal) => Promise<boolean>;

export interface UseGateOptions {
  /** The centring of a shut from the gate's edge; the default steers the bot's own controls. A test passes its own. */
  readonly centre?: GateCentring;
}

/** The call's own bearings: where the gate is, what was asked, and the state read last (`null` before any read or when unknown). */
interface GateCall {
  readonly bot: Bot;
  readonly request: UseGateRequest;
  readonly cell: Vec3;
  readonly dimension: string;
  lastRead: boolean | null;
  /** True from the moment the use may have gone out: after it, an end is never "nothing was sent". */
  sent: boolean;
  phase: "checking" | "looking" | "sent" | "answered";
}

const receiptOf = (call: GateCall, open: boolean | null, changed = false): GateReceipt => ({ open, changed, position: { x: call.cell.x, y: call.cell.y, z: call.cell.z } });
const failed = (call: GateCall, error: string, open: boolean | null = call.lastRead): UseGateResult => ({ ...receiptOf(call, open), status: "failed", error });
const reasonOf = (signal: AbortSignal | undefined): string =>
  signal?.reason instanceof Error ? signal.reason.message : String(signal?.reason ?? "cancelled");

/** What a running call reports: its phase, and whether the server's answer is the one thing it still owes. */
function progressOf(call: GateCall) {
  const position = { x: call.cell.x, y: call.cell.y, z: call.cell.z };
  return {
    baseline: { position },
    checkpoint: { phase: call.phase, position, asked: call.request.open },
    completion: { kind: "event" as const, observed: call.phase === "answered", owes: "The server's block update at the gate's cell." },
  };
}

/** The eye's distance to the middle of the gate's cell. */
function reachTo(bot: Bot, cell: Vec3): number {
  const eye = bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0);
  return eye.distanceTo(cell.offset(0.5, 0.5, 0.5));
}

/**
 * The refusals and the no-op, read from the cell as it is now: nothing is sent when one applies. The doorway rule is for shutting only,
 * and only the bot's own body counts: the server shuts a gate with an animal in it (facts `animal-farm.md`, 6 of 6).
 */
function beforeSending(call: GateCall): UseGateResult | { readonly done: boolean } | null {
  const { bot, cell, request } = call;
  const read = readCell(bot, cell);
  if (read.kind === "unloaded") return failed(call, useGateOutcomes.notLoaded(cell), null);
  if (read.kind === "block") return failed(call, useGateOutcomes.notAGate(cell, read.name), null);
  call.lastRead = read.open;
  const distance = reachTo(bot, cell);
  if (distance > GATE_REACH) return failed(call, useGateOutcomes.outOfReach(cell, distance));
  if (read.open === request.open) return { done: read.open };
  if (!request.open && cellIntersectsPlayerBody(cell, bot.entity.position)) return failed(call, useGateOutcomes.doorwayOccupied(cell));
  return null;
}

/**
 * The column of the feet when a shut's body only overlaps the gate's cell from its edge (a range-0 walk ends off-centre, by a hundredth of a
 * block); null when no centring is due. The feet in the gate's own column are not moved: the refusal stands. Synchronous: a call with nothing
 * to centre keeps its synchronous path.
 */
function edgeColumn(call: GateCall): Vec3 | null {
  const { bot, cell, request } = call;
  if (request.open) return null;
  const read = readCell(bot, cell);
  if (read.kind !== "gate" || read.open !== true) return null;
  if (!cellIntersectsPlayerBody(cell, bot.entity.position)) return null;
  const feet = bot.entity.position;
  const column = new Vec3(Math.floor(feet.x), cell.y, Math.floor(feet.z));
  if (column.x === cell.x && column.z === cell.z) return null;
  return column;
}

/**
 * Centres the body on the feet's column at the gate's height, then checks the gate again. A centring that could not move the body changes
 * nothing here: `beforeSending` refuses it still.
 */
async function centreOffEdge(call: GateCall, column: Vec3, signal: AbortSignal | undefined, centre: GateCentring): Promise<void> {
  call.lastRead = true;
  call.phase = "looking";
  await centre(column, signal ?? new AbortController().signal);
  signal?.throwIfAborted();
}

/** The result of a gate that was already in the asked state: nothing was sent. */
const alreadyThere = (call: GateCall, open: boolean): UseGateResult => ({ ...receiptOf(call, open), status: "succeeded" });

/** What the gate reads after the server's update, against what was asked and what it read before. */
function afterAnswer(call: GateCall, before: boolean | null): UseGateResult {
  const { bot, cell, request } = call;
  if (bot.game.dimension !== call.dimension) return { ...receiptOf(call, null), status: "partial", error: useGateOutcomes.unknown(cell) };
  const read = readCell(bot, cell);
  if (read.kind !== "gate") return failed(call, read.kind === "block" ? useGateOutcomes.notAGate(cell, read.name) : useGateOutcomes.notLoaded(cell), null);
  call.lastRead = read.open;
  if (read.open === null) return { ...receiptOf(call, null), status: "partial", error: useGateOutcomes.unknown(cell) };
  const receipt = receiptOf(call, read.open, read.open !== before);
  if (read.open === request.open) return { ...receipt, status: "succeeded" };
  return { ...receipt, status: "partial", error: useGateOutcomes.differs(cell, read.open, request.open) };
}

/** Mineflayer's send-only half of `activateBlock` (`inventory.js` `sendBlockUse`, the seam `craft.js` uses): the packet with no look awaited before it. */
type BlockUseSender = { readonly _sendBlockUse: (block: unknown) => void };

/**
 * Everything after the checks: look, then in one synchronous step read the cell again, listen for the server's block change at it and
 * send one use, then wait for that change until the world age is 40 ticks past the send. Only a change that comes after the packet
 * counts (any: another actor's toggle, a replaced block or a repeated chunk too); no await sits between the last read and the write,
 * so a cancel or a change under the look never sends a toggle that undoes it.
 */
async function sendAndAwait(call: GateCall, signal: AbortSignal | undefined, before: boolean | null): Promise<UseGateResult> {
  const { bot, cell } = call;
  let answered = false;
  let unsubscribe = () => {};
  try {
    call.phase = "looking";
    await raceSignal(bot.lookAt(cell.offset(0.5, 0.5, 0.5), false), signal);
    signal?.throwIfAborted();
    const changed = beforeSending(call);
    if (changed !== null) return "done" in changed ? alreadyThere(call, changed.done) : changed;
    setSneaking(bot, false);
    unsubscribe = subscribeServerBlockChanges(bot, (change) => { if (changeCovers(change, cell)) answered = true; });
    call.sent = true;
    call.phase = "sent";
    (bot as unknown as BlockUseSender)._sendBlockUse(bot.blockAt(cell));
    const end = await waitForServerPaced(bot, GATE_ANSWER_TICKS, { signal, until: () => answered });
    if (end === "until") call.phase = "answered";
    return end === "until" ? afterAnswer(call, before) : { ...receiptOf(call, null), status: "partial", error: useGateOutcomes.unknown(cell) };
  } finally {
    unsubscribe();
  }
}

/**
 * Open or shut one fence gate. Returns the receipt (`GateReceipt`): `open` is what the server's update showed, `null` when no update
 * came or the call was cut after the send. An abort returns `cancelled` and never throws.
 */
export async function useGate(bot: Bot, request: UseGateRequest, context: ActionContext, options: UseGateOptions = {}): Promise<UseGateResult> {
  const call: GateCall = { bot, request, cell: new Vec3(request.x, request.y, request.z), dimension: bot.game.dimension, lastRead: null, sent: false, phase: "checking" };
  const centre: GateCentring = options.centre ?? ((cell, signal) => centerBodyOnCell(bot, cell, signal));
  context.observeProgress?.(() => progressOf(call));
  try {
    context.signal?.throwIfAborted();
    const column = edgeColumn(call);
    if (column !== null) await centreOffEdge(call, column, context.signal, centre);
    const refused = beforeSending(call);
    if (refused !== null) return "done" in refused ? alreadyThere(call, refused.done) : refused;
    return await sendAndAwait(call, context.signal, call.lastRead);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (context.signal?.aborted) {
      const reason = reasonOf(context.signal);
      return call.sent
        ? { ...receiptOf(call, null), status: "cancelled", error: useGateOutcomes.unknownCancelled(call.cell, reason) }
        : { ...receiptOf(call, call.lastRead), status: "cancelled", error: reason };
    }
    return call.sent
      ? { ...receiptOf(call, null), status: "partial", error: useGateOutcomes.unknownCancelled(call.cell, message) }
      : failed(call, useGateOutcomes.failed(call.cell, message));
  }
}

/** The receipt as the model reads it. */
export function formatUseGateResult(result: UseGateResult): string {
  if (result.status !== "succeeded") return result.error;
  const state = result.changed ? (result.open ? "opened" : "shut") : result.open ? "already open" : "already shut";
  return useGateOutcomes.done(result.position, state);
}

export function createUseGateAction(bot: Bot, navigation: NavigationRuntime) {
  return defineAction({
    name: USE_GATE,
    description: USE_GATE_DESCRIPTION,
    checkpointSchema: useGateCheckpointSchema,
    inputSchema: useGateInputSchema,
    resultSchema: useGateResultSchema,
    parse: parseUseGateRequest,
    execution: { kind: "task", prepare: (signal) => prepareBotForMovement(bot, navigation, signal) },
    annotations: useGateAnnotations,
    formatResult: formatUseGateResult,
    execute: (request, context) => useGate(bot, request, context),
  });
}
