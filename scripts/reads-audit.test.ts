import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listenersAddedSince } from "../src/test-support/fake-bot/listener-counts.ts";
import { reasonOf, traceFiles, type RunState, type TraceResult } from "./reads-audit.ts";
import { gitIn } from "./test-support/fixture-repo.ts";

// Each test runs real `bun test` files on a fixture tree and reads what they open through inotify. A fixture is a
// temporary folder removed after its test.
const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  // Not the copy prefix: a fixture root named like a copy would be removed as one by the run's own clean-up of copies.
  const root = mkdtempSync(join(tmpdir(), "audit-fixture-"));
  fixtures.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

async function trace(root: string, files: string[], options: { lanes?: number; boundMs?: number } = {}): Promise<TraceResult[]> {
  return traceFiles({ root, files, lanes: options.lanes ?? 1, boundMs: options.boundMs ?? 60_000, say: () => {} });
}

/** The copies and report folders left in the temporary folder by a process (their `pid` file holds its pid). */
function leftFor(pid: number): string[] {
  return readdirSync(tmpdir()).filter((name) => {
    if (!name.startsWith("reads-audit-")) return false;
    const path = join(tmpdir(), name, "pid");
    return existsSync(path) && readFileSync(path, "utf8") === String(pid);
  });
}

/** Whether a process is gone, polled for up to 10 s. */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    // real wait: the kernel ends a killed process on its own clock; no fake clock reaches it.
    await Bun.sleep(100);
  }
  return false;
}

/** The text of a file once it is written and not empty, polled for up to 60 s; null when it never is. */
async function waitForText(path: string): Promise<string | null> {
  for (let i = 0; i < 600; i++) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      if (text !== "") return text;
    }
    // real wait: a child process writes the file on its own clock; no fake clock reaches it.
    await Bun.sleep(100);
  }
  return null;
}

const ONE = (name: string) => [name];

test("a read of a data file is listed with the test's own file", async () => {
  const root = fixture({
    "data.json": '{"a":1}',
    "reader.test.ts": 'import { readFileSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("reads", () => { expect(readFileSync("data.json", "utf8")).toContain("a"); });\n',
  });
  const [result] = await trace(root, ONE("reader.test.ts"));
  expect(result.passed).toBe(true);
  expect(result.reason).toBe(null);
  expect(result.cases).toBe(1);
  expect(result.files).toContain("data.json");
  expect(result.files).toContain("reader.test.ts");
});

test("a read by a child process is listed", async () => {
  const root = fixture({
    "data.json": "child",
    "child.test.ts": 'import { test, expect } from "bun:test";\ntest("child", () => { const r = Bun.spawnSync(["cat", "data.json"]); expect(r.exitCode).toBe(0); });\n',
  });
  const [result] = await trace(root, ONE("child.test.ts"));
  expect(result.passed).toBe(true);
  expect(result.files).toContain("data.json");
});

test("a read by a worker thread is listed", async () => {
  const root = fixture({
    "worker-data.json": "worker",
    "worker.ts": 'import { readFileSync } from "node:fs";\npostMessage(readFileSync(new URL("./worker-data.json", import.meta.url), "utf8"));\n',
    "worker.test.ts": 'import { test, expect } from "bun:test";\ntest("worker", async () => {\n  const text = await new Promise<string>((resolve, reject) => {\n    const w = new Worker(new URL("./worker.ts", import.meta.url));\n    w.onmessage = (e) => { resolve(e.data); w.terminate(); };\n    w.onerror = (e) => reject(e);\n  });\n  expect(text).toBe("worker");\n});\n',
  });
  const [result] = await trace(root, ONE("worker.test.ts"));
  expect(result.passed).toBe(true);
  expect(result.files).toContain("worker-data.json");
});

