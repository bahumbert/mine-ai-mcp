// A bed refused for mobs is tried again once they are gone (plan 2027-01-01-p5-nights Task 3, spec D2).
import type { Position } from "../runtime-client.ts";
import { MAX_RESUMES } from "./flow-basics.ts";

/** The second tries sent this night: one tally for all of its beds. */
export interface RetryTally {
  sent: number;
}

export interface BedRetry {
  /** The bed that was refused: what `bedBlockers` is asked about. */
  readonly bed: Position;
  /**
   * Whether to send `sleep` again, asked with each `bedBlockers` read: true on the first empty list, then only on an
   * empty one that follows a non-empty one. Never on a read with no answer, never past {@link MAX_RESUMES} a night.
   */
  due(blockers: readonly unknown[] | null): boolean;
  /** Counts the try, called as the `sleep` goes out: a due one that never left (a push, a stop) stays due. */
  sent(): void;
}

export function bedRetry(bed: Position, tally: RetryTally): BedRetry {
  // Whether a mob was read since the last try; the first try needs none.
  let mayTry = true;
  return {
    bed,
    due(blockers) {
      if (blockers === null || tally.sent >= MAX_RESUMES) return false;
      if (blockers.length > 0) mayTry = true;
      return blockers.length === 0 && mayTry;
    },
    sent() {
      mayTry = false;
      tally.sent += 1;
    },
  };
}

/** A `sleep` refused for mobs: its words, and the wait for another try. */
export interface MobRefusal {
  readonly words: string;
  readonly retry: BedRetry;
}

export const MOB_REFUSAL_CODE = "BED_HOSTILES_NEARBY";

/** What a night slept at a second try says after the bed. */
export const SECOND_TRY = " at a second try";
