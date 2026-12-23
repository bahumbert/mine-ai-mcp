/**
 * The read trace of test files: each runs with `bun test` in a copy of the tree; inotify (Linux, `bun:ffi`) lists the
 * files and folders it opened, children and worker threads included. Copies and report folders hold a `pid` file; the
 * dead ones are removed at the next start. The root is never written.
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readJunit } from "./test-fast.ts";
import { pidAlive } from "./test-fast-slot.ts";
import { drain, loadInotify, openWatch, type Inotify, type Watch } from "./reads-watch.ts";

/**
 * Why a file is not passed: `timeout` (the bound killed its run), `broken` (inotify could not start or watch a folder),
 * `moved` (a watched folder was removed or moved), `overflow` (the event queue overflowed), `red` (a failing case),
 * `exit` (the run ended with a failing code, or wrote no report).
 */
export type Reason = "timeout" | "broken" | "moved" | "overflow" | "red" | "exit";

/**
 * What one file's run showed: whether it passed, why not (null when it passed), its cases, what its run opened, whether
 * its run wrote in the copy, and whether the copy it ran in differs from the tree the caller took its audit id from
 * (`changed`: nothing may be filed for it).
 */
export interface TraceResult {
  file: string;
  passed: boolean;
  reason: Reason | null;
  cases: number;
  skipped: number;
  files: string[];
  folders: string[];
  written: boolean;
  changed: boolean;
}

/**
 * The inputs of traceFiles: the root of the tree, the test files, the lanes (copies run at once), the bound, and `inotify`,
 * which replaces named libc calls (a test makes a watch fail with it). `changedIn(copy)` is asked once per copy made: it
 * returns whether a test file's copy differs from the tree its audit id was made from.
 */
export interface TraceOptions {
  root: string;
  files: string[];
  lanes: number;
  boundMs?: number;
  /** Called once per file whose run ended, before its `say` line; not for a run a stop of the whole call killed. */
  onResult?: (result: TraceResult) => void;
  say?: (line: string) => void;
  inotify?: Partial<Inotify>;
  changedIn?: (copy: string) => (file: string) => boolean;
}

const DEFAULT_BOUND_MS = 390_000;
const COPY_PREFIX = "reads-audit-";
const REPORT_PREFIX = "reads-audit-report-";
const PID_FILE = "pid";
/** The copy of the tree inside a lane's folder: the folder also holds the pid file, so the copy holds no file of its own. */
const TREE_DIR = "tree";
const SKIP_NAMES = new Set([".git", ".tmp"]);
const LINKED_NAMES = new Set(["node_modules"]);

/** What the lanes of one traceFiles call share. `copies` holds each lane's folder (the copy's parent). */
interface Session {
  reportDir: string;
  live: Set<number>;
  copies: Set<string>;
  stopping: boolean;
}

/** One traceFiles call: its options, the inotify functions, the results and the session. */
interface Trace {
  root: string;
  files: string[];
  boundMs: number;
  skipDirs: Set<string>;
  libc: Inotify;
  say: (line: string) => void;
  onResult: (result: TraceResult) => void;
  changedIn?: (copy: string) => (file: string) => boolean;
  results: TraceResult[];
  next: number;
  session: Session;
}

/** A lane's copy: its watch, its folder (the parent of the copy's tree), and the files this copy must not file an audit for. */
interface Lane {
  watch: Watch;
  folder: string;
  changed: Set<string>;
}