test("a folder walk that opens no file lists the folder and no file", async () => {
  const root = fixture({
    "sub/inner.txt": "not opened",
    "other/z.txt": "not opened",
    "walk.test.ts": 'import { readdirSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("walk", () => { expect(readdirSync("sub")).toEqual(["inner.txt"]); });\n',
  });
  const [result] = await trace(root, ONE("walk.test.ts"));
  expect(result.passed).toBe(true);
  expect(result.folders).toContain("sub");
  expect(result.files).not.toContain("sub/inner.txt");
  // The copy's own walk opens every folder, but a folder the test did not read is not listed.
  expect(result.folders).not.toContain("other");
});

test("a listing of the root is listed as the folder '.'", async () => {
  const root = fixture({
    "root.test.ts": 'import { readdirSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("root", () => { expect(readdirSync(".")).toContain("root.test.ts"); });\n',
  });
  const [result] = await trace(root, ONE("root.test.ts"));
  expect(result.passed).toBe(true);
  expect(result.folders).toContain(".");
});

test("a folder reached by two paths is copied under both, and both reads are listed", async () => {
  const root = fixture({
    "real/x.json": "{}",
    "two.test.ts": 'import { readFileSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("two", () => { readFileSync("real/x.json"); readFileSync("alias/x.json"); });\n',
  });
  symlinkSync(join(root, "real"), join(root, "alias"), "dir");
  const [result] = await trace(root, ONE("two.test.ts"));
  expect(result.passed).toBe(true);
  expect(result.files).toContain("real/x.json");
  expect(result.files).toContain("alias/x.json");
});

test("a folder removed and made again by a run is not passed, and the next file gets a fresh copy", async () => {
  const root = fixture({
    "d/x.json": "{}",
    "a.test.ts": 'import { rmSync, mkdirSync, writeFileSync } from "node:fs";\nimport { test } from "bun:test";\ntest("recreate", () => { rmSync("d", { recursive: true }); mkdirSync("d"); writeFileSync("d/x.json", "{}"); });\n',
    "b.test.ts": 'import { readFileSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("reads", () => { expect(readFileSync("d/x.json", "utf8")).toBe("{}"); });\n',
  });
  const [a, b] = await trace(root, ["a.test.ts", "b.test.ts"]);
  expect(a.passed).toBe(false);
  expect(a.reason).toBe("moved");
  expect(b.passed).toBe(true);
  expect(b.files).toContain("d/x.json");
});

test("a watched folder renamed by a run is not passed, with reason moved", async () => {
  const root = fixture({
    "d/x.json": "{}",
    "rename.test.ts": 'import { renameSync } from "node:fs";\nimport { test } from "bun:test";\ntest("rename", () => { renameSync("d", "e"); });\n',
  });
  const [result] = await trace(root, ONE("rename.test.ts"));
  expect(result.passed).toBe(false);
  expect(result.reason).toBe("moved");
});

test("a case that skips when a file is absent counts one skipped case", async () => {
  const root = fixture({
    "skip.test.ts": 'import { existsSync } from "node:fs";\nimport { test } from "bun:test";\ntest.skipIf(!existsSync("missing.json"))("needs file", () => {});\n',
  });
  const [result] = await trace(root, ONE("skip.test.ts"));
  expect(result.passed).toBe(true);
  expect(result.cases).toBe(1);
  expect(result.skipped).toBe(1);
});

test("a run that writes in its copy passes with ', wrote in the copy', and the next file gets a fresh copy", async () => {
  const root = fixture({
    "a.test.ts": 'import { writeFileSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("writes", () => { writeFileSync("made.json", "{}"); expect(1).toBe(1); });\n',
    "b.test.ts": 'import { existsSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("fresh", () => { expect(existsSync("made.json")).toBe(false); });\n',
  });
  const lines: string[] = [];
  const results = await traceFiles({ root, files: ["a.test.ts", "b.test.ts"], lanes: 1, boundMs: 60_000, say: (line) => lines.push(line) });
  expect(results.map((result) => result.passed)).toEqual([true, true]);
  expect(lines.some((line) => /^a\.test\.ts: passed, 1 cases, \d+ files opened, wrote in the copy$/u.test(line))).toBe(true);
  expect(lines.some((line) => /^b\.test\.ts: passed, 1 cases, \d+ files opened$/u.test(line))).toBe(true);
});

