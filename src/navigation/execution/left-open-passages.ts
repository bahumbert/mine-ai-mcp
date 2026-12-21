/** The gates a finished navigation run left open, kept per navigator until the next run of that navigator closes them. */
import type { OpenedPassage } from "./opened-passages.js";

/** A gate a finished run left open, for the next run of the same navigator to close. */
export interface LeftOpenEntry {
  readonly passage: OpenedPassage;
  readonly dimension: string;
  readonly state: "opening" | "open";
}

/** The per-navigator registry of gates left open: a run takes its dimension's entries and hands its own back. */
export class LeftOpenPassages {
  #entries: LeftOpenEntry[] = [];

  keep(entries: readonly LeftOpenEntry[]): void {
    this.#entries.push(...entries);
  }

  take(dimension: string): LeftOpenEntry[] {
    const taken = this.#entries.filter((entry) => entry.dimension === dimension);
    this.#entries = this.#entries.filter((entry) => entry.dimension !== dimension);
    return taken;
  }
}
