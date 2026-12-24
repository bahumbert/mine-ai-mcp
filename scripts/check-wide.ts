/**
 * `bun run check --wide` (plan 2026-12-21-check-side-by-side): the quick loop's typechecks a few at a time (memory
 * allowing), then its test files in parts (`runShards`, `test-fast.ts`), then the `*.serial.test.ts` files alone. check.ts
 * selects the files and calls `runWideChecks`; this module holds the run, so each file stays under 600 lines. It also holds
 * the plain check's parts (`checkParts`, `runTestParts`, `killableStart`), which check.ts runs.
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { pidAlive, type SlotNames } from "./test-fast-slot.js";
import type { ShardResult, StartJob, SummaryNames } from "./test-fast.js";

/** The unit slot of `--wide`: its own lock (`wideLockPath`) and its own flag, never the `test:fast` ones. */
export const WIDE_SLOT: SlotNames = { held: "MINE_AI_CHECK_WIDE_HELD", label: "check --wide" };

/** The lock of `--wide`: `MINE_AI_CHECK_WIDE_LOCK`, else `~/.cache/mine-ai/check-wide.lock`; never the `test:fast` one. */
export function wideLockPath(env: NodeJS.ProcessEnv, home: string): string {
  return env.MINE_AI_CHECK_WIDE_LOCK || join(home, ".cache/mine-ai/check-wide.lock");
}

/** The sizes of `--wide`. Each is a guess until the step-11 measurement confirms it. */
export const WIDE_MEMORY_RESERVE_GB = 4; // free memory kept back for the test parts and the rest of the machine
export const WIDE_TYPECHECK_GB = 3; // memory one typecheck is taken to need
export const WIDE_TYPECHECK_MAX = 3; // typechecks at once, however much memory is free
export const WIDE_PARTS_MAX = 6; // test parts at once
export const WIDE_FILES_PER_PART = 8; // test files per part
export const WIDE_CORES_PER_PART = 4; // cores per part
export const WIDE_RED_RUNS_KEPT = 5; // red run folders kept (the newest)
export const WIDE_RUNS_DIR = ".tmp/check";
export const WIDE_TIMES_FILE = `${WIDE_RUNS_DIR}/times.json`;
const CHECK_NAMES: SummaryNames = { label: "check", unit: "parts" };

/** The typechecks at once (the free memory less the reserve, `WIDE_TYPECHECK_GB` each, 1 to `WIDE_TYPECHECK_MAX`) and the test parts (1 to `WIDE_PARTS_MAX`, by files and by cores). */
export function wideSchedule(input: { readonly testFiles: number; readonly cores: number; readonly freeGb: number }): { typecheckSlots: number; testParts: number } {
  const byMemory = Math.floor((input.freeGb - WIDE_MEMORY_RESERVE_GB) / WIDE_TYPECHECK_GB);
  const byFiles = Math.floor(input.testFiles / WIDE_FILES_PER_PART);
  const byCores = Math.floor(input.cores / WIDE_CORES_PER_PART);
  return {
    typecheckSlots: Math.max(1, Math.min(WIDE_TYPECHECK_MAX, byMemory)),
    testParts: Math.max(1, Math.min(WIDE_PARTS_MAX, byFiles, byCores)),
  };
}

/** MemAvailable of `/proc/meminfo` in GB, or the OS's free memory when it cannot be read. */
export function availableGb(meminfo = "/proc/meminfo"): number {
  try {
    const line = /^MemAvailable:\s+(\d+) kB/mu.exec(readFileSync(meminfo, "utf8"));
    if (line !== null) return Number(line[1]) / 1024 / 1024;
  } catch {
    // no meminfo (not Linux): the OS figure below
  }
  return os.freemem() / 1024 ** 3;
}