/** Runs each file in a copy of the tree; a file that fails, hits the bound, or lost events is not passed. */
export async function traceFiles(options: TraceOptions): Promise<TraceResult[]> {
  if (process.platform !== "linux") throw new Error("reads-audit: Linux only (inotify)");
  if (options.files.length === 0) return [];
  const root = resolve(options.root);
  const libc: Inotify = { ...loadInotify(), ...options.inotify };
  removeDeadCopies();
  const session: Session = { reportDir: mkdtempSync(join(tmpdir(), REPORT_PREFIX)), live: new Set(), copies: new Set(), stopping: false };
  writeFileSync(join(session.reportDir, PID_FILE), String(process.pid));
  const trace: Trace = {
    root,
    files: options.files,
    boundMs: options.boundMs ?? DEFAULT_BOUND_MS,
    skipDirs: otherWorktrees(root),
    libc,
    say: options.say ?? (() => {}),
    onResult: options.onResult ?? (() => {}),
    changedIn: options.changedIn,
    results: new Array<TraceResult>(options.files.length),
    next: 0,
    session,
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    session.stopping = true;
    cleanUp(session);
    process.exit(signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.once("SIGHUP", onSignal);
  try {
    const lanes = Math.max(1, Math.min(options.lanes, options.files.length));
    const settled = await Promise.allSettled(Array.from({ length: lanes }, () => runLane(trace)));
    const failure = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
    if (failure !== undefined) throw failure.reason;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    cleanUp(session);
  }
  return trace.results;
}

/**
 * One lane: takes the next file, runs it, and makes a new copy after a run that removed or moved a watched folder, or
 * overflowed the queue (the lost events may hide such a removal), or that wrote in its copy (the next file must not
 * read what it left).
 */
async function runLane(trace: Trace): Promise<void> {
  let lane: Lane | null = null;
  try {
    while (!trace.session.stopping && trace.next < trace.files.length) {
      if (lane !== null && (lane.watch.dirty || lane.watch.overflow || lane.watch.written)) {
        dropLane(trace, lane);
        lane = null;
      }
      lane ??= makeLane(trace);
      const index = trace.next++;
      const result = await traceOne(trace, lane, index);
      // A run the stop killed (another lane threw) is no result: the hook and the line are for finished runs only.
      if (trace.session.stopping) return;
      trace.results[index] = result;
      trace.onResult(result);
      const verdict = result.reason === null ? "passed" : `not passed (${result.reason})`;
      const wrote = result.written ? ", wrote in the copy" : "";
      trace.say(`${result.file}: ${verdict}, ${result.cases} cases, ${result.files.length} files opened${wrote}`);
    }
  } catch (error) {
    trace.session.stopping = true;
    killLive(trace.session);
    throw error;
  } finally {
    if (lane !== null) dropLane(trace, lane);
  }
}

/**
 * A lane's copy: its folder with the pid file, the tree copied into it, and the folders watched. The pid file is written
 * before the copy too, so a copy killed while it is made is still found and removed at the next start. The pid file lives
 * beside the tree, not in it: the copy holds no file the checkout lacks. The `changedIn` check runs before the watch
 * opens, so its reads of the copy are not taken for the test's reads.
 */
function makeLane(trace: Trace): Lane {
  const folder = mkdtempSync(join(tmpdir(), COPY_PREFIX));
  trace.session.copies.add(folder);
  writeFileSync(join(folder, PID_FILE), String(process.pid));
  const copy = join(folder, TREE_DIR);
  copyTree(trace.root, copy, trace.skipDirs, new Set());
  writeFileSync(join(folder, PID_FILE), String(process.pid));
  const changed = changedFiles(trace, copy);
  return { watch: openWatch(trace.libc, copy), folder, changed };
}

/**
 * The files not yet taken by a lane whose copy differs from the tree their audit ids were made from. A file made changed
 * here is never filed: its trace read other content than the id names.
 */
function changedFiles(trace: Trace, copy: string): Set<string> {
  const changed = new Set<string>();
  const isChanged = trace.changedIn?.(copy);
  if (isChanged === undefined) return changed;
  for (const file of trace.files.slice(trace.next)) if (isChanged(file)) changed.add(file);
  return changed;
}

/** Closes a lane's watch and removes its folder from disk and from the run's list of copies. */
function dropLane(trace: Trace, lane: Lane): void {
  trace.libc.close(lane.watch.fd);
  rmSync(lane.folder, { recursive: true, force: true });
  trace.session.copies.delete(lane.folder);
}

/** Removes the copies and report folders of processes that are gone; one with no `pid` file (being made) stays. */
function removeDeadCopies(): void {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(COPY_PREFIX)) continue;
    const pid = readPid(join(tmpdir(), name, PID_FILE));
    if (pid !== null && !pidAlive(pid)) rmSync(join(tmpdir(), name), { recursive: true, force: true });
  }
}

