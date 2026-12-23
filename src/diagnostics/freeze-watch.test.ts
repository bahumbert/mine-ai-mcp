import assert from "node:assert/strict";
import fsSync from "node:fs";
import { mkdtempDisposable, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
// The wedge is counted on the monotonic clock, as the watch measures: `Atomics.wait` keeps its deadline on the wall clock.
import { blockThread as wedge } from "../test-support/block-thread.js";
import { createFakeClock } from "../test-support/fake-bot/index.js";
import { monotonicNow } from "../utils/monotonic-clock.js";
import { createFreezeCheck, readMarkers, readOpenSections } from "./freeze-watch-check.js";
import { writeFreezeRecord, type FreezeBody, type FreezeFs } from "./freeze-record.js";
import {
  activeFreezeViews,
  enterSection,
  freezeClockMs,
  inSection,
  leaveSection,
  markPhase,
  offsetToMainClockMs,
  stalledForMs,
  startFreezeWatch,
  wallMinusFreezeClockMs,
} from "./freeze-watch.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A watch on a fresh folder; `pipeFile` makes it write its record's line to that file in the folder too, as a freeze pipe. */
async function withWatch(
  run: (dir: string, watch: ReturnType<typeof startFreezeWatch>, pipeFile: string) => Promise<void>,
  options: { pipeFile?: boolean } = {},
) {
  await using dir = await mkdtempDisposable(path.join(os.tmpdir(), "freeze-watch-"));
  const pipeFile = path.join(dir.path, "pipe.jsonl");
  const pipeFd = options.pipeFile ? fsSync.openSync(pipeFile, "w") : null;
  try {
    using watch = startFreezeWatch({ dir: dir.path, botName: "Kenji", stallMs: 1000, pipeFd });
    await run(dir.path, watch, pipeFile);
  } finally {
    if (pipeFd !== null) fsSync.closeSync(pipeFd);
  }
}

/**
 * The freeze record in `dir`, once the watch thread has written it. The thread writes on its own real clock and opens the
 * file before it fills it, so this polls in real time (bounded) until the file parses.
 */
async function freezeRecordIn(dir: string): Promise<{ count: number; file: string; record: any }> {
  const deadline = monotonicNow() + 5000;
  for (;;) {
    // The record is `<name>.json`, written as `<name>.json.part` and renamed: the `.part` file is not the record.
    const files = (await readdir(dir)).filter((name) => name.startsWith("freeze-") && name.endsWith(".json"));
    if (files.length > 0) {
      const file = path.join(dir, files[0]!);
      try {
        return { count: files.length, file, record: JSON.parse(await readFile(file, "utf8")) };
      } catch {
        // Written partly: read it again.
      }
    }
    if (monotonicNow() >= deadline) return { count: files.length, file: "", record: null };
    // real wait: the poll interval of a real-time wait for the watch thread's own write (no fake clock reaches it).
    await sleep(20);
  }
}

test("a wedged main thread leaves one freeze file, and the line the file holds goes down the freeze pipe: its last markers, and the sync section open in the wedge", async () => {
  await withWatch(async (dir, watch, pipeFile) => {
    markPhase("progress: swim: moving");
    await sleep(300);
    markPhase("physicsTick: swim");
    const depth = enterSection("navigation search slice");
    wedge(2500);
    leaveSection(depth);
    const { count, file, record } = await freezeRecordIn(dir);
    assert.equal(count, 1);
    assert.equal(record.bot, "Kenji");
    assert.equal(record.markers.at(-1).text, "physicsTick: swim");
    assert.equal(record.markers[0].text, "progress: swim: moving");
    assert.ok(record.stalledForMs >= 1000);
    assert.ok(record.memory.rss > 0);
    assert.equal(typeof record.stack, "string");
    assert.equal(record.openSections.length, 1);
    assert.equal(record.openSections[0].name, "navigation search slice");
    assert.equal(record.openSections[0].depth, 0);
    // The stall counts from the last heartbeat, which can be one 100 ms beat before the section opened: open >= stall - beat.
    assert.ok(record.openSections[0].openMs >= 900, `open for ${record.openSections[0].openMs} ms`);
    assert.equal(watch.lastRecord(), file);
    const pipeText = await readFile(pipeFile, "utf8");
    assert.equal(pipeText.split("\n").length, 2, "one line on the pipe, ended by a newline");
    const onPipe = JSON.parse(pipeText);
    assert.equal(onPipe.stallStart, record.stallStart);
    assert.ok(onPipe.stalledForMs >= 1000);
    assert.equal(onPipe.writtenAfterMs, record.writtenAfterMs);
    assert.ok(onPipe.writtenAfterMs >= 0);
  }, { pipeFile: true });
});

test("inSection closes its section when the work returns and when it throws", async () => {
  await withWatch(async () => {
    assert.equal(inSection("search", () => readOpenSections(activeFreezeViews()!, freezeClockMs())[0]!.name), "search");
    assert.throws(() => inSection("search", () => {
      throw new Error("work failed");
    }), /work failed/);
    assert.deepEqual(readOpenSections(activeFreezeViews()!, freezeClockMs()), []);
    // The next action from that state: a new section opens at depth 0 and reads its own name.
    const next = enterSection("search");
    assert.equal(next, 0);
    assert.equal(readOpenSections(activeFreezeViews()!, freezeClockMs())[0]!.name, "search");
    leaveSection(next);
  });
});

test("a sync section name keeps up to 48 UTF-8 bytes and cuts before a character that does not fit", async () => {
  await withWatch(async () => {
    const cases: Array<[written: string, read: string]> = [
      ["a".repeat(48), "a".repeat(48)],
      ["b".repeat(49), "b".repeat(48)],
      ["a".repeat(47) + "€", "a".repeat(47)],
      ["é".repeat(30), "é".repeat(24)],
    ];
    for (const [written, read] of cases) {
      const depth = enterSection(written);
      const [open] = readOpenSections(activeFreezeViews()!, freezeClockMs());
      leaveSection(depth);
      assert.equal(open!.name, read);
      assert.ok(Buffer.byteLength(open!.name) <= 48);
    }
  });
});

test("the sections past the 511 real names all read as other", async () => {
  await withWatch(async () => {
    for (let index = 0; index < 511; index++) leaveSection(enterSection(`section ${index}`));
    const depth = enterSection("the 512th name");
    const [late] = readOpenSections(activeFreezeViews()!, freezeClockMs());
    leaveSection(depth);
    assert.equal(late!.name, "other");
    const again = enterSection("section 0");
    const [known] = readOpenSections(activeFreezeViews()!, freezeClockMs());
    leaveSection(again);
    assert.equal(known!.name, "section 0");
    const last = enterSection("section 510");
    const [lastKnown] = readOpenSections(activeFreezeViews()!, freezeClockMs());
    leaveSection(last);
    assert.equal(lastKnown!.name, "section 510", "the 511th real name keeps its own name");
  });
});

test("no freeze file is written without a stall", async () => {
  await withWatch(async (dir) => {
    markPhase("idle");
    await sleep(1500);
    assert.deepEqual(await readdir(dir), []);
  });
});

/**
 * A FreezeFs that records each call in order. The pipe takes at most `maxPipeChunk` bytes a call, or fails with
 * `pipeError`. A short write on a blocking pipe is **unverified**: the spike saw writes block at a full buffer, then
 * complete, and no short write; the writer's loop is the plan's.
 */
function recordingFs(options: {
  maxPipeChunk?: number;
  pipeError?: NodeJS.ErrnoException;
  mkdirError?: NodeJS.ErrnoException;
  writeFileError?: NodeJS.ErrnoException;
} = {}) {
  const calls: string[] = [];
  const pipeBytes: number[] = [];
  const files = new Map<string, string>();
  const fs: FreezeFs = {
    writeSync(fd, bytes, offset, length) {
      calls.push(`pipe ${fd}`);
      if (options.pipeError) throw options.pipeError;
      const count = Math.min(length, options.maxPipeChunk ?? length);
      pipeBytes.push(...bytes.subarray(offset, offset + count));
      return count;
    },
    mkdirSync() {
      calls.push("mkdir");
      if (options.mkdirError) throw options.mkdirError;
    },
    writeFileSync(file, text) {
      calls.push(`write ${path.basename(file)}`);
      if (options.writeFileError) throw options.writeFileError;
      files.set(file, text);
    },
    renameSync(from, to) {
      calls.push("rename");
      files.set(to, files.get(from)!);
      files.delete(from);
    },
  };
  return { fs, calls, pipe: () => Buffer.from(pipeBytes).toString("utf8"), files };
}

const freezeBody: FreezeBody = {
  bot: "Kenji",
  stallStart: "2026-12-21T10:00:00.000Z",
  stalledForMs: 1200,
  stallMs: 1000,
  markers: [],
  openSections: [],
  sectionOverflow: 0,
  memory: { rss: 1 },
  stack: "at wedge",
};
const freezeFileName = "freeze-2026-12-21T10-00-00-000Z.json";

// A pipe that takes the whole line in one write, and one that takes 5 bytes a call (a blocking pipe's partial write).
for (const maxPipeChunk of [undefined, 5]) {
  test(`the record reaches the freeze pipe before the file, as one compact line with writtenAfterMs (pipe takes ${maxPipeChunk ?? "all"} bytes a write)`, () => {
    const fake = recordingFs({ maxPipeChunk });
    const file = writeFreezeRecord(freezeBody, { dir: "/freezes", pipeFd: 4, fs: fake.fs, startedAtMs: 1000, nowMs: () => 1007 });
    assert.equal(file, path.join("/freezes", freezeFileName));
    const pipeWrites = fake.calls.filter((call) => call === "pipe 4").length;
    assert.equal(pipeWrites > 1, maxPipeChunk !== undefined, "a short pipe takes several writes");
    assert.deepEqual(fake.calls.slice(pipeWrites), ["mkdir", `write ${freezeFileName}.part`, "rename"], "every pipe write comes before the file");
    const line = fake.pipe();
    assert.equal(line.split("\n").length, 2, "one line, ended by a newline");
    const onPipe = JSON.parse(line);
    assert.equal(onPipe.writtenAfterMs, 7, "the time from the crossing reading to the pipe write");
    assert.deepEqual(JSON.parse(fake.files.get(file)!), onPipe, "the file holds the record the pipe got");
  });
}

// EPIPE: a pipe with no reader (spike (d): 90 of 90 writes); EBADF: a descriptor that is not the pipe (POSIX, not measured).
for (const code of ["EPIPE", "EBADF"]) {
  test(`a pipe write that fails with ${code} is not thrown, is reported once, and the file record is still written`, () => {
    const fake = recordingFs({ pipeError: Object.assign(new Error(`write ${code}`), { code }) });
    const reports: string[] = [];
    const file = writeFreezeRecord(freezeBody, { dir: "/freezes", pipeFd: 4, fs: fake.fs, startedAtMs: 0, nowMs: () => 3, report: (text) => reports.push(text) });
    assert.equal(fake.calls[0], "pipe 4", "the pipe is tried first");
    assert.equal(JSON.parse(fake.files.get(file)!).stallStart, freezeBody.stallStart);
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, new RegExp(code));
  });
}

