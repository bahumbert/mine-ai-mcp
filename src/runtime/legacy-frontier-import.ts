// Moves the frontier a bot file kept before the world file (tables `legacy_frontier_*`, left by migration step 3) into
// the world file and this bot's sightings. It grows with the world (up to 50 204 rows measured), so it is never a
// migration step: it runs asynchronously after the bot is connected, in batches, and a restart resumes from what is left.
// Each read and write is a store operation (`bot-data/operations/frontier.ts`): the event loop never waits on SQLite.
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { worldWriteRetryDelayMs, type SqlBotData } from "../bot-data/index.js";
import {
  legacyFrontierBatchOperation,
  legacyFrontierEndOperation,
  legacyFrontierForgetOperation,
  legacyFrontierLeftOperation,
  legacyFrontierUpsertOperation,
  type LegacyBatch,
} from "../bot-data/operations/frontier.js";
import { sleepMs } from "../utils/wall-timers.js";
import { onceMoreIfLost } from "./frontier-counts.js";

/** Chunks moved per world write and per bot transaction. */
const BATCH_CHUNKS = 500;

export interface LegacyFrontierImportOptions {
  /** Waits `ms`, and rejects when the signal aborts. Tests pass their own. */
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly random?: () => number;
}

export interface LegacyFrontierImport {
  /** Settles when the import ended: done, stopped, or failed (see `error`). Never rejects. */
  readonly done: Promise<void>;
  /** Legacy chunks not yet moved (0 until the store has counted them). */
  left(): number;
  /** Why the import ended early, or null. A restart resumes it. */
  error(): string | null;
  /** Ends the import after the batch in progress. */
  stop(): void;
}

/** One import of one bot file into the world file: batches until the legacy tables are empty, stopped, or failed. */
class LegacyImportRun implements LegacyFrontierImport {
  readonly done: Promise<void>;
  private readonly abort = new AbortController();
  private readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private remaining = 0;
  private failure: string | null = null;

  constructor(private readonly data: SqlBotData, private readonly botName: string, options: LegacyFrontierImportOptions) {
    this.wait = options.wait ?? sleepMs;
    this.random = options.random ?? Math.random;
    this.done = this.run().catch((cause: unknown) => this.fail(cause));
  }

  left(): number {
    return this.remaining;
  }

  error(): string | null {
    return this.failure;
  }

  stop(): void {
    this.abort.abort();
  }

  private async run(): Promise<void> {
    // Attaching a session does not wait for the count or the first batch: both are store calls.
    const left = await onceMoreIfLost(() => this.data.run(legacyFrontierLeftOperation, undefined));
    if (left === null) return;
    this.remaining = left;
    await yieldToEventLoop();
    while (!this.abort.signal.aborted) {
      const batch = await onceMoreIfLost(() => this.data.run(legacyFrontierBatchOperation, { limit: BATCH_CHUNKS }));
      if (batch === null) {
        await onceMoreIfLost(() => this.data.run(legacyFrontierEndOperation, undefined));
        this.remaining = 0;
        return;
      }
      await this.moveBatch(batch);
      await yieldToEventLoop();
    }
  }

  /** A stop is no failure; anything else ends the import with its reason, and the next start resumes it. */
  private fail(cause: unknown): void {
    if (this.abort.signal.aborted) return;
    this.failure = `Legacy frontier import stopped (a restart resumes it): ${cause instanceof Error ? cause.message : String(cause)}`;
  }

  private async moveBatch(batch: LegacyBatch): Promise<void> {
    // The world commit first, the bot commit second: a crash between them repeats this batch, and the repeat changes
    // nothing (the world keeps the newer scan, the sighting insert ignores its duplicate). A call that died with the
    // store's worker runs once more for the same reason.
    for (;;) {
      const written = await onceMoreIfLost(() => this.data.run(legacyFrontierUpsertOperation, batch));
      if (written.status === "written") break;
      await this.wait(worldWriteRetryDelayMs(this.random), this.abort.signal);
    }
    await onceMoreIfLost(() => this.data.run(legacyFrontierForgetOperation, { botName: this.botName, keysJson: batch.keysJson }));
    this.remaining -= batch.chunks.length;
  }
}

export function startLegacyFrontierImport(data: SqlBotData, botName: string, options: LegacyFrontierImportOptions = {}): LegacyFrontierImport {
  return new LegacyImportRun(data, botName, options);
}
