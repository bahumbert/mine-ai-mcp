// Persist sign observations and conservative placement attribution.
import { observedWriteGuardOf, settleObservedWrite, type ObservedWriteGuard } from "./observed-write.js";
import { forgetSignOp, writeSignOp, type SignWriteArgs } from "./operations/places.js";
import type { SqlBotData } from "./sql-bot-data.js";

export interface SignPosition { readonly x: number; readonly y: number; readonly z: number }
export interface SignObservation {
  readonly dimension: string;
  readonly position: SignPosition;
  readonly block: string;
  readonly front: readonly string[];
  readonly back: readonly string[];
}

/** Keep failure suppression independent for each data store. */
function signWriteGuard(data: SqlBotData): ObservedWriteGuard {
  return observedWriteGuardOf(data, "observed-signs");
}

/** Identify a sign's cell in its dimension. */
export function signKey(dimension: string, position: SignPosition): string {
  return `${dimension}|${position.x}|${position.y}|${position.z}`;
}

/** Check and encode the four lines on one side. */
function signLinesJson(lines: readonly string[]): string {
  if (!Array.isArray(lines) || lines.length !== 4 || !Array.from(lines).every((line) => typeof line === "string")) {
    throw new Error("Sign text must contain four strings per side");
  }
  return JSON.stringify(lines);
}

/** What the store's sign writes take of a sign: its key, its checked lines, its placer and the wall time of the sighting. */
export function signWriteArgs(sign: SignObservation, placer: string | null, at: Date): SignWriteArgs {
  return {
    key: signKey(sign.dimension, sign.position),
    sign,
    frontJson: signLinesJson(sign.front),
    backJson: signLinesJson(sign.back),
    placer,
    observedAt: at.toISOString(),
  };
}

const signWrites = new WeakMap<SqlBotData, number>();

/**
 * How many sign writes were posted to this store: `PRAGMA data_version` never moves for them, so a memory of
 * the rows (`SignMemory`) checks this too, to see read_signs and place_sign writes made beside it. The store runs its
 * calls in order, so a read posted after the count moved sees the write.
 */
export function signWriteCount(data: SqlBotData): number {
  return signWrites.get(data) ?? 0;
}

/**
 * Post one sign write, its failures logged per store instead of thrown. `write` checks the sign on this call (a bad sign
 * is logged by the guard and nothing is posted); the write itself is posted and its failure is logged when it comes.
 */
export function guardedSignWrite(data: SqlBotData, write: () => Promise<unknown>): void {
  const guard = signWriteGuard(data);
  let pending: Promise<unknown>;
  try {
    pending = write();
  } catch (error) {
    // Only a refused sign is logged here; a success must not reset the guard, which only a settled store write does.
    guard(() => { throw error; });
    return;
  }
  signWrites.set(data, signWriteCount(data) + 1);
  settleObservedWrite(guard, pending);
}

/** Save an observation, retaining attribution only for an identical observation. */
function writeSign(data: SqlBotData, sign: SignObservation, placer: string | null, at: Date): void {
  guardedSignWrite(data, () => data.run(writeSignOp, signWriteArgs(sign, placer, at)));
}

/** Record a sign this bot placed. */
export function recordOwnSign(data: SqlBotData, botId: string, sign: SignObservation): void {
  writeSign(data, sign, botId, new Date());
}

/** Record a sign seen in the world, without inferring a placer; `at` is the wall time of the sighting. */
export function observeSign(data: SqlBotData, sign: SignObservation, at: Date = new Date()): void {
  writeSign(data, sign, null, at);
}

/** Forget a sign that is no longer present, and the claim it made. */
export function forgetSign(data: SqlBotData, dimension: string, position: SignPosition): void {
  guardedSignWrite(data, () => data.run(forgetSignOp, { key: signKey(dimension, position) }));
}
