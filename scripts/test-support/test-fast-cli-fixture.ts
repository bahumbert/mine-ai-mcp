/**
 * The fixture of the `test:fast` store tests (`test-fast-cli.test.ts`, `test-fast-cli-refusals.test.ts`): a fixture
 * repository with two test files, hand-written audits, a stub shard that writes the junit report an outcome asks for,
 * and `runOnce`, one `runSelected` through the store's hooks. No test edits this file's behaviour; `removeFixtures`
 * is called from each test file's `afterEach`.
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runSelected, type StartJob } from "../test-fast.ts";
import type { StoreMode } from "../verdict-decide.ts";
import { verdictHooks } from "../test-fast-cli.ts";
import { auditId } from "../verdict-audit-id.ts";
import { treeInputs } from "../verdict-tree.ts";
import { writeAudit, type Audit } from "../verdict-store.ts";
import { fixtureRepo, gitIn } from "./fixture-repo.ts";

export const A = "./src/a.test.ts";
export const B = "./src/b.test.ts";
export const FIXTURE: Record<string, string> = {
  "src/a.test.ts": `import { expect, test } from "bun:test";\nimport { value } from "./mod.ts";\n\ntest("works", () => { expect(value).toBe(1); });\n`,
  "src/mod.ts": "export const value: number = 1;\n",
  "src/b.test.ts": `import { expect, test } from "bun:test";\nimport { other } from "./other.ts";\n\ntest("works", () => { expect(other).toBe(2); });\n`,
  "src/other.ts": "export const other: number = 2;\n",
  "scripts/verdict-store.ts": "export const version = 1;\n",
  "package.json": `{"name":"fixture"}\n`,
};

const roots: string[] = [];

/** Deletes every fixture folder made so far. For `afterEach`. */
export function removeFixtures(): void {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** A fixture repository holding `files` and one commit, and a store folder of its own. */
export function fixture(files: Record<string, string> = FIXTURE): { root: string; dir: string } {
  const root = fixtureRepo("test-fast-cli-", files);
  roots.push(root);
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "fixture"]);
  const dir = join(mkdtempSync(join(tmpdir(), "test-fast-store-")), "verdicts");
  roots.push(dirname(dir));
  return { root, dir };
}

