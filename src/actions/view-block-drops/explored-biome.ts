// The nearest remembered chunk whose sampled biome can spawn a mob.
import { defineSqlQuery, querySqlQuery, type SqlBotData } from "../../bot-data/index.js";

export const exploredBiomeQuery = defineSqlQuery({
  id: "nearest-explored-biome",
  produces: "The nearest remembered chunk containing one of the requested biomes in a dimension.",
  parameterNames: ["dimension", "biomes", "x1", "x2", "z1", "z2"] as const,
  sql: `SELECT b.biome, c.chunk_x * 16 + 8 AS x, c.chunk_z * 16 + 8 AS z
    FROM main.frontier_chunks AS c JOIN main.frontier_chunk_biomes AS b ON c.chunk_key = b.chunk_key
    WHERE c.dimension = ? AND b.biome IN (SELECT value FROM json_each(?))
    ORDER BY (c.chunk_x * 16 + 8 - ?) * (c.chunk_x * 16 + 8 - ?) +
      (c.chunk_z * 16 + 8 - ?) * (c.chunk_z * 16 + 8 - ?), c.chunk_key, b.biome LIMIT 1`,
  parseRow: (row) => ({ biome: String(row.biome), x: Number(row.x), z: Number(row.z) }),
});

/** Read the nearest sampled biome and its block distance from the bot, through the store's read operation. */
export async function nearestExploredBiome(data: SqlBotData, dimension: string | undefined, biomes: readonly string[],
  from: { readonly x: number; readonly z: number }): Promise<{ biome: string; x: number; z: number; distance: number } | null> {
  if (dimension === undefined || biomes.length === 0) return null;
  const row = (await querySqlQuery(data, exploredBiomeQuery.bind({ dimension, biomes: JSON.stringify(biomes),
    x1: from.x, x2: from.x, z1: from.z, z2: from.z })))[0];
  return row ? { ...row, distance: Math.round(Math.hypot(row.x - from.x, row.z - from.z)) } : null;
}
