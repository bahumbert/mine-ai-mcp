// The reads an agent makes once, before its first step: each waits while the body is away (run 63: a restart while the
// brain started ended it for the whole run).
import { BodyDown } from "../body-down.ts";
import { bodyAway } from "../runtime-errors.ts";
import type { BotRuntime, ProtectedArea } from "../runtime-client.ts";
import { BodyStopped } from "../runtime-stopped.ts";
import { sleepMs } from "../wall-timers.ts";

const STARTUP_RETRY_MS = 10_000;
/** Failures of any other kind after which a start read is given up. */
export const START_READ_TRIES = 3;
/** `[BODY_RESTARTED]` answers in a row one read waits through (5 minutes): past them it is given up, so a read that breaks its body, or a text that only looks like a restart, cannot hold the bot. */
const RESTARTS_IN_A_ROW = 30;

/** A start read's answer; `done: false`: the brain was stopped, and nothing more is read. */
export type StartRead<T> = { readonly done: true; readonly value: T } | { readonly done: false };
/** Makes one start read; `what` names it in the log. Throws when the read is given up. */
export type StartReader = <T>(what: string, read: () => Promise<T>) => Promise<StartRead<T>>;

/** A read made a single time, with no wait: `recallMemory`'s default, for a caller that does not start an agent (tests). */
export const readOnce: StartReader = async (_what, read) => ({ done: true, value: await read() });

export interface StartReadHost {
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  /** Waits out a stopped body (`BodyWait.enter`). */
  readonly stopped: (error: BodyStopped) => Promise<void>;
  /** The monitor's "my body is down…", and its end once the body answers. */
  readonly showBodyDown: (error: BodyDown) => void;
  readonly clearBodyDown: () => void;
  /** Failures other than the body's after which a read is given up; `Infinity`: never given up, restarts included. */
  readonly tries: number;
}

/**
 * Makes `read` again until it answers. A stopped body, and one that is down or cannot be reached, are waited for without a
 * limit; a restarted one (or a starting host) {@link RESTARTS_IN_A_ROW} times in a row; any other error `host.tries`
 * times in all. Throws the last error of a read it gives up.
 */
export async function untilBodyAnswers<T>(what: string, read: () => Promise<T>, host: StartReadHost): Promise<StartRead<T>> {
  const { signal } = host;
  let restarts = 0;
  let failures = 0;
  let repeated = { error: "", count: 0 };
  while (!signal.aborted) {
    try {
      const value = await read();
      if (signal.aborted) break;
      host.clearBodyDown();
      return { done: true, value };
    } catch (error) {
      if (signal.aborted) break;
      if (error instanceof BodyStopped) {
        restarts = 0;
        await host.stopped(error);
        continue;
      }
      const restarted = error instanceof Error && error.message.includes("[BODY_RESTARTED]");
      restarts = restarted ? restarts + 1 : 0;
      if (!bodyAway(error)) failures += 1;
      if (Number.isFinite(host.tries) && (restarts > RESTARTS_IN_A_ROW || failures >= host.tries)) throw error;
      if (error instanceof BodyDown) host.showBodyDown(error);
      else if (restarted) host.clearBodyDown();
      const text = String(error);
      repeated = text === repeated.error ? { error: text, count: repeated.count + 1 } : { error: text, count: 1 };
      if (Number.isInteger(Math.log10(repeated.count))) host.log(`${what} unreadable, retrying${repeated.count > 1 ? ` (${repeated.count} times)` : ""}: ${text}`);
      await sleepMs(STARTUP_RETRY_MS, signal).catch(() => undefined);
    }
  }
  host.clearBodyDown();
  return { done: false };
}

type Rows = Awaited<ReturnType<BotRuntime["queryBotData"]>>;

/**
 * The memory's two queries, both answered before anything is kept. A memory query given up throws; a shelter query given
 * up costs the shelter alone.
 */
export async function readMemoryRows(reads: StartReader, runtime: BotRuntime, sql: { readonly notes: string; readonly shelter: string }, log: (line: string) => void): Promise<StartRead<{ readonly notes: Rows; readonly shelter: Rows }>> {
  const notes = await reads("memory", () => runtime.queryBotData(sql.notes));
  if (!notes.done) return notes;
  try {
    const shelter = await reads("shelter memory", () => runtime.queryBotData(sql.shelter));
    return shelter.done ? { done: true, value: { notes: notes.value, shelter: shelter.value } } : shelter;
  } catch (error) {
    log(`could not recall its shelter: ${String(error)}`);
    return { done: true, value: { notes: notes.value, shelter: [] } };
  }
}

/** Adds the areas protected in this world's bot data to `areas`; a read given up leaves it without them. */
export async function recallProtectedAreas(reads: StartReader, runtime: BotRuntime, areas: ProtectedArea[], log: (line: string) => void): Promise<void> {
  try {
    const read = await reads("protected areas", () => runtime.protectedRegions());
    if (!read.done) return;
    areas.push(...read.value);
    log(`knows ${areas.length} protected area(s)`);
  } catch (error) {
    log(`could not read its protected areas: ${String(error)}`);
  }
}
