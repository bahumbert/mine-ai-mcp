// Test doubles for the brain's chat model and its clocks: a persona, a scripted model, the mind over it, and the polling and
// stepped-clock helpers. Moved out of testing.ts, which must not grow past 600 lines (plan 2026-11-16-stepd-review-fixes T8).
// testing.ts re-exports these names, so importers keep `./testing.ts`.
import { sleepMs } from "./wall-timers.ts";
import { ModelUnavailable, type ChatModel, type ChatReply, type ChatTurn, type CompleteOptions } from "./chat-model.ts";
import { LlmMind, type LocalizedChat } from "./llm-mind.ts";
import { personaPreferencesSchema, type Persona, type PreferenceInput } from "./persona.ts";
import { scoringOf } from "./relations/score.ts";
import type { Scoring } from "./relations/types.ts";

export type PersonaOverrides = Omit<Partial<Persona>, "preferences"> & { readonly preferences?: PreferenceInput };

export function testPersona(overrides: PersonaOverrides = {}): Persona {
  return {
    id: "Ayla",
    username: "Ayla",
    displayName: "Ayla",
    stance: "companion",
    description: "A test companion.",
    traits: [],
    wordTraits: [],
    voice: "Plain.",
    boldness: "steady",
    authority: ["Server"],
    // Tests never wait on pacing: 600 goal calls a minute is one every 100 ms. No progress lines unless a test asks.
    // Everybody is trusted (`trusted: ["*"]`, no consent check) unless a test of the guard sets its own list or none.
    settings: { combatStance: "balanced", signLineChars: 15, goalCallsPerMinute: 600, maxStepsPerObjective: 40, maxSameStepInARow: 3, maxSkillFailuresInARow: 6, maxFruitlessExplores: 4, restAfterStopSeconds: 0, narrateEverySeconds: 3_600, chatBurstMs: 0, chat: { burstMaxLines: 8, burstMaxChars: 1_000, burstMaxSeconds: 8, openOrdersPerRequester: 3 }, safety: { trusted: ["*"], untrustedWindowMinutes: 30 }, digStraightDown: false, chatSafety: true, feelingMultipliers: { loves: 2, likes: 1.5, neutral: 1, dislikes: 0.6, hates: 0.3 }, conversation: { sociability: 0.3, checkEverySeconds: 30, pairCooldownMinutes: 10, declineCooldownMinutes: 5, maxLines: 24, maxMinutes: 6, outOfRangeSeconds: 20, silenceSeconds: 60, groupReplyJitterMs: [0, 0], openingDistance: 16, stayingDistance: 32, gistLines: 60 }, relations: { enabled: true, payBackMinutes: 10, startMinutes: 3, helpQuietMinutes: 15, handoffDistance: 4, offersForgetMinutes: 60, goneForGoodMinutes: 1_440, maxOpenTrades: 3, tradeReach: 32, seekReach: 64, chestGrantMinutes: 10, obey: { zeroAt: -60, chanceAtZero: 0.7, fullAt: 100, moodMinutes: 5, rerollOnChange: 10 }, temperament: { defaultOpinion: 0, sensitivity: 1, forgiveness: 5, gratitude: 5, trustfulness: 1 }, score: { amounts: { tradeDone: 8, keptLate: 3, promiseBroken: -20, giftReceived: 12, requestHelped: 6, requestRefused: -3, requestIgnored: -5, orderFollowed: -2, stockGivenLeast: -1, stockGivenMost: -4 }, hit: { pointsPerHealth: 2, killPoints: 30, killerSeconds: 5, countMinutes: 10, countKept: 50, mergeSeconds: 60, firstStrikeMinutes: 5, startedShare: 0.5, settledShare: 0.5 }, repeat: { minutes: 30, share: 0.5 }, nudgeMax: 10, ledgerSize: 10, bands: { enemy: -60, dislike: -20, like: 20, friend: 60 }, take: { atFriend: 0.25, atTop: 0.5, atMember: 1 }, requestAnswerMinutes: 2 } }, light: { block: "torch" } },
    models: {},
    ...overrides,
    preferences: personaPreferencesSchema.parse(overrides.preferences),
  };
}

/** A test persona with no trusted list of its own: whom it trusts comes from its authority, as for a shipped persona file. */
export function untrustingPersona(overrides: Partial<Persona> = {}): Persona {
  const persona = testPersona(overrides);
  const { untrustedWindowMinutes } = persona.settings.safety;
  return { ...persona, settings: { ...persona.settings, safety: { untrustedWindowMinutes } } };
}

