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

/**
 * Save an observation, retaining attribution only for an identical observation. The sign is checked on this call (a
 * bad sign is logged by the guard); the write itself is posted and its failure is logged when it comes.
 */
function writeSign(data: SqlBotData, sign: SignObservation, placer: string | null): void {
  const guard = signWriteGuard(data);
  let args: SignWriteArgs;
  try {
    args = {
      key: signKey(sign.dimension, sign.position),
      sign,
      frontJson: signLinesJson(sign.front),
      backJson: signLinesJson(sign.back),
      placer,
      observedAt: new Date().toISOString(),
    };
  } catch (error) {
    // Only a refused sign is logged here; a success must not reset the guard, which only a settled store write does.
    guard(() => { throw error; });
    return;
  }
  settleObservedWrite(guard, data.run(writeSignOp, args));
}

/** Record a sign this bot placed. */
export function recordOwnSign(data: SqlBotData, botId: string, sign: SignObservation): void {
  writeSign(data, sign, botId);
}

/** Record a sign seen in the world, without inferring a placer. */
export function observeSign(data: SqlBotData, sign: SignObservation): void {
  writeSign(data, sign, null);
}

/** Forget a sign that is no longer present. */
export function forgetSign(data: SqlBotData, dimension: string, position: SignPosition): void {
  settleObservedWrite(signWriteGuard(data), data.run(forgetSignOp, { key: signKey(dimension, position) }));
}
