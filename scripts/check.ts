/**
 * `bun run check`: the quick loop. Typechecks the projects with changed files or with files importing them (type-only
 * imports included), and runs the tests next to the changed files (`x.ts` → `x.test.ts`) plus the tests that load
 * them through up to `IMPORTER_DEPTH` importers (`--depth <n>`; `--depth 0` = next-to only): uncommitted work by
 * default (a clean tree whose base is HEAD fails: a check of nothing is not a pass), `bun run check origin/main` for the whole
 * branch. A changed data file (a scenario YAML...) counts as a change
 * of the module declaring that it reads it (`// check-reads: <glob>`, `scripts/data-readers.ts`): its importers' tests run.
 * A test that names a changed file in a string (an `--eval` probe, a spawned driver) counts as its importer too, never
 * as an import: it adds tests and never drops one the imports select. The quick check runs one `bun test` for up to 15
 * non-serial test files; from 16 (on 8 cores or more) the files run as parts side by side (`checkParts`).
 * `bun run test` (`--all`): every project present in this checkout (the monitor is not in every one); arguments after
 * `--all` go to its `bun test` call (`bun run test -- --coverage`). It queues for the unit slot as `test:fast` does
 * (the same lock; `--no-slot` skips the queue). `--types-only` runs its typechecks alone, `--tests-only` its suite alone.
 * `bun run check --wide`: the same selection, run side by side: the typechecks a few at a time (memory allowing), then
 * the test files in parts (`runShards`, `test-fast.ts`), then the `*.serial.test.ts` files alone; each phase starts
 * after the one before it. Its own lock (`MINE_AI_CHECK_WIDE_LOCK`, else `~/.cache/mine-ai/check-wide.lock`), never the
 * `test:fast` one.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import * as os from "node:os";
import { join, resolve } from "node:path";
import { enforceModules } from "./modules-guard.ts";
import { aliasesFromPackageJson, buildReverseGraph, IMPORTER_DEPTH, IMPORTER_TEST_CAP, projectsImporting, testsReachedBy, type ReverseGraph, type TestsReached } from "./import-graph.js";
import { dataReadReport, malformedReport, planDataReads, unmatchedReport, type DataReadPlan } from "./data-readers.js";
import { configFiles, configTypechecks, TSCONFIG_FILE, tsconfigExtends } from "./tsconfig-selection.js";
import { DEFAULT_TEST_TIMEOUT_MS } from "./test-limit.js";
import { needsSlot, releaseHolder, runInSlot, slotLockPath, TEST_FAST_SLOT, writeHolder, type SlotNames } from "./test-fast-slot.js";
import { WIDE_RUNS_DIR, WIDE_SLOT, WIDE_TIMES_FILE, availableGb, checkParts, killableStart, runTestParts, runWideChecks, wideLockPath } from "./check-wide.js";
import { readTimes, SERIAL_TEST_FILE, startToLog } from "./test-fast.js";

export const PROJECTS: readonly { readonly dir: string; readonly typecheck: string; readonly tests: readonly string[] }[] = [
  { dir: "src/", typecheck: "typecheck", tests: ["./src"] },
  { dir: "scenarios/", typecheck: "typecheck:scenarios", tests: ["./scenarios/src", "./scenarios/default"] },
  { dir: "tests/", typecheck: "typecheck:tests", tests: ["./tests"] },
  { dir: "brain/", typecheck: "typecheck:brain", tests: ["./brain"] },
  { dir: "launcher/", typecheck: "typecheck:launcher", tests: ["./launcher"] },
  { dir: "monitor/", typecheck: "typecheck:monitor", tests: ["./monitor"] },
  { dir: "scripts/", typecheck: "typecheck:scripts", tests: ["./scripts"] },
];

/**
 * A worktree's `.git` is a file `gitdir: <path>`; created from Windows the path is `D:/...`, which git inside WSL cannot
 * resolve ("not a git repository"). Then the Windows git (`git.exe`, reachable from WSL by interop) is the one that works.
 */
