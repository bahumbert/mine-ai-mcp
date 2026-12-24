import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STORE_MODE } from "./test-fast-cli.ts";
import {
  A,
  auditAll,
  B,
  FIXTURE,
  fixture,
  removeFixtures,
  runOnce,
  shadowLine,
  touchFolderDuring,
  untilClockPasses,
  type Outcome,
  type RunOptions,
} from "./test-support/test-fast-cli-fixture.ts";
import { auditId } from "./verdict-audit-id.ts";
import { treeInputs } from "./verdict-tree.ts";
import { readRuns, writeAudit } from "./verdict-store.ts";

/** A declaration of a data reader, built apart so that no line of this file starts with the marker. */
const DATA_DECLARATION = "// check-" + "reads: src/data/*.txt";

afterEach(removeFixtures);

test("the live entry runs in shadow mode", () => {
  expect(STORE_MODE).toBe("shadow");
});

test("shadow: a pass is stored, and the next run would skip it while still running every file", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  const first = await runOnce(root, { dir });
  expect(first.code).toBe(0);
  expect(first.lines).toContain("test:fast: verdict store: shadow, would skip 0 of 2 files (ran all)");
  expect(first.ran).toEqual([A, B]);
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(2));
  expect(second.ran).toEqual([A, B]);
});

test.each([
  ["passed", {}, false, "stored"],
  ["failed", { cases: [{ failed: true }] }, true, "red"],
  ["exited 1 with no failed case", { exit: 1 }, "unknown", "marked"],
  ["has no report", { report: false, exit: 1 }, "unknown", "marked"],
] as const)("the record says a file %s: red %p, stored %s", async (_name, outcome, red, stored) => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir, shards: 2, outcome: (file) => (file === A ? { ...outcome } : {}) });
  const [record] = readRuns(dir);
  const file = record.files.find((entry) => entry.file === A)!;
  expect(file.ran).toBe(true);
  expect(file.wouldSkip).toBe(false);
  expect(file.red).toBe(red);
  expect(file.stored).toBe(stored);
});

const RED_A = (file: string): Outcome => (file === A ? { cases: [{ failed: true }] } : {});
const REPEATS_A = `import { expect, test } from "bun:test";\nimport { value } from "./mod.ts";\n\ntest("works", () => { expect(value).toBe(1); }, { repeats: 2 });\n`;
const LINKED_A = `import { expect, test } from "bun:test";\nimport { value } from "./linked/mod.ts";\n\ntest("works", () => { expect(value).toBe(1); });\n`;

/** `src/linked` is a link to `vendor/`, which holds the module `a.test.ts` imports: a module reached through a link. */
function linkVendor(root: string): void {
  mkdirSync(join(root, "vendor"));
  writeFileSync(join(root, "vendor/mod.ts"), "export const value: number = 1;\n");
  symlinkSync("../vendor", join(root, "src/linked"));
}

/** A's `stored` value in the one run made: `files` is the fixture, `audit` writes the audits, `run` gives the run's options. */
async function storedOfA(
  files: Record<string, string>,
  audit: (root: string, dir: string) => void,
  run: (root: string) => Partial<RunOptions>,
): Promise<string | undefined> {
  const { root, dir } = fixture(files);
  audit(root, dir);
  await runOnce(root, { dir, ...run(root) });
  return readRuns(dir).at(-1)!.files.find((entry) => entry.file === A)!.stored;
}

/** A imports a module that does not exist: its inputs are not storable, so it has no key. */
const UNRESOLVED_A = { ...FIXTURE, "src/a.test.ts": `import "./missing.ts";\n${FIXTURE["src/a.test.ts"]}` };
const auditBoth = (root: string, dir: string): void => auditAll(root, dir);
const noOutcome = (): Partial<RunOptions> => ({});
const outcomeOfA = (outcome: Outcome) => (): Partial<RunOptions> => ({ outcome: (file) => (file === A ? outcome : {}) });

test.each([
  ["had a skipped case", FIXTURE, auditBoth, outcomeOfA({ cases: [{ skipped: true }] }), "a case skipped"],
  ["counted another number of cases", FIXTURE, auditBoth, outcomeOfA({ cases: [{}, { name: "second" }] }), "case count differs from the audit"],
  ["ran with a load above the cores", FIXTURE, auditBoth, () => ({ cores: 4, loads: [4.01, 4] }), "load above the cores"],
  ["has a repeats option", { ...FIXTURE, "src/a.test.ts": REPEATS_A }, auditBoth, noOutcome, "retry or repeats option"],
  [
    "reaches a module through a link",
    { ...FIXTURE, "src/a.test.ts": LINKED_A },
    (root: string, dir: string) => {
      linkVendor(root);
      auditAll(root, dir);
    },
    noOutcome,
    "code reached through a link",
  ],
  [
    "had a listed folder change during the run",
    { ...FIXTURE, "src/data/one.txt": "1\n" },
    (root: string, dir: string) => {
      auditAll(root, dir, [A], { folders: ["src/data"] });
      auditAll(root, dir, [B]);
    },
    (root: string) => ({ outcome: (file: string) => (file === A ? { during: touchFolderDuring(join(root, "src/data")) } : {}) }),
    "a listed folder changed during the run: src/data",
  ],
  ["had no audit", FIXTURE, () => {}, noOutcome, "no key"],
  ["failed, with an unresolved import (no key)", UNRESOLVED_A, auditBoth, () => ({ outcome: RED_A }), "no key"],
  ["exited 1 with no case, with an unresolved import (no key)", UNRESOLVED_A, auditBoth, outcomeOfA({ cases: [], exit: 1 }), "no key"],
] as const)("A's record stores %s as %s", async (_name, files, audit, run, stored) => {
  expect(await storedOfA({ ...files }, audit, run)).toBe(stored);
});

