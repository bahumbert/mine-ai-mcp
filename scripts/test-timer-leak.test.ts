// The real-timer guard of `test-timer-leak.ts`: each case is a child `bun test` of one fixture file, run with the guard
// as a preload, and its junit report is read for the verdict of each named case.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_TEST_TIMEOUT_MS } from "./test-limit.ts";

const GUARD = join(import.meta.dir, "test-timer-leak.ts");
const LIMIT = DEFAULT_TEST_TIMEOUT_MS;
// A child is one bun startup plus one case, well under a second; the watchdog only ends a hung child.
const CHILD_WATCHDOG_MS = 15_000;
const dir = mkdtempSync(join(tmpdir(), "test-timer-leak-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface CaseResult {
  readonly passed: boolean;
  readonly failed: boolean;
  readonly body: string;
}

/** Runs one fixture file in a child `bun test` with the guard preloaded; returns each case of its junit report by name. */
function runFixture(fileName: string, source: string): Map<string, CaseResult> {
  const file = join(dir, fileName);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
  const report = join(dir, `${fileName.replace(/[\/\s()]/gu, "_")}.xml`);
  const child = spawnSync(
    process.execPath,
    ["test", "--preload", GUARD, file, "--reporter=junit", `--reporter-outfile=${report}`],
    { cwd: dir, encoding: "utf8", timeout: CHILD_WATCHDOG_MS, killSignal: "SIGKILL" },
  );
  if (child.signal !== null) throw new Error(`the child bun test passed its ${CHILD_WATCHDOG_MS} ms watchdog:\n${child.stdout}\n${child.stderr}`);
  if (!existsSync(report)) throw new Error(`the child bun test wrote no junit report (exit ${child.status}):\n${child.stdout}\n${child.stderr}`);
  const xml = readFileSync(report, "utf8");
  const results = new Map<string, CaseResult>();
  for (const match of xml.matchAll(/<testcase name="([^"]*)"([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gu)) {
    const body = match[3] ?? "";
    const failed = /<(?:failure|error)\b/u.test(body);
    const skipped = /<skipped\b/u.test(body) || /\bskipped=/u.test(match[2] ?? "");
    results.set(match[1]!, { passed: !failed && !skipped, failed, body });
  }
  return results;
}

function caseOf(results: Map<string, CaseResult>, name: string): CaseResult {
  const result = results.get(name);
  if (result === undefined) throw new Error(`the child run has no case "${name}": ${[...results.keys()].join(", ")}`);
  return result;
}

test("a case leaving a ref'd setTimeout of the limit fails, its message naming the fixture line and the delay", () => {
  const results = runFixture(
    "leak.test.ts",
    `import { test } from "bun:test";\ntest("leaks", () => { setTimeout(() => {}, ${LIMIT}); });\n`,
  );
  const leaked = caseOf(results, "leaks");
  expect(leaked.failed).toBe(true);
  expect(leaked.body).toContain("leak.test.ts:2");
  expect(leaked.body).toContain(`a real timer of ${LIMIT} ms`);
});

test("a case leaving a ref'd setTimeout of the limit minus 1 ms passes", () => {
  const results = runFixture("below.test.ts", `import { test } from "bun:test";\ntest("below", () => { setTimeout(() => {}, ${LIMIT - 1}); });\n`);
  expect(caseOf(results, "below").passed).toBe(true);
});

test("a case leaving an unref'd timer of the limit fails, naming the line", () => {
  const results = runFixture("unref.test.ts", `import { test } from "bun:test";\ntest("unref", () => { setTimeout(() => {}, ${LIMIT}).unref(); });\n`);
  const leaked = caseOf(results, "unref");
  expect(leaked.failed).toBe(true);
  expect(leaked.body).toContain("unref.test.ts:2");
});

test("an unref'd timer of the limit minus 1 ms passes", () => {
  const results = runFixture("unref-below.test.ts", `import { test } from "bun:test";\ntest("unref below", () => { setTimeout(() => {}, ${LIMIT - 1}).unref(); });\n`);
  expect(caseOf(results, "unref below").passed).toBe(true);
});

test("a case that clears its limit timer inside the case passes", () => {
  const results = runFixture(
    "cleared-in-case.test.ts",
    `import { test } from "bun:test";\ntest("cleared", () => { const handle = setTimeout(() => {}, ${LIMIT}); clearTimeout(handle); });\n`,
  );
  expect(caseOf(results, "cleared").passed).toBe(true);
});

