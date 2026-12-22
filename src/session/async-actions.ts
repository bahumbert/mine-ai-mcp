import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Action, ActionOutput } from "../actions/action.js";
import type { SqlBotData } from "../bot-data/sql-bot-data.js";
import { findExecutionOp, loadOpenExecutionsOp, writeExecutionsOp } from "../bot-data/operations/executions.js";
import type { ActionRunner } from "./action-runner.js";
import { progressChange, type Progress } from "./progress.js";
import type { RequestSnapshot } from "./request.js";

export const submissionMetadataSchema = z.object({
  submission_id: z.string().trim().min(1).max(200),
  wait_timeout_ms: z.number().int().min(0).max(120000).optional().describe("Optionally wait after admission until completion or this timeout. Returns the full result or pending progress. Omit for an immediate accepted handle; zero polls immediately. Timeout or caller cancellation never cancels admitted work."),
});
export type SubmissionMetadata = z.output<typeof submissionMetadataSchema>;
export const waitForActionInputSchema = z.strictObject({ action_id: z.string().min(1), timeout_ms: z.number().int().min(0).max(120000) });
export const cancelActionInputSchema = z.strictObject({ action_id: z.string().min(1), reason: z.string().trim().min(1).max(512) });
export const WAIT_FOR_ACTION_DESCRIPTION = "Wait for a specific action to settle or timeout_ms to elapse. Timeout leaves the action running. Zero reads immediately. Returning the full final output releases the result gate for the next foreground submission. Pending waits do not.";
export const CANCEL_ACTION_DESCRIPTION = "Request cancellation of the specified objective. Necessary survival work may continue until safe release. Wait for its final result before starting another action.";
export const refusalSchema = z.strictObject({
  state: z.literal("refused"), code: z.string(), error: z.string(),
  activeActionId: z.string().optional(), unretrievedActionId: z.string().optional(),
});
export const acceptanceSchema = z.strictObject({
  state: z.literal("accepted"), actionId: z.string(), action: z.string(), admittedAt: z.string(),
});
export type Refusal = z.output<typeof refusalSchema>;
export type Acceptance = z.output<typeof acceptanceSchema>;
export type LiveProgress = { actionId: string; action: string; progress: Progress; request: RequestSnapshot | null };
export type WaitOutcome = Refusal | {
  state: "pending"; wakeReason: "timeout"; actionId: string;
  progress: LiveProgress; duringWait: ReturnType<typeof progressChange>;
} | {
  state: "settled"; wakeReason: "settled"; actionId: string; output: ActionOutput<string, import("../actions/action.js").ActionResult>;
} | { state: "storage_failed"; actionId: string; error: string; output: ActionOutput<string, import("../actions/action.js").ActionResult> };

type Output = ActionOutput<string, import("../actions/action.js").ActionResult>;

/** One execution row as the store holds it. */
export interface ExecutionRecord {
  actionId: string;
  submissionId: string;
  action: string;
  arguments: unknown;
  admittedAt: string;
  requestId: number;
  rationale: string | null;
  resultRetrieved: boolean;
  checkpoint: LiveProgress | null;
  terminal: { output: Output } | null;
}

interface Execution {
  record: ExecutionRecord;
  settled: Promise<void>;
  settle(): void;
  persistenceError: string | null;
  listeners: Set<() => void>;
  dirty: boolean;
  /** Resolves once the admission row is written (null) or the admission failed (its refusal). */
  admission: Promise<Refusal | null>;
  /** Resolves once the physical run has ended, whatever its outcome. */
  physicalEnd: Promise<void>;
  /** True once the admission row is stored: no other row of this execution is written before it. */
  recorded: boolean;
  /** Set when the admission failed: the execution is gone from memory and a wait still pending on it answers this. */
  withdrawal: Refusal | null;
  /** The last write issued and not yet answered; a later persist waits for it before it decides. */
  writing: Promise<void> | null;
}

