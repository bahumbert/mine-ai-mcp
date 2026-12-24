import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRuns } from "./verdict-store.ts";
import {
  REMAKE_SCRATCH,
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

const DECLARE = declaredLine("data/*.json");
const DECLARE_INDEX = declaredLine("data/index.json");
const DECLARE_SCRIPTS = declaredLine("data/*.sh");
const FILE = "src/x.test.ts";
// limit: 30 s (bun's default, no own limit); measured 12.7 s for the 22 tests (traces, bun test children and open probes at load 8-9).
const READS_JOIN = `import { join } from "node:path";\nconst opt = () => join(import.meta.dir, "..", "data", "opt.json");\n`;

afterEach(() => {
  removePlanted();
});

/**
 * The store's answer after a change: the exit of the `skip` run and the file it ran (so a run that failed for another
 * reason is not taken for this file's red), and the exit of a plain `bun test`.
 */
async function afterChange(planted: Planted, env?: Record<string, string>): Promise<{ skip: number; full: number; ran: string[] }> {
  const skip = await runStore(planted, "skip", { env });
  return { skip: skip.code, full: await full(planted, FILE, env), ran: skip.ran };
}

test("a test reading a path joined from import.meta.dir is run again when the file it names appears", async () => {
  const planted = plant({
    "data/.keep": "",
    [FILE]: `import { expect, test } from "bun:test";\nimport { existsSync, readFileSync } from "node:fs";\n${READS_JOIN}test("opt", () => {\n  expect(existsSync(opt()) ? readFileSync(opt(), "utf8") : "ok").toBe("ok");\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "data/opt.json", "bad");
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a test importing a module that checks data/opt.json is run again when the file appears", async () => {
  const planted = plant({
    "data/.keep": "",
    "src/reader.ts": `import { existsSync } from "node:fs";\nexport function state(): string {\n  return existsSync("data/opt.json") ? "present" : "ok";\n}\n`,
    [FILE]: `import { expect, test } from "bun:test";\nimport { state } from "./reader.ts";\n\ntest("state", () => {\n  expect(state()).toBe("ok");\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "data/opt.json", "2");
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a test importing a module that reads data/opt.json and falls back to '1' is run again when the file appears", async () => {
  const planted = plant({
    "data/.keep": "",
    "src/reader.ts": `import { readFileSync } from "node:fs";\nexport function state(): string {\n  try {\n    return readFileSync("data/opt.json", "utf8");\n  } catch {\n    return "1";\n  }\n}\n`,
    [FILE]: `import { expect, test } from "bun:test";\nimport { state } from "./reader.ts";\n\ntest("state", () => {\n  expect(state()).toBe("1");\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "data/opt.json", "2");
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a test reading a variable through a destructured env is run again when the variable changes", async () => {
  const env = { PROBE_MODE: "b" };
  const planted = plant({
    [FILE]: `import { expect, test } from "bun:test";\nconst { PROBE_MODE } = process.env;\n\ntest("mode", () => {\n  expect(PROBE_MODE ?? "a").toBe("a");\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  expect(await afterChange(planted, env)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a declared data file that changes runs the test again (control)", async () => {
  const planted = plant({
    "data/opt.json": "ok",
    [FILE]: `${DECLARE}\nimport { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\n${READS_JOIN}\ntest("declared", () => {\n  expect(readFileSync(opt(), "utf8")).toBe("ok");\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "data/opt.json", "bad");
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a file added beside an imported module, which Bun resolves to, runs the test again (control)", async () => {
  const planted = plant({
    "src/x.ts": `export const v: string = "ok";\n`,
    [FILE]: `import { expect, test } from "bun:test";\nimport { v } from "./x";\n\ntest("x", () => {\n  expect(v).toBe("ok");\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "src/x.tsx", `export const v: string = "bad";\n`);
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a run with nothing changed serves the test from the store (positive control)", async () => {
  const env = { SET_FOR_CALL: "1" };
  const planted = plant({
    "data/opt.json": "ok",
    [FILE]: `${DECLARE}\nimport { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\n${READS_JOIN}\ntest("served", () => {\n  expect(readFileSync(opt(), "utf8")).toBe("ok");\n  expect(process.env.SET_FOR_CALL).toBe("1");\n});\n`,
  });
  expect((await audit(planted, ["--all"], { env })).code).toBe(0);
  expect((await runStore(planted, "shadow", { env })).code).toBe(0);
  const skip = await runStore(planted, "skip", { env });
  expect(skip.code).toBe(0);
  expect(skip.ran).toEqual([]);
  expect(skip.lines).toContain("test:fast: verdict store: skip, skipped 1 of 1 files from the store");
});

test("a test that reads each file its declared index lists runs again when a listed file it did not audit is bad (P3)", async () => {
  const planted = plant({
    "data/index.json": "[]\n",
    [FILE]: `${DECLARE_INDEX}\nimport { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\n\ntest("listed", () => {\n  const names: string[] = JSON.parse(readFileSync("data/index.json", "utf8"));\n  for (const name of names) expect(readFileSync("data/" + name, "utf8")).toBe("ok");\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  put(planted, "data/index.json", `["b.json"]\n`);
  put(planted, "data/b.json", "ok");
  const stale = await audit(planted, ["--stale"]);
  expect(stale.lines.filter((line) => line.startsWith(`${FILE}:`))).toHaveLength(1);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "data/b.json", "bad");
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a test that reads the files a package.json 'files' list names runs again when a listed file it did not audit is bad (P3g)", async () => {
  const planted = plant({
    "package.json": `{"name":"fixture"}\n`,
    "data/b.json": "ok",
    [FILE]: `import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\n\ntest("files", () => {\n  const names: string[] = JSON.parse(readFileSync("package.json", "utf8")).files ?? [];\n  for (const name of names) expect(readFileSync(name, "utf8")).toBe("ok");\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  put(planted, "package.json", `{"name":"fixture","files":["data/b.json"]}\n`);
  const stale = await audit(planted, ["--stale"]);
  expect(stale.lines.filter((line) => line.startsWith(`${FILE}:`))).toHaveLength(1);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "data/b.json", "bad");
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a test reading a file under an environment variable runs again under that variable when the file is bad (P4)", async () => {
  const planted = plant({
    "data/b.json": "ok",
    [FILE]: `import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\n\ntest("extra", () => {\n  if (process.env.PROBE_EXTRA === "1") expect(readFileSync("data/b.json", "utf8")).toBe("ok");\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  const env = { PROBE_EXTRA: "1" };
  expect((await runStore(planted, "shadow", { env })).code).toBe(0);
  put(planted, "data/b.json", "bad");
  expect(await afterChange(planted, env)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a path that appears after the audit, holding a good value, runs the test again when it turns bad (P5d)", async () => {
  const planted = plant({
    "data/.keep": "",
    [FILE]: `import { expect, test } from "bun:test";\nimport { existsSync, readFileSync } from "node:fs";\n${READS_JOIN}test("opt", () => {\n  expect(existsSync(opt()) ? readFileSync(opt(), "utf8") : "ok").toBe("ok");\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  put(planted, "data/opt.json", "ok");
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "data/opt.json", "bad");
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a test running a declared script runs again when the script loses its executable bit (S1)", async () => {
  const planted = plant({
    "data/run.sh": "#!/bin/sh\nexit 0\n",
    [FILE]: `${DECLARE_SCRIPTS}\nimport { expect, test } from "bun:test";\n\ntest("run", () => {\n  expect(Bun.spawnSync(["./data/run.sh"]).exitCode).toBe(0);\n});\n`,
  });
  chmodSync(join(planted.root, "data/run.sh"), 0o755);
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  const control = await runStore(planted, "skip");
  expect(control.code).toBe(0);
  expect(control.ran).toEqual([]);
  chmodSync(join(planted.root, "data/run.sh"), 0o644);
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

/** One way to open a data file the audit did not see as a file API (S2), with the good data file it is seeded with. */
interface OpenProbe {
  readonly ext: "sqlite" | "txt";
  /** The helper's source: `state()` returns the content the file `name` holds. */
  readonly helper: (name: string) => string;
  /** Writes a good data file (content `ok`) at `path`. */
  readonly seed: (path: string) => void;
}

const SQLITE_PROBE: OpenProbe = {
  ext: "sqlite",
  helper: (name) =>
    `import { DatabaseSync } from "node:sqlite";\nexport async function state(): Promise<string> {\n  const db = new DatabaseSync("${name}");\n  try {\n    return (db.prepare("select v from t").get() as { v: string }).v;\n  } finally {\n    db.close();\n  }\n}\n`,
  seed: (path) => {
    const db = new Database(path);
    db.run("create table t (v text)");
    db.run("insert into t values ('ok')");
    db.close();
  },
};

const OPEN_PROBES: Array<[string, OpenProbe]> = [
  ["node:sqlite", SQLITE_PROBE],
  [
    "a destructured Bun.file",
    {
      ext: "txt",
      helper: (name) => `const { file } = Bun;\nexport async function state(): Promise<string> {\n  return file("${name}").text();\n}\n`,
      seed: (path) => writeFileSync(path, "ok"),
    },
  ],
  [
    "import() of a path built from parts",
    {
      ext: "txt",
      helper: (name) =>
        `export async function state(): Promise<string> {\n  const text = await import([import.meta.dir, "..", "${name}"].join("/"), { with: { type: "text" } });\n  return text.default;\n}\n`,
      seed: (path) => writeFileSync(path, "ok"),
    },
  ],
];

test.each(OPEN_PROBES)("a test reading a file through %s runs again when the file it reads after the audit is bad (S2)", async (_label, probe) => {
  const first = `data/a.${probe.ext}`;
  const second = `data/b.${probe.ext}`;
  const planted = plant({
    "data/.keep": "",
    [FILE]: `${declaredLine(first)}\nimport { expect, test } from "bun:test";\nimport { state } from "./reader.ts";\n\ntest("state", async () => {\n  expect(await state()).toBe("ok");\n});\n`,
    "src/reader.ts": probe.helper(first),
  });
  probe.seed(join(planted.root, first));
  probe.seed(join(planted.root, second));
  expect((await audit(planted, ["--all"])).code).toBe(0);
  put(planted, "src/reader.ts", probe.helper(second));
  const stale = await audit(planted, ["--stale"]);
  expect(stale.lines.filter((line) => line.startsWith(`${FILE}:`))).toHaveLength(1);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, second, "bad");
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a trace module edited after a stored pass runs the test again (P6)", async () => {
  const planted = plant({
    "scripts/reads-watch.ts": "export const watch = 1;\n",
    [FILE]: `import { expect, test } from "bun:test";\n\ntest("plain", () => {\n  expect(1).toBe(1);\n});\n`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "scripts/reads-watch.ts", "export const watch = 2;\n");
  expect((await runStore(planted, "skip")).ran).toEqual(["./src/x.test.ts"]);
});

/** Writes the marker a planted test reads: `ok` or `bad`, a file outside the repository. */
function setMarker(marker: string, text: string): void {
  writeFileSync(marker, text);
}

test("control: a red audit alone ends the pass served before: the next skip run runs the test", async () => {
  const marker = join(markerFolder(), "m.txt");
  setMarker(marker, "ok");
  const planted = plant({ [FILE]: markerTest(marker) });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  setMarker(marker, "bad");
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test.each([
  ["a marker that turns bad", markerTest, "red in the copy: src/x.test.ts (reason: red)"],
  ["an exit code of 1", exitCodeTest, "not passed in the copy: src/x.test.ts (reason: exit)"],
] as const)("a red audit ends the pass served before, and a passing audit after it does not bring it back: %s (F2)", async (_label, build, line) => {
  const marker = join(markerFolder(), "m.txt");
  setMarker(marker, "ok");
  const planted = plant({ [FILE]: build(marker) });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  setMarker(marker, "bad");
  const red = await audit(planted, ["--all"]);
  expect(red.code).toBe(0);
  expect(red.lines).toContain(line);
  setMarker(marker, "ok");
  expect((await audit(planted, ["--all"])).code).toBe(0);
  setMarker(marker, "bad");
  expect(await afterChange(planted)).toEqual({ skip: 1, full: 1, ran: ["./src/x.test.ts"] });
});

test("a red of a test the checkout changed during the audit ends its pass: the next skip run runs it (F2)", async () => {
  const marker = join(markerFolder(), "m.txt");
  setMarker(marker, "ok");
  const planted = plant({
    "scratch/work/keep.txt": "k\n",
    "src/helper.ts": "export const v = 1;\n",
    "src/a.test.ts": REMAKE_SCRATCH,
    [FILE]: `import "./helper.ts";\n${markerTest(marker)}`,
  });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  setMarker(marker, "bad");
  let swapped = false;
  const changed = await audit(planted, ["--lanes", "1", "src/a.test.ts", FILE], {
    say: (line) => {
      if (!swapped && line.startsWith("src/a.test.ts: ")) {
        swapped = true;
        put(planted, "src/helper.ts", "export const v = 2;\n");
      }
    },
  });
  expect(changed.lines).toContain(`changed during the audit: ${FILE} (no audit written)`);
  put(planted, "src/helper.ts", "export const v = 1;\n");
  const skip = await runStore(planted, "skip");
  expect({ skip: skip.code, full: await full(planted, FILE) }).toEqual({ skip: 1, full: 1 });
  expect(skip.ran).toContain(`./${FILE}`);
});

test("a passing audit writes no mark: a second passing audit leaves the pass served (mutant: every trace marks)", async () => {
  const marker = join(markerFolder(), "m.txt");
  setMarker(marker, "ok");
  const planted = plant({ [FILE]: markerTest(marker) });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect(existsSync(join(planted.store, "mark"))).toBe(false);
  const skip = await runStore(planted, "skip");
  expect({ skip: skip.code, ran: skip.ran }).toEqual({ skip: 0, ran: [] });
});

test("a mark a red audit stored is left by the next clean audit and shadow run: the store serves the file again", async () => {
  const marker = join(markerFolder(), "m.txt");
  setMarker(marker, "ok");
  const planted = plant({ [FILE]: markerTest(marker) });
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  setMarker(marker, "bad");
  expect((await audit(planted, ["--all"])).code).toBe(0);
  setMarker(marker, "ok");
  expect((await audit(planted, ["--all"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  expect(readRuns(planted.store).at(-1)!.files.map((entry) => entry.stored)).toEqual(["stored"]);
  const skip = await runStore(planted, "skip");
  expect({ skip: skip.code, ran: skip.ran }).toEqual({ skip: 0, ran: [] });
});