export interface WideOptions {
  readonly root: string;
  /** The run's folder: logs per phase (`typecheck/`, `tests/`, `serial/`), removed when green. */
  readonly runDir: string;
  readonly typechecks: readonly { readonly script: string; readonly reason: string }[];
  /** The test files (`./` paths); the `*.serial.test.ts` ones run alone, after the parts. */
  readonly tests: readonly string[];
  /** The seconds per file of the last run, which plan the parts. */
  readonly times: Readonly<Record<string, number>>;
  readonly cores: number;
  readonly freeGb: number;
  readonly start: StartJob;
  readonly typecheckArgv: (script: string) => string[];
  readonly say: (line: string) => void;
  readonly timesPath: string;
}

export interface StopFlag {
  stopped: boolean;
}

type FastModule = typeof import("./test-fast.js");

/** SIGINT and SIGTERM set `stop` and say so once, so nothing starts after one; the returned function removes both handlers. */
function stopOnSignal(stop: StopFlag, say: (line: string) => void): () => void {
  const handle = (signal: string): void => {
    if (stop.stopped) return;
    stop.stopped = true;
    say(`check --wide: ${signal} received: nothing more starts`);
  };
  const onInterrupt = (): void => handle("SIGINT");
  const onTerminate = (): void => handle("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  return () => {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  };
}

/**
 * One turn of the event loop. A signal that ended a child can still be waiting for its handler when the child's exit
 * resolves (19 of 300 group signals, load 14-22, 2026-12-22), and the next start would not see the stop.
 */
function signalHandlersRun(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** `start` that says each child's start and end (its log, its exit and seconds). */
function announced(start: StartJob, say: (line: string) => void): StartJob {
  return async (argv, logFile, cwd) => {
    const name = `${basename(dirname(logFile))}/${basename(logFile)}`;
    say(`check: start ${name} (log ${logFile})`);
    const started = performance.now();
    const exit = await start(argv, logFile, cwd);
    await signalHandlersRun();
    say(`check: end ${name}: exit ${exit}, ${((performance.now() - started) / 1000).toFixed(1)} s`);
    return exit;
  };
}

/** `items` run `limit` at a time (lanes over one shared cursor); `work` is called in list order. */
async function runLimited<T>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await work(items[index], index);
    }
  });
  await Promise.all(lanes);
}

/** A red child's whole log, after its phase, so the reader sees what failed without a second run. */
function printLogs(logs: readonly string[], say: (line: string) => void): void {
  for (const log of logs) {
    say(`check: log of ${basename(dirname(log))}/${basename(log)} (red):`);
    say(existsSync(log) ? readFileSync(log, "utf8").trimEnd() : "(no log)");
  }
}

/** The typechecks, a few at a time; the ones not started when a signal comes are not run, and the phase is red. */
async function typecheckPhase(options: WideOptions, slots: number, start: StartJob, stop: StopFlag): Promise<boolean> {
  const dir = join(options.runDir, "typecheck");
  mkdirSync(dir, { recursive: true });
  const red: string[] = [];
  await runLimited(options.typechecks, slots, async (check, index) => {
    if (stop.stopped) return;
    const log = join(dir, `${index}-${check.script}.log`);
    if ((await start(options.typecheckArgv(check.script), log, options.root)) !== 0) red.push(log);
  });
  printLogs(red, options.say);
  return red.length === 0 && !stop.stopped;
}

/**
 * Bun 1.4.2 writes no junit report when none of its files has a case (a helper named `*.test.ts`), which reads like a
 * part that died. So every part also runs this one-case file: a part that finishes always reports, and one with no
 * report is dead. Never a second run of a dead part instead: that would let it pass by chance.
 */
const ANCHOR = "report-anchor.test.ts";

/** A part's result without the anchor's passed case; a part whose own files hold no case then expects none. */
function withoutAnchor(shard: ShardResult): ShardResult {
  if (shard.report === null) return shard;
  const cases = shard.report.cases.filter((testCase) => testCase.failed || !testCase.file.endsWith(`/${ANCHOR}`));
  const removed = shard.report.cases.length - cases.length;
  if (removed === 0) return shard;
  const tests = shard.report.tests - removed;
  return { ...shard, given: tests === 0 ? 0 : shard.given, report: { ...shard.report, tests, cases } };
}

