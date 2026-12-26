import { renameSync, writeFileSync } from "node:fs";
import type { ChatModel, ChatReply, ChatTurn, CompleteOptions, ModelLane } from "./chat-model.ts";
import { chatSlotsRefusal } from "./model-lanes.ts";
import { monotonicNow } from "./monotonic-clock.ts";
import { armTimeout } from "./wall-timers.ts";

/** Where the brain tells the monitor how busy the model is, next to the bots' folders (monitor "Model queue" panel). */
export const MODEL_QUEUE_FILE = "brain-model-queue.json";

const WRITE_INTERVAL_MS = 500;
const HISTORY_WINDOW_MS = 60 * 60_000;
const MAX_HISTORY_SAMPLES = 4_000;

/** What the file holds; times are epoch milliseconds. */
export interface QueueSnapshot {
  readonly at: number;
  readonly slots: number | null;
  readonly inFlight: number;
  readonly waiting: number;
  /** The most slots bot chat holds at once (0: no cap), and the calls of the chat lane running and held. */
  readonly chatSlots: number;
  readonly chatInFlight: number;
  readonly chatWaiting: number;
  /** How many running calls a person's line has taken a slot back from, since the brain started. */
  readonly takenBack: number;
  readonly byAgent: Readonly<Record<string, number>>;
  readonly history: readonly { readonly at: number; readonly inFlight: number }[];
  readonly starts: readonly { readonly id: string; readonly at: number }[];
}

export interface ModelQueueOptions {
  /** How many calls the model server runs at once (Ollama's OLLAMA_NUM_PARALLEL); null when unknown. */
  readonly slots: number | null;
  /**
   * The most slots bot chat may hold at once (default 0: no cap): a whole number, below `slots`, and 0 when the slots are
   * unknown. Refused with `[BAD_CHAT_SLOTS]` otherwise.
   */
  readonly chatSlots?: number;
  /** Where to write {@link QueueSnapshot}; null writes nothing. */
  readonly file: string | null;
  readonly now?: () => number;
  /** Told each take-back, and once when the file cannot be written (and again after a write worked in between). */
  readonly log?: (line: string) => void;
}

/** What a call asks for: its lane, and whether it is a person's line (urgent). */
interface CallKind {
  readonly lane: ModelLane;
  readonly urgent: boolean;
}

/** A call and its place in line: lower priority goes first, then a person's line, then the earlier ask. */
interface QueuedCall extends CallKind {
  readonly priority: number;
  /** Given when the call asks, held or not: a call taken back keeps its place. */
  readonly arrival: number;
  readonly agentId: string;
}

/** A call held for a slot. */
interface Waiter extends QueuedCall {
  readonly grant: () => void;
}

/** A running attempt a person's line may take back: aborting `back` ends the attempt, not the caller's call. */
interface Loan {
  readonly agentId: string;
  readonly lane: ModelLane;
  readonly back: AbortController;
}

/** A work call: the shared lane, never urgent. */
const SHARED_CALL: CallKind = { lane: "shared", urgent: false };

/**
 * Counts the model calls in flight across every agent of the brain process, and with the slots known holds the calls
 * beyond them itself, the person's line first (conv5, 2026-10-18: Ollama served its queue in its own order and a player's
 * line waited 28 s behind the bots' work; run 5, 2026-10-10: twelve bots at once waited 29-66 s behind three slots).
 *
 * Spec 2026-12-23-chat-lane D1-D4: of `slots`, at most `chatSlots` run bot chat at once (`chat` calls that are not
 * urgent: narration, another agent's line, conversation); a person's line (`urgent`) and `shared` calls (goals, work,
 * signs) take any idle slot, so work borrows the chat slot while no bot talks. A person's line that finds no idle slot
 * takes one back (`takeBack`): that attempt is aborted and the call asks again later. One held list, granted by priority,
 * then a person's line before bot chat, then arrival; a bot chat call over the cap is passed over. With `chatSlots` 0 or
 * the slots unknown nothing is capped or taken back.
 */
