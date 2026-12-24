import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, readdirSync, rmSync, statSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_MS,
  KEEP_MS,
  PASS_SERVE_MS,
  hasFail,
  markStaleAudit,
  markTime,
  prune,
  readAudit,
  readRuns,
  markedSince,
  removePass,
  reset,
  servable,
  storeDir,
  writeAudit,
  writeFail,
  writeMark,
  writePass,
  writeRun,
  type Audit,
  type RunFile,
  type RunRecord,
} from "./verdict-store.ts";
import { reportLines } from "./verdict-report.ts";

const KEY = "ab12cd34ef56";
const OTHER_KEY = "ab99ff00aa11";
/** A key of another bucket (its first two characters name the folder): `cd`. */
const CD_KEY = "cd11ee22ff33";
/** Root reads and writes anything, so the cases that deny access to a folder skip for root (`mode` cases of this file). */
const IS_ROOT = process.getuid?.() === 0;
/** The base key: the key with no listed folder, under which a mark of the run's red sits. */
const BASE = "ab55ee66dd77";
const AUDIT_ID = "audit-1";
const DAY_MS = 86_400_000;
// The test clock is the real clock one second ahead: a file written by the test is then about 1 s old, and ages are set from this value.
let NOW = 0;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "verdict-store-"));
  NOW = new Date().getTime() + 1000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const passInfo = { file: "a.test.ts", commit: "c1", seconds: 1.5, load: 0.5 };
const passFile = (key: string) => join(dir, "pass", key.slice(0, 2), `${key}.json`);
const failFile = (key: string) => join(dir, "fail", key.slice(0, 2), `${key}.json`);
const markFile = (key: string) => join(dir, "mark", key.slice(0, 2), `${key}.json`);
const auditFile = (id: string) => join(dir, "audit", `${id}.json`);

/** Sets a file's mtime to `ageMs` before NOW (a negative age is a future mtime). */
function setAge(file: string, ageMs: number): void {
  const when = new Date(NOW - ageMs);
  utimesSync(file, when, when);
}

function bytesOf(root: string): number {
  return (readdirSync(root, { recursive: true }) as string[])
    .map((name) => join(root, name))
    .filter((file) => statSync(file).isFile())
    .reduce((sum, file) => sum + statSync(file).size, 0);
}

const audit: Audit = {
  at: NOW,
  file: "a.test.ts",
  passed: true,
  cases: 3,
  skipped: 0,
  files: ["data/a.json"],
  folders: ["data"],
};

test("a pass is served up to PASS_SERVE_MS old, not past it, and not from the future", () => {
  writePass(dir, KEY, passInfo);
  setAge(passFile(KEY), PASS_SERVE_MS - 1000);
  expect(servable(dir, KEY, NOW, BASE)).toEqual(passInfo);
  setAge(passFile(KEY), PASS_SERVE_MS + 1000);
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  setAge(passFile(KEY), -1000);
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
});

test("an audit is read up to AUDIT_MS old, not past it, and not from the future", () => {
  writeAudit(dir, AUDIT_ID, audit);
  setAge(auditFile(AUDIT_ID), AUDIT_MS - 1000);
  expect(readAudit(dir, AUDIT_ID, NOW)).toEqual(audit);
  setAge(auditFile(AUDIT_ID), AUDIT_MS + 1000);
  expect(readAudit(dir, AUDIT_ID, NOW)).toBeNull();
  setAge(auditFile(AUDIT_ID), -1000);
  expect(readAudit(dir, AUDIT_ID, NOW)).toBeNull();
});

test("a fail beats a pass in both write orders", () => {
  writePass(dir, KEY, passInfo);
  writeFail(dir, KEY, { file: "a.test.ts", commit: "c2", load: 1 });
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  expect(existsSync(passFile(KEY))).toBe(false);
  writePass(dir, KEY, passInfo);
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  writeFail(dir, OTHER_KEY, { file: "b.test.ts", commit: "c2", load: 1 });
  writePass(dir, OTHER_KEY, passInfo);
  expect(servable(dir, OTHER_KEY, NOW, BASE)).toBeNull();
});