test("the copy holds no file the checkout lacks: a test that looks for the 'pid' name beside itself finds none", async () => {
  const root = fixture({
    "pid.test.ts": 'import { existsSync } from "node:fs";\nimport { join } from "node:path";\nimport { test, expect } from "bun:test";\ntest("no pid", () => { expect(existsSync(join(import.meta.dir, "pid"))).toBe(false); });\n',
  });
  const [result] = await trace(root, ONE("pid.test.ts"));
  expect(result.passed).toBe(true);
});

test("changedIn is asked once for the copy made, and a file it names is marked changed", async () => {
  const root = fixture({
    "a.test.ts": 'import { test, expect } from "bun:test";\ntest("a", () => { expect(1).toBe(1); });\n',
    "b.test.ts": 'import { test, expect } from "bun:test";\ntest("b", () => { expect(1).toBe(1); });\n',
  });
  const copies: string[] = [];
  const holdsA: boolean[] = [];
  const results = await traceFiles({
    root,
    files: ["a.test.ts", "b.test.ts"],
    lanes: 1,
    boundMs: 60_000,
    say: () => {},
    changedIn: (copy) => {
      copies.push(copy);
      // The copy is removed when the run ends, so what it holds is read while changedIn is asked.
      holdsA.push(existsSync(join(copy, "a.test.ts")));
      return (file) => file === "b.test.ts";
    },
  });
  expect(copies).toHaveLength(1);
  expect(holdsA).toEqual([true]);
  expect(results.map((result) => result.changed)).toEqual([false, true]);
  expect(results.map((result) => result.passed)).toEqual([true, true]);
});

test("changedIn is asked again for each copy made after a write in the copy", async () => {
  const root = fixture({
    "a.test.ts": 'import { writeFileSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("writes", () => { writeFileSync("made.json", "{}"); expect(1).toBe(1); });\n',
    "b.test.ts": 'import { test, expect } from "bun:test";\ntest("b", () => { expect(1).toBe(1); });\n',
  });
  const copies: string[] = [];
  await traceFiles({
    root,
    files: ["a.test.ts", "b.test.ts"],
    lanes: 1,
    boundMs: 60_000,
    say: () => {},
    changedIn: (copy) => {
      copies.push(copy);
      return () => false;
    },
  });
  expect(copies).toHaveLength(2);
  expect(copies[0]).not.toBe(copies[1]);
});

// limit: 60 s; measured 3.10 s (the run's 3 s bound, then the kill and the wait for the grandchild).
test("a hanging file is killed at the bound, with its children, and no copy is left; not passed, reason timeout", async () => {
  const dir = fixture({});
  const pidFile = join(dir, "grandchild.pid");
  const root = fixture({
    "group.test.ts": `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("group", async () => {\n  writeFileSync(${JSON.stringify(pidFile)}, String(Bun.spawn(["sleep", "60"]).pid));\n  await new Promise(() => {});\n}, 60_000);\n`,
  });
  const [result] = await trace(root, ONE("group.test.ts"), { boundMs: 3_000 });
  expect(result.passed).toBe(false);
  expect(result.reason).toBe("timeout");
  expect(result.cases).toBe(0);
  const grandchild = Number(await waitForText(pidFile));
  expect(await gone(grandchild)).toBe(true);
  expect(leftFor(process.pid)).toEqual([]);
}, 60_000);

