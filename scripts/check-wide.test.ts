import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { checkParts, KILLABLE_SIGNALS, killableStart, runTestParts, runWideChecks, wideLockPath, wideSchedule, type TestPartsOptions, type WideOptions } from "./check-wide.js";
import { startToLog, type StartJob } from "./test-fast.js";
import { slotLockPath } from "./test-fast-slot.js";
import { until } from "./test-process-waits.js";

const wideRoots: string[] = [];
afterAll(() => {
  for (const root of wideRoots) rmSync(root, { recursive: true, force: true });
});

test("--wide's sizes: typechecks at once from the free memory (4 GB reserve, 3 GB each, at most 3); test parts from the files (8 each), the cores (4 each), at most 6; each at least 1", () => {
  const cases: [input: { testFiles: number; cores: number; freeGb: number }, slots: number, parts: number][] = [
    [{ testFiles: 0, cores: 24, freeGb: 6.9 }, 1, 1],
    [{ testFiles: 0, cores: 24, freeGb: 9.9 }, 1, 1],
    [{ testFiles: 0, cores: 24, freeGb: 10 }, 2, 1],
    [{ testFiles: 0, cores: 24, freeGb: 12.9 }, 2, 1],
    [{ testFiles: 0, cores: 24, freeGb: 13 }, 3, 1],
    [{ testFiles: 0, cores: 24, freeGb: 40 }, 3, 1],
    [{ testFiles: 15, cores: 24, freeGb: 40 }, 3, 1],
    [{ testFiles: 16, cores: 24, freeGb: 40 }, 3, 2],
    [{ testFiles: 47, cores: 24, freeGb: 40 }, 3, 5],
    [{ testFiles: 48, cores: 24, freeGb: 40 }, 3, 6],
    [{ testFiles: 150, cores: 24, freeGb: 40 }, 3, 6],
    [{ testFiles: 150, cores: 7, freeGb: 40 }, 3, 1],
    [{ testFiles: 150, cores: 8, freeGb: 40 }, 3, 2],
    [{ testFiles: 300, cores: 40, freeGb: 40 }, 3, 6],
  ];
  for (const [input, slots, parts] of cases) expect({ input, ...wideSchedule(input) }).toEqual({ input, typecheckSlots: slots, testParts: parts });
});

/** A typecheck or test part of the fake runs: it records its start and end, and writes a junit report of the files it was given. */
function recordingStart(events: string[], flight: { now: number; max: number }, exitOf: (log: string) => number = () => 0): StartJob {
  return async (argv, logFile) => {
    const name = `${basename(dirname(logFile))}/${basename(logFile)}`;
    events.push(`start ${name}`);
    flight.now++;
    flight.max = Math.max(flight.max, flight.now);
    await Promise.resolve();
    const outfile = argv.find((arg) => arg.startsWith("--reporter-outfile="));
    if (outfile !== undefined) writeFileSync(outfile.slice("--reporter-outfile=".length), junitOf(argv));
    flight.now--;
    events.push(`end ${name}`);
    return exitOf(logFile);
  };
}

function junitOf(argv: readonly string[]): string {
  const files = argv.filter((arg) => arg.startsWith("./"));
  const cases = files.map((file) => `<testcase name="case" file="${file}" time="0.01"></testcase>`).join("");
  return `<testsuites tests="${files.length}" failures="0" skipped="0"><testsuite name="x">${cases}</testsuite></testsuites>`;
}

/** A fixture folder holding each test file, so the parts can be sized. */
function wideFixture(files: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), "check-wide-"));
  wideRoots.push(root);
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "test('x', () => {});\n");
  }
  return root;
}

function wideRun(root: string, start: StartJob, overrides: Partial<WideOptions>): WideOptions {
  return {
    root,
    runDir: join(root, ".tmp", "check", "run-test"),
    typechecks: [],
    tests: [],
    times: {},
    cores: 24,
    freeGb: 40,
    start,
    typecheckArgv: (script: string) => ["x", script],
    say: () => {},
    timesPath: join(root, ".tmp", "check", "times.json"),
    ...overrides,
  };
}