test("a fail beats a pass when both files exist, before and after prune by age or size", () => {
  writePass(dir, KEY, passInfo);
  mkdirSync(join(dir, "fail", KEY.slice(0, 2)), { recursive: true });
  writeFileSync(failFile(KEY), JSON.stringify({ file: "a.test.ts", commit: "c2", load: 1 }));
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  setAge(failFile(KEY), KEEP_MS + 1000);
  prune(dir, NOW);
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  prune(dir, NOW, 1);
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  expect(existsSync(failFile(KEY))).toBe(true);
});

test("prune drops entries older than KEEP_MS and keeps the younger ones", () => {
  writePass(dir, KEY, passInfo);
  writePass(dir, OTHER_KEY, passInfo);
  setAge(passFile(KEY), KEEP_MS - 1000);
  setAge(passFile(OTHER_KEY), KEEP_MS + 1000);
  prune(dir, NOW);
  expect(existsSync(passFile(KEY))).toBe(true);
  expect(existsSync(passFile(OTHER_KEY))).toBe(false);
});

/** Writes three run records a minute apart; their names hold the `at` value. */
function threeRuns(): void {
  for (let i = 0; i < 3; i++) {
    writeRun(dir, runOf(NOW - (3 - i) * 60_000, "c1", [fileOf("a.test.ts")]));
  }
}

test("total size exactly maxBytes keeps every run, one byte less drops the oldest", () => {
  threeRuns();
  const total = bytesOf(dir);
  prune(dir, NOW, total);
  expect(readRuns(dir).length).toBe(3);
  prune(dir, NOW, total - 1);
  const left = readRuns(dir);
  expect(left.length).toBe(2);
  expect(left[0].at).toBe(NOW - 2 * 60_000);
});

test("over the size, run records go before passes, and the oldest pass first", () => {
  threeRuns();
  writePass(dir, KEY, passInfo);
  writePass(dir, OTHER_KEY, passInfo);
  setAge(passFile(KEY), 2 * DAY_MS);
  prune(dir, NOW, bytesOf(dir) - 1);
  expect(readRuns(dir).length).toBe(2);
  expect(existsSync(passFile(KEY))).toBe(true);
  reset(dir);
  prune(dir, NOW, bytesOf(dir) - 1);
  expect(existsSync(passFile(KEY))).toBe(false);
  expect(existsSync(passFile(OTHER_KEY))).toBe(true);
});

test("entries past KEEP_MS go before any pass is dropped for size", () => {
  writeAudit(dir, AUDIT_ID, audit);
  setAge(auditFile(AUDIT_ID), KEEP_MS + 1000);
  writePass(dir, KEY, passInfo);
  prune(dir, NOW, bytesOf(dir) - 1);
  expect(existsSync(passFile(KEY))).toBe(true);
});

test("truncated JSON reads as no entry and throws nothing", () => {
  writePass(dir, KEY, passInfo);
  writeFileSync(passFile(KEY), '{"file":');
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  writeAudit(dir, AUDIT_ID, audit);
  writeFileSync(auditFile(AUDIT_ID), "[");
  expect(readAudit(dir, AUDIT_ID, NOW)).toBeNull();
  mkdirSync(join(dir, "runs"), { recursive: true });
  writeFileSync(join(dir, "runs", "1-1.json"), "{");
  expect(readRuns(dir)).toEqual([]);
});

test("a missing store folder reads as no entry", () => {
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  expect(readRuns(dir)).toEqual([]);
  expect(readAudit(dir, AUDIT_ID, NOW)).toBeNull();
});

