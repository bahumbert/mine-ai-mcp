/** The gates a finished navigation run left open or still waits an answer for, kept per navigator until the next run of that navigator closes them. */
import { monotonicNow } from "../../utils/monotonic-clock.js";
import { AGE_PACKET_TICKS, SERVER_ANSWER_TICKS, serverPacedWallMs, serverTickDeadline, type ServerTickDeadline } from "../../world/world-age.js";
import type { OpenedPassage } from "./opened-passages.js";

/** A use sent to a gate: `opens` is what it asked, `due` how long its answer is waited for. */
export interface PassageUse {
  readonly opens: boolean;
  readonly due: ServerTickDeadline;
}

/**
 * A gate a finished run left, for the next run of the same navigator. `owed`: the navigator must close it. `use`: a use sent to it that may
 * still be answered. An entry with neither is gone.
 */
export interface LeftOpenEntry {
  readonly passage: OpenedPassage;
  readonly dimension: string;
  readonly owed: boolean;
  readonly use?: PassageUse;
}

/**
 * How long a use just sent is waited for: `SERVER_ANSWER_TICKS` server ticks from the send and never fewer, real time as the wider backstop.
 * Past it the loaded block says what the gate is.
 */
export function useDeadline(readAge: () => number | null | undefined): ServerTickDeadline {
  return serverTickDeadline(readAge, SERVER_ANSWER_TICKS, monotonicNow(), { origin: "packet", wallMs: serverPacedWallMs(SERVER_ANSWER_TICKS) });
}

/**
 * Whether a use may still sit in the server's queue: the world age has not moved past `due`'s ticks, however much real time passed. With no age known
 * when it was sent (or now), `due`'s real-time backstop decides.
 */
export function useMayBeQueued(due: ServerTickDeadline, nowMs: number): boolean {
  const { ticks } = due.elapsed(nowMs);
  return ticks === null ? !due.passed(nowMs) : ticks < due.ticks + AGE_PACKET_TICKS;
}

/** The use one merged entry keeps: the older one while it asks the same and may still be queued, else the newer one, else the older one. */
function mergedUse(older: PassageUse | undefined, newer: PassageUse | undefined): { use?: PassageUse } {
  if (!newer) return older ? { use: older } : {};
  if (older && older.opens === newer.opens && useMayBeQueued(older.due, monotonicNow())) return { use: older };
  return { use: newer };
}

/** The per-navigator registry of gates left open: a run takes its dimension's entries and hands its own back. */
export class LeftOpenPassages {
  #entries: LeftOpenEntry[] = [];

  /**
   * Keeps the entries, one per gate and dimension: an entry of a gate already kept is merged into it. `owed` is OR'd. The older use stays
   * while it asks the same and may still be queued; otherwise the newer use replaces it, and a plain entry keeps the use it has.
   */
  keep(entries: readonly LeftOpenEntry[]): void {
    for (const entry of entries) {
      const index = this.#entries.findIndex((kept) => kept.dimension === entry.dimension && kept.passage.group === entry.passage.group);
      if (index === -1) {
        this.#entries.push(entry);
        continue;
      }
      const kept = this.#entries[index]!;
      this.#entries[index] = { passage: entry.passage, dimension: entry.dimension, owed: kept.owed || entry.owed, ...mergedUse(kept.use, entry.use) };
    }
  }

  /** The entries of `dimension` as they are, for a run that takes none of them but must not send a use one of them still waits for. */
  peek(dimension: string): readonly LeftOpenEntry[] {
    return this.#entries.filter((entry) => entry.dimension === dimension);
  }

  /** Rewrites the entries of `dimension`: `judge` returns the entry to keep, or null to drop it. */
  update(dimension: string, judge: (entry: LeftOpenEntry) => LeftOpenEntry | null): void {
    this.#entries = this.#entries.flatMap((entry) => {
      if (entry.dimension !== dimension) return [entry];
      const kept = judge(entry);
      return kept ? [kept] : [];
    });
  }

  take(dimension: string): LeftOpenEntry[] {
    const taken = this.#entries.filter((entry) => entry.dimension === dimension);
    this.#entries = this.#entries.filter((entry) => entry.dimension !== dimension);
    return taken;
  }
}
