// `bun run check --wide` as the merge runs it: the real scripts in a throwaway repository, through the machine slot.
// check-reads: scripts/*.ts
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { importerTestCommand } from "./check.js";
import { checkParts, wideSchedule } from "./check-wide.js";
import { resolvedModules } from "./modules-guard.js";
import { processGone, until } from "./test-process-waits.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The environment of a fixture run: none of an outer run's slot or git variables, its own wide lock. */
function fixtureEnv(root: string): Record<string, string> {
  const own = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !/^(GIT_|MINE_AI_TEST_SLOT_|MINE_AI_CHECK_WIDE_)/u.test(entry[0]),
  );
  return { ...Object.fromEntries(own), MINE_AI_CHECK_WIDE_LOCK: join(root, "wide.lock"), RUN_GUARD_OVERRIDE: "deps" };
}

function put(root: string, file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

function git(root: string, ...args: string[]): void {
  const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, env: fixtureEnv(root), stderr: "pipe" });
  if (!done.success) throw new Error(`git ${args.join(" ")}: ${done.stderr.toString()}`);
}

/** A test file that notes in `ran.log` that it ran, then runs `body`. */
function testFile(name: string, body = ""): string {
  return `import { test } from "bun:test";
import { appendFileSync } from "node:fs";
test("case", () => {
  appendFileSync(import.meta.dir + "/../ran.log", "${name}\\n");
  ${body}
});
`;
}

/** Every test file the fixture's change selects: 17 changed ones, a serial one, and one reached through its import. */
const PLAIN = Array.from({ length: 17 }, (_, i) => `src/t${String(i).padStart(2, "0")}.test.ts`);
const SELECTED = [...PLAIN, "src/s.serial.test.ts", "tests/uses.test.ts"].sort();

/** A new fixture root, pushed to `roots` for removal, with this folder's `scripts/*.ts` (not the tests) copied into `scripts/`. */
function scriptsRepository(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  mkdirSync(join(root, "scripts"));
  for (const file of readdirSync(import.meta.dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
    copyFileSync(join(import.meta.dir, file), join(root, "scripts", file));
  }
  return root;
}

/**
 * A repository with the real `scripts/`, and an uncommitted change in `src/` that `tests/` imports: two typechecks
 * (`typecheck.sh <project>`, green), the `changed` test files (`PLAIN` by default) and the serial file.
 */
function fixtureRepository(changed: readonly string[] = PLAIN): string {
  const root = scriptsRepository("check-wide-run-");
  put(root, "package.json", `{ "scripts": { "typecheck": "sh typecheck.sh src", "typecheck:tests": "sh typecheck.sh tests", "check": "bun scripts/check.ts" } }\n`);
  put(root, ".gitignore", "ran.log\n.tmp/\nwide.lock*\n*.pid\n*.pid.tmp\n");
  put(root, "typecheck.sh", "exit 0\n");
  put(root, "src/helper.ts", "export const one = 1;\n");
  put(root, "tests/uses.test.ts", `import { one } from "../src/helper.js";\n${testFile("tests/uses.test.ts", "if (one < 1) throw new Error();")}`);
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  put(root, "src/helper.ts", "export const one = 2;\n");
  for (const file of [...changed, "src/s.serial.test.ts"]) put(root, file, testFile(file));
  return root;
}

/** A check run in the fixture: `check.ts` directly, or `bun run check` (the package script) when `viaScript`. */
function startCheck(root: string, args: readonly string[], viaScript = false): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  const command = viaScript ? [process.execPath, "run", "check", ...args] : [process.execPath, join(root, "scripts", "check.ts"), ...args];
  return Bun.spawn(command, { cwd: root, env: fixtureEnv(root), stdout: "pipe", stderr: "pipe" });
}

async function runCheck(root: string, args: readonly string[]): Promise<{ exit: number; out: string; ran: string[] }> {
  rmSync(join(root, "ran.log"), { force: true });
  const run = startCheck(root, args);
  const [out, errors, exit] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  const ran = existsSync(join(root, "ran.log")) ? readFileSync(join(root, "ran.log"), "utf8").trim().split("\n").sort() : [];
  return { exit, out: out + errors, ran };
}

