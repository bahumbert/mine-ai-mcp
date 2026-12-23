// The brain's first contact with each bot's host: it waits for a starting body, and leaves out a bot whose body does not come up.
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { dirname, join } from "node:path";
import { supervisorFailureOf } from "./body-down.ts";
import { BRAIN_LOG_FILE, BrainLog } from "./brain-log.ts";
import { monotonicNow } from "./monotonic-clock.ts";
import { readAgain } from "./read-again.ts";
import { isStartingRefusal } from "./runtime-errors.ts";
import { stoppedBody } from "./runtime-stopped.ts";
import { sleepMs } from "./wall-timers.ts";

/** The wait between two tries of the first contact with a host, and how long the tries for one bot go on. */
const FIRST_CONTACT_RETRY_MS = 5_000;
const FIRST_CONTACT_LIMIT_MS = 5 * 60_000;

/** How the brain first meets one bot's host. */
export interface FirstContact {
  /** The bot's own log lines (default: the console's warnings). */
  readonly log?: (line: string) => void;
  /** The `monotonicNow()` reading the wait's limit counts from: one for a bot's log and runtime (default: each call's own start). */
  readonly since?: number;
  /** The host, in a test. */
  readonly fetch?: FetchLike;
}

/** A health answer that names no bot data and says the bot is not there (503, or not connected): no runtime answers it. */
class HostNotConnected extends Error {}

/** Whether the host answered that its body is not there: a starting host's 503, the supervisor's saved failure, or such a health. */
function bodyNotUp(error: unknown): boolean {
  if (error instanceof HostNotConnected) return true;
  return error instanceof Error && (isStartingRefusal(error) || supervisorFailureOf(error) !== null);
}

/**
 * One call of the first contact, made again every 5 s while the host says its body is starting or was restarted, until
 * `contact.since` is 5 minutes old. Throws then, and at once for a body stopped for good and for any other error.
 */
export async function untilHostStarts<T>(what: string, ask: () => Promise<T>, contact: FirstContact): Promise<T> {
  const since = contact.since ?? monotonicNow();
  const log = contact.log ?? console.warn;
  const logged = new Set<string>();
  const answer = await readAgain(ask, async (error) => {
    if (!bodyNotUp(error) || stoppedBody(error) !== null || monotonicNow() - since >= FIRST_CONTACT_LIMIT_MS) throw error;
    const text = String(error);
    if (!logged.has(text)) log(`${what} waits for the starting body: ${text}`);
    logged.add(text);
    await sleepMs(FIRST_CONTACT_RETRY_MS);
  });
  // No signal stops this loop: it ends with an answer or a throw.
  return answer!.value;
}

/**
 * The bot-data file the host's `/health` names, or null when it names none; throws while the bot is not there and none is
 * named. A call the runtime held when it failed is answered with that failure: a 503 with no `minecraft`
 * (`answerFailure`), its `error` an object.
 */
async function botDataFile(url: string, ask: FetchLike): Promise<string | null> {
  const response = await ask(new URL("/health", url));
  const health = await response.json() as { minecraft?: { connected?: unknown; botData?: { file?: unknown } }; error?: string | { message?: string } };
  const file = health.minecraft?.botData?.file;
  if (typeof file === "string") return file;
  const away = response.status === 503 || health.minecraft?.connected === false;
  // The reason keeps the runtime's text, whose `[RUNTIME_STOPPED]` mark ends the wait.
  const why = typeof health.error === "string" ? health.error : health.error?.message;
  if (health.minecraft?.botData === undefined && away) throw new HostNotConnected(`its health says not connected: ${why ?? "no reason given"}`);
  return null;
}

/**
 * The brain log of the bot an MCP url plays, next to its bot-data file (the host's `/health` says where), so the
 * monitor finds it beside the database it already reads; null when the host does not say (no log, the agent runs).
 */
export async function openBrainLog(url: string, contact: FirstContact = {}): Promise<BrainLog | null> {
  try {
    const file = await untilHostStarts("the brain log", () => botDataFile(url, contact.fetch ?? fetch), contact);
    return file === null ? null : new BrainLog(join(dirname(file), BRAIN_LOG_FILE));
  } catch {
    return null;
  }
}

/** One bot's first contact: its brain log, then its runtime (`connect`), both calls on one wait of 5 minutes. */
export async function meetBot<R>(url: string, connect: (contact: FirstContact) => Promise<R>, contact: FirstContact): Promise<{ readonly brainLog: BrainLog | null; readonly runtime: R }> {
  const shared = { ...contact, since: contact.since ?? monotonicNow() };
  const brainLog = await openBrainLog(url, shared);
  return { brainLog, runtime: await connect(shared) };
}

/**
 * Each bot's first contact, in order. A bot whose host says its body is not up (the wait over, or stopped for good), or
 * does not answer a call, is left out (null), so it does not stop the others; any other failure, or no bot reached, ends
 * the brain with it.
 */
export async function botsReached<T>(bots: readonly { readonly contact: Promise<T>; readonly log: (line: string) => void }[]): Promise<readonly (T | null)[]> {
  const lost: unknown[] = [];
  const reached = await Promise.all(bots.map(({ contact, log }) => contact.catch((error: unknown) => {
    const silent = error instanceof McpError && error.code === ErrorCode.RequestTimeout;
    if (!silent && !bodyNotUp(error)) throw error;
    lost.push(error);
    log(`left out: its body did not come up: ${String(error)}`);
    return null;
  })));
  if (lost.length > 0 && lost.length === bots.length) throw lost[0];
  return reached;
}
