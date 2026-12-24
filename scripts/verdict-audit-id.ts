/** What an audit is filed under and checked against: the audit id, the files it hashes, its copy check and its links. */
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  auditedOf,
  closureOf,
  contentOf,
  declaredOf,
  envPart,
  existsPart,
  forgetPresence,
  hashFiles,
  inputsOf,
  matching,
  realPathOf,
  sha1,
  type Env,
} from "./verdict-key.ts";
import { CODE, reach, stat, treeInputs, type Tree } from "./verdict-tree.ts";

/** Settings a test can read undeclared (Bun loads `.env*`); `auditId` hashes them. */
const SETTINGS = ["package.json", "bunfig.toml", "**/tsconfig*.json", ".env*"];
/** The trace's own modules: a fix to the trace re-audits every test, and no key changes (`auditId`). */
const TRACE_MODULES = ["scripts/reads-audit.ts", "scripts/reads-watch.ts", "scripts/verdicts.ts"];

/** A tree's settings and trace lists, memoised on the tree (they are read by every audit id of the tree). */
const memos = new WeakMap<Tree, { settings?: readonly string[]; trace?: readonly string[] }>();

/** The memo of a tree's settings and trace lists, created on first use. */
function auditMemoOf(tree: Tree): { settings?: readonly string[]; trace?: readonly string[] } {
  let memo = memos.get(tree);
  if (memo === undefined) {
    memo = {};
    memos.set(tree, memo);
  }
  return memo;
}

/** The repository files a run reads as settings (`SETTINGS`), sorted. Shared: do not mutate. */
function settingsOf(tree: Tree): readonly string[] {
  const memo = auditMemoOf(tree);
  memo.settings ??= [...new Set(SETTINGS.flatMap((glob) => matching(tree, glob)))].sort();
  return memo.settings;
}

/** The closure of the trace's modules the tree holds (`TRACE_MODULES`), sorted. Shared: do not mutate. */
function traceOf(tree: Tree): readonly string[] {
  const memo = auditMemoOf(tree);
  memo.trace ??= [...reach(tree.deps, TRACE_MODULES.filter((file) => tree.files.has(file)))].sort();
  return memo.trace;
}

/**
 * The files an audit hashes, sorted: its audited modules, the closure's non-code files, the declared files, the settings
 * and the trace's closure. The settings are read undeclared; the trace's closure is hashed so that a fix to it re-audits.
 */
function auditFilesOf(tree: Tree, test: string): string[] {
  const nonCode = closureOf(tree, test).filter((file) => !CODE.test(file));
  return [...new Set([...auditedOf(tree, test), ...nonCode, ...declaredOf(tree, test), ...settingsOf(tree), ...traceOf(tree)])].sort();
}

/** The audit id: the hash of `auditFilesOf`, the environment (`env`) and the `exists` part. The command passes `process.env`. */
export function auditId(tree: Tree, test: string, env: Env): string {
  return sha1([hashFiles(tree, auditFilesOf(tree, test)), envPart(inputsOf(tree, test), env), existsPart(tree, test, tree.root)].join("\n"));
}

/** The opened paths that are not among the test's inputs, sorted. */
export function covered(tree: Tree, test: string, opened: readonly string[]): string[] {
  const inputs = new Set(inputsOf(tree, test).files);
  return opened.map((path) => posix.normalize(path)).filter((path) => !inputs.has(path)).sort();
}

/**
 * Whether a test's audit inputs changed: `tree` is the snapshot the audit read, `copy` a copy of its root taken later.
 * True when a file the key or the audit reads differs in `copy` (or is missing there), when the `exists` part differs
 * under `copy`, or when the checkout's files moved the test's lists (compared only when the file sets differ).
 */
export function changedIn(tree: Tree, copy: string): (test: string) => boolean {
  forgetPresence(tree, copy);
  const now = treeInputs(tree.root);
  const sameFiles = now.files.size === tree.files.size && [...now.files].every((file) => tree.files.has(file));
  const copied = new Map<string, string | undefined>();
  const copyContent = (file: string): string | undefined => {
    if (!copied.has(file)) {
      const full = join(copy, file);
      const isFile = stat(full)?.isFile() === true;
      copied.set(file, !isFile ? undefined : tree.sources.has(file) ? readFileSync(full, "utf8") : readFileSync(full).toString("base64"));
    }
    return copied.get(file);
  };
  const copiedBits = new Map<string, number>();
  /** The execute bits of a copy's file (0 when missing), read once; compared with the snapshot's `tree.execBits`. */
  const copyBits = (file: string): number => {
    if (!copiedBits.has(file)) copiedBits.set(file, (stat(join(copy, file))?.mode ?? 0) & 0o111);
    return copiedBits.get(file)!;
  };
  const listsOf = (side: Tree, test: string): string =>
    [closureOf(side, test), declaredOf(side, test), settingsOf(side), traceOf(side)].map((list) => list.join("\n")).join("\n\n");
  return (test) => {
    const read = [...new Set([...inputsOf(tree, test).files, ...auditFilesOf(tree, test)])];
    if (read.some((file) => copyContent(file) !== contentOf(tree, file) || copyBits(file) !== (tree.execBits.get(file) ?? 0))) return true;
    if (existsPart(tree, test, copy) !== existsPart(tree, test, tree.root)) return true;
    return !sameFiles && listsOf(now, test) !== listsOf(tree, test);
  };
}

/**
 * The first module of a test's closure reached through a link (its real path is not the root's real path joined with
 * its own path, a link at any depth), or `null`. The audit's copy holds no link, so such a module would be read from
 * another folder there: its test is never a would-skip and never stored. Declared data files are not checked.
 */
export function linkedModule(tree: Tree, test: string): string | null {
  const realRoot = realPathOf(tree, ".");
  return closureOf(tree, test).find((file) => realPathOf(tree, file) !== join(realRoot, file)) ?? null;
}
