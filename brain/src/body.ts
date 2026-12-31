import { sleepMs } from "./wall-timers.ts";
import { elapsedSince, monotonicNow } from "./monotonic-clock.ts";
import { MAX_KEEP_CELLS } from "../../src/actions/build-structure/contract.ts";
import { withPlaceSaid } from "./relations/places.ts";
import { errorCode, type ActionStatus, type BotRuntime, type ForegroundState, type ForegroundTool, type Position } from "./runtime-client.ts";
import { restartedError } from "./runtime-errors.ts";

/** How long one MCP wait may block; also the reaction time to stop, speech, and re-plan checks. */
export const WAIT_SLICE_MS = 1_000;

/** Longest wait for a survival reflex to hand the body back before an action is reported as refused. */
export const REFLEX_WAIT_MS = 30_000;

/**
 * How often a cancel is sent again to an action that stays pending, and how long after the first cancel the step is
 * given back as failed. Live 2026-10-11 (orders test, Vex): a collect_block stayed `stopping` for 6 minutes after one
 * cancel, and the brain waited for it, deaf to "stop", to the no-gain stop and to a new order.
 */
export const RECANCEL_MS = 5_000;
export const STOP_GIVE_UP_MS = 30_000;

export interface StopPace {
  readonly recancelMs: number;
  readonly giveUpMs: number;
}

/**
 * What a lost Minecraft connection or a runtime whose bot connection has ended answers: the call was not done and the body
 * restarted under it, so the step is a restart (thrown), not a failed step.
 */
const RESTART_CODES: ReadonlySet<string> = new Set(["MINECRAFT_DISCONNECTED", "RUNTIME_UNAVAILABLE"]);

function throwIfRestart(tool: ForegroundTool, code: string | null): void {
  if (code !== null && RESTART_CODES.has(code)) throw restartedError(tool);
}

const GAVE_UP = Symbol("gave up");
const WOKEN = Symbol("woken");

/** `send_message` refuses longer lines. */
const MAX_CHAT_LENGTH = 256;

/** A whisper is one `/tell <name> ` command: the longest header leaves this much (src/actions/send-message/contract.ts). */
const MAX_WHISPER_LENGTH = 233;
/** `/shout ` takes seven of the 256 characters (`send_message`). */
const MAX_SHOUT_LENGTH = 249;

/** The foreground tools that only write or drop memory notes: they move nothing. */
export const MEMORY_TOOLS: ReadonlySet<ForegroundTool> = new Set<ForegroundTool>(["note_save", "note_delete"]);

export interface ActOutcome {
  readonly status: ActionStatus | "refused";
  readonly error: string | null;
  /** The runtime refusal code, or the action contract's outcome code. */
  readonly code: string | null;
  /** The body cancelled the action itself: to speak, or because `interruptWhen` asked to. */
  readonly preempted: boolean;
  /** The action's whole result, when the runtime returned one. */
  readonly result?: Readonly<Record<string, unknown>>;
  /** How far the action had come when it ended, by its own checkpoint: what a cut one with no result still tells. */
  readonly checkpoint?: Readonly<Record<string, unknown>>;
  /** It was stopped before it was sent: the bot did nothing. */
  readonly unsent?: true;
}

export interface ActOptions {
  /** Aborting cancels the running action; the outcome is then `cancelled`. */
  readonly signal?: AbortSignal;
  /** Checked between wait slices; true cancels the action as preempted (e.g. the followed player moved away). */
  readonly interruptWhen?: () => Promise<boolean>;
}

