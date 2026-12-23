import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureRepo } from "./test-support/fixture-repo.ts";
import { audit, full, plant, put, removePlanted, runStore } from "./test-support/verdict-planted.ts";
import { processGone, until } from "./test-process-waits.ts";
import { auditId } from "./verdict-audit-id.ts";
import { keyFormat } from "./verdict-key.ts";
import { treeInputs } from "./verdict-tree.ts";
import { KEEP_MS, readAudit, readRuns, writeRun } from "./verdict-store.ts";
import { runVerdicts, type VerdictsOptions } from "./verdicts.ts";

// Each audit runs real `bun test` files of a fixture repository (a temporary folder, git-initialised, removed after its
// test). The store is a temporary folder too: no test touches the real store.
// Built apart, so no line of this file opens a comment with the marker word (data-readers reads those lines).
const MARK = ["check", "reads"].join("-");
const READER = `import { readFileSync } from "node:fs";\nimport { expect, test } from "bun:test";\n`;

const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
  removePlanted();
});

/** A git-initialised fixture holding the files (path -> text). */
function fixture(files: Record<string, string>): string {
  const root = fixtureRepo("verdicts-fixture-", files);
  fixtures.push(root);
  return root;
}

/** The options of one run: the fixture root, a store of its own, the clock, and the lines it prints. */
function run(root: string): { store: string; lines: string[]; options: VerdictsOptions } {
  const store = mkdtempSync(join(tmpdir(), "verdicts-store-"));
  fixtures.push(store);
  const lines: string[] = [];
  const options: VerdictsOptions = {
    root,
    env: { MINE_AI_VERDICT_STORE: store },
    home: root,
    clock: () => new Date().getTime(),
    say: (line) => lines.push(line),
  };
  return { store, lines, options };
}

/** The lines of a traced file: each reports its verdict and its case count. */
function traced(lines: readonly string[]): string[] {
  return lines.filter((line) => line.includes(" cases, "));
}

/** A shadow run record of one commit, as `test:fast` writes it on a quiet machine; `at` names its file, so each is distinct. */
function writeShadowRun(store: string, format: string, commit: string, at: number): void {
  writeRun(store, { at, commit, mode: "shadow", format, loadStart: 0, loadEnd: 0, cores: 24, files: [] });
}

test("an undeclared read is listed with its test and the command exits 1", async () => {
  const root = fixture({
    "src/reader.test.ts": `${READER}test("reads", () => { expect(readFileSync("data.json", "utf8")).toContain("a"); });\n`,
    "data.json": '{"a":1}\n',
  });
  const { lines, options } = run(root);
  const code = await runVerdicts(["audit", "src/reader.test.ts"], options);
  expect(code).toBe(1);
  expect(lines.some((line) => /^undeclared: src\/reader\.test\.ts <- .*data\.json/u.test(line))).toBe(true);
  expect(lines.some((line) => line.includes("red in the copy"))).toBe(false);
});

test("an ignored file of the checkout is listed without the leftover mark", async () => {
  const root = fixture({
    ".gitignore": "secret.json\n",
    "secret.json": "{}\n",
    "src/reader.test.ts": `${READER}test("reads", () => { expect(readFileSync("secret.json", "utf8")).toContain("{"); });\n`,
  });
  const { lines, options } = run(root);
  expect(await runVerdicts(["audit", "src/reader.test.ts"], options)).toBe(1);
  expect(lines).toContain("undeclared: src/reader.test.ts <- secret.json (1)");
});

test("an undeclared line shows the first 10 reads and counts them all", async () => {
  const names = Array.from({ length: 11 }, (_, i) => `d${String(i).padStart(2, "0")}.json`);
  const root = fixture({
    ...Object.fromEntries(names.map((name) => [name, "{}"])),
    "src/many.test.ts": `${READER}test("reads", () => { for (const n of ${JSON.stringify(names)}) expect(readFileSync(n, "utf8")).toBe("{}"); });\n`,
  });
  const { lines, options } = run(root);
  expect(await runVerdicts(["audit", "src/many.test.ts"], options)).toBe(1);
  expect(lines).toContain(`undeclared: src/many.test.ts <- ${names.slice(0, 10).join(", ")} (11)`);
});