/** One phase of test files: `shards` parts (or 1 for the serial files) in `dir`; a red part's log is printed after it. */
async function testPhase(
  fast: FastModule,
  options: Pick<WideOptions, "root" | "say" | "times">,
  files: readonly string[],
  shards: number,
  dir: string,
  start: StartJob,
  stop: StopFlag,
): Promise<ShardResult[]> {
  if (files.length === 0 || stop.stopped) return [];
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ANCHOR), `import { test } from "bun:test";\ntest("report anchor", () => {});\n`);
  // Every part gets the anchor: what `runShards` passes through goes to each `bun test`.
  const passThrough = [`./${relative(options.root, join(dir, ANCHOR))}`];
  const run = await fast.runShards({ root: options.root, files, shards, passThrough, runDir: dir, times: options.times, start });
  const results = run.shards.map(withoutAnchor);
  const red = results.filter((shard) => !fast.summaryLines([shard], 0, 0, false, undefined, [], CHECK_NAMES).ok);
  printLogs(red.map((shard) => shard.logFile), options.say);
  return results;
}

/** The most test parts of a plain check. */
export const CHECK_PARTS_MAX = 4;
/** The test parts of a plain check: 1 per `WIDE_FILES_PER_PART` files and `WIDE_CORES_PER_PART` cores, at most `CHECK_PARTS_MAX`. */
export function checkParts(testFiles: number, cores: number): number {
  return Math.max(1, Math.min(CHECK_PARTS_MAX, Math.floor(testFiles / WIDE_FILES_PER_PART), Math.floor(cores / WIDE_CORES_PER_PART)));
}

/** Whether the run whose folder holds `pid` (its `pid` file) is still a live process: its folder is not pruned. */
function runIsLive(path: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(join(path, "pid"), "utf8"));
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return pidAlive(pid);
}

/** Deletes the run folders beyond the newest `keep` (names starting `run-`), but never a folder of a live run. */
function pruneRedRuns(parent: string, keep: number): void {
  // A folder another check removes between the listing and the stat is skipped, not a crash.
  const runs = readdirSync(parent)
    .filter((name) => name.startsWith("run-"))
    .flatMap((name) => {
      const path = join(parent, name);
      const stat = statSync(path, { throwIfNoEntry: false });
      return stat ? [{ path, time: stat.mtimeMs }] : [];
    })
    .sort((a, b) => b.time - a.time);
  for (const run of runs.slice(keep)) if (!runIsLive(run.path)) rmSync(run.path, { recursive: true, force: true });
}

/** The test half of a run: `parts` parts of the test files, then the serial files alone, in `runDir`, and its verdict. */
export interface TestPartsOptions extends Omit<WideOptions, "typechecks" | "typecheckArgv" | "cores" | "freeGb"> {
  /** The test parts of the non-serial files (`checkParts` or `wideSchedule`). */
  readonly parts: number;
  /** Whether the typechecks passed (a red one makes the run red, not the tests skipped). */
  readonly typechecksOk: boolean;
  readonly stop: StopFlag;
}

/** Creates the run folder and writes its pid, so pruning by another check skips it from its first moment. */
function markRunLive(runDir: string): void {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "pid"), String(process.pid));
}

/**
 * The test files of a run: the parts, then the serial files alone; the serial files start only after the last part
 * ended. The run's pid goes in `runDir/pid` so pruning skips it while it lives. Green removes the run folder; a red
 * one stays (the newest `WIDE_RED_RUNS_KEPT`, never a live one). A stop ends the run and nothing starts after it.
 */
