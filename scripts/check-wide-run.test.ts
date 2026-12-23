// `bun run check --wide` as the merge runs it: the real scripts in a throwaway repository, through the machine slot.
// check-reads: scripts/*.ts
import { afterAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { wideSchedule } from "./check-wide.js";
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

/**
 * A repository with the real `scripts/`, and an uncommitted change in `src/` that `tests/` imports: two typechecks
 * (`typecheck.sh <project>`, green) and the `SELECTED` test files.
 */
function fixtureRepository(): string {
  const root = mkdtempSync(join(tmpdir(), "check-wide-run-"));
  roots.push(root);
  mkdirSync(join(root, "scripts"));
  for (const file of readdirSync(import.meta.dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
    copyFileSync(join(import.meta.dir, file), join(root, "scripts", file));
  }
  put(root, "package.json", `{ "scripts": { "typecheck": "sh typecheck.sh src", "typecheck:tests": "sh typecheck.sh tests" } }\n`);
  put(root, ".gitignore", "ran.log\n.tmp/\nwide.lock*\n*.pid\n*.pid.tmp\n");
  put(root, "typecheck.sh", "exit 0\n");
  put(root, "src/helper.ts", "export const one = 1;\n");
  put(root, "tests/uses.test.ts", `import { one } from "../src/helper.js";\n${testFile("tests/uses.test.ts", "if (one < 1) throw new Error();")}`);
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  put(root, "src/helper.ts", "export const one = 2;\n");
  for (const file of [...PLAIN, "src/s.serial.test.ts"]) put(root, file, testFile(file));
  return root;
}

function startCheck(root: string, args: readonly string[]): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  return Bun.spawn([process.execPath, join(root, "scripts", "check.ts"), ...args], { cwd: root, env: fixtureEnv(root), stdout: "pipe", stderr: "pipe" });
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
});

test("check without --wide prints a typecheck's reason just before that typecheck's command", async () => {
  const { out } = await runCheck(fixtureRepository(), []);
  const lines = out.split("\n");
  const second = lines.indexOf("$ bun run --silent typecheck:tests");
  expect(second).toBeGreaterThan(0);
  expect(lines[second - 1]).toBe("check: typecheck:tests: tests/uses.test.ts imports a changed file");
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
