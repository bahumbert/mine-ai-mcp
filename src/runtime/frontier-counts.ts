// The session frontier's counts (recorded chunks, chunks holding each material), kept in step with the bot's store,
// also when the store's worker dies under one of the recorder's calls.
import { BotDataWorkerLost, type SqlBotData } from "../bot-data/index.js";
import { frontierStartOperation, recordChunkOperation } from "../bot-data/operations/frontier.js";
import type { ScannedChunk } from "./frontier.js";

/**
 * A call that died with its store worker runs once more, on the replacement: the recorder keeps a failure until close
 * or until the same chunk loads again, and exploration refuses while it does. Only for calls whose second run does no
 * harm in the store (the recheck and the reads; a chunk write inserts nothing over a recorded chunk, and a rescan
 * replaces its rows). A stopped store refuses the second call too, and that failure is reported.
 */
export async function onceMoreIfLost<T>(call: () => Promise<T>, onLost: () => void = () => {}): Promise<T> {
  try {
    return await call();
  } catch (cause) {
    if (!(cause instanceof BotDataWorkerLost)) throw cause;
    onLost();
    return call();
  }
}

export class FrontierCounts {
  observedChunks = 0;
  /** Material counts of the recorded chunks, per dimension. */
  private readonly materials = new Map<string, Map<string, number>>();

  constructor(private readonly data: SqlBotData) {}

  of(dimension: string, material: string): number {
    return this.materials.get(dimension)?.get(material) ?? 0;
  }

  /** Takes the store's own counts in place of these. */
  async read(): Promise<void> {
    const reply = await onceMoreIfLost(() => this.data.run(frontierStartOperation, undefined));
    this.observedChunks = reply.observedChunks;
    this.materials.clear();
    for (const [dimension, material, count] of reply.materialCounts) this.dimensionCounts(dimension).set(material, count);
  }

  /**
   * Writes one scanned chunk and counts it; true when it is a new chunk of the map. A write whose reply was lost may
   * have committed, and its second run then answers for a chunk already there: the counts are read from the store.
   */
  async record(scanned: ScannedChunk): Promise<boolean> {
    let lost = false;
    const reply = await onceMoreIfLost(() => this.data.run(recordChunkOperation, scanned), () => { lost = true; });
    if (lost) {
      await this.read();
      return !scanned.rescan;
    }
    this.count(scanned, reply.materialsBefore, reply.inserted);
    return reply.inserted;
  }

  /** Keeps the counts in step with a write: a rescan takes its old materials off, and a written chunk adds its own. */
  private count(scanned: ScannedChunk, materialsBefore: string[] | null, inserted: boolean): void {
    if (inserted) this.observedChunks += 1;
    const counts = this.dimensionCounts(scanned.dimension);
    // Never below none: after a failed start a rescan can take off a chunk this session never counted.
    for (const material of materialsBefore ?? []) counts.set(material, Math.max(0, (counts.get(material) ?? 0) - 1));
    if (inserted || materialsBefore !== null) {
      for (const material of scanned.materials) counts.set(material, (counts.get(material) ?? 0) + 1);
    }
  }

  private dimensionCounts(dimension: string): Map<string, number> {
    let counts = this.materials.get(dimension);
    if (counts === undefined) {
      counts = new Map();
      this.materials.set(dimension, counts);
    }
    return counts;
  }
}