export class ModelQueue {
  private readonly slots: number | null;
  private readonly chatSlots: number;
  /** Every chat-lane call running: a person's line and bot chat. */
  private chatCount = 0;
  /** The bot chat calls running (chat lane, not urgent): the ones `chatSlots` caps. */
  private botChatCount = 0;
  private sharedCount = 0;
  /** The running attempts that may be taken back, or are being taken back, in the order they started. */
  private readonly loans = new Set<Loan>();
  private takenBackCount = 0;
  private file: string | null;
  /** Epoch milliseconds, for the snapshot's times. */
  private readonly now: () => number;
  /** For the time a call was held: a duration, so never the wall clock. */
  private readonly elapsed: () => number;
  private readonly byAgent = new Map<string, number>();
  private readonly history: { at: number; inFlight: number }[] = [];
  private readonly starts: { id: string; at: number }[] = [];
  private readonly freed: (() => void)[] = [];
  private readonly held: Waiter[] = [];
  private arrivals = 0;
  private count = 0;
  private lastWrite = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writeFailed = false;
  private readonly log: ((line: string) => void) | undefined;

  constructor(options: ModelQueueOptions) {
    this.log = options.log;
    this.slots = options.slots;
    this.chatSlots = options.chatSlots ?? 0;
    const refusal = chatSlotsRefusal(this.slots, this.chatSlots);
    if (refusal !== null) throw new Error(`[BAD_CHAT_SLOTS] ${refusal}`);
    this.file = options.file;
    this.now = options.now ?? Date.now;
    this.elapsed = options.now ?? monotonicNow;
  }

  /** The same model, every call counted for the agent while it runs. */
  track(model: ChatModel, agentId: string): ChatModel {
    return { name: model.name, complete: (turns, signal, options) => this.complete(model, agentId, turns, signal, options) };
  }

  /**
   * One tracked call: a slot, then the model. When a person's line takes the slot back, the call gets back in line at its
   * old place and asks the model the same turns again; it is not taken back twice. `waitMs` (on the reply or the
   * rejection) runs from the ask to the start of the last attempt, so it holds the model time thrown away.
   */
  private async complete(model: ChatModel, agentId: string, turns: readonly ChatTurn[], signal: AbortSignal, options?: CompleteOptions): Promise<ChatReply> {
    const asked = this.elapsed();
    const call: QueuedCall = { agentId, lane: options?.lane ?? "shared", urgent: options?.urgent === true, priority: options?.priority ?? 0, arrival: this.arrivals++ };
    let mayBeTaken = this.chatSlots > 0 && !call.urgent && options?.keep !== true;
    // A free slot is taken without yielding, so the model starts in the same tick as before the gate existed.
    let held = this.takeSlot(call, signal);
    let waitMs = 0;
    for (;;) {
      if (held !== null) {
        options?.queued?.();
        try {
          await held;
        } catch (error) {
          throw withHeldTime(error, this.elapsed() - asked);
        }
        waitMs = this.elapsed() - asked;
      }
      const loan: Loan | null = mayBeTaken ? { agentId, lane: call.lane, back: new AbortController() } : null;
      if (loan !== null) this.loans.add(loan);
      try {
        if (options?.granted !== undefined) {
          options.granted();
          signal.throwIfAborted();
        }
        const reply = await model.complete(turns, loan === null ? signal : AbortSignal.any([signal, loan.back.signal]), options);
        return this.slots === null ? reply : { ...reply, waitMs };
      } catch (error) {
        const taken = loan?.back.signal.aborted === true;
        // The caller's own stop comes first: its reason, not the take-back's.
        const reason: unknown = taken && signal.aborted ? signal.reason : error;
        if (!taken || signal.aborted) throw this.slots === null ? reason : withHeldTime(reason, waitMs);
        // Back in line before the slot goes (below), so nothing that waits for the lane to clear sees this call as over.
        held = this.hold(call, signal);
        mayBeTaken = false;
      } finally {
        if (loan !== null) this.loans.delete(loan);
        this.change(agentId, -1, call);
      }
    }
  }