/** How fast the character types (owner, 2026-09-30: instant replies read as a machine). */
export interface TypingPace {
  readonly msPerChar: number;
  /** A long line never waits longer than this. */
  readonly maxMs: number;
  /** Wait for typing time; injectable so a test clock advances the same wait as the body. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** About eight characters a second, a quick typist; thinking time already spent counts as typing. */
export const HUMAN_TYPING: TypingPace = { msPerChar: 120, maxMs: 6_000 };
export const INSTANT_TYPING: TypingPace = { msPerChar: 0, maxMs: 0 };

/**
 * The single owner of a bot's foreground slot.
 *
 * The runtime runs one body-locking task at a time and refuses the next one (`ACTION_BUSY`): the body serialises
 * every foreground call and always retrieves each result so the runtime never answers `RESULT_NOT_RETRIEVED`. Chat
 * does not take the body (`send_message` runs beside the foreground action), so speaking never stops or waits for
 * the work in progress; lines keep their order.
 */
export class Body {
  private queue: Promise<unknown> = Promise.resolve();
  private speech: Promise<unknown> = Promise.resolve();
  /**
   * Told about every foreground action once it ends, with how long it ran (the time per activity counts it) and how it
   * ended (null: the run threw; the death watch reads a `cancelled` one).
   */
  onAction: ((tool: ForegroundTool, input: Readonly<Record<string, unknown>>, ms: number, outcome: ActOutcome | null) => void) | null = null;
  /** Asked before each submit of an action, a resubmit included; true: the action is not sent. */
  beforeSubmit: ((tool: ForegroundTool) => Promise<boolean>) | null = null;
  /**
   * The standing cells of the village wall at its last read (plan 2026-12-23-collab-s5-walls Task 24). A `build_structure`
   * keeps them, so its routes never dig the wall; null or none: the input goes unchanged.
   */
  wallCells: (() => readonly Position[]) | null = null;

  constructor(private readonly runtime: BotRuntime, private readonly log: (line: string) => void, private readonly typing: TypingPace = HUMAN_TYPING, private readonly pace: StopPace = { recancelMs: RECANCEL_MS, giveUpMs: STOP_GIVE_UP_MS }) {}

  act(tool: ForegroundTool, input: Readonly<Record<string, unknown>>, rationale: string, options: ActOptions = {}): Promise<ActOutcome> {
    return this.exclusive(async () => {
      const started = monotonicNow();
      let outcome: ActOutcome | null = null;
      try {
        outcome = await this.run(tool, this.withWallKeep(tool, input), rationale, options);
        return outcome;
      } finally {
        this.onAction?.(tool, input, elapsedSince(started), outcome);
      }
    });
  }

  /** A build's input with the standing wall cells in its keep; any other tool, or no wall, gets its input back as it is. */
  private withWallKeep(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
    if (tool !== "build_structure" || this.wallCells === null) return input;
    const wall = this.wallCells();
    return wall.length === 0 ? input : { ...input, keep: keepCells(input, wall) };
  }

