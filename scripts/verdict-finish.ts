/** The verdict store's work after a `test:fast` run (`finishRun`): verdicts, passes, fails, marks, run record. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ShardResult } from "./test-fast.ts";
import { ctimeOf, inputsOf, keyFormat, keyOf, runtimeOf, setsRetry } from "./verdict-key.ts";
import { treeInputs, type Tree } from "./verdict-tree.ts";
import { hasFail, markTime, prune, writeFail, writePass, writeRun, type RunFile } from "./verdict-store.ts";
import { FAIL_STORED, UNREADABLE_MARK, type Decision, type Run, type VerdictOptions } from "./verdict-decide.ts";
import { attemptAll, passRemovals, unpass } from "./verdict-unpass.ts";

export const PREFIX = "test:fast: verdict store:";
/** A helper folder at any depth: the repository keeps its shared test helpers under `src/test-support/`. */
const TEST_SUPPORT = /(?:^|\/)test-support\//u;

/** What a file's run left for the store, and the cases the shard reported for it. */
interface Judged {
  readonly cases: Cases;
  /** The fail, mark or store failure of a file that did not pass; null when it may be stored as a pass (needs the tree). */
  readonly early: Outcome | null;
}

type Cases = readonly { readonly failed: boolean; readonly skipped: boolean; readonly time: number }[];

interface Outcome {
  readonly red: boolean | "unknown";
  /**
   * What the run stored for the file: `red`, `stored`, `marked`, `no verdict`, `no key`, a refusal of the pass, or
   * `store failed` (a write or a removal, or the tree after the shards, failed).
   */
  readonly stored: string;
  readonly refusal: string | null;
}

const STORE_FAILED = "store failed";

/**
 * The run's shards checked and stored, and its record and prune written; returns the one summary line. A run that serves
 * nothing (`run.unserved`) writes no pass, record or prune, and returns its off line. A file that did not pass gets its
 * fail or mark first, before anything that can fail (a tree read, git, a pass). If a step fails, the record is still
 * written (best effort) and the first error is thrown, so the store says it is off and the run's reds are kept.
 */
export function finishRun(options: VerdictOptions, run: Run, shards: readonly ShardResult[]): string {
  const { judged, failure: judgeFailure } = judgeShards(options, run, shards);
  if (run.unserved !== null) return unservedLine(options, run, judged, judgeFailure);
  let failure: { readonly thrown: unknown } | null = judgeFailure;
  const files: RunFile[] = [];
  if (failure === null) {
    try {
      const tree = treeInputs(options.root);
      const runtime = runtimeOf(tree);
      markMoved(options, run, tree, runtime, judged);
      const loadEnd = options.load();
      const finish: Finish = { options, run, tree, runtime, loadEnd, retriesInBunfig: retriesInBunfig(options.root) };
      for (const decision of run.decisions) files.push(recordOf(finish, decision, judged.get(decision)));
      writeRun(options.dir, {
        at: run.startAt,
        commit: run.commit,
        mode: run.mode,
        format: keyFormat(tree),
        loadStart: run.loadStart,
        loadEnd,
        cores: options.cores,
        files,
      });
      prune(options.dir, options.now());
    } catch (thrown) {
      failure = { thrown };
    }
  }
  if (failure !== null) {
    for (const decision of run.decisions.slice(files.length)) files.push(recordAfterFailure(decision, judged.get(decision)));
    writeRecordAfterFailure(options, run, files);
    throw failure.thrown;
  }
  const skips = run.decisions.filter((decision) => decision.wouldSkip).length;
  const total = run.decisions.length;
  return run.mode === "shadow"
    ? `${PREFIX} shadow, would skip ${skips} of ${total} files (ran all)`
    : `${PREFIX} skip, skipped ${skips} of ${total} files from the store`;
}

/**
 * The end of a run that serves nothing: no pass, no run record, no prune. Its reds and marks were still written by
 * `judgeShards`, and a moved input is marked here. The first error of those writes is thrown, and the caller prints the
 * store's off line with it; with no error the line names the probe's reason.
 */