test("a declared read is not listed, is stored as passed with the folder of each file it opened, and the command exits 0", async () => {
  const root = fixture({
    "src/reader.test.ts": `// ${MARK}: data/a.json\n${READER}test("reads", () => { expect(readFileSync("data/a.json", "utf8")).toContain("a"); });\n`,
    "data/a.json": '{"a":1}\n',
  });
  const { store, lines, options } = run(root);
  const code = await runVerdicts(["audit", "src/reader.test.ts"], options);
  expect(code).toBe(0);
  expect(lines.some((line) => line.startsWith("undeclared:"))).toBe(false);
  expect(traced(lines)).toHaveLength(1);
  const audit = readAudit(store, auditId(treeInputs(root), "src/reader.test.ts", options.env), options.clock());
  expect(audit).toMatchObject({ file: "src/reader.test.ts", passed: true, skipped: 0 });
  expect(audit?.files).toContain("data/a.json");
  // The folder of each file it opened, once each and sorted: `data` for the read above.
  const folders = audit?.folders ?? [];
  expect(folders).toContain("data");
  expect(folders).toEqual([...new Set(folders)].sort());

  // A single-file audit is not `--stale`: it does not meet the gate's stale-audit condition.
  lines.length = 0;
  expect(await runVerdicts(["report"], options)).toBe(0);
  expect(lines).toContain("audit --stale within 7 days: NOT met");
});

test("a red file is listed apart with its reason, stored as failed, and the command exits 0", async () => {
  const root = fixture({
    "src/red.test.ts": `import { expect, test } from "bun:test";\ntest("fails", () => { expect(1).toBe(2); });\n`,
  });
  const { store, lines, options } = run(root);
  const code = await runVerdicts(["audit", "src/red.test.ts"], options);
  expect(code).toBe(0);
  expect(lines).toContain("red in the copy: src/red.test.ts (reason: red)");
  expect(lines.some((line) => line.startsWith("undeclared:"))).toBe(false);
  expect(readAudit(store, auditId(treeInputs(root), "src/red.test.ts", options.env), options.clock())).toMatchObject({
    file: "src/red.test.ts",
    passed: false,
    cases: 1,
  });
});

test("a run not passed for another cause than a red case is listed with its reason", async () => {
  const root = fixture({
    "src/e.test.ts": `import { test } from "bun:test";\ntest("ok", () => {});\nprocess.exit(3);\n`,
  });
  const { lines, options } = run(root);
  expect(await runVerdicts(["audit", "src/e.test.ts"], options)).toBe(0);
  expect(lines).toContain("not passed in the copy: src/e.test.ts (reason: exit)");
});

test("a file a test writes and reads back itself is listed as not in the real tree, the command exits 1, and its audit is kept with a line that says it wrote", async () => {
  const root = fixture({
    "src/b.test.ts": `import { writeFileSync } from "node:fs";\n${READER}test("writes and reads", () => { writeFileSync("made.json", "{}"); expect(readFileSync("made.json", "utf8")).toBe("{}"); });\n`,
  });
  const { store, lines, options } = run(root);
  expect(await runVerdicts(["audit", "src/b.test.ts"], options)).toBe(1);
  const line = lines.find((text) => /^undeclared: src\/b\.test\.ts <- /u.test(text));
  expect(line).toBeDefined();
  expect(line).toContain("made.json [not in the real tree]");
  expect(readAudit(store, auditId(treeInputs(root), "src/b.test.ts", options.env), options.clock())).toMatchObject({ passed: true });
  expect(traced(lines).some((text) => text.endsWith("wrote in the copy"))).toBe(true);
});

test("a file another test of its lane wrote is not in the next test's copy: the reader fails there, with no undeclared line", async () => {
  const root = fixture({
    "src/a.test.ts": `import { writeFileSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("writes", () => { writeFileSync("made.json", "{}"); expect(1).toBe(1); });\n`,
    "src/b.test.ts": `${READER}test("reads", () => { expect(readFileSync("made.json", "utf8")).toBe("{}"); });\n`,
  });
  const { lines, options } = run(root);
  await runVerdicts(["audit", "--lanes", "1", "src/a.test.ts", "src/b.test.ts"], options);
  expect(lines).toContain("red in the copy: src/b.test.ts (reason: red)");
  expect(lines.some((text) => /^undeclared: src\/b\.test\.ts /u.test(text))).toBe(false);
});

