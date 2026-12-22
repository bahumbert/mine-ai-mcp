// Closing a node:sqlite connection; a persistent file is released before the call returns (Bun leaves statements open otherwise).
import type { DatabaseSync } from "node:sqlite";

export type DatabaseLifetime = "persistent" | "temporary";

/** False only for a temporary database off Windows. */
export function mustReleaseAtClose(lifetime: DatabaseLifetime, platform: NodeJS.Platform): boolean {
  return lifetime === "persistent" || platform === "win32";
}

/** Temporary closes between two collections: each leaves at most 3 descriptors; a collection costs about 110 ms in a test process. */
const TEMPORARY_CLOSES_PER_COLLECTION = 100;

/** Answers, close by close, whether to collect now: at a required release, and at the `every`th close since the last collection. */
export function collectionSchedule(every: number): (lifetime: DatabaseLifetime, platform: NodeJS.Platform) => boolean {
  let uncollected = 0;
  return (lifetime, platform) => {
    uncollected += 1;
    if (!mustReleaseAtClose(lifetime, platform) && uncollected < every) return false;
    uncollected = 0;
    return true;
  };
}

const collectionDue = collectionSchedule(TEMPORARY_CLOSES_PER_COLLECTION);

/**
 * Closes a connection; a persistent database's file (any database's on Windows) is released before returning.
 *
 * Bun's `node:sqlite` leaves a closed database's outstanding statements unfinalised, so the
 * native connection — and, on Windows, the lock on the database file — survives until the
 * orphaned statement wrappers are collected. Node finalises them during `close`, so the
 * collection below only runs under Bun. A persistent database is collected at every close
 * (its file is locked for other processes), and a temporary one at every 100th close off
 * Windows (`collectionDue`): Bun's own collector may not run for the whole life of a process
 * with a large heap, and a collection per temporary store made the suite spend most of its
 * time in the collector.
 */
export function closeSqlDatabase(database: DatabaseSync, lifetime: DatabaseLifetime = "persistent"): void {
  database.close();
  if (collectionDue(lifetime, process.platform)) collectOrphanedStatements?.(true);
}

const collectOrphanedStatements = (globalThis as { Bun?: { gc: (synchronous: boolean) => void } }).Bun?.gc;
