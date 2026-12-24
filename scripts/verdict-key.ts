/** The key of a test file: the inputs of each test and the key format. The audit id (`verdict-audit-id.ts`) reads these facts too. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import { globMatcher } from "./data-readers.ts";
import { envNamesIn, literalsOf } from "./verdict-source-reads.ts";
import { reach, SKIPPED, stat, TYPE_ONLY_STATEMENT, type Tree } from "./verdict-tree.ts";

/** What a test's key reads: its closure, the globals, the declared data and the environment names, or why it is not storable. */
export interface Inputs {
  readonly files: readonly string[];
  readonly envNames: readonly string[];
  readonly envPrefixes: readonly string[];
  readonly storable: boolean;
  readonly why: readonly string[];
}

/** The environment a key reads: a variable's value, or absent when it is unset. */
export type Env = Readonly<Record<string, string | undefined>>;

/** A test's key, the hash of each part of it, and the base key (the same parts with no listed folder). */
export interface KeyResult {
  readonly key: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly base: string;
}

/** Repository files whose change changes every test's key. */
const GLOBALS = ["bun.lock", "patches/**", "bunfig.toml", "package.json", "**/tsconfig*.json", ".env*"];
const AUDITED = /["'](?:node:)?(?:fs(?:\/promises)?|child_process|worker_threads)["']|\bBun\.(?:file\b|spawn(?:Sync)?\b|Glob\b|write\b|\$)|\bfrom\s*["']bun["']|\bnew Worker\(|\b(?:import|require)\s*\(\s*["']bun["']\s*\)|\}\s*(?::[^=;\n]*)?=\s*Bun\b(?!\s*\??\.)|\bimport\s*\((?!\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`$\n]*`)\s*[),])/u;
/** The sqlite modules, read on the source without its type-only statements (a type import reads no file). */
const SQLITE_MODULE = /["'](?:node|bun):sqlite["']/u;
/**
 * A retry or repeat option: `retry: 2`, `repeats,`, `{ retry }`. A type annotation (`repeats: boolean`, a parameter's
 * type) is not an option, so a primitive type name after the colon does not match.
 */
const RETRY_OPTION = /\b(?:retry|repeats)\b\s*(?::\s*(?!(?:boolean|number|string|bigint|symbol|unknown|any|never|void|undefined|null|object)\b)\S|[,}])/u;
const KEY_MODULES = [
  "scripts/verdict-key.ts",
  "scripts/verdict-tree.ts",
  "scripts/verdict-audit-id.ts",
  "scripts/verdict-source-reads.ts",
  "scripts/verdict-store.ts",
  "scripts/test-fast-cli.ts",
  "scripts/verdict-decide.ts",
  "scripts/verdict-finish.ts",
  "scripts/verdict-unpass.ts",
  "scripts/verdict-report.ts",
];

/** The sha1 hex digest of a string. */
export function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

type Fact = "digest" | "fileApi" | "listing" | "retry" | "ctime" | "realPath" | "literals";

/** What one tree derives once per file or per glob: a test's key reads the same facts many times. Lives as long as its tree. */
interface Memo {
  readonly matches: Map<string, readonly string[]>;
  readonly contents: Map<string, string>;
  readonly digests: Map<string, string>;
  readonly closures: Map<string, readonly string[]>;
  readonly envNames: Map<string, readonly string[]>;
  readonly audited: Map<string, readonly string[]>;
  readonly fileApi: Map<string, boolean>;
  readonly literals: Map<string, readonly string[]>;
  /** Whether an absolute path exists, read once per path. */
  readonly presence: Map<string, boolean>;
  /** A tree file's real path (`.` is the root), read once per file. */
  readonly realPaths: Map<string, string>;
  readonly listings: Map<string, string>;
  readonly retries: Map<string, boolean>;
  readonly ctimes: Map<string, number | null>;
  readonly work: Record<Fact, number>;
  globals?: ReadonlySet<string>;
}

const memos = new WeakMap<Tree, Memo>();

