/**
 * The verdict store of `test:fast`: per test key, the pass or fail of its last run (`pass/`, `fail/`), a mark of a base key (`mark/`: written
 * for a red with no failed case, a red of moved inputs or an audit that did not pass; its passes are not served), the audit of what the test
 * reads (`audit/`), a record of each shadow or skip run (`runs/`) and the time of the last `audit --stale` (`stale-audit.json`). One folder,
 * `MINE_AI_VERDICT_STORE` else `~/.cache/mine-ai/verdicts`, shared by all worktrees. A missing, truncated or vanished file reads as no entry,
 * a fail or a mark that cannot be read counts as stored, and nothing on a read throws. Ages come from a file's mtime: a future mtime is
 * not servable. Writes go to a temp name and are renamed, so a reader sees whole files only.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

export const PASS_SERVE_MS = 3 * 86_400_000;
export const AUDIT_MS = 7 * 86_400_000;
export const KEEP_MS = 14 * 86_400_000;
/** The age after which a probe file (`probe-<n>`, a kill's leftover, directly in the store folder) is removed. */
export const PROBE_KEEP_MS = 86_400_000;
const PROBE_FILE = /^probe-\d+$/u;
export const MAX_BYTES = 100 * 1024 * 1024;

export interface PassInfo {
  file: string;
  commit: string;
  seconds: number;
  load: number;
}

export interface FailInfo {
  file: string;
  commit: string;
  load: number;
}

export interface Audit {
  at: number;
  file: string;
  passed: boolean;
  cases: number;
  skipped: number;
  files: string[];
  folders: string[];
  /** The reads outside the key that the audit's trace found, kept when the trace ran; an older audit has none. */
  undeclared?: string[];
}

export interface RunFile {
  file: string;
  key: string | null;
  wouldSkip: boolean;
  passCommit: string | null;
  ran: boolean;
  red: boolean | "unknown";
  seconds: number;
  why: string;
  parts: Record<string, string> | null;
  /**
   * What the run stored for the file: `stored`, `red`, `marked`, `no verdict`, `no key`, a refusal, `store failed` (a write
   * or the tree after the shards failed, a refused removal included), or `not run`. Absent in older records.
   */
  stored?: string;
}

export interface RunRecord {
  at: number;
  commit: string;
  mode: "shadow" | "skip";
  format: string;
  loadStart: number;
  loadEnd: number;
  cores: number;
  files: RunFile[];
}

/** The store folder: `MINE_AI_VERDICT_STORE`, else `<home>/.cache/mine-ai/verdicts`. */
export function storeDir(env: NodeJS.ProcessEnv, home: string): string {
  return env.MINE_AI_VERDICT_STORE || join(home, ".cache", "mine-ai", "verdicts");
}

function entryPath(dir: string, folder: "pass" | "fail" | "mark", key: string): string {
  return join(dir, folder, key.slice(0, 2), `${key}.json`);
}

export function readJson<T>(file: string): T | null {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return value !== null && typeof value === "object" ? (value as T) : null;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, file);
}

/** Only ENOENT or ENOTDIR says the file is not there: any other error means it may be there. */
const isAbsent = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Removes the file if it exists; a refused removal throws, so the run says its store failed. */
function removeIfExists(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if (!isAbsent(error)) throw error;
  }
}

/** Removes an old entry; a refused removal is left for the next prune. */
function dropEntry(file: string): void {
  try {
    removeIfExists(file);
  } catch {
    // Still there: the next prune tries again.
  }
}

/** Milliseconds since the file's mtime, or null when the file is absent. */
function ageOf(file: string, now: number): number | null {
  const mtime = mtimeOf(file);
  return mtime === null ? null : now - mtime;
}

/** The file's mtime in ms, or null when absent; an unreadable file is Infinity: never served, a mark, a fail. */
function mtimeOf(file: string): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch (error) {
    return isAbsent(error) ? null : Number.POSITIVE_INFINITY;
  }
}

export function writePass(dir: string, key: string, info: PassInfo): void {
  if (hasFail(dir, key)) return;
  writeJson(entryPath(dir, "pass", key), info);
}

/** The pass is removed first; the fail is written even when that removal throws (a fail beats a pass). */
export function writeFail(dir: string, key: string, info: FailInfo): void {
  try {
    removePass(dir, key);
  } finally {
    writeJson(entryPath(dir, "fail", key), info);
  }
}

/** Whether a fail of `key` exists, or exists and cannot be read (an unreadable fail is still a fail). */
export function hasFail(dir: string, key: string): boolean {
  return mtimeOf(entryPath(dir, "fail", key)) !== null;
}

/** Removes the pass of `key`, if any: a run that cannot say its file passed leaves no pass to serve. Throws when it cannot. */
export function removePass(dir: string, key: string): void {
  removeIfExists(entryPath(dir, "pass", key));
}

/**
 * Stores a mark of `base` (the key with no listed folder) for a red with no failed case, a red of moved inputs or an audit
 * that did not pass: a pass of a key that base covers, not later than the mark, is not served (`markedSince`).
 */
export function writeMark(dir: string, base: string, info: FailInfo): void {
  writeJson(entryPath(dir, "mark", base), info);
}