test("two processes writing one key 50 times leave one valid pass and no temp file", async () => {
  const script = join(dir, "writer.ts");
  const storePath = join(import.meta.dir, "verdict-store.ts");
  writeFileSync(
    script,
    `import { writePass } from ${JSON.stringify(storePath)};
const [dir, key, tag] = process.argv.slice(2);
for (let i = 0; i < 50; i++) writePass(dir, key, { file: tag, commit: "c", seconds: i, load: 0 });
`,
  );
  const runs = [1, 2].map((n) =>
    Bun.spawn([process.execPath, script, dir, KEY, `w${n}`], { stdout: "pipe", stderr: "pipe" }),
  );
  const codes = await Promise.all(runs.map((run) => run.exited));
  expect(codes).toEqual([0, 0]);
  // The age is set from NOW, not from the writers' run time: a slow spawn must not make the pass look future-dated.
  setAge(passFile(KEY), 1000);
  expect(servable(dir, KEY, NOW, BASE)).toEqual(expect.objectContaining({ seconds: 49 }));
  const leftovers = (readdirSync(join(dir, "pass", KEY.slice(0, 2))) as string[]).filter((name) => name.endsWith(".tmp"));
  expect(leftovers).toEqual([]);
});

test("storeDir takes the variable, else the cache folder under home", () => {
  expect(storeDir({ MINE_AI_VERDICT_STORE: "/x/store" }, "/home/u")).toBe("/x/store");
  expect(storeDir({}, "/home/u")).toBe(join("/home/u", ".cache", "mine-ai", "verdicts"));
});

test("reset removes the run records and keeps passes", () => {
  threeRuns();
  writePass(dir, KEY, passInfo);
  setAge(passFile(KEY), 1000);
  reset(dir);
  expect(readRuns(dir)).toEqual([]);
  expect(servable(dir, KEY, NOW, BASE)).not.toBeNull();
});

function fileOf(name: string, over: Partial<RunFile> = {}): RunFile {
  return {
    file: name,
    key: KEY,
    wouldSkip: false,
    passCommit: null,
    ran: true,
    red: false,
    seconds: 1,
    why: "ran",
    parts: null,
    ...over,
  };
}

function runOf(at: number, commit: string, files: RunFile[], over: Partial<RunRecord> = {}): RunRecord {
  return { at, commit, mode: "shadow", format: "f1", loadStart: 1, loadEnd: 1, cores: 24, files, ...over };
}

/**
 * Thirty shadow runs over ten commits, each with 200 would-skips. The pass comes from another commit ("p0"),
 * or from the run's own commit when `samePass` is set.
 */
function fullHistory(overFile: Partial<RunFile> = {}, samePass = false): void {
  for (let i = 0; i < 30; i++) {
    const commit = `c${i % 10}`;
    const files = Array.from({ length: 200 }, (_, n) =>
      fileOf(`t${n}.test.ts`, { wouldSkip: true, passCommit: samePass ? commit : "p0", why: "pass", ...overFile }),
    );
    writeRun(dir, runOf(NOW - (30 - i) * 60_000, commit, files));
  }
}

/** The audit line of a report (its detail lines come after it). */
function auditLine(lines: string[]): string | undefined {
  return lines.find((line) => line.startsWith("audit --stale"));
}

test("report: every condition met on a full history with a fresh audit", () => {
  fullHistory();
  markStaleAudit(dir, NOW);
  const lines = reportLines(dir, "f1", NOW);
  expect(lines.filter((line) => line.endsWith("NOT met"))).toEqual([]);
  expect(lines.filter((line) => line.endsWith(": met")).length).toBe(6);
});

test("report: each condition shows NOT met when short", () => {
  writeRun(dir, runOf(NOW - 60_000, "c1", [fileOf("a.test.ts")]));
  const lines = reportLines(dir, "f1", NOW);
  expect(lines).toContain("shadow runs: 1 (at least 30): NOT met");
  expect(lines).toContain("commits: 1 (at least 10): NOT met");
  expect(lines).toContain("would-skip file runs: 0 (at least 5000): NOT met");
  expect(lines).toContain("would-skip red: 0 (0 allowed): met");
  expect(lines).toContain("would-skip unknown: 0 (0 allowed): met");
  expect(auditLine(lines)).toBe("audit --stale within 7 days: NOT met");
});