test("a file a test of its lane left behind is not in the next test's copy, so the next test's read of the data it used to see is listed", async () => {
  const root = fixture({
    "work/keep.txt": "k\n",
    "data/x.txt": "ok\n",
    "src/a.test.ts": `import { writeFileSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("leaves a file", () => { writeFileSync(${JSON.stringify(["work", "made.json"].join("/"))}, "{}"); expect(1).toBe(1); });\n`,
    "src/b.test.ts": `${READER}import { existsSync } from "node:fs";\ntest("reads when the leftover is absent", () => { if (!existsSync(${JSON.stringify(["work", "made.json"].join("/"))})) expect(readFileSync("data/x.txt", "utf8")).toBe("ok"); });\n`,
  });
  const { lines, options } = run(root);
  expect(await runVerdicts(["audit", "--lanes", "1", "src/a.test.ts", "src/b.test.ts"], options)).toBe(1);
  expect(lines).toContain("undeclared: src/b.test.ts <- data/x.txt (1)");
});

test("a test file the checkout changed during the audit gets no audit and no undeclared line, and the command exits 0", async () => {
  const bFirst = `${READER}test("reads", () => { expect(readFileSync("data/a.json", "utf8")).toBe("ok"); });\n`;
  const bSecond = 'import { expect, test } from "bun:test";\ntest("reads nothing", () => { expect(1).toBe(1); });\n';
  const root = fixture({
    // a removes and remakes the committed folder: the next test gets a copy made after that.
    "src/a.test.ts": 'import { mkdirSync, rmSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("remakes work", () => { rmSync("work", { recursive: true }); mkdirSync("work"); expect(1).toBe(1); });\n',
    "src/b.test.ts": bFirst,
    "data/a.json": "ok\n",
    "work/keep.txt": "k\n",
  });
  const { store, lines, options } = run(root);
  let swapped = false;
  options.say = (line) => {
    lines.push(line);
    if (!swapped && line.startsWith("src/a.test.ts: ")) {
      swapped = true;
      writeFileSync(join(root, "src/b.test.ts"), bSecond);
    }
  };
  expect(await runVerdicts(["audit", "--lanes", "1", "src/a.test.ts", "src/b.test.ts"], options)).toBe(0);
  expect(lines).toContain("changed during the audit: src/b.test.ts (no audit written)");
  expect(lines.some((text) => text.startsWith("undeclared: src/b.test.ts"))).toBe(false);
  writeFileSync(join(root, "src/b.test.ts"), bFirst);
  expect(readAudit(store, auditId(treeInputs(root), "src/b.test.ts", options.env), options.clock())).toBeNull();
});

test("a test file that gained a file its declared glob matches during the audit gets no audit, and the audit of the same tree later is not served", async () => {
  const root = fixture({
    // a removes and remakes the committed folder, so b gets a copy made after the file is added.
    "src/a.test.ts": 'import { mkdirSync, rmSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("remakes work", () => { rmSync("work", { recursive: true }); mkdirSync("work"); expect(1).toBe(1); });\n',
    "src/b.test.ts": `// ${MARK}: data/*.json\nimport { readdirSync, readFileSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("reads", () => { if (readdirSync("data").length === 1) expect(readFileSync("extra.txt", "utf8")).toBe("ok"); });\n`,
    "data/a.json": "{}\n",
    "extra.txt": "bad\n",
    "work/keep.txt": "k\n",
  });
  const { store, lines, options } = run(root);
  let added = false;
  options.say = (line) => {
    lines.push(line);
    if (!added && line.startsWith("src/a.test.ts: ")) {
      added = true;
      writeFileSync(join(root, "data/b.json"), "{}\n");
    }
  };
  await runVerdicts(["audit", "--lanes", "1", "src/a.test.ts", "src/b.test.ts"], options);
  expect(lines).toContain("changed during the audit: src/b.test.ts (no audit written)");
  rmSync(join(root, "data/b.json"));
  expect(readAudit(store, auditId(treeInputs(root), "src/b.test.ts", options.env), options.clock())).toBeNull();
});