  /**
   * Says an answer as one chat line, or two when it is long (`toChatLines`), each after as long as typing it would take
   * counted from `since` (a `monotonicNow()` reading of when the message it answers was heard); with `to`, as a whisper
   * to that player. With `place`, the last line ends with it, whole: the words are cut to leave it room. Empty text says
   * nothing. Resolves once the runtime settled the last line.
   */
  say(text: string, since = monotonicNow(), to?: string, shout = false, place?: Position): Promise<void> {
    // A whisper is private: with a target, a shout is a plain whisper.
    const shouted = shout && to === undefined;
    const limit = to !== undefined ? MAX_WHISPER_LENGTH : shouted ? MAX_SHOUT_LENGTH : MAX_CHAT_LENGTH;
    const messages = toChatLines(text, place === undefined ? limit : limit - withPlaceSaid("", place).length);
    if (messages.length === 0) return Promise.resolve();
    if (place !== undefined) messages.push(withPlaceSaid(messages.pop()!, place));
    const line = this.speech.then(async () => {
      let from = since;
      for (const message of messages) {
        const wait = Math.min(message.length * this.typing.msPerChar, this.typing.maxMs) - (monotonicNow() - from);
        if (wait > 0) await (this.typing.sleep ?? sleepMs)(wait);
        const outcome = await this.runtime.say(message, to, shouted);
        if (outcome.status !== "succeeded") this.log(`say failed (${outcome.status}): ${outcome.error ?? ""}`);
        from = monotonicNow();
      }
    });
    this.speech = line.catch(() => undefined);
    return line;
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async run(tool: ForegroundTool, input: Readonly<Record<string, unknown>>, rationale: string, options: ActOptions): Promise<ActOutcome> {
    let state = await this.submit(tool, input, rationale, options.signal);
    if (state === null) return { status: "cancelled", error: "stopped before it started", code: null, preempted: false, unsent: true };
    let cancelled = false;
    let preempted = false;
    let cancelledAt = 0;
    let lastCancel = 0;
    while (state.state === "pending") {
      if (!cancelled) {
        const stop = options.signal?.aborted === true;
        if (stop || (options.interruptWhen !== undefined && await options.interruptWhen())) {
          cancelled = true;
          preempted = !stop;
          cancelledAt = lastCancel = monotonicNow();
          await this.runtime.cancel(state.actionId, stop ? "Stopped by the agent." : "Re-planning.");
        }
      } else {
        const waited = monotonicNow() - cancelledAt;
        if (waited >= this.pace.giveUpMs) {
          this.log(`${tool} ${state.actionId} did not stop ${Math.round(waited / 1_000)} s after its cancel; giving the step back`);
          return { status: "failed", error: `the action did not stop ${Math.round(waited / 1_000)} s after it was cancelled`, code: null, preempted };
        }
        if (monotonicNow() - lastCancel >= this.pace.recancelMs) {
          lastCancel = monotonicNow();
          await this.runtime.cancel(state.actionId, "Stopped by the agent.");
        }
      }
      const slice = await this.waitSlice(state.actionId, cancelled ? cancelledAt + this.pace.giveUpMs : null, options.signal);
      if (slice === WOKEN) continue;
      if (slice === GAVE_UP) {
        const waited = monotonicNow() - cancelledAt;
        this.log(`${tool} did not answer ${Math.round(waited / 1_000)} s after its cancel; giving the step back`);
        return { status: "failed", error: `the action did not stop ${Math.round(waited / 1_000)} s after it was cancelled`, code: null, preempted };
      }
      state = slice;
    }
    if (state.state === "refused") {
      throwIfRestart(tool, state.code);
      return { status: "refused", error: `${state.code}: ${state.error}`, code: state.code, preempted: false };
    }
    const code = errorCode(state.error);
    throwIfRestart(tool, code);
    return { status: state.status, error: state.error, code, preempted, ...(state.result !== undefined && { result: state.result }), ...(state.checkpoint !== undefined && { checkpoint: state.checkpoint }) };
  }

  /**
   * One wait. A runtime that does not answer must not hold the step: before a cancel, an abort of `signal` ends the
   * wait ({@link WOKEN}) so the cancel goes out; after it, the give-up deadline does ({@link GAVE_UP}).
   */
  private async waitSlice(actionId: string, deadline: number | null, signal: AbortSignal | undefined): Promise<ForegroundState | typeof GAVE_UP | typeof WOKEN> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<typeof GAVE_UP | typeof WOKEN>((resolve) => {
      if (deadline !== null) timer = setTimeout(() => resolve(GAVE_UP), Math.max(0, deadline - monotonicNow()) + WAIT_SLICE_MS);
      else if (signal !== undefined) {
        onAbort = () => resolve(WOKEN);
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([this.runtime.wait(actionId, WAIT_SLICE_MS), stopped]);
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Submits, getting past the refusals that only mean "not now":
   * - an action of another client, or one left unretrieved by a previous brain run (the runtime persists them),
   *   holds the slot: this brain owns the bot, so it settles that action and resubmits;
   * - a survival reflex holds the body (`ACTION_BUSY` without an action id; observed live on 2026-09-30 with
   *   `body owner: hostile_reflex`): the reflex is protecting the bot, so wait for it, up to {@link REFLEX_WAIT_MS}.
   *
   * Null: nothing more is sent, because `signal` aborted or {@link Body.beforeSubmit} said no. Both are looked at
   * before every submit: a wait is long enough for a stop or a death (live 2026-12-11).
   */
  private async submit(tool: ForegroundTool, input: Readonly<Record<string, unknown>>, rationale: string, signal: AbortSignal | undefined): Promise<ForegroundState | null> {
    const deadline = monotonicNow() + REFLEX_WAIT_MS;
    let settledBlocker = false;
    for (;;) {
      // The signal is read again after the hook: it may abort while the hook runs.
      if (signal?.aborted || (this.beforeSubmit !== null && await this.beforeSubmit(tool)) || signal?.aborted) return null;
      const state = await this.runtime.submit(tool, input, rationale, WAIT_SLICE_MS);
      if (state.state !== "refused") return state;
      const blocking = state.unretrievedActionId ?? state.activeActionId;
      if (blocking !== null && !settledBlocker) {
        this.log(`${tool} refused (${state.code}); settling ${blocking} first`);
        await this.settle(blocking, "Superseded by the agent brain.");
        settledBlocker = true;
        continue;
      }
      if (state.code !== "ACTION_BUSY" || blocking !== null || monotonicNow() >= deadline || signal?.aborted) return state;
      await sleepMs(WAIT_SLICE_MS, signal).catch(() => undefined);
    }
  }

  private async settle(actionId: string, reason: string): Promise<void> {
    await this.runtime.cancel(actionId, reason);
    const started = monotonicNow();
    let lastCancel = started;
    let state = await this.runtime.wait(actionId, WAIT_SLICE_MS);
    while (state.state === "pending") {
      // The same bound as in run: an action that will not stop must not hold the next one for ever.
      if (monotonicNow() - started >= this.pace.giveUpMs) return;
      if (monotonicNow() - lastCancel >= this.pace.recancelMs) {
        lastCancel = monotonicNow();
        await this.runtime.cancel(actionId, reason);
      }
      state = await this.runtime.wait(actionId, WAIT_SLICE_MS);
    }
  }
}

/** Where an answer too long for one line is split: a sentence end (any script) followed by a space. */
const SENTENCE_END = /[.!?\u2026\u3002\uFF01\uFF1F]\s/gu;

/**
 * An answer as legal chat lines: single lines, no command slash, none past `limit` characters, at most two. A long one
 * is split at the last sentence end that fits, else at a word, instead of being cut; what does not fit in two lines is
 * cut at a word of the second, ending "...".
 */
export function toChatLines(text: string, limit = MAX_CHAT_LENGTH): string[] {
  // Control characters and the legacy formatting sign are illegal in chat; model output may contain them.
  const line = text.replace(/[\u0000-\u001f\u007f\u00A7\s]+/gu, " ").trim().replace(/^\/+/u, "").trim();
  if (line === "") return [];
  if (line.length <= limit) return [line];
  let end = -1;
  for (const match of line.slice(0, limit + 1).matchAll(SENTENCE_END)) end = match.index + 1;
  const space = line.lastIndexOf(" ", limit);
  const at = end > limit / 4 ? end : space > limit / 4 ? space : limit;
  return [line.slice(0, at).trim(), cutAtWord(line.slice(at).trim(), limit)];
}

/** The most room a place takes at the end of a line: the far corner of the world (30 million blocks out, 2048 down). */
const MOST_PLACE_ROOM = withPlaceSaid("", { x: -30_000_000, y: -2_048, z: -30_000_000 }).length;

/**
 * The chat lines a long `text` may be cut into when it is said, whispered or shouted, with a place at its end (`Body.say`:
 * the words leave it room, more for a far one) or none; none when it fits one line whatever the place.
 */
export function cutChatLines(text: string): string[] {
  const limits = [MAX_CHAT_LENGTH, MAX_WHISPER_LENGTH, MAX_SHOUT_LENGTH].flatMap((longest) => Array.from({ length: MOST_PLACE_ROOM + 1 }, (_, room) => longest - room));
  return [...new Set(limits.map((limit) => toChatLines(text, limit)).filter((lines) => lines.length > 1).flat())];
}

/** `text` as it is when it fits, else cut at a word and ended with "...". */
function cutAtWord(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit - 3);
  const space = cut.lastIndexOf(" ");
  return `${space > limit / 2 ? cut.slice(0, space) : cut}...`;
}

/**
 * The cells a build keeps: its own `keep` first, then the wall's cells, less the cells its `blocks` name and each cell
 * once, at most `MAX_KEEP_CELLS` (the build's contract).
 */
function keepCells(input: Readonly<Record<string, unknown>>, wall: readonly Position[]): Position[] {
  const cellsOf = (value: unknown): Position[] => (Array.isArray(value) ? value : []);
  const keyOf = (cell: Position): string => `${cell.x},${cell.y},${cell.z}`;
  const named = new Set(cellsOf(input.blocks).map(keyOf));
  const kept = new Map<string, Position>();
  for (const cell of [...cellsOf(input.keep), ...wall]) {
    const key = keyOf(cell);
    if (!named.has(key) && !kept.has(key) && kept.size < MAX_KEEP_CELLS) kept.set(key, { x: cell.x, y: cell.y, z: cell.z });
  }
  return [...kept.values()];
}