test("report: a would-skip red and an unknown are named as file and commit", () => {
  fullHistory();
  writeRun(dir, runOf(NOW, "c4", [fileOf("r.test.ts", { wouldSkip: true, passCommit: "p0", red: true })]));
  writeRun(dir, runOf(NOW + 1, "c5", [fileOf("u.test.ts", { wouldSkip: true, passCommit: "p0", red: "unknown" })]));
  markStaleAudit(dir, NOW);
  const lines = reportLines(dir, "f1", NOW + 1);
  expect(lines).toContain("would-skip red: 1 (0 allowed): NOT met");
  expect(lines).toContain("  red would-skip: r.test.ts c4");
  expect(lines).toContain("would-skip unknown: 1 (0 allowed): NOT met");
  expect(lines).toContain("  unknown would-skip: u.test.ts c5");
});

test("report: a pass from the same commit is not a would-skip", () => {
  fullHistory({}, true);
  markStaleAudit(dir, NOW);
  expect(reportLines(dir, "f1", NOW)).toContain("would-skip file runs: 0 (at least 5000): NOT met");
});

test("report: audit line is met only for a stale run within 7 days", () => {
  fullHistory();
  markStaleAudit(dir, NOW - AUDIT_MS - 1000);
  expect(auditLine(reportLines(dir, "f1", NOW))).toBe("audit --stale within 7 days: NOT met");
  markStaleAudit(dir, NOW - AUDIT_MS + 1000);
  expect(auditLine(reportLines(dir, "f1", NOW))).toBe("audit --stale within 7 days: met");
});

test("report: runs above the cores or with no stored load are apart, not counted", () => {
  writeRun(dir, runOf(NOW - 3000, "c1", [fileOf("hi.test.ts", { red: true })], { loadEnd: 25 }));
  writeRun(dir, runOf(NOW - 2000, "c1", [fileOf("n.test.ts")], { loadStart: Number.NaN }));
  const lines = reportLines(dir, "f1", NOW);
  expect(lines).toContain("runs above cores (not counted): 1");
  expect(lines).toContain("above cores red: hi.test.ts c1");
  expect(lines).toContain("shadow runs: 0 (at least 30): NOT met");
});

test("report: each stored value of the counted runs is counted, the runs not counted are left out", () => {
  writeRun(dir, runOf(NOW - 4000, "c1", [fileOf("a.test.ts", { stored: "stored" }), fileOf("b.test.ts", { stored: "red" })]));
  writeRun(dir, runOf(NOW - 3000, "c2", [fileOf("a.test.ts", { stored: "stored" })]));
  writeRun(dir, runOf(NOW - 2000, "c3", [fileOf("c.test.ts", { stored: "no verdict" })], { loadEnd: 25 }));
  writeRun(dir, runOf(NOW - 1000, "c4", [fileOf("d.test.ts", { stored: "no verdict" })], { loadStart: Number.NaN }));
  writeRun(dir, runOf(NOW - 500, "c5", [fileOf("f.test.ts")]));
  const lines = reportLines(dir, "f1", NOW);
  expect(lines).toContain("stored stored: 2");
  expect(lines).toContain("stored red: 1");
  expect(lines.filter((line) => line.startsWith("stored "))).toEqual(["stored stored: 2", "stored red: 1"]);
  expect(lines.filter((line) => line.startsWith("stored no verdict"))).toEqual([]);
});

test("report: a changed part is named per part with its files", () => {
  writeRun(dir, runOf(NOW - 2000, "c1", [fileOf("p.test.ts", { parts: { data: "1", env: "x" } })]));
  writeRun(dir, runOf(NOW - 1000, "c1", [fileOf("p.test.ts", { parts: { data: "2", env: "x" } })]));
  expect(reportLines(dir, "f1", NOW)).toContain("part data changed: 1 (p.test.ts)");
});

test("report: a record of another format is not counted", () => {
  writeRun(dir, runOf(NOW - 1000, "c1", [fileOf("a.test.ts")], { format: "other" }));
  expect(reportLines(dir, "f1", NOW)).toContain("shadow runs: 0 (at least 30): NOT met");
});

