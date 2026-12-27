// Ends the runtime process after its Minecraft connection was lost: a bounded close, the report, then exit.
/** How long a runtime whose Minecraft connection was lost may take to close before it reports anyway. */
export const LOST_CLOSE_BOUND_MS = 5_000;
/** How long after its report the process waits for the supervisor's kill before it exits 1 itself. */
export const LOST_EXIT_WAIT_MS = 5_000;

/**
 * Closes a runtime whose Minecraft connection was lost, then calls `report` exactly once: when the close settles, or at
 * the bound when it does not. A close that fails is logged through `log`; it does not stop the report. `end` runs once,
 * {@link LOST_EXIT_WAIT_MS} after the report: the supervisor kills the process first, so the report is never cut short.
 */
export function endLostRuntime(
  close: () => Promise<void>,
  report: () => void,
  end: () => void,
  log: (line: string) => void,
): void {
  let reported = false;
  const reportOnce = () => {
    if (reported) return;
    reported = true;
    clearTimeout(bound);
    report();
    setTimeout(end, LOST_EXIT_WAIT_MS);
  };
  const bound = setTimeout(reportOnce, LOST_CLOSE_BOUND_MS);

  let closing: Promise<void>;
  try {
    closing = close();
  } catch (cause) {
    closing = Promise.reject(cause);
  }
  closing.then(reportOnce, (cause: unknown) => {
    const reason = cause instanceof Error ? cause.message : String(cause);
    log(`[mine-ai-mcp] closing the lost runtime failed: ${reason}\n`);
    reportOnce();
  });
}
