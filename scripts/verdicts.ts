/**
 * The `verdicts` command, over the verdict store of `test:fast`. `audit` traces test files for the files they open
 * (`reads-audit.ts`), stores each audit under its audit id as its file finishes, and lists every read the test's key does
 * not cover; `--stale` and `--all` also list again the undeclared reads of the stored audits of the tests they wrote no audit for
 * (`undeclared reads: <n> test files`). Exit codes: 0 done; 1 only when an undeclared read was found, traced or stored; 2 for a usage error or a command that failed
 * (one `verdicts: <command> failed: <message>` line, also after undeclared reads); 129, 130 or 143 for a SIGHUP, SIGINT or
 * SIGTERM. A SIGHUP handler replaces the ignore that `nohup` sets, so an audit that must outlive its terminal starts under
 * `setsid` or as a background task; finished audits are kept, and `--stale` resumes. `report` prints the shadow-run gate,
 * `reset` removes the run records, `prune` drops old entries; each takes no argument.
 * `runVerdicts` takes the root, the environment and the clock, so a test runs it on a fixture tree. The audit ids read
 * that environment: the command passes `process.env`, which the traced child inherits, so the id covers the variables the closure names, as the child inherits them.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { isTestFile } from "./import-graph.ts";
import { traceFiles, type TraceResult } from "./reads-audit.ts";
import { auditId, changedIn, covered } from "./verdict-audit-id.ts";
import { keyFormat, keyOf, runtimeOf } from "./verdict-key.ts";
import { treeInputs, type Tree } from "./verdict-tree.ts";
import { markStaleAudit, prune, readAudit, reset, storeDir, writeAudit, type Audit } from "./verdict-store.ts";
import { reportLines } from "./verdict-report.ts";
import { attemptAll, unpass } from "./verdict-unpass.ts";

/** What one `runVerdicts` call works on: the tree, the environment and home its store is found from, the clock, the output. */
export interface VerdictsOptions {
  /** The repository root: the tree audited and the folder the store's default sits beside. */
  root: string;
  env: NodeJS.ProcessEnv;
  home: string;
  /** Milliseconds since the epoch; read once at the start of each command, the clock ages of the store are measured on. */
  clock: () => number;
  say: (line: string) => void;
}

const USAGE = "usage: bun run verdicts audit (--all | --stale | <file>...) [--lanes N] | report | reset | prune";
const DEFAULT_LANES = 2;
const UNDECLARED_SHOWN = 10;

interface AuditArgs {
  all: boolean;
  stale: boolean;
  files: string[];
  lanes: number;
}

/** The arguments of `audit`, or the message of what is wrong with them. */
function parseAudit(args: readonly string[]): AuditArgs | string {
  const parsed: AuditArgs = { all: false, stale: false, files: [], lanes: DEFAULT_LANES };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--all") parsed.all = true;
    else if (arg === "--stale") parsed.stale = true;
    else if (arg === "--lanes") {
      const lanes = Number(args[++i]);
      if (!Number.isInteger(lanes) || lanes < 1) return "--lanes takes a whole number of at least 1";
      parsed.lanes = lanes;
    } else if (arg.startsWith("--")) return `unknown option ${arg}`;
    else parsed.files.push(arg);
  }
  const chosen = [parsed.all, parsed.stale, parsed.files.length > 0].filter(Boolean).length;
  return chosen === 1 ? parsed : "audit takes exactly one of --all, --stale or test files";
}

/** The test files `audit` traces: every test of the tree, those with no fresh audit, or the named ones. */
function testsFor(parsed: AuditArgs, tree: Tree, dir: string, now: number, env: NodeJS.ProcessEnv): string[] | string {
  const every = [...tree.files].filter((file) => isTestFile(file)).sort();
  if (parsed.all) return every;
  if (parsed.stale) return every.filter((file) => readAudit(dir, auditId(tree, file, env), now) === null);
  const named = parsed.files.map((file) => posix.normalize(file));
  const unknown = named.find((file) => !tree.files.has(file) || !isTestFile(file));
  return unknown === undefined ? named : `not a test file of the tree: ${unknown}`;
}

/**
 * One `undeclared:` line: the first reads, a read the checkout does not hold marked, and the count. The checkout is the
 * disk, not the git listing: an ignored file is in it, so a read of one is a real read, not a leftover of the copy.
 */
