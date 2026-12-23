// The session frontier's counts (recorded chunks, chunks holding each material), kept in step with the bot's store,
// also when the store's worker dies under one of the recorder's calls.
import { BotDataWorkerLost, type SqlBotData } from "../bot-data/index.js";
import {
  frontierStartOperation,
  recordSightingOperation,
  recordWorldScanOperation,
  type SightingArgs,
} from "../bot-data/operations/frontier.js";
import type { ScannedChunk } from "./frontier.js";

/**
 * A call that died with its store worker runs once more, on the replacement: the recorder keeps a failure until close
 * or until the same chunk loads again, and exploration refuses while it does. Only for calls whose second run does no
 * harm in the store (the reads; a world scan replaces the chunk's rows with the same ones, and a sighting inserts
 * nothing over a recorded one). A stopped store refuses the second call too, and that failure is reported.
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

/** What a chunk's record did: `busy` when another connection held the world file (nothing of this bot was written). */
export type RecordOutcome = "busy" | "new sighting" | "known";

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
   * Writes one chunk and counts it: the scan into the world file when the world's own is missing or old (`scan`; null
   * when another bot's scan is fresh), then this bot's sighting on the bot file. `busy`: the world file was held, nothing
   * was written, and the caller tries again later with the same scan. Only a sighting this bot did not have is a new
   * chunk. A write whose reply was lost may have committed, and its second run then answers for a chunk already there:
   * the counts are read from the store, and `seen` (what the store said before the writes) tells a new sighting.
   */
  async record(sighting: SightingArgs, scan: ScannedChunk | null, seen: boolean): Promise<RecordOutcome> {
    let lost = false;
    const onLost = (): void => { lost = true; };
    let materialsBefore: string[] | null = null;
    if (scan !== null) {
      const written = await onceMoreIfLost(() => this.data.run(recordWorldScanOperation, scan), onLost);
      if (written.status === "busy") return "busy";
      materialsBefore = written.value.materialsBefore;
    }
    const reply = await onceMoreIfLost(() => this.data.run(recordSightingOperation, sighting), onLost);
    if (lost) {
      await this.read();
      return seen ? "known" : "new sighting";
    }
    // On the map before: a sighting in this file and a scan in the world (a fresh scan, or the one this one replaced).
    const onMapBefore = reply.seenBefore && (scan === null || materialsBefore !== null);
    this.count(sighting.dimension, onMapBefore, materialsBefore, reply.materials);
    return reply.inserted ? "new sighting" : "known";
  }

  /** Keeps the counts in step with a write: a chunk new on the map adds its materials, a rescan replaces its old ones. */
  private count(dimension: string, onMapBefore: boolean, materialsBefore: string[] | null, materialsNow: readonly string[]): void {
    const counts = this.dimensionCounts(dimension);
    if (!onMapBefore) {
      this.observedChunks += 1;
    } else if (materialsBefore !== null) {
      // Never below none: after a failed start a rescan can take off a chunk this session never counted.
      for (const material of materialsBefore) counts.set(material, Math.max(0, (counts.get(material) ?? 0) - 1));
    } else {
      // Already on the map and nothing rescanned: nothing changed.
      return;
    }
    for (const material of materialsNow) counts.set(material, (counts.get(material) ?? 0) + 1);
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
