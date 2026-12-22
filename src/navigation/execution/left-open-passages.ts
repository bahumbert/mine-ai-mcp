/** The gates a finished navigation run left open or still waits an answer for, kept per navigator until the next run of that navigator closes them. */
import { monotonicNow } from "../../utils/monotonic-clock.js";
import { SERVER_ANSWER_TICKS, serverPacedWallMs, serverTickDeadline, type ServerTickDeadline } from "../../world/world-age.js";
import type { OpenedPassage } from "./opened-passages.js";

/** "opening" and "closing": a use was sent and the gate does not read what it asked yet. */
export type PassageState = "opening" | "open" | "closing";

/** A gate a finished run left, for the next run of the same navigator to close. */
export interface LeftOpenEntry {
  readonly passage: OpenedPassage;
  readonly dimension: string;
  readonly state: PassageState;
  /** How long the unanswered use of an "opening" or "closing" gate is still waited for. */
  readonly due?: ServerTickDeadline;
}

/**
 * How long a use just sent is waited for: `SERVER_ANSWER_TICKS` server ticks from the send and never fewer, real time as the wider backstop.
 * Past it the loaded block says what the gate is.
 */
export function useDeadline(readAge: () => number | null | undefined): ServerTickDeadline {
  return serverTickDeadline(readAge, SERVER_ANSWER_TICKS, monotonicNow(), { origin: "packet", wallMs: serverPacedWallMs(SERVER_ANSWER_TICKS) });
}

/** The per-navigator registry of gates left open: a run takes its dimension's entries and hands its own back. */
export class LeftOpenPassages {
  #entries: LeftOpenEntry[] = [];

  keep(entries: readonly LeftOpenEntry[]): void {
    this.#entries.push(...entries);
  }

  /** The entries of `dimension` as they are, for a run that takes none of them but must not send a use one of them still waits for. */
  peek(dimension: string): readonly LeftOpenEntry[] {
    return this.#entries.filter((entry) => entry.dimension === dimension);
  }

  take(dimension: string): LeftOpenEntry[] {
    const taken = this.#entries.filter((entry) => entry.dimension === dimension);
    this.#entries = this.#entries.filter((entry) => entry.dimension !== dimension);
    return taken;
  }
}