test("--wide: the typechecks end before any test part starts, and the serial file starts after the last part ends", async () => {
  const tests = [...Array.from({ length: 20 }, (_, i) => `./src/t${i}.test.ts`), "./src/s.serial.test.ts"];
  const root = wideFixture(tests);
  const events: string[] = [];
  const flight = { now: 0, max: 0 };
  const result = await runWideChecks(
    wideRun(root, recordingStart(events, flight), {
      typechecks: [
        { script: "typecheck", reason: "changed" },
        { script: "typecheck:tests", reason: "x imports a changed file" },
      ],
      tests,
    }),
  );
  // The phases in the order their children start and end: one run of each phase, never two phases at once.
  const phase = (event: string): string => (event.includes("serial/") ? "c" : event.includes("tests/") ? "b" : "a");
  const runs = events.map(phase).filter((name, index, all) => index === 0 || all[index - 1] !== name);
  expect(runs).toEqual(["a", "b", "c"]);
  expect(events.filter((event) => phase(event) === "a").length).toBe(4);
  expect(result.ok).toBe(true);
});

test("--wide: typechecks run at most as many at once as the memory allows (13 GB free: 3)", async () => {
  const typechecks = Array.from({ length: 5 }, (_, i) => ({ script: `typecheck:${i}`, reason: "changed" }));
  const root = wideFixture([]);
  const flight = { now: 0, max: 0 };
  await runWideChecks(wideRun(root, recordingStart([], flight), { typechecks, freeGb: 13 }));
  expect(flight.max).toBe(3);
});

test("--wide: a red typecheck is red, and the test parts still run", async () => {
  const tests = ["./src/a.test.ts"];
  const root = wideFixture(tests);
  const events: string[] = [];
  const result = await runWideChecks(
    wideRun(root, recordingStart(events, { now: 0, max: 0 }, (log) => (log.includes("typecheck") ? 1 : 0)), {
      typechecks: [{ script: "typecheck", reason: "changed" }],
      tests,
    }),
  );
  expect(events.some((event) => event.startsWith("start tests/"))).toBe(true);
  expect(result.ok).toBe(false);
});

test("--wide: a part that exits 0 with no report is red, and its summary names the shard", async () => {
  const tests = ["./src/a.test.ts"];
  const root = wideFixture(tests);
  const says: string[] = [];
  const silent: StartJob = async () => 0;
  const result = await runWideChecks(wideRun(root, silent, { tests, say: (line) => says.push(line) }));
  expect(result.ok).toBe(false);
  expect(says.some((line) => line.startsWith("shard 0: no report"))).toBe(true);
});

test("--wide: the run's pid is written before its first typecheck starts, so pruning by another check skips it", async () => {
  const root = wideFixture(["src/a.test.ts"]);
  const runDir = join(root, ".tmp", "check", "run-wide");
  let pidSeen: boolean | undefined;
  const start: StartJob = async () => {
    pidSeen ??= existsSync(join(runDir, "pid"));
    return 0;
  };
  await runWideChecks(wideRun(root, start, { runDir, typechecks: [{ script: "typecheck", reason: "changed" }], tests: ["./src/a.test.ts"] }));
  expect(pidSeen).toBe(true);
});

test("--wide: a red serial file is red when it is the only selected test", async () => {
  const tests = ["./src/s.serial.test.ts"];
  const root = wideFixture(tests);
  const red: StartJob = async () => 1;
  expect((await runWideChecks(wideRun(root, red, { tests }))).ok).toBe(false);
});

