import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ageAudits,
  audit,
  exitCodeTest,
  foldersUnder,
  full,
  markerFolder,
  markerTest,
  OFF_EACCES,
  plant,
  put,
  removePlanted,
  runStore,
  type Planted,
} from "./test-support/verdict-planted.ts";
import { readRuns } from "./verdict-store.ts";

const FILE = "src/x.test.ts";
const FILE_B = "src/b.test.ts";
// limit: 30 s (bun's default, no own limit); measured 10.66 s for the 19 cases alone at load 3.6-4.1 (audits, shadow and skip runs, bun test children).

afterEach(() => {
  removePlanted();
});

/** The skip run's exit and the files it ran, and the plain `bun test`'s exit of `file`: a served file exits 0 and runs no child. */
async function skipAndFull(planted: Planted, file: string): Promise<{ skip: number; full: number; ran: string[] }> {
  const skip = await runStore(planted, "skip");
  return { skip: skip.code, full: await full(planted, file), ran: skip.ran };
}

test("P1: a test that reads a marker outside the repository is not served after the marker turns bad", async () => {
  const marker = join(markerFolder(), "opt.txt");
  writeFileSync(marker, "ok");
  const planted = plant({ [FILE]: markerTest(marker) });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  ageAudits(planted, 8);
  writeFileSync(marker, "bad");
  expect((await runStore(planted, "shadow")).code).toBe(1);
  writeFileSync(marker, "ok");
  expect((await audit(planted, ["--all"])).code).toBe(0);
  writeFileSync(marker, "bad");
  expect(await skipAndFull(planted, FILE)).toEqual({ skip: 1, full: 1, ran: [`./${FILE}`] });
});

test("P11: a test that reads an undeclared file only while a marker outside the repository exists is not served once that file turns bad", async () => {
  const marker = join(markerFolder(), "on");
  const planted = plant({
    "src/x.txt": "ok\n",
    [FILE_B]: `import { expect, test } from "bun:test";\nimport { existsSync, readFileSync } from "node:fs";\n\ntest("opened", () => {\n  if (existsSync(${JSON.stringify(marker)})) expect(readFileSync("src/x.txt", "utf8")).toBe("ok\\n");\n});\n`,
  });
  writeFileSync(marker, "");
  expect((await audit(planted, ["--all"])).code).toBe(1);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "src/x.txt", "bad\n");
  rmSync(marker);
  expect((await audit(planted, ["--all"])).code).toBe(0);
  writeFileSync(marker, "");
  expect(await skipAndFull(planted, FILE_B)).toEqual({ skip: 1, full: 1, ran: [`./${FILE_B}`] });
});

/** A test that expects `data` to hold two entries (the one committed, and one a shadow run's shard writes). */
function listingTest(): string {
  return `import { expect, test } from "bun:test";\nimport { readdirSync } from "node:fs";\n\ntest("listing", () => {\n  expect(readdirSync("data")).toHaveLength(2);\n});\n`;
}

/** A test that expects the whole content of `note.json`, one folder up from the test, to be `ok` and a newline, when the file exists. */
function linkedTest(): string {
  return `import { expect, test } from "bun:test";\nimport { existsSync, readFileSync } from "node:fs";\nimport { join } from "node:path";\n\ntest("note", () => {\n  const note = join(import.meta.dir, "..", "note.json");\n  if (existsSync(note)) expect(readFileSync(note, "utf8")).toBe("ok\\n");\n});\n`;
}

test("P7: a listed folder that changes during the shadow run is not served: the skip run runs the file, which is red", async () => {
  const planted = plant({ [FILE]: listingTest(), "data/a.txt": "a\n" });
  const extra = join(planted.root, "data/b.txt");
  writeFileSync(extra, "b\n");
  expect((await audit(planted, ["--all"])).code).toBe(0);
  rmSync(extra);
  const during = { before: () => writeFileSync(extra, "b\n"), after: () => rmSync(extra) };
  expect((await runStore(planted, "shadow", { during })).code).toBe(0);
  expect(await skipAndFull(planted, FILE)).toEqual({ skip: 1, full: 1, ran: [`./${FILE}`] });
});

test("control for P7: with both entries committed the listed folder is unchanged, and the store serves the file", async () => {
  const planted = plant({ [FILE]: listingTest(), "data/a.txt": "a\n", "data/b.txt": "b\n" });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  const skip = await runStore(planted, "skip");
  expect(skip.code).toBe(0);
  expect(skip.ran).toEqual([]);
});