test("report: load equal to the cores counts, above at the start does not", () => {
  writeRun(dir, runOf(NOW - 2000, "c1", [fileOf("a.test.ts")], { loadStart: 24, loadEnd: 24 }));
  writeRun(dir, runOf(NOW - 1000, "c1", [fileOf("a.test.ts")], { loadStart: 24.01 }));
  const lines = reportLines(dir, "f1", NOW);
  expect(lines).toContain("shadow runs: 1 (at least 30): NOT met");
  expect(lines).toContain("runs above cores (not counted): 1");
});

test("report: a skip-mode run and a future stale audit do not count", () => {
  writeRun(dir, runOf(NOW - 1000, "c1", [fileOf("a.test.ts", { wouldSkip: true, passCommit: "p0" })], { mode: "skip" }));
  markStaleAudit(dir, NOW + 1000);
  const lines = reportLines(dir, "f1", NOW);
  expect(lines).toContain("shadow runs: 0 (at least 30): NOT met");
  expect(lines).toContain("would-skip file runs: 0 (at least 5000): NOT met");
  expect(auditLine(lines)).toBe("audit --stale within 7 days: NOT met");
});

test("report: 4999 would-skips are not enough, 5000 are", () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => fileOf(`t${i}`, { wouldSkip: true, passCommit: "p0" }));
  writeRun(dir, runOf(NOW - 2000, "c1", files(4999)));
  expect(reportLines(dir, "f1", NOW)).toContain("would-skip file runs: 4999 (at least 5000): NOT met");
  writeRun(dir, runOf(NOW - 1000, "c1", files(1)));
  expect(reportLines(dir, "f1", NOW)).toContain("would-skip file runs: 5000 (at least 5000): met");
});

/** Writes a mark of `BASE` and a pass of `key`, the mark `markAge` ms old and the pass `passAge` ms old. */
function markAndPass(markAge: number, passAge: number, key: string = KEY): void {
  writeMark(dir, BASE, { file: "a.test.ts", commit: "c2", load: 1 });
  writePass(dir, key, passInfo);
  setAge(markFile(BASE), markAge);
  setAge(passFile(key), passAge);
}

test("a pass older than its base's mark, or of the same age, is not served", () => {
  markAndPass(5000, 6000);
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  markAndPass(5000, 5000);
  expect(servable(dir, KEY, NOW, BASE)).toBeNull();
});

test("a pass 1 s newer than its base's mark is served", () => {
  markAndPass(5000, 4000);
  expect(servable(dir, KEY, NOW, BASE)).toEqual(passInfo);
});

test("a mark of another base changes nothing", () => {
  writeMark(dir, OTHER_KEY, { file: "a.test.ts", commit: "c2", load: 1 });
  writePass(dir, KEY, passInfo);
  setAge(markFile(OTHER_KEY), 5000);
  setAge(passFile(KEY), 6000);
  expect(servable(dir, KEY, NOW, BASE)).toEqual(passInfo);
  expect(markedSince(dir, KEY, BASE)).toBe(false);
});

test("markedSince is true for a pass older than the mark and for no pass, false for a newer pass and for no mark", () => {
  markAndPass(5000, 6000);
  expect(markedSince(dir, KEY, BASE)).toBe(true);
  setAge(passFile(KEY), 4000);
  expect(markedSince(dir, KEY, BASE)).toBe(false);
  rmSync(passFile(KEY));
  expect(markedSince(dir, KEY, BASE)).toBe(true);
  rmSync(markFile(BASE));
  expect(markedSince(dir, KEY, BASE)).toBe(false);
});

test("report: a marked file is counted as stored marked, with its why", () => {
  writeRun(dir, runOf(NOW - 1000, "c1", [fileOf("a.test.ts", { stored: "marked", why: "marked by a red, no pass since" })]));
  const lines = reportLines(dir, "f1", NOW);
  expect(lines).toContain("stored marked: 1");
  expect(lines).toContain("why marked by a red, no pass since: 1");
});

test("a mark older than KEEP_MS is pruned, a younger one is kept (also when the size limit is 0)", () => {
  writeMark(dir, BASE, { file: "a.test.ts", commit: "c2", load: 1 });
  setAge(markFile(BASE), KEEP_MS - 1000);
  prune(dir, NOW);
  expect(existsSync(markFile(BASE))).toBe(true);
  prune(dir, NOW, 0);
  expect(existsSync(markFile(BASE))).toBe(true);
  setAge(markFile(BASE), KEEP_MS + 1000);
  prune(dir, NOW);
  expect(existsSync(markFile(BASE))).toBe(false);
});