/** The memo of a tree, created on first use. */
function memoOf(tree: Tree): Memo {
  let memo = memos.get(tree);
  if (memo === undefined) {
    memo = {
      matches: new Map(),
      contents: new Map(),
      digests: new Map(),
      closures: new Map(),
      envNames: new Map(),
      audited: new Map(),
      fileApi: new Map(),
      literals: new Map(),
      presence: new Map(),
      realPaths: new Map(),
      listings: new Map(),
      retries: new Map(),
      ctimes: new Map(),
      work: { digest: 0, fileApi: 0, listing: 0, retry: 0, ctime: 0, realPath: 0, literals: 0 },
    };
    memos.set(tree, memo);
  }
  return memo;
}

/** How many times a tree computed each fact (a copy): each fact once per file or folder asked, never again. */
export function workDone(tree: Tree): Readonly<Record<Fact, number>> {
  return { ...memoOf(tree).work };
}

/** The tree files matched by a `GLOBALS` glob: a test's key reads them whatever it imports. */
function globalsOf(tree: Tree): ReadonlySet<string> {
  const memo = memoOf(tree);
  memo.globals ??= new Set(GLOBALS.flatMap((glob) => matching(tree, glob)));
  return memo.globals;
}

/** A tree file's digest: the sha1 of `file NUL execute bits NUL content` (an executable input runs differently), computed once per tree. */
function digestOf(tree: Tree, file: string): string {
  const memo = memoOf(tree);
  let digest = memo.digests.get(file);
  if (digest === undefined) {
    digest = sha1(`${file}\0${tree.execBits.get(file) ?? 0}\0${contentOf(tree, file)}`);
    memo.digests.set(file, digest);
    memo.work.digest++;
  }
  return digest;
}

/** The sha1 of the files' digests, joined by newlines: a key hashes digests, never the contents again. */
export function hashFiles(tree: Tree, files: readonly string[]): string {
  return sha1(files.map((file) => digestOf(tree, file)).join("\n"));
}

/** Whether a tree file calls a file API (`AUDITED`, `SQLITE_MODULE`), read once per file. */
function usesFileApi(tree: Tree, file: string): boolean {
  const memo = memoOf(tree);
  let uses = memo.fileApi.get(file);
  if (uses === undefined) {
    const source = tree.sources.get(file) ?? "";
    uses = AUDITED.test(source) || SQLITE_MODULE.test(source.replace(TYPE_ONLY_STATEMENT, ""));
    memo.fileApi.set(file, uses);
    memo.work.fileApi++;
  }
  return uses;
}

/** Whether a tree file sets a retry or repeat option (`RETRY_OPTION`), read once per file. */
export function setsRetry(tree: Tree, file: string): boolean {
  const memo = memoOf(tree);
  let retries = memo.retries.get(file);
  if (retries === undefined) {
    retries = RETRY_OPTION.test(tree.sources.get(file) ?? "");
    memo.retries.set(file, retries);
    memo.work.retry++;
  }
  return retries;
}

/** A path's ctime in ms under the tree's root, or `null` when it does not exist; read once per path and tree. */
export function ctimeOf(tree: Tree, path: string): number | null {
  const memo = memoOf(tree);
  let ctime = memo.ctimes.get(path);
  if (ctime === undefined) {
    ctime = stat(join(tree.root, path))?.ctimeMs ?? null;
    memo.ctimes.set(path, ctime);
    memo.work.ctime++;
  }
  return ctime;
}

/** Files matching a glob of the tree, sorted. Shared by every caller of the tree: do not mutate. */
export function matching(tree: Tree, glob: string): readonly string[] {
  const memo = memoOf(tree);
  let found = memo.matches.get(glob);
  if (found === undefined) {
    const matcher = globMatcher(glob);
    found = [...tree.files].filter((name) => matcher.test(name)).sort();
    memo.matches.set(glob, found);
  }
  return found;
}

/** The test's closure with its preload, sorted. Shared by every caller of the tree: do not mutate. */
export function closureOf(tree: Tree, test: string): readonly string[] {
  const memo = memoOf(tree);
  let closure = memo.closures.get(test);
  if (closure === undefined) {
    closure = [...reach(tree.deps, [test, ...tree.preload.filter((file) => tree.files.has(file))])].sort();
    memo.closures.set(test, closure);
  }
  return closure;
}

/** The environment names a file reads, as written in its source (not yet unique). Shared by every caller: do not mutate. */
function envNamesOf(tree: Tree, file: string): readonly string[] {
  const memo = memoOf(tree);
  let names = memo.envNames.get(file);
  if (names === undefined) {
    names = envNamesIn(tree.sources.get(file) ?? "");
    memo.envNames.set(file, names);
  }
  return names;
}

