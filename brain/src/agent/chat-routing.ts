// Who the agent hears, and the chat tier's decision about each line it hears (waiting for a model server that is away).
import { sleepMs } from "../wall-timers.ts";
import type { AgentOptions } from "../agent.ts";
import { ModelUnavailable } from "../chat-model.ts";
import type { Heard, Inbox } from "../inbox.ts";
import { CHAT_RETRY_MS } from "../model-wait.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { ChatDecision, ChatLine, HomeRecord, KnownPlace } from "../mind.ts";
import { bodyAway } from "../runtime-errors.ts";
import type { BotSnapshot, PlayerMessage, ProtectedArea } from "../runtime-client.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import { pensLine } from "../caring-finders.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { refreshPen } from "./pen-census.ts";

/** How long a chat line waits for the pen's census read before it is answered without waiting for the read. */
const CHAT_PEN_WAIT_MS = 2_000;

/**
 * Her pens' census line for a chat reply: the pens are read first, but no longer than CHAT_PEN_WAIT_MS for all of them, and
 * a stop (`signal`) ends the wait at once. The read goes on in the background when it loses the race; a read that wins
 * releases the bound's timer. Each chat read logs `chat pen read: <census|not_loaded|failed|skipped|late> <ms>`: the kind is
 * the nearest pen's read, `skipped` when no pen was due (a stop logs nothing: it is no lost race), so a run's `brain.log`
 * counts them. Undefined without a pen note, or when the line cannot be made.
 */
export async function chatPenLine(memory: AgentMemory, options: Pick<AgentOptions, "runtime" | "log">, snapshot: BotSnapshot, signal: AbortSignal): Promise<string | undefined> {
  if (memory.pens.length === 0) return undefined;
  const startedAt = monotonicNow();
  const read = refreshPen(memory, options.runtime, snapshot, options.log)
    .then((answers) => ({ kind: answers[0]?.answer.kind ?? "skipped" }) as const)
    .catch((error: unknown) => {
      options.log(`could not read her pen for chat: ${String(error)}`);
      return { kind: "failed" } as const;
    });
  const bound = new AbortController();
  const wait = sleepMs(CHAT_PEN_WAIT_MS, AbortSignal.any([signal, bound.signal])).then(() => ({ kind: signal.aborted ? "stopped" : "late" }) as const, () => ({ kind: "stopped" }) as const);
  try {
    const ended = await Promise.race([read, wait]);
    if (ended.kind !== "stopped") options.log(`chat pen read: ${ended.kind} ${Math.round(monotonicNow() - startedAt)}`);
  } finally {
    bound.abort();
  }
  try {
    return pensLine(memory.pens, snapshot.position, Date.now(), snapshot.dimension) ?? undefined;
  } catch {
    return undefined;
  }
}

/** What the chat routing reads from the agent it belongs to. `runSignal` is a getter: `Agent.run` replaces the signal at start. */
export interface ChatRoutingHost {
  readonly options: AgentOptions;
  readonly history: readonly ChatLine[];
  readonly inbox: Inbox;
  readonly areas: readonly ProtectedArea[];
  activity(): string;
  knownPlaces(): KnownPlace[];
  /** The house the agent calls home (null when it has none); absent when the host does not wire one. */
  home?(): HomeRecord | null;
  /** Whether the objective on top of the stack is an order from someone. */
  orderOnTop(): boolean;
  /** Counts one more failure of the model server in a row and returns how long to wait before asking again. */
  modelFailed(error: ModelUnavailable): number;
  resetModelFailures(): void;
  runSignal(): AbortSignal;
  combatStanceView?(snapshot: BotSnapshot): CombatStanceView;
  /** Her pen's census line for this snapshot, undefined without a pen note (read within a bound, ended by `signal`, see Agent). */
  penLine?(snapshot: BotSnapshot, signal: AbortSignal): Promise<string | undefined>;
}

/** Wall time between tries of a chat line while the body is away: a restart is a host process, not server-paced (restarts took 12-30 s in run 3). */
export const CHAT_BODY_WAIT_MS = 5_000;

