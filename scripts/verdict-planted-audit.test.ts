import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  REMAKE_SCRATCH,
  ageAudits,
  audit,
  declaredLine,
  exitCodeTest,
  full,
  markerFolder,
  markerTest,
  plant,
  put,
  removePlanted,
  runStore,
  type Planted,
} from "./test-support/verdict-planted.ts";
import { readRuns } from "./verdict-store.ts";

const FILE = "src/x.test.ts";
const HELPER = "src/helper.ts";
const PASS_TEST = `import { expect, test } from "bun:test";\ntest("a", () => {\n  expect(1).toBe(1);\n});\n`;
const ROOT_USER = process.getuid?.() === 0;
// limit: 30 s (bun's default, no own limit); the 11 tests ran in 10.42 s at load 107-121 (a4-2, 2026-12-23).
/** Folders whose modes a test changed: set back before a run that must see them writable, and in `afterEach` before the planted repository is removed. */
const locked: string[] = [];

afterEach(() => {
  for (const folder of locked.splice(0)) chmodSync(folder, 0o755);
  removePlanted();
});

/** A marker file outside the repository, holding `text`: the test reads it, so a change of it is a red. */
function marker(text: string): string {
  const file = join(markerFolder(), "m.txt");
  writeFileSync(file, text);
  return file;
}

/** The skip run's exit and the file it ran, with a plain `bun test`'s exit, for a file that is red now. */
async function skipAndFull(planted: Planted): Promise<{ skip: number; full: number; ran: string[] }> {
  const skip = await runStore(planted, "skip");
  return { skip: skip.code, full: await full(planted, FILE), ran: skip.ran };
}

/** Moves the mtime of every file under `path` (recursively) to a minute ahead of now. */
function datedAhead(path: string): void {
  const at = (Date.now() + 60_000) / 1000;
  for (const name of readdirSync(path)) {
    const file = join(path, name);
    if (statSync(file).isDirectory()) datedAhead(file);
    else utimesSync(file, at, at);
  }
}

/**
 * The checkout that changes back during a red audit: `helper` is `v = 1` at the start; the red audit of `FILE` runs
 * after `a.test.ts` (which remakes `scratch/work`), and `say` sets the helper back to `v = 1` at that line.
 */
function plantChangedBack(marking: string): { planted: Planted; m: string } {
  const m = marker(marking);
  const planted = plant({
    "scratch/work/keep.txt": "k\n",
    [HELPER]: "export const v = 1;\n",
    "src/a.test.ts": REMAKE_SCRATCH,
    [FILE]: `import "./helper.ts";\n${markerTest(m)}`,
  });
  return { planted, m };
}

async function redWhileChangedBack(planted: Planted): Promise<{ lines: string[]; code: number }> {
  put(planted, HELPER, "export const v = 2;\n");
  return audit(planted, ["--lanes", "1", "src/a.test.ts", FILE], {
    say: (line) => {
      if (line.startsWith("src/a.test.ts: ")) put(planted, HELPER, "export const v = 1;\n");
    },
  });
}

test("the checkout changes back during a red audit: the skip run runs the test", async () => {
  const { planted, m } = plantChangedBack("ok");
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  writeFileSync(m, "bad");
  const red = await redWhileChangedBack(planted);
  expect(red.lines).toContain(`changed during the audit: ${FILE} (no audit written)`);
  const after = await skipAndFull(planted);
  expect({ skip: after.skip, full: after.full }).toEqual({ skip: 1, full: 1 });
  expect(after.ran).toContain(`./${FILE}`);
});

test.each([[["pass"]], [["pass", "audit"]]])(
  "a store folder dated ahead of the clock (%j) does not hide a red in the copy: the skip run runs the test",
  async (dated: string[]) => {
    const m = marker("ok");
    const planted = plant({
      "data/x.txt": "d\n",
      [FILE]: `${declaredLine("data/x.txt")}\nimport { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\n\ntest("m", () => {\n  const m = readFileSync(${JSON.stringify(m)}, "utf8");\n  if (m === "ok") readFileSync("data/x.txt", "utf8");\n  expect(m).toBe("ok");\n});\n`,
    });
    expect((await audit(planted, ["--all"])).code).toBe(0);
    expect((await runStore(planted, "shadow")).code).toBe(0);
    for (const folder of dated) datedAhead(join(planted.store, folder));
    writeFileSync(m, "bad");
    const red = await audit(planted, ["--all"]);
    expect(red.code).toBe(0);
    expect(red.lines).toContain(`red in the copy: ${FILE} (reason: red)`);
    writeFileSync(m, "ok");
    expect((await audit(planted, ["--all"])).code).toBe(0);
    writeFileSync(m, "bad");
    const skip = await runStore(planted, "skip", { aheadMs: 120_000 });
    expect({ skip: skip.code, full: await full(planted, FILE) }).toEqual({ skip: 1, full: 1 });
    expect(skip.ran).toEqual([`./${FILE}`]);
  },
);