/** The audited files of a test: the test, and each closure module that uses a file API (`usesFileApi`: `AUDITED`, or `SQLITE_MODULE`). */
export function auditedOf(tree: Tree, test: string): readonly string[] {
  const memo = memoOf(tree);
  let audited = memo.audited.get(test);
  if (audited === undefined) {
    audited = closureOf(tree, test).filter((file) => file === test || usesFileApi(tree, file));
    memo.audited.set(test, audited);
  }
  return audited;
}

/** The files a test's closure declares with a reads glob (its declaration marker), sorted. */
export function declaredOf(tree: Tree, test: string): string[] {
  return [...new Set(closureOf(tree, test).flatMap((file) => (tree.readers.get(file) ?? []).flatMap((glob) => matching(tree, glob))))].sort();
}

/** What a test's key reads: its closure with the preload, the globals, the declared data, the environment names. */
export function inputsOf(tree: Tree, test: string): Inputs {
  const why: string[] = [];
  if (!tree.files.has(test)) why.push(`${test} is not in the tree`);
  for (const preload of tree.preload) if (!tree.files.has(preload)) why.push(`preload ${preload} is missing`);
  const closure = closureOf(tree, test);
  for (const file of closure) {
    if (tree.blocked.has(file)) why.push(`${file}: its imports cannot be followed`);
    for (const fault of tree.malformed.filter((entry) => entry.file === file)) why.push(`${file}:${fault.line}: ${fault.reason}`);
    for (const glob of tree.readers.get(file) ?? []) {
      if (matching(tree, glob).length === 0) why.push(`${file}: glob ${glob} matches nothing`);
    }
  }
  const globals = globalsOf(tree);
  const names = new Set<string>();
  for (const file of closure) for (const name of envNamesOf(tree, file)) names.add(name);
  const envNames = [...names].sort();
  const files = [...new Set([...closure, ...globals, ...declaredOf(tree, test)])].sort();
  return {
    files,
    envNames,
    envPrefixes: envNames.filter((name) => name.endsWith("_")),
    storable: why.length === 0,
    why,
  };
}

/** The sha1 of a test's environment part: the entries of the names its inputs read, as `keyOf` hashes them. */
export function envPart(inputs: Inputs, env: Env): string {
  const entries: string[] = [];
  for (const name of inputs.envNames) entries.push(`${name}=${env[name] === undefined ? "<unset>" : `v:${env[name]}`}`);
  for (const prefix of inputs.envPrefixes) {
    for (const name of Object.keys(env).sort()) if (name.startsWith(prefix)) entries.push(`${name}=v:${env[name] ?? ""}`);
  }
  return sha1(entries.sort().join("\n"));
}

/** The `exists` part of a test: its audited files' presence lines, from `root` (the tree's, or a copy's). */
export function existsPart(tree: Tree, test: string, root: string): string {
  return sha1([...new Set(auditedOf(tree, test).flatMap((file) => presenceLinesOf(tree, file, root)))].sort().join("\n"));
}

/** A file's content: its source, or its bytes in base64 for a data file, read once per tree. */
export function contentOf(tree: Tree, file: string): string {
  const memo = memoOf(tree);
  let content = memo.contents.get(file);
  if (content === undefined) {
    content = tree.sources.get(file) ?? (tree.files.has(file) ? readFileSync(join(tree.root, file)).toString("base64") : "missing");
    memo.contents.set(file, content);
  }
  return content;
}

/** The sorted entries of a listed folder, a sub-folder with a trailing slash; `missing` when it is not a folder. Read once per tree. */
function listingOf(tree: Tree, folder: string): string {
  const memo = memoOf(tree);
  let listing = memo.listings.get(folder);
  if (listing === undefined) {
    const full = join(tree.root, folder);
    listing =
      stat(full)?.isDirectory() !== true
        ? "missing"
        : readdirSync(full)
            .filter((entry) => !SKIPPED.has(entry))
            .map((entry) => (stat(join(full, entry))?.isDirectory() === true ? `${entry}/` : entry))
            .sort()
            .join("\n");
    memo.listings.set(folder, listing);
    memo.work.listing++;
  }
  return listing;
}