// The planted cases: a real audit, real shards and the store's hooks on a planted repository (verdict-planted.ts).
// limit: 30 s (bun's default, no own limit); measured 0.63 s, 0.62 s and 0.50 s for the first three tests, 0.55 s for the control and 0.42 s for the root-folder case (their audits and shard runs, at load 10-11).
const REMAKE_WORK = 'import { mkdirSync, rmSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("remakes work", () => { rmSync("work", { recursive: true }); mkdirSync("work"); expect(1).toBe(1); });\n';
// The same remake under scratch/, a folder no listed folder of b holds (plan a1-6 step 5).
const REMAKE_SCRATCH = 'import { mkdirSync, rmSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("remakes scratch/work", () => { rmSync("scratch/work", { recursive: true, force: true }); mkdirSync("scratch/work", { recursive: true }); expect(1).toBe(1); });\n';
const READS_A_JSON = `${READER}test("reads", () => { expect(readFileSync("data/a.json", "utf8")).toBe("ok"); });\n`;
const READS_NOTHING = 'import { expect, test } from "bun:test";\ntest("reads nothing", () => { expect(1).toBe(1); });\n';
const DECLARED_READS_A_JSON = `// ${MARK}: data/a.json\n${READS_A_JSON}`;

test("a test file changed during the audit is not stored: the shadow run runs it, and a later change to the data it reads fails it", async () => {
  const planted = plant({ "work/keep.txt": "k\n", "data/a.json": "ok", "src/a.test.ts": REMAKE_WORK, "src/b.test.ts": READS_A_JSON });
  let swapped = false;
  const audited = await audit(planted, ["--lanes", "1", "src/a.test.ts", "src/b.test.ts"], {
    say: (line) => {
      if (!swapped && line.startsWith("src/a.test.ts: ")) {
        swapped = true;
        put(planted, "src/b.test.ts", READS_NOTHING);
      }
    },
  });
  expect(audited.code).toBe(0);
  expect(audited.lines).toContain("changed during the audit: src/b.test.ts (no audit written)");
  put(planted, "src/b.test.ts", READS_A_JSON);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "data/a.json", "bad\n");
  const skip = await runStore(planted, "skip");
  expect({ skip: skip.code, full: await full(planted, "src/b.test.ts") }).toEqual({ skip: 1, full: 1 });
  // a removes work/ in its copy, so its own run is not passed there and is never served: the store runs it too.
  expect(skip.ran).toContain("./src/b.test.ts");
});

test("a test file that gained a file its declared glob matches during the audit is not stored: the shadow run runs it, and a later change to the file it reads fails it", async () => {
  const planted = plant({
    "work/keep.txt": "k\n",
    "data/a.json": "{}\n",
    "extra.txt": "ok",
    "src/a.test.ts": REMAKE_WORK,
    "src/b.test.ts": `// ${MARK}: data/*.json\nimport { readdirSync, readFileSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("reads", () => { if (readdirSync("data").length === 1) expect(readFileSync("extra.txt", "utf8")).toBe("ok"); });\n`,
  });
  let added = false;
  const audited = await audit(planted, ["--lanes", "1", "src/a.test.ts", "src/b.test.ts"], {
    say: (line) => {
      if (!added && line.startsWith("src/a.test.ts: ")) {
        added = true;
        put(planted, "data/b.json", "{}\n");
      }
    },
  });
  expect(audited.lines).toContain("changed during the audit: src/b.test.ts (no audit written)");
  rmSync(join(planted.root, "data/b.json"));
  expect((await runStore(planted, "shadow")).code).toBe(0);
  put(planted, "extra.txt", "bad\n");
  const skip = await runStore(planted, "skip");
  expect({ skip: skip.code, full: await full(planted, "src/b.test.ts") }).toEqual({ skip: 1, full: 1 });
  expect(skip.ran).toContain("./src/b.test.ts");
  expect(audited.code).toBe(0);
});

