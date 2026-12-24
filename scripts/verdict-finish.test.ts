import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { A, B, auditAll, fixture, removeFixtures, runOnce, shadowLine, type RunResult } from "./test-support/test-fast-cli-fixture.ts";
import { readRuns } from "./verdict-store.ts";

/** Root reads and writes anything, so the cases that deny access to a folder skip for root. */
const ROOT_USER = process.getuid?.() === 0;

afterEach(removeFixtures);

/** The pass folder and each of its buckets: a store whose passes cannot be removed has these read-only. */
function passFolders(dir: string): string[] {
  const pass = join(dir, "pass");
  return [pass, ...readdirSync(pass).map((bucket) => join(pass, bucket))];
}

/** The path of the pass of `file` as the last record of the store names its key. */
function passFileOfLastRecord(dir: string, file: string): string {
  const key = readRuns(dir).at(-1)!.files.find((entry) => entry.file === file)!.key!;
  return join(dir, "pass", key.slice(0, 2), `${key}.json`);
}

test.skipIf(ROOT_USER).each([
  ["fails", { cases: [{ failed: true }] }],
  ["exits 1 with its case passed", { cases: [{}], exit: 1 }],
] as const)("a file that %s while the passes of the store cannot be removed: stored as store failed, and the run says why", async (_label, outcome) => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  const folders = passFolders(dir);
  for (const folder of folders) chmodSync(folder, 0o555);
  let during: RunResult;
  try {
    during = await runOnce(root, { dir, shards: 2, outcome: (file) => (file === A ? { ...outcome } : {}) });
  } finally {
    for (const folder of folders) chmodSync(folder, 0o755);
  }
  expect(during.code).toBe(1);
  expect(during.lines.some((line) => line.startsWith("test:fast: verdict store: off (") && line.includes("EACCES"))).toBe(true);
  const record = readRuns(dir).at(-1)!;
  expect(record.files.find((entry) => entry.file === A)!.stored).toBe("store failed");
  // The folders are back: A's fail or mark keeps it out, B's pass (stored by the first run) is served.
  expect((await runOnce(root, { dir })).lines).toContain(shadowLine(1));
});

test.skipIf(ROOT_USER)("a mark folder that cannot be read says so: A, which failed, is stored as red, and B, which passed, as a mark that cannot be read", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  const mark = join(dir, "mark");
  mkdirSync(mark);
  chmodSync(mark, 0o000);
  let during: RunResult;
  try {
    during = await runOnce(root, { dir, shards: 2, outcome: (file) => (file === A ? { cases: [{ failed: true }] } : {}) });
  } finally {
    chmodSync(mark, 0o755);
  }
  expect(during.code).toBe(1);
  const record = readRuns(dir).at(-1)!;
  const verdictOf = (file: string) => {
    const entry = record.files.find((item) => item.file === file)!;
    return [entry.why, entry.stored];
  };
  expect([verdictOf(A), verdictOf(B)]).toEqual([
    ["a mark that cannot be read", "red"],
    ["a mark that cannot be read", "a mark that cannot be read"],
  ]);
});

test("a pass of a file the run marks is removed, so a later run with a clock ahead does not serve it", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  // B's pass is dated 60 s after now: later than the mark this run writes, so only its removal keeps it out.
  const passB = passFileOfLastRecord(dir, B);
  const later = (performance.timeOrigin + performance.now()) / 1000 + 60;
  utimesSync(passB, later, later);
  const marked = await runOnce(root, { dir, shards: 2, outcome: (file) => (file === B ? { cases: [{}], exit: 1 } : {}) });
  expect(marked.code).toBe(1);
  // A run whose clock is 120 s ahead: A's pass is served, B has none.
  expect((await runOnce(root, { dir, aheadMs: 120_000 })).lines).toContain(shadowLine(1));
});

/** The `.json` files under `folder`, at any depth: 0 when the folder is absent. */
function jsonFilesUnder(folder: string): number {
  return existsSync(folder) ? readdirSync(folder, { recursive: true }).filter((name) => String(name).endsWith(".json")).length : 0;
}

/** Moves the mtime of every stored audit `seconds` from now: negative is in the past, positive is dated ahead. */
function auditsMovedFromNow(dir: string, seconds: number): void {
  const folder = join(dir, "audit");
  const at = Date.now() / 1000 + seconds;
  for (const name of readdirSync(folder)) utimesSync(join(folder, name), at, at);
}

test.each([
  ["8 days old", -8 * 86_400],
  ["dated 60 s ahead", 60],
] as const)("a stored audit that is %s cannot serve: a green run stores no pass, a red one stores its fail under the base key", async (_label, seconds) => {
  const { root, dir } = fixture();
  auditAll(root, dir, [A, B], { folders: ["src"] });
  auditsMovedFromNow(dir, seconds);
  expect((await runOnce(root, { dir })).code).toBe(0);
  const passed = readRuns(dir).at(-1)!.files.find((entry) => entry.file === A)!;
  expect({ key: passed.key, why: passed.why, stored: passed.stored, wouldSkip: passed.wouldSkip }).toEqual({
    key: null,
    why: "no audit",
    stored: "no key",
    wouldSkip: false,
  });
  expect(jsonFilesUnder(join(dir, "pass"))).toBe(0);
  const red = await runOnce(root, { dir, shards: 2, outcome: (file) => (file === A ? { cases: [{ failed: true }] } : {}) });
  expect(red.code).toBe(1);
  expect(jsonFilesUnder(join(dir, "fail"))).toBe(1);
  // A fresh audit with no listed folder: its key is the base key, so only a fail stored there refuses A.
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  const after = readRuns(dir).at(-1)!.files.find((entry) => entry.file === A)!;
  expect([after.why, after.stored]).toEqual(["a fail of these inputs is stored", "a fail of these inputs is stored"]);
});