// Real `bun test` runs: Bun 1.4.2 writes no report at all when none of its files has a case (a helper named `*.test.ts`).
test("--wide: a selected file with no case of its own is no failure; a file that ends its process early still is", async () => {
  for (const [text, ok, says] of [
    ["export const helper = 1;\n", true, "check: 0 tests, 0 pass, 0 fail, 0 skip "],
    ["process.exit(0);\n", false, "shard 0: no report (exit 0)"],
  ] as const) {
    const root = wideFixture(["helper.test.ts"]);
    writeFileSync(join(root, "helper.test.ts"), text);
    const lines: string[] = [];
    const result = await runWideChecks(wideRun(root, startToLog, { tests: ["./helper.test.ts"], say: (line) => lines.push(line) }));
    expect({ text, ok: result.ok }).toEqual({ text, ok });
    expect(lines.filter((line) => line.startsWith(says))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(root, ".tmp", "check", "times.json"), "utf8"))).toEqual({});
  }
});

test("--wide says each child's start and end, and prints a red child's whole log after its phase", async () => {
  const root = wideFixture([]);
  const lines: string[] = [];
  const failing: StartJob = async (_argv, logFile) => {
    writeFileSync(logFile, "BOOM: the typecheck failed\n");
    return 1;
  };
  await runWideChecks(wideRun(root, failing, { typechecks: [{ script: "typecheck", reason: "changed" }], say: (line) => lines.push(line) }));
  expect(lines.some((line) => /^check: start typecheck\/0-typecheck\.log \(log .*\)$/u.test(line))).toBe(true);
  expect(lines.some((line) => /^check: end typecheck\/0-typecheck\.log: exit 1, [\d.]+ s$/u.test(line))).toBe(true);
  const red = lines.indexOf("check: log of typecheck/0-typecheck.log (red):");
  expect(red).toBeGreaterThan(-1);
  expect(lines[red + 1]).toBe("BOOM: the typecheck failed");
});

test("--wide with no test file prints no test summary line", async () => {
  const root = wideFixture([]);
  const lines: string[] = [];
  const result = await runWideChecks(
    wideRun(root, recordingStart([], { now: 0, max: 0 }), { typechecks: [{ script: "typecheck", reason: "changed" }], say: (line) => lines.push(line) }),
  );
  expect(result.ok).toBe(true);
  expect(lines.some((line) => line.includes(" tests, "))).toBe(false);
});

test("--wide keeps the seconds of the files it did not run and writes the ones it ran", async () => {
  const tests = ["./src/a.test.ts"];
  const root = wideFixture(tests);
  const timesPath = join(root, ".tmp", "check", "times.json");
  await runWideChecks(wideRun(root, recordingStart([], { now: 0, max: 0 }), { tests, times: { "./src/other.test.ts": 9 } }));
  const written: Record<string, number> = JSON.parse(readFileSync(timesPath, "utf8"));
  expect(written["./src/other.test.ts"]).toBe(9);
  expect(written["./src/a.test.ts"]).toBeDefined();
});

test("--wide: a red run keeps the newest 5 run folders and its own; a green run removes its own folder", async () => {
  const root = wideFixture([]);
  const parent = join(root, ".tmp", "check");
  for (let i = 0; i < 5; i++) {
    const dir = join(parent, `run-old-${i}`);
    mkdirSync(dir, { recursive: true });
    // Old fixed times (seconds since the epoch), so the seeded folders are older than the run's own folder.
    utimesSync(dir, 1_000_000 + i, 1_000_000 + i);
  }
  const red = join(parent, "run-new");
  await runWideChecks(wideRun(root, recordingStart([], { now: 0, max: 0 }, () => 1), { runDir: red, typechecks: [{ script: "x", reason: "changed" }] }));
  expect(readdirSync(parent).filter((name) => name.startsWith("run-")).sort()).toEqual(["run-new", "run-old-1", "run-old-2", "run-old-3", "run-old-4"]);
  expect(existsSync(join(red, "typecheck"))).toBe(true);
  const green = join(parent, "run-green");
  await runWideChecks(wideRun(root, recordingStart([], { now: 0, max: 0 }), { runDir: green, typechecks: [{ script: "x", reason: "changed" }] }));
  expect(existsSync(green)).toBe(false);
});