test("positive control: a copy changed by a test that remakes a folder does not stop the store from serving a file that did not change", async () => {
  const planted = plant({ "scratch/work/keep.txt": "k\n", "data/a.json": "ok", "src/a.test.ts": REMAKE_SCRATCH, "src/b.test.ts": DECLARED_READS_A_JSON });
  expect((await audit(planted, ["--lanes", "1", "src/a.test.ts", "src/b.test.ts"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  const skip = await runStore(planted, "skip");
  // b is served from the store; a is run, since its own run removed scratch/work/ in the copy and is not passed there.
  expect({ skip: skip.code, ran: skip.ran }).toEqual({ skip: 0, ran: ["./src/a.test.ts"] });
});

test("a root entry remade during the shadow run refuses b's pass: both files run, and b's record names the root", async () => {
  const planted = plant({ "work/keep.txt": "k\n", "data/a.json": "ok", "src/a.test.ts": REMAKE_WORK, "src/b.test.ts": DECLARED_READS_A_JSON });
  expect((await audit(planted, ["--lanes", "1", "src/a.test.ts", "src/b.test.ts"])).code).toBe(0);
  expect((await runStore(planted, "shadow")).code).toBe(0);
  const shadowRun = readRuns(planted.store).at(-1);
  expect(shadowRun?.files.find((entry) => entry.file.endsWith("src/b.test.ts"))?.why).toBe("a listed folder changed during the run: .");
  const skip = await runStore(planted, "skip");
  // the root is listed by b and its entry work/ is remade during the shadow run: b is not served
  expect({ skip: skip.code, ran: skip.ran }).toEqual({ skip: 0, ran: ["./src/a.test.ts", "./src/b.test.ts"] });
});

test("a --stale run counts a traced and a stored undeclared read once each", async () => {
  const reader = `${READER}test("reads", () => { expect(readFileSync("data.json", "utf8")).toContain("a"); });\n`;
  const root = fixture({ "src/a.test.ts": reader, "data.json": "a\n" });
  const { lines, options } = run(root);
  expect(await runVerdicts(["audit", "--stale"], options)).toBe(1);
  writeFileSync(join(root, "src/c.test.ts"), reader);
  lines.length = 0;
  expect(await runVerdicts(["audit", "--stale"], options)).toBe(1);
  expect(lines.filter((line) => line.startsWith("undeclared"))).toEqual([
    "undeclared: src/c.test.ts <- data.json (1)",
    "undeclared: src/a.test.ts <- data.json (1)",
    "undeclared reads: 2 test files",
  ]);
});

test("--all lists the stored audit of a test changed during the run; audit <file> counts only its own", async () => {
  const root = fixture({
    "src/a.test.ts": REMAKE_WORK,
    "src/b.test.ts": `${READER}import { value } from "./helper.ts";\ntest("reads", () => { expect(readFileSync("data.json", "utf8")).toContain(value); });\n`,
    "src/helper.ts": 'export const value = "a";\n',
    "data.json": "a\n",
    "work/keep.txt": "k\n",
  });
  const { lines, options } = run(root);
  expect(await runVerdicts(["audit", "--stale", "--lanes", "1"], options)).toBe(1);

  lines.length = 0;
  expect(await runVerdicts(["audit", "src/a.test.ts"], options)).toBe(0);
  expect(lines.filter((line) => line.startsWith("undeclared"))).toEqual([]);

  lines.length = 0;
  options.say = (line) => {
    lines.push(line);
    if (line.startsWith("src/a.test.ts: ")) writeFileSync(join(root, "src/helper.ts"), '// edited\nexport const value = "a";\n');
  };
  expect(await runVerdicts(["audit", "--all", "--lanes", "1"], options)).toBe(1);
  expect(lines).toContain("changed during the audit: src/b.test.ts (no audit written)");
  expect(lines).toContain("undeclared: src/b.test.ts <- data.json (1)");
  expect(lines).toContain("undeclared reads: 1 test files");
});

test("--stale traces each file once: an unchanged reader traces nothing, a changed reader traces again", async () => {
  const root = fixture({
    "src/io.ts": `import { readFileSync } from "node:fs";\n\nexport const read = (path: string): string => readFileSync(path, "utf8");\n`,
    "src/ok.test.ts": `${`// ${MARK}: data.json\n`}import { expect, test } from "bun:test";\nimport { read } from "./io.ts";\ntest("reads", () => { expect(read("data.json")).toContain("a"); });\n`,
    "data.json": '{"a":1}\n',
  });
  const { lines, options } = run(root);
  expect(await runVerdicts(["audit", "--stale"], options)).toBe(0);
  expect(traced(lines)).toHaveLength(1);

  lines.length = 0;
  expect(await runVerdicts(["audit", "--stale"], options)).toBe(0);
  expect(traced(lines)).toHaveLength(0);

  writeFileSync(join(root, "src/io.ts"), `import { readFileSync } from "node:fs";\n\n// changed\nexport const read = (path: string): string => readFileSync(path, "utf8");\n`);
  lines.length = 0;
  expect(await runVerdicts(["audit", "--stale"], options)).toBe(0);
  expect(traced(lines)).toHaveLength(1);

  lines.length = 0;
  expect(await runVerdicts(["report"], options)).toBe(0);
  expect(lines).toContain("audit --stale within 7 days: met");
});

test("audit without a target, with two targets, with a bad lane count, or with an unknown name exits 2 and traces nothing", async () => {
  const root = fixture({ "src/ok.test.ts": `import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n` });
  const argvs = [["audit"], ["audit", "--bogus"], ["audit", "--all", "--stale"], ["audit", "--all", "src/ok.test.ts"], ["audit", "--all", "--lanes", "0"], ["audit", "src/nope.test.ts"], ["bogus"]];
  for (const argv of argvs) {
    const { lines, options } = run(root);
    expect(await runVerdicts(argv, options)).toBe(2);
    expect(traced(lines)).toHaveLength(0);
  }
});

test("reset removes the run records, and prune drops a run older than the keep time but not a fresh one", async () => {
  const root = fixture({ "src/ok.test.ts": `import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n` });
  const { store, options } = run(root);
  writeShadowRun(store, "f", "c", 1);
  expect(await runVerdicts(["reset"], options)).toBe(0);
  expect(readRuns(store)).toHaveLength(0);

  writeShadowRun(store, "f", "c", 2);
  expect(await runVerdicts(["prune"], options)).toBe(0);
  expect(readRuns(store)).toHaveLength(1);
  expect(await runVerdicts(["prune"], { ...options, clock: () => options.clock() + KEEP_MS + 60_000 })).toBe(0);
  expect(readRuns(store)).toHaveLength(0);
});

test("report counts only the shadow runs of this tree's key format", async () => {
  const root = fixture({ "src/ok.test.ts": `import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n` });
  const { store, lines, options } = run(root);
  writeShadowRun(store, keyFormat(treeInputs(root)), "c", 1);
  writeShadowRun(store, "another format", "d", 2);
  expect(await runVerdicts(["report"], options)).toBe(0);
  expect(lines).toContain("shadow runs: 1 (at least 30): NOT met");
});

test("a lane that throws keeps the audits of the files already traced, and marks no stale audit", async () => {
  const root = fixture({
    "src/a.test.ts": `${READER}test("reads", () => { expect(readFileSync("data.json", "utf8")).toContain("a"); });\n`,
    "src/b.test.ts": 'import { expect, test } from "bun:test";\ntest("clean", () => { expect(1).toBe(1); });\n',
    "data.json": '{"a":1}\n',
  });
  const { store, lines, options } = run(root);
  let failing = true;
  options.say = (line) => {
    lines.push(line);
    if (failing && line.startsWith("src/a.test.ts: ")) throw new Error("boom\r\nmore");
  };
  expect(await runVerdicts(["audit", "--stale", "--lanes", "1"], options)).toBe(2);
  const tree = treeInputs(root);
  expect(readAudit(store, auditId(tree, "src/a.test.ts", options.env), options.clock())).not.toBeNull();
  expect(readAudit(store, auditId(tree, "src/b.test.ts", options.env), options.clock())).toBeNull();
  const undeclared = lines.indexOf("undeclared: src/a.test.ts <- data.json (1)");
  expect(undeclared).toBeGreaterThanOrEqual(0);
  expect(lines.at(-1)).toBe("verdicts: audit failed: boom more");
  lines.length = 0;
  expect(await runVerdicts(["report"], options)).toBe(0);
  expect(lines).toContain("audit --stale within 7 days: NOT met");

  // The next `audit --stale` traces only the file with no audit: b. a's stored audit still lists its undeclared read.
  failing = false;
  lines.length = 0;
  expect(await runVerdicts(["audit", "--stale"], options)).toBe(1);
  expect(traced(lines)).toHaveLength(1);
  expect(traced(lines)[0].startsWith("src/b.test.ts: ")).toBe(true);
  expect(lines).toContain("undeclared: src/a.test.ts <- data.json (1)");
  expect(lines).toContain("undeclared reads: 1 test files");
  expect(readAudit(store, auditId(tree, "src/b.test.ts", options.env), options.clock())).not.toBeNull();
  lines.length = 0;
  expect(await runVerdicts(["report"], options)).toBe(0);
  expect(lines).toContain("audit --stale within 7 days: met");

  // Once a declares data.json its audit has a new id: the next `audit --stale` traces a, and nothing is listed.
  writeFileSync(join(root, "src/a.test.ts"), `// ${MARK}: data.json\n${READER}test("reads", () => { expect(readFileSync("data.json", "utf8")).toContain("a"); });\n`);
  lines.length = 0;
  expect(await runVerdicts(["audit", "--stale"], options)).toBe(0);
  expect(traced(lines).map((line) => line.split(":")[0])).toEqual(["src/a.test.ts"]);
  expect(lines.some((line) => line.startsWith("undeclared"))).toBe(false);
});

test("a module no longer imported since the audit is no stored undeclared read", async () => {
  const root = fixture({
    "src/a.test.ts": 'import { expect, test } from "bun:test";\nimport { value } from "./mid.ts";\ntest("reads nothing", () => { expect(value).toBe("x"); });\n',
    "src/mid.ts": 'export { leaf as value } from "./leaf.ts";\n',
    "src/leaf.ts": 'export const leaf = "x";\n',
  });
  const { lines, options } = run(root);
  expect(await runVerdicts(["audit", "--stale"], options)).toBe(0);
  // A refactor drops the import of leaf.ts: the audit's id does not move, so the audit stays fresh and is not traced again.
  writeFileSync(join(root, "src/mid.ts"), 'export const value = "x";\n');
  rmSync(join(root, "src/leaf.ts"));
  lines.length = 0;
  expect(await runVerdicts(["audit", "--stale"], options)).toBe(0);
  expect(traced(lines)).toHaveLength(0);
  expect(lines.some((line) => line.startsWith("undeclared"))).toBe(false);
});

// limit: 120 s; measured 0.30 s (a's run, the signal, and the kill of b's run).
test("SIGTERM during an audit keeps the audits of the files already traced", async () => {
  const dir = fixture({});
  const hangPidFile = join(dir, "hang.pid");
  const store = mkdtempSync(join(tmpdir(), "verdicts-store-"));
  fixtures.push(store);
  const root = fixture({
    "src/a.test.ts": `${READER}test("reads", () => { expect(readFileSync("data.json", "utf8")).toContain("a"); });\n`,
    "src/b.test.ts": `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("hang", () => { writeFileSync(${JSON.stringify(hangPidFile)}, String(process.pid)); return new Promise(() => {}); }, 60_000);\n`,
    "data.json": '{"a":1}\n',
  });
  const driverPath = join(dir, "driver.ts");
  const verdictsPath = join(import.meta.dir, "verdicts.ts");
  writeFileSync(driverPath, `import { runVerdicts } from ${JSON.stringify(verdictsPath)};\nprocess.exitCode = await runVerdicts(["audit", "--stale", "--lanes", "1"], { root: ${JSON.stringify(root)}, env: process.env, home: ${JSON.stringify(root)}, clock: () => new Date().getTime(), say: (line) => console.log(line) });\n`);
  const driver = Bun.spawn([process.execPath, driverPath], { stdout: "pipe", stderr: "ignore", env: { ...process.env, MINE_AI_VERDICT_STORE: store } });
  let hangPid = 0;
  try {
    // Waits for b's run to start: a has finished by then, so its audit and its undeclared line are written.
    expect(await until(() => existsSync(hangPidFile) && readFileSync(hangPidFile, "utf8") !== "", 60_000)).toBe(true);
    hangPid = Number(readFileSync(hangPidFile, "utf8"));
    driver.kill("SIGTERM");
    expect(await driver.exited).toBe(143);
    // The signal path must have killed b's run itself: the cleanup below is the only other kill.
    expect(await until(() => processGone(hangPid), 10_000)).toBe(true);
  } finally {
    driver.kill();
    if (hangPid > 0) {
      try {
        process.kill(hangPid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  const stdout = await new Response(driver.stdout).text();
  expect(stdout.split("\n")).toContain("undeclared: src/a.test.ts <- data.json (1)");
  const tree = treeInputs(root);
  const now = new Date().getTime();
  const driverEnv = { MINE_AI_VERDICT_STORE: store };
  expect(readAudit(store, auditId(tree, "src/a.test.ts", driverEnv), now)).not.toBeNull();
  expect(readAudit(store, auditId(tree, "src/b.test.ts", driverEnv), now)).toBeNull();
  const lines: string[] = [];
  expect(await runVerdicts(["report"], { root, env: { MINE_AI_VERDICT_STORE: store }, home: root, clock: () => now, say: (line) => lines.push(line) })).toBe(0);
  expect(lines).toContain("audit --stale within 7 days: NOT met");
}, 120_000);

test("a failure of the command exits 2 with one line", async () => {
  // (a) a folder that is no git repository: report and audit --all fail at the git listing.
  const plain = mkdtempSync(join(tmpdir(), "verdicts-fixture-"));
  fixtures.push(plain);
  for (const [argv, name] of [[["report"], "report"], [["audit", "--all"], "audit"]] as const) {
    const { lines, options } = run(plain);
    expect(await runVerdicts([...argv], options)).toBe(2);
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith(`verdicts: ${name} failed: `)).toBe(true);
    expect(lines[0]).toContain("git ls-files failed");
  }

  // (c) the store names a file, so the audit's write in the hook throws: the failure is the command's last line.
  const blocker = fixture({ store: "x" });
  const passing = fixture({ "src/a.test.ts": 'import { expect, test } from "bun:test";\ntest("a", () => { expect(1).toBe(1); });\n' });
  const { lines, options } = run(passing);
  options.env = { MINE_AI_VERDICT_STORE: join(blocker, "store") };
  expect(await runVerdicts(["audit", "src/a.test.ts"], options)).toBe(2);
  expect(lines.at(-1)?.startsWith("verdicts: audit failed: ")).toBe(true);
});

test.skipIf(process.getuid?.() === 0)("a file the copy cannot read exits 2 with one line", async () => {
  // (b) root reads any file, so this case is skipped under root.
  const root = fixture({
    ".gitignore": "secret.json\n",
    "secret.json": "{}\n",
    "src/ok.test.ts": 'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n',
  });
  chmodSync(join(root, "secret.json"), 0o000);
  const { lines, options } = run(root);
  expect(await runVerdicts(["audit", "--all"], options)).toBe(2);
  expect(lines).toHaveLength(1);
  expect(lines[0].startsWith("verdicts: audit failed: ")).toBe(true);
  expect(lines[0]).toContain("EACCES");
});

test("report, reset and prune refuse an argument, and audit prints the new usage line", async () => {
  const root = fixture({ "src/ok.test.ts": 'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n' });
  const { store, lines, options } = run(root);
  writeShadowRun(store, "f", "c", 1);
  const pastKeep = { ...options, clock: () => options.clock() + KEEP_MS + 60_000 };
  for (const [argv, opts] of [[["report", "x"], options], [["reset", "--all"], options], [["prune", "x"], pastKeep]] as const) {
    lines.length = 0;
    expect(await runVerdicts([...argv], opts)).toBe(2);
    expect(lines).toContain(`${argv[0]} takes no argument`);
    expect(lines).toContain("usage: bun run verdicts audit (--all | --stale | <file>...) [--lanes N] | report | reset | prune");
  }
  expect(readRuns(store)).toHaveLength(1);

  lines.length = 0;
  expect(await runVerdicts(["audit"], options)).toBe(2);
  expect(lines).toContain("usage: bun run verdicts audit (--all | --stale | <file>...) [--lanes N] | report | reset | prune");
});