/** A hand-written audit for each test file: it passed, its one case, and it opened only its own file. `change` alters them all. */
export function auditAll(root: string, dir: string, files: readonly string[] = [A, B], change: Partial<Audit> = {}): void {
  const tree = treeInputs(root);
  for (const file of files) {
    const test = file.replace(/^\.\//u, "");
    writeAudit(dir, auditId(tree, test, {}), {
      at: 0,
      file: test,
      passed: true,
      cases: 1,
      skipped: 0,
      files: [test],
      folders: [],
      ...change,
    });
  }
}

/** The store's summary line of a shadow run with `skips` of the two files it would skip. */
export function shadowLine(skips: number): string {
  return `test:fast: verdict store: shadow, would skip ${skips} of 2 files (ran all)`;
}

/**
 * Calls `write` until the clock `stamp` reads passes `after` (the run's start), then returns. A file clock is coarse, so the
 * write repeats. Throws `the <what> clock did not pass the run's start in 5 s` once `now` is more than 5 s past its first
 * reading: a clock that stops fails the test instead of hanging it (Bun's 30 s limit cannot stop a loop).
 */
export function untilClockPasses(
  what: string,
  write: () => void,
  stamp: () => number,
  after: number,
  now: () => number = () => performance.now(),
): void {
  const first = now();
  for (;;) {
    write();
    if (stamp() > after) return;
    if (now() - first > 5000) throw new Error(`the ${what} clock did not pass the run's start in 5 s`);
  }
}

/**
 * The `during` hook of an outcome: writes and removes a file in `folder` until the folder's ctime passes the run's start.
 * The folder clock is coarse, so it repeats (`untilClockPasses`, 5 s, as the edit-and-restore test).
 */
export function touchFolderDuring(folder: string): (startAt: number) => void {
  return (startAt) => {
    untilClockPasses(
      "folder",
      () => {
        writeFileSync(join(folder, "two.txt"), "2\n");
        rmSync(join(folder, "two.txt"));
      },
      () => statSync(folder).ctimeMs,
      startAt,
    );
  };
}

export interface Outcome {
  readonly cases?: readonly { readonly name?: string; readonly failed?: boolean; readonly skipped?: boolean; readonly time?: number }[];
  /** Default: 1 when a case failed, else 0. */
  readonly exit?: number;
  readonly report?: boolean;
  /** Runs before the shard's report is written, with the run's start time: a test edits an input of the file here. */
  readonly during?: (startAt: number) => void;
}

export interface RunOptions {
  readonly dir: string;
  readonly env?: Record<string, string | undefined>;
  readonly mode?: StoreMode;
  readonly loads?: readonly number[];
  readonly load?: () => number;
  readonly cores?: number;
  readonly outcome?: (file: string) => Outcome;
  readonly passThrough?: readonly string[];
  readonly noStore?: boolean;
  /** The module check the test injects; by default an answer of ok. */
  readonly modules?: (root: string) => { ok: boolean; line: string };
  /** Runs the real module check of the fixture (which has no node_modules): the store is off. */
  readonly realModules?: boolean;
  readonly shards?: number;
  /** The store's write probe the test injects; by default the real one (`probeWrite`). */
  readonly probe?: (dir: string) => void;
  /** Milliseconds added to the run's clock: a run that starts later than the files it reads were written. */
  readonly aheadMs?: number;
}

export interface RunResult {
  readonly code: number;
  readonly lines: string[];
  /** The files each shard was given, flattened in the order the shards ran. */
  readonly ran: string[];
}

function junit(bin: readonly string[], outcomes: readonly Outcome[]): string {
  const cases = bin.flatMap((file, index) =>
    (outcomes[index].cases ?? [{}]).map((spec) => ({
      file,
      name: spec.name ?? "works",
      time: spec.time ?? 0.5,
      failed: spec.failed ?? false,
      skipped: spec.skipped ?? false,
    })),
  );
  const failures = cases.filter((testCase) => testCase.failed).length;
  const skipped = cases.filter((testCase) => testCase.skipped).length;
  const body = cases
    .map((testCase) => {
      const inner = testCase.failed ? `<failure message="boom"/>` : testCase.skipped ? "<skipped/>" : "";
      return `<testcase name="${testCase.name}" classname="${testCase.file}" file="${testCase.file}" time="${testCase.time}">${inner}</testcase>`;
    })
    .join("");
  return `<?xml version="1.0"?>\n<testsuites name="bun test" tests="${cases.length}" failures="${failures}" skipped="${skipped}"><testsuite name="x" tests="${cases.length}">${body}</testsuite></testsuites>\n`;
}

/** The exit of one outcome: as Bun's, 1 when a case failed unless the outcome names its exit. */
function exitOf(outcome: Outcome): number {
  if (outcome.exit !== undefined) return outcome.exit;
  return (outcome.cases ?? []).some((testCase) => testCase.failed) ? 1 : 0;
}

/** A stub shard: it reads the files of its `bun test` arguments and writes the junit report the outcome of each file asks for. */
function stubStart(outcome: (file: string) => Outcome, ran: string[][], startAt: () => number): StartJob {
  return async (argv) => {
    const reporter = argv.indexOf("--reporter=junit");
    const bin = argv.slice(2, reporter);
    ran.push(bin);
    const outfile = argv.find((arg) => arg.startsWith("--reporter-outfile="))!.slice("--reporter-outfile=".length);
    const outcomes = bin.map((file) => outcome(file));
    for (const found of outcomes) found.during?.(startAt());
    const exit = Math.max(0, ...outcomes.map(exitOf));
    if (outcomes.some((found) => found.report === false)) return exit;
    writeFileSync(outfile, junit(bin, outcomes));
    return exit;
  };
}

/** One `test:fast` run of `src/`, its console lines captured, through the hooks of `verdictHooks`. */
export async function runOnce(root: string, options: RunOptions): Promise<RunResult> {
  const loads = [...(options.loads ?? [1, 1])];
  // Fractional milliseconds, as the file clock's ctime is: the first read is the run's start.
  let startedAt = Number.NaN;
  const hooks = verdictHooks({
    root,
    env: options.env ?? {},
    mode: options.mode ?? "shadow",
    dir: options.dir,
    now: () => {
      const at = performance.timeOrigin + performance.now() + (options.aheadMs ?? 0);
      if (Number.isNaN(startedAt)) startedAt = at;
      return at;
    },
    load: options.load ?? (() => loads.shift() ?? 0),
    cores: options.cores ?? 4,
    probe: options.probe,
    ...(options.realModules ? {} : { modules: options.modules ?? (() => ({ ok: true, line: "ok" })) }),
  });
  const ran: string[][] = [];
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  };
  try {
    const code = await runSelected({
      root,
      testPaths: ["./src"],
      args: { shards: options.shards ?? 1, passThrough: [...(options.passThrough ?? [])], noStore: options.noStore ?? false },
      hooks,
      start: stubStart(options.outcome ?? (() => ({})), ran, () => startedAt),
    });
    return { code, lines, ran: ran.flat().sort() };
  } finally {
    console.log = log;
  }
}