function execution(record: ExecutionRecord, recorded = true): Execution {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  if (record.terminal) settle();
  return {
    record, settled, settle, persistenceError: null, listeners: new Set(), dirty: false,
    admission: Promise.resolve(null), physicalEnd: Promise.resolve(), recorded, withdrawal: null, writing: null,
  };
}
/** The output as it will be stored: a copy the store can hold, or an error saying it cannot be. */
function storableOutput(output: Output): Output {
  const copy = structuredClone(output);
  JSON.stringify(copy);
  return copy;
}
function lookupFailed(error: unknown, retry: string): Refusal {
  return refused("EXECUTION_LOOKUP_FAILED", `${reason(error)} ${retry}; the execution itself is unchanged.`);
}
function reason(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function refused(code: string, error: string): Refusal { return { state: "refused", code, error }; }

/** Settled executions whose result was retrieved stay in memory up to this many; older ones are read back from the store. */
export const SETTLED_EXECUTIONS_IN_MEMORY = 50;

function parseExecutionRecord(json: unknown): ExecutionRecord {
  // Earlier development records used a caller acknowledgement and receipt.
  const { acknowledged, terminal, ...record } = JSON.parse(String(json));
  return { ...record, resultRetrieved: record.resultRetrieved ?? acknowledged ?? false,
    terminal: terminal ? { output: terminal.output } : null } as ExecutionRecord;
}

/** Durable execution rows are separate from the log of individual MCP calls. */
export class ExecutionStore {
  constructor(private readonly data: SqlBotData, private readonly botId: string) {}
  async findByAction(actionId: string): Promise<ExecutionRecord | undefined> {
    return this.#find({ kind: "action", id: actionId });
  }
  async findBySubmission(submissionId: string): Promise<ExecutionRecord | undefined> {
    return this.#find({ kind: "submission", id: submissionId });
  }
  async write(records: readonly ExecutionRecord[]): Promise<void> {
    await this.data.run(writeExecutionsOp, {
      botId: this.botId,
      records: records.map((record) => ({ actionId: record.actionId, submissionId: record.submissionId, json: JSON.stringify(record) })),
    });
  }
  async #find(key: { kind: "action" | "submission"; id: string }): Promise<ExecutionRecord | undefined> {
    const json = await this.data.run(findExecutionOp, { botId: this.botId, key });
    return json === null ? undefined : parseExecutionRecord(json);
  }
}

/**
 * Rows still open at a start: not settled, or settled with a result nobody retrieved. Read once, before the runtime
 * starts; a failure here stops the start.
 */
export async function openExecutionRecords(data: SqlBotData, botId: string): Promise<ExecutionRecord[]> {
  const rows = await data.run(loadOpenExecutionsOp, { botId });
  return rows.map((json) => parseExecutionRecord(json));
}

/** The cause a row left open by a previous runtime is settled with at a start. */
const PREVIOUS_RUNTIME_CAUSE = "Previous runtime ended before recording settlement. World effects are unknown; execution was not replayed.";
/** The cause an open row read back from the store is settled with: its admission was written, its answer was lost. */
const STORE_LOST_ANSWER_CAUSE = "The store lost this action's answer while it was admitted; it does not run. World effects are unknown; execution was not replayed.";

/** An open row's terminal: its world effects are unknown and it is never replayed. `cause` is the sentence after the tag. */
function interruptedTerminal(record: ExecutionRecord, cause: string): { output: Output } {
  const last = record.checkpoint?.progress;
  return {
    output: {
      action: record.action, durationMs: last?.elapsedMs ?? 0,
      result: { kind: "runtime_failure", status: "failed", error: `[RUNTIME_INTERRUPTED] ${cause}` },
      ...(last ? { progress: { ...last, state: "settled",
        positionAgeMs: last.positionSampledAt ? Math.max(0, Date.now() - Date.parse(last.positionSampledAt)) : null,
        movementCoverage: { complete: false, discontinuities: [...last.movementCoverage.discontinuities, "runtime_interrupted"] } } } : {}),
    },
  };
}

