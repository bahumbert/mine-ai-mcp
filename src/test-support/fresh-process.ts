/**
 * A script run in a fresh process, for an assertion the shared test process cannot make: after many test files, Bun can
 * keep a closed database's file open until a later collection (`knowledge/facts/bot-data-wal-and-commits.md`).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

/** Runs `script` as a module and returns what it wrote to stdout; a child that fails fails the test with its stderr. */
export function runInFreshProcess(script: string): string {
  const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}