function unservedLine(
  options: VerdictOptions,
  run: Run,
  judged: ReadonlyMap<Decision, Judged>,
  judgeFailure: { readonly thrown: unknown } | null,
): string {
  attemptAll([
    () => {
      if (judgeFailure !== null) throw judgeFailure.thrown;
    },
    () => {
      const tree = treeInputs(options.root);
      markMoved(options, run, tree, runtimeOf(tree), judged);
    },
  ]);
  return `${PREFIX} off (${run.unserved})`;
}

/**
 * The first step of `finishRun`: each run file's verdict from its shard, with the fail, mark or store failure of a file that
 * did not pass written first. `failure` is the first error thrown by those writes, or null.
 */
function judgeShards(
  options: VerdictOptions,
  run: Run,
  shards: readonly ShardResult[],
): { readonly judged: ReadonlyMap<Decision, Judged>; readonly failure: { readonly thrown: unknown } | null } {
  const judged = new Map<Decision, Judged>();
  let failure: { readonly thrown: unknown } | null = null;
  for (const decision of run.decisions) {
    if (!isRan(run, decision)) continue;
    const shard = shards.find((found) => found.files.includes(decision.file));
    const cases = casesOf(shard, decision.file);
    const verdict = unpassedVerdict(shard, cases);
    let early: Outcome | null = null;
    if (verdict !== null) {
      // A fail of a file no case of which failed (a shard that exited 1 without one) is kept, but its red stays unknown.
      const red = cases.some((testCase) => testCase.failed) ? true : "unknown";
      try {
        early = { red, stored: verdict === "red" ? writeRed(options, run, decision) : markUnpassed(options, run, decision), refusal: null };
      } catch (thrown) {
        failure ??= { thrown };
        early = { red, stored: STORE_FAILED, refusal: null };
      }
    }
    judged.set(decision, { cases, early });
  }
  return { judged, failure };
}

interface Finish {
  readonly options: VerdictOptions;
  readonly run: Run;
  readonly tree: Tree;
  readonly runtime: string;
  readonly loadEnd: number;
  readonly retriesInBunfig: boolean;
}

function skippedRecord(decision: Decision): RunFile {
  return {
    file: decision.file,
    key: decision.key,
    wouldSkip: decision.wouldSkip,
    passCommit: decision.passCommit,
    ran: false,
    red: false,
    seconds: 0,
    why: decision.why,
    parts: decision.parts,
    stored: "not run",
  };
}

function isRan(run: Run, decision: Decision): boolean {
  return run.mode === "shadow" || !decision.wouldSkip;
}

function casesOf(shard: ShardResult | undefined, file: string): Cases {
  return shard?.report?.cases.filter((testCase) => testCase.file === file) ?? [];
}

/**
 * The verdict a shard gives a file before the tree is read: `red` (a case failed, or the shard exited non-zero with no case
 * of the file), `mark` (no report, or the shard exited non-zero with cases of the file that passed), or null when the file
 * passed and may be stored as a pass. A shard with a report, exit not 0 and no case of the file keeps its fail.
 */
function unpassedVerdict(shard: ShardResult | undefined, cases: Cases): "red" | "mark" | null {
  if (cases.some((testCase) => testCase.failed)) return "red";
  // No report: the shard died before it said how the file did, so a pass stored before is no longer served.
  if (shard === undefined || shard.report === null) return "mark";
  if (shard.exit === 0) return null;
  // The shard failed and holds no case of this file: a file with no case cannot be told from one that failed to load.
  if (cases.length === 0) return "red";
  // The shard failed after this file's passed cases: a late failure of the file cannot be ruled out, so it is marked.
  return "mark";
}

/** The record of a file of a run: what pass one left for it, or the pass it may be stored as (pass two). */
function recordOf(finish: Finish, decision: Decision, judged: Judged | undefined): RunFile {
  if (judged === undefined) return skippedRecord(decision);
  return ranRecord(decision, judged.early ?? passOutcome(finish, decision, judged.cases), judged.cases);
}

