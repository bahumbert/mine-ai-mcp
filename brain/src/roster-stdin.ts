// The `--roster-stdin` mode of the brain (plan 2026-12-23-launcher-one-brain Task 3): the launcher sends add and remove
// commands on stdin, and the brain answers each with an event line on stdout.
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { abortableSleep } from "./model-queue.ts";
import { monotonicNow } from "./monotonic-clock.ts";
import { parseRosterCommand, rosterEventLine, type RosterCommand, type RosterEvent } from "./roster-protocol.ts";
import type { RosterSpec } from "./roster.ts";

/** A slot wait longer than this starts the add anyway (one log line). */
export const SLOT_WAIT_MS = 30_000;
/** How long the end of the input waits for the bots to stop: above the roster's 8 s remove bound and the runtime's close after it. */
export const STOP_BOUND_MS = 10_000;

/** What serveRoster needs of the roster: BrainRoster satisfies it; a test passes a stub. */
export interface RosterPort<P> {
  prepare(spec: RosterSpec): Promise<P>;
  start(prepared: P, afterMs: number | null): void;
  remove(id: string): Promise<boolean>;
  onStopped?: (id: string, error: string) => void;
}

export interface ServeRosterOptions<P> {
  readonly roster: RosterPort<P>;
  readonly input: Readable;
  /** One line to stdout (an event, with its prefix). */
  readonly write: (line: string) => void;
  /** Called once when the input ends (the bots are told to stop). */
  readonly stop: () => void;
  readonly gapMs: number;
  /** Resolves when the model queue has a free slot; rejects on abort. */
  readonly whenFree: (signal: AbortSignal) => Promise<void>;
  /** Aborting it ends the input. */
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

type AddCommand = Extract<RosterCommand, { cmd: "add" }>;

/** One add in the queue: its command, and the controller a remove or the end of the input aborts. */
interface AddJob {
  readonly command: AddCommand;
  readonly cancel: AbortController;
}

/** A promise that rejects with the signal's reason as soon as the signal aborts; the promise's own result is dropped then. */
function untilCancelled<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The adds and removes of one served roster: each add waits its turn, and a remove cancels the add it names. */
class RosterServer<P> {
  /** The adds waiting for their turn or running, in command order. */
  private readonly pending = new Set<AddJob>();
  /** The ids the roster may hold: every id an add reached prepare for (a remove or the end of the input frees them). */
  private readonly entered = new Set<string>();
  /** The bots started and not yet removed or stopped, with the seq of their latest add. */
  private readonly started = new Map<string, number>();
  private readonly removals = new Set<Promise<void>>();
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private previousStart: number | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: ServeRosterOptions<P>) {
    this.now = options.now ?? monotonicNow;
    this.sleep = options.sleep ?? abortableSleep;
    options.roster.onStopped = (id, error) => {
      const seq = this.started.get(id);
      this.started.delete(id);
      if (seq !== undefined) this.answer({ event: "stopped", seq, id, error });
    };
  }

  command(command: RosterCommand): void {
    if (command.cmd === "add") this.enqueue(command);
    else this.removeBot(command.id, command.seq);
  }

  /** The end of the input: the adds still waiting are cancelled, the bots are told to stop and removed, for at most STOP_BOUND_MS in all. */
  async finish(): Promise<void> {
    for (const job of this.pending) job.cancel.abort(new Error("the input ended"));
    this.options.stop();
    const bound = new AbortController();
    try {
      const late = await Promise.race([
        this.removeAll().then(() => false),
        this.sleep(STOP_BOUND_MS, bound.signal).then(() => true),
      ]);
      if (late) this.options.log(`the bots did not stop within ${STOP_BOUND_MS} ms: the brain ends anyway`);
    } finally {
      bound.abort();
    }
  }

  /** Every id the roster may hold is removed (a prepared bot that never started holds its runtime until then), all at once: one bot's hung stop keeps no other waiting. */
  private async removeAll(): Promise<void> {
    await this.queue;
    await Promise.all([...this.removals, ...[...this.entered].map((id) => this.options.roster.remove(id))]);
  }

  private answer(event: RosterEvent): void {
    this.options.write(rosterEventLine(event));
  }

  private enqueue(command: AddCommand): void {
    const job: AddJob = { command, cancel: new AbortController() };
    this.pending.add(job);
    this.queue = this.queue.then(() => this.runAdd(job));
  }

  private async runAdd(job: AddJob): Promise<void> {
    const { roster } = this.options;
    const { command } = job;
    const { signal: cancelled } = job.cancel;
    try {
      cancelled.throwIfAborted();
      if (this.previousStart !== null) {
        const remaining = this.options.gapMs - (this.now() - this.previousStart);
        if (remaining > 0) await this.sleep(remaining, cancelled);
      }
      cancelled.throwIfAborted();
      await this.waitForSlot(job);
      cancelled.throwIfAborted();
      this.entered.add(command.id);
      const prepared = await untilCancelled(roster.prepare({ id: command.id, personaPath: command.persona, url: command.url }), cancelled);
      cancelled.throwIfAborted();
      const afterMs = this.previousStart === null ? null : this.now() - this.previousStart;
      roster.start(prepared, afterMs);
      this.previousStart = this.now();
      this.started.set(command.id, command.seq);
      this.answer({ event: "added", seq: command.seq, id: command.id });
    } catch (error) {
      const text = cancelled.aborted ? `${command.id} was removed before it started` : messageOf(error);
      this.answer({ event: "add-failed", seq: command.seq, id: command.id, error: text });
    } finally {
      this.pending.delete(job);
    }
  }

  /** Waits for the model queue's free slot for at most SLOT_WAIT_MS; a later start is logged once and goes on. */
  private async waitForSlot(job: AddJob): Promise<void> {
    const wait = new AbortController();
    const link = (): void => wait.abort(job.cancel.signal.reason);
    job.cancel.signal.addEventListener("abort", link, { once: true });
    try {
      const late = await Promise.race([
        this.options.whenFree(wait.signal).then(() => false),
        this.sleep(SLOT_WAIT_MS, wait.signal).then(() => true),
      ]);
      if (late) this.options.log(`no free model slot for ${SLOT_WAIT_MS} ms: ${job.command.id} starts anyway`);
    } finally {
      job.cancel.signal.removeEventListener("abort", link);
      wait.abort();
    }
  }

  private removeBot(id: string, seq: number): void {
    for (const job of this.pending) {
      if (job.command.id === id) job.cancel.abort(new Error(`${id} was removed before it started`));
    }
    // Forgotten at once: a run the remove ends must not answer `stopped` for an add of the same id made while the remove waits.
    this.started.delete(id);
    const removal = this.options.roster.remove(id).then((): void => {
      this.answer({ event: "removed", seq, id });
    });
    this.removals.add(removal);
    void removal.finally(() => this.removals.delete(removal));
  }
}

/** Serves the roster from `input` until the input ends or `signal` aborts (see RosterServer for each command's rules). */
export async function serveRoster<P>(options: ServeRosterOptions<P>): Promise<void> {
  const server = new RosterServer(options);
  const lines = createInterface({ input: options.input, crlfDelay: Infinity });
  const onAbort = (): void => { lines.close(); };
  if (options.signal.aborted) lines.close();
  else options.signal.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const line of lines) {
      if (line.trim() === "") continue;
      const command = parseRosterCommand(line);
      if (command === null) {
        options.log(`a line that is not a roster command is skipped: ${line}`);
        continue;
      }
      server.command(command);
    }
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    lines.close();
  }
  await server.finish();
}
