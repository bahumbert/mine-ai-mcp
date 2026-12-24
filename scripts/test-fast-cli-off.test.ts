import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  A,
  auditAll,
  B,
  fixture,
  removeFixtures,
  runOnce,
  shadowLine,
  type RunResult,
} from "./test-support/test-fast-cli-fixture.ts";
import { foldersUnder, OFF_EACCES } from "./test-support/verdict-planted.ts";
import { prune, readRuns } from "./verdict-store.ts";

/** The line of a store that is off because it cannot be written: the write's error code (or its message), then the store folder. */
const unwritable = (code: string, dir: string): string => `test:fast: verdict store: off (store cannot be written: ${code} ${dir})`;
/** A red of file A only: its one case failed. */
const redA = (file: string) => (file === A ? { cases: [{ failed: true }] } : {});
/** A write probe that refuses the store once, as a file-descriptor limit would (`EMFILE`). */
const emfileProbe = (): void => {
  throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
};
/**
 * The folders a test locks, and the files the next shadow run skips. With two shards the red file A is alone in its shard,
 * which exits 1, and its passing sibling B is in the other, which exits 0: B is not marked, so B's pass stays. A's pass goes
 * unless a lock refuses its removal: a lock of the top folder alone leaves `pass/` writable (1 skip); with every folder
 * locked both passes stay (2 skips, the residual the spec names).
 */
const LOCKS: [string, (dir: string) => string[], number][] = [
  ["the top folder", (dir) => [dir], 1],
  ["every folder", (dir) => foldersUnder(dir), 2],
];

afterEach(removeFixtures);

test.skipIf(process.getuid?.() === 0)("a store folder that cannot be written serves nothing: every file runs, and the run writes no record", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  expect(readRuns(dir)).toHaveLength(1);
  chmodSync(dir, 0o555);
  const locked = await runOnce(root, { dir }).finally(() => chmodSync(dir, 0o755));
  expect(locked.lines).toContain(unwritable("EACCES", dir));
  expect(locked.ran).toEqual([A, B]);
  // The off run writes no record: the first run's record is the only one.
  expect(readRuns(dir)).toHaveLength(1);
  const next = await runOnce(root, { dir });
  expect(next.lines).toContain(shadowLine(2));
  expect(readdirSync(dir).filter((name) => name.startsWith("probe-"))).toEqual([]);
});

test.each([
  ["ENOSPC", "ENOSPC", null],
  ["EDQUOT", "EDQUOT", null],
  ["EROFS", "EROFS", "EROFS"],
  ["an error with no code", undefined, "injected"],
] as const)("a write probe that fails (%s): the store is refused, or the shadow line stays", async (_label, code, cause) => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  const probe = (): void => {
    throw code === undefined ? new Error("injected") : Object.assign(new Error(`${code}: injected`), { code });
  };
  const next = await runOnce(root, { dir, probe });
  expect(next.lines).toContain(cause === null ? shadowLine(2) : unwritable(cause, dir));
});

test.skipIf(process.getuid?.() === 0).each(LOCKS)(
  "a red with %s locked: the next run skips the passes that remain, and the kept run is off because of EACCES",
  async (_label, foldersOf, skips) => {
    const { root, dir } = fixture();
    auditAll(root, dir);
    expect((await runOnce(root, { dir })).code).toBe(0);
    const folders = foldersOf(dir);
    let red: RunResult;
    for (const folder of folders) chmodSync(folder, 0o555);
    try {
      red = await runOnce(root, { dir, shards: 2, outcome: redA });
    } finally {
      for (const folder of folders) chmodSync(folder, 0o755);
    }
    expect((await runOnce(root, { dir })).lines).toContain(shadowLine(skips));
    expect(red.code).toBe(1);
    expect(red.lines.some(OFF_EACCES)).toBe(true);
  },
);

test.skipIf(process.getuid?.() === 0)("a refused write in skip mode: every file runs, and the off line says it skipped none", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  const folders = foldersUnder(dir);
  let red: RunResult;
  for (const folder of folders) chmodSync(folder, 0o555);
  try {
    red = await runOnce(root, { dir, mode: "skip", shards: 2, outcome: redA });
  } finally {
    for (const folder of folders) chmodSync(folder, 0o755);
  }
  expect(red.code).toBe(1);
  expect(red.ran).toEqual([A, B]);
  expect(red.lines.some((line) => OFF_EACCES(line) && line.endsWith(", skipped 0 of 2 files from the store"))).toBe(true);
});