test("--wide's lock is its own file: under the cache by default, MINE_AI_CHECK_WIDE_LOCK overrides it, never the test:fast lock", () => {
  expect(wideLockPath({}, "/home/u")).toBe("/home/u/.cache/mine-ai/check-wide.lock");
  expect(wideLockPath({ MINE_AI_CHECK_WIDE_LOCK: "/x/w.lock" }, "/home/u")).toBe("/x/w.lock");
  expect(wideLockPath({}, "/home/u")).not.toBe(slotLockPath({}, "/home/u"));
});

/** Reads a process's stdout until `text` shows in it: the state the run reaches once it has seen its signal. */
async function untilOutput(proc: Bun.Subprocess<"ignore", "pipe", "ignore">, text: string): Promise<void> {
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes(text)) {
    const next = await reader.read();
    if (next.done) throw new Error(`the run exited without "${text}"`);
    seen += decoder.decode(next.value);
  }
  reader.releaseLock();
}

/** Runs `wideScript` as a process group of its own (setsid), so a SIGTERM to the group reaches its children and grandchildren. */
function spawnGroup(code: string): ReturnType<typeof Bun.spawn> {
  return Bun.spawn(["setsid", process.execPath, "-e", code], { stdout: "ignore", stderr: "ignore" });
}

/** The wide run as a script: its typecheck (or part) runs `sleep` with a `sleep` child whose pid it writes to `pidFile`. */
function wideScript(root: string, overrides: string): string {
  const checkPath = JSON.stringify(join(import.meta.dir, "check-wide.ts"));
  const startPath = JSON.stringify(join(import.meta.dir, "test-fast.ts"));
  return `import { runWideChecks } from ${checkPath};
import { startToLog } from ${startPath};
const sleepWithChild = (pidFile) => ["sh", "-c", \`sleep 30 & echo $! > \${pidFile}.tmp && mv \${pidFile}.tmp \${pidFile}; wait\`];
const result = await runWideChecks({ root: ${JSON.stringify(root)}, runDir: ${JSON.stringify(join(root, ".tmp", "check", "run"))}, times: {}, cores: 24, freeGb: 40, start: startToLog, say: console.log, timesPath: ${JSON.stringify(join(root, ".tmp", "check", "times.json"))}, typechecks: [], typecheckArgv: () => [], tests: [], ${overrides} });
process.exit(result.ok ? 0 : 1);`;
}

test("--wide on SIGTERM during the test parts: the serial file never starts", async () => {
  const root = wideFixture(["a.test.ts", "b.serial.test.ts"]);
  const pidFile = join(root, "pid");
  const marker = join(root, "serial-started");
  const code = wideScript(
    root,
    `tests: ["./a.test.ts", "./b.serial.test.ts"], start: (argv, log, cwd) => log.includes("/serial/") ? startToLog(["sh", "-c", ${JSON.stringify(`touch ${marker}`)}], log, cwd) : startToLog(sleepWithChild(${JSON.stringify(pidFile)}), log, cwd)`,
  );
  const run = spawnGroup(code);
  expect(await until(() => existsSync(pidFile), 10_000)).toBe(true);
  process.kill(-run.pid, "SIGTERM");
  const exit = await run.exited;
  expect(exit).not.toBe(0);
  expect(existsSync(marker)).toBe(false);
});