/** Whether a scripted reply object routes "act" or "later". */
function asksForOrder(reply: object): boolean {
  const { route } = reply as { readonly route?: unknown };
  return route === "act" || route === "later";
}

/** `held`, rejected with the signal's reason as soon as it aborts, as the model client ends a call in flight. */
function untilAborted(held: Promise<void>, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    void held.then(() => { signal?.removeEventListener("abort", abort); resolve(); });
  });
}

/** A chat model replying from a script, recording what it was sent. */
export class ScriptedModel implements ChatModel {
  readonly requests: (readonly ChatTurn[])[] = [];
  /** The options of each call, in the order of {@link requests}. */
  readonly options: (CompleteOptions | undefined)[] = [];
  private readonly waits: number[] = [];
  private readonly replies: { readonly text: string; readonly counts: ReplyCounts }[];
  constructor(readonly name: string, replies: string[] = []) {
    this.replies = replies.map((text) => ({ text, counts: NO_COUNTS }));
  }

  /** The next replies report these waits (`waitMs`, as the brain's model queue does); calls past the list report none. */
  waitMs(...waits: number[]): this {
    this.waits.push(...waits);
    return this;
  }

  /**
   * Queue replies, as objects (sent as JSON) or raw text. They come with no token count, as an OpenAI-compatible server may send.
   * An object routing "act" or "later" with no `type` key is sent as a request (the chat tier holds those routes to one, spec
   * 2026-11-18-complaint-not-order): a test that wants no type writes `type: undefined` (the key is present, so no default; JSON
   * drops it). Raw text is sent as it is.
   */
  reply(...replies: (string | object)[]): this {
    return this.replyCounted(NO_COUNTS, ...replies);
  }

  /** Queue replies that come with the server's token counts (`promptTokens`, and the window as `contextTokens`). */
  replyCounted(counts: ReplyCounts, ...replies: (string | object)[]): this {
    this.replies.push(...replies.map((reply) => ({ text: typeof reply === "string" ? reply : JSON.stringify(asksForOrder(reply) && !("type" in reply) ? { ...reply, type: "request" } : reply), counts })));
    return this;
  }

  private readonly holds: Promise<void>[] = [];

  /** The next call waits (after it is recorded) until the returned function is called: a slow model. */
  hold(): () => void {
    let release!: () => void;
    this.holds.push(new Promise((resolve) => { release = resolve; }));
    return release;
  }

  private unavailableCalls = 0;

  /** The next `times` calls (after any hold) find the model server away, as the real client reports it. */
  unavailable(times = 1): this {
    this.unavailableCalls += times;
    return this;
  }

  /**
   * The gift questions asked after a talk reply, told by their text and kept apart: `reply`, `requests`, `hold` and
   * `unavailable` stay those of the other calls. Each is answered from {@link giftReply}, else "no gift".
   */
  readonly giftAsks: { readonly turns: readonly ChatTurn[]; readonly options: CompleteOptions | undefined }[] = [];
  private readonly giftReplies: string[] = [];

  /** Queue answers to the next gift questions, as objects (sent as JSON) or raw text. */
  giftReply(...answers: (string | object)[]): this {
    this.giftReplies.push(...answers.map((answer) => (typeof answer === "string" ? answer : JSON.stringify(answer))));
    return this;
  }

  /**
   * The second-look checks of chat answers (`family-check`, spec 2026-12-27-fix-family-chat), told by their system text and
   * kept apart: `requests` and the others stay those of the chat answers. Each is answered from {@link checkReply}, else "fit".
   */
  readonly checks: { readonly turns: readonly ChatTurn[]; readonly options: CompleteOptions | undefined }[] = [];
  private readonly checkReplies: (string | null)[] = [];

  /** Queue answers to the next checks, as objects (sent as JSON) or raw text. Past the queue a check says "fit". */
  checkReply(...answers: (string | object)[]): this {
    this.checkReplies.push(...answers.map((answer) => (typeof answer === "string" ? answer : JSON.stringify(answer))));
    return this;
  }

  /** The next check finds the model server away, as the real client reports it. */
  checkAway(): this {
    this.checkReplies.push(null);
    return this;
  }

  private readonly checkHolds: Promise<void>[] = [];

  /** The next check waits (after it is recorded) until the returned function is called, or rejects once aborted: a slow check. */
  holdCheck(): () => void {
    let release!: () => void;
    this.checkHolds.push(new Promise((resolve) => { release = resolve; }));
    return release;
  }