  /**
   * Whether a call of `kind` may run now: slots unknown, or one is idle and (a bot chat call, with a cap) fewer than
   * `chatSlots` bot chat calls run.
   */
  private canRun(kind: CallKind): boolean {
    if (this.slots === null) return true;
    if (this.count >= this.slots) return false;
    return kind.lane === "shared" || kind.urgent || this.chatSlots === 0 || this.botChatCount < this.chatSlots;
  }

  /** Takes a slot at once (null) when one is free, else waits for it (`hold`). */
  private takeSlot(call: QueuedCall, signal: AbortSignal): Promise<void> | null {
    signal.throwIfAborted();
    // A held waiter that could run would go first, but grantFreeSlots runs at every release, so none does for long.
    if (this.canRun(call) && !this.held.some((waiter) => this.canRun(waiter))) {
      this.change(call.agentId, 1, call);
      return null;
    }
    return this.hold(call, signal);
  }

  /** Waits in line for a slot, a person's line taking one back; rejects with the signal's reason on abort. */
  private hold(call: QueuedCall, signal: AbortSignal): Promise<void> {
    const granted = new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        ...call,
        grant: () => {
          signal.removeEventListener("abort", onAbort);
          this.change(call.agentId, 1, call);
          resolve();
        },
      };
      const onAbort = (): void => {
        const index = this.held.indexOf(waiter);
        if (index >= 0) this.held.splice(index, 1);
        this.changed();
        // A held bot chat call that leaves can be the only one a skippable call waits for (`freeFor`).
        this.notifyFreed();
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.held.push(waiter);
      this.changed();
    });
    if (call.urgent) this.takeBack(call.agentId);
    return granted;
  }

  /**
   * A person's line that must wait gets a slot back (spec 2026-12-23-chat-lane D2): from the latest started work call
   * when work holds more than its own `slots - chatSlots`, else from the latest started bot chat call, else from none.
   * A call already being taken back counts no more and is not aborted again. The slot is free once its model lets go.
   */
  private takeBack(forAgentId: string): void {
    if (this.slots === null || this.chatSlots === 0) return;
    const leaving = [...this.loans].filter((loan) => loan.back.signal.aborted && loan.lane === "shared").length;
    const running = [...this.loans].filter((loan) => !loan.back.signal.aborted);
    const workBorrows = this.sharedCount - leaving > this.slots - this.chatSlots;
    const victim = (workBorrows ? running.findLast((loan) => loan.lane === "shared") : undefined) ?? running.findLast((loan) => loan.lane === "chat");
    if (victim === undefined) return;
    this.takenBackCount += 1;
    this.log?.(`model slot taken back from ${victim.agentId} for ${forAgentId}'s line`);
    victim.back.abort(new Error("model slot taken back for a person's line"));
  }

  /**
   * Lets the best waiter whose lane has room run, until none has: lowest priority, then a person's line (urgent) before
   * bot chat, then earliest arrival.
   */
  private grantFreeSlots(): void {
    for (;;) {
      let best = -1;
      for (let i = 0; i < this.held.length; i += 1) {
        const a = this.held[i]!;
        if (!this.canRun(a)) continue;
        const b = best < 0 ? undefined : this.held[best]!;
        if (b === undefined || a.priority < b.priority || (a.priority === b.priority && (a.urgent === b.urgent ? a.arrival < b.arrival : a.urgent))) best = i;
      }
      if (best < 0) return;
      this.held.splice(best, 1)[0]!.grant();
    }
  }

  inFlight(): number {
    return this.count;
  }

  /** Calls the brain holds for a slot. */
  waiting(): number {
    return this.held.length;
  }

  /** Whether a work call could start now: any idle slot, the chat one included (spec 2026-12-23-chat-lane D3). */
  free(): boolean {
    return this.canRun(SHARED_CALL);
  }

  /**
   * Whether `agentId` may start a model call that can be skipped (an opening, a gist). With the bot chat cap on: fewer
   * than `chatSlots` bot chat calls run and no chat call is held (spec 2026-12-23-chat-lane D4; the call then waits for
   * the first to end, ahead of work). Else with the slots known: a slot is idle; with them unknown (spec 2026-10-18
   * "Model use") none of its own calls in flight.
   */
  freeFor(agentId: string): boolean {
    if (this.slots === null) return !this.byAgent.has(agentId);
    if (this.chatSlots === 0) return this.free();
    return this.botChatCount < this.chatSlots && !this.held.some((waiter) => waiter.lane === "chat");
  }

  /** Whether `agentId` may start a skippable call within `ms`: true once `freeFor` holds, false on time-out or abort. */
  async freeWithin(agentId: string, ms: number, signal: AbortSignal): Promise<boolean> {
    using deadline = armTimeout(ms);
    const ready = (): boolean => (this.chatSlots > 0 ? this.freeFor(agentId) : this.free());
    try {
      await this.waitUntil(ready, AbortSignal.any([signal, deadline.signal]));
    } catch {
      return false;
    }
    return this.freeFor(agentId);
  }

  /** Resolves once a slot is idle (at once if one is); rejects when `signal` aborts. */
  whenFree(signal: AbortSignal): Promise<void> {
    return this.waitUntil(() => this.free(), signal);
  }

  /** Resolves once `ready()` holds (at once if it does), checked at every release and abort; rejects when `signal` aborts. */
  private waitUntil(ready: () => boolean, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (ready()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onFree = (): void => {
        if (!ready()) return;
        cleanup();
        resolve();
      };
      const onAbort = (): void => {
        cleanup();
        reject(signal.reason);
      };
      const cleanup = (): void => {
        signal.removeEventListener("abort", onAbort);
        const index = this.freed.indexOf(onFree);
        if (index >= 0) this.freed.splice(index, 1);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.freed.push(onFree);
    });
  }

  /** Records that an agent started, for the monitor's tick on the graph. */
  started(agentId: string): void {
    const at = this.now();
    this.starts.push({ id: agentId, at });
    this.prune(at);
    this.changed();
  }

  /** Sets the snapshot file when the queue has none (the launcher's brain learns its server folder from its first brain log), then writes it now. A second call is ignored. */
  useFile(path: string): void {
    if (this.file !== null) return;
    this.file = path;
    this.flush();
  }

  /** Writes the file now, whatever the interval. */
  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.write();
  }

  private change(agentId: string, by: 1 | -1, kind: CallKind): void {
    this.count += by;
    if (kind.lane === "chat") {
      this.chatCount += by;
      if (!kind.urgent) this.botChatCount += by;
    } else {
      this.sharedCount += by;
    }
    const mine = (this.byAgent.get(agentId) ?? 0) + by;
    if (mine > 0) this.byAgent.set(agentId, mine);
    else this.byAgent.delete(agentId);
    const at = this.now();
    this.history.push({ at, inFlight: this.count });
    this.prune(at);
    if (by < 0) {
      this.grantFreeSlots();
      this.notifyFreed();
    }
    this.changed();
  }

  /** Lets every waiter of `whenFree`, `freeWithin` look again at its condition. */
  private notifyFreed(): void {
    for (const onFree of [...this.freed]) onFree();
  }

  private prune(at: number): void {
    const oldest = at - HISTORY_WINDOW_MS;
    while (this.history.length > 0 && (this.history[0]!.at < oldest || this.history.length > MAX_HISTORY_SAMPLES)) this.history.shift();
    while (this.starts.length > 0 && this.starts[0]!.at < oldest) this.starts.shift();
  }

  /** At most one write per interval, the last change always following in a trailing write. */
  private changed(): void {
    if (this.file === null || this.timer !== null) return;
    const wait = WRITE_INTERVAL_MS - (this.now() - this.lastWrite);
    if (wait <= 0) {
      this.write();
      return;
    }
    this.timer = setTimeout(() => this.flush(), wait);
    this.timer.unref();
  }

  private write(): void {
    if (this.file === null) return;
    const at = this.now();
    this.lastWrite = at;
    const snapshot: QueueSnapshot = {
      at,
      slots: this.slots,
      inFlight: this.count,
      waiting: this.waiting(),
      chatSlots: this.chatSlots,
      chatInFlight: this.chatCount,
      chatWaiting: this.held.filter((waiter) => waiter.lane === "chat").length,
      takenBack: this.takenBackCount,
      byAgent: Object.fromEntries(this.byAgent),
      history: this.history,
      starts: this.starts,
    };
    // Whole file or nothing: the monitor reads it while the brain writes.
    // On a shared drive the rename can be refused (EPERM/EBUSY): the monitor's graph is not worth a failed model call or
    // a dead timer, so the failure is logged once and the next write tries again.
    try {
      writeFileSync(`${this.file}.tmp`, JSON.stringify(snapshot));
      renameSync(`${this.file}.tmp`, this.file);
    } catch (error) {
      if (!this.writeFailed) this.log?.(`model queue file not written, retrying at the next change: ${String(error)}`);
      this.writeFailed = true;
      return;
    }
    this.writeFailed = false;
  }
}

