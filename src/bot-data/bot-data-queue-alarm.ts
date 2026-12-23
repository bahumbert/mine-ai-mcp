// The store worker's queue alarm: one stderr line when the pending calls pass the high mark, silent until they drop below the low mark.
export const QUEUE_ALARM_HIGH = 1_000;
const QUEUE_ALARM_LOW = 100;

/** The queue alarm's step: `armed` says whether the next crossing above the high mark writes a line. */
export function nextQueueAlarm(armed: boolean, pending: number): { armed: boolean; write: boolean } {
  if (armed && pending > QUEUE_ALARM_HIGH) return { armed: false, write: true };
  if (!armed && pending < QUEUE_ALARM_LOW) return { armed: true, write: false };
  return { armed, write: false };
}