test("a limit timer cleared in a file afterEach passes", () => {
  const results = runFixture(
    "cleared-in-after-each.test.ts",
    `import { afterEach, test } from "bun:test";\nlet handle: ReturnType<typeof setTimeout>;\ntest("armed", () => { handle = setTimeout(() => {}, ${LIMIT}); });\nafterEach(() => { clearTimeout(handle); });\n`,
  );
  expect(caseOf(results, "armed").passed).toBe(true);
});

test("a limit timer cleared in a node:test t.after passes", () => {
  const results = runFixture(
    "cleared-in-after.test.ts",
    `import test from "node:test";\ntest("armed", (t) => { const handle = setTimeout(() => {}, ${LIMIT}); t.after(() => clearTimeout(handle)); });\n`,
  );
  expect(caseOf(results, "armed").passed).toBe(true);
});

test("the case after a leaking one passes: one leak, one red", () => {
  const results = runFixture(
    "one-leak.test.ts",
    `import { test } from "bun:test";\ntest("leaks", () => { setTimeout(() => {}, ${LIMIT}); });\ntest("after", () => {});\n`,
  );
  expect(caseOf(results, "leaks").failed).toBe(true);
  expect(caseOf(results, "after").passed).toBe(true);
});

test("a fixture under a spaced, parenthesised directory: the leak fails, naming the fixture line", () => {
  const results = runFixture(
    "spaced (dir)/leak.test.ts",
    `import { test } from "bun:test";\ntest("leaks", () => { setTimeout(() => {}, ${LIMIT}); });\n`,
  );
  const leaked = caseOf(results, "leaks");
  expect(leaked.failed).toBe(true);
  expect(leaked.body).toContain("leak.test.ts:2");
});

test("a node:test case leaving a limit timer fails", () => {
  const results = runFixture("node-leak.test.ts", `import test from "node:test";\ntest("leaks", () => { setTimeout(() => {}, ${LIMIT}); });\n`);
  expect(caseOf(results, "leaks").failed).toBe(true);
});

test("a setInterval of the limit left running fails", () => {
  const results = runFixture("interval.test.ts", `import { test } from "bun:test";\ntest("interval", () => { setInterval(() => {}, ${LIMIT}); });\n`);
  const leaked = caseOf(results, "interval");
  expect(leaked.failed).toBe(true);
  expect(leaked.body).toContain("interval.test.ts:2");
});

test("a limit timer armed at module level is reported at the first case's end, naming the module line", () => {
  const results = runFixture(
    "module.test.ts",
    `import { test } from "bun:test";\nsetTimeout(() => {}, ${LIMIT});\ntest("first", () => {});\n`,
  );
  const first = caseOf(results, "first");
  expect(first.failed).toBe(true);
  expect(first.body).toContain("module.test.ts:2");
});

test("a leaked limit timer, then a case under a fake clock: the leak is red, the next case passes", () => {
  const fakeClock = join(import.meta.dir, "..", "src", "test-support", "fake-bot", "fake-clock.ts");
  const results = runFixture(
    "leak-then-fake-clock.test.ts",
    `import { test } from "bun:test";
import { createFakeClock } from ${JSON.stringify(fakeClock)};
test("leaks", () => { setTimeout(() => {}, ${LIMIT}); });
test("next under fake clock", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
});
`,
  );
  expect(caseOf(results, "leaks").failed).toBe(true);
  expect(caseOf(results, "next under fake clock").passed).toBe(true);
});

test("under an installed fake clock: mocked timers are not seen, a real timer cleared while installed passes, a real one left pending fails", () => {
  const fakeClock = join(import.meta.dir, "..", "src", "test-support", "fake-bot", "fake-clock.ts");
  const results = runFixture(
    "fake-clock.test.ts",
    `import { test } from "bun:test";
import { createFakeClock } from ${JSON.stringify(fakeClock)};
test("mocked timers pending", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  setTimeout(() => {}, ${LIMIT});
  setInterval(() => {}, ${LIMIT});
});
test("real timer cleared while installed", () => {
  const real = setTimeout(() => {}, ${LIMIT});
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  clearTimeout(real);
});
test("real timer left pending", () => {
  const real = setTimeout(() => {}, ${LIMIT});
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  void real;
});
`,
  );
  expect(caseOf(results, "mocked timers pending").passed).toBe(true);
  expect(caseOf(results, "real timer cleared while installed").passed).toBe(true);
  expect(caseOf(results, "real timer left pending").failed).toBe(true);
});