/** The key of a test, or `null` when it is not storable. Each part is a hash; the key hashes the parts. */
export function keyOf(tree: Tree, test: string, env: Env, folders: readonly string[], runtime: string): KeyResult | null {
  const inputs = inputsOf(tree, test);
  if (!inputs.storable) return null;
  const closure = closureOf(tree, test);
  const inClosure = new Set(closure);
  const globalFiles = globalsOf(tree);
  const globals = inputs.files.filter((file) => !inClosure.has(file) && globalFiles.has(file));
  const data = inputs.files.filter((file) => !inClosure.has(file) && !globalFiles.has(file));
  const parts = {
    runtime: sha1(runtime),
    global: hashFiles(tree, globals),
    code: hashFiles(tree, closure),
    data: hashFiles(tree, data),
    env: envPart(inputs, env),
    exists: existsPart(tree, test, tree.root),
    listing: sha1(folders.map((folder) => `${folder}\0${listingOf(tree, folder)}`).sort().join("\n")),
  };
  // The base key: the same parts with no listed folder (an empty listing), the key a fail of these inputs is stored under.
  return { key: hashParts(parts), parts, base: hashParts({ ...parts, listing: sha1("") }) };
}

function hashParts(parts: Readonly<Record<string, string>>): string {
  return sha1(JSON.stringify(Object.entries(parts).sort()));
}

/**
 * The path literals of a file, read once per tree: each string holding a `/`, the first argument of a file call, and
 * each run of quoted arguments of a `join(` or `resolve(` call. A template with a `${` is no literal.
 */
function literalsIn(tree: Tree, file: string): readonly string[] {
  const memo = memoOf(tree);
  let literals = memo.literals.get(file);
  if (literals === undefined) {
    literals = literalsOf(tree.sources.get(file) ?? "");
    memo.literals.set(file, literals);
    memo.work.literals++;
  }
  return literals;
}

/**
 * Whether a path of `root` (the tree's, or a copy's) exists, read once per absolute path. A path that leaves the root,
 * or holds a `.git` or `.tmp` segment, counts as absent: the audit's copy has none of them.
 */
function presentAt(tree: Tree, path: string, root: string): boolean {
  const normal = posix.normalize(path);
  if (normal === ".." || normal.startsWith("../")) return false;
  if (normal.split("/").some((segment) => segment === ".git" || segment === ".tmp")) return false;
  const memo = memoOf(tree);
  const full = join(root, normal);
  let found = memo.presence.get(full);
  if (found === undefined) {
    found = existsSync(full);
    memo.presence.set(full, found);
  }
  return found;
}

/** The `exists` lines of a file: each path literal, from `root` and from its folder; each line names the file. */
function presenceLinesOf(tree: Tree, file: string, root: string): string[] {
  const folder = posix.dirname(file);
  return literalsIn(tree, file).map(
    (literal) => `${file}\0${literal}\0root:${presentAt(tree, literal, root)}\0folder:${presentAt(tree, posix.join(folder, literal), root)}`,
  );
}

/** The real path of a tree file (`.` is the root): read once per tree, and the path itself when it is gone since the snapshot. */
export function realPathOf(tree: Tree, file: string): string {
  const memo = memoOf(tree);
  let real = memo.realPaths.get(file);
  if (real === undefined) {
    try {
      real = realpathSync(join(tree.root, file));
    } catch {
      real = join(tree.root, file);
    }
    memo.realPaths.set(file, real);
    memo.work.realPath++;
  }
  return real;
}

/** Forgets the presence facts of the absolute paths under `prefix`, so a copy's paths are read again. */
export function forgetPresence(tree: Tree, prefix: string): void {
  for (const path of memoOf(tree).presence.keys()) if (path.startsWith(prefix)) memoOf(tree).presence.delete(path);
}

/** The hash of the closure of the key's own modules: a change to how keys are made changes every key. */
export function keyFormat(tree: Tree): string {
  const starts = KEY_MODULES.filter((file) => tree.files.has(file));
  return hashFiles(tree, [...reach(tree.deps, starts)].sort());
}

/** The key's runtime part: the key format of the verdict modules, the Bun version, the platform and the architecture. */
export function runtimeOf(tree: Tree): string {
  return [keyFormat(tree), Bun.version, process.platform, process.arch].join("\n");
}
