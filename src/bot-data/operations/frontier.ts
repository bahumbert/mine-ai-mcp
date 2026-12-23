// Bot-data operations for the frontier group (the explored map); registered by ./index.ts.
//
// The chunk scans live once per world in the world file (world-data.sql): they are read through the bot connection
// (the file is attached read-only as `world`, and the frontier names are TEMP views over it and this bot's sightings,
// frontier-views.sql) and written by `world-write` operations on the world's own connection. What this bot saw
// (`main.frontier_seen`) is written on the bot file.
import type { DatabaseSync } from "node:sqlite";
import type { WindowGround } from "../../world/chunk-sky.js";
import type { FrontierChunk, ScannedChunk } from "../../runtime/frontier.js";
import { defineBotDataOperation, defineWorldWriteOperation, rows } from "../bot-data-operations.js";

/** A recorded chunk's key: dimension, then its chunk coordinates. */
export function chunkKey(chunk: FrontierChunk): string {
  return `${chunk.dimension}|${chunk.chunkX}|${chunk.chunkZ}`;
}

/** What the store holds of one chunk: the world's latest scan of it (by any bot of the world) and this bot's sighting. */
export interface ChunkStateReply {
  /** The `scanned_at` of the world file's scan, or null when the world has none. */
  readonly scannedAt: string | null;
  /** Whether `botId` has a sighting of the chunk in this bot file. */
  readonly seen: boolean;
}

/** What a world scan replaced: the materials the world file held for the chunk, or null when it had no scan of it. */
export interface WorldScanReply {
  readonly materialsBefore: string[] | null;
}

export interface SightingArgs extends FrontierChunk {
  readonly botId: string;
  readonly key: string;
  readonly firstSeenAt: string;
}

/** What a sighting write did. */
export interface SightingReply {
  /** True when `botId` had no sighting of the chunk: a new chunk for this bot. */
  readonly inserted: boolean;
  /** Whether any sighting of the chunk was in this bot file before the write (the frontier views count the chunk once). */
  readonly seenBefore: boolean;
  /** The materials the world file holds for the chunk now. */
  readonly materials: string[];
}

/** The session's start: the recorded chunk count and every dimension's material counts. */
export interface FrontierStartReply {
  readonly observedChunks: number;
  readonly materialCounts: Array<[dimension: string, material: string, count: number]>;
}

/**
 * Starts a session on the store: reads the count of the chunks on this bot's map (the frontier views: the chunks it
 * saw that the world file holds a scan of) and the material counts of every dimension.
 */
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

/**
 * The world's scan time of a chunk (by any bot of the world; null when the world has none) and whether this bot has a
 * sighting of it. Two reads by key.
 */
export const chunkScannedAtOperation = defineBotDataOperation<{ key: string; botId: string }, ChunkStateReply>(
  "frontier-chunk-scanned-at",
  (database, args) => {
    const scanned = database.prepare("SELECT scanned_at FROM world.frontier_chunks WHERE chunk_key = ?").get(args.key);
    const seen = database.prepare("SELECT 1 AS seen FROM main.frontier_seen WHERE bot_id = ? AND chunk_key = ?").get(args.botId, args.key);
    return { scannedAt: scanned === undefined ? null : String(scanned.scanned_at), seen: seen !== undefined };
  },
  { kind: "read" },
);

/**
 * One chunk's scan in the world file, in one transaction of the world's own connection: the row (the later scan
 * replaces an earlier one) with its materials, biomes and ground. Answers `busy` when another connection holds the
 * world file: nothing is written then, and the recorder tries again later with the same scan.
 */
export const recordWorldScanOperation = defineWorldWriteOperation<ScannedChunk, WorldScanReply>(
  "frontier-record-world-scan",
  (world, scanned) => {
    const { key, materials, biomes, ground, scannedAt, surfaceWaterFraction } = scanned;
    const skyMarks = new Map(scanned.skyMarks);
    const known = world.prepare("SELECT 1 AS known FROM frontier_chunks WHERE chunk_key = ?").get(key) !== undefined;
    const materialsBefore = known
      ? world.prepare("SELECT material FROM frontier_chunk_materials WHERE chunk_key = ?").all(key).map((row) => String(row.material))
      : null;
    world
      .prepare(
        `INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (chunk_key) DO UPDATE SET scanned_at = excluded.scanned_at, surface_water_fraction = excluded.surface_water_fraction`,
      )
      .run(key, scanned.dimension, scanned.chunkX, scanned.chunkZ, scanned.firstObservedAt, scannedAt, surfaceWaterFraction);
    world.prepare("DELETE FROM frontier_chunk_materials WHERE chunk_key = ?").run(key);
    world.prepare("DELETE FROM frontier_chunk_biomes WHERE chunk_key = ?").run(key);
    const insertMaterial = world.prepare("INSERT INTO frontier_chunk_materials (chunk_key, material, sky) VALUES (?, ?, ?)");
    for (const material of materials) insertMaterial.run(key, material, skyMarks.get(material)!);
    const insertBiome = world.prepare("INSERT INTO frontier_chunk_biomes (chunk_key, biome, sample_count) VALUES (?, ?, ?)");
    for (const [biome, sampleCount] of biomes) insertBiome.run(key, biome, sampleCount);
    recordWindowGround(world, key, ground);
    return { materialsBefore };
  },
);