// Size: 40 000 reads, well over the kernel's queue of 16384 (/proc/sys/fs/inotify/max_queued_events); not measured to be
// the smallest size that overflows.
// limit: 60 s; measured 0.25 s.
test("an overflowed event queue is not passed", async () => {
  const root = fixture({
    "a.json": "{}",
    "b.json": "{}",
    "flood.test.ts": 'import { readFileSync } from "node:fs";\nimport { test } from "bun:test";\ntest("flood", () => { for (let i = 0; i < 40_000; i++) readFileSync(i % 2 === 0 ? "a.json" : "b.json"); });\n',
  });
  const [result] = await trace(root, ONE("flood.test.ts"));
  expect(result.passed).toBe(false);
  expect(result.reason).toBe("overflow");
}, 60_000);

// limit: 60 s; measured 0.39 s.
test("an overflow that hides a folder's removal does not pass the next file: it gets a fresh copy", async () => {
  const root = fixture({
    "a.json": "{}",
    "b.json": "{}",
    "d/x.json": "{}",
    "flood.test.ts": 'import { readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";\nimport { test } from "bun:test";\ntest("flood", () => { for (let i = 0; i < 40_000; i++) readFileSync(i % 2 === 0 ? "a.json" : "b.json"); rmSync("d", { recursive: true }); mkdirSync("d"); writeFileSync("d/x.json", "{}"); });\n',
    "next.test.ts": 'import { readFileSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("reads", () => { expect(readFileSync("d/x.json", "utf8")).toBe("{}"); });\n',
  });
  const [flood, next] = await trace(root, ["flood.test.ts", "next.test.ts"]);
  expect(flood.reason).toBe("overflow");
  expect(next.passed).toBe(true);
  expect(next.files).toContain("d/x.json");
}, 60_000);

// limit: 60 s; measured 0.28 s (the throw comes while the hanging run is still in progress).
test("a lane that throws kills the other lanes' runs, rejects, and leaves no copy", async () => {
  const dir = fixture({});
  const hangPidFile = join(dir, "hang.pid");
  // The ok file finishes only once the hanging file has started, so the throw comes while its run is in progress.
  const root = fixture({
    "ok.test.ts": `import { test } from "bun:test";\nimport { existsSync } from "node:fs";\ntest("ok", async () => { for (let i = 0; i < 600 && !existsSync(${JSON.stringify(hangPidFile)}); i++) await Bun.sleep(50); }, 30_000);\n`,
    "hang.test.ts": `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("hang", () => { writeFileSync(${JSON.stringify(hangPidFile)}, String(process.pid)); return new Promise(() => {}); }, 60_000);\n`,
  });
  const recorded: string[] = [];
  const said: string[] = [];
  const failing = traceFiles({
    root,
    files: ["ok.test.ts", "hang.test.ts"],
    lanes: 2,
    boundMs: 60_000,
    onResult: (result) => {
      recorded.push(result.file);
    },
    say: (line) => {
      said.push(line);
      if (line.startsWith("ok.test.ts")) throw new Error("boom");
    },
  });
  const outcome = await Promise.race([
    failing.then(() => "resolved", (error: Error) => error.message),
    // real wait: the rejection must come while the hanging run is still inside its 60 s bound; 20 s is this test's bound.
    Bun.sleep(20_000).then(() => "still running"),
  ]);
  expect(outcome).toBe("boom");
  // The hanging run ended by the stop: it is no result, so the hook does not get it and no line is said for it.
  expect(recorded).toEqual(["ok.test.ts"]);
  expect(said).toHaveLength(1);
  const hangPid = Number(await waitForText(hangPidFile));
  expect(hangPid).toBeGreaterThan(0);
  expect(await gone(hangPid)).toBe(true);
  expect(leftFor(process.pid)).toEqual([]);
}, 60_000);

