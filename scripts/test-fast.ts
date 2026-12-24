/**
 * `bun run test:fast`: the unit suite of `bun run test` (the same test paths of `PROJECTS` in `scripts/check.ts`, the
 * projects present in this checkout), with no typecheck, split over several `bun test` processes (default
 * `min(12, floor(parallelism / 2))`, 12 being the audit's best measured on 24 threads, `test-audit.md:101`; `--shards N`
 * overrides). Its pass count compares one to one with a plain `bun test` junit report. Arguments after `--` go to every
 * shard's `bun test` (write `bun run test:fast --shards 2 -- -t name`: `bun run` takes the first `--` itself; a `-t`
 * run passes when some shard ran a match and fails when none did). Each run keeps its folder `.tmp/test-fast/run-<id>/`
 * (shard reports and logs) and reads and rewrites `.tmp/test-fast/times.json`, the seconds each file took when it last
 * ran (a file a run did not run keeps its old time), to plan the next run's shards; a `-t` run leaves it as it was (its skipped cases would time every file at ~0 s).
 * One run at a time per machine: a run queues for the unit slot (`flock` on `MINE_AI_TEST_SLOT_LOCK`, else
 * `~/.cache/mine-ai/test-fast.lock`) and says whom it waits for; `--no-slot` skips the queue.
 * A `*.serial.test.ts` file (one that runs a host program, such as ISCC) is left to `bun run test`: under the parallel
 * shards its child process timed out (WSL interop `accept4 failed 110`); the summary names the files left out.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { needsSlot, parentAlive, releaseHolder, runInSlot, slotLockPath, slotWaitSeconds, writeHolder } from "./test-fast-slot.js";
export { needsSlot, releaseHolder, runInSlot, slotLockPath, writeHolder } from "./test-fast-slot.js";
import { PROJECTS } from "./check.js";
import { DEFAULT_TEST_TIMEOUT_MS } from "./test-limit.js";

export interface JunitCase {
  readonly file: string;
  readonly name: string;
  readonly time: number;
  readonly failed: boolean;
  readonly skipped: boolean;
}

export interface JunitReport {
  readonly tests: number;
  readonly failures: number;
  readonly skipped: number;
  readonly cases: readonly JunitCase[];
}

export interface ShardResult {
  readonly exit: number;
  readonly given: number;
  readonly report: JunitReport | null;
  readonly logFile: string;
  readonly logTail: string;
  /** The test files this shard was given (its bin). */
  readonly files: readonly string[];
}

/**
 * What a caller decides around a run. `before` gets the files found, the arguments after `--` and `--no-store`, and
 * returns the files to run (it runs with the unit slot held); `after` gets the shards and returns lines to print after
 * the summary (an empty run prints only these).
 */
export interface RunHooks {
  before(files: string[], passThrough: string[], noStore: boolean): { run: string[] };
  after(shards: readonly ShardResult[]): { lines: string[] };
}

const TEST_FILE = /(\.test|_test|\.spec|_spec)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/u;
const MONITOR_LINK = ".agent/monitor/";

/** A test file that runs a host program: `bun run test` runs it, `test:fast` leaves it out. */
export const SERIAL_TEST_FILE = /\.serial\.test\.ts$/u;

/** The test files Bun would run under `testPaths` (relative to `root`), as `./` paths in the spelling given, minus the serial ones. */
export function testFiles(root: string, testPaths: readonly string[]): string[] {
  return allTestFiles(root, testPaths).filter((file) => !SERIAL_TEST_FILE.test(file));
}

/** The serial test files under `testPaths`, which `test:fast` leaves out (`./` paths, as `testFiles`). */
export function serialFiles(root: string, testPaths: readonly string[]): string[] {
  return allTestFiles(root, testPaths).filter((file) => SERIAL_TEST_FILE.test(file));
}

function allTestFiles(root: string, testPaths: readonly string[]): string[] {
  const found: string[] = [];
  for (const testPath of testPaths) collectTestFiles(root, testPath, found);
  return found.sort();
}

