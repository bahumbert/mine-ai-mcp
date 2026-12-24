// The `--roster-stdin` server (plan 2026-12-23-launcher-one-brain Task 3): commands in, event lines out. The serving tests run
// on a fake clock against a stub roster; the process test runs the real brain once and waits for its event line.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import test from "node:test";
import { clockUntil, onClock, type Scope } from "./agent/agent-fixtures.test.ts";
import { parseRosterEvent, rosterCommandLine, type RosterEvent } from "./roster-protocol.ts";
import { SLOT_WAIT_MS, serveRoster, type RosterPort } from "./roster-stdin.ts";
import type { RosterSpec } from "./roster.ts";
import type { FakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";

interface Prepared {
  readonly id: string;
}

/** A roster that records its calls. A connect can be made to fail, or to hang (a connect that never answers, as the real one can). */
class StubRoster implements RosterPort<Prepared> {
  readonly calls: string[] = [];
  readonly starts: { readonly id: string; readonly at: number; readonly afterMs: number | null }[] = [];
  readonly known = new Set<string>();
  readonly failing = new Set<string>();
  readonly hanging = new Set<string>();
  private readonly holds = new Map<string, Promise<void>>();
  onStopped?: (id: string, error: string) => void;

  constructor(private readonly clock: FakeClock) {}

  prepare(spec: RosterSpec): Promise<Prepared> {
    this.calls.push(`prepare ${spec.id} ${spec.personaPath} ${spec.url}`);
    this.known.add(spec.id);
    if (this.failing.has(spec.id)) return Promise.reject(new Error(`${spec.personaPath} cannot be read`));
    if (this.hanging.has(spec.id)) {
      return new Promise<Prepared>(() => undefined);
    }
    return Promise.resolve({ id: spec.id });
  }

  start(prepared: Prepared, afterMs: number | null): void {
    this.calls.push(`start ${prepared.id}`);
    this.starts.push({ id: prepared.id, at: this.clock.now(), afterMs });
  }

  /** Holds the remove of `id` open until the returned function is called (the real remove can take up to 8 s); the id is freed at once. */
  holdRemove(id: string): () => void {
    let release: () => void = () => undefined;
    this.holds.set(id, new Promise<void>((resolve) => { release = resolve; }));
    return () => release();
  }

  remove(id: string): Promise<boolean> {
    this.calls.push(`remove ${id}`);
    const known = this.known.delete(id);
    const hold = this.holds.get(id);
    this.holds.delete(id);
    return hold === undefined ? Promise.resolve(known) : hold.then(() => known);
  }
}

/** The model queue's free slot, opened by the test: a slot that is never opened never frees. */
class Slot {
  private open_ = false;
  private readonly waiters = new Set<() => void>();

  open(): void {
    this.open_ = true;
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  whenFree = (signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    if (this.open_) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        this.waiters.delete(wake);
        reject(signal.reason);
      };
      this.waiters.add(wake);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };
}

/** A brain serving the roster on a fake clock: `add`, `remove` and `send` write its stdin; `events` reads what it answered. */
function rig(clock: FakeClock, scope: Scope, gapMs = 0) {
  const roster = new StubRoster(clock);
  const slot = new Slot();
  const input = new PassThrough();
  const out: string[] = [];
  const logs: string[] = [];
  const shutdown = new AbortController();
  let stops = 0;
  const sleeps: { readonly ms: number; readonly at: number }[] = [];
  const served = serveRoster({
    roster,
    input,
    write: (line) => { out.push(line); },
    stop: () => { stops += 1; },
    gapMs,
    whenFree: slot.whenFree,
    signal: shutdown.signal,
    log: (line) => { logs.push(line); },
    now: () => clock.now(),
    sleep: (ms, signal) => {
      sleeps.push({ ms, at: clock.now() });
      return clock.sleep(ms, signal);
    },
  });
  scope.after(async () => {
    shutdown.abort();
    await served;
  });
  return {
    roster,
    slot,
    served,
    logs,
    /** Every wait the server started, with the clock's reading at its start. */
    sleeps,
    stops: () => stops,
    events: (): RosterEvent[] => out.map((line) => parseRosterEvent(line)).filter((event): event is RosterEvent => event !== null),
    send: (line: string) => { input.write(`${line}\n`); },
    add: (seq: number, id: string) => { input.write(`${rosterCommandLine({ cmd: "add", seq, id, persona: `${id}.json`, url: `u-${id}` })}\n`); },
    remove: (seq: number, id: string) => { input.write(`${rosterCommandLine({ cmd: "remove", seq, id })}\n`); },
    end: () => { input.end(); },
  };
}

test("two adds start gapMs apart: the first at once, the second 5000 ms after it", onClock(async (clock, scope) => {
  const r = rig(clock, scope, 5_000);
  r.slot.open();
  const t0 = clock.now();
  r.add(1, "ayla");
  r.add(2, "brea");
  await clockUntil(clock, () => r.events().length === 2, 20_000);
  assert.deepEqual(r.roster.starts.map((start) => [start.id, start.at - t0, start.afterMs]), [["ayla", 0, null], ["brea", 5_000, 5_000]]);
}));

test(`a slot that never frees is waited for ${SLOT_WAIT_MS} ms, then the add starts anyway with one log line`, onClock(async (clock, scope) => {
  const r = rig(clock, scope);
  const t0 = clock.now();
  r.add(1, "ayla");
  await clockUntil(clock, () => r.events().length === 1, SLOT_WAIT_MS + 10_000);
  assert.deepEqual(r.events(), [{ event: "added", seq: 1, id: "ayla" }]);
  const start = r.roster.starts[0];
  assert.equal(start === undefined ? -1 : start.at - t0, SLOT_WAIT_MS, "the add starts when the slot wait runs out");
  assert.equal(r.logs.length, 1, "the late start logs one line");
  assert.equal(clock.pendingTimers(), 0, "nothing is left on the clock");
}));

test("a failing add writes add-failed with its error, and the next add still starts", onClock(async (clock, scope) => {
  const r = rig(clock, scope);
  r.slot.open();
  r.roster.failing.add("ayla");
  r.add(1, "ayla");
  r.add(2, "brea");
  await clockUntil(clock, () => r.events().length === 2);
  assert.deepEqual(r.events(), [
    { event: "add-failed", seq: 1, id: "ayla", error: "ayla.json cannot be read" },
    { event: "added", seq: 2, id: "brea" },
  ]);
}));

test("a remove during the gap ends that add (add-failed), removes nothing else, and the next add starts on the gap", onClock(async (clock, scope) => {
  const r = rig(clock, scope, 5_000);
  r.slot.open();
  const t0 = clock.now();
  r.add(1, "ayla");
  await clockUntil(clock, () => r.events().length === 1);
  r.add(2, "brea");
  await clock.advance(1_000);
  r.remove(3, "brea");
  await clockUntil(clock, () => r.events().length === 3);
  r.add(4, "casa");
  await clockUntil(clock, () => r.events().length === 4, 20_000);
  assert.ok(r.events().some((event) => event.event === "add-failed" && event.seq === 2 && event.id === "brea"), "the removed add answers add-failed");
  assert.ok(r.events().some((event) => event.event === "removed" && event.seq === 3 && event.id === "brea"), "the remove answers removed");
  assert.deepEqual(r.roster.starts.map((start) => [start.id, start.at - t0]), [["ayla", 0], ["casa", 5_000]]);
  assert.equal(clock.pendingTimers(), 0, "nothing is left on the clock");
}));

test("a remove during the slot wait ends that add, and the next add starts once the slot frees", onClock(async (clock, scope) => {
  const r = rig(clock, scope);
  r.add(1, "ayla");
  await clock.advance(1_000);
  r.remove(2, "ayla");
  await clockUntil(clock, () => r.events().length === 2);
  r.add(3, "brea");
  r.slot.open();
  await clockUntil(clock, () => r.events().length === 3);
  assert.ok(r.events().some((event) => event.event === "add-failed" && event.seq === 1), "the removed add answers add-failed");
  assert.deepEqual(r.events().at(-1), { event: "added", seq: 3, id: "brea" });
  assert.deepEqual(r.roster.starts.map((start) => start.id), ["brea"], "the removed add never started");
  assert.equal(clock.pendingTimers(), 0, "nothing is left on the clock");
}));

test("a remove while a prepare never resolves closes it, and the next add starts", onClock(async (clock, scope) => {
  const r = rig(clock, scope);
  r.slot.open();
  r.roster.hanging.add("ayla");
  r.add(1, "ayla");
  await clockUntil(clock, () => r.roster.calls.includes("prepare ayla ayla.json u-ayla"));
  r.remove(2, "ayla");
  r.add(3, "brea");
  await clockUntil(clock, () => r.events().length === 3);
  assert.ok(r.events().some((event) => event.event === "add-failed" && event.seq === 1), "the hung add answers add-failed");
  assert.ok(r.events().some((event) => event.event === "removed" && event.seq === 2), "the remove answers removed");
  assert.deepEqual(r.events().at(-1), { event: "added", seq: 3, id: "brea" });
}));

test("a remove whose run ends after the same id was added again keeps the new add's stopped", onClock(async (clock, scope) => {
  const r = rig(clock, scope);
  r.slot.open();
  r.add(1, "ayla");
  await clockUntil(clock, () => r.events().length === 1);
  const release = r.roster.holdRemove("ayla");
  r.remove(2, "ayla");
  r.add(3, "ayla");
  await clockUntil(clock, () => r.events().some((event) => event.event === "added" && event.seq === 3));
  release();
  await clockUntil(clock, () => r.events().some((event) => event.event === "removed" && event.seq === 2));
  r.roster.onStopped?.("ayla", "boom");
  assert.deepEqual(r.events().at(-1), { event: "stopped", seq: 3, id: "ayla", error: "boom" });
}));

test("end of input ends an add whose prepare never resolves, removes its id, and resolves", onClock(async (clock, scope) => {
  const r = rig(clock, scope);
  r.slot.open();
  r.roster.hanging.add("ayla");
  r.add(1, "ayla");
  await clockUntil(clock, () => r.roster.calls.includes("prepare ayla ayla.json u-ayla"));
  r.end();
  await r.served;
  assert.ok(r.events().some((event) => event.event === "add-failed" && event.seq === 1), "the hung add answers add-failed");
  assert.equal(r.roster.calls.at(-1), "remove ayla");
  assert.equal(clock.pendingTimers(), 0, "nothing is left on the clock");
}));

test("a remove of an id that is not in the roster answers removed", onClock(async (clock, scope) => {
  const r = rig(clock, scope);
  r.remove(1, "ghost");
  await clockUntil(clock, () => r.events().length === 1);
  assert.deepEqual(r.events(), [{ event: "removed", seq: 1, id: "ghost" }]);
}));

test("a line that is not a command is logged once and skipped, and the next command still runs", onClock(async (clock, scope) => {
  const r = rig(clock, scope);
  r.slot.open();
  r.send("not json");
  r.send('{"cmd":"add"}');
  r.add(1, "ayla");
  await clockUntil(clock, () => r.events().length === 1);
  assert.equal(r.logs.length, 2, "each bad line logs one line");
  assert.deepEqual(r.events(), [{ event: "added", seq: 1, id: "ayla" }]);
  assert.deepEqual(r.roster.calls, ["prepare ayla ayla.json u-ayla", "start ayla"], "the add reaches prepare and start with its persona and url");
  assert.equal(clock.pendingTimers(), 0, "the slot wait's timer is cleared once the slot frees");
}));

test("end of input stops the bots, ends an add waiting on the gap, removes the ones still in, and resolves", onClock(async (clock, scope) => {
  const r = rig(clock, scope, 5_000);
  r.slot.open();
  r.add(1, "ayla");
  await clockUntil(clock, () => r.events().length === 1);
  r.add(2, "brea");
  await clock.advance(1_000);
  r.end();
  await r.served;
  assert.equal(r.stops(), 1, "stop is called once");
  assert.deepEqual(r.roster.calls.slice(-1), ["remove ayla"]);
  assert.equal(r.roster.known.has("ayla"), false);
  assert.deepEqual(r.roster.starts.map((start) => start.id), ["ayla"], "the add waiting on the gap never started");
  assert.ok(r.events().some((event) => event.event === "add-failed" && event.seq === 2), "the waiting add answers add-failed");
  assert.equal(clock.pendingTimers(), 0, "nothing is left on the clock");
}));

test("end of input cancels an add still waiting for a slot, and resolves without starting it", onClock(async (clock, scope) => {
  const r = rig(clock, scope);
  r.add(1, "ayla");
  await clock.advance(1_000);
  r.end();
  await r.served;
  assert.equal(r.stops(), 1);
  assert.deepEqual(r.roster.starts, [], "the waiting add never started");
  assert.ok(r.events().some((event) => event.event === "add-failed" && event.seq === 1), "the waiting add answers add-failed");
  assert.equal(clock.pendingTimers(), 0, "nothing is left on the clock");
}));

test("end of input does not wait more than 10000 ms for bots whose stop hangs: every remove is asked, one line says so, and it resolves", onClock(async (clock, scope) => {
  const r = rig(clock, scope);
  r.slot.open();
  r.add(1, "ayla");
  r.add(2, "brea");
  await clockUntil(clock, () => r.events().length === 2);
  // Ayla's remove command and Brea's remove at the end of the input both hang: neither is ever released.
  r.roster.holdRemove("ayla");
  r.roster.holdRemove("brea");
  r.remove(3, "ayla");
  await clockUntil(clock, () => r.roster.calls.includes("remove ayla"));
  let resolved = false;
  void r.served.then(() => { resolved = true; });
  r.end();
  await clockUntil(clock, () => r.roster.calls.includes("remove brea"));
  const boundFrom = r.sleeps.findLast((sleep) => sleep.ms === 10_000)!.at;
  await clock.advance(boundFrom + 9_999 - clock.now());
  assert.equal(resolved, false, "the bots get the whole bound to stop");
  await clock.advance(1);
  await clock.settle(r.served, 1);
  assert.deepEqual(r.logs, ["the bots did not stop within 10000 ms: the brain ends anyway"]);
  assert.equal(clock.pendingTimers(), 0, "nothing is left on the clock");
}));

/** A child brain with --roster-stdin and one add queued (a missing persona file unless given): `failed` resolves at its add-failed line, `exit` at its exit. */
function spawnBrain(add: { readonly persona: string; readonly url: string } = { persona: "missing.json", url: "http://127.0.0.1:1/mcp" }) {
  const brain = spawn(process.execPath, ["brain/src/main.ts", "--roster-stdin", "--model-slots", "3"], {
    env: { ...process.env, MINE_AI_LLM_BASE_URL: "http://127.0.0.1:1/v1", MINE_AI_LLM_MODEL: "dummy" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  const failed = new Promise<void>((resolve) => {
    brain.stdout.setEncoding("utf8");
    brain.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.includes('@roster {"event":"add-failed"')) resolve();
    });
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    brain.once("exit", (code, signal) => resolve({ code, signal }));
  });
  brain.stdin.write(`${rosterCommandLine({ cmd: "add", seq: 1, id: "ayla", ...add })}\n`);
  return { brain, failed, exit, stdout: () => stdout };
}

// limit: 1.0 s measured alone (1 run); the 15 s bound and the 60 s timeout are wide
test("--roster-stdin: closing stdin while a bot's host never answers its connect ends the brain with 0", { timeout: 60_000 }, async () => {
  const BOUND_MS = 15_000;
  let sawMcpRequest: () => void = () => {};
  const mcpRequest = new Promise<void>((resolve) => { sawMcpRequest = () => resolve(); });
  // The stub answers /health and never answers /mcp: the add's connect hangs and holds its socket after the add is cancelled.
  const stub = createServer((request, response) => {
    if (request.url === "/health") return void response.end("{}");
    sawMcpRequest();
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const { port } = stub.address() as AddressInfo;
  // The tracked packaged character: personas/ is private and absent from a public checkout.
  const child = spawnBrain({ persona: "packaging/personas/ayla.json", url: `http://127.0.0.1:${port}/mcp` });
  try {
    // The request can no longer come once the brain has exited or refused the add: each is a failure here, not a hang.
    await Promise.race([
      mcpRequest,
      child.exit.then(() => { throw new Error(`the brain exited before its bot connected; stdout was: ${child.stdout()}`); }),
      child.failed.then(() => { throw new Error(`the add failed before its bot connected; stdout was: ${child.stdout()}`); }),
    ]);
    child.brain.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stillRunning = new Promise<"still running">((resolve) => { timer = setTimeout(() => resolve("still running"), BOUND_MS); });
    const outcome = await Promise.race([child.exit, stillRunning]);
    clearTimeout(timer);
    assert.deepEqual(outcome, { code: 0, signal: null }, `the brain ends when its input closes; stdout was: ${child.stdout()}`);
  } finally {
    child.brain.kill("SIGKILL");
    stub.closeAllConnections();
    stub.close();
  }
});

// limit: 1.0 s measured alone (3 runs: 1.8 s cold, 1.0 s, 0.9 s); the 60 s is a hang detector for the child brain's start, one refused add and its exit
test("--roster-stdin: an add of a missing persona file writes add-failed, and closing stdin ends the brain with 0", { timeout: 60_000 }, async () => {
  const child = spawnBrain();
  try {
    await child.failed;
    child.brain.stdin.end();
    const outcome = await child.exit;
    assert.deepEqual(outcome, { code: 0, signal: null }, `the brain ends with 0 when its input closes; stdout was: ${child.stdout()}`);
  } finally {
    child.brain.kill("SIGKILL");
  }
});

// limit: 1.1 s measured alone (1 run: 1.15 s); the 60 s is a hang detector for a brain that does not exit on SIGTERM
test("--roster-stdin: SIGTERM with the input still open ends the brain with 0", { timeout: 60_000 }, async () => {
  const child = spawnBrain();
  try {
    await child.failed;
    child.brain.kill("SIGTERM");
    const outcome = await child.exit;
    assert.deepEqual(outcome, { code: 0, signal: null }, `the brain ends with 0 on SIGTERM; stdout was: ${child.stdout()}`);
  } finally {
    child.brain.kill("SIGKILL");
  }
});
