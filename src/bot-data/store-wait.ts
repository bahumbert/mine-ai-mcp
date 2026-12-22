// Waits on a store answer for an action, cut by the action's signal; a cut write says it may have committed.
import { raceSignal } from "../utils/race-signal.js";

/** `read`: an answer the action needs to go on. `write`: a change that may commit after the action has been cut. */
export type StoreWaitKind = "read" | "write";

/**
 * A write whose action was cut before the store answered. The store still runs the queued call and drops its answer,
 * so the change may be committed: the action says so, and a sent-again call sees the change.
 */
export class StoreWriteCut extends Error {
  constructor(readonly reason: unknown) {
    super("The store write was cut before it answered.");
    this.name = "StoreWriteCut";
  }
}

/**
 * A store call an action waits on, cut by the action's signal: it rejects at once with the signal's reason (a read) or
 * with `StoreWriteCut` (a write). A late answer or failure of the cut call is nobody's and is swallowed (`raceSignal`).
 */
export async function waitForStore<T>(store: Promise<T>, signal: AbortSignal | undefined, kind: StoreWaitKind): Promise<T> {
  try {
    return await raceSignal(store, signal);
  } catch (cause) {
    if (kind === "write" && signal?.aborted) throw new StoreWriteCut(signal.reason);
    throw cause;
  }
}