// The directory cannot be made, or the `.part` cannot be written: each fails after the pipe write.
const fileFailures = {
  "the directory cannot be made": { mkdirError: Object.assign(new Error("no space"), { code: "ENOSPC" }) },
  "the .part cannot be written": { writeFileError: Object.assign(new Error("no space left"), { code: "ENOSPC" }) },
};
for (const [name, failure] of Object.entries(fileFailures)) {
  test(`when ${name} after the pipe write: it throws, no .json is renamed into place, and the pipe line is intact`, () => {
    const fake = recordingFs(failure);
    assert.throws(
      () => writeFreezeRecord(freezeBody, { dir: "/freezes", pipeFd: 4, fs: fake.fs, startedAtMs: 0, nowMs: () => 3 }),
      { code: "ENOSPC" },
    );
    assert.equal(fake.calls.includes("rename"), false);
    assert.equal(JSON.parse(fake.pipe()).stallStart, freezeBody.stallStart);
  });
}

test("without a pipe the record goes to the file alone", () => {
  const fake = recordingFs();
  writeFreezeRecord(freezeBody, { dir: "/freezes", pipeFd: null, fs: fake.fs, startedAtMs: 0, nowMs: () => 3 });
  assert.deepEqual(fake.calls, ["mkdir", `write ${freezeFileName}.part`, "rename"]);
});

