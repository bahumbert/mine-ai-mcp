// The wait between tries to join again after a lost Minecraft connection: 5 s doubling to 5 min, plus a random 0 to 5 s.

const FIRST_DELAY_MS = 5_000;
const MAX_DELAY_MS = 300_000;
const JITTER_MS = 5_000;

/** The wait before try `attempt` (1 for the first) to join again; `random` returns a number in [0, 1). */
export function reconnectDelayMs(attempt: number, random: () => number): number {
  const backoff = Math.min(FIRST_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
  return Math.round(backoff + random() * JITTER_MS);
}