/**
 * This bot's sighting of a chunk, on the bot file: one transaction. Only a sighting the bot did not have is a new chunk
 * (a rescan is not). The world's materials of the chunk are read in the same operation, for the session's counts.
 */
export const recordSightingOperation = defineBotDataOperation<SightingArgs, SightingReply>("frontier-record-sighting", (database, sighting) => {
  const seenBefore = database.prepare("SELECT 1 AS seen FROM main.frontier_seen WHERE chunk_key = ?").get(sighting.key) !== undefined;
  const inserted =
    database
      .prepare(
        `INSERT OR IGNORE INTO frontier_seen (bot_id, chunk_key, dimension, chunk_x, chunk_z, first_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sighting.botId, sighting.key, sighting.dimension, sighting.chunkX, sighting.chunkZ, sighting.firstSeenAt).changes > 0;
  const materials = database
    .prepare("SELECT material FROM world.frontier_chunk_materials WHERE chunk_key = ?")
    .all(sighting.key)
    .map((row) => String(row.material));
  return { inserted, seenBefore, materials };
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

// The move of the frontier a bot file kept before the world file (tables `legacy_frontier_*`, left by migration step 3)
// into the world file and this bot's sightings. `src/runtime/legacy-frontier-import.ts` runs these in batches.

interface LegacyChunkRow {
  readonly chunk_key: string;
  readonly dimension: string;
  readonly chunk_x: number;
  readonly chunk_z: number;
  readonly first_observed_at: string;
  readonly scanned_at: string;
  readonly surface_water_fraction: number;
}

/** What the legacy tables hold for one batch of chunks, keyed by chunk. */
export interface LegacyBatch {
  readonly chunks: readonly LegacyChunkRow[];
  /** Each material with its sky: null in a file older than the sky, or for a material whose sky was never read. */
  readonly materials: ReadonlyMap<string, ReadonlyArray<readonly [material: string, sky: string | null]>>;
  readonly biomes: ReadonlyMap<string, ReadonlyArray<readonly [biome: string, sampleCount: number]>>;
  /** The ground rows a level 6 bot file kept beside its chunks (no key for a chunk without one, none in an older file). */
  readonly ground: ReadonlyMap<string, WindowGround>;
  /** The chunk keys as a JSON array, for `json_each(?)`. */
  readonly keysJson: string;
}

function legacyTableExists(database: DatabaseSync): boolean {
  return database.prepare("SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = 'legacy_frontier_chunks'").get() !== undefined;
}

/** The ground table of a level 6 bot file (the main schema's: the bare name is the TEMP view over the world file). */
const LEGACY_GROUND_TABLE = "frontier_chunk_ground";

/** Whether the bot file's own `table` has `column` (false when it has no such table). */
function legacyColumnExists(database: DatabaseSync, table: string, column: string): boolean {
  return database.prepare("SELECT 1 AS found FROM pragma_table_info(?, 'main') WHERE name = ?").get(table, column) !== undefined;
}

/** Legacy chunks not yet moved; null when the bot file holds no legacy table (nothing to move). */
export const legacyFrontierLeftOperation = defineBotDataOperation<void, number | null>(
  "legacy-frontier-left",
  (database) => {
    if (!legacyTableExists(database)) return null;
    return Number(database.prepare("SELECT COUNT(*) AS n FROM legacy_frontier_chunks").get()?.n ?? 0);
  },
  { kind: "read" },
);

/** The next chunks in key order with their materials and biomes; null when none is left. */
export const legacyFrontierBatchOperation = defineBotDataOperation<{ readonly limit: number }, LegacyBatch | null>(
  "legacy-frontier-batch",
  (database, args) => {
    const chunks = rows(
      database,
      `SELECT chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction
     FROM legacy_frontier_chunks ORDER BY chunk_key LIMIT ?`,
      [args.limit],
    ) as unknown as LegacyChunkRow[];
    if (chunks.length === 0) return null;
    const keysJson = JSON.stringify(chunks.map((chunk) => chunk.chunk_key));
    // Level 6 wrote the sky and the ground in the bot's own file before the world file reached it: both are read when
    // the file has them, so its import loses neither (an older file has no `sky` column and no ground table).
    const sky = legacyColumnExists(database, "legacy_frontier_chunk_materials", "sky") ? "sky" : "NULL AS sky";
    const materials = new Map<string, Array<readonly [string, string | null]>>();
    for (const row of rows(database, `SELECT chunk_key, material, ${sky} FROM legacy_frontier_chunk_materials WHERE chunk_key IN (SELECT value FROM json_each(?))`, [keysJson])) {
      const key = String(row.chunk_key);
      materials.set(key, [...(materials.get(key) ?? []), [String(row.material), row.sky === null ? null : String(row.sky)] as const]);
    }
    const ground = new Map<string, WindowGround>();
    if (legacyColumnExists(database, LEGACY_GROUND_TABLE, "chunk_key")) {
      for (const row of rows(database, `SELECT * FROM main.${LEGACY_GROUND_TABLE} WHERE chunk_key IN (SELECT value FROM json_each(?))`, [keysJson])) {
        ground.set(String(row.chunk_key), { groundY: Number(row.ground_y), spread: Number(row.ground_spread), wet: Number(row.wet_columns), lava: Number(row.lava_columns), trees: Number(row.tree_columns) });
      }
    }
    const biomes = new Map<string, Array<readonly [string, number]>>();
    for (const row of rows(database, "SELECT chunk_key, biome, sample_count FROM legacy_frontier_chunk_biomes WHERE chunk_key IN (SELECT value FROM json_each(?))", [keysJson])) {
      const key = String(row.chunk_key);
      biomes.set(key, [...(biomes.get(key) ?? []), [String(row.biome), Number(row.sample_count)] as const]);
    }
    return { chunks, materials, biomes, ground, keysJson };
  },
  { kind: "read" },
);

/**
 * One batch into the world file: inserts each chunk, or replaces its row only when this scan is newer; materials and
 * biomes follow the rows that changed. `busy` when another connection holds the world file.
 */
export const legacyFrontierUpsertOperation = defineWorldWriteOperation<LegacyBatch, void>("legacyFrontierImport", (database, batch) => {
  const upsert = database.prepare(
    `INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (chunk_key) DO UPDATE SET scanned_at = excluded.scanned_at, surface_water_fraction = excluded.surface_water_fraction
     WHERE excluded.scanned_at > frontier_chunks.scanned_at
     RETURNING chunk_key`,
  );
  const clearMaterials = database.prepare("DELETE FROM frontier_chunk_materials WHERE chunk_key = ?");
  const clearBiomes = database.prepare("DELETE FROM frontier_chunk_biomes WHERE chunk_key = ?");
  const insertMaterial = database.prepare("INSERT INTO frontier_chunk_materials (chunk_key, material, sky) VALUES (?, ?, ?)");
  const insertBiome = database.prepare("INSERT INTO frontier_chunk_biomes (chunk_key, biome, sample_count) VALUES (?, ?, ?)");
  for (const chunk of batch.chunks) {
    const changed = upsert.all(chunk.chunk_key, chunk.dimension, chunk.chunk_x, chunk.chunk_z, chunk.first_observed_at, chunk.scanned_at, chunk.surface_water_fraction);
    if (changed.length === 0) continue;
    clearMaterials.run(chunk.chunk_key);
    clearBiomes.run(chunk.chunk_key);
    recordWindowGround(database, chunk.chunk_key, batch.ground.get(chunk.chunk_key) ?? null);
    for (const [material, sky] of batch.materials.get(chunk.chunk_key) ?? []) insertMaterial.run(chunk.chunk_key, material, sky);
    for (const [biome, sampleCount] of batch.biomes.get(chunk.chunk_key) ?? []) insertBiome.run(chunk.chunk_key, biome, sampleCount);
  }
});

/** The bot's sightings of the batch (first seen when the old row first observed it), then the batch leaves the legacy tables. */
export const legacyFrontierForgetOperation = defineBotDataOperation<{ readonly botName: string; readonly keysJson: string }, void>(
  "legacyFrontierImportBatch",
  (database, { botName, keysJson }) => {
    database
      .prepare(
        `INSERT OR IGNORE INTO frontier_seen (bot_id, chunk_key, dimension, chunk_x, chunk_z, first_seen_at)
       SELECT ?, chunk_key, dimension, chunk_x, chunk_z, first_observed_at
       FROM legacy_frontier_chunks WHERE chunk_key IN (SELECT value FROM json_each(?))`,
      )
      .run(botName, keysJson);
    for (const table of ["legacy_frontier_chunk_materials", "legacy_frontier_chunk_biomes", "legacy_frontier_chunks"]) {
      database.prepare(`DELETE FROM ${table} WHERE chunk_key IN (SELECT value FROM json_each(?))`).run(keysJson);
    }
  },
);

/** The legacy tables are empty: they leave the bot file. */
export const legacyFrontierEndOperation = defineBotDataOperation<void, void>("legacyFrontierImportEnd", (database) => {
  // The ground table first: its rows hang on the legacy chunks (a level 6 file only; they are in the world file by now).
  for (const table of [`main.${LEGACY_GROUND_TABLE}`, "legacy_frontier_chunk_materials", "legacy_frontier_chunk_biomes", "legacy_frontier_chunks"]) {
    database.exec(`DROP TABLE IF EXISTS ${table}`);
  }
});