function collectTestFiles(root: string, relDir: string, found: string[]): void {
  const dir = join(root, relDir);
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const rel = join(relDir, entry.name);
    if (entry.isDirectory()) collectTestFiles(root, rel, found);
    else if (TEST_FILE.test(entry.name)) found.push(`./${rel}`);
  }
}

/** The key `bun test` was given for a junit `file` attribute: `.agent/monitor/x` is `./monitor/x` (a linked folder). */
export function junitFileKey(file: string): string {
  if (file.startsWith(MONITOR_LINK)) return `./monitor/${file.slice(MONITOR_LINK.length)}`;
  return file.startsWith("./") ? file : `./${file}`;
}

/** Seconds per file: the sum of its cases' times. */
export function fileTimes(cases: readonly { readonly file: string; readonly time: number }[]): Record<string, number> {
  const times: Record<string, number> = {};
  for (const testCase of cases) times[testCase.file] = (times[testCase.file] ?? 0) + testCase.time;
  return times;
}

/**
 * Greedy: longest weight first, each onto the lightest shard (ties: lowest index). A file's weight is its time when
 * timed, else its bytes times the median seconds per byte of the timed files, else its bytes.
 */
export function planShards(
  files: readonly { readonly file: string; readonly bytes: number }[],
  times: Readonly<Record<string, number>>,
  shards: number,
): string[][] {
  const count = Math.min(shards, files.length);
  if (count < 1) return [];
  const perByte = median(
    files
      .filter((item) => Object.hasOwn(times, item.file) && item.bytes > 0)
      .map((item) => times[item.file] / item.bytes),
  );
  const weigh = (item: { readonly file: string; readonly bytes: number }): number => {
    if (Object.hasOwn(times, item.file)) return times[item.file];
    return perByte === undefined ? item.bytes : item.bytes * perByte;
  };
  const ordered = files
    .map((item, index) => ({ file: item.file, weight: weigh(item), index }))
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  const bins: string[][] = Array.from({ length: count }, () => []);
  const loads: number[] = Array.from({ length: count }, () => 0);
  for (const item of ordered) {
    let lightest = 0;
    for (let i = 1; i < count; i++) if (loads[i] < loads[lightest]) lightest = i;
    bins[lightest].push(item.file);
    loads[lightest] += item.weight;
  }
  return bins.filter((bin) => bin.length > 0);
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Totals from the root `<testsuites>` attributes; each case with its `./` key, seconds and failed flag. */
export function readJunit(xml: string): JunitReport {
  const root = /<testsuites\b([^>]*)>/u.exec(xml);
  const totals = root === null ? {} : attributes(root[1]);
  const cases: JunitCase[] = [];
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gu)) {
    const attrs = attributes(match[1]);
    cases.push({
      file: junitFileKey(attrs.file ?? ""),
      name: unescapeXml(attrs.name ?? ""),
      time: Number(attrs.time ?? "0"),
      failed: /<(failure|error)\b/u.test(match[2] ?? ""),
      skipped: /<skipped\b/u.test(match[2] ?? ""),
    });
  }
  return {
    tests: Number(totals.tests ?? "0"),
    failures: Number(totals.failures ?? "0"),
    skipped: Number(totals.skipped ?? "0"),
    cases,
  };
}

function attributes(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of text.matchAll(/([\w:-]+)="([^"]*)"/gu)) found[match[1]] = match[2];
  return found;
}

const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/gu, (whole, entity: string) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return XML_ENTITIES[entity] ?? whole;
  });
}

/** The words a summary uses for its run: `test:fast` over shards; `check` over test parts. */
export interface SummaryNames {
  readonly label: string;
  readonly unit: string;
}

const TEST_FAST_NAMES: SummaryNames = { label: "test:fast", unit: "shards" };

/**
 * The summary of the shards: the first line counts the tests of the reports; then each failed case as
 * `(fail) <file> > <name>` and each shard that did not run clean. `ok` is false on any of those.
 */
