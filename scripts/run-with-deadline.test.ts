// check-reads: .github/scripts/run-with-deadline.sh
// The CI deadline script: its exit codes, the one rerun, the process listing, and what it leaves running.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processGone, until } from "./test-process-waits.ts";

const SCRIPT = join(import.meta.dir, "..", ".github", "scripts", "run-with-deadline.sh");
const SLOT = join(import.meta.dir, "test-fast-slot.ts");
const dir = mkdtempSync(join(tmpdir(), "run-with-deadline-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Scripts the hanging cases run; each appends "run" to COUNT at every attempt and its child's pid to PIDFILE.
// The hung sleep's duration carries this run's pid, so its listing line is this run's alone.
writeFileSync(join(dir, "hang.sh"), `echo run >> "$COUNT"\nsleep 100.${process.pid} >/dev/null 2>&1 &\necho $! >> "$PIDFILE"\nwait\n`);
writeFileSync(join(dir, "hang-once.sh"), 'echo run >> "$COUNT"\nif [ -e "$MARK" ]; then exit 0; fi\ntouch "$MARK"\nsleep 100\n');
writeFileSync(join(dir, "ignore-term.sh"), 'trap "" TERM\necho run >> "$COUNT"\nsleep 100\n');
writeFileSync(join(dir, "slot-child.ts"), `import { runInSlot } from ${JSON.stringify(SLOT)};
const code = await runInSlot(["sh", "-c", 'echo run >> "$COUNT"; echo $$ >> "$PIDFILE"; exec sleep 100'], process.env.LOCK as string, process.env, () => {});
process.exit(code);
`);

let counter = 0;
function freshEnv(): Record<string, string> {
  counter += 1;
  return { COUNT: join(dir, `count-${counter}`), MARK: join(dir, `mark-${counter}`), PIDFILE: join(dir, `pid-${counter}`), LOCK: join(dir, `lock-${counter}`), SLEEPLOG: join(dir, `sleep-${counter}`) };
}

async function run(args: string[], env: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["bash", SCRIPT, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

const attempts = (count: string): number => (existsSync(count) ? readFileSync(count, "utf8").split("\n").filter(Boolean).length : 0);
const warnings = (out: string): string[] => out.split("\n").filter((line) => line.startsWith("::warning::"));
/** Every pid the attempts wrote is dead or a zombie within the bound. */
async function expectGone(pidFile: string, count: number): Promise<void> {
  const pids = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  expect(pids).toHaveLength(count);
  expect(await until(() => pids.every(processGone), 5_000)).toBe(true);
}
// limit: at about 10 % CPU share (one core shared with 9 busy loops, 5 runs) a hanging command writes its first line after
// 100-170 ms (sh) or 420-510 ms (the slot's child behind bun), so 3x the worst is under the 3 s floor; `ps --forest`
// took 109-201 ms there, under PS_LEAD 1 s. The 5 s wait for a killed process to leave is as check-wide-run.test.ts.
const HANG_ENV = { RUN_DEADLINE_PS_LEAD: "1", RUN_DEADLINE_KILL_AFTER: "1" };

// A command that ends before the deadline, or is killed by itself, runs once; no listing and no warning (both go to stdout).
test.each([
  ["exit 0", "exit 0", 0],
  ["exit 1", "exit 1", 1],
  ["kill -9 of the command itself", "kill -9 $$", 137],
])("%s: one attempt, no listing, no warning", async (_name, end, code) => {
  const env = freshEnv();
  const result = await run(["60", "sh", "-c", `echo run >> "$COUNT"; ${end}`], { ...env, RUN_DEADLINE_PS_LEAD: "30" });
  expect(result.code).toBe(code);
  expect(attempts(env.COUNT)).toBe(1);
  expect(result.out).toBe("");
});

test("no command: exit 2 with the usage line", async () => {
  const result = await run(["60"], {});
  expect(result.code).toBe(2);
  expect(result.err).toContain("usage: run-with-deadline.sh <seconds> <command...>");
});

test("the listing's sleep holds none of the caller's pipes", async () => {
  const env = freshEnv();
  const shim = join(dir, "shim");
  mkdirSync(shim);
  // Stands in for the listing's `sleep 30` (60 - PS_LEAD 30) and records where its stdout and stderr point.
  writeFileSync(join(shim, "sleep"), '#!/bin/sh\nif [ "$1" = 30 ]; then\n  out=$(readlink /proc/$$/fd/1); err=$(readlink /proc/$$/fd/2)\n  printf "%s\\n%s\\n" "$out" "$err" > "$SLEEPLOG.tmp"; mv "$SLEEPLOG.tmp" "$SLEEPLOG"\nfi\nexec /bin/sleep "$@"\n', { mode: 0o755 });
  const result = await run(["60", "sh", "-c", 'until [ -s "$SLEEPLOG" ]; do sleep 0.05; done'], { ...env, RUN_DEADLINE_PS_LEAD: "30", PATH: `${shim}:${process.env.PATH}` });
  expect(result.code).toBe(0);
  expect(readFileSync(env.SLEEPLOG, "utf8")).toBe("/dev/null\n/dev/null\n");
});

test("hangs the first time only: exit 0, two attempts, one warning", async () => {
  const env = freshEnv();
  const result = await run(["3", "sh", join(dir, "hang-once.sh")], { ...HANG_ENV, ...env });
  expect(result.code).toBe(0);
  expect(attempts(env.COUNT)).toBe(2);
  expect(warnings(result.out)).toHaveLength(1);
});

test("hangs both times: exit 124, two attempts, two warnings, a listing before each, the grandchild gone for both", async () => {
  const env = freshEnv();
  const result = await run(["3", "sh", join(dir, "hang.sh")], { ...HANG_ENV, ...env });
  expect(result.code).toBe(124);
  expect(attempts(env.COUNT)).toBe(2);
  expect(warnings(result.out)).toHaveLength(2);
  // The hung command's own sleep, matched by its unique duration (the script's command line also names hang.sh).
  const listed = new RegExp(`_ sleep 100\\.${process.pid}$`, "m");
  const parts = result.out.split(/^::warning::.*$/m);
  expect(parts[0]).toMatch(listed);
  expect(parts[1]).toMatch(listed);
  await expectGone(env.PIDFILE, 2);
});

test("ignores TERM: exit 137, two attempts", async () => {
  const env = freshEnv();
  const result = await run(["3", "sh", join(dir, "ignore-term.sh")], { ...HANG_ENV, ...env });
  expect(result.code).toBe(137);
  expect(attempts(env.COUNT)).toBe(2);
});

test("through the slot: the hung Bun command's child is gone and the lock is free", async () => {
  const env = freshEnv();
  const result = await run(["3", "bun", join(dir, "slot-child.ts")], { ...HANG_ENV, ...env });
  expect([124, 137]).toContain(result.code);
  expect(attempts(env.COUNT)).toBe(2);
  await expectGone(env.PIDFILE, 2);
  expect(await Bun.spawn(["flock", "-n", env.LOCK, "true"]).exited).toBe(0);
});
