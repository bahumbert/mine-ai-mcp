/** A supervisor over a real wedged runtime or over fixture children on a manual clock, and the waits and calls its tests share. */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { RestartSettings } from "../server/runtime-liveness.js";
import { startMcpSupervisor, type McpSupervisorOptions } from "../server/runtime-supervisor.js";
import { createFakeRuntimeChild } from "./fake-runtime-child.js";
import { createFakeClock } from "./fake-bot/fake-clock.js";

export const executable = process.execPath;
export const args = [...process.execArgv, fileURLToPath(new URL("./wedged-runtime.ts", import.meta.url))];

/**
 * A supervisor over the wedged-runtime fixture, with its own incident
 * directory, closed and removed when the test finishes. `launch` replaces the
 * child command, for the case where the runtime cannot start at all. `restart` chooses the restart rule: a number is
 * the rule `window` with that window (`restartWindowMs`), settings or `null` are the rule `delays` with them.
 */
export async function supervised(
  t: TestContext,
  instanceId: string,
  launch?: (directory: string) => { executable: string; args: string[] },
  deadlines?: McpSupervisorOptions["deadlines"],
  restart: number | RestartSettings | null = 0, // The older tests look at the failed state, so they run without a restart.
  incidentHistoryMs?: number,
  seams: Partial<Pick<McpSupervisorOptions, "clock" | "spawnRuntime" | "wallClock" | "restartsPerWindow" | "startRetryMs" | "startRetries" | "freezePipe">> = {},
) {
  /** Every `[minecraft-supervisor] …` line the supervisor prints: tests read the failure and the restart events from here. */
  const lines: string[] = [];
  const directory = await mkdtemp(path.join(os.tmpdir(), `mcp-watchdog-${instanceId}-`));
  const child = launch?.(directory) ?? { executable, args };
  // The child's own property descriptors, so a launch with a getter is read again at every start, as a real option is.
  const options = Object.defineProperties(
    {
      host: "127.0.0.1",
      port: 0,
      instanceId,
      source: { kind: "unavailable", reason: "test fixture" },
      incidents: { directory, retention: { days: 1, maxBytes: 1024 * 1024 } },
      deadlines,
      ...(typeof restart === "number" ? { restartWindowMs: restart } : { restart }),
      incidentHistoryMs,
      log: (line: string): void => {
        lines.push(line);
      },
      ...seams,
    },
    Object.getOwnPropertyDescriptors(child),
  ) as McpSupervisorOptions;
  const supervisor = await startMcpSupervisor(options);
  t.after(async () => {
    await supervisor.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = supervisor.server.address();
  assert.ok(address && typeof address !== "string");
  return { supervisor, url: `http://127.0.0.1:${address.port}`, directory, lines };
}

/** Restarts in milliseconds: the first at once, the second 100-200 ms later, two in a row, a minute of play resets. */
export const fastRestart: RestartSettings = { delays: [{ minMs: 0, maxMs: 0 }, { minMs: 100, maxMs: 200 }], attempts: 2, healthyMs: 60_000 };

/** The event lines (`restart_scheduled`, `runtime_ready`) among the supervisor's lines, parsed, in order. */
export const eventsOf = (lines: readonly string[]): Record<string, unknown>[] =>
  lines
    .map((line) => JSON.parse(line.slice("[minecraft-supervisor] ".length)) as Record<string, unknown>)
    .filter((row) => "event" in row);

/** Deadlines short enough for a test: a hang is declared after one second of silence instead of five. */
export const fastDeadlines = { startupMs: 10_000, unresponsiveMs: 1_000 };

/** Real HTTP and incident writes, but explicit child liveness, watchdog time and incident-ring ageing, all on one manual clock. */
export async function fakeSupervised(
  t: TestContext,
  instanceId: string,
  options: {
    deadlines?: McpSupervisorOptions["deadlines"];
    restartWindowMs?: number;
    /** The rule `delays` with these settings (`null`: never restarts); it wins over `restartWindowMs`. */
    restart?: RestartSettings | null;
    /** Whether the n-th start (2 = the first restart) stays silent in place of reporting `ready`. */
    silentStart?: (start: number) => boolean;
    restartsPerWindow?: number;
    startRetryMs?: number;
    startRetries?: number;
    historyMs?: number;
    slowMs?: number;
    startReady?: boolean;
    /** Whether a restarted child reports `ready` on its own (default); `false` leaves it to the test. */
    autoReady?: boolean;
    /** Gives each fixture child a freeze pipe (the child's side of fd 4). */
    freezePipe?: boolean;
    /** Keeps each fixture child's freeze pipe open after its exit, as a real pipe a replaced child still holds. */
    freezePipeOutlivesExit?: boolean;
    /** The supervisor's `freezePipe` option; unset takes its default (on). */
    supervisorFreezePipe?: boolean;
  } = {},
) {
  const clock = createFakeClock({ mode: "manual" });
  const children: ReturnType<typeof createFakeRuntimeChild>[] = [];
  /** The `freezePipe` value the supervisor passed to each spawn, in order. */
  const spawns: boolean[] = [];
  const spawnRuntime = (_executable: string, _args: readonly string[], freezePipe: boolean) => {
    spawns.push(freezePipe);
    const child = createFakeRuntimeChild({ ...options, clock });
    children.push(child);
    if (children.length > 1 && options.autoReady !== false && !options.silentStart?.(children.length)) setImmediate(() => { void child.ready(); });
    return child;
  };
  const result = await supervised(t, instanceId, undefined, options.deadlines ?? fastDeadlines,
    options.restart !== undefined ? options.restart : (options.restartWindowMs ?? 0), options.historyMs, {
      clock,
      wallClock: clock.now,
      spawnRuntime,
      restartsPerWindow: options.restartsPerWindow,
      startRetryMs: options.startRetryMs,
      startRetries: options.startRetries,
      freezePipe: options.supervisorFreezePipe,
    });
  t.after(async () => { await Promise.all(children.map((child) => child.close())); });
  const fake = children[0]!;
  if (options.startReady !== false) await fake.ready();
  return { ...result, clock, fake, children, spawns };
}

export type FakeSupervised = Awaited<ReturnType<typeof fakeSupervised>>;

/** Every test acts only once the runtime is answering for itself. */
export async function whenHealthy(url: string): Promise<void> {
  while (!(await fetch(`${url}/health`)).ok) await nextTurn();
}

/**
 * Waits for the supervisor's `failed` state and returns its `/health` answer. A 503 alone is not enough: it also covers
 * `failing`, where the failure and its incident are not saved yet. The wait is bounded by the test's own timeout.
 */
export async function whenFailed(url: string) {
  while (true) {
    const response = await fetch(`${url}/health`);
    const status = await response.json();
    if (status.runtime?.state === "failed") return { httpStatus: response.status, status };
    await nextTurn();
  }
}

/**
 * The diagnostics once the runtime has reported an active scope and a heartbeat: it sends them on its own timers (the
 * heartbeat every 250 ms), so a fixed wait can read them too early. Bounded by the test's own timeout.
 */
export async function whenReported(url: string) {
  while (true) {
    const diagnostics = await (await fetch(`${url}/diagnostics/runtime`)).json();
    if (diagnostics.heartbeat && diagnostics.activity?.active.length) return diagnostics;
    await nextTurn();
  }
}

export const mcpCall = (url: string, id: number, tool: string) =>
  fetch(`${url}/${tool}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool } }),
  });
export const stateOf = async (url: string): Promise<string> => (await (await fetch(`${url}/diagnostics/runtime`)).json()).state;
export const errorMessageOf = async (response: Response): Promise<string> => JSON.parse(await response.text()).error.message;

/**
 * After a failed start-up (rule `window`), waits for `starting` before the clock moves: the retry's timer is set only
 * once the incident is written (`failing` until then). Call only once the failure is decided (suite red 2026-12-24).
 */
export async function whenStartRetryArmed(url: string): Promise<void> {
  while ((await stateOf(url)) !== "starting") await nextTurn();
}

/**
 * Hangs the newest child with one call and advances past its deadline; returns that call's error message. The restart's
 * wait is armed only once the incident is on disk, which can be after that advance: the clock moves on until the
 * restarted child is ready.
 */
export async function hangNewest(runtime: Pick<FakeSupervised, "url" | "clock" | "children">, id: number): Promise<string> {
  const request = mcpCall(runtime.url, id, "hang");
  await runtime.children.at(-1)!.arrived("/hang");
  await runtime.clock.advance(1_250);
  const message = await errorMessageOf(await request);
  if (!message.includes("[RUNTIME_STOPPED]")) {
    while (!(await fetch(`${runtime.url}/health`)).ok) await runtime.clock.advance(50);
  }
  return message;
}
