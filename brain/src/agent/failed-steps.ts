// The steps that failed lately for any objective, kept for the work tier, which refuses a second repeat.
import { FAILED_STEP_MINUTES, MOVED_BLOCKS, type EarlierFailure, type Objective } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { bedtimeActive } from "./situations.ts";
import { carriedOf } from "./work.ts";

/** How many failed steps are kept (live 2026-10-10). */
const FAILED_STEP_MEMORY = 8;

/** One failure: when it happened, and in which bed window (null: the clock was unknown). */
interface Failure { readonly at: number; readonly bedtime: boolean | null }

export class FailedSteps {
  /** Steps that failed lately, whatever the objective, newest last: shown to the work tier, which refuses a second repeat. */
  private readonly failedSteps: { readonly objective: Objective; readonly step: string; readonly key: string; readonly detail: string; readonly at: number; readonly failures: readonly Failure[]; readonly carried: string | null; readonly position: Position | null }[] = [];

  /**
   * A failed step, kept {@link FAILED_STEP_MINUTES} minutes (the latest of each step, with when it failed; at most {@link FAILED_STEP_MEMORY}).
   * `bedtime`: the bed window it failed in (null: unknown). A failure in the other window starts a fresh count.
   */
  remember(objective: Objective, step: string, key: string, detail: string, carried: string | null, position: Position | null, bedtime: boolean | null): void {
    const now = monotonicNow();
    const before = this.failedSteps.find((failure) => failure.key === key)?.failures ?? [];
    const kept = this.failedSteps.filter((failure) => failure.key !== key);
    const sameWindow = before.filter((failure) => failure.bedtime === null || bedtime === null || failure.bedtime === bedtime);
    kept.push({ objective, step, key, detail, at: now, failures: [...sameWindow.filter((failure) => now - failure.at <= FAILED_STEP_MINUTES * 60_000), { at: now, bedtime }], carried, position });
    this.failedSteps.splice(0, this.failedSteps.length, ...kept.slice(-FAILED_STEP_MEMORY));
  }

  /**
   * The steps that failed lately for any objective, this one included, most recent first. `count` counts the failures in
   * the bed window `snapshot` is in (a failure of the other window is not counted). `changed`: the inventory or the place
   * in `snapshot` differs from the state after the step's last failure, or the bed window differs from the window of that
   * failure (unknown state: not changed).
   */
  earlier(snapshot: BotSnapshot): EarlierFailure[] {
    const carried = carriedOf(snapshot);
    const now = monotonicNow();
    const bedtime = bedtimeActive(snapshot);
    return this.failedSteps
      .filter((failure) => now - failure.at <= FAILED_STEP_MINUTES * 60_000)
      .reverse()
      .map(({ step, key, detail, objective, at, failures, carried: after, position }) => {
        const lastWindow = failures.at(-1)?.bedtime ?? null;
        return {
          step, key, detail, objective: objective.text, minutesAgo: Math.max(1, Math.round((now - at) / 60_000)),
          count: failures.filter((failed) => now - failed.at <= FAILED_STEP_MINUTES * 60_000 && (failed.bedtime === null || failed.bedtime === bedtime)).length,
          changed: (after !== null && after !== carried) || (position !== null && snapshot.position !== null && Math.hypot(position.x - snapshot.position.x, position.y - snapshot.position.y, position.z - snapshot.position.z) >= MOVED_BLOCKS)
            || (lastWindow !== null && lastWindow !== bedtime),
        };
      });
  }
}
