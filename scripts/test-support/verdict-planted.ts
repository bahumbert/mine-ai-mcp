/**
 * Planted repositories for the verdict store's end-to-end tests: a fixture repository with its own store, real audits
 * (`runVerdicts`), real `bun test` shards through `runSelected` with the store's hooks, and a plain `bun test` run.
 * Used by `verdict-planted-key.test.ts` and by the store tests after it; no test edits this file.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runSelected, startToLog, type StartJob } from "../test-fast.ts";
import { verdictHooks } from "../test-fast-cli.ts";
import { runVerdicts } from "../verdicts.ts";
import { gitIn, withoutGit } from "./fixture-repo.ts";

export type StoreMode = "shadow" | "skip";

export interface Planted {
  /** The folder holding `root` and `store`; `removePlanted` deletes it. */
  readonly base: string;
  /** A git repository with one commit (`files` and `links`), and a `.tmp/` folder. */
  readonly root: string;
  /** The store folder (`MINE_AI_VERDICT_STORE`). */
  readonly store: string;
}

export interface CallOptions {
  /** Set in `process.env` for the call, then restored. */
  readonly env?: Record<string, string>;
}

export interface AuditResult {
  readonly code: number;
  readonly lines: string[];
}

export interface StoreResult {
  readonly code: number;
  /** Every line the run printed. */
  readonly lines: string[];
  /** The files the run was given to run (not served from the store). */
  readonly ran: string[];
}

export interface RunDuring {
  before(): void;
  after(): void;
}

const planteds: string[] = [];

/** The clock the store and the hooks read: fractional milliseconds since the epoch. */
function nowMs(): number {
  return performance.timeOrigin + performance.now();
}

/** A git call in a planted root takes milliseconds; the bound only turns a hang into a failure (the test limit is 30 s). */
const GIT_MS = 20_000;
/** A `bun test` child of a planted root takes under a second; the bound stays under the test limit (30 s). */
const FULL_MS = 20_000;

/**
 * A planted repository: `files` (path -> text) and `links` (path -> target, relative) committed in one commit, and
 * an empty store beside it. It keeps its own `base/root` and `base/store` layout (the store sits beside the root, which
 * `fixtureRepo` does not give), with git run through the shared `gitIn`.
 */
export function plant(files: Record<string, string>, links: Record<string, string> = {}): Planted {
  const base = mkdtempSync(join(tmpdir(), "verdict-planted-"));
  planteds.push(base);
  const root = join(base, "root");
  const store = join(base, "store");
  mkdirSync(root);
  mkdirSync(store);
  gitIn(root, ["init", "-q"], GIT_MS);
  mkdirSync(join(root, ".tmp"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(target, join(root, path));
  }
  gitIn(root, ["add", "-A"], GIT_MS);
  gitIn(root, ["-c", "user.name=planted", "-c", "user.email=planted@example.invalid", "commit", "-q", "-m", "planted"], GIT_MS);
  return { base, root, store };
}

/**
 * Runs `fn` with `env` in `process.env` (and the store set to the planted one), `CI` and the GIT_* variables removed:
 * the store is off under `CI`, and the children inherit the rest. Restores every variable it changed.
 */
async function scoped<T>(planted: Planted, env: Record<string, string> | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  const set: Record<string, string> = { ...env, MINE_AI_VERDICT_STORE: planted.store };
  const inherited = withoutGit(process.env);
  for (const name of Object.keys(process.env)) if (!(name in inherited)) delete process.env[name];
  delete process.env.CI;
  Object.assign(process.env, set);
  try {
    return await fn();
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
}

/** `runVerdicts(["audit", ...args])` on the planted root; each line is also passed to `say` as it comes. */
export async function audit(planted: Planted, args: readonly string[], options: CallOptions & { say?: (line: string) => void } = {}): Promise<AuditResult> {
  const lines: string[] = [];
  const code = await scoped(planted, options.env, () =>
    runVerdicts(["audit", ...args], {
      root: planted.root,
      env: process.env,
      home: planted.base,
      clock: () => nowMs(),
      say: (line) => {
        lines.push(line);
        options.say?.(line);
      },
    }),
  );
  return { code, lines };
}

/**
 * A `runSelected` over `testPaths` with the store's hooks in `mode` (modules ok, load 0, 4 cores), the default
 * `startToLog` (real shards). `during` runs around each shard. Returns the exit code, the printed lines and the files
 * the run was given.
 */
export async function runStore(
  planted: Planted,
  mode: StoreMode,
  options: CallOptions & { testPaths?: readonly string[]; during?: RunDuring; aheadMs?: number } = {},
): Promise<StoreResult> {
  const ran: string[] = [];
  const during = options.during;
  const start: StartJob = async (argv, logFile, cwd) => {
    during?.before();
    try {
      return await startToLog(argv, logFile, cwd);
    } finally {
      during?.after();
    }
  };
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  };
  try {
    const code = await scoped(planted, options.env, () => {
      const hooks = verdictHooks({
        root: planted.root,
        env: process.env,
        mode,
        dir: planted.store,
        now: () => nowMs() + (options.aheadMs ?? 0),
        load: () => 0,
        cores: 4,
        modules: () => ({ ok: true, line: "ok" }),
      });
      return runSelected({
        root: planted.root,
        testPaths: [...(options.testPaths ?? ["./src"])],
        args: { shards: 1, passThrough: [], noStore: false },
        hooks: {
          before: (files, passThrough, noStore) => {
            const decided = hooks.before(files, passThrough, noStore);
            ran.push(...decided.run);
            return decided;
          },
          after: (shards) => hooks.after(shards),
        },
        start,
      });
    });
    return { code, lines, ran };
  } finally {
    console.log = log;
  }
}

/** `bun test ./<file>` in the planted root: its exit code. A child cut at its bound throws, it is no answer. */
export async function full(planted: Planted, file: string, env?: Record<string, string>): Promise<number> {
  return scoped(planted, env, async () => {
    const done = Bun.spawnSync([process.execPath, "test", `./${file}`], {
      cwd: planted.root,
      env: process.env as Record<string, string>,
      stdout: "ignore",
      stderr: "ignore",
      timeout: FULL_MS,
    });
    if (done.exitedDueToTimeout) throw new Error(`bun test ./${file} ran past ${FULL_MS} ms`);
    return done.exitCode;
  });
}

/** Writes `text` to `path` in the planted root (a change made after the audit and the stored pass). */
export function put(planted: Planted, path: string, text: string): void {
  mkdirSync(dirname(join(planted.root, path)), { recursive: true });
  writeFileSync(join(planted.root, path), text);
}

/** Moves the mtime of every audit file in the store `days` back. */
export function ageAudits(planted: Planted, days: number): void {
  const folder = join(planted.store, "audit");
  for (const name of readdirSync(folder)) {
    const file = join(folder, name);
    const at = statSync(file).mtimeMs / 1000 - days * 86400;
    utimesSync(file, at, at);
  }
}

/** The folder and every folder under it, computed before a test makes them read-only so each can be given back its mode. */
export function foldersUnder(folder: string): string[] {
  const found = [folder];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) found.push(...foldersUnder(join(folder, entry.name)));
  }
  return found;
}

