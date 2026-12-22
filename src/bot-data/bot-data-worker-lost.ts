// The failure of a store call that has no answer, and what the model reads about it.
import type { BotDataOperationKind } from "./bot-data-operations.js";

/** A call that was in flight when its worker died, or a store that stopped: the call never ran to its answer. */
export class BotDataWorkerLost extends Error {
  readonly code = "BOT_DATA_WORKER_LOST";

  constructor(
    message: string,
    /** What happened, without what it means for the call that reads it. */
    readonly event: string = message,
    /** A stopped store takes no more calls; a restarting one does. */
    readonly stopped: boolean = false,
  ) {
    super(message);
    this.name = "BotDataWorkerLost";
  }
}

/** A call in flight at a death: a read changed nothing; any other call may have committed before the thread died. */
export function lostCall(cause: string, kind: BotDataOperationKind | undefined): BotDataWorkerLost {
  const event = `bot-data worker lost: ${cause}. The store is restarting`;
  const meaning = kind === "read"
    ? "this call read nothing; call it again."
    : "what this call wrote may or may not have been saved; check what is already done before you call it again.";
  return new BotDataWorkerLost(`${event}: ${meaning}`, event);
}

/** A stopped store stays stopped for the life of the process, and every call says so. */
export function stoppedStore(cause: string): BotDataWorkerLost {
  const event = `bot-data store stopped: ${cause}`;
  return new BotDataWorkerLost(`${event}. Nothing can be saved or read until this bot is restarted.`, event, true);
}

/**
 * The failure of the row written before a tool runs: a lost store means the tool did not run, whatever was saved.
 * Any other failure is returned as it is.
 */
export function notStarted(tool: string, failure: unknown): unknown {
  if (!(failure instanceof BotDataWorkerLost)) return failure;
  const next = failure.stopped
    ? `. ${tool} was not started: nothing can be saved or read until this bot is restarted.`
    : `: ${tool} was not started; call it again.`;
  return new BotDataWorkerLost(`${failure.event}${next}`, failure.event, failure.stopped);
}