// limit: 60 s; measured 0.23 s (a lane throws with the other lane's run in progress).
test("a lane that throws stops the other lane: a file it has not started never runs", async () => {
  const dir = fixture({});
  const hangPidFile = join(dir, "hang.pid");
  const marker = join(dir, "third-ran");
  const root = fixture({
    "ok.test.ts": `import { test } from "bun:test";\nimport { existsSync } from "node:fs";\ntest("ok", async () => { for (let i = 0; i < 600 && !existsSync(${JSON.stringify(hangPidFile)}); i++) await Bun.sleep(50); }, 30_000);\n`,
    "hang.test.ts": `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("hang", () => { writeFileSync(${JSON.stringify(hangPidFile)}, String(process.pid)); return new Promise(() => {}); }, 60_000);\n`,
    "third.test.ts": `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("third", () => { writeFileSync(${JSON.stringify(marker)}, "ran"); });\n`,
  });
  const failing = traceFiles({
    root,
    files: ["ok.test.ts", "hang.test.ts", "third.test.ts"],
    lanes: 2,
    boundMs: 60_000,
    say: (line) => {
      if (line.startsWith("ok.test.ts")) throw new Error("boom");
    },
  });
  await expect(failing).rejects.toThrow("boom");
  expect(existsSync(marker)).toBe(false);
}, 60_000);

test("the copy leaves out .git and .tmp, and links node_modules to the root's", async () => {
  const root = fixture({
    ".tmp/junk.txt": "x",
    ".git/HEAD": "ref",
    "node_modules/pkg/index.json": '{"n":1}',
    "skips.test.ts": 'import { existsSync, lstatSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("skips", () => { expect(existsSync(".tmp")).toBe(false); expect(existsSync(".git")).toBe(false); expect(lstatSync("node_modules").isSymbolicLink()).toBe(true); });\n',
  });
  const [result] = await trace(root, ONE("skips.test.ts"));
  expect(result.passed).toBe(true);
});

// limit: 120 s; measured 0.25 s (SIGTERM), 0.20 s (SIGINT) and 0.23 s (SIGHUP).
test.each([
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
] as const)("%s to the run kills its children, removes its copy and report folder, and exits %i", async (signal, exitCode) => {
  const dir = fixture({});
  const childPidFile = join(dir, "child.pid");
  const root = fixture({
    "hang.test.ts": `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("hang", () => { writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid)); return new Promise(() => {}); }, 60_000);\n`,
  });
  const driverPath = join(dir, "driver.ts");
  const readsAudit = join(import.meta.dir, "reads-audit.ts");
  writeFileSync(driverPath, `import { traceFiles } from ${JSON.stringify(readsAudit)};\nawait traceFiles({ root: ${JSON.stringify(root)}, files: ["hang.test.ts"], lanes: 1, boundMs: 120_000, say: () => {} });\n`);
  const driver = Bun.spawn([process.execPath, driverPath], { stdio: ["ignore", "ignore", "ignore"], env: { ...process.env, CHILD_PID_FILE: childPidFile } });
  try {
    const childPid = Number(await waitForText(childPidFile));
    expect(childPid).toBeGreaterThan(0);
    driver.kill(signal);
    await driver.exited;
    expect(driver.exitCode).toBe(exitCode);
    expect(await gone(childPid)).toBe(true);
    expect(leftFor(driver.pid)).toEqual([]);
  } finally {
    // A red run leaves the traced child alive: its pid file is the one place to find it.
    if (existsSync(childPidFile)) {
      const leftPid = Number(readFileSync(childPidFile, "utf8"));
      if (leftPid > 0) try { process.kill(leftPid, "SIGKILL"); } catch { /* already gone */ }
    }
    if (driver.exitCode === null) driver.kill("SIGKILL");
  }
}, 120_000);

test("copies of dead processes are removed; a live process's copy and the run's own copies are not left", async () => {
  const deadCopy = mkdtempSync(join(tmpdir(), "reads-audit-dead-"));
  fixtures.push(deadCopy);
  writeFileSync(join(deadCopy, "pid"), "999999999");
  writeFileSync(join(deadCopy, "left-over.txt"), "x");
  const liveCopy = mkdtempSync(join(tmpdir(), "reads-audit-live-"));
  fixtures.push(liveCopy);
  writeFileSync(join(liveCopy, "pid"), String(process.pid));
  // A copy with no pid file is being made by a live run: it stays.
  const pidless = mkdtempSync(join(tmpdir(), "reads-audit-pidless-"));
  fixtures.push(pidless);

  const root = fixture({ "ok.test.ts": 'import { test } from "bun:test";\ntest("ok", () => {});\n' });
  await trace(root, ONE("ok.test.ts"));

  expect(existsSync(deadCopy)).toBe(false);
  expect(existsSync(liveCopy)).toBe(true);
  expect(existsSync(pidless)).toBe(true);
  expect(leftFor(process.pid).filter((name) => join(tmpdir(), name) !== liveCopy)).toEqual([]);
});