export function summaryLines(
  shards: readonly ShardResult[],
  wallMs: number,
  load: number,
  filtered = false,
  slotWaitS?: number,
  leftOut: readonly string[] = [],
  names: SummaryNames = TEST_FAST_NAMES,
): { lines: string[]; ok: boolean } {
  const problems: string[] = [];
  let ok = true;
  let tests = 0;
  let failures = 0;
  let skipped = 0;
  let slowest = 0;
  shards.forEach((shard, index) => {
    if (shard.report === null) {
      ok = false;
      problems.push(`shard ${index}: no report (exit ${shard.exit})`, ...shard.logTail.split("\n").filter(Boolean));
      return;
    }
    const { report } = shard;
    tests += report.tests;
    failures += report.failures;
    skipped += report.skipped;
    slowest = Math.max(slowest, report.cases.reduce((sum, testCase) => sum + testCase.time, 0));
    if (shard.exit !== 0) {
      ok = false;
      problems.push(`shard ${index}: exit ${shard.exit} (log ${shard.logFile})`);
    }
    if (shard.given > 0 && report.tests === 0) {
      ok = false;
      problems.push(`shard ${index}: report with no test (log ${shard.logFile})`);
    }
    if (report.failures > 0 && !report.cases.some((testCase) => testCase.failed)) {
      ok = false;
      problems.push(`shard ${index}: report counts ${report.failures} failures, none named (log ${shard.logFile})`);
    }
    for (const testCase of report.cases) {
      if (testCase.failed) {
        ok = false;
        problems.push(`(fail) ${testCase.file} > ${testCase.name}`);
      }
    }
  });
  const pass = tests - failures - skipped;
  if (filtered && ok && pass === 0) {
    ok = false;
    problems.push("no test matched the filter (every case skipped)");
  }
  const waited = slotWaitS === undefined ? "" : `, slot wait ${slotWaitS.toFixed(1)} s`;
  const summary =
    `${names.label}: ${tests} tests, ${pass} pass, ${failures} fail, ${skipped} skip in ${(wallMs / 1000).toFixed(1)} s ` +
    `(${shards.length} ${names.unit}, slowest ${slowest.toFixed(1)} s, load ${load.toFixed(2)}${waited})`;
  const serialLine =
    leftOut.length === 0
      ? []
      : [`${names.label}: left out ${leftOut.length} serial file(s), run by bun run test: ${leftOut.join(", ")}`];
  return { lines: [summary, ...serialLine, ...problems], ok };
}

/** `min(12, floor(parallelism / 2))`, at least 1. */
export function defaultShardCount(parallelism: number): number {
  return Math.max(1, Math.min(12, Math.floor(parallelism / 2)));
}

export const RUNS_DIR = ".tmp/test-fast";
const TIMES_FILE = `${RUNS_DIR}/times.json`;
const LOG_TAIL_LINES = 40;

/**
 * `--shards N` (a whole number of 1 or more), `--no-slot` and `--no-store` before `--`; the arguments after `--` go to
 * every shard's `bun test`. `slot` is false with `--no-slot`: the run does not queue for the unit slot. `noStore` is
 * true with `--no-store`, which a caller's `before` hook reads.
 */
export function parseArgs(
  argv: readonly string[],
  parallelism: number,
): { shards: number; passThrough: string[]; slot: boolean; noStore: boolean } {
  const dash = argv.indexOf("--");
  const before = dash < 0 ? argv : argv.slice(0, dash);
  const passThrough = dash < 0 ? [] : argv.slice(dash + 1);
  const slot = !before.includes("--no-slot");
  const noStore = before.includes("--no-store");
  const own = before.filter((arg) => arg !== "--no-slot" && arg !== "--no-store");
  const at = own.indexOf("--shards");
  if (at < 0) {
    if (own.length > 0) throw new Error(`test:fast: unknown argument ${own[0]} (use --shards N, then -- for bun test)`);
    return { shards: defaultShardCount(parallelism), passThrough, slot, noStore };
  }
  const value = Number(own[at + 1]);
  if (own.length !== 2 || !Number.isInteger(value) || value < 1) {
    throw new Error(`test:fast: --shards takes a whole number of 1 or more, got "${own[at + 1] ?? ""}"`);
  }
  return { shards: value, passThrough, slot, noStore };
}