/** One logical execution service per bot, shared by disposable MCP connections. */
export class AsyncActions {
  readonly #records = new Map<string, Execution>();
  readonly #submissions = new Map<string, Execution>();
  /** Retrieved, settled executions in memory, least recently used first. */
  readonly #recent = new Set<string>();
  #active: Execution | null = null;
  #checkpointTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    readonly runner: ActionRunner,
    private readonly run: ActionRunner["run"],
    private readonly store?: Pick<ExecutionStore, "findByAction" | "findBySubmission" | "write">,
    openRecords: readonly ExecutionRecord[] = [],
  ) {
    for (const loaded of openRecords) {
      const interrupted = !loaded.terminal;
      const record = interrupted ? { ...loaded, terminal: interruptedTerminal(loaded, PREVIOUS_RUNTIME_CAUSE) } : loaded;
      const retained = execution(record);
      this.#records.set(record.actionId, retained);
      this.#submissions.set(record.submissionId, retained);
      if (interrupted) {
        retained.dirty = true;
        void this.#persist(retained);
      }
    }
  }

  async submit(action: Action, input: unknown, metadata: SubmissionMetadata, requestId: number, rationale: string | null = null): Promise<Acceptance | Refusal> {
    let parsed: unknown;
    try { parsed = action.parse(input); }
    catch (error) { return refused("INVALID_ARGUMENTS", reason(error)); }
    // Memory first. A store read is awaited only on a memory miss, and the memory is read again after it: a concurrent
    // submit that claimed this submission_id meanwhile is the one this submit answers for.
    let previous: Execution | Refusal | undefined = this.#submissions.get(metadata.submission_id);
    if (!previous) {
      const stored = await this.#storedBySubmission(metadata.submission_id);
      previous = this.#submissions.get(metadata.submission_id) ?? stored;
    }
    if (previous && "state" in previous) return previous;
    if (previous) {
      const failed = await previous.admission;
      if (failed) return failed;
      return previous.record.action === action.name && isDeepStrictEqual(previous.record.arguments, parsed)
        ? this.#acceptance(previous.record)
        : refused("SUBMISSION_CONFLICT", "This submission_id already identifies different action arguments.");
    }
    const refusal = this.#admissionRefusal();
    if (refusal) return refusal;
    // Claim the runner and the id synchronously, before any further await, then start the action at once.
    const record: ExecutionRecord = {
      actionId: randomUUID(), submissionId: metadata.submission_id, action: action.name,
      arguments: structuredClone(parsed), admittedAt: new Date().toISOString(), requestId, rationale,
      resultRetrieved: false, checkpoint: null, terminal: null,
    };
    const admitted = execution(record, false);
    this.#records.set(record.actionId, admitted);
    this.#submissions.set(record.submissionId, admitted);
    this.#active = admitted;
    // One synchronous stretch, no await: the admission row is issued first, then the run starts. Once the store has its
    // own thread, the row survives a main thread that stalls in the action's first stretch, and the next start
    // reads it as RUNTIME_INTERRUPTED; calling run synchronously also reserves the physical runner before another
    // admission can interleave. A failed write withdraws the execution and cancels that run.
    admitted.admission = this.#admit(admitted);
    const outcome = this.#start(action, input, requestId, record.actionId);
    admitted.physicalEnd = outcome.then(() => undefined, () => undefined);
    record.checkpoint = this.#live(admitted);
    this.#startCheckpoints(admitted);
    void this.#settleWhenDone(admitted, action, outcome);
    const failed = await admitted.admission;
    if (failed) return failed;
    return this.#acceptance(record);
  }

  async wait(actionId: string, timeoutMs: number, signal?: AbortSignal): Promise<WaitOutcome> {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 120000) return refused("INVALID_ARGUMENTS", "timeout_ms must be an integer from 0 to 120000.");
    const retained = this.#records.get(actionId) ?? await this.#storedByAction(actionId, "Retry wait_for_action");
    if (!retained) return refused("ACTION_NOT_FOUND", "No execution with this action ID exists for this bot.");
    if ("state" in retained) return retained;
    signal?.throwIfAborted();
    const before = this.#live(retained);
    if (!retained.record.terminal && timeoutMs > 0) await this.#untilSettled(retained, timeoutMs, signal);
    signal?.throwIfAborted();
    const terminal = retained.record.terminal;
    if (terminal) {
      if (!(await this.#persist(retained))) return { state: "storage_failed", actionId, error: retained.persistenceError!, output: structuredClone(terminal.output) };
      if (!retained.record.resultRetrieved) {
        try { await this.store?.write([{ ...retained.record, resultRetrieved: true }]); }
        catch (error) {
          retained.persistenceError = reason(error);
          return { state: "storage_failed", actionId, error: retained.persistenceError, output: structuredClone(terminal.output) };
        }
        retained.record.resultRetrieved = true;
        retained.persistenceError = null;
      }
      this.#keepRecent(retained);
      return { state: "settled", wakeReason: "settled", actionId, output: structuredClone(terminal.output) };
    }
    if (retained.withdrawal) return { ...retained.withdrawal };
    const after = this.#live(retained);
    if (!before || !after) return refused("PROGRESS_UNAVAILABLE", "Execution is admitted but its initial progress snapshot is unavailable.");
    return {
      state: "pending", wakeReason: "timeout", actionId, progress: after,
      duringWait: progressChange(before.progress, after.progress, before.request?.evidence ?? null, after.request?.evidence ?? null),
    };
  }

  async cancel(actionId: string, reason: string) {
    const retained = this.#records.get(actionId) ?? await this.#storedByAction(actionId, "Retry cancel_action");
    if (!retained) return refused("ACTION_NOT_FOUND", "No execution with this action ID exists for this bot.");
    if ("state" in retained) return retained;
    if (retained.record.terminal) return { state: "settled" as const, actionId };
    return { state: "cancellation_requested" as const, actionId, cancellation: this.runner.cancelRequest(actionId, reason) };
  }

  status() {
    const unread = [...this.#records.values()].find((item) => item.record.terminal && !item.record.resultRetrieved);
    return {
      active: this.#active ? this.#live(this.#active) : null,
      awaitingResult: unread ? { actionId: unread.record.actionId, action: unread.record.action } : null,
      storageError: this.#active?.persistenceError ?? unread?.persistenceError ?? null,
    };
  }

  async settled(): Promise<void> { await this.#active?.settled; }

  #admissionRefusal(): Refusal | null {
    if (!this.runner.ownership().connected) return refused("RUNTIME_UNAVAILABLE", "The bot connection has ended.");
    if (this.#active || this.runner.status().busy) return {
      ...refused("ACTION_BUSY", `No new action started; body owner: ${this.runner.ownership().current ?? "request settling"}. ${this.#active ? "Call wait_for_action with activeActionId to retrieve its result." : "Wait for physical ownership to become available."}`),
      ...(this.#active ? { activeActionId: this.#active.record.actionId } : {}),
    };
    const owed = [...this.#records.values()].find((item) => !item.record.resultRetrieved);
    if (owed) return {
      ...refused("RESULT_NOT_RETRIEVED", "No new action started. Call wait_for_action with unretrievedActionId to retrieve the preceding full result."),
      unretrievedActionId: owed.record.actionId,
    };
    return null;
  }
  /** Starts the run. A run that throws in its first stretch is a failed run: the execution settles with that failure. */
  #start(action: Action, input: unknown, requestId: number, actionId: string): ReturnType<ActionRunner["run"]> {
    try { return this.run(action, input, undefined, requestId, actionId); }
    catch (error) { return Promise.reject(error) as ReturnType<ActionRunner["run"]>; }
  }
  /** Writes the admission row. The write is issued at once, in call order with the store's other calls. */
  #admit(admitted: Execution): Promise<Refusal | null> {
    const write = (async () => { await this.store?.write([admitted.record]); })();
    return write.then(
      () => { admitted.recorded = true; return null; },
      (error: unknown) => {
        const failure = this.#withdraw(admitted, reason(error));
        return admitted.physicalEnd.then(() => failure);
      },
    );
  }
  /** A failed admission forgets the execution, cancels its run and answers with the refusal. */
  #withdraw(admitted: Execution, cause: string): Refusal {
    this.#records.delete(admitted.record.actionId);
    if (this.#submissions.get(admitted.record.submissionId) === admitted) this.#submissions.delete(admitted.record.submissionId);
    if (this.#active === admitted) this.#release();
    // Id-guarded: a run already over, or a later run, is never cancelled, and a reflex that took the body is never aborted (T13).
    this.runner.cancelRequest(admitted.record.actionId, `The action was not admitted: ${cause}`);
    admitted.withdrawal = refused("ADMISSION_STORAGE_FAILED", `The action started before its admission was stored (${cause}); the world may have changed. Check view_status before retrying with the same submission_id.`);
    return admitted.withdrawal;
  }
  #release(): void {
    if (this.#checkpointTimer) clearInterval(this.#checkpointTimer);
    this.#checkpointTimer = null;
    this.#active = null;
  }
  #startCheckpoints(admitted: Execution): void {
    this.#checkpointTimer = setInterval(() => {
      if (!admitted.recorded) return;
      admitted.record.checkpoint = this.#live(admitted);
      admitted.dirty = true;
      void this.#persist(admitted);
    }, 5000);
    this.#checkpointTimer.unref();
  }
  /** Settles the execution whatever goes wrong: the timer, the body and the waiters are released even if storing the output throws. */
  async #settleWhenDone(admitted: Execution, action: Action, outcome: ReturnType<ActionRunner["run"]>): Promise<void> {
    let output: Output;
    try { output = action.outputSchema.parse(await outcome); }
    catch (error) { output = this.#failedOutput(action, "EXECUTION_FAILED", error); }
    try {
      // A withdrawn execution never gets a terminal state, so it never writes one.
      if ((await admitted.admission) === null) {
        try { admitted.record.terminal = { output: storableOutput(output) }; }
        catch (error) { admitted.record.terminal = { output: this.#failedOutput(action, "EXECUTION_OUTPUT_UNSTORABLE", error) }; }
        admitted.dirty = true;
      }
    } finally {
      // Body and waiters are released first: a slow or wedged terminal write never holds them. The admission write is
      // awaited above on purpose (the acceptance waits for its commit, spec D2); a lost store worker rejects it.
      if (this.#active === admitted) this.#release();
      admitted.settle();
      this.#notifyWaiters(admitted);
    }
    // Issues the terminal write at once: the store is one first-in first-out queue, so it lands after a checkpoint write
    // in flight. A wait waits for it.
    if (admitted.dirty) void this.#write(admitted);
  }
  #failedOutput(action: Action, code: string, cause: unknown): Output {
    return { action: action.name, durationMs: this.runner.progress()?.elapsedMs ?? 0,
      result: { kind: "runtime_failure", status: "failed", error: `[${code}] ${reason(cause)}` } };
  }
  /** A waiter whose listener throws never stops the others. */
  #notifyWaiters(admitted: Execution): void {
    const listeners = [...admitted.listeners];
    admitted.listeners.clear();
    for (const listener of listeners) {
      try { listener(); } catch { /* that waiter's own cleanup failed; its wait still ends by its timeout */ }
    }
  }
  #untilSettled(retained: Execution, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        retained.listeners.delete(finish);
        try { signal?.removeEventListener("abort", abort); }
        catch { /* The signal's own cleanup failed; the wait has ended (2026-11-15). */ }
      };
      const finish = () => { if (done) return; done = true; try { cleanup(); } finally { resolve(); } };
      const abort = () => { if (done) return; done = true; try { cleanup(); } finally { reject(signal?.reason); } };
      const timer = setTimeout(finish, timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      retained.listeners.add(finish);
      if (retained.record.terminal) finish();
      if (signal?.aborted) abort();
    });
  }
  async #storedByAction(actionId: string, retry: string): Promise<Execution | Refusal | undefined> {
    try {
      const record = await this.store?.findByAction(actionId);
      return record ? this.#cacheStored(record) : undefined;
    } catch (error) { return lookupFailed(error, retry); }
  }
  async #storedBySubmission(submissionId: string): Promise<Execution | Refusal | undefined> {
    try {
      const record = await this.store?.findBySubmission(submissionId);
      return record ? this.#cacheStored(record) : undefined;
    } catch (error) { return lookupFailed(error, "Retry the same submission"); }
  }
  /**
   * A row read back from the store re-enters memory; a retrieved one counts as the most recently used. A row with no
   * terminal is no running execution: it is settled as interrupted here, and that terminal is written without waiting.
   */
  #cacheStored(record: ExecutionRecord): Execution {
    const cached = this.#records.get(record.actionId);
    if (cached) return cached;
    const open = !record.terminal;
    const stored = execution(open ? { ...record, terminal: interruptedTerminal(record, STORE_LOST_ANSWER_CAUSE) } : record);
    this.#records.set(record.actionId, stored);
    this.#submissions.set(record.submissionId, stored);
    if (open) {
      stored.dirty = true;
      void this.#persist(stored);
    }
    this.#keepRecent(stored);
    return stored;
  }
  /** With a store, only the most recent retrieved executions stay in memory; older ones are looked up on demand. */
  #keepRecent(retained: Execution): void {
    if (!this.store || !retained.record.terminal || !retained.record.resultRetrieved) return;
    this.#recent.delete(retained.record.actionId);
    this.#recent.add(retained.record.actionId);
    while (this.#recent.size > SETTLED_EXECUTIONS_IN_MEMORY) {
      const oldest = this.#recent.values().next().value as string;
      this.#recent.delete(oldest);
      const evicted = this.#records.get(oldest);
      this.#records.delete(oldest);
      if (evicted) this.#submissions.delete(evicted.record.submissionId);
    }
  }
  #acceptance(record: ExecutionRecord): Acceptance {
    return { state: "accepted", actionId: record.actionId, action: record.action, admittedAt: record.admittedAt };
  }
  #live(retained: Execution): LiveProgress | null {
    const progress = this.runner.progress();
    if (retained === this.#active && progress) return structuredClone({
      actionId: retained.record.actionId, action: retained.record.action, progress, request: this.runner.request(),
    });
    return retained.record.checkpoint ? structuredClone(retained.record.checkpoint) : null;
  }
  /**
   * Writes the record when it changed. A write already in flight is waited for first, so a caller never answers before
   * the row it depends on is stored. Never rejects: a failure is kept on the execution and reported by the caller.
   */
  async #persist(retained: Execution): Promise<boolean> {
    if (retained.writing) await retained.writing.then(() => undefined, () => undefined);
    return this.#write(retained);
  }
  /** Issues the write now, without waiting for one in flight: the store's queue keeps the order. */
  async #write(retained: Execution): Promise<boolean> {
    if (!retained.dirty) return true;
    retained.dirty = false;
    const write = (async () => { await this.store?.write([retained.record]); })();
    retained.writing = write;
    try { await write; retained.persistenceError = null; return true; }
    catch (error) { retained.dirty = true; retained.persistenceError = reason(error); return false; }
    finally { if (retained.writing === write) retained.writing = null; }
  }
}