  async complete(turns: readonly ChatTurn[], signal?: AbortSignal, options?: CompleteOptions): Promise<ChatReply> {
    if (turns.at(-1)?.content.includes("\nBefore your answer goes out: ") === true) {
      this.giftAsks.push({ turns: [...turns], options });
      return { text: this.giftReplies.shift() ?? '{"gift":null}', ...NO_COUNTS };
    }
    if (turns[0]?.content.startsWith(CHECK_START) === true) {
      this.checks.push({ turns: [...turns], options });
      const checkHold = this.checkHolds.shift();
      if (checkHold !== undefined) await untilAborted(checkHold, signal);
      const queued = this.checkReplies.shift();
      const answer = queued === undefined ? FIT_CHECK : queued;
      if (answer === null) throw new ModelUnavailable(`[LLM_UNAVAILABLE] ${this.name}: the model server did not answer`);
      return { text: answer, ...NO_COUNTS };
    }
    // A swap is judged in a call of its own before a yes to it counts: "fair", outside the script and the records, unless the test scripts a verdict next.
    if (turns[0]?.content.includes('"hand_over"') === true && this.replies[0]?.text.includes('"verdict"') !== true) return { text: FAIR_SWAP, ...NO_COUNTS };
    // So is the risk of an order: "safe" unless a test scripts a judgement ("danger") next.
    if (turns[0]?.content.includes('"danger"') === true && this.replies[0]?.text.includes('"danger"') !== true) return { text: SAFE_ORDER, ...NO_COUNTS };
    this.requests.push([...turns]);
    this.options.push(options);
    const hold = this.holds.shift();
    if (hold !== undefined) await hold;
    if (this.unavailableCalls > 0) {
      this.unavailableCalls -= 1;
      throw new ModelUnavailable(`[LLM_UNAVAILABLE] ${this.name}: the model server did not answer`);
    }
    const reply = this.replies.shift();
    if (reply === undefined) throw new Error(`${this.name}: no scripted reply left`);
    const waitMs = this.waits.shift();
    return { text: reply.text, ...reply.counts, ...(waitMs === undefined ? {} : { waitMs }) };
  }
}

/** What a model reply tells about the prompt it read: null when the server does not say. */
export interface ReplyCounts {
  readonly promptTokens: number | null;
  readonly contextTokens: number | null;
  readonly replyTokens?: number | null;
}
const NO_COUNTS: ReplyCounts = { promptTokens: null, contextTokens: null };
const FAIR_SWAP = JSON.stringify({ hand_over: "", receive: "", verdict: "fair" });
const SAFE_ORDER = JSON.stringify({ danger: "none", ready: "", verdict: "safe" });
/** The first words of the second look's system text (`second-look.ts`): a check call is told by them. */
const CHECK_START = "Children may play in this Minecraft world. You check";
const FIT_CHECK = JSON.stringify({ job_unfit: false, say_unfit: false, why: "" });

/** One scripted model per tier, plus the mind using them. */
export function scriptedMind(localizedChat?: LocalizedChat) {
  const models = { chat: new ScriptedModel("chat"), action: new ScriptedModel("action"), planner: new ScriptedModel("planner") };
  return { ...models, mind: new LlmMind(models, undefined, localizedChat) };
}

/** Lets queued promise callbacks run (a few microtask turns, no timer). */
export const tick = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const CONTROLLED_REPLY: ChatReply = { text: "{}", promptTokens: null, contextTokens: null };

/** An abort controller that counts the listeners on its signal (a `{ once: true }` one leaves when the event fires). */
export function listenerCounted(): { abort: AbortController; listeners: () => number } {
  const abort = new AbortController();
  let listeners = 0;
  const { addEventListener, removeEventListener } = abort.signal;
  abort.signal.addEventListener = ((...args: Parameters<typeof addEventListener>) => {
    listeners += 1;
    if (typeof args[2] === "object" && args[2].once === true) addEventListener.call(abort.signal, args[0], () => (listeners -= 1), { once: true });
    return addEventListener.apply(abort.signal, args);
  }) as typeof addEventListener;
  abort.signal.removeEventListener = ((...args: Parameters<typeof removeEventListener>) => {
    listeners -= 1;
    return removeEventListener.apply(abort.signal, args);
  }) as typeof removeEventListener;
  return { abort, listeners: () => listeners };
}