// A child can be seen ended before the signal's handler has run (19 of 300 group signals, load 14-22, 2026-12-22). The
// job here signals the run and ends at once, so the handler is always the later of the two.
test("--wide: a child that ends before the signal's handler ran still starts nothing after it", async () => {
  const root = wideFixture(["a.test.ts"]);
  const code = wideScript(
    root,
    `freeGb: 6.9, tests: ["./a.test.ts"], typechecks: [{ script: "first", reason: "changed" }, { script: "second", reason: "changed" }], start: (argv, log) => { console.log("job " + log); process.kill(process.pid, "SIGTERM"); return Promise.resolve(0); }`,
  );
  const run = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(run.stdout).text();
  expect(out.split("\n").filter((line) => line.startsWith("job "))).toEqual([`job ${join(root, ".tmp", "check", "run", "typecheck", "0-first.log")}`]);
  expect(await run.exited).not.toBe(0);
});

// A signal that reaches only the run while its part goes on to end green: the parts are green, the serial file is
// left out, so only the stop itself makes the run red.
test("--wide: a signal during the test parts is red although the part ends green, and the serial file never starts", async () => {
  const root = wideFixture(["a.test.ts", "b.serial.test.ts"]);
  const report = `<testsuites tests="1" failures="0" skipped="0"><testsuite name="x"><testcase name="c" file="a.test.ts" time="0.01"></testcase></testsuite></testsuites>`;
  const code = wideScript(
    root,
    `tests: ["./a.test.ts", "./b.serial.test.ts"], start: async (argv, log) => { console.log("job " + log); process.kill(process.pid, "SIGTERM"); await Bun.write(argv.find((arg) => arg.startsWith("--reporter-outfile=")).split("=")[1], ${JSON.stringify(report)}); return 0; }`,
  );
  const run = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(run.stdout).text();
  expect(out.split("\n").filter((line) => line.startsWith("job "))).toHaveLength(1);
  expect(await run.exited).not.toBe(0);
});

// One typecheck slot (6.9 GB free), two typechecks: the first is the one the signal finds running, the second must never start.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`--wide on ${signal} only to the wide process: the typecheck in flight ends, the next one never starts`, async () => {
    const root = wideFixture([]);
    const pidFile = join(root, "pid");
    const marker = join(root, "second-started");
    // The pid is written whole or not at all: an empty file would read as 0, this run's own process group to `kill`.
    const first = ["sh", "-c", `echo $$ > ${pidFile}.tmp && mv ${pidFile}.tmp ${pidFile}; exec sleep 30`];
    const second = ["sh", "-c", `touch ${marker}`];
    const code = wideScript(
      root,
      `typechecks: [{ script: "first", reason: "changed" }, { script: "second", reason: "changed" }], typecheckArgv: (script) => script === "first" ? ${JSON.stringify(first)} : ${JSON.stringify(second)}, freeGb: 6.9`,
    );
    const run = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "ignore" });
    expect(await until(() => existsSync(pidFile), 10_000)).toBe(true);
    const typecheck = Number(readFileSync(pidFile, "utf8").trim());
    process.kill(run.pid, signal);
    await untilOutput(run, "nothing more starts");
    process.kill(typecheck, "SIGTERM");
    expect(await run.exited).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
}

test("the plain check's test parts: 1 per 8 test files and per 4 cores, at most 4, at least 1", () => {
  const cases: [files: number, cores: number, parts: number][] = [
    [15, 24, 1],
    [16, 24, 2],
    [31, 24, 3],
    [32, 24, 4],
    [200, 24, 4],
    [200, 8, 2],
    [200, 4, 1],
  ];
  for (const [files, cores, parts] of cases) expect({ files, cores, parts: checkParts(files, cores) }).toEqual({ files, cores, parts });
});

/** A part that writes a junit report of its files, one failing case each, and exits 1. */
function failingStart(logText: string): StartJob {
  return async (argv, logFile) => {
    const outfile = argv.find((arg) => arg.startsWith("--reporter-outfile="));
    const files = argv.filter((arg) => arg.startsWith("./"));
    const cases = files.map((file) => `<testcase name="case" file="${file}" time="0.01"><failure message="boom">boom</failure></testcase>`).join("");
    if (outfile !== undefined) writeFileSync(outfile.slice("--reporter-outfile=".length), `<testsuites tests="${files.length}" failures="${files.length}" skipped="0"><testsuite name="x">${cases}</testsuite></testsuites>`);
    writeFileSync(logFile, logText);
    return 1;
  };
}

