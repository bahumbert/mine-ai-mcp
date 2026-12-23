// What the action runner reports: the texts of a refused, stalled or limited request, and the output shapes around them.
import type { ActionOutput, ActionResult, RuntimeFailure } from "../actions/index.js";
import { elapsedSince } from "../utils/index.js";
import { BodyAbort, type ReflexLimitKind } from "./abort.js";
import { changeLineOf, reflexInventoryChange, withReflexChange, type InventoryCounts, type ReceiptResult } from "./reflex-inventory.js";
import { requestSnapshot } from "./request.js";
import type { ProgressPosition, RequestProgress } from "./progress.js";

// ── Reported outcomes ────────────────────────────────────────────────────────

export const outcomes = {
  actionBusy: (activeAction: { action: string; startedAt: string }) =>
    `[ACTION_BUSY] ${activeAction.action} has been running since ${activeAction.startedAt}; no new action started.`,
  invalidArguments: (cause: unknown) => `[INVALID_ARGUMENTS] ${message(cause)}`,
  executionError: message,
  physicsStalled: (action: string, stalledMs: number) =>
    `[RUNTIME_PHYSICS_STALLED] ${action} owned the body for ${Math.round(stalledMs / 1000)} s with no physics tick; it was stopped, physics restarted where it stands, and the body released.`,
  reflexLimit: (reflex: string, limit: Exclude<ReflexLimitKind, "physics_stalled">, elapsedMs: number, elapsedTicks: number | null = null) =>
    `[REFLEX_LIMIT] ${reflex} held the body ${limit === "ceiling" ? `for ${Math.round(elapsedMs / 1000)} s, its limit` : `${Math.round(elapsedMs / 1000)} s without progress`}${elapsedTicks === null ? "" : ` (${elapsedTicks} game ticks)`}; it was stopped and the body released. Look at the surroundings, then start your action again or choose another.`,
  cancelledWithoutTicks: (action: string, reason: string) =>
    `${reason} (${action} did not stop: no physics tick since the cancel; the body was released and the next action may start)`,
} as const;

export function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** A request that never reached the bot: nothing ran, so nothing was spent. */
export function refusal<Name extends string, Result extends ActionResult>(
  action: Name,
  error: string,
): ActionOutput<Name, Result> {
  const result: RuntimeFailure = { kind: "runtime_failure", status: "failed", error };
  return { action, durationMs: 0, result };
}

export function measured<Name extends string, Result extends ActionResult>(
  action: Name,
  startedAtMs: number,
  result: Result | RuntimeFailure,
  interruptions: readonly string[] = [],
): ActionOutput<Name, Result> {
  // `startedAtMs` is a `monotonicNow()` reading: the wall clock steps back under WSL (live 2026-10-07) and a negative
  // duration failed the output schema.
  const output: ActionOutput<Name, Result> = { action, durationMs: elapsedSince(startedAtMs), result };
  return interruptions.length > 0 ? { ...output, interruptions: [...interruptions] } : output;
}

/** Names in the receipt what a reflex changed since `before`: one interruption, and the error unless the result succeeded. */
export function reflexReceipt<Result extends ReceiptResult>(before: InventoryCounts | null, now: InventoryCounts | null, result: Result, interruptions: string[]): Result {
  const change = reflexInventoryChange(before, now);
  if (change === null) return result;
  interruptions.push(change);
  return withReflexChange(result, change);
}

/** A cancel rewrites a thrown attempt's error: the change line its interruptions already carry stays in that error. */
export function keptReflexChange<Result extends ReceiptResult>(result: Result, interruptions: readonly string[] | undefined): Result {
  const change = changeLineOf(interruptions);
  return change === undefined ? result : withReflexChange(result, change);
}

/** The request fields an output is finished from: the admitted request's lifetime and progress, and its snapshot fields. */
type FinishingRequest = Parameters<typeof requestSnapshot>[0] & { readonly lifetime: AbortController; readonly progress: RequestProgress };

/** Finishes an action's output: a cancel's text, its progress and its request snapshot. */
export function finishedOutput<Name extends string, Result extends ActionResult>(
  output: ActionOutput<Name, Result>,
  request: FinishingRequest,
  position: ProgressPosition | null,
  inWater: boolean,
): ActionOutput<Name, Result> {
  const cancellation = request.lifetime.signal.reason;
  // A runner cancel text already names the reason and what happened to the body (review V5): kept.
  const runnerCancel = cancellation instanceof Error && output.result.status === "cancelled" && "error" in output.result
    && (output.result.error ?? "").startsWith(`${cancellation.message} (`);
  if (cancellation instanceof BodyAbort && cancellation.detail.kind === "cancelled" && "kind" in output.result && output.result.kind === "runtime_failure" && !runnerCancel) {
    output = { ...output, result: keptReflexChange({ kind: "runtime_failure", status: "cancelled", error: cancellation.message }, output.interruptions) };
  }
  request.progress.sample(position, false, undefined, inWater);
  const progress = request.progress.finish();
  const snapshot = requestSnapshot(request, { kind: "returned" });
  // A successful executor result confirms its event contract. Current-state
  // conditions still come from the final observation and may have regressed.
  const evidence = snapshot.evidence;
  return { ...output, durationMs: progress.elapsedMs, progress, request: {
    ...snapshot,
    evidence: output.result.status === "succeeded" && evidence?.completion.kind === "event"
      ? { ...evidence, completion: { ...evidence.completion, observed: true } } : evidence,
  } };
}