export async function runTestParts(options: TestPartsOptions): Promise<{ ok: boolean }> {
  markRunLive(options.runDir);
  const fast = await import("./test-fast.js");
  const start = announced(options.start, options.say);
  const files = options.tests.filter((file) => !fast.SERIAL_TEST_FILE.test(file));
  const serial = options.tests.filter((file) => fast.SERIAL_TEST_FILE.test(file));
  const startedAt = performance.now();
  const parts = await testPhase(fast, options, files, options.parts, join(options.runDir, "tests"), start, options.stop);
  const serialRun = await testPhase(fast, options, serial, 1, join(options.runDir, "serial"), start, options.stop);
  const shards = [...parts, ...serialRun];
  const tested = shards.length > 0;
  const summary = fast.summaryLines(shards, performance.now() - startedAt, os.loadavg()[0], false, undefined, [], CHECK_NAMES);
  if (tested) for (const line of summary.lines) options.say(line);
  const ok = options.typechecksOk && (!tested || summary.ok) && !options.stop.stopped;
  if (!options.stop.stopped) {
    mkdirSync(dirname(options.timesPath), { recursive: true });
    const cases = shards.flatMap((shard) => shard.report?.cases ?? []);
    fast.writeTimes(options.timesPath, { ...options.times, ...fast.fileTimes(cases) });
  }
  if (ok) rmSync(options.runDir, { recursive: true, force: true });
  else pruneRedRuns(dirname(options.runDir), WIDE_RED_RUNS_KEPT);
  return { ok };
}

/**
 * `--wide`: the typechecks (`schedule.typecheckSlots` at once), then the test parts, then the serial files alone; each
 * phase starts only after the one before it ends, and a red typecheck does not stop the tests. A signal stops the run
 * and nothing starts after it.
 */
export async function runWideChecks(options: WideOptions): Promise<{ ok: boolean }> {
  markRunLive(options.runDir);
  const stop: StopFlag = { stopped: false };
  const unbind = stopOnSignal(stop, options.say);
  try {
    const fast = await import("./test-fast.js");
    const testFiles = options.tests.filter((file) => !fast.SERIAL_TEST_FILE.test(file)).length;
    const schedule = wideSchedule({ testFiles, cores: options.cores, freeGb: options.freeGb });
    const typecheckOk = await typecheckPhase(options, schedule.typecheckSlots, announced(options.start, options.say), stop);
    return await runTestParts({ ...options, parts: schedule.testParts, typechecksOk: typecheckOk, stop });
  } finally {
    unbind();
  }
}

/** The signals that stop a plain check's parts. */
export const KILLABLE_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * The starter of a plain check's test parts: each part is its own process group (`detached`), so a stop kills the part
 * and what it started (the grandchildren of `bun test`). SIGINT, SIGTERM and SIGHUP set `stop` and kill every live
 * group; `release` removes the three handlers once the run ends. SIGKILL cannot be caught: it leaves the parts running.
 */
export function killableStart(say: (line: string) => void, stop: StopFlag): { start: StartJob; release: () => void } {
  const live = new Set<number>();
  const onSignal = (signal: string): void => {
    const again = stop.stopped;
    if (!again) say(`check: ${signal} received: nothing more starts`);
    stop.stopped = true;
    for (const pid of live) {
      try {
        process.kill(-pid, again ? "SIGKILL" : "SIGTERM");
      } catch {
        // the group has already ended
      }
    }
  };
  const handlers = KILLABLE_SIGNALS.map((signal) => [signal, () => onSignal(signal)] as const);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  const start: StartJob = async (argv, logFile, cwd) => {
    if (stop.stopped) return 1;
    const log = openSync(logFile, "w");
    try {
      const child = Bun.spawn([...argv], { cwd, stdout: log, stderr: log, detached: true, env: { ...process.env } as Record<string, string> });
      live.add(child.pid);
      try {
        return await child.exited;
      } finally {
        live.delete(child.pid);
      }
    } finally {
      closeSync(log);
    }
  };
  return {
    start,
    release: () => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    },
  };
}