test.skipIf(process.getuid?.() === 0)("inputs that moved while the top folder was locked: the red file's old pass is removed, so the next run runs it", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  const mod = join(root, "src/mod.ts");
  writeFileSync(mod, "export const value: number = 2;\n");
  chmodSync(dir, 0o555);
  let red: RunResult;
  try {
    red = await runOnce(root, {
      dir,
      shards: 2,
      outcome: (file) =>
        file === A ? { cases: [{ failed: true }], during: () => writeFileSync(mod, "export const value: number = 1;\n") } : {},
    });
  } finally {
    chmodSync(dir, 0o755);
  }
  expect((await runOnce(root, { dir })).lines).toContain(shadowLine(1));
  expect(red.code).toBe(1);
  expect(red.lines.some(OFF_EACCES)).toBe(true);
});

test("the probe fails with EMFILE: the red is still stored, and the kept run writes no record", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  const red = await runOnce(root, { dir, probe: emfileProbe, outcome: redA, shards: 2 });
  expect(red.code).toBe(1);
  expect(red.lines).toContain(unwritable("EMFILE", dir));
  expect(readRuns(dir)).toHaveLength(1);
  expect((await runOnce(root, { dir })).lines).toContain(shadowLine(1));
});

test("skip mode with a failed probe runs every file", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  const skip = await runOnce(root, { dir, mode: "skip", probe: emfileProbe });
  expect(skip.code).toBe(0);
  expect(skip.lines).toContain(unwritable("EMFILE", dir));
  expect(skip.ran).toEqual([A, B]);
});

test("a red of inputs that moved during an unserved run is marked", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  expect((await runOnce(root, { dir })).code).toBe(0);
  const mod = join(root, "src/mod.ts");
  const red = await runOnce(root, {
    dir,
    probe: emfileProbe,
    shards: 2,
    outcome: (file) =>
      file === A ? { cases: [{ failed: true }], during: () => writeFileSync(mod, "export const value: number = 3;\n") } : {},
  });
  expect(red.code).toBe(1);
  // Only A's base key is marked (its inputs as they stand after the run, mod 3): B's shard passed, so B is not marked.
  expect(existsSync(join(dir, "mark"))).toBe(true);
});

test("prune drops only a day-old probe file directly in the store folder", () => {
  const { dir } = fixture();
  mkdirSync(join(dir, "notes"), { recursive: true });
  mkdirSync(join(dir, "probe-folder"), { recursive: true });
  mkdirSync(join(dir, "probe-10"), { recursive: true });
  const now = new Date().getTime();
  const DAY = 86_400_000;
  const old = 2 * DAY;
  // Each file's age in ms; its mtime is `now` minus the age.
  const ages: [string, number][] = [
    ["probe-1", old],
    ["probe-2", 0],
    ["probe-11", DAY + 1000],
    ["probe-12", DAY - 1000],
    ["probe-results.txt", old],
    ["probe-7.bak", old],
    ["my-probe-8", old],
    ["note", old],
    ["notes/probe-data.csv", old],
    ["notes/probe-3", old],
    ["probe-folder/probe-in.txt", old],
    ["probe-10/in.txt", old],
  ];
  for (const [name, age] of ages) {
    writeFileSync(join(dir, name), "");
    utimesSync(join(dir, name), (now - age) / 1000, (now - age) / 1000);
  }
  // A link of a probe name, to an old file: a link is not followed, so it stays.
  symlinkSync(join(dir, "note"), join(dir, "probe-9"));
  prune(`${dir}/`, now);
  const stays = Object.fromEntries([...ages.map(([name]) => name), "probe-9"].map((name) => [name, existsSync(join(dir, name))]));
  expect(stays).toEqual({
    "probe-1": false,
    "probe-2": true,
    "probe-11": false,
    "probe-12": true,
    "probe-results.txt": true,
    "probe-7.bak": true,
    "my-probe-8": true,
    note: true,
    "notes/probe-data.csv": true,
    "notes/probe-3": true,
    "probe-folder/probe-in.txt": true,
    "probe-10/in.txt": true,
    "probe-9": true,
  });
});