/** The record of a file after the run failed: what pass one left for it; a file that was not stored as a pass says so. */
function recordAfterFailure(decision: Decision, judged: Judged | undefined): RunFile {
  if (judged === undefined) return skippedRecord(decision);
  return ranRecord(decision, judged.early ?? { red: false, stored: STORE_FAILED, refusal: null }, judged.cases);
}

function ranRecord(decision: Decision, outcome: Outcome, cases: Cases): RunFile {
  return {
    file: decision.file,
    key: decision.key,
    wouldSkip: decision.wouldSkip,
    passCommit: decision.passCommit,
    ran: true,
    red: outcome.red,
    seconds: cases.reduce((sum, testCase) => sum + testCase.time, 0),
    // A run that passed and was not stored says why here: the condition the pass failed (plan a1-6 step 5).
    why: outcome.refusal ?? decision.why,
    parts: decision.parts,
    stored: outcome.stored,
  };
}

/** A file whose shard passed: stored as a pass when no refusal keeps it out. `no key` when there is no key to store under. */
function passOutcome(finish: Finish, decision: Decision, cases: Cases): Outcome {
  if (decision.key === null) return { red: false, stored: "no key", refusal: null };
  const refusal = passRefusal(finish, decision, cases);
  if (refusal !== null) return { red: false, stored: refusal, refusal };
  const seconds = cases.reduce((sum, testCase) => sum + testCase.time, 0);
  writePass(finish.options.dir, decision.key, { file: decision.test, commit: finish.run.commit, seconds, load: finish.loadEnd });
  return { red: false, stored: "stored", refusal: null };
}

/**
 * The record of a run that failed after its shards, best effort: its own failure is swallowed, since the run's first error
 * is the one reported. The record's format is the tree the run started with, and its load end is its start.
 */
function writeRecordAfterFailure(options: VerdictOptions, run: Run, files: readonly RunFile[]): void {
  try {
    writeRun(options.dir, {
      at: run.startAt,
      commit: run.commit,
      mode: run.mode,
      format: keyFormat(run.tree),
      loadStart: run.loadStart,
      loadEnd: run.loadStart,
      cores: options.cores,
      files: [...files],
    });
  } catch {
    // The store itself is what failed: nothing more is written here.
  }
}

/**
 * The keys whose passes go when the file did not pass: the audit's key, the base key, and the key of a stored audit that
 * cannot serve (`staleKey`: its pass is removed, nothing is stored under it).
 */
function keysOf(decision: Decision): string[] {
  return [decision.key, decision.base, decision.staleKey].filter((key): key is string => key !== null);
}

/**
 * A run that cannot say its file passed: its passes are removed and the mark goes under its base (`unpass`), so a pass of
 * these inputs stored before is not served (a pass written later is). Returns `marked`, or `no verdict` with no base.
 */
function markUnpassed(options: VerdictOptions, run: Run, decision: Decision): "marked" | "no verdict" {
  return unpass(options.dir, keysOf(decision), decision.base, { file: decision.test, commit: run.commit, load: run.loadStart });
}

/**
 * A file that did not pass is also marked under the base key of its inputs as they stand after the run: a shard may have run
 * other content than the run started with, and a pass of that content stored before must not stay served. A file whose
 * inputs did not move, or that has no key after the run, is left as it is.
 */
function markMoved(options: VerdictOptions, run: Run, tree: Tree, runtime: string, judged: ReadonlyMap<Decision, Judged>): void {
  const steps: (() => void)[] = [];
  for (const decision of run.decisions) {
    if (judged.get(decision)?.early == null) continue;
    // The key is made inside its step: a key that throws (an input unreadable after the run) drops only its own mark.
    steps.push(() => {
      const after = keyOf(tree, decision.test, options.env, decision.folders, runtime);
      if (after === null || after.base === decision.base) return;
      markUnpassed(options, run, { ...decision, key: after.key, base: after.base });
    });
  }
  attemptAll(steps);
}