/**
 * A model whose calls stay open until the test settles them (the model queue's tests). An abort rejects a call with the
 * signal's reason, as `OpenAiCompatibleModel.complete` does, unless `ignoreAbort`: a server that goes on answering.
 */
export function controlledModel(name = "fake", { ignoreAbort = false }: { readonly ignoreAbort?: boolean } = {}): {
  model: ChatModel;
  settle: (index: number, error?: Error) => void;
  calls: () => number;
  /** What each call that reached the model said (its first turn), in the order they reached it. */
  entered: string[];
  /** Settles every call that reaches the model, including those a slot lets in meanwhile, until none is left. */
  drain: () => Promise<void>;
} {
  const pending: { resolve: (reply: ChatReply) => void; reject: (error: Error) => void }[] = [];
  const entered: string[] = [];
  let settled = 0;
  return {
    model: {
      name,
      complete: (turns, signal) => {
        entered.push(turns[0]?.content ?? "");
        if (!ignoreAbort && signal.aborted) return Promise.reject(signal.reason);
        return new Promise<ChatReply>((resolve, reject) => {
          const onAbort = (): void => reject(signal.reason);
          if (!ignoreAbort) signal.addEventListener("abort", onAbort, { once: true });
          // A settled call leaves no listener; a `once` one that already fired is gone.
          const left = (): void => {
            if (!ignoreAbort && !signal.aborted) signal.removeEventListener("abort", onAbort);
          };
          pending.push({ resolve: (reply) => { left(); resolve(reply); }, reject: (error) => { left(); reject(error); } });
        });
      },
    },
    settle: (index, error) => (error === undefined ? pending[index]!.resolve(CONTROLLED_REPLY) : pending[index]!.reject(error)),
    calls: () => pending.length,
    entered,
    drain: async () => {
      for (;;) {
        await sleepMs(0);
        if (settled >= pending.length) return;
        while (settled < pending.length) pending[settled++]!.resolve(CONTROLLED_REPLY);
      }
    },
  };
}

/** The default score amounts and temperament, as a persona without overrides has them. */
export function testScoring(): Scoring {
  return scoringOf(testPersona().settings.relations);
}

/** The real monotonic clock, bound at load: a test that moves `performance.now` (`steppedClocks`) never drives `until`'s own timeout. */
const realMonotonicNow = performance.now.bind(performance);

/** Polls until the condition holds; fails the test after `timeoutMs` of real time. */
export async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = realMonotonicNow() + timeoutMs;
  while (!condition()) {
    if (realMonotonicNow() > deadline) throw new Error("condition not reached in time");
    await sleepMs(5);
  }
}

/**
 * Moves the two clocks a test reads apart, as WSL does when it steps its wall clock: `wall(ms)` shifts `Date.now()` only,
 * `monotonic(ms)` shifts `performance.now()` only (time that really passed). Both are restored by `restore()` or when
 * the test ends. One per test at a time: a second call, or one over another mock of these clocks, throws (restoring
 * the outer mock first would leave the inner one's offset in the next test).
 */
export function steppedClocks(t: { mock: { method(object: object, name: "now", implementation: () => number): { mock: { restore(): void } } } }) {
  if ("mock" in Date.now || "mock" in performance.now) throw new Error("steppedClocks: the clocks are already mocked in this test; restore() the first one");
  const realDate = Date.now.bind(Date);
  const realPerformance = performance.now.bind(performance);
  let wallOffset = 0;
  let monotonicOffset = 0;
  const date = t.mock.method(Date, "now", () => realDate() + wallOffset);
  const clock = t.mock.method(performance, "now", () => realPerformance() + monotonicOffset);
  return {
    restore(): void {
      date.mock.restore();
      clock.mock.restore();
    },
    wall(ms: number): void {
      wallOffset += ms;
    },
    monotonic(ms: number): void {
      monotonicOffset += ms;
    },
  };
}

/**
 * `steppedClocks` with both clocks moved together, for code that reads both (the relations): `offset` is how far both are
 * ahead of the real clocks (assign or `+=`); `wall(ms)` and `monotonic(ms)` still move one alone.
 */
export function movedClocks(t: Parameters<typeof steppedClocks>[0]) {
  const clocks = steppedClocks(t);
  let moved = 0;
  return {
    get offset(): number { return moved; },
    set offset(value: number) { clocks.wall(value - moved); clocks.monotonic(value - moved); moved = value; },
    wall: clocks.wall,
    monotonic: clocks.monotonic,
    restore: clocks.restore,
  };
}