/**
 * The rejection of a call that waited for a slot (held and then aborted, or failed after its grant): its reason with the
 * time it was held (`waitMs`). An `Error` other than a `DOMException` keeps its class and message through a derived
 * object: a new one per call, since the reason is shared by every call on the signal and a second held call would
 * overwrite the first's time. A `DOMException` (what `controller.abort()` and `AbortSignal.timeout` give) and any other
 * value become an Error whose `message` and `name` are read from the real reason: a DOMException's getters refuse a
 * derived object.
 */
function withHeldTime(reason: unknown, heldMs: number): unknown {
  if (reason instanceof Error && !(reason instanceof DOMException)) return Object.create(reason, { waitMs: { value: heldMs, enumerable: true } });
  const fields: { message?: unknown; name?: unknown } = typeof reason === "object" && reason !== null ? reason : {};
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
  const message = text(fields.message) ?? String(reason);
  const name = text(fields.name) ?? "Error";
  return Object.assign(new Error(message, { cause: reason }), { name, waitMs: heldMs });
}

export interface StaggerOptions {
  /** Least time between one start and the next; 0 starts them all at once. */
  readonly gapMs: number;
  /** Also wait until a model slot is free before each start after the first; null does not wait for the queue. */
  readonly whenFree: ((signal: AbortSignal) => Promise<void>) | null;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  /** Replaced in tests. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Starts the agents in order: the first at once, each next after `gapMs` from the previous start and, when asked, once
 * the model queue has a free slot (both). `start` gets the time since the previous start (null for the first). A
 * shutdown while waiting stops the rest quietly.
 */
export async function startStaggered<T>(
  agents: readonly T[],
  start: (agent: T, afterMs: number | null) => void,
  options: StaggerOptions,
): Promise<void> {
  const now = options.now ?? monotonicNow;
  const sleep = options.sleep ?? abortableSleep;
  let previous: number | null = null;
  try {
    for (const agent of agents) {
      if (previous !== null) {
        const remaining = options.gapMs - (now() - previous);
        if (remaining > 0) await sleep(remaining, options.signal);
        if (options.whenFree !== null) await options.whenFree(options.signal);
      }
      const at = now();
      start(agent, previous === null ? null : at - previous);
      previous = at;
    }
  } catch (error) {
    if (!options.signal.aborted) throw error;
  }
}
