// Ends the runtime process after its Minecraft connection was lost: a bounded close, then exit.
/** How long a runtime whose Minecraft connection was lost may take to close before its process ends anyway. */
export const LOST_CLOSE_BOUND_MS = 5_000;

/**
 * Closes a runtime whose Minecraft connection was lost, then calls `end` exactly once: when the close settles, or at the
 * bound when it does not. A close that fails is logged through `log`; it does not keep the process up.
 */
export function endLostRuntime(close: () => Promise<void>, end: () => void, log: (line: string) => void): void {
  let ended = false;
  const endOnce = () => {
    if (ended) return;
    ended = true;
    clearTimeout(bound);
    end();
  };
  const bound = setTimeout(endOnce, LOST_CLOSE_BOUND_MS);

  let closing: Promise<void>;
  try {
    closing = close();
  } catch (cause) {
    closing = Promise.reject(cause);
  }
  closing.then(endOnce, (cause: unknown) => {
    const reason = cause instanceof Error ? cause.message : String(cause);
    log(`[mine-ai-mcp] closing the lost runtime failed: ${reason}\n`);
    endOnce();
  });
}