/** A test that expects the folder `data/extra` to hold one entry. */
function extraTest(): string {
  return `import { expect, test } from "bun:test";\nimport { readdirSync } from "node:fs";\n\ntest("extra", () => {\n  expect(readdirSync(["data", "extra"].join("/"))).toHaveLength(1);\n});\n`;
}

test("S4: a listed folder gone after the shadow run is not served: the skip run runs the file, which is red", async () => {
  const planted = plant({ [FILE]: extraTest(), "data/.keep": "" });
  const extra = join(planted.root, "data/extra");
  put(planted, "data/extra/one.txt", "1\n");
  expect((await audit(planted, ["--all"])).code).toBe(0);
  rmSync(extra, { recursive: true, force: true });
  // The folder is made before the shard and removed after it: when the run's folders are checked it has no ctime, which is a change.
  const during = { before: () => put(planted, "data/extra/one.txt", "1\n"), after: () => rmSync(extra, { recursive: true, force: true }) };
  expect((await runStore(planted, "shadow", { during })).code).toBe(0);
  expect(await skipAndFull(planted, FILE)).toEqual({ skip: 1, full: 1, ran: [`./${FILE}`] });
});

test("P10: a test reached through a linked folder is not served, and its record says why", async () => {
  const planted = plant({ ".agent/monitor/m.test.ts": linkedTest(), ".agent/note.json": "ok\n" }, { monitor: ".agent/monitor" });
  expect((await audit(planted, ["monitor/m.test.ts"])).code).toBe(0);
  expect((await runStore(planted, "shadow", { testPaths: ["./monitor"] })).code).toBe(0);
  put(planted, ".agent/note.json", "bad\n");
  const skip = await runStore(planted, "skip", { testPaths: ["./monitor"] });
  expect(skip.code).toBe(1);
  expect(skip.ran).toEqual(["./monitor/m.test.ts"]);
  expect(await full(planted, "monitor/m.test.ts")).toBe(1);
  const record = readRuns(planted.store).at(-1)!;
  expect(record.files.map((entry) => entry.why)).toEqual(["code reached through a link"]);
});