function partsOptions(root: string, tests: readonly string[], overrides: Partial<TestPartsOptions>): TestPartsOptions {
  return {
    root,
    runDir: join(root, ".tmp", "check", "run-parts"),
    tests,
    times: {},
    parts: 1,
    start: startToLog,
    say: () => {},
    timesPath: join(root, ".tmp", "check", "times.json"),
    typechecksOk: true,
    stop: { stopped: false },
    ...overrides,
  };
}

test("runTestParts: 16 files in 2 parts run each file in exactly one part", async () => {
  const tests = Array.from({ length: 16 }, (_, i) => `./src/t${i}.test.ts`);
  const root = wideFixture(tests);
  const starts: string[][] = [];
  const start: StartJob = async (argv, logFile, cwd) => {
    starts.push([...argv]);
    return startToLog(argv, logFile, cwd);
  };
  const result = await runTestParts(partsOptions(root, tests, { parts: checkParts(tests.length, 24), start }));
  expect(starts.length).toBe(2);
  const seen = starts.flatMap((argv) => argv.filter((arg) => arg.startsWith("./") && !arg.endsWith("report-anchor.test.ts")));
  expect(seen.sort()).toEqual([...tests].sort());
  expect(result.ok).toBe(true);
});

test("runTestParts: a failing case in one part is red, named, and its log printed", async () => {
  const root = wideFixture(["src/a.test.ts", "src/b.test.ts"]);
  const says: string[] = [];
  const result = await runTestParts(partsOptions(root, ["./src/a.test.ts", "./src/b.test.ts"], { parts: 2, start: failingStart("the part's own log\n"), say: (line) => says.push(line) }));
  expect(result.ok).toBe(false);
  expect(says).toContain("(fail) ./src/a.test.ts > case");
  expect(says.join("\n")).toContain("the part's own log");
});

test("runTestParts: a red run keeps a run folder whose pid is alive, beyond the newest 5", async () => {
  const root = wideFixture(["src/a.test.ts"]);
  const parent = join(root, ".tmp", "check");
  const live = join(parent, "run-live");
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, "pid"), String(process.pid));
  utimesSync(live, 1000, 1000);
  for (let i = 0; i < 5; i++) {
    const red = join(parent, `run-red${i}`);
    mkdirSync(red, { recursive: true });
    utimesSync(red, 2000 + i, 2000 + i);
  }
  const result = await runTestParts(partsOptions(root, ["./src/a.test.ts"], { start: failingStart("x\n") }));
  expect(result.ok).toBe(false);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(join(parent, "run-red0"))).toBe(false);
});

test("runTestParts: a run entry another check removes (a dangling link) beside a red run is skipped, not a crash", async () => {
  const root = wideFixture(["src/a.test.ts"]);
  const parent = join(root, ".tmp", "check");
  mkdirSync(parent, { recursive: true });
  symlinkSync(join(parent, "run-missing"), join(parent, "run-gone"));
  const result = await runTestParts(partsOptions(root, ["./src/a.test.ts"], { start: failingStart("x\n") }));
  expect(result.ok).toBe(false);
});

test("killableStart binds SIGINT, SIGTERM and SIGHUP while a run lives, and release removes exactly those", () => {
  const before = KILLABLE_SIGNALS.map((signal) => process.listenerCount(signal));
  const started = killableStart(() => undefined, { stopped: false });
  for (const [index, signal] of KILLABLE_SIGNALS.entries()) expect(process.listenerCount(signal)).toBe(before[index] + 1);
  started.release();
  expect(KILLABLE_SIGNALS.map((signal) => process.listenerCount(signal))).toEqual(before);
});
