export type ObservedWriteGuard = (write: () => void) => void;

/**
 * Runs a write whose failure must not escape a game listener (a locked or full database, a store closed at shutdown):
 * the event is lost, the host keeps running. Each distinct failure is written to stderr once per source as
 * `[<source>] <message>`; a success lets the same message be written again. One guard per observer per bot, so
 * twenty bots share no state.
 */
export function guardObservedWrite(source: string): ObservedWriteGuard {
  let lastMessage: string | null = null;
  return (write) => {
    try {
      write();
      lastMessage = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastMessage) process.stderr.write(`[${source}] ${message}\n`);
      lastMessage = message;
    }
  };
}

const storeGuards = new WeakMap<object, Map<string, ObservedWriteGuard>>();

/** The guard of one source on one store, made on first use: the store's calls share it, other stores keep their own. */
export function observedWriteGuardOf(store: object, source: string): ObservedWriteGuard {
  let bySource = storeGuards.get(store);
  if (!bySource) storeGuards.set(store, (bySource = new Map()));
  let guard = bySource.get(source);
  if (!guard) bySource.set(source, (guard = guardObservedWrite(source)));
  return guard;
}

/**
 * Logs the failure of a store write that has not settled yet, through the guard: once per message, and only the
 * settled write resets it (a success). The write is never awaited: its failure never reaches the caller.
 */
export function settleObservedWrite(guard: ObservedWriteGuard, pending: Promise<unknown>): void {
  void pending.then(() => guard(() => {}), (error: unknown) => guard(() => { throw error; }));
}