test("the key format moves back during a red audit: the skip run runs the test", async () => {
  const m = marker("ok");
  const planted = plant({
    "scripts/verdict-finish.ts": "export const part = 1;\n",
    "src/a.test.ts": PASS_TEST,
    [FILE]: markerTest(m),
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "scripts/verdict-finish.ts", "export const part = 2;\n");
  writeFileSync(m, "bad");
  const red = await audit(planted, ["--lanes", "1", "src/a.test.ts", FILE], {
    say: (line) => {
      if (line.startsWith("src/a.test.ts: ")) put(planted, "scripts/verdict-finish.ts", "export const part = 1;\n");
    },
  });
  expect(red.lines.filter((line) => line.startsWith(`changed during the audit: ${FILE}`))).toEqual([]);
  writeFileSync(m, "ok");
  expect((await audit(planted, ["--all"])).code).toBe(0);
  writeFileSync(m, "bad");
  const after = await skipAndFull(planted);
  expect({ skip: after.skip, full: after.full }).toEqual({ skip: 1, full: 1 });
  expect(after.ran).toContain(`./${FILE}`);
});

test.skipIf(ROOT_USER)("a mark folder that cannot be written refuses the audit of a red, and the skip run runs the test", async () => {
  const { planted, m } = plantChangedBack("ok");
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  const mark = join(planted.store, "mark");
  mkdirSync(mark, { recursive: true });
  chmodSync(mark, 0o555);
  locked.push(mark);
  writeFileSync(m, "bad");
  const red = await redWhileChangedBack(planted);
  expect(red.code).toBe(2);
  expect(red.lines.some((line) => line.startsWith("verdicts: audit failed: ") && line.includes("EACCES"))).toBe(true);
  for (const folder of locked.splice(0)) chmodSync(folder, 0o755);
  const after = await skipAndFull(planted);
  expect({ skip: after.skip, full: after.full }).toEqual({ skip: 1, full: 1 });
  expect(after.ran).toContain(`./${FILE}`);
});

for (const which of ["mark", "pass"] as const) {
  test.skipIf(ROOT_USER)(`a store folder that cannot be written (${which}) refuses the audit of a red`, async () => {
    const m = marker("ok");
    const planted = plant({ [FILE]: markerTest(m) });
    expect((await audit(planted, ["--all"])).code).toBe(0);
    expect((await runStore(planted, "shadow")).code).toBe(0);
    const folders =
      which === "mark"
        ? [join(planted.store, "mark")]
        : readdirSync(join(planted.store, "pass")).map((name) => join(planted.store, "pass", name));
    if (which === "mark") mkdirSync(folders[0]!, { recursive: true });
    for (const folder of folders) {
      chmodSync(folder, 0o555);
      locked.push(folder);
    }
    writeFileSync(m, "bad");
    const red = await audit(planted, ["--all"]);
    expect(red.code).toBe(2);
    expect(red.lines.some((line) => line.startsWith("verdicts: audit failed: ") && line.includes("EACCES"))).toBe(true);
    for (const folder of locked.splice(0)) chmodSync(folder, 0o755);
    const after = await skipAndFull(planted);
    expect({ skip: after.skip, full: after.full }).toEqual({ skip: 1, full: 1 });
    expect(after.ran).toContain(`./${FILE}`);
  });
}

/** The red run's audit state: the stored audit dated ahead or too old, or the inputs moved during the run (`v = 2` at start). */
const STALE_ROWS = [
  ["dated ahead, shadow", "shadow", "ahead", false, false],
  ["dated ahead, skip", "skip", "ahead", false, false],
  ["too old", "shadow", "old", false, true],
  ["inputs moved", "shadow", "ahead", true, false],
] as const;

/** The `.json` files under `folder`, at any depth: 0 when the folder is absent. */
function jsonFiles(folder: string): number {
  if (!existsSync(folder)) return 0;
  return readdirSync(folder, { recursive: true }).filter((name) => String(name).endsWith(".json")).length;
}

test.each(STALE_ROWS)(
  "a red run that cannot use its stored audit (%s) removes that pass: the skip run runs the test",
  async (_name, mode, stale, inputsMove, reaudit) => {
    const m = marker("ok");
    const planted = plant({
      [HELPER]: "export const v = 1;\n",
      [FILE]: `import "./helper.ts";\n${exitCodeTest(m)}`,
    });
    expect((await audit(planted, ["--all"])).code).toBe(0);
    expect((await runStore(planted, "shadow")).code).toBe(0);
    datedAhead(join(planted.store, "pass"));
    if (stale === "ahead") datedAhead(join(planted.store, "audit"));
    else ageAudits(planted, 8);
    if (inputsMove) put(planted, HELPER, "export const v = 2;\n");
    writeFileSync(m, "bad");
    const red = await runStore(planted, mode, {
      during: inputsMove ? { before: () => put(planted, HELPER, "export const v = 1;\n"), after: () => {} } : undefined,
    });
    expect(red.code).toBe(1);
    const record = readRuns(planted.store).at(-1)!;
    const seen = {
      passes: jsonFiles(join(planted.store, "pass")),
      record: record.files.map((entry) => [entry.key, entry.why, entry.stored]),
    };
    if (reaudit) {
      writeFileSync(m, "ok");
      expect((await audit(planted, ["--all"])).code).toBe(0);
      writeFileSync(m, "bad");
    }
    const skip = await runStore(planted, "skip", { aheadMs: 120_000 });
    expect({ ...seen, skip: skip.code, full: await full(planted, FILE), ran: skip.ran }).toEqual({
      passes: 0,
      record: [[null, "no audit", "marked"]],
      skip: 1,
      full: 1,
      ran: [`./${FILE}`],
    });
  },
);
