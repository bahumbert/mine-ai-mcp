import { afterEach, expect, test } from "bun:test";
import { readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { A, auditAll, B, FIXTURE, fixture, removeFixtures, runOnce, shadowLine, touchFolderDuring, untilClockPasses } from "./test-support/test-fast-cli-fixture.ts";
import { readRuns, writeAudit, writeMark } from "./verdict-store.ts";
import { verdictHooks } from "./test-fast-cli.ts";
import { auditId } from "./verdict-audit-id.ts";
import { treeInputs } from "./verdict-tree.ts";

// A red or refused run cannot be served later: the fail of its inputs is stored under the key of the audit and under
// the base key (the same inputs with no listed folder), so the next run refuses the file whatever folders its audit lists.

afterEach(removeFixtures);

const DAY_MS = 86_400_000;

/** Sets the mtime of every audit `days` back: past the 7 days an audit serves. */
function ageAudits(dir: string, days: number): void {
  const when = new Date(new Date().getTime() - days * DAY_MS);
  for (const name of readdirSync(join(dir, "audit"))) utimesSync(join(dir, "audit", name), when, when);
}

function removeAudits(dir: string): void {
  rmSync(join(dir, "audit"), { recursive: true, force: true });
}

const RED_A = (file: string) => (file === A ? { cases: [{ failed: true }] } : {});

test.each([
  ["aged past its 7 days", (dir: string) => ageAudits(dir, 8), []],
  ["removed", removeAudits, []],
  ["aged past its 7 days, with folders src", (dir: string) => ageAudits(dir, 8), ["src"]],
  ["removed, with folders src", removeAudits, ["src"]],
] as const)("A is red while its audit is %s: a green run after it does not serve A", async (_name, lose, folders) => {
  const { root, dir } = fixture();
  auditAll(root, dir, [A, B], { folders: [...folders] });
  await runOnce(root, { dir });
  lose(dir);
  // B has its own shard: a red shard with B's passed case in it would mark B (a red with no failed case).
  const red = await runOnce(root, { dir, shards: 2, outcome: RED_A });
  expect(red.code).toBe(1);
  auditAll(root, dir, [A, B], { folders: [...folders] });
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test("a red run with no audit refuses its file after the audits are written, so a green run stores no pass for it", async () => {
  const { root, dir } = fixture();
  const red = await runOnce(root, { dir, outcome: RED_A });
  expect(red.code).toBe(1);
  auditAll(root, dir);
  await runOnce(root, { dir });
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test("an audit that opened a file outside its key stores no pass, so the clean audit written after it does not serve A", async () => {
  const { root, dir } = fixture();
  const tree = treeInputs(root);
  writeAudit(dir, auditId(tree, "src/a.test.ts", {}), {
    at: 0,
    file: "src/a.test.ts",
    passed: true,
    cases: 1,
    skipped: 0,
    files: ["src/a.test.ts", "src/elsewhere.txt"],
    folders: [],
  });
  auditAll(root, dir, [B]);
  await runOnce(root, { dir });
  auditAll(root, dir);
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test.each([[[] as string[]], [["src"]]])(
  "a shard with no report stores no pass for its file (audit folders %j), so the next run does not serve it",
  async (folders) => {
    const { root, dir } = fixture();
    auditAll(root, dir, [A, B], { folders });
    await runOnce(root, { dir });
    const crashed = await runOnce(root, {
      dir,
      shards: 2,
      outcome: (file) => (file === A ? { report: false, exit: 1 } : {}),
    });
    expect(crashed.code).toBe(1);
    const third = await runOnce(root, { dir });
    expect(third.lines).toContain(shadowLine(1));
  },
);

test("a shard that exits 1 with no case of a file stores a fail for that file, so the next run does not serve it", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir });
  removeAudits(dir);
  // A's file fails outside any test (no case of its own); B's passed case is in the same report.
  const broken = await runOnce(root, {
    dir,
    outcome: (file) => (file === A ? { cases: [], exit: 1 } : {}),
  });
  expect(broken.code).toBe(1);
  const record = readRuns(dir).at(-1)!;
  expect(record.files.find((entry) => entry.file === A)!.stored).toBe("red");
  // No case of A failed: its fail is kept, but the record does not claim a failed test (red stays unknown).
  expect(record.files.find((entry) => entry.file === A)!.red).toBe("unknown");
  expect(record.files.find((entry) => entry.file === B)!.stored).toBe("marked");
  auditAll(root, dir);
  // B's passed case shares the broken shard, so B is marked too: no file is served.
  const third = await runOnce(root, { dir });
  expect(third.lines).toContain(shadowLine(0));
});

test("a listed folder that changes during the run stores no pass: the next run serves one file, not two", async () => {
  const { root, dir } = fixture({ ...FIXTURE, "src/data/one.txt": "1\n" });
  auditAll(root, dir, [A], { folders: ["src/data"] });
  auditAll(root, dir, [B]);
  const folder = join(root, "src/data");
  const first = await runOnce(root, { dir, outcome: (file) => (file === A ? { during: touchFolderDuring(folder) } : {}) });
  expect(first.code).toBe(0);
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test("control: a listed folder that does not change during the run stores both passes, and the next run serves both", async () => {
  const { root, dir } = fixture({ ...FIXTURE, "src/data/one.txt": "1\n" });
  auditAll(root, dir, [A], { folders: ["src/data"] });
  auditAll(root, dir, [B]);
  await runOnce(root, { dir });
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(2));
});

test("a listed folder missing from the checkout stores no pass: the record says it changed, and the next run serves one file, not two", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir, [A], { folders: ["src/gone"] });
  auditAll(root, dir, [B]);
  await runOnce(root, { dir });
  expect(readRuns(dir).at(-1)!.files.find((entry) => entry.file === A)!.stored).toBe("a listed folder changed during the run: src/gone");
  const second = await runOnce(root, { dir });
  expect(second.lines).toContain(shadowLine(1));
});

test("a first run in a checkout with no .tmp folder stores its passes although the root is listed", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir, undefined, { folders: ["."] });
  const clock = join(dirname(dir), "clock");
  // load() is read right after the run's start: wait there until the file clock has passed it, so a later root entry is seen.
  const load = (): number => {
    const at = performance.timeOrigin + performance.now();
    untilClockPasses(
      "file",
      () => writeFileSync(clock, ""),
      () => statSync(clock).ctimeMs,
      at,
    );
    return 0;
  };
  await runOnce(root, { dir, load });
  expect((await runOnce(root, { dir })).lines).toContain(shadowLine(2));
});

test("a shard that exits 1 with a failed case of one file and a passed case of the other marks the passed file, and its next clean run stores a fresh pass", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir });
  const red = await runOnce(root, { dir, outcome: RED_A });
  expect(red.code).toBe(1);
  const marked = readRuns(dir).at(-1)!.files.find((entry) => entry.file === B)!;
  expect(marked.red).toBe("unknown");
  expect(marked.stored).toBe("marked");
  const third = await runOnce(root, { dir });
  expect(third.lines).toContain(shadowLine(0));
  expect(readRuns(dir).at(-1)!.files.find((entry) => entry.file === B)!.why).toBe("marked by a red, no pass since");
  const fourth = await runOnce(root, { dir });
  expect(fourth.lines).toContain(shadowLine(1));
});

