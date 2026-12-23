/**
 * `use_gate`: open or shut one fence gate, and say the state the server's block update gave (plan 2026-12-14-animal-farm-pen, task a5).
 *
 * A use toggles, it never asks for a state (contract check `gate-open-shut`, facts `animal-farm.md` "Pen and gate"): so one packet is
 * sent at most per call, only when the gate reads the other state, and the answer is the next server block change at the cell, whoever
 * caused it. The call never sends a second use to find out, and none while an earlier use of the gate, whoever sent it, is still
 * unanswered (`NavigationRuntime.awaitsUse`): it holds, and checks the gate again when that use is answered or past.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { centerBodyOnCell, setSneaking, type NavigationRuntime } from "../../navigation/index.js";
import { changeCovers, subscribeServerBlockChanges } from "../../navigation/mineflayer/server-block-changes.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { waitForServerPaced } from "../../world/server-paced.js";
import { serverPacedWallMs, serverTickDeadline, type ServerTickDeadline } from "../../world/world-age.js";
import { monotonicNow } from "../../utils/monotonic-clock.js";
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

/**
 * What the navigation knows of gate uses: one still unanswered (`awaitsUse`), the answered ones to drop before a new use (`settle`), and where the
 * call's own unanswered use goes (`keepLeftOpen`). Each does nothing by default.
 */
export type GateUses = Partial<Pick<NavigationRuntime, "awaitsUse" | "settle" | "keepLeftOpen">>;

export interface UseGateOptions extends GateUses {
  /** The centring of a shut from the gate's edge; the default steers the bot's own controls. A test passes its own. */
  readonly centre?: GateCentring;
}