function undeclaredLine(tree: Tree, test: string, reads: readonly string[]): string {
  const inCheckout = (path: string): boolean => existsSync(join(tree.root, path));
  const shown = reads.slice(0, UNDECLARED_SHOWN).map((path) => (inCheckout(path) ? path : `${path} [not in the real tree]`));
  const leftover = reads.some((path) => !inCheckout(path))
    ? "; not in the real tree: written in the copy by this test"
    : "";
  return `undeclared: ${test} <- ${shown.join(", ")} (${reads.length})${leftover}`;
}

/**
 * A test the audit traces: its audit id, its key and its base key (the key with no listed folder), null when it is not
 * storable. The key and base are those of the checkout as it stood when the id was read.
 */
interface FiledTest {
  readonly id: string;
  readonly key: string | null;
  readonly base: string | null;
}

/**
 * The filed entry of a test: the key with the folders of the audit stored under its id, whatever the audit's age (a pass
 * to remove may sit under a folder of an old or dated-ahead audit, and a fresh one is not needed to name it).
 */
function filedOf(tree: Tree, test: string, env: NodeJS.ProcessEnv, runtime: string, dir: string): FiledTest {
  const id = auditId(tree, test, env);
  const keyed = keyOf(tree, test, env, readAudit(dir, id, null)?.folders ?? [], runtime);
  return { id, key: keyed?.key ?? null, base: keyed?.base ?? null };
}

/**
 * A test that did not pass: its key's pass and the base's pass are removed and the base is marked (`unpass`), so no pass
 * of it stored before is served. Each refused step throws (`attemptAll`), so no audit is written for the file.
 */
function endPasses(dir: string, test: string, keys: FiledTest): void {
  unpass(dir, [keys.key, keys.base], keys.base, { file: test, commit: "audit", load: 0 });
}

/** The folders of an audit: the run's folders and the folder of each file it opened (`.` for the root), sorted and unique. */
function foldersOf(result: TraceResult): string[] {
  return [...new Set([...result.folders, ...result.files.map((file) => posix.dirname(file))])].sort();
}

/**
 * What one finished trace keeps and prints: its audit stored, its undeclared reads, and its red or not-passed verdict.
 * Returns whether it has undeclared reads. A trace that did not pass removes its passes and marks its base key, under the
 * keys of the checkout as it started and as it stands after the trace, so a pass stored before is not served (an audit
 * that did not pass is replaced by a passing one later; the mark is not). A refused removal or mark throws, and no audit is
 * written for the file. A trace whose copy differs from the tree its id came from keeps no audit: its reads are not those
 * the id names.
 */
function keepResult(
  tree: Tree,
  dir: string,
  filed: ReadonlyMap<string, FiledTest>,
  result: TraceResult,
  now: number,
  say: (line: string) => void,
  env: NodeJS.ProcessEnv,
): boolean {
  const entry = filed.get(result.file)!;
  if (!result.passed) {
    // The checkout as it stands after the trace: `changed` does not see every module a key covers, so the keys are read again.
    attemptAll([
      () => endPasses(dir, result.file, entry),
      () => {
        const after = treeInputs(tree.root);
        const moved = filedOf(after, result.file, env, runtimeOf(after), dir);
        if (moved.base !== entry.base) endPasses(dir, result.file, moved);
      },
    ]);
  }
  if (result.changed) {
    say(`changed during the audit: ${result.file} (no audit written)`);
    return false;
  }
  const reads = covered(tree, result.file, result.files);
  const audit: Audit = {
    at: now,
    file: result.file,
    passed: result.passed,
    cases: result.cases,
    skipped: result.skipped,
    files: result.files,
    folders: foldersOf(result),
    undeclared: reads,
  };
  writeAudit(dir, entry.id, audit);
  if (reads.length > 0) say(undeclaredLine(tree, result.file, reads));
  if (result.reason === "red") say(`red in the copy: ${result.file} (reason: red)`);
  else if (result.reason !== null) say(`not passed in the copy: ${result.file} (reason: ${result.reason})`);
  return reads.length > 0;
}

/** The undeclared reads an audit kept when its trace ran; an audit written before the field existed keeps none. */
function undeclaredOf(stored: Audit): string[] {
  if (!("undeclared" in stored) || !Array.isArray(stored.undeclared)) return [];
  return stored.undeclared.filter((path): path is string => typeof path === "string");
}

/**
 * The undeclared reads of the tests this run wrote no audit for (fresh, skipped or changed): the reads their stored audit
 * kept at trace time, filtered by the tree as it is now, so a read declared since is not listed and a read of a module no
 * longer imported is not listed at all (it was never kept). Prints each `undeclared:` line and returns how many tests it lists.
 */