/** Another run's mark of B's inputs; returns the mark's file, whose mtime is its date. */
function markOfB(dir: string, base: string): string {
  writeMark(dir, base, { file: "src/b.test.ts", commit: "other", load: 1 });
  return join(dir, "mark", base.slice(0, 2), `${base}.json`);
}

/** The `during` of another run of B's inputs that ends red outside a case: its mark, not before this run's start. */
function markDuring(dir: string, base: string): (startAt: number) => void {
  return (startAt) => {
    const file = markOfB(dir, base);
    // The file clock is coarse, so the mark is written again until its mtime has passed the run's start.
    untilClockPasses(
      "mark",
      () => {
        markOfB(dir, base);
      },
      () => statSync(file).mtimeMs,
      startAt,
    );
  };
}

// The boundary of "not before the run's start": the run's start and the mark's mtime are set to the millisecond.
test.each([
  ["at the run's start", "marked by a red during the run", 0],
  ["1 ms before the run's start", "stored", -1],
] as const)("a mark dated %s: B's passed file is recorded as \"%s\"", async (_name, stored, offset) => {
  const { root, dir } = fixture();
  auditAll(root, dir, [B]);
  await runOnce(root, { dir });
  // With no listed folder the key is the base key.
  const base = readRuns(dir)[0]!.files.find((entry) => entry.file === B)!.key!;
  // The next whole second: a time `utimesSync` sets exactly, and later than the audit, which must not be from the future.
  const startAt = (Math.floor(new Date().getTime() / 1000) + 1) * 1000;
  const hooks = verdictHooks({ root, env: {}, mode: "shadow", dir, now: () => startAt, load: () => 1, cores: 4, modules: () => ({ ok: true, line: "ok" }) });
  hooks.before([B], [], false);
  const date = new Date(startAt + offset);
  utimesSync(markOfB(dir, base), date, date);
  const passed = { file: B, name: "works", time: 0.5, failed: false, skipped: false };
  const report = { tests: 1, failures: 0, skipped: 0, cases: [passed] };
  hooks.after([{ exit: 0, given: 1, report, logFile: "", logTail: "", files: [B] }]);
  expect(readRuns(dir).at(-1)!.files[0]!.stored).toBe(stored);
});