/**
 * A red file's fail is stored under the audit's key and under the base key, so no later run serves it. The passes of those
 * keys and of a stale audit's key are removed first, and a fail is written for each of the two keys whatever a removal does.
 * Returns `red` when a fail was stored, `no key` when neither key exists.
 */
function writeRed(options: VerdictOptions, run: Run, decision: Decision): "red" | "no key" {
  const info = { file: decision.test, commit: run.commit, load: run.loadStart };
  const failKeys = [decision.key, decision.base].filter((key): key is string => key !== null);
  attemptAll([...passRemovals(options.dir, keysOf(decision)), ...failKeys.map((key) => () => writeFail(options.dir, key, info))]);
  return failKeys.length === 0 ? "no key" : "red";
}

/** The first condition that keeps a passed file out of the store, or null when it may be stored. */
function passRefusal(
  finish: Finish,
  decision: Decision,
  cases: readonly { readonly skipped: boolean }[],
): string | null {
  const { options, run, tree } = finish;
  if (decision.refusal !== null) return decision.refusal;
  if ([decision.base, decision.key].some((key) => key !== null && hasFail(options.dir, key))) return FAIL_STORED;
  if (cases.length === 0) return "no case";
  if (cases.length !== decision.auditCases) return "case count differs from the audit";
  if (cases.some((testCase) => testCase.skipped)) return "a case skipped";
  if (run.loadStart > options.cores || finish.loadEnd > options.cores) return "load above the cores";
  if (finish.retriesInBunfig || usesRetry(tree, decision.test)) return "retry or repeats option";
  const afterKey = keyOf(tree, decision.test, options.env, decision.folders, finish.runtime);
  if (afterKey === null || afterKey.key !== decision.key) return "key changed during the run";
  if (firstChangedSince(tree, inputsOf(tree, decision.test).files, run.startAt) !== null) return "an input changed during the run";
  const folder = firstFolderChangedSince(tree, decision.folders, run.startAt);
  if (folder !== null) return `a listed folder changed during the run: ${folder}`;
  // A mark of these inputs was written while this run ran (another run's red, or an audit that did not pass): a pass written
  // now would be later than it. Read last, so the least time is left for a mark to arrive before the pass is written.
  const marked = decision.base === null ? null : markTime(options.dir, decision.base);
  if (marked === Number.POSITIVE_INFINITY) return UNREADABLE_MARK;
  if (marked !== null && marked >= run.startAt) return "marked by a red during the run";
  return null;
}

/** Whether the test or a helper under `test-support/` it loads sets a retry or repeat option. */
function usesRetry(tree: Tree, test: string): boolean {
  return inputsOf(tree, test).files.some(
    (file) => (file === test || TEST_SUPPORT.test(file)) && setsRetry(tree, file),
  );
}

function retriesInBunfig(root: string): boolean {
  const file = join(root, "bunfig.toml");
  return existsSync(file) && /\bretry\b/u.test(readFileSync(file, "utf8"));
}

/**
 * The first of the input files whose ctime is after the run started, or `null`. A file's ctime moves with an edit and a
 * revert. A file that is gone has no ctime and is not an input change here: a gone input changes the key.
 */
function firstChangedSince(tree: Tree, paths: readonly string[], startAt: number): string | null {
  return paths.find((path) => {
    const ctime = ctimeOf(tree, path);
    return ctime !== null && ctime > startAt;
  }) ?? null;
}

/**
 * The first listed folder that changed during the run, or `null`. A folder's ctime moves with an entry added or removed in
 * it. A folder with no ctime is gone from the checkout, which is a change too: a folder made and removed during the run
 * would otherwise look unchanged.
 */
function firstFolderChangedSince(tree: Tree, folders: readonly string[], startAt: number): string | null {
  return folders.find((folder) => {
    const ctime = ctimeOf(tree, folder);
    return ctime === null || ctime > startAt;
  }) ?? null;
}
