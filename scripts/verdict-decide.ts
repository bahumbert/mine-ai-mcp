/** The verdict store's decisions before a `test:fast` run (`startRun`): key, audit, served pass. */
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitProgram } from "./check.ts";
import { RUNS_DIR } from "./test-fast.ts";
import { auditId, covered, linkedModule } from "./verdict-audit-id.ts";
import { inputsOf, keyOf, runtimeOf, type Env } from "./verdict-key.ts";
import { treeInputs, type Tree } from "./verdict-tree.ts";
import { hasFail, markedSince, markTime, readAudit, servable, type Audit } from "./verdict-store.ts";

export type StoreMode = "shadow" | "skip";

export interface VerdictOptions {
  readonly root: string;
  readonly env: Env;
  readonly mode: StoreMode;
  /** The store folder (`storeDir`); a file in its place turns the store off. */
  readonly dir: string;
  /** Milliseconds since the epoch: ages and the run's start come from it. */
  readonly now: () => number;
  /** The 1-minute load average, read at the start and at the end of a run. */
  readonly load: () => number;
  readonly cores: number;
  /** `checkModules` unless a test injects its own answer. */
  readonly modules?: (root: string) => { ok: boolean; line: string };
  /** `probeWrite` unless a test injects its own write probe: it throws when the store folder cannot be written. */
  readonly probe?: (dir: string) => void;
}

/** Writes and removes an empty file in the store folder (made if absent): throws when the folder cannot take a write. */
export function probeWrite(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `probe-${process.pid}`);
  writeFileSync(file, "");
  unlinkSync(file);
}

/** What the store decided for one file before the run: its key, and whether a pass can be served. */
export interface Decision {
  /** The file as `test:fast` names it (`./src/x.test.ts`). */
  readonly file: string;
  /** The repository path of the file. */
  readonly test: string;
  readonly key: string | null;
  /** The key with no listed folder: where a fail of these inputs is stored, whatever folders the audit lists. */
  readonly base: string | null;
  /** The key with the folders of a stored audit that cannot serve (too old or dated ahead): removals only, `key` stays null. */
  readonly staleKey: string | null;
  readonly parts: Record<string, string> | null;
  /** The folders of the audit that serves, or of the stored audit that cannot (`staleKey`), or none. */
  readonly folders: readonly string[];
  readonly auditCases: number;
  readonly wouldSkip: boolean;
  readonly passCommit: string | null;
  /** Why the audit or a stored fail keeps the file out of the store (null when it does not). */
  readonly refusal: string | null;
  /** The first condition that failed (`pass served` when it can be served). */
  readonly why: string;
}

/** One run with the store on, from `before` to `after`. */
export interface Run {
  readonly mode: StoreMode;
  readonly tree: Tree;
  readonly runtime: string;
  readonly commit: string;
  readonly startAt: number;
  readonly loadStart: number;
  readonly decisions: readonly Decision[];
  /** Why the store serves nothing this run (its folder refuses a write), or null when it serves. */
  readonly unserved: string | null;
}

/**
 * Starts a run with the store on. With `unserved` set, no file is served: each decision says it would not be skipped, and the
 * run's end writes the store's off line instead of passes or records (`finishRun`).
 */
export function startRun(options: VerdictOptions, files: readonly string[], unserved: string | null = null): Run {
  const tree = treeInputs(options.root);
  const runtime = runtimeOf(tree);
  // The runner's own output folder is made before the start, so its first creation is not a change during the run.
  mkdirSync(join(options.root, RUNS_DIR), { recursive: true });
  const startAt = options.now();
  const loadStart = options.load();
  const decisions = files.map((file) => {
    const decided = decide(options, tree, runtime, file);
    return unserved === null ? decided : { ...decided, wouldSkip: false };
  });
  return { mode: options.mode, tree, runtime, commit: headCommit(options.root), startAt, loadStart, decisions, unserved };
}