test("a git-ignored file is copied and read; a run that writes its copy leaves the root and git status unchanged", async () => {
  const root = fixture({
    ".gitignore": "secret.json\n",
    "secret.json": '{"s":1}',
    "data.json": "{}",
    "git.test.ts": 'import { readFileSync, writeFileSync } from "node:fs";\nimport { test, expect } from "bun:test";\ntest("git", () => { expect(readFileSync("secret.json", "utf8")).toContain("s"); writeFileSync("data.json", "changed"); writeFileSync("new.json", "{}"); });\n',
  });
  gitIn(root, ["init", "-q"]);
  const before = gitStatus(root);
  const [result] = await trace(root, ONE("git.test.ts"));
  expect(result.passed).toBe(true);
  expect(result.files).toContain("secret.json");
  expect(gitStatus(root)).toBe(before);
  expect(readFileSync(join(root, "data.json"), "utf8")).toBe("{}");
  expect(existsSync(join(root, "new.json"))).toBe(false);
});

/** The root's `git status --porcelain`, as one text. */
function gitStatus(root: string): string {
  return Bun.spawnSync(["git", "status", "--porcelain"], { cwd: root }).stdout.toString();
}

test("two lanes trace two files, each with its own result in input order; a red file is not passed, with reason red", async () => {
  const root = fixture({
    "a.test.ts": 'import { test, expect } from "bun:test";\ntest("a", () => expect(1).toBe(1));\n',
    "b.test.ts": 'import { test, expect } from "bun:test";\ntest("b", () => expect(1).toBe(2));\n',
  });
  const results = await trace(root, ["a.test.ts", "b.test.ts"], { lanes: 2 });
  expect(results.map((r) => [r.file, r.passed])).toEqual([
    ["a.test.ts", true],
    ["b.test.ts", false],
  ]);
  expect(results[1].reason).toBe("red");
  expect(results[1].cases).toBe(1);
});

test("a file in a lane does not list the reads of the file that ran before it", async () => {
  const root = fixture({
    "a.json": "{}",
    "b.json": "{}",
    "a.test.ts": 'import { readFileSync } from "node:fs";\nimport { test } from "bun:test";\ntest("a", () => { readFileSync("a.json"); });\n',
    "b.test.ts": 'import { readFileSync } from "node:fs";\nimport { test } from "bun:test";\ntest("b", () => { readFileSync("b.json"); });\n',
  });
  const [a, b] = await trace(root, ["a.test.ts", "b.test.ts"]);
  expect(a.files).toContain("a.json");
  expect(b.files).toContain("b.json");
  expect(b.files).not.toContain("a.json");
});

test("a file that exits before its report is not passed, with reason exit", async () => {
  const root = fixture({ "exit.test.ts": "process.exit(3);\n" });
  const [result] = await trace(root, ONE("exit.test.ts"));
  expect(result.passed).toBe(false);
  expect(result.reason).toBe("exit");
});

test.each([
  ["a watch that cannot be added", { inotify_add_watch: () => -1 }],
])("%s: the run is not passed, with reason broken, though its tests pass", async (_case, inotify) => {
  const root = fixture({
    "ok.test.ts": 'import { test, expect } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n',
  });
  const [result] = await traceFiles({ root, files: ["ok.test.ts"], lanes: 1, boundMs: 60_000, say: () => {}, inotify });
  expect(result.cases).toBe(1);
  expect(result.passed).toBe(false);
  expect(result.reason).toBe("broken");
});