/** The pid a `pid` file holds, or null when there is no such file or no valid pid. */
function readPid(path: string): number | null {
  if (!existsSync(path)) return null;
  try {
    const pid = Number(readFileSync(path, "utf8"));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** The other worktrees of the repository: their folders are not copied (empty when root is no repository). */
function otherWorktrees(root: string): Set<string> {
  const out = Bun.spawnSync(["git", "worktree", "list", "--porcelain"], { cwd: root, stdout: "pipe", stderr: "ignore" });
  if (!out.success) return new Set();
  const paths = out.stdout.toString().split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => resolve(line.slice("worktree ".length).trim()))
    .filter((path) => path !== root);
  return new Set(paths);
}

/**
 * Copies the tree: links are copied as what they point at, `node_modules` is a link to the root's, skipped names and
 * worktrees are left out. A folder is not copied again inside itself (a link loop), but a folder reached by two paths
 * is copied under both.
 */
function copyTree(from: string, to: string, skipDirs: Set<string>, ancestors: Set<string>): void {
  const real = realpathSync(from);
  if (ancestors.has(real)) return;
  ancestors.add(real);
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from)) {
    if (SKIP_NAMES.has(entry)) continue;
    const source = join(from, entry);
    const target = join(to, entry);
    if (skipDirs.has(resolve(source))) continue;
    if (LINKED_NAMES.has(entry)) {
      symlinkSync(source, target, "dir");
      continue;
    }
    copyEntry(source, target, skipDirs, ancestors);
  }
  ancestors.delete(real);
}

/** Copies one entry of the tree; a file that vanished since the listing is skipped. */
function copyEntry(source: string, target: string, skipDirs: Set<string>, ancestors: Set<string>): void {
  let info: Stats;
  try {
    info = statSync(source);
  } catch {
    return;
  }
  if (info.isDirectory()) {
    copyTree(source, target, skipDirs, ancestors);
    return;
  }
  if (!info.isFile()) return;
  try {
    copyFileSync(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Runs one test file in the lane's copy and returns what it showed. */
async function traceOne(trace: Trace, lane: Lane, index: number): Promise<TraceResult> {
  const { libc, session } = trace;
  const { watch } = lane;
  const file = trace.files[index];
  drain(libc, watch);
  watch.files.clear();
  watch.folders.clear();
  watch.written = false;
  const junit = join(session.reportDir, `${index}.xml`);
  const child = spawn(process.execPath, ["test", `./${file}`, "--reporter=junit", `--reporter-outfile=${junit}`], {
    cwd: watch.copy,
    detached: true,
    stdio: "ignore",
  });
  const pid = child.pid;
  if (pid !== undefined) session.live.add(pid);
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    if (pid !== undefined) killGroup(pid);
  }, trace.boundMs);
  const code = await new Promise<number | null>((resolveExit) => {
    child.once("error", () => resolveExit(null));
    child.once("close", (exitCode) => resolveExit(exitCode));
  });
  clearTimeout(timer);
  if (pid !== undefined) {
    killGroup(pid);
    session.live.delete(pid);
  }
  drain(libc, watch);
  const report = existsSync(junit) ? readJunit(readFileSync(junit, "utf8")) : null;
  rmSync(junit, { force: true });
  const failures = report?.cases.filter((c) => c.failed).length ?? 0;
  const reason = reasonOf({ killed, broken: watch.broken, moved: watch.dirty, overflow: watch.overflow, failures, code, reported: report !== null });
  return {
    file,
    passed: reason === null,
    reason,
    cases: report?.cases.length ?? 0,
    skipped: report?.skipped ?? 0,
    files: [...watch.files].sort(),
    folders: [...watch.folders].sort(),
    written: watch.written,
    changed: lane.changed.has(file),
  };
}

/** The state of one run, as traceOne read it. */
export interface RunState {
  killed: boolean;
  broken: boolean;
  moved: boolean;
  overflow: boolean;
  failures: number;
  code: number | null;
  reported: boolean;
}

/** The first cause that keeps a run from passing, in this order; null when the run passed. */
export function reasonOf(run: RunState): Reason | null {
  if (run.killed) return "timeout";
  if (run.broken) return "broken";
  if (run.moved) return "moved";
  if (run.overflow) return "overflow";
  if (run.failures > 0) return "red";
  if (run.code !== 0 || !run.reported) return "exit";
  return null;
}

/** Kills the run's process group (its children and their children); a group already gone is no error. */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

/** Kills the process group of every run in progress. */
function killLive(session: Session): void {
  for (const pid of session.live) killGroup(pid);
  session.live.clear();
}

/** Kills the runs in progress, then removes this call's copies and report folder. */
function cleanUp(session: Session): void {
  killLive(session);
  for (const copy of session.copies) rmSync(copy, { recursive: true, force: true });
  session.copies.clear();
  rmSync(session.reportDir, { recursive: true, force: true });
}