/** Whether the arguments for `bun test` hold a test-name filter: `-t name`, `-t=name`, `-tname` (Bun reads all three), `--test-name-pattern name` or `=name`. */
export function isFiltered(passThrough: readonly string[]): boolean {
  return passThrough.some((arg) => /^(-t|--test-name-pattern(=|$))/u.test(arg));
}

/**
 * The arguments after `--`, as each shard's `bun test` gets them. A filtered run adds `--pass-with-no-tests`: Bun 1.4.2
 * exits 1 for a process whose files hold no match, and most shards hold none (`summaryLines` fails the run when no
 * shard matched).
 */
export function shardArguments(passThrough: readonly string[]): string[] {
  // Bun 1.4.2 resets the preload's limit after the first file; the CLI default persists across files (2026-11-16).
  const args = ["--timeout", String(DEFAULT_TEST_TIMEOUT_MS), ...passThrough];
  return isFiltered(passThrough) ? [...args, "--pass-with-no-tests"] : args;
}

/**
 * The times to keep after a run. A filtered run times only the cases it ran: every other case is skipped at ~0 s, so
 * its times would plan the next run on one shard; it leaves the old times. Any other run keeps the old time of each
 * file it did not run (a `before` hook may run fewer files than there are).
 */
export function nextTimes(
  old: Record<string, number>,
  cases: readonly { readonly file: string; readonly time: number }[],
  filtered: boolean,
): Record<string, number> {
  return filtered ? old : { ...old, ...fileTimes(cases) };
}

/** The seconds per file kept in `times.json` (`{}` when there is none or it cannot be read). */
export function readTimes(path: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
  } catch {
    return {};
  }
}

/** The times whose file is still in the tree: a deleted or renamed file's time would plan the next run for a file that is gone. */
function existingTimes(root: string, times: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(times).filter(([file]) => existsSync(join(root, file))));
}

