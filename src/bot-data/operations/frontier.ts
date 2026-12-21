// Bot-data operations for the frontier group (the explored map); registered by ./index.ts.
import type { DatabaseSync } from "node:sqlite";
import type { WindowGround } from "../../world/chunk-sky.js";
import type { FrontierChunk, ScannedChunk } from "../../runtime/frontier.js";
import { defineBotDataOperation } from "../bot-data-operations.js";

/** A recorded chunk's key: dimension, then its chunk coordinates. */
export function chunkKey(chunk: FrontierChunk): string {
  return `${chunk.dimension}|${chunk.chunkX}|${chunk.chunkZ}`;
}

/** What a chunk write did: whether a new chunk was inserted, and a rescan's materials before it replaced them. */
export interface RecordedChunkReply {
  readonly inserted: boolean;
  readonly materialsBefore: string[] | null;
}

/** The session's start: the recorded chunk count and every dimension's material counts. */
export interface FrontierStartReply {
  readonly observedChunks: number;
  readonly materialCounts: Array<[dimension: string, material: string, count: number]>;
}

/**
 * Rechecks the rows of `dimension` flagged frontier: a flag a past bug left stuck clears here. It is an operation of its
 * own, apart from the start's reads: a failed statement can make SQLite roll its whole transaction back (a full disk, an
 * I/O error), and nothing else may run inside a transaction that is gone.
 */
export const frontierRecheckOperation = defineBotDataOperation<{ dimension: string }, void>("frontier-recheck", (database, args) => {
  const flagged = database.prepare("SELECT chunk_key FROM frontier_chunks WHERE dimension = ? AND is_frontier = 1").all(args.dimension);
  if (flagged.length > 0) recheckFrontierFlags(database, flagged.map((row) => String(row.chunk_key)));
});

/** Starts a session on the store: reads the recorded chunk count and the material counts of every dimension. */
export const frontierStartOperation = defineBotDataOperation<void, FrontierStartReply>(
  "frontier-start",
  (database) => {
    const observedChunks = Number(database.prepare("SELECT COUNT(*) AS count FROM frontier_chunks").get()?.count ?? 0);
    const counts = database
      .prepare("SELECT c.dimension, m.material, COUNT(*) AS count FROM frontier_chunk_materials AS m JOIN frontier_chunks AS c USING (chunk_key) GROUP BY 1, 2")
      .all();
    return {
      observedChunks,
      materialCounts: counts.map((row) => [String(row.dimension), String(row.material), Number(row.count)]),
    };
  },
  { kind: "read" },
);

/** The scanned_at of a recorded chunk, or null when none is recorded. */
export const chunkScannedAtOperation = defineBotDataOperation<{ key: string }, string | null>(
  "frontier-chunk-scanned-at",
  (database, args) => {
    const row = database.prepare("SELECT scanned_at FROM frontier_chunks WHERE chunk_key = ?").get(args.key);
    return row === undefined ? null : String(row.scanned_at);
  },
  { kind: "read" },
);

/** The write part of a chunk's record: one transaction. A new chunk is inserted; a rescan replaces its rows. */
export const recordChunkOperation = defineBotDataOperation<ScannedChunk, RecordedChunkReply>("frontier-record-chunk", (database, scanned) => {
  const { key, rescan, materials, biomes, ground, scannedAt, surfaceWaterFraction } = scanned;
  const skyMarks = new Map(scanned.skyMarks);
  let materialsBefore: string[] | null = null;
  if (rescan) {
    materialsBefore = database
      .prepare("SELECT material FROM frontier_chunk_materials WHERE chunk_key = ?")
      .all(key)
      .map((row) => String(row.material));
    database.prepare("UPDATE frontier_chunks SET scanned_at = ?, surface_water_fraction = ? WHERE chunk_key = ?").run(scannedAt, surfaceWaterFraction, key);
    database.prepare("DELETE FROM frontier_chunk_materials WHERE chunk_key = ?").run(key);
    database.prepare("DELETE FROM frontier_chunk_biomes WHERE chunk_key = ?").run(key);
  } else {
    const inserted = database
      .prepare(
        `INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (chunk_key) DO NOTHING`,
      )
      .run(key, scanned.dimension, scanned.chunkX, scanned.chunkZ, scanned.firstObservedAt, scannedAt, surfaceWaterFraction).changes;
    if (!inserted) return { inserted: false, materialsBefore };
  }
  updateFrontierFlags(database, scanned);
  const insertMaterial = database.prepare("INSERT INTO frontier_chunk_materials (chunk_key, material, sky) VALUES (?, ?, ?)");
  for (const material of materials) insertMaterial.run(key, material, skyMarks.get(material)!);
  const insertBiome = database.prepare("INSERT INTO frontier_chunk_biomes (chunk_key, biome, sample_count) VALUES (?, ?, ?)");
  for (const [biome, sampleCount] of biomes) insertBiome.run(key, biome, sampleCount);
  recordWindowGround(database, key, ground);
  // A rescan is no new chunk: no count, no listener. Its flags are rechecked anyway: a flag a past bug left stuck clears at the next scan.
  return { inserted: !rescan, materialsBefore };
});

/** Replaces the chunk's window ground row (spec 2026-12-11-l5-home-record D5); a chunk with no window ground keeps no row. */
function recordWindowGround(database: DatabaseSync, key: string, ground: WindowGround | null): void {
  database.prepare("DELETE FROM frontier_chunk_ground WHERE chunk_key = ?").run(key);
  if (ground === null) return;
  database
    .prepare(
      "INSERT INTO frontier_chunk_ground (chunk_key, ground_y, ground_spread, wet_columns, lava_columns, tree_columns) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(key, ground.groundY, ground.spread, ground.wet, ground.lava, ground.trees);
}

/** Recheck only the new chunk and the four chunks whose frontier state it can change. */
function updateFrontierFlags(database: DatabaseSync, chunk: FrontierChunk): void {
  // Seek the five primary keys. A correlated WHERE EXISTS scans every
  // historical chunk, making each newly streamed column cost more forever.
  recheckFrontierFlags(database, [
    chunkKey(chunk),
    chunkKey({ ...chunk, chunkZ: chunk.chunkZ - 1 }),
    chunkKey({ ...chunk, chunkX: chunk.chunkX + 1 }),
    chunkKey({ ...chunk, chunkZ: chunk.chunkZ + 1 }),
    chunkKey({ ...chunk, chunkX: chunk.chunkX - 1 }),
  ]);
}

/** The one rule: a chunk is frontier when any of its four neighbours is not recorded. Rechecks the chunks named by `keys`. */
function recheckFrontierFlags(database: DatabaseSync, keys: readonly string[]): void {
  database
    .prepare(
      `
      WITH direction (delta_x, delta_z) AS (
        VALUES (0, -1), (1, 0), (0, 1), (-1, 0)
      )
      UPDATE frontier_chunks AS candidate
      SET is_frontier = EXISTS (
        SELECT 1 FROM direction
        WHERE NOT EXISTS (
          SELECT 1
          FROM frontier_chunks AS neighbour
          WHERE neighbour.dimension = candidate.dimension
            AND neighbour.chunk_x = candidate.chunk_x + direction.delta_x
            AND neighbour.chunk_z = candidate.chunk_z + direction.delta_z
        )
      )
      WHERE chunk_key IN (SELECT value FROM json_each(?))
    `,
    )
    .run(JSON.stringify(keys));
}