function storedUndeclared(
  root: string,
  dir: string,
  env: NodeJS.ProcessEnv,
  now: number,
  audited: ReadonlySet<string>,
  say: (line: string) => void,
): number {
  const tree = treeInputs(root);
  let listed = 0;
  for (const test of [...tree.files].filter((file) => isTestFile(file)).sort()) {
    if (audited.has(test)) continue;
    const stored = readAudit(dir, auditId(tree, test, env), now);
    const reads = stored === null ? [] : covered(tree, test, undeclaredOf(stored));
    if (reads.length === 0) continue;
    say(undeclaredLine(tree, test, reads));
    listed++;
  }
  return listed;
}

/** Traces the chosen tests, keeping each as it finishes, and prints the undeclared reads and the runs not passed. */
async function audit(args: readonly string[], options: VerdictsOptions, dir: string, now: number): Promise<number> {
  const parsed = parseAudit(args);
  if (typeof parsed === "string") {
    options.say(parsed);
    options.say(USAGE);
    return 2;
  }
  const tree = treeInputs(options.root);
  const tests = testsFor(parsed, tree, dir, now, options.env);
  if (typeof tests === "string") {
    options.say(tests);
    return 2;
  }
  const runtime = runtimeOf(tree);
  const filed = new Map(tests.map((test) => [test, filedOf(tree, test, options.env, runtime, dir)] as const));
  const audited = new Set<string>();
  let undeclared = 0;
  // Each finished file is kept at once: a stop or a failure later in the run keeps the audits already made.
  await traceFiles({
    root: resolve(options.root),
    files: tests,
    lanes: parsed.lanes,
    say: options.say,
    changedIn: (copy) => changedIn(tree, copy),
    onResult: (result) => {
      if (!result.changed) audited.add(result.file);
      if (keepResult(tree, dir, filed, result, now, options.say, options.env)) undeclared++;
    },
  });
  // A run of every test or of the stale ones also lists the stored audits it did not make: a test kept by an earlier run.
  if (parsed.all || parsed.stale) {
    undeclared += storedUndeclared(options.root, dir, options.env, now, audited, options.say);
    if (undeclared > 0) options.say(`undeclared reads: ${undeclared} test files`);
  }
  if (parsed.stale) markStaleAudit(dir, now);
  return undeclared > 0 ? 1 : 0;
}

/** A command's failure as its one line: the message with each line break made a space. */
function failureLine(command: string | undefined, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `verdicts: ${command} failed: ${message.replace(/\r?\n/gu, " ")}`;
}

/** The work of one command; a throw from it reaches `runVerdicts`, which prints it as one line. */
async function dispatch(command: string | undefined, rest: readonly string[], options: VerdictsOptions): Promise<number> {
  const dir = storeDir(options.env, options.home);
  const now = options.clock();
  switch (command) {
    case "audit":
      return audit(rest, options, dir, now);
    case "report":
      if (rest.length > 0) return refuseArguments(command, options);
      for (const line of reportLines(dir, keyFormat(treeInputs(options.root)), now)) options.say(line);
      return 0;
    case "reset":
      if (rest.length > 0) return refuseArguments(command, options);
      reset(dir);
      options.say("verdict store: run records removed");
      return 0;
    case "prune":
      if (rest.length > 0) return refuseArguments(command, options);
      prune(dir, now);
      options.say("verdict store: pruned");
      return 0;
    default:
      options.say(USAGE);
      return 2;
  }
}

/** A command given an argument it takes none of: its message and the usage line, nothing read or removed. */
function refuseArguments(command: string, options: VerdictsOptions): number {
  options.say(`${command} takes no argument`);
  options.say(USAGE);
  return 2;
}

/** Runs the command named by the first argument; returns its exit code. A command that throws prints one line and exits 2. */
export async function runVerdicts(argv: readonly string[], options: VerdictsOptions): Promise<number> {
  const [command, ...rest] = argv;
  try {
    return await dispatch(command, rest, options);
  } catch (error) {
    options.say(failureLine(command, error));
    return 2;
  }
}

if (import.meta.main) {
  process.exit(
    await runVerdicts(process.argv.slice(2), {
      root: resolve(import.meta.dir, ".."),
      env: process.env,
      home: homedir(),
      clock: () => new Date().getTime(),
      say: (line) => console.log(line),
    }),
  );
}
