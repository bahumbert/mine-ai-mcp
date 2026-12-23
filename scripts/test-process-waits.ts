// Bounded waits of the tests that run real processes: a pid gone, a file written.
import { readFileSync } from "node:fs";

/** Whether no live process has this pid (a zombie or a vanished one is gone). */
export function processGone(pid: number): boolean {
  try {
    return /\) Z /u.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

/** Polls a real process's or file's state; false when it does not come within the bound. */
export async function until(state: () => boolean, boundMs: number): Promise<boolean> {
  const stopAt = performance.now() + boundMs;
  while (!state()) {
    if (performance.now() > stopAt) return false;
    // real wait: a bounded poll of real child processes and their files; a fake clock cannot see them
    await Bun.sleep(20);
  }
  return true;
}