test("a freeze is recorded once until a reading below the stall threshold", async () => {
  const shouldRecord = createFreezeCheck(1000);
  assert.deepEqual([500, 1000, 1500, 200, 1200].map(shouldRecord), [false, true, false, false, true]);
});

test("the marker ring wraps and keeps the newest 64 oldest first", async () => {
  assert.equal(activeFreezeViews(), null);
  await withWatch(async () => {
    for (let index = 0; index < 70; index++) markPhase(`marker ${index} ${"x".repeat(400)}`);
    const markers = readMarkers(activeFreezeViews()!, (stampedAtMs) => String(stampedAtMs));
    assert.equal(markers.length, 64);
    for (const [index, marker] of markers.entries()) {
      assert.equal(marker.sequence, index + 6);
      assert.ok(marker.text.startsWith(`marker ${index + 6} `));
      assert.ok(Buffer.byteLength(marker.text) <= 144);
      assert.ok(Number.isFinite(Number(marker.at)));
    }
  });
  assert.equal(activeFreezeViews(), null);
});

test("identical consecutive markers share one slot and count their repeats", async () => {
  await withWatch(async () => {
    markPhase("before");
    for (let index = 0; index < 100; index++) markPhase("physicsTick: swim s1");
    markPhase("after");
    const markers = readMarkers(activeFreezeViews()!, () => "unused");
    assert.deepEqual(
      markers.map((marker) => [marker.text, marker.repeats]),
      [["before", 1], ["physicsTick: swim s1", 100], ["after", 1]],
    );
  });
});