/** When the mark of `base` was stored (its mtime, in milliseconds), or null when there is none. */
export function markTime(dir: string, base: string): number | null {
  return mtimeOf(entryPath(dir, "mark", base));
}

/** Whether the mark of `base` exists and the pass of `key` is not later than it (a pass that is gone counts as not later). */
export function markedSince(dir: string, key: string, base: string): boolean {
  const mark = markTime(dir, base);
  if (mark === null) return false;
  const pass = mtimeOf(entryPath(dir, "pass", key));
  return pass === null || pass <= mark;
}

export function servable(dir: string, key: string, now: number, base: string): PassInfo | null {
  if (hasFail(dir, key)) return null;
  const file = entryPath(dir, "pass", key);
  const age = ageOf(file, now);
  if (age === null || age < 0 || age > PASS_SERVE_MS) return null;
  if (markedSince(dir, key, base)) return null;
  return readJson<PassInfo>(file);
}

export function writeAudit(dir: string, id: string, audit: Audit): void {
  writeJson(join(dir, "audit", `${id}.json`), audit);
}

/**
 * The stored audit of `id`: null when absent or unreadable, or, with `now` given, older than `AUDIT_MS` or dated ahead. With
 * `now` null the age is not checked (a stored audit's folders name a pass to remove).
 */
export function readAudit(dir: string, id: string, now: number | null): Audit | null {
  const file = join(dir, "audit", `${id}.json`);
  const age = now === null ? 0 : ageOf(file, now);
  if (age === null || age < 0 || age > AUDIT_MS) return null;
  return readJson<Audit>(file);
}

export function writeRun(dir: string, record: RunRecord): void {
  writeJson(join(dir, "runs", `${record.at}-${process.pid}.json`), record);
}

export function readRuns(dir: string): RunRecord[] {
  return filesUnder(join(dir, "runs"))
    .map((file) => readJson<RunRecord>(file))
    .filter((record): record is RunRecord => record !== null && typeof record.at === "number" && Array.isArray(record.files))
    .sort((a, b) => a.at - b.at);
}

export function markStaleAudit(dir: string, at: number): void {
  writeJson(join(dir, "stale-audit.json"), { at });
}

/** Removes the run records; passes, fails, marks and audits stay. */
export function reset(dir: string): void {
  rmSync(join(dir, "runs"), { recursive: true, force: true });
}

/**
 * Drops old entries: run records while over `maxBytes`, then entries older than `KEEP_MS`, then passes while over. Of the files
 * outside the five folders only a probe goes: a regular file directly in the store folder, older than `PROBE_KEEP_MS`. A link
 * of that name and a folder stay, and no other file outside the five folders goes.
 */
export function prune(dir: string, now: number, maxBytes: number = MAX_BYTES): void {
  dropWhileOver(dir, maxBytes, "run");
  dropOlderThan(dir, now);
  dropWhileOver(dir, maxBytes, "pass");
}

type EntryKind = "run" | "pass" | "fail" | "mark" | "audit" | "other";

interface Entry {
  file: string;
  kind: EntryKind;
  size: number;
  mtimeMs: number;
  /** A regular file, not a link: `lstat`, where `mtimeMs` follows a link. */
  regular: boolean;
}

const FOLDER_KIND = new Map<string, EntryKind>([
  ["runs", "run"],
  ["pass", "pass"],
  ["fail", "fail"],
  ["mark", "mark"],
  ["audit", "audit"],
]);

function filesUnder(folder: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const file = join(folder, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
  });
}

function entriesOf(dir: string): Entry[] {
  return filesUnder(dir).flatMap((file) => {
    try {
      const stat = statSync(file);
      const folder = relative(dir, file).split(sep)[0] ?? "";
      return [
        {
          file,
          kind: FOLDER_KIND.get(folder) ?? "other",
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          regular: lstatSync(file).isFile(),
        },
      ];
    } catch {
      return [];
    }
  });
}

/** A run's `at` is the first part of its name: `<at>-<pid>.json`. */
function runAt(file: string): number {
  return Number(basename(file).split("-")[0]) || 0;
}

function dropWhileOver(dir: string, maxBytes: number, kind: "run" | "pass"): void {
  const entries = entriesOf(dir);
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  const victims = entries
    .filter((entry) => entry.kind === kind)
    .sort((a, b) => (kind === "run" ? runAt(a.file) - runAt(b.file) : a.mtimeMs - b.mtimeMs));
  for (const victim of victims) {
    if (total <= maxBytes) return;
    dropEntry(victim.file);
    total -= victim.size;
  }
}

/** A file outside the five folders goes only as a probe: a regular file directly in the store folder named `probe-<n>`. */
function otherKeepMs(dir: string, entry: Entry): number {
  return entry.regular && PROBE_FILE.test(relative(dir, entry.file)) ? PROBE_KEEP_MS : Infinity;
}

function dropOlderThan(dir: string, now: number): void {
  for (const entry of entriesOf(dir)) {
    const keepMs = entry.kind !== "other" ? KEEP_MS : otherKeepMs(dir, entry);
    if (now - entry.mtimeMs <= keepMs) continue;
    const key = basename(entry.file).replace(/\.json$/u, "");
    if (entry.kind === "fail" && existsSync(entryPath(dir, "pass", key))) continue;
    dropEntry(entry.file);
  }
}
