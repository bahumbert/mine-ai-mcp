/**
 * The queued model call of a deliberate opening that may wait (plan 2026-12-25-vg1-talk T10): the conversation slot an
 * opening holds, how long it may wait for a model slot, and what calls it off while it waits. With its model slot it
 * runs to its end.
 */
import type { CompleteOptions } from "../chat-model.ts";
import type { ConversationBudget } from "./budget.ts";

/**
 * The conversation slot one opening holds, if any: taking twice takes one, and only a held one is given back. An opening
 * that waits for a model slot holds none, so it keeps no other talk out (review vg1-r3 F1, 2026-12-25).
 */
export class OpeningSlot {
  private held = false;

  constructor(private readonly budget: ConversationBudget) {}

  /** Whether {@link take} would hold one now. */
  get free(): boolean {
    return this.held || this.budget.active < this.budget.max;
  }

  take(): boolean {
    this.held ||= this.budget.tryTake();
    return this.held;
  }

  release(): void {
    if (this.held) this.budget.give();
    this.held = false;
  }
}

/** Whether a model slot came free within `ms` (`waitForModel`: the model queue's wait); false on time-out, abort or a failed wait. */
export function modelSlotWithin(waitForModel: (ms: number, signal: AbortSignal) => Promise<boolean>, ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = (): void => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
    waitForModel(ms, signal).then(resolve, () => resolve(false)).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** What called a queued opening off: the limit passed with no model slot, a talk began, or the conversation cap is full; null when nothing did. */
export type CalledOff = "no model slot" | "a talk began" | "no conversation slot" | null;

const CALL_OFF_REASONS: Readonly<Record<Exclude<CalledOff, null>, string>> = {
  "no model slot": "no model slot came free in time",
  "a talk began": "a talk began while the opening waited for a model slot",
  "no conversation slot": "the conversation cap was full while the opening waited for a model slot",
};

export interface QueuedOpening {
  readonly opened: boolean;
  readonly calledOff: CalledOff;
}

export interface SlotLimit {
  /** The longest wait for a slot, all the waits of one opening together. */
  readonly ms: number;
  /** How often a queued call looks whether a talk began or the conversation cap filled. */
  readonly pollMs: number;
  readonly talkOn: () => boolean;
  /** Taken when the model slot is granted, given back while the call waits for one. */
  readonly slot: OpeningSlot;
  /** The caller's stop, which ends the call whether it has its slot or not. */
  readonly signal: AbortSignal;
}

/** What `open` hands to its model call, for the model queue to tell when it waits and when it has its slot. */
export type SlotNotices = Pick<CompleteOptions, "queued" | "granted">;

/**
 * Runs `open`, whose model call takes `signal` and `notices`. The limit and the look for a talk and for a full cap run
 * from the start until the call has its model slot, and again whenever it is put back in line. No timer is left once it
 * has returned; the conversation slot of an opening that succeeded stays held.
 */
export async function queuedOpening(limit: SlotLimit, open: (signal: AbortSignal, notices: SlotNotices) => Promise<boolean>): Promise<QueuedOpening> {
  const off = new AbortController();
  let calledOff: CalledOff = null;
  let left = Math.max(0, limit.ms);
  /** The wait going on, null while the call has its slot. */
  let wait: { readonly since: number; readonly deadline: ReturnType<typeof setTimeout>; readonly looks: ReturnType<typeof setInterval> } | null = null;
  const stopWaiting = (): void => {
    if (wait === null) return;
    clearTimeout(wait.deadline);
    clearInterval(wait.looks);
    left = Math.max(0, left - (performance.now() - wait.since));
    wait = null;
  };
  const callOff = (why: Exclude<CalledOff, null>): void => {
    stopWaiting();
    calledOff = why;
    off.abort(new Error(CALL_OFF_REASONS[why]));
  };
  const lookForTalk = (): void => {
    if (limit.talkOn()) callOff("a talk began");
  };
  // With the cap full, openings leave the line, so they do not hold back a gist.
  const look = (): void => {
    lookForTalk();
    if (wait !== null && !limit.slot.free) callOff("no conversation slot");
  };
  const queued = (): void => {
    if (off.signal.aborted) return;
    limit.slot.release();
    wait ??= { since: performance.now(), deadline: setTimeout(() => callOff("no model slot"), left), looks: setInterval(look, limit.pollMs) };
  };
  queued();
  try {
    const opened = await open(AbortSignal.any([limit.signal, off.signal]), {
      queued,
      // A talk or a full cap seen only now takes the model slot's place: the model is not asked at all.
      granted: () => {
        lookForTalk();
        if (off.signal.aborted) return;
        stopWaiting();
        if (!limit.slot.take()) callOff("no conversation slot");
      },
    });
    return { opened, calledOff };
  } finally {
    stopWaiting();
  }
}