/** Why a line that failed to be answered is dropped now (its speaker spoke since, or it is older than CHAT_RETRY_MS), else null: it is asked again. */
function staleReason(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, heardAt: number): string | null {
  if (heard !== undefined && host.inbox.superseded(message.username, heard.seq)) return "its speaker said something since";
  return monotonicNow() - heardAt >= CHAT_RETRY_MS ? "no answer in time" : null;
}

/**
 * Waits out one failure the chat tier asks again: a model outage (its wait is `modelFailed`'s), or a body that is away
 * (a try each CHAT_BODY_WAIT_MS, its wait logged once per line through `bodyWait`). True to ask the line again; false
 * when it is dropped (logged here).
 */
async function waitToAskAgain(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, heardAt: number, error: unknown, bodyWait: { logged: boolean }): Promise<boolean> {
  const reason = staleReason(host, message, heard, heardAt);
  if (error instanceof ModelUnavailable) {
    const delay = host.modelFailed(error);
    if (reason !== null) {
      host.options.log(`chat tier unavailable, "${message.message}" dropped (${reason}): ${error.message}`);
      return false;
    }
    await sleepMs(delay, host.runSignal()).catch(() => undefined);
    return !host.runSignal().aborted;
  }
  if (reason !== null) {
    host.options.log(`body away, "${message.message}" dropped (${reason})`);
    return false;
  }
  if (!bodyWait.logged) host.options.log(`chat line "${message.message}" waits for the body: ${String(error)}`);
  bodyWait.logged = true;
  await sleepMs(CHAT_BODY_WAIT_MS, host.runSignal()).catch(() => undefined);
  return !host.runSignal().aborted;
}

/**
 * The chat tier's decision about `message`, or null when there is none to act on. A model server that does not
 * answer is waited for and asked again while the line is under {@link CHAT_RETRY_MS} old and its speaker has said
 * nothing since (a stale reply is dropped unspoken anyway). A body that is away (stopped, its session lost, or
 * restarted: {@link bodyAway}) is waited for the same way, a try each {@link CHAT_BODY_WAIT_MS}, and logged once when
 * the wait starts; a stop of the agent ends either wait at once. Any other failure drops the line, as it always did.
 */
export async function decideChat(host: ChatRoutingHost, message: PlayerMessage, heard: Heard | undefined, heardAt: number, talkedTo: { name: string; secondsAgo: number } | undefined): Promise<ChatDecision | null> {
  const { persona, mind, log } = host.options;
  const bodyWait = { logged: false };
  for (;;) {
    try {
      const snapshot = await host.options.runtime.status();
      const pen = await host.penLine?.(snapshot, host.runSignal()).catch(() => undefined);
      const decision = await mind.chat({ persona, message, history: host.history.slice(0, -1), snapshot, combatStance: host.combatStanceView?.(snapshot), activity: host.activity(), places: host.knownPlaces(), ...(host.home !== undefined && { home: host.home() }), areas: [...host.areas], canWait: host.orderOnTop(), knownNames: host.options.knownNames ?? [], ...(talkedTo !== undefined && { talkedTo }), ...(pen !== undefined && { pen }) }, host.runSignal());
      host.resetModelFailures();
      return decision;
    } catch (error) {
      if (host.runSignal().aborted) return null;
      if (!(error instanceof ModelUnavailable) && !bodyAway(error)) {
        log(`chat tier failed on "${message.message}": ${String(error)}`);
        return null;
      }
      if (!(await waitToAskAgain(host, message, heard, heardAt, error, bodyWait))) return null;
    }
  }
}

/**
 * Who the agent hears at all; whether a message is meant for it is the chat tier's call (no name needed).
 * Other agents are never answered (see {@link AgentOptions.otherAgents}).
 */
export function listensTo(host: ChatRoutingHost, username: string): boolean {
  const { persona } = host.options;
  const speaker = username.toLowerCase();
  if (host.options.otherAgents.names().some((name) => name.toLowerCase() === speaker)) return false;
  return persona.listensTo.length === 0 || persona.listensTo.some((name) => name.toLowerCase() === speaker);
}