test("a mark written under B's base key during the run stores no pass for B, whose next clean run stores one", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir });
  // With no listed folder the key is the base key. From here the audits list `src`, so the pass is under another key.
  const base = readRuns(dir)[0]!.files.find((entry) => entry.file === B)!.key!;
  auditAll(root, dir, [A, B], { folders: ["src"] });
  await runOnce(root, { dir, outcome: (file) => (file === B ? { during: markDuring(dir, base) } : {}) });
  const refused = readRuns(dir).at(-1)!.files.find((entry) => entry.file === B)!;
  expect([refused.red, refused.stored]).toEqual([false, "marked by a red during the run"]);
  expect((await runOnce(root, { dir })).lines).toContain(shadowLine(1));
  // The control: a mark older than a run's start keeps no pass out.
  expect((await runOnce(root, { dir })).lines).toContain(shadowLine(2));
});

// The audits of this pair list `src`, so A's pass is under a key the run cannot know while its audits are gone: the mark
// under the base key must cover it.
test.each([
  ["exits 1 with its case passed", { exit: 1 }],
  ["ends with no report", { report: false }],
] as const)("A's shard %s while no audit is fresh: the next run serves B and not A", async (_name, outcome) => {
  const { root, dir } = fixture();
  auditAll(root, dir, [A, B], { folders: ["src"] });
  await runOnce(root, { dir });
  removeAudits(dir);
  const broken = await runOnce(root, { dir, shards: 2, outcome: (file) => (file === A ? { ...outcome } : {}) });
  expect(broken.code).toBe(1);
  auditAll(root, dir, [A, B], { folders: ["src"] });
  const next = await runOnce(root, { dir });
  expect(next.lines).toContain(shadowLine(1));
});

// The tree after the shards cannot be read (a file of mode 000 appears during A's shard): A's fail or mark is written
// before the tree is read, so the next run refuses A, and the store says it is off. uid 0 reads a mode 000 file.
const ROOT_USER = process.getuid?.() === 0;
const OFF_LINE = (line: string) => line.startsWith("test:fast: verdict store: off (") && line.includes("EACCES");

/** An outcome's `during`: a file of mode 000 in the checkout, which no tree read after the shards can take. */
function addUnreadable(file: string): () => void {
  return () => writeFileSync(file, "", { mode: 0o000 });
}

test.skipIf(ROOT_USER).each([
  ["exits 1 with its case passed", { exit: 1 }],
  ["ends with no report", { report: false }],
] as const)("A's shard %s and the tree is unreadable after it: A's red is stored, the store says it is off, and the next run serves B and not A", async (_name, outcome) => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir });
  const unreadable = join(root, "src/z.ts");
  const broken = await runOnce(root, {
    dir,
    shards: 2,
    outcome: (file) => (file === A ? { ...outcome, during: addUnreadable(unreadable) } : {}),
  });
  rmSync(unreadable, { force: true });
  expect(broken.lines.some(OFF_LINE)).toBe(true);
  expect(readRuns(dir).at(-1)!.files.find((entry) => entry.file === A)!.red).toBe("unknown");
  const next = await runOnce(root, { dir });
  expect(next.lines).toContain(shadowLine(1));
});

test("a pass folder that is a regular file and B passes: A's red is recorded, B says the store failed, and the record lists each file once", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir });
  rmSync(join(dir, "pass"), { recursive: true, force: true });
  writeFileSync(join(dir, "pass"), "not a folder");
  const broken = await runOnce(root, { dir, shards: 2, outcome: (file) => (file === A ? { cases: [{ failed: true }] } : {}) });
  expect(broken.lines.some((line) => line.startsWith("test:fast: verdict store: off ("))).toBe(true);
  // B's pass is written after A is recorded: the record keeps one entry per file.
  expect(readRuns(dir).at(-1)!.files.map((entry) => [entry.file, entry.red, entry.stored])).toEqual([
    [A, true, "red"],
    [B, false, "store failed"],
  ]);
});

