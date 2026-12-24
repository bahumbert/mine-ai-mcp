/** The repository as the verdict store sees it: its files, the code of each, its imports and the declared readers. */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, type Stats } from "node:fs";
import { join, posix } from "node:path";
import { PROJECTS, gitProgram } from "./check.ts";
import { declarationsIn, type MalformedDeclaration } from "./data-readers.ts";
import {
  aliasesFromPackageJson,
  buildReverseGraph,
  isTestFile,
  localSpecifierTarget,
  runtimeSpecifiers,
  stringPathTargets,
  type ImportAliases,
} from "./import-graph.ts";

/**
 * The repository as the key sees it: its existing files, the code of each, the forward edges and the declared readers.
 * A tree is a snapshot: each file is read once, so a change to the repository needs a new tree.
 */
export interface Tree {
  readonly root: string;
  readonly files: ReadonlySet<string>;
  /** File -> its `mode & 0o111` when the tree was read (0 when no execute bit is set): a changed bit is a changed input. */
  readonly execBits: ReadonlyMap<string, number>;
  readonly sources: ReadonlyMap<string, string>;
  /** File -> the files it loads (runtime imports, URL literals, string paths): `importers` read forward. */
  readonly deps: ReadonlyMap<string, ReadonlySet<string>>;
  readonly preload: readonly string[];
  /** Reader -> the globs it declares. */
  readonly readers: ReadonlyMap<string, readonly string[]>;
  readonly malformed: readonly MalformedDeclaration[];
  /** Files whose imports cannot be followed: unparsed, or a relative import that resolves to nothing. */
  readonly blocked: ReadonlySet<string>;
}

export const CODE = /\.[cm]?[jt]sx?$/u;
export const SKIPPED = new Set(["node_modules", ".git", ".tmp"]);
export const TYPE_ONLY_STATEMENT = /^\s*(?:import|export)\s+type\b[^;]*?\bfrom\s*["'][^"'\n]+["'];?/gmu;

/** The stats of a path, or `undefined` when it does not exist. */
export function stat(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

/** Every existing regular file under a project folder, following links; a cycle of links is walked once. */
function walk(root: string, dir: string, names: Set<string>, seen: Set<string>): void {
  const full = join(root, dir);
  if (stat(full)?.isDirectory() !== true) return;
  const real = realpathSync(full);
  if (seen.has(real)) return;
  seen.add(real);
  for (const entry of readdirSync(full)) {
    if (SKIPPED.has(entry)) continue;
    const rel = posix.join(dir, entry);
    if (stat(join(root, rel))?.isDirectory() === true) walk(root, rel, names, seen);
    else names.add(rel);
  }
}

/** The tree of `root`: tracked and untracked files (not ignored), the project folders, the root `.env*` files. */
export function treeInputs(root: string): Tree {
  const names = new Set<string>();
  // -z: git prints each name as written. Without it a non-ASCII name is quoted, and its file would be left out.
  const listed = Bun.spawnSync([gitProgram(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (!listed.success) throw new Error(`verdict-key: git ls-files failed: ${listed.stderr.toString().trim()}`);
  for (const line of listed.stdout.toString().split("\0")) if (line !== "") names.add(line);
  const seen = new Set<string>();
  for (const project of PROJECTS) walk(root, project.dir.replace(/\/$/u, ""), names, seen);
  for (const entry of readdirSync(root)) if (entry.startsWith(".env")) names.add(entry);
  // A gitlink (a directory) or a deleted tracked file is not a regular file: it is left out, never an error.
  const execBits = new Map<string, number>();
  for (const name of names) {
    const info = stat(join(root, name));
    if (info?.isFile() === true) execBits.set(name, info.mode & 0o111);
  }
  const files: ReadonlySet<string> = new Set(execBits.keys());
  const sources = new Map<string, string>();
  for (const name of files) if (CODE.test(name)) sources.set(name, readFileSync(join(root, name), "utf8"));
  const aliases = aliasesFromPackageJson(readJson(join(root, "package.json")));
  const graph = buildReverseGraph(sources, { known: files, aliases });
  const deps = new Map<string, Set<string>>();
  const link = (importer: string, target: string): void => {
    const set = deps.get(importer) ?? new Set<string>();
    set.add(target);
    deps.set(importer, set);
  };
  for (const [target, importers] of graph.importers) for (const importer of importers) link(importer, target);
  // The string paths of a test are read with its type-only statements blanked: `import type` loads nothing.
  for (const [file, source] of sources) {
    if (!isTestFile(file)) continue;
    for (const target of stringPathTargets(file, source.replace(TYPE_ONLY_STATEMENT, ""), files)) link(file, target);
  }
  const declared = declarationsIn(sources);
  const blocked = new Set<string>(graph.unparsed);
  for (const file of graph.unresolved) if (brokenSpecifier(root, file, sources.get(file) ?? "", files, aliases)) blocked.add(file);
  return {
    root,
    files,
    execBits,
    sources,
    deps,
    preload: preloadOf(root, files),
    readers: declared.globs,
    malformed: declared.malformed,
    blocked,
  };
}

/** The parsed JSON of a file, or `{}` when it is missing or is not JSON. */
function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/**
 * A runtime import of `file` (relative or alias) that resolves to no tree file, and is not a package file under
 * node_modules. Only the file's imports count: a string literal naming a missing path (a test fixture) does not.
 */
function brokenSpecifier(root: string, file: string, source: string, files: ReadonlySet<string>, aliases: ImportAliases): boolean {
  for (const specifier of runtimeSpecifiers(file, source)) {
    const local = specifier.startsWith(".") || aliases.prefixes.some((prefix) => specifier.startsWith(prefix.alias));
    if (!local || localSpecifierTarget(file, specifier, files, aliases) !== undefined) continue;
    const target = specifier.startsWith(".") ? posix.normalize(posix.join(posix.dirname(file), specifier)) : "";
    if (target.startsWith("node_modules/") && existsSync(join(root, target))) continue;
    return true;
  }
  return false;
}

/**
 * The `preload` files of `bunfig.toml`, at the top level and under `[test]`, each a string or a list, as repository paths.
 */
function preloadOf(root: string, files: ReadonlySet<string>): string[] {
  if (!files.has("bunfig.toml")) return [];
  let config: { preload?: unknown; test?: { preload?: unknown } };
  try {
    config = Bun.TOML.parse(readFileSync(join(root, "bunfig.toml"), "utf8"));
  } catch {
    return []; // unparsable: bunfig.toml is a global input, so its change still changes every key
  }
  return [config.preload, config.test?.preload]
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => posix.normalize(entry));
}

/** Every file reachable from `starts` by the forward edges, the starts included. */
export function reach(deps: ReadonlyMap<string, ReadonlySet<string>>, starts: readonly string[]): Set<string> {
  const seen = new Set(starts);
  const queue = [...starts];
  while (queue.length > 0) {
    for (const next of deps.get(queue.pop()!) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}