function headCommit(root: string): string {
  const done = Bun.spawnSync([gitProgram(root), "rev-parse", "HEAD"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return done.success ? done.stdout.toString().trim() : "no-commit";
}

function repoPath(file: string): string {
  return file.replace(/^\.\//u, "");
}

/** The first condition that keeps a file from a served pass, or `pass served` (the file would be skipped). */
function decide(options: VerdictOptions, tree: Tree, runtime: string, file: string): Decision {
  const test = repoPath(file);
  const none = {
    file,
    test,
    key: null,
    base: null,
    staleKey: null,
    parts: null,
    folders: [],
    auditCases: 0,
    passCommit: null,
    wouldSkip: false,
    refusal: null,
  };
  const inputs = inputsOf(tree, test);
  if (!inputs.storable) return { ...none, why: `not storable: ${inputs.why[0] ?? "unknown"}` };
  const id = auditId(tree, test, options.env);
  const audit = readAudit(options.dir, id, options.now());
  // The base key is taken with no listed folder even without an audit: a red run stores its fail under it.
  const keyed = keyOf(tree, test, options.env, audit?.folders ?? [], runtime);
  if (keyed === null) return { ...none, why: "not storable" };
  const withBase = { ...none, base: keyed.base };
  if (audit === null) return { ...withBase, ...staleAudit(options, tree, test, id, runtime), why: "no audit" };
  const decided = {
    ...withBase,
    key: keyed.key,
    parts: { ...keyed.parts },
    folders: audit.folders,
    auditCases: audit.cases,
  };
  const refusal = auditRefusal(tree, test, audit) ?? (hasFail(options.dir, keyed.base) ? FAIL_STORED : null);
  if (refusal !== null) return { ...decided, refusal, why: refusal };
  const pass = servable(options.dir, keyed.key, options.now(), keyed.base);
  if (pass === null) {
    const why =
      markTime(options.dir, keyed.base) === Number.POSITIVE_INFINITY
        ? UNREADABLE_MARK
        : markedSince(options.dir, keyed.key, keyed.base)
          ? MARKED_PASS
          : "no pass in the store";
    return { ...decided, why };
  }
  return { ...decided, passCommit: pass.commit, wouldSkip: true, why: "pass served" };
}

/**
 * The stored audit that cannot serve (too old or dated ahead), when one is stored: its folders, and the key with them
 * (`staleKey`). A file that did not pass loses that key's pass, and `markMoved` finds the pass of inputs that moved during the run.
 */
function staleAudit(
  options: VerdictOptions,
  tree: Tree,
  test: string,
  id: string,
  runtime: string,
): Pick<Decision, "staleKey" | "folders"> {
  const stored = readAudit(options.dir, id, null);
  if (stored === null) return { staleKey: null, folders: [] };
  return { staleKey: keyOf(tree, test, options.env, stored.folders, runtime)?.key ?? null, folders: stored.folders };
}

/** The reason a fail of the file's inputs (stored under the base key) keeps it out, whatever folders its audit lists. */
export const FAIL_STORED = "a fail of these inputs is stored";

/** The reason a mark that cannot be read keeps a pass out: its time is unknown, so no pass can be told later than it. */
export const UNREADABLE_MARK = "a mark that cannot be read";

/**
 * The reason a pass older than the base key's mark is not served. The mark is written by `unpass` (`verdict-unpass.ts`), for a
 * red with no failed case, a red of inputs that moved during its run (`markMoved`), or an audit that did not pass (`endPasses`).
 */
const MARKED_PASS = "marked by a red, no pass since";

function auditRefusal(tree: Tree, test: string, audit: Audit): string | null {
  if (!audit.passed) return "audit did not pass";
  if (audit.skipped > 0) return "audit has skipped cases";
  if (linkedModule(tree, test) !== null) return "code reached through a link";
  if (covered(tree, test, audit.files).length > 0) return "audit opened a file outside the key";
  return null;
}