// A's fail cannot be written; B's file is judged all the same: a passed B says the store failed, a marked B keeps its mark.
test.each([
  ["passes", {}, false, "store failed", 1],
  ["exits 1 with its case passed", { exit: 1 }, "unknown", "marked", 0],
] as const)("a fail folder that is a regular file and B %s: A's red run says the store is off, and the next run does not serve A", async (_name, outcome, red, stored, skips) => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir });
  rmSync(join(dir, "fail"), { recursive: true, force: true });
  writeFileSync(join(dir, "fail"), "not a folder");
  const broken = await runOnce(root, { dir, shards: 2, outcome: (file) => (file === A ? { cases: [{ failed: true }] } : { ...outcome }) });
  expect(broken.lines.some((line) => line.startsWith("test:fast: verdict store: off ("))).toBe(true);
  // The run's record after the failed write.
  expect(readRuns(dir).at(-1)!.files.map((entry) => [entry.file, entry.red, entry.stored])).toEqual([
    [A, true, "store failed"],
    [B, red, stored],
  ]);
  rmSync(join(dir, "fail"), { force: true });
  const next = await runOnce(root, { dir });
  expect(next.lines).toContain(shadowLine(skips));
});

test.skipIf(ROOT_USER)("the tree is unreadable after the shards: the record keeps A's red and B's mark, C, which passed, says the store failed, and the next run serves C alone", async () => {
  const C = "./src/c.test.ts";
  const { root, dir } = fixture({ ...FIXTURE, "src/c.test.ts": FIXTURE["src/b.test.ts"]! });
  auditAll(root, dir, [A, B, C]);
  await runOnce(root, { dir });
  const unreadable = join(root, "src/z.ts");
  const broken = await runOnce(root, {
    dir,
    shards: 3,
    loads: [2, 3],
    outcome: (file) => (file === A ? { cases: [{ failed: true }], during: addUnreadable(unreadable) } : file === B ? { exit: 1 } : {}),
  });
  rmSync(unreadable, { force: true });
  expect(broken.lines.some(OFF_LINE)).toBe(true);
  const record = readRuns(dir).at(-1)!;
  expect(record.files.map((entry) => [entry.file, entry.red, entry.stored])).toEqual([
    [A, true, "red"],
    [B, "unknown", "marked"],
    [C, false, "store failed"],
  ]);
  // The record counts for the gate: the format of the run's first tree, and no load read after the failure.
  expect([record.format, record.loadStart, record.loadEnd]).toEqual([readRuns(dir)[0]!.format, 2, 2]);
  const next = await runOnce(root, { dir });
  expect(next.lines).toContain("test:fast: verdict store: shadow, would skip 1 of 3 files (ran all)");
});

test.skipIf(ROOT_USER)("the tree is unreadable and the record cannot be written: the off line names the first error, and A's fail and B's mark are stored", async () => {
  const { root, dir } = fixture();
  auditAll(root, dir);
  await runOnce(root, { dir });
  rmSync(join(dir, "runs"), { recursive: true, force: true });
  writeFileSync(join(dir, "runs"), "not a folder");
  const unreadable = join(root, "src/z.ts");
  const broken = await runOnce(root, {
    dir,
    shards: 2,
    outcome: (file) => (file === A ? { cases: [{ failed: true }], during: addUnreadable(unreadable) } : { exit: 1 }),
  });
  rmSync(unreadable, { force: true });
  expect(broken.lines.filter(OFF_LINE)).toHaveLength(1);
  rmSync(join(dir, "runs"), { force: true });
  await runOnce(root, { dir });
  expect(readRuns(dir).at(-1)!.files.map((entry) => entry.why)).toEqual([
    "a fail of these inputs is stored",
    "marked by a red, no pass since",
  ]);
});

// The helper's own bound: `now` gives 0, 1 000, 2 000, ... so the 5 s bound is passed on the sixth write.
test("untilClockPasses: a clock that never passes the start throws after 6 writes, and a write past 100 would fail the test", () => {
  let writes = 0;
  let reading = -1000;
  const write = (): void => {
    writes++;
    if (writes > 100) throw new Error("no bound");
  };
  expect(() => untilClockPasses("file", write, () => 0, 1, () => (reading += 1000))).toThrow(
    "the file clock did not pass the run's start in 5 s",
  );
  expect(writes).toBe(6);
});

test("untilClockPasses: a stamp equal to the start has not passed; the second write passes it and returns", () => {
  let writes = 0;
  untilClockPasses(
    "file",
    () => {
      if (++writes > 100) throw new Error("no return");
    },
    () => writes, // 1 on the first write (equal to the start), 2 on the second
    1,
    () => 0,
  );
  expect(writes).toBe(2);
});