test("--wide's parts and serial run together run every file of the plain check, each once", async () => {
  const root = fixtureRepository();
  const plain = await runCheck(root, []);
  const wide = await runCheck(root, ["--wide"]);
  expect(plain.ran).toEqual(SELECTED);
  expect(wide.ran).toEqual(SELECTED);
  expect([plain.exit, wide.exit]).toEqual([0, 0]);
  // The parts of the files that are not serial, and one more for the serial file.
  const parts = wideSchedule({ testFiles: SELECTED.length - 1, cores: availableParallelism(), freeGb: 40 }).testParts + 1;
  expect(wide.out).toContain(`check: 19 tests, 19 pass, 0 fail, 0 skip in `);
  expect(wide.out).toContain(`(${parts} parts, `);
  expect(wide.out).toContain("check: 19 changed file(s), 19 test file(s): OK");
  // The plain check splits too: its parts summary is the same count, so a plain check that never splits is red here.
  // On fewer than 8 cores (`checkParts`: 8 files a part, 4 cores a part) the plain check is one part and prints no summary.
  const plainParts = checkParts(SELECTED.length - 1, availableParallelism());
  if (plainParts > 1) expect(plain.out).toContain(`(${plainParts + 1} parts, `);
  else expect(plain.out).not.toMatch(/\(\d+ parts, /u);
});

// Fifteen non-serial files are one part (`checkParts`): the plain check runs the one `bun test` that `importerTestCommand`
// builds for the selected files, and no part summary prints. The serial file and the importer are in that command too.
test("a plain check of 15 non-serial test files runs the one command importerTestCommand builds, and no part", async () => {
  const oneCommand = [...PLAIN.slice(0, 14), "src/s.serial.test.ts", "tests/uses.test.ts"].sort();
  const root = fixtureRepository(PLAIN.slice(0, 14));
  const plain = await runCheck(root, []);
  expect(plain.exit).toBe(0);
  expect(plain.ran).toEqual(oneCommand);
  expect(plain.out).toContain(`$ ${importerTestCommand(oneCommand).join(" ")}`);
  expect(plain.out).not.toMatch(/\(\d+ parts, /u);
});

test("check without --wide prints a typecheck's reason just before that typecheck's command", async () => {
  const { out } = await runCheck(fixtureRepository(), []);
  const lines = out.split("\n");
  const second = lines.findIndex((line) => line.startsWith("$ bun run --silent typecheck:tests"));
  expect(second).toBeGreaterThan(0);
  expect(lines[second - 1]).toBe("check: typecheck:tests: tests/uses.test.ts imports a changed file");
});

test("--all --types-only through the unit slot keeps its flag: the typechecks run, no bun test", async () => {
  const root = fixtureRepository();
  put(root, "package.json", `{ "scripts": { "typecheck": "sh typecheck.sh src", "typecheck:tests": "sh typecheck.sh tests", "typecheck:scripts": "sh typecheck.sh scripts" } }\n`);
  const run = Bun.spawn([process.execPath, join(root, "scripts", "check.ts"), "--all", "--types-only"], {
    cwd: root,
    env: { ...fixtureEnv(root), MINE_AI_TEST_SLOT_LOCK: join(root, "unit.lock") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, errors, exit] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  expect(exit).toBe(0);
  expect(out + errors).toContain("$ bun run --silent typecheck");
  expect(out + errors).not.toContain("$ bun test");
  expect(existsSync(join(root, "ran.log"))).toBe(false);
});

const RED: [what: string, file: string, text: string, says: RegExp][] = [
  // Exit 2 is what `tsc --noEmit` gives on a type error (measured 2026-12-22); 1 alone would not show that.
  ["a typecheck that fails", "typecheck.sh", `[ "$1" = tests ] && exit 2\nexit 0\n`, /^check: log of typecheck\/1-typecheck:tests\.log \(red\):$/mu],
  ["a failing test", "src/t03.test.ts", testFile("t03", "throw new Error('no');"), /^\(fail\) \.\/src\/t03\.test\.ts > case$/mu],
  ["a failing serial test", "src/s.serial.test.ts", testFile("s", "throw new Error('no');"), /^\(fail\) \.\/src\/s\.serial\.test\.ts > case$/mu],
  ["a test file that cannot be loaded", "src/t04.test.ts", `import "./missing.js";\n`, /^shard \d: exit 1 /mu],
  ["a part killed before its report", "src/t05.test.ts", testFile("t05", "process.kill(process.pid, 'SIGKILL');"), /^shard \d: no report \(exit \d+\)$/mu],
];

for (const [what, file, text, says] of RED) {
  test(`--wide exits 1 on ${what}`, async () => {
    const root = fixtureRepository();
    put(root, file, text);
    const wide = await runCheck(root, ["--wide"]);
    expect(wide.out).toMatch(says);
    expect(wide.out).toMatch(/^check: \d+ changed file\(s\), 19 test file\(s\): FAILED$/mu);
    expect(wide.exit).toBe(1);
  });
}

// The merge's own path: the signal reaches only the first check process, the typecheck runs in the slot, its own child
// below it (flock, the reaper, check again, `bun run`, sh, sleep).
test("--wide on SIGTERM while a typecheck runs in the slot: its grandchild is gone, no test runs, the exit is 1", async () => {
  const root = fixtureRepository();
  put(root, "typecheck.sh", `sleep 60 &\necho $! > "$1.pid.tmp" && mv "$1.pid.tmp" "$1.pid"\nwait\n`);
  // One pid file per typecheck that started: the second runs beside the first only when the memory allows.
  const grandchildren = (): number[] =>
    ["src.pid", "tests.pid"].filter((name) => existsSync(join(root, name))).map((name) => Number(readFileSync(join(root, name), "utf8").trim()));
  const run = startCheck(root, ["--wide"]);
  try {
    expect(await until(() => existsSync(join(root, "src.pid")), 10_000)).toBe(true);
    run.kill("SIGTERM");
    expect(await until(() => grandchildren().every(processGone), 5_000)).toBe(true);
    expect(await run.exited).toBe(1);
    expect(existsSync(join(root, "ran.log"))).toBe(false);
  } finally {
    // A red run is still going in the slot: ending each sleep lets its typecheck, and so the whole run, finish.
    for (const pid of grandchildren()) if (!processGone(pid)) process.kill(pid, "SIGKILL");
    run.kill("SIGKILL");
  }
});

// The plain check's parts (18 test files: 2 parts) each run a file that starts a `sleep` grandchild and blocks. The signal
// goes to `bun run check` (the package script, as a caller sends it): no part and no grandchild may stay alive, and the
// exit is not 0. Each file writes its own pid (the part's `bun test`) and its grandchild's, as one line; a temp name and a
// rename keep the read whole. A pid of 0 or an empty line would read as gone, so the file is written only when complete.
// The split path needs 8 cores (`checkParts`): on fewer, the 18 files are one part, one process, and no part waits for a signal.
describe.skipIf(checkParts(PLAIN.length + 1, availableParallelism()) < 2)("the plain check's signal path", () => {
  test.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("the plain check on %s while its test parts run: every part and its grandchild is gone, the exit is not 0", async (signal) => {
    const root = fixtureRepository();
    const pidFile = (file: string): string => `${file.replaceAll("/", "_")}.pid`;
    for (const file of PLAIN) {
      const body = `const child = Bun.spawn(["sleep", "60"]); const out = import.meta.dir + "/../${pidFile(file)}"; require("node:fs").writeFileSync(out + ".tmp", process.pid + " " + child.pid); require("node:fs").renameSync(out + ".tmp", out); Bun.sleepSync(4000);`;
      put(root, file, testFile(file, body));
    }
    put(root, "tests/uses.test.ts", `import { one } from "../src/helper.js";\n${testFile("tests/uses.test.ts", "if (one < 1) throw new Error();")}`);
    const pids = (): number[] =>
      PLAIN.map((file) => join(root, pidFile(file))).filter((path) => existsSync(path)).flatMap((path) => readFileSync(path, "utf8").trim().split(" ").map(Number));
    const run = startCheck(root, [], true);
    try {
      // Two parts run side by side, each starting its first file: two pid lines (part and grandchild each) at least.
      expect(await until(() => pids().length >= 4, 10_000)).toBe(true);
      run.kill(signal);
      expect(await run.exited).not.toBe(0);
      expect(await until(() => pids().every(processGone), 10_000)).toBe(true);
    } finally {
      for (const pid of pids()) if (!processGone(pid)) process.kill(pid, "SIGKILL");
      run.kill("SIGKILL");
    }
  });
});

test("the quick check, --wide and --all pass a typecheck script no argument, and only --all pins TypeScript 6", async () => {
  const outer = process.env.MINE_AI_TSC;
  process.env.MINE_AI_TSC = "8";
  try {
    const root = fixtureRepository();
    put(root, "package.json", `{ "scripts": { "typecheck": "sh typecheck.sh src", "typecheck:tests": "sh typecheck.sh tests", "typecheck:scripts": "sh typecheck.sh scripts", "check": "bun scripts/check.ts" } }\n`);
    put(root, "typecheck.sh", 'mkdir -p .tmp && echo "[${MINE_AI_TSC:-}] $*" >> .tmp/tsc.args\nexit 0\n');
    const log = join(root, ".tmp", "tsc.args");
    const argsSeen = async (args: readonly string[]): Promise<string[]> => {
      rmSync(log, { force: true });
      await runCheck(root, args);
      return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").sort() : [];
    };
    // `bun run <script>` appends its arguments to the script's `sh typecheck.sh <project>`: $* holds them after the project.
    // The changed package.json makes every present project a changed one (src, tests, scripts), so all three are typechecked.
    // The outer MINE_AI_TSC=8 is dropped by the quick check and --wide: their typechecks see an empty pin, and no build info.
    const plain = ["[] scripts", "[] src", "[] tests"];
    expect(await argsSeen([])).toEqual(plain);
    expect(await argsSeen(["--wide"])).toEqual(plain);
    // `--all` typechecks every project that exists here (src, tests, scripts) and pins TypeScript 6 over the outer 8.
    expect(await argsSeen(["--all", "--no-slot"])).toEqual(["[6] scripts", "[6] src", "[6] tests"]);
  } finally {
    if (outer === undefined) delete process.env.MINE_AI_TSC;
    else process.env.MINE_AI_TSC = outer;
  }
});

/**
 * A repository for the guard: committed `scripts/`, `package.json`, a strict `tsconfig.json` over `src/`, `.gitignore`.
 * The uncommitted change is `src/g.ts` (a `declare global` of `Window`) and `src/u.ts`, which reads it. `node_modules` is a
 * link to the tree's own, as a worktree without modules has none.
 */
function guardRepository(): string {
  const root = scriptsRepository("check-wide-guard-");
  put(root, "package.json", `{"type":"module","scripts":{"typecheck":"bun scripts/tsc.ts -p tsconfig.json --noEmit","check":"bun scripts/check.ts"}}\n`);
  put(root, "tsconfig.json", `{"compilerOptions":{"target":"ES2023","lib":["ES2023","DOM"],"strict":true,"skipLibCheck":true,"types":[],"moduleDetection":"force","module":"NodeNext","moduleResolution":"NodeNext","rootDir":".","outDir":"dist"},"include":["src/**/*.ts"]}\n`);
  put(root, ".gitignore", "node_modules\n.tmp/\nwide.lock*\n");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const modules = resolvedModules(join(import.meta.dir, ".."));
  if (modules === null) throw new Error("the guard needs the tree's node_modules");
  symlinkSync(modules, join(root, "node_modules"));
  put(root, "src/g.ts", "declare global { interface Window { zed: number } }\nexport {};\n");
  put(root, "src/u.ts", "export const w: number = window.zed;\n");
  return root;
}

test("a removed declare global is red on the quick check and on --wide after a green run", async () => {
  const root = guardRepository();
  // A green run of each path first. Were either to keep build info again, its warm run is the one that hides the error below.
  expect((await runCheck(root, [])).exit).toBe(0);
  expect((await runCheck(root, ["--wide"])).exit).toBe(0);
  put(root, "src/g.ts", "export {};\n");
  // The cold control: the wrapper with no build info reports the error (TypeScript 7, the default).
  const coldEnv = fixtureEnv(root);
  delete coldEnv.MINE_AI_TSC;
  const cold = Bun.spawnSync([process.execPath, join(root, "scripts", "tsc.ts"), "-p", "tsconfig.json", "--noEmit"], { cwd: root, env: coldEnv, stdout: "pipe", stderr: "pipe" });
  expect(cold.exitCode).not.toBe(0);
  const first = await runCheck(root, []);
  const again = await runCheck(root, []);
  const wide = await runCheck(root, ["--wide"]);
  expect({ first: first.exit, again: again.exit, wide: wide.exit }).toEqual({ first: 1, again: 1, wide: 1 });
  for (const run of [first, again, wide]) {
    expect(run.out).toContain("src/u.ts(1,");
    expect(run.out).toContain("error TS2339");
  }
});