/** The call's own bearings: where the gate is, what was asked, and the state read last (`null` before any read or when unknown). */
interface GateCall {
  readonly bot: Bot;
  readonly request: UseGateRequest;
  readonly cell: Vec3;
  readonly dimension: string;
  readonly uses: Required<GateUses>;
  lastRead: boolean | null;
  /** True from the moment the use may have gone out: after it, an end is never "nothing was sent". */
  sent: boolean;
  phase: "checking" | "looking" | "sent" | "answered";
  /** What the gate read before the call first held for an unanswered use; absent when it never held. */
  heldFrom?: boolean | null;
  /** The one bound of all the call's holds, from the first of them. */
  holdBound?: ServerTickDeadline;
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

/** The result of a gate that reads the asked state with no use of this call: `changed` when it read otherwise before a hold. */
const alreadyThere = (call: GateCall, open: boolean): UseGateResult =>
  ({ ...receiptOf(call, open, call.heldFrom !== undefined && call.heldFrom !== open), status: "succeeded" });

/** The end of a call that cannot tell what the gate is or will be. */
const stateUnknown = (call: GateCall): UseGateResult => ({ ...receiptOf(call, null), status: "partial", error: useGateOutcomes.unknown(call.cell) });

/**
 * What the cell, read now, calls for: the call's end (a refusal, or the no-op), "hold" while an earlier use of the gate is unanswered (even a gate
 * that reads as asked may still turn), or "send". Synchronous: after a "send" the packet may go with no await in between.
 */
function nextStep(call: GateCall): UseGateResult | "hold" | "send" {
  const refused = beforeSending(call);
  if (refused !== null && !("done" in refused)) return refused;
  if (call.uses.awaitsUse(call.cell)) return "hold";
  return refused === null ? "send" : alreadyThere(call, refused.done);
}

/**
 * Sends nothing and waits on the server's ticks while a use of the gate is unanswered, under one bound for the whole call. True once no use is
 * awaited; false when one still is (the world age stood still) or the bot left the call's dimension. A cancel rejects with its reason.
 */
async function holdForAnswer(call: GateCall, signal: AbortSignal | undefined): Promise<boolean> {
  const { bot, cell } = call;
  if (call.holdBound === undefined) {
    call.heldFrom = call.lastRead;
    call.holdBound = serverTickDeadline(() => bot.time?.age, GATE_ANSWER_TICKS, monotonicNow(), { origin: "packet", wallMs: serverPacedWallMs(GATE_ANSWER_TICKS) });
  }
  const bound = call.holdBound;
  call.phase = "checking";
  const left = () => bot.game.dimension !== call.dimension;
  await waitForServerPaced(bot, GATE_ANSWER_TICKS, { signal, until: () => left() || !call.uses.awaitsUse(cell) || bound.passed(monotonicNow()) });
  return !left() && !call.uses.awaitsUse(cell);
}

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
 * Listens for the server's block change at the cell, sends one use and waits for that change until the world age is 40 ticks past the send.
 * Only a change that comes after the packet counts (any: another actor's toggle, a replaced block or a repeated chunk too). Called right
 * after the last read, with no await in between, so a cancel or a change under the look never sends a toggle that undoes it.
 */
async function sendAndAwait(call: GateCall, signal: AbortSignal | undefined): Promise<UseGateResult> {
  const { bot, cell } = call;
  const before = call.lastRead;
  let answered = false;
  setSneaking(bot, false);
  call.uses.settle(cell);
  const unsubscribe = subscribeServerBlockChanges(bot, (change) => { if (changeCovers(change, cell)) answered = true; });
  try {
    call.sent = true;
    call.phase = "sent";
    (bot as unknown as BlockUseSender)._sendBlockUse(bot.blockAt(cell));
    const end = await waitForServerPaced(bot, GATE_ANSWER_TICKS, { signal, until: () => answered });
    if (end === "until") call.phase = "answered";
    return end === "until" ? afterAnswer(call, before) : stateUnknown(call);
  } finally {
    unsubscribe();
  }
}

/**
 * From the checks to the call's end: centre off the gate's edge when due, check, look, check again and send. A pass that meets an unanswered use
 * holds, then starts over as a fresh call would.
 */
async function checkAndSend(call: GateCall, signal: AbortSignal | undefined, centre: GateCentring): Promise<UseGateResult> {
  for (;;) {
    signal?.throwIfAborted();
    const column = edgeColumn(call);
    if (column !== null) await centreOffEdge(call, column, signal, centre);
    let next = nextStep(call);
    if (next === "send") {
      call.phase = "looking";
      await raceSignal(call.bot.lookAt(call.cell.offset(0.5, 0.5, 0.5), false), signal);
      signal?.throwIfAborted();
      next = nextStep(call);
      if (next === "send") return await sendAndAwait(call, signal);
    }
    if (next !== "hold") return next;
    if (!(await holdForAnswer(call, signal))) return stateUnknown(call);
  }
}

/** The result of a call that threw: a cancel, or a fault. After the send neither can say what the gate is. */
function afterThrow(call: GateCall, signal: AbortSignal | undefined, cause: unknown): UseGateResult {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (signal?.aborted) {
    const reason = reasonOf(signal);
    return call.sent
      ? { ...receiptOf(call, null), status: "cancelled", error: useGateOutcomes.unknownCancelled(call.cell, reason) }
      : { ...receiptOf(call, call.lastRead), status: "cancelled", error: reason };
  }
  return call.sent
    ? { ...receiptOf(call, null), status: "partial", error: useGateOutcomes.unknownCancelled(call.cell, message) }
    : failed(call, useGateOutcomes.failed(call.cell, message));
}

/**
 * The call's own use whose answer never came goes to the navigator, which lets no second use of the gate out while it may still be queued. A shut
 * is owed a close; an opening is not (`owed: false`): the next walk would shut a gate somebody asked to be open. Only in the call's own dimension
 * (`keepLeftOpen` reads the bot's).
 */
function handUnanswered(call: GateCall, result: UseGateResult): void {
  if (!call.sent || result.open !== null || call.bot.game.dimension !== call.dimension) return;
  const gate = { x: call.cell.x, y: call.cell.y, z: call.cell.z };
  call.uses.keepLeftOpen([call.request.open ? { ...gate, unanswered: "opening", owed: false } : { ...gate, unanswered: "closing" }]);
}

/**
 * Open or shut one fence gate. Returns the receipt (`GateReceipt`): `open` is what the server's update showed, `null` when no update
 * came or the call was cut after the send. An abort returns `cancelled` and never throws.
 */
export async function useGate(bot: Bot, request: UseGateRequest, context: ActionContext, options: UseGateOptions = {}): Promise<UseGateResult> {
  const { centre = (cell, signal) => centerBodyOnCell(bot, cell, signal), awaitsUse = () => false, settle = () => {}, keepLeftOpen = () => 0 } = options;
  const uses = { awaitsUse, settle, keepLeftOpen };
  const call: GateCall = { bot, request, cell: new Vec3(request.x, request.y, request.z), dimension: bot.game.dimension, uses, lastRead: null, sent: false, phase: "checking" };
  context.observeProgress?.(() => progressOf(call));
  const result = await checkAndSend(call, context.signal, centre).catch((cause: unknown) => afterThrow(call, context.signal, cause));
  handUnanswered(call, result);
  return result;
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
    execute: (request, context) => useGate(bot, request, context, {
      awaitsUse: (cell) => navigation.awaitsUse(cell),
      settle: (cell) => navigation.settle(cell),
      keepLeftOpen: (gates) => navigation.keepLeftOpen(gates),
    }),
  });
}