test("reset keeps the marks", () => {
  threeRuns();
  writeMark(dir, BASE, { file: "a.test.ts", commit: "c2", load: 1 });
  reset(dir);
  expect(existsSync(markFile(BASE))).toBe(true);
});

/** Sets the mode of `folder`, runs `body`, then puts the mode back to 755 (the folders must be deletable after the test). */
function withMode(folder: string, mode: number, body: () => void): void {
  chmodSync(folder, mode);
  try {
    body();
  } finally {
    chmodSync(folder, 0o755);
  }
}

test.skipIf(IS_ROOT)("a pass that cannot be removed throws its error", () => {
  writePass(dir, KEY, passInfo);
  withMode(join(dir, "pass", KEY.slice(0, 2)), 0o555, () => {
    expect(() => removePass(dir, KEY)).toThrow(/EACCES/);
  });
});

test("removing a missing pass throws nothing, nor does a regular file where its folder should be", () => {
  expect(() => removePass(dir, KEY)).not.toThrow();
  writeFileSync(join(dir, "pass"), "not a folder");
  expect(() => removePass(dir, KEY)).not.toThrow();
});

test.skipIf(IS_ROOT)("a fail is written and its error thrown when the pass beside it cannot be removed", () => {
  writePass(dir, KEY, passInfo);
  withMode(join(dir, "pass", KEY.slice(0, 2)), 0o555, () => {
    expect(() => writeFail(dir, KEY, { file: "a.test.ts", commit: "c2", load: 1 })).toThrow(/EACCES/);
    expect(hasFail(dir, KEY)).toBe(true);
  });
});

test.skipIf(IS_ROOT)("prune drops the old pass it can remove and throws nothing for the one in a read-only folder", () => {
  writePass(dir, KEY, passInfo);
  writePass(dir, CD_KEY, passInfo);
  setAge(passFile(KEY), KEEP_MS + 1000);
  setAge(passFile(CD_KEY), KEEP_MS + 1000);
  withMode(join(dir, "pass", KEY.slice(0, 2)), 0o555, () => {
    expect(() => prune(dir, NOW)).not.toThrow();
    expect(existsSync(passFile(CD_KEY))).toBe(false);
    expect(existsSync(passFile(KEY))).toBe(true);
    expect(() => prune(dir, NOW, 0)).not.toThrow();
    expect(existsSync(passFile(KEY))).toBe(true);
  });
});

test.skipIf(IS_ROOT)("a pass is not written while the fail of its key cannot be read", () => {
  mkdirSync(join(dir, "fail", KEY.slice(0, 2)), { recursive: true });
  withMode(join(dir, "fail", KEY.slice(0, 2)), 0o000, () => {
    writePass(dir, KEY, passInfo);
    expect(existsSync(passFile(KEY))).toBe(false);
  });
});

test.skipIf(IS_ROOT)("a pass is not served when a fail of its key beside it cannot be read", () => {
  writePass(dir, KEY, passInfo);
  mkdirSync(join(dir, "fail", KEY.slice(0, 2)), { recursive: true });
  writeFileSync(failFile(KEY), JSON.stringify({ file: "a.test.ts", commit: "c2", load: 1 }));
  withMode(join(dir, "fail", KEY.slice(0, 2)), 0o000, () => {
    expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  });
});

test.skipIf(IS_ROOT)("a mark that cannot be read is a mark later than every pass", () => {
  writePass(dir, KEY, passInfo);
  writeMark(dir, BASE, { file: "a.test.ts", commit: "c2", load: 1 });
  withMode(join(dir, "mark", BASE.slice(0, 2)), 0o000, () => {
    expect(markTime(dir, BASE)).toBe(Infinity);
    expect(servable(dir, KEY, NOW, BASE)).toBeNull();
  });
});