// Each way a run writes in its copy must leave `written` set (reads-watch.ts WRITE_MASK).
const WRITE_WAYS: Array<[string, (out: string) => string]> = [
  ["edits a file", () => 'writeFileSync("data.txt", "2")'],
  ["deletes a file", () => 'unlinkSync("data.txt")'],
  ["renames a file in", (out) => `renameSync(${JSON.stringify(join(out, "in.txt"))}, "in.txt")`],
  ["renames a file out", (out) => `renameSync("data.txt", ${JSON.stringify(join(out, "out.txt"))})`],
  ["chmods a file", () => 'chmodSync("data.txt", 0o755)'],
  ["creates a folder", () => 'mkdirSync("made")'],
];

test.each(WRITE_WAYS)("a run that %s wrote in its copy", async (_way, action) => {
  // The folder outside the fixture and its copy: its absolute path is in the test file's source, and it is removed after.
  const out = mkdtempSync(join(tmpdir(), "audit-out-"));
  try {
    writeFileSync(join(out, "in.txt"), "in");
    const root = fixture({
      "data.txt": "1",
      "write.test.ts": `import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";\nimport { test } from "bun:test";\ntest("write", () => { ${action(out)}; });\n`,
    });
    const [result] = await trace(root, ONE("write.test.ts"), { boundMs: 20_000 });
    expect(result.passed).toBe(true);
    expect(result.written).toBe(true);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// The order of causes in reasonOf, first to last. Each cause alone gives its reason, and two causes together give the
// earlier one, for each adjacent pair (T10).
const CAUSE_ORDER = ["timeout", "broken", "moved", "overflow", "red", "exit"] as const;
const CAUSE_STATE: Record<(typeof CAUSE_ORDER)[number], Partial<RunState>> = {
  timeout: { killed: true },
  broken: { broken: true },
  moved: { moved: true },
  overflow: { overflow: true },
  red: { failures: 1 },
  exit: { code: 3 },
};
const CLEAN: RunState = { killed: false, broken: false, moved: false, overflow: false, failures: 0, code: 0, reported: true };

test.each(CAUSE_ORDER.map((cause) => [cause]))("the cause %s alone gives its own reason", (cause) => {
  expect(reasonOf({ ...CLEAN, ...CAUSE_STATE[cause] })).toBe(cause);
});

test.each(CAUSE_ORDER.slice(0, -1).map((first, i) => [first, CAUSE_ORDER[i + 1]]))("%s and the next cause %s together give the first", (first, second) => {
  expect(reasonOf({ ...CLEAN, ...CAUSE_STATE[first], ...CAUSE_STATE[second] })).toBe(first);
});

test("a run with no cause is passed", () => {
  expect(reasonOf(CLEAN)).toBe(null);
});

test("a run leaves no SIGINT, SIGTERM or SIGHUP listener of its own", async () => {
  const root = fixture({ "ok.test.ts": 'import { test } from "bun:test";\ntest("ok", () => {});\n' });
  const added = listenersAddedSince(process);
  await trace(root, ONE("ok.test.ts"));
  expect(added("SIGINT")).toBe(0);
  expect(added("SIGTERM")).toBe(0);
  expect(added("SIGHUP")).toBe(0);
});

test("a run whose lane throws leaves no SIGINT, SIGTERM or SIGHUP listener of its own", async () => {
  const root = fixture({ "ok.test.ts": 'import { test } from "bun:test";\ntest("ok", () => {});\n' });
  const added = listenersAddedSince(process);
  const failing = traceFiles({ root, files: ONE("ok.test.ts"), lanes: 1, boundMs: 60_000, say: () => { throw new Error("boom"); } });
  await expect(failing).rejects.toThrow("boom");
  expect(added("SIGINT")).toBe(0);
  expect(added("SIGTERM")).toBe(0);
  expect(added("SIGHUP")).toBe(0);
});