export function gitProgram(root: string = process.cwd()): "git" | "git.exe" {
  const dotGit = join(root, ".git");
  try {
    if (!statSync(dotGit).isFile()) return "git";
    return /^gitdir:\s*[A-Za-z]:[\\/]/u.test(readFileSync(dotGit, "utf8")) ? "git.exe" : "git";
  } catch {
    return "git";
  }
}

export function missingGitMessage(program: string): string {
  return `check: cannot run ${program}. This worktree's .git file holds a Windows gitdir that WSL git cannot read, so the Windows git (git.exe) is needed on the WSL PATH; refusing to report "no changed file".`;
}

export interface ParsedCheckArgs {
  readonly base: string | undefined;
  readonly depth: number;
  readonly wide: boolean;
}

/** `check [<base>] [--depth <n>] [--wide]`; throws on a `--depth` that is not a whole number and on any other `--x`, by name. */
export function parseCheckArgs(args: readonly string[]): ParsedCheckArgs {
  let base: string | undefined;
  let depth = IMPORTER_DEPTH;
  let wide = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--wide") {
      wide = true;
    } else if (arg === "--depth") {
      const value = args[++i];
      if (value === undefined || !/^\d+$/u.test(value)) throw new Error(`check: --depth needs a whole number, got ${value ?? "nothing"}`);
      depth = Number(value);
    } else if (arg.startsWith("--")) {
      throw new Error(`check: unknown argument ${arg} (use --wide, --depth <n> or a base)`);
    } else {
      base = arg;
    }
  }
  return { base, depth, wide };
}

/**
 * The line for a run that found no changed file: with a base that is HEAD itself (and no uncommitted work, which
 * this line does not check) it says the check checked nothing; otherwise the old line.
 */
export function nothingToCheckLine(base: string | undefined, head: string, mergeBase: string, changedCount: number): string | undefined {
  if (changedCount > 0) return undefined;
  if (base !== undefined && mergeBase === head) return `check: ${base} is at HEAD and nothing is uncommitted: NOTHING CHECKED`;
  return "check: no changed TypeScript file";
}

/** The refusal of a check of nothing: a clean tree checked against HEAD would pass with no file looked at. */
export function nothingCheckedRefusal(baseSha: string, headSha: string, changedCount: number): string | undefined {
  if (changedCount !== 0 || baseSha !== headSha) return undefined;
  return "check: nothing is uncommitted and the base is HEAD: NOTHING CHECKED. Name the branch your work was cut from: bun run check <base>";
}

/** The lines `check` prints about the importer tests before running them. */
export function importerReport(reached: TestsReached, unparsed: readonly string[]): string[] {
  const direct = reached.tests.filter((entry) => entry.depth <= 1).length;
  const dropped = reached.dropped > 0 ? `, ${reached.dropped} dropped over the cap of ${IMPORTER_TEST_CAP}: bun run test for all` : "";
  const lines = [`check: importers: ${reached.tests.length} test file(s) (${direct} changed or direct, ${reached.tests.length - direct} at depth 2 or more${dropped})`];
  if (reached.depthOneOverCap) lines.push(`check: depths 0 and 1 alone are ${direct} test files, over the cap of ${IMPORTER_TEST_CAP}`);
  if (reached.stringOnly > 0) {
    lines.push(`check: ${reached.stringOnly} test file(s) reached only through a string path (a name in its source, not an import): run by check`);
  }
  for (const entry of reached.tests) lines.push(`  ${entry.file} <- ${entry.from} (${entry.depth})`);
  for (const file of reached.outsideSuite) lines.push(`check: ${file} is reached but outside bun run test: not run`);
  for (const file of unparsed) lines.push(`check: cannot parse ${file}: its imports are not followed`);
  return lines;
}

