// Closing a node:sqlite connection; a persistent file is released before the call returns (Bun leaves statements open otherwise).
import type { DatabaseSync } from "node:sqlite";

export type DatabaseLifetime = "persistent" | "temporary";

/** False only for a temporary database off Windows. */
export function mustReleaseAtClose(lifetime: DatabaseLifetime, platform: NodeJS.Platform): boolean {
  return lifetime === "persistent" || platform === "win32";
}

/**
 * Closes a connection; a persistent database's file (any database's on Windows) is released before returning.
 *
 * Bun's `node:sqlite` leaves a closed database's outstanding statements unfinalised, so the
 * native connection — and, on Windows, the lock on the database file — survives until the
 * orphaned statement wrappers are collected. Node finalises them during `close`, so the
 * collection below only runs under Bun. It runs for every persistent database (its file is
 * locked for other processes) and for a temporary one only on Windows; a temporary database
 * elsewhere is deleted with its folder and its open handle is not collected (a collection per
 * temporary store made the suite spend most of its time in the collector).
 */
export function closeSqlDatabase(database: DatabaseSync, lifetime: DatabaseLifetime = "persistent"): void {
  database.close();
  if (mustReleaseAtClose(lifetime, process.platform)) collectOrphanedStatements?.(true);
}

const collectOrphanedStatements = (globalThis as { Bun?: { gc: (synchronous: boolean) => void } }).Bun?.gc;