test("control: with no change the store serves the file: the skip run runs nothing and exits 0", async () => {
  const planted = plant({
    [FILE]: `import { expect, test } from "bun:test";\n\ntest("plain", () => {\n  expect(1).toBe(1);\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  const skip = await runStore(planted, "skip");
  expect(skip.code).toBe(0);
  expect(skip.ran).toEqual([]);
  expect(skip.lines).toContain("test:fast: verdict store: skip, skipped 1 of 1 files from the store");
});

const FILE_A = "src/a.test.ts";

/** A test file whose one case passes, and whose run then throws from a timer after its tests when the marker is not `ok`. */
function lateThrowTest(marker: string): string {
  return `import { afterAll, expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\n\ntest("t", () => {\n  expect(1).toBe(1);\n});\n\nafterAll(async () => {\n  setTimeout(() => {\n    if (readFileSync(${JSON.stringify(marker)}, "utf8") !== "ok") throw new Error("late");\n  }, 1);\n  await new Promise((resolve) => setTimeout(resolve, 30));\n});\n`;
}

/** The `stored` of each file in the last record of the planted store, in the record's order. */
function storedInLastRecord(planted: Planted): (string | undefined)[] {
  return readRuns(planted.store).at(-1)!.files.map((entry) => entry.stored);
}

// Each row: a test file whose marker turns bad after the run, the `stored` value that run records for it, and whether the
// run leaves a mark: a late throw and an exit code mark the file, a red case in it does not.
test.each([
  ["late throw", lateThrowTest, "marked", true],
  ["exit code", exitCodeTest, "marked", true],
  ["control for the late throw", markerTest, "red", false],
] as const)("%s: the file is not served after its marker turns bad, and the record stores the value its case gives", async (_label, build, stored, marked) => {
  const marker = join(markerFolder(), "marker.txt");
  writeFileSync(marker, "ok");
  const planted = plant({ [FILE]: build(marker) });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  writeFileSync(marker, "bad");
  expect((await runStore(planted, "shadow")).code).toBe(1);
  expect(storedInLastRecord(planted)).toEqual([stored]);
  expect(existsSync(join(planted.store, "mark"))).toBe(marked);
  expect(await skipAndFull(planted, FILE)).toEqual({ skip: 1, full: 1, ran: [`./${FILE}`] });
});

test("two files: a red case in one and a late throw in the other are both run by the next skip run", async () => {
  const markerA = join(markerFolder(), "a.txt");
  const markerX = join(markerFolder(), "x.txt");
  writeFileSync(markerA, "ok");
  writeFileSync(markerX, "ok");
  const planted = plant({ [FILE_A]: markerTest(markerA), [FILE]: lateThrowTest(markerX) });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  writeFileSync(markerA, "bad");
  writeFileSync(markerX, "bad");
  expect((await runStore(planted, "shadow")).code).toBe(1);
  expect(storedInLastRecord(planted).sort()).toEqual(["marked", "red"]);
  writeFileSync(markerA, "ok");
  put(planted, FILE_A, `${markerTest(markerA)}// a comment, a new input of this file\n`);
  const skip = await runStore(planted, "skip");
  expect(skip.code).toBe(1);
  expect(skip.ran.sort()).toEqual([`./${FILE}`, `./${FILE_A}`].sort());
  expect(await full(planted, FILE)).toBe(1);
});

const HELPER = "src/helper.ts";
const GOOD_HELPER = "export const v = 1;\n";

/** A test file that imports the helper, then runs `build`'s test. */
function importingTest(build: string): string {
  return `import "./helper.ts";\n${build}`;
}

/** The record's `red` and `stored` of each file in the last record of the planted store. */
function redAndStoredInLastRecord(planted: Planted): { red: boolean | "unknown"; stored: string | undefined }[] {
  return readRuns(planted.store).at(-1)!.files.map((entry) => ({ red: entry.red, stored: entry.stored }));
}

/**
 * Audits the planted file and runs it clean, then makes its marker bad and its helper `start`: the red run restores the good
 * helper before its shard starts, so the inputs move during the run. Returns the red run's exit code.
 */
async function redOfMovedInputs(planted: Planted, marker: string, start: string): Promise<number> {
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  writeFileSync(marker, "bad");
  put(planted, HELPER, start);
  const restore = { before: () => put(planted, HELPER, GOOD_HELPER), after: () => undefined };
  return (await runStore(planted, "shadow", { during: restore })).code;
}

// Each row: the helper's text the file's audit and first run do not see (the start text, set after the first run), the test
// and the value its red run records. The shadow run restores the good helper before the shard starts.
test.each([
  ["probe C", "export const v = 2;\n", markerTest, true, "red"],
  ["probe C2", "export const v = 2;\n", exitCodeTest, "unknown", "marked"],
  ["no key at the start", 'import "./gone.ts";\nexport const v = 1;\n', markerTest, true, "no key"],
] as const)("%s: a red of inputs that change during the run is also marked under their new base key: the skip run runs the file", async (_label, start, build, red, stored) => {
  const marker = join(markerFolder(), "moved.txt");
  writeFileSync(marker, "ok");
  const planted = plant({ [HELPER]: GOOD_HELPER, [FILE]: importingTest(build(marker)) });
  expect(await redOfMovedInputs(planted, marker, start)).toBe(1);
  expect(redAndStoredInLastRecord(planted)).toEqual([{ red, stored }]);
  expect(await skipAndFull(planted, FILE)).toEqual({ skip: 1, full: 1, ran: [`./${FILE}`] });
});

test("the mark of a red with moved inputs is left by the next clean run: its pass is stored again and served", async () => {
  const marker = join(markerFolder(), "left.txt");
  writeFileSync(marker, "ok");
  const planted = plant({ [HELPER]: GOOD_HELPER, [FILE]: importingTest(exitCodeTest(marker)) });
  expect(await redOfMovedInputs(planted, marker, "export const v = 2;\n")).toBe(1);
  expect(redAndStoredInLastRecord(planted)).toEqual([{ red: "unknown", stored: "marked" }]);
  writeFileSync(marker, "ok");
  expect((await runStore(planted, "shadow")).code).toBe(0);
  expect(redAndStoredInLastRecord(planted)).toEqual([{ red: false, stored: "stored" }]);
  expect(readRuns(planted.store).at(-1)!.files.map((entry) => entry.why)).toEqual(["marked by a red, no pass since"]);
  const skip = await runStore(planted, "skip");
  expect(skip.code).toBe(0);
  expect(skip.ran).toEqual([]);
});

const DATA = "data/input.txt";

/** A test file that reads a checkout file its imports do not name: the file is a data input it declares, not code. */
function readingTest(path: string): string {
  return `// check-reads: ${path}\nimport { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\n\ntest("reads", () => {\n  expect(readFileSync(${JSON.stringify(path)}, "utf8")).toBe("ok");\n});\n`;
}

// File A (first in the run) moves its helper during the run. File B's data input is unreadable during the run: the tree read
// only stats data files, so it succeeds, and B's key after the run throws. A's mark must still be written.
test.skipIf(process.getuid?.() === 0)("a red file whose key cannot be made after the run does not drop the mark of the red file before it", async () => {
  const marker = join(markerFolder(), "two.txt");
  writeFileSync(marker, "ok");
  const planted = plant({ [HELPER]: GOOD_HELPER, [FILE_A]: importingTest(markerTest(marker)), [FILE_B]: readingTest(DATA), [DATA]: "ok" });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  writeFileSync(marker, "bad");
  put(planted, HELPER, "export const v = 2;\n");
  const dataPath = join(planted.root, DATA);
  const restore = { before: () => { put(planted, HELPER, GOOD_HELPER); chmodSync(dataPath, 0o000); }, after: () => undefined };
  try {
    const red = await runStore(planted, "shadow", { during: restore });
    expect(red.code).toBe(1);
    expect(red.lines.some((line) => line.includes("verdict store: off"))).toBe(true);
    chmodSync(dataPath, 0o644);
    expect((await runStore(planted, "skip")).ran.sort()).toEqual([`./${FILE_A}`, `./${FILE_B}`].sort());
  } finally {
    chmodSync(dataPath, 0o644);
  }
});

test.skipIf(process.getuid?.() === 0)("probe D: a store that cannot be written turns off for the run: the skip run runs the failing file, and the shadow run says why", async () => {
  const marker = join(markerFolder(), "probe.txt");
  writeFileSync(marker, "ok");
  const planted = plant({ [FILE]: markerTest(marker) });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  writeFileSync(marker, "bad");
  const folders = foldersUnder(planted.store);
  let shadow: Awaited<ReturnType<typeof runStore>>;
  let skip: Awaited<ReturnType<typeof runStore>>;
  for (const folder of folders) chmodSync(folder, 0o555);
  try {
    shadow = await runStore(planted, "shadow");
    skip = await runStore(planted, "skip");
  } finally {
    for (const folder of folders) chmodSync(folder, 0o755);
  }
  expect(shadow.code).toBe(1);
  expect({ skip: skip.code, ran: skip.ran }).toEqual({ skip: 1, ran: [`./${FILE}`] });
  expect(await full(planted, FILE)).toBe(1);
  expect(shadow.lines.some(OFF_EACCES)).toBe(true);
});

test.skipIf(process.getuid?.() === 0)("only the store's top folder locked: the red file is not served", async () => {
  const marker = join(markerFolder(), "probe.txt");
  writeFileSync(marker, "ok");
  const planted = plant({ [FILE]: markerTest(marker) });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  writeFileSync(marker, "bad");
  let red: Awaited<ReturnType<typeof runStore>>;
  chmodSync(planted.store, 0o555);
  try {
    red = await runStore(planted, "shadow");
  } finally {
    chmodSync(planted.store, 0o755);
  }
  expect(red.code).toBe(1);
  expect(await skipAndFull(planted, FILE)).toEqual({ skip: 1, full: 1, ran: [`./${FILE}`] });
  expect(red.lines.some(OFF_EACCES)).toBe(true);
});

// The store reads the tree after the shard; a mode 000 file that exists then makes it go off, after the file's fail is written.
test.skipIf(process.getuid?.() === 0)("an unreadable file after the shard:the file's red is stored before the store goes off, and a skip run does not serve it", async () => {
  const marker = join(markerFolder(), "unreadable.txt");
  writeFileSync(marker, "ok");
  const planted = plant({ [FILE]: markerTest(marker) });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  writeFileSync(marker, "bad");
  const unreadable = join(planted.root, "src/z.ts");
  const bad = await runStore(planted, "shadow", { during: { before: () => writeFileSync(unreadable, "", { mode: 0o000 }), after: () => undefined } });
  rmSync(unreadable, { force: true });
  expect(bad.lines.some(OFF_EACCES)).toBe(true);
  expect(await skipAndFull(planted, FILE)).toEqual({ skip: 1, full: 1, ran: [`./${FILE}`] });
});