function git(...args: string[]): string[] {
  const program = gitProgram();
  let result: Bun.SyncSubprocess<"pipe", "pipe">;
  try {
    result = Bun.spawnSync([program, ...args], { stdout: "pipe", stderr: "pipe" });
  } catch {
    console.error(missingGitMessage(program));
    process.exit(1);
  }
  if (!result.success) {
    console.error(`check: ${program} ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
    process.exit(1);
  }
  return result.stdout.toString().split("\n").map((line) => line.replace(/\r$/u, "")).filter((line) => line.length > 0);
}

function run(command: string[], env?: Record<string, string>): boolean {
  console.log(`$ ${command.join(" ")}`);
  // A copy of the live environment: Bun passes the startup environment when `env` is missing, so a deleted variable would reach the child.
  return Bun.spawnSync(command, { stdout: "inherit", stderr: "inherit", env: env ?? { ...process.env } as Record<string, string> }).success;
}

/** The environment of `--all`'s typechecks: TypeScript 6, as CI runs them (`scripts/tsc.ts`). */
export function allTypecheckEnv(base: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) if (value !== undefined) env[name] = value;
  env.MINE_AI_TSC = "6";
  return env;
}

function inProject(file: string): boolean {
  return PROJECTS.some((project) => file.startsWith(project.dir));
}

/** Every path changed since `base` plus untracked ones, deleted paths included (a rename gives its old path too). */
function changedPaths(base: string): string[] {
  return [...new Set([...git("diff", "--name-only", "--no-renames", base), ...git("ls-files", "--others", "--exclude-standard")])];
}

/** The changed `.ts`/`.tsx`/`.json` paths inside the projects. */
function projectPaths(paths: readonly string[]): string[] {
  return paths.filter((file) => /\.(ts|tsx|json)$/u.test(file) && inProject(file));
}

/** The typechecks the changed configs select; the tsconfig files are read only when a changed one can pull in others. */
function configSelection(changedRaw: readonly string[], projectDirs: readonly string[]): ReturnType<typeof configTypechecks> {
  if (!changedRaw.some((file) => TSCONFIG_FILE.test(file))) return configTypechecks(changedRaw, new Map(), projectDirs);
  const files = git("ls-files", "--cached", "--others", "--exclude-standard").filter((file) => TSCONFIG_FILE.test(file) && existsSync(file));
  const { extendsOf, unparsed } = tsconfigExtends(new Map(files.map((file) => [file, readFileSync(file, "utf8")] as const)));
  for (const file of unparsed) console.log(`check: cannot parse ${file}: the configs extending it are not followed`);
  return configTypechecks(changedRaw, extendsOf, projectDirs);
}

/** Every tracked or untracked file (a tracked file deleted in the tree included). */
function repositoryFiles(): string[] {
  return git("ls-files", "--cached", "--others", "--exclude-standard");
}

/** The reverse import graph of the projects' sources, each read once; `deleted` stay resolvable. */
function repositoryGraph(files: readonly string[], deleted: readonly string[]): ReverseGraph {
  const present = files.filter((file) => inProject(file) && existsSync(file));
  const sources = new Map(present.filter((file) => /\.tsx?$/u.test(file)).map((file) => [file, readFileSync(file, "utf8")] as const));
  const known = new Set([...present, ...deleted]);
  return buildReverseGraph(sources, { known, aliases: aliasesFromPackageJson(JSON.parse(readFileSync("package.json", "utf8"))) });
}

/** The project sources naming the marker (one `git grep`, so a change with no source file reads none of the others). */
function declaringSources(): Map<string, string> {
  const files = git("grep", "-l", "--untracked", "-e", "check-reads", "--", "*.ts", "*.tsx").filter((file) => inProject(file) && existsSync(file));
  return new Map(files.map((file) => [file, readFileSync(file, "utf8")] as const));
}

/**
 * What the changed paths select among the declared data readers; a malformed declaration ends the run. A changed
 * `.ts` file is not printed: it is an importer origin already (a source scan declares `src/**` and would list every change).
 */
function dataReadsOrExit(changedRaw: readonly string[], files: readonly string[]): DataReadPlan {
  const plan = planDataReads(changedRaw, declaringSources(), files);
  for (const line of malformedReport(plan.malformed)) console.error(line);
  if (plan.malformed.length > 0) process.exit(1);
  for (const line of unmatchedReport(plan.unmatched)) console.log(line);
  const shown = plan.reads.filter((read) => !/\.tsx?$/u.test(read.data));
  if (shown.length > 0) console.log(`check: ${new Set(shown.map((read) => read.data)).size} changed data file(s) read by a declared reader`);
  for (const line of dataReadReport(shown)) console.log(line);
  return plan;
}

/** Test paths of projects present in this checkout. */
export function suiteTestPaths(): string[] {
  return PROJECTS.filter((project) => existsSync(project.dir)).flatMap((project) => project.tests);
}

/** Path prefixes of suite test paths, including `scenarios/src/` and `scenarios/default/`. */
export function suiteTestRoots(): string[] {
  return suiteTestPaths().map((path) => `${path.slice(2)}/`);
}

/** `x.test.ts` beside each changed `x.ts` (a changed test is itself), inside the suite's test paths only: `check` runs no test CI does not. */
export function siblingTests(changedSources: readonly string[], testRoots: readonly string[]): string[] {
  return changedSources
    .map((file) => (file.includes(".test.") ? file : file.replace(/\.(tsx?)$/u, ".test.$1")))
    .filter((file) => testRoots.some((root) => file.startsWith(root)));
}

/** `repositoryGraph` for the changed files, with the time it took. */
function timedRepositoryGraph(files: readonly string[], changedAll: readonly string[]): ReverseGraph {
  const startedAt = performance.now();
  const graph = repositoryGraph(files, changedAll.filter((file) => !existsSync(file)));
  console.log(`check: import graph built in ${((performance.now() - startedAt) / 1000).toFixed(1)} s`);
  return graph;
}

/** The tests loading the changed files through importers, printed with their origin; empty at depth 0. */
function importerTests(changed: readonly string[], graph: ReverseGraph, depth: number, testRoots: readonly string[]): string[] {
  if (depth === 0) return [];
  const reached = testsReachedBy(changed, graph, { depth, cap: IMPORTER_TEST_CAP, testRoots });
  for (const line of importerReport(reached, graph.unparsed)) console.log(line);
  return reached.tests.map((entry) => entry.file);
}

/**
 * The typecheck scripts to run, in project order: the projects holding a changed `.ts` file, then those a changed config
 * selects (`configs`: project dir -> reason, from `configTypechecks`), then those importing a changed file
 * (`importing`: project dir -> one importer; owner 2026-10-21 Q1: a `src/` change can break `tests/` types).
 */
export function typecheckPlan(
  changedSources: readonly string[],
  importing: ReadonlyMap<string, string>,
  configs: ReadonlyMap<string, string> = new Map(),
): { script: string; reason: string }[] {
  return PROJECTS.flatMap((project) => {
    if (changedSources.some((file) => file.startsWith(project.dir))) return [{ script: project.typecheck, reason: "changed" }];
    const configReason = configs.get(project.dir);
    if (configReason !== undefined) return [{ script: project.typecheck, reason: configReason }];
    const importer = importing.get(project.dir);
    return importer === undefined ? [] : [{ script: project.typecheck, reason: `${importer} imports a changed file` }];
  });
}

/**
 * Every `bun test` call of check: the suite's 30 s limit first (Bun 1.4.2 applies the preload default to the first file
 * only), then the test paths, then the arguments given after `--all` (`--coverage ...` in CI).
 */
function bunTestCommand(testPaths: readonly string[], extraArgs: readonly string[]): string[] {
  return ["bun", "test", "--timeout", String(DEFAULT_TEST_TIMEOUT_MS), ...testPaths, ...extraArgs];
}

/** The `--all` suite's `bun test` call (`bun run test [-- <bun test args>]`): every test root, then the extra arguments. */
export function suiteTestCommand(testRoots: readonly string[], extraArgs: readonly string[]): string[] {
  return bunTestCommand(testRoots, extraArgs);
}

/** The quick loop's `bun test` call: the changed files' test files, each as `./<file>`. */
export function importerTestCommand(testFiles: readonly string[]): string[] {
  return bunTestCommand(testFiles.map((file) => `./${file}`), []);
}

/** The part of `--all` a run does: every typecheck and the suite (`all`), only the typechecks (`types`), only the suite (`tests`). */
export type CheckPhase = "all" | "types" | "tests";

/** What `check` runs: the quick loop, or `--all` (`bun run test`) with its own `--no-slot`; the other arguments go to `bun test`. */
export type CheckRun =
  | { readonly mode: "quick" }
  | { readonly mode: "all"; readonly slot: boolean; readonly phase: CheckPhase; readonly testArgs: readonly string[] };

/** Throws on `--types-only` with `--tests-only`, and on `--types-only` with a test argument (it would reach nothing). */
export function checkRun(argv: readonly string[]): CheckRun {
  if (argv[0] !== "--all") return { mode: "quick" };
  const rest = argv.slice(1);
  const typesOnly = rest.includes("--types-only");
  const testsOnly = rest.includes("--tests-only");
  if (typesOnly && testsOnly) throw new Error("check: --types-only and --tests-only together run nothing");
  const testArgs = rest.filter((arg) => !["--no-slot", "--types-only", "--tests-only"].includes(arg));
  if (typesOnly && testArgs.length > 0) throw new Error(`check: --types-only takes no ${testArgs[0]}`);
  const phase: CheckPhase = typesOnly ? "types" : testsOnly ? "tests" : "all";
  return { mode: "all", slot: !rest.includes("--no-slot"), phase, testArgs };
}

/** The command that runs `--all` in the slot: this script again, with the same arguments (a queued run has no `--no-slot`). */
export function queuedAllCommand(argv: readonly string[]): string[] {
  return [process.execPath, import.meta.path, ...argv];
}

/**
 * `--all` in this process: every typecheck (`types`, `all`), then the suite (`tests`, `all`); 1 at the first failure.
 * `step` runs each command with its environment (`run` by default).
 */
export function runAllHere(
  testArgs: readonly string[],
  phase: CheckPhase,
  step: (command: string[], env?: Record<string, string>) => boolean = run,
): number {
  if (phase !== "tests") {
    const present = PROJECTS.filter((project) => existsSync(project.dir));
    for (const project of present) {
      if (!step(typecheckCommand(project.typecheck), allTypecheckEnv())) return 1;
    }
    if (phase === "types") return 0;
  }
  return step(suiteTestCommand(suiteTestPaths(), testArgs)) ? 0 : 1;
}

export interface AllRunSlot {
  readonly slot: boolean;
  /** The slot the run queues for: `test:fast`'s for `--all`, `--wide`'s own. */
  readonly names: SlotNames;
  readonly env: NodeJS.ProcessEnv;
  readonly lock: string;
  readonly say: (line: string) => void;
  /** The command that runs the suite in the slot: this script again, which runs it with the slot held. */
  readonly queued: readonly string[];
  /** The run in this process (the suite, or `--wide`). */
  readonly here: () => number | Promise<number>;
}

/**
 * `bun run test` queues for the unit slot as `test:fast` does (`runInSlot`, the same lock); `--wide` queues for its own
 * slot the same way. Its exit is the run's exit. `--no-slot`, and a run already holding its slot (its flag set to 1),
 * run `here` at once.
 */
export function runAllInSlot(options: AllRunSlot): Promise<number> {
  if (!needsSlot(options.slot, options.env, options.names)) return Promise.resolve(options.here());
  return runInSlot(options.queued, options.lock, options.env, options.say, options.names);
}

/** `run`, naming this process in the lock's holder file first when it is the queued run (so a waiter says whom it waits for). */
function holdingSlot(lock: string, root: string, slot: boolean, names: SlotNames, run: () => number | Promise<number>): () => number | Promise<number> {
  return () => {
    if (slot && process.env[names.held] === "1") {
      writeHolder(lock, root);
      process.once("exit", () => releaseHolder(lock));
    }
    return run();
  };
}

function parsedArgsOrExit(): ParsedCheckArgs {
  try {
    return parseCheckArgs(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

/** What a run checks: its typechecks and test files (`tests` relative), the count for the last line, and whether the no-test line is left out. */
export interface Selection {
  readonly typechecks: readonly { readonly script: string; readonly reason: string }[];
  readonly tests: string[];
  readonly changedCount: number;
  readonly quietWithoutTests: boolean;
}

/** The selection of the quick loop and `--wide`: the lines printed while choosing; undefined when nothing to check (its line printed). */
function selectChecks(args: ParsedCheckArgs): Selection | undefined {
  const head = git("rev-parse", "HEAD")[0] ?? "HEAD";
  const base = args.base === undefined ? head : git("merge-base", "HEAD", args.base)[0] ?? "HEAD";
  const changedRaw = changedPaths(base);
  const refusal = nothingCheckedRefusal(base, head, changedRaw.length);
  if (refusal !== undefined) {
    console.error(refusal);
    process.exit(1);
  }
  const idle = nothingToCheckLine(args.base, head, base, changedRaw.length);
  if (idle !== undefined) {
    console.log(idle);
    return undefined;
  }
  const files = repositoryFiles();
  const dataReads = dataReadsOrExit(changedRaw, files);
  const changedAll = projectPaths(changedRaw);
  const changed = changedAll.filter((file) => /\.(ts|tsx)$/u.test(file) && existsSync(file));
  const present = PROJECTS.filter((project) => existsSync(project.dir)).map((project) => project.dir);
  const config = configSelection(changedRaw, present);
  if (changedAll.length === 0 && config.reasons.size === 0 && dataReads.reads.length === 0) {
    console.log(
      args.base === undefined
        ? "check: no changed TypeScript file among the uncommitted files (committed work: bun run check <base>)"
        : "check: no changed TypeScript file",
    );
    return undefined;
  }
  if (config.pointer !== undefined) console.log(config.pointer);
  const graph = changedAll.length === 0 && dataReads.reads.length === 0 ? undefined : timedRepositoryGraph(files, changedAll);
  const testRoots = suiteTestRoots();
  // A data file's reader starts the importer walk only: it is never in `changed`, so a data change runs no typecheck.
  const importerTestFiles = graph === undefined ? [] : importerTests([...changedAll, ...dataReads.starts], graph, args.depth, testRoots);
  const tests = [...new Set([...siblingTests([...changed, ...dataReads.starts], testRoots), ...importerTestFiles])].filter(existsSync);
  const importing = graph === undefined ? new Map<string, string>() : projectsImporting(changedAll, graph, PROJECTS.map((project) => project.dir));
  return {
    typechecks: typecheckPlan(changed, importing, config.reasons),
    tests,
    changedCount: new Set([...changedAll, ...configFiles(changedRaw), ...dataReads.reads.map((read) => read.data)]).size,
    quietWithoutTests: config.pointer !== undefined,
  };
}

function finalLine(selection: Selection, testCount: number, ok: boolean): string {
  return `check: ${selection.changedCount} changed file(s), ${testCount} test file(s): ${ok ? "OK" : "FAILED"}`;
}

/**
 * One typecheck script's command. No build info: with `--incremental` TypeScript does not check again a file that uses a
 * changed global without importing its declaring file, so a red could show as OK (facts `test-speed-and-load.md`, "No build info in any check").
 */
export function typecheckCommand(script: string): string[] {
  return ["bun", "run", "--silent", script];
}

/** The quick check's typecheck commands, in order: one `typecheckCommand` per selected project. */
export function quickTypecheckCommands(typechecks: Selection["typechecks"]): string[][] {
  return typechecks.map((check) => typecheckCommand(check.script));
}

/** The test parts of a plain check's selected files: `checkParts` over the non-serial ones (1 runs the one `bun test`). */
export function plainTestParts(tests: readonly string[], cores: number): number {
  return checkParts(tests.filter((file) => !SERIAL_TEST_FILE.test(file)).length, cores);
}

/** The plain check's test files in `parts` parts (`runTestParts`), each part its own process group; true when green. */
async function runPlainTests(root: string, tests: readonly string[], parts: number, typechecksOk: boolean): Promise<boolean> {
  mkdirSync(join(root, WIDE_RUNS_DIR), { recursive: true });
  const stop = { stopped: false };
  const killable = killableStart(console.log, stop);
  try {
    const result = await runTestParts({
      root,
      runDir: mkdtempSync(join(root, WIDE_RUNS_DIR, "run-")),
      tests: tests.map((file) => `./${file}`),
      times: readTimes(join(root, WIDE_TIMES_FILE)),
      timesPath: join(root, WIDE_TIMES_FILE),
      parts,
      typechecksOk,
      stop,
      start: killable.start,
      say: console.log,
    });
    return result.ok;
  } finally {
    killable.release();
  }
}

/** The line a run with no test file prints, unless the config pointer already said why. */
function noTestsSay(selection: Selection): void {
  if (!selection.quietWithoutTests) console.log("check: no test file next to or importing the changed files (bun run test for everything)");
}

/** Why a typecheck runs, unless its project simply holds a changed file. */
function sayReason(typecheck: Selection["typechecks"][number]): void {
  if (typecheck.reason !== "changed") console.log(`check: ${typecheck.script}: ${typecheck.reason}`);
}

/** `--wide` in this process: the selection of the quick loop, run side by side. */
async function runWideHere(args: ParsedCheckArgs, root: string): Promise<number> {
  const selection = selectChecks(args);
  if (selection === undefined) return 0;
  selection.typechecks.forEach(sayReason);
  if (selection.tests.length === 0) noTestsSay(selection);
  mkdirSync(join(root, WIDE_RUNS_DIR), { recursive: true });
  const result = await runWideChecks({
    root,
    runDir: mkdtempSync(join(root, WIDE_RUNS_DIR, "run-")),
    typechecks: selection.typechecks,
    tests: selection.tests.map((file) => `./${file}`),
    times: readTimes(join(root, WIDE_TIMES_FILE)),
    cores: os.availableParallelism(),
    freeGb: availableGb(),
    start: startToLog,
    typecheckArgv: typecheckCommand,
    say: console.log,
    timesPath: join(root, WIDE_TIMES_FILE),
  });
  console.log(finalLine(selection, selection.tests.length, result.ok));
  return result.ok ? 0 : 1;
}

async function main(): Promise<never> {
  if (!enforceModules(resolve(import.meta.dir, ".."))) process.exit(1);
  const root = join(import.meta.dir, "..");
  let allRun: CheckRun;
  try {
    allRun = checkRun(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
  if (allRun.mode === "all") {
    const lock = slotLockPath(process.env, os.homedir());
    const here = holdingSlot(lock, root, allRun.slot, TEST_FAST_SLOT, () => runAllHere(allRun.testArgs, allRun.phase));
    process.exit(
      await runAllInSlot({ slot: allRun.slot, names: TEST_FAST_SLOT, env: process.env, lock, say: console.log, queued: queuedAllCommand(process.argv.slice(2)), here }),
    );
  }
  // The quick loop and `--wide` typecheck with TypeScript 7 (the default): a MINE_AI_TSC set in the shell is dropped here.
  delete process.env.MINE_AI_TSC;
  const args = parsedArgsOrExit();
  if (args.wide) {
    const lock = wideLockPath(process.env, os.homedir());
    const here = holdingSlot(lock, root, true, WIDE_SLOT, () => runWideHere(args, root));
    process.exit(
      await runAllInSlot({ slot: true, names: WIDE_SLOT, env: process.env, lock, say: console.log, queued: [process.execPath, import.meta.path, ...process.argv.slice(2)], here }),
    );
  }
  const selection = selectChecks(args);
  if (selection === undefined) process.exit(0);
  let ok = true;
  // The typechecks come first, so a typecheck's reason prints just before its own command.
  for (const [index, command] of quickTypecheckCommands(selection.typechecks).entries()) {
    const typecheck = selection.typechecks[index];
    if (typecheck !== undefined) sayReason(typecheck);
    ok = run(command) && ok;
  }
  if (selection.tests.length > 0) {
    const parts = plainTestParts(selection.tests, os.availableParallelism());
    // One part is the one `bun test` as before; more run as parts side by side. A red typecheck still runs the tests.
    ok =
      parts === 1 ? run(importerTestCommand(selection.tests)) && ok : (await runPlainTests(root, selection.tests, parts, ok)) && ok;
  }
  if (selection.tests.length === 0) noTestsSay(selection);
  console.log(finalLine(selection, selection.tests.length, ok));
  process.exit(ok ? 0 : 1);
}

if (import.meta.main) void main();