/**
 * An off line that names EACCES: a folder the store needs refused a write, so the store says why it is off. The probe's line
 * (`store cannot be written: EACCES <folder>`) also holds EACCES: it is no refused write of a fail or a mark, so it is not this.
 */
export const OFF_EACCES = (line: string): boolean =>
  line.startsWith("test:fast: verdict store: off (") && line.includes("EACCES") && !line.includes("store cannot be written");

/** Deletes every planted repository made by this module. For `afterEach`. */
export function removePlanted(): void {
  for (const base of planteds.splice(0)) rmSync(base, { recursive: true, force: true });
  for (const folder of markers.splice(0)) rmSync(folder, { recursive: true, force: true });
}

/** The marker folders of the current test, removed by `removePlanted` with the planted repositories. */
const markers: string[] = [];

/** A folder outside the planted repository, for the markers a test reads: absolute paths the store never keys. */
export function markerFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), "verdict-marker-"));
  markers.push(folder);
  return folder;
}

/** A test that expects the first line of a marker outside the repository to be `ok`. */
export function markerTest(marker: string): string {
  return `import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\n\ntest("marker", () => {\n  expect(readFileSync(${JSON.stringify(marker)}, "utf8")).toBe("ok");\n});\n`;
}

/** A declaration line of a test file, built apart (no line of this file opens a comment with the marker word: data-readers reads those lines). */
export function declaredLine(glob: string): string {
  return "// check-" + "reads: " + glob;
}

/**
 * A test that remakes `scratch/work/` with the same content: its copy of the checkout moves, so the next file gets a new copy.
 * The folder is `scratch/work/`, not one directly under the root: a remade root folder would stop that file's pass (a listed folder moved).
 */
export const REMAKE_SCRATCH = 'import { mkdirSync, rmSync, writeFileSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("remakes scratch/work", () => { rmSync("scratch/work", { recursive: true, force: true }); mkdirSync("scratch/work", { recursive: true }); writeFileSync("scratch/work/keep.txt", "k\\n"); expect(1).toBe(1); });\n';

/** A test file whose one case passes, and which sets the exit code to 1 when the marker is not `ok`. */
export function exitCodeTest(marker: string): string {
  return `import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\n\ntest("t", () => {\n  expect(1).toBe(1);\n  if (readFileSync(${JSON.stringify(marker)}, "utf8") !== "ok") process.exitCode = 1;\n});\n`;
}