// WSL steps its wall clock back ~2 s about every 30 s. The watch's stall (a 3 s threshold in production) is a difference
// of two readings of one clock that both threads share; on `Date.now()` a step hides a freeze or invents one.
for (const stepMs of [-2000, 1200]) {
  test(`a 3 s stall is measured as 3 s across a wall clock step of ${stepMs} ms`, async () => {
    const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
    using _installed = clock.install();
    const heartbeat = freezeClockMs();
    await clock.advance(1500);
    clock.stepWallClock(stepMs);
    await clock.advance(1500);
    assert.equal(stalledForMs(heartbeat), 3000);
  });
}

// Real threads: a fake clock would freeze the `performance.now` the heartbeat reads, so the main thread's wall step is a
// `Date.now` offset here (what `stepWallClock` does to the mock `Date`), undone in `finally`.
async function withMainThreadWallStep(stepMs: number, run: () => Promise<void>) {
  const realNow = Date.now;
  Date.now = () => realNow() + stepMs;
  try {
    await run();
  } finally {
    Date.now = realNow;
  }
}

test("a wall clock step back of the main thread alone writes no freeze file for a thread that beats", async () => {
  await withWatch(async (dir) => {
    await sleep(300);
    await withMainThreadWallStep(-2500, () => sleep(1500));
    assert.deepEqual(await readdir(dir), []);
  });
});

test("a wall clock step forward of the main thread does not hide a wedge", async () => {
  await withWatch(async (dir) => {
    await sleep(300);
    await withMainThreadWallStep(5000, async () => {
      await sleep(300);
      wedge(2300);
      await sleep(600);
    });
    // The record is `<name>.json`, written as `<name>.json.part` and renamed: the `.part` file is not the record.
    const files = (await readdir(dir)).filter((name) => name.startsWith("freeze-") && name.endsWith(".json"));
    assert.equal(files.length, 1);
    const record = JSON.parse(await readFile(path.join(dir, files[0]!), "utf8"));
    assert.ok(record.stalledForMs >= 1000 && record.stalledForMs < 2000, `detected at the 1 s threshold, not later: ${record.stalledForMs}`);
  });
});

/**
 * Makes this thread's `freezeClockMs()` read the wall clock now, as a thread's does at its start: its `timeOrigin` is the
 * wall clock at that moment (`Date.now()` minus the clock's own `performance.now()`, which the fake clock holds since its
 * start). The fake clock has one `performance`; calling this again stands for the next thread starting.
 */
function startThreadClock(): void {
  Object.defineProperty(performance, "timeOrigin", { value: Date.now() - performance.now(), configurable: true });
}

// Each thread's `timeOrigin` is the wall clock at its own start, so a wall step after the main thread started and before
// the worker did puts the worker's sum off the main thread's by the step, for good. The main thread reads its "wall
// minus clock" when it spawns the worker (the step is in it), the worker reads its own at its start (the step is in its
// origin, so 0): their difference is minus the step, and the worker adds it to age a stamp of the main clock. A step
// back gives the opposite sign. (A step between the main thread's reading and the worker's own origin is the watch-list
// race, not this case: both threads read 0.)
for (const stepMs of [1500, -1500]) {
  test(`a worker started after a wall step of ${stepMs} ms reads the main thread's clock with the offset ${-stepMs} ms`, async () => {
    const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
    using _installed = clock.install();
    using _origin = { [Symbol.dispose]: () => void delete (performance as { timeOrigin?: number }).timeOrigin };
    startThreadClock();
    const heartbeat = freezeClockMs();
    clock.stepWallClock(stepMs);
    const mainWallMinusClockMs = wallMinusFreezeClockMs();
    startThreadClock();
    const offsetToMain = offsetToMainClockMs(mainWallMinusClockMs);
    await clock.advance(3000);
    assert.equal(stalledForMs(heartbeat, offsetToMain), 3000, "the stamp ages by the time that passed, not by the step");
    assert.equal(stalledForMs(heartbeat), 3000 + stepMs, "without the offset the worker would read the step as a stall");
  });
}