export function writeTimes(path: string, times: Record<string, number>): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(times, null, 2)}\n`);
  renameSync(temp, path);
}

function logTail(path: string): string {
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf8").split("\n").slice(-LOG_TAIL_LINES).join("\n");
}

/** Runs one child: its argv, the file its output goes to, and its folder. Resolves to the exit code when it ends. */
export type StartJob = (argv: readonly string[], logFile: string, cwd: string) => Promise<number>;

/** The default `StartJob`: a child with its stdout and stderr in `logFile`, awaited to its exit code. */
export async function startToLog(argv: readonly string[], logFile: string, cwd: string): Promise<number> {
  const log = openSync(logFile, "w");
  try {
    return await Bun.spawn([...argv], { cwd, stdout: log, stderr: log, env: { ...process.env } as Record<string, string> }).exited;
  } finally {
    closeSync(log);
  }
}

export interface ShardsOptions {
  readonly root: string;
  /** The test files (`./` paths) to split, each read for its size. */
  readonly files: readonly string[];
  readonly shards: number;
  readonly passThrough: readonly string[];
  /** The folder the shard logs and junit reports go to; it exists already. */
  readonly runDir: string;
  /** The seconds per file of a past run, which plan the shards (`planShards`). */
  readonly times: Readonly<Record<string, number>>;
  readonly start?: StartJob;
}

export interface ShardsRun {
  readonly shards: ShardResult[];
  readonly wallMs: number;
}

/**
 * The shards in parallel, each a `bun test` with a junit report `shard-<i>.xml` and a log `shard-<i>.log` in `runDir`;
 * resolves when all have ended. `start` runs each child (`startToLog` by default).
 */
export async function runShards(options: ShardsOptions): Promise<ShardsRun> {
  const sized = options.files.map((file) => ({ file, bytes: statSync(join(options.root, file)).size }));
  const plan = planShards(sized, options.times, options.shards);
  const start = options.start ?? startToLog;
  const started = performance.now();
  const exits = await Promise.all(
    plan.map((bin, index) =>
      start(
        [
          process.execPath,
          "test",
          ...bin,
          "--reporter=junit",
          `--reporter-outfile=${join(options.runDir, `shard-${index}.xml`)}`,
          ...shardArguments(options.passThrough),
        ],
        join(options.runDir, `shard-${index}.log`),
        options.root,
      ),
    ),
  );
  const wallMs = performance.now() - started;
  const shards = plan.map((bin, index): ShardResult => {
    const report = join(options.runDir, `shard-${index}.xml`);
    const log = join(options.runDir, `shard-${index}.log`);
    return {
      exit: exits[index],
      given: bin.length,
      report: existsSync(report) ? readJunit(readFileSync(report, "utf8")) : null,
      logFile: log,
      logTail: logTail(log),
      files: bin,
    };
  });
  return { shards, wallMs };
}

/** One run under `root` over the files of `testPaths`: what `main` runs once it holds the slot. */
export interface SelectedRun {
  readonly root: string;
  readonly testPaths: readonly string[];
  readonly args: { readonly shards: number; readonly passThrough: readonly string[]; readonly noStore: boolean };
  readonly hooks?: RunHooks;
  readonly start?: StartJob;
  /** The seconds this run waited for the unit slot, for its summary line. */
  readonly slotWait?: number;
}

/** Prints each line with console.log. */
function printAll(lines: readonly string[]): void {
  for (const line of lines) console.log(line);
}

/**
 * One run, the caller holding the unit slot: `hooks.before` picks the files (none run: `hooks.after` prints, exit 0),
 * the shards run them in parallel, each a `bun test` with a junit report, then the summary, the hook's lines and the
 * times, which keep the old time of each file not run that is still in the tree.
 */
export async function runSelected(run: SelectedRun): Promise<number> {
  const { root, args, hooks } = run;
  const files = testFiles(root, run.testPaths);
  const serial = serialFiles(root, run.testPaths);
  if (files.length === 0) {
    console.log("test:fast: no test file under the projects present");
    return 1;
  }
  const chosen = hooks === undefined ? files : hooks.before(files, [...args.passThrough], args.noStore).run;
  if (chosen.length === 0) {
    printAll(hooks?.after([]).lines ?? []);
    return 0;
  }
  const oldTimes = readTimes(join(root, TIMES_FILE));
  const filtered = isFiltered(args.passThrough);
  mkdirSync(join(root, RUNS_DIR), { recursive: true });
  const runDir = mkdtempSync(join(root, RUNS_DIR, "run-"));
  const load = os.loadavg()[0];
  const { shards, wallMs } = await runShards({
    root,
    files: chosen,
    shards: args.shards,
    passThrough: args.passThrough,
    runDir,
    times: oldTimes,
    start: run.start,
  });
  const { lines, ok } = summaryLines(shards, wallMs, load, filtered, run.slotWait, serial);
  printAll(lines);
  console.log(`test:fast: run folder ${runDir}`);
  printAll(hooks?.after(shards).lines ?? []);
  writeTimes(join(root, TIMES_FILE), existingTimes(root, nextTimes(oldTimes, shards.flatMap((shard) => shard.report?.cases ?? []), filtered)));
  return ok ? 0 : 1;
}

/**
 * `test:fast` as a command: the slot, then `runSelected` over the test paths of the projects present. `hooks` and
 * `self` serve a caller that wraps it: `self` is the file that `runInSlot` starts again, which must call `main` with the
 * same hooks, since a run that queued for the slot goes on in that child.
 */
export async function main(argv: readonly string[], hooks?: RunHooks, self = import.meta.path): Promise<number> {
  const root = join(import.meta.dir, "..");
  const options = parseArgs(argv, os.availableParallelism());
  const lock = slotLockPath(process.env, os.homedir());
  if (needsSlot(options.slot, process.env)) {
    return runInSlot([process.execPath, self, ...argv], lock, process.env, console.log);
  }
  if (process.env.MINE_AI_TEST_SLOT_HELD === "1") {
    if (!parentAlive(process.env.MINE_AI_TEST_SLOT_PARENT)) {
      console.log("test:fast: the run that asked for the slot is gone, nothing run");
      return 0;
    }
    writeHolder(lock, root);
    process.once("exit", () => releaseHolder(lock));
  }
  const present = PROJECTS.filter((project) => existsSync(join(root, project.dir)));
  const testPaths = present.flatMap((project) => project.tests);
  return runSelected({ root, testPaths, args: options, hooks, slotWait: slotWaitSeconds(process.env) });
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