test("a served file records the commit of the pass it is served from", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir });
  const [first] = readRuns(dir);
  await runOnce(root, { dir });
  const served = readRuns(dir).at(-1)!.files.find((entry) => entry.file === A)!;
  expect(served.wouldSkip).toBe(true);
  expect(served.passCommit).toBe(first.commit);
});

test("skip: only the files the store cannot serve run; the file it serves is in no shard", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir, shards: 2, outcome: (file) => (file === B ? { cases: [{ failed: true }] } : {}) });
  const skip = await runOnce(root, { dir, mode: "skip" });
  expect(skip.ran).toEqual([B]);
  expect(skip.lines).toContain("test:fast: verdict store: skip, skipped 1 of 2 files from the store");
});

test("skip: every file served runs no shard, prints its line and exits 0", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir });
  const skip = await runOnce(root, { dir, mode: "skip" });
  expect(skip.code).toBe(0);
  expect(skip.ran).toEqual([]);
  expect(skip.lines).toContain("test:fast: verdict store: skip, skipped 2 of 2 files from the store");
  const served = readRuns(dir).at(-1)!.files.find((entry) => entry.file === A)!;
  expect(served.ran).toBe(false);
  expect(served.stored).toBe("not run");
});

test.each([
  ["a skipped case", { cases: [{ skipped: true }] }, 0],
  ["a case count other than the audit's", { cases: [{}, { name: "second" }] }, 0],
  ["a shard that exits 1", { exit: 1 }, 1],
  ["a shard with no report", { report: false }, 1],
] as const)("%s: no pass is stored for its file, and the other file is stored", async (_name, outcome, code) => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  const first = await runOnce(root, { dir, shards: 2, outcome: (file) => (file === A ? { ...outcome } : {}) });
  expect(first.code).toBe(code);
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test("a retry option in a helper under test-support is not stored", async () => {
  const { root, dir } = fixture({
    ...FIXTURE,
    "src/a.test.ts": `import { expect, test } from "bun:test";\nimport { value } from "./mod.ts";\nimport { options } from "./test-support/helper.ts";\n\ntest("works", () => { expect(value + options.retry * 0).toBe(1); });\n`,
    "src/test-support/helper.ts": "export const options = { retry: 2 };\n",
  });
  auditAll(root, dir);
  const first = await runOnce(root, { dir });
  expect(first.code).toBe(0);
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test("a parameter typed repeats in a helper under test-support is not a retry option: it is stored", async () => {
  const { root, dir } = fixture({
    ...FIXTURE,
    "src/a.test.ts": `import { expect, test } from "bun:test";\nimport { value } from "./mod.ts";\nimport { same } from "./test-support/helper.ts";\n\ntest("works", () => { expect(same(value, true)).toBe(1); });\n`,
    "src/test-support/helper.ts": "export function same(value: number, repeats: boolean): number {\n  return repeats ? value : value;\n}\n",
  });
  auditAll(root, dir);
  const first = await runOnce(root, { dir });
  expect(first.code).toBe(0);
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain("test:fast: verdict store: shadow, would skip 2 of 2 files (ran all)");
});

test("a retry option in the test file itself is not stored", async () => {
  const { root, dir } = fixture({
    ...FIXTURE,
    "src/a.test.ts": `import { expect, test } from "bun:test";\nimport { value } from "./mod.ts";\n\ntest("works", () => { expect(value).toBe(1); }, { repeats: 2 });\n`,
  });
  auditAll(root, dir);
  await runOnce(root, { dir });
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test("a retry option in bunfig.toml stores no pass for any file", async () => {
  const { root, dir } = fixture({ ...FIXTURE, "bunfig.toml": "[test]\nretry = 2\n" });
  auditAll(root, dir);
  await runOnce(root, { dir });
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(0));
});

test("a file whose declared data input is deleted during the run is not stored: the key changed", async () => {
  const { root, dir } = fixture({
    ...FIXTURE,
    "src/a.test.ts": `${DATA_DECLARATION}\nimport { expect, test } from "bun:test";\nimport { value } from "./mod.ts";\n\ntest("works", () => { expect(value).toBe(1); });\n`,
    "src/data/x.txt": "1\n",
  });
  auditAll(root, dir);
  const first = await runOnce(root, {
    dir,
    outcome: (file) => (file === A ? { during: () => rmSync(join(root, "src/data/x.txt")) } : {}),
  });
  expect(first.code).toBe(0);
  // Restored: the second run's key is storable again, so only a pass stored by the first run could serve A.
  writeFileSync(join(root, "src/data/x.txt"), "1\n");
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test.each([
  ["the load at the cores at start and at end", [4, 4], 2],
  ["a load above the cores at start", [4.01, 4], 0],
  ["a load above the cores at end", [4, 4.01], 0],
])("%s: a pass is stored only when both loads are at or below the cores (serves %p)", async (_name, loads, skips) => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir, cores: 4, loads });
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(`test:fast: verdict store: shadow, would skip ${skips} of 2 files (ran all)`);
});

test("an input edited and restored during the run is not stored", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  const path = join(root, "src/mod.ts");
  const original = FIXTURE["src/mod.ts"];
  const during = (startAt: number): void => {
    writeFileSync(path, "export const value: number = 1; // edited\n");
    // The file clock is coarse: a restore may land before the run's start. The restore is retried until its clock passes it.
    untilClockPasses(
      "file",
      () => writeFileSync(path, original),
      () => statSync(path).ctimeMs,
      startAt,
    );
  };
  const first = await runOnce(root, { dir, outcome: (file) => (file === A ? { during } : {}) });
  expect(first.code).toBe(0);
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test("no audit: nothing is served, and nothing is stored", async () => {
  const { root, dir } = fixture();
  const first = await runOnce(root, { dir });
  expect(first.lines).toContain(shadowLine(0));
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(0));
});

test("an audit that opened a file outside the key serves nothing", async () => {
  const { root, dir } = fixture();
  const tree = treeInputs(root);
  writeAudit(dir, auditId(tree, "src/a.test.ts", {}), {
    at: 0,
    file: "src/a.test.ts",
    passed: true,
    cases: 1,
    skipped: 0,
    files: ["src/a.test.ts", "src/elsewhere.txt"],
    folders: [],
  });
  auditAll(root, dir, [B]);
  await runOnce(root, { dir });
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test.each([
  ["did not pass", { passed: false }],
  ["had a skipped case", { skipped: 1 }],
  ["counted more cases than the run has", { cases: 2 }],
] as const)("an audit that %s serves nothing for its file", async (_name, change) => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  auditAll(root, dir, [A], change);
  await runOnce(root, { dir });
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test.each([
  ["CI is set", { env: { CI: "1" } }, "CI set"],
  ["arguments follow --", { passThrough: ["-t", "works"] }, "arguments after --"],
  ["--no-store is given", { noStore: true }, "--no-store"],
  ["installed modules do not match the lock", { modules: () => ({ ok: false, line: "refused" }) }, "node_modules do not match the lock"],
  ["the real module check refuses, even with RUN_GUARD_OVERRIDE set", { realModules: true, env: { RUN_GUARD_OVERRIDE: "deps" } }, "node_modules do not match the lock"],
] as const)("the store is off when %s: every file runs and nothing is stored", async (_name, options, reason) => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  const result = await runOnce(root, { dir, ...options });
  expect(result.lines).toContain(`test:fast: verdict store: off (${reason})`);
  expect(result.ran).toEqual([A, B]);
  expect(readRuns(dir)).toEqual([]);
});

test("a store path that is a file turns the store off: every file runs", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(dir, "not a folder\n");
  const result = await runOnce(root, { dir });
  expect(result.lines).toContain("test:fast: verdict store: off (store path is not a folder)");
  expect(result.ran).toEqual([A, B]);
});

test("an error in a hook turns the store off and runs every file", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  const result = await runOnce(root, {
    dir,
    load: () => {
      throw new Error("boom");
    },
  });
  expect(result.code).toBe(0);
  expect(result.lines).toContain("test:fast: verdict store: off (boom)");
  expect(result.ran).toEqual([A, B]);
});

test("an error after the shards in skip mode says how many files the store skipped", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir, shards: 2, outcome: (file) => (file === B ? { cases: [{ failed: true }] } : {}) });
  let loads = 0;
  const result = await runOnce(root, {
    dir,
    mode: "skip",
    load: () => {
      loads += 1;
      if (loads > 1) throw new Error("boom");
      return 1;
    },
  });
  expect(result.code).toBe(0);
  expect(result.lines).toContain("test:fast: verdict store: off (boom), skipped 1 of 2 files from the store");
  expect(result.ran).toEqual([B]);
});

test("a changed key module gives every key another value: the next run serves nothing", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir });
  writeFileSync(join(root, "scripts/verdict-store.ts"), "export const version = 2;\n");
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(0));
});
