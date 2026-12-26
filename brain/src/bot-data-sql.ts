// SQL the brain asks of the bot's own data: the dimension condition, its own containers, and the explored-chunk map by dimension.
import type { ItemCount, Position } from "./runtime-client.ts";

/** Above this surface water share a chunk is mostly water; below it, mostly land. */
export const MOSTLY_WATER = 0.5;

/**
 * A SQL condition true for rows of `column` in `dimension`, whichever spelling the server stored (`overworld` or
 * `minecraft:overworld`: `use_container` stores `bot.game.dimension`); null for a value that could break the literal.
 */
export function sameDimensionSql(column: string, dimension: string): string | null {
  if (!/^[a-z0-9_.:/-]{1,64}$/u.test(dimension)) return null;
  return `replace(${column}, 'minecraft:', '') = '${dimension.replace(/^minecraft:/u, "")}'`;
}

/** A storage block that is the bot's own: one it placed, or one it opened inside a protected region it owns. */
export interface KnownContainer {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly blockName: string;
  /** Slots it has; null when the bot never opened it (its room is unknown). */
  readonly slotCount: number | null;
  /** Slots holding something when it was last opened (0 when never opened). */
  readonly usedSlots: number;
  /** What its last opening showed, summed per item (first seen first); absent when the bot never opened it. */
  readonly items?: readonly { readonly item: string; readonly count: number }[];
}

/**
 * The statement listing `owner`'s own containers in `dimension` within `within` blocks of `near` (horizontally), nearest
 * first, as rows `x, y, z, block name, slot count, used slots, contents JSON`: the ones it placed (`placed_containers`,
 * the slots and contents from its last opening, null when never opened) and the ones it opened inside a protected region
 * it owns. Null for an owner or a dimension that could break the SQL literals (only the characters of a Minecraft username
 * and a dimension id).
 */
export function ownContainersSql(owner: string, near: Position, within: number, dimension: string): string | null {
  const placedHere = sameDimensionSql("p.dimension", dimension);
  const openedHere = sameDimensionSql("c.dimension", dimension);
  const regionHere = sameDimensionSql("r.dimension", dimension);
  if (!/^\w{1,16}$/u.test(owner) || placedHere === null || openedHere === null || regionHere === null) return null;
  const [x, z, reach] = [Math.floor(near.x), Math.floor(near.z), Math.floor(within)];
  const squared = `((x - (${x})) * (x - (${x})) + (z - (${z})) * (z - (${z})))`;
  return "SELECT x, y, z, name, slots, used, contents FROM (" +
    "SELECT p.block_x AS x, p.block_y AS y, p.block_z AS z, p.block_name AS name, c.slot_count AS slots, json_array_length(c.contents_json) AS used, c.contents_json AS contents " +
    `FROM placed_containers p LEFT JOIN observed_containers c ON c.container_key = p.container_key WHERE p.placed_by_bot_id = '${owner}' AND ${placedHere} ` +
    "UNION " +
    "SELECT c.block_x, c.block_y, c.block_z, c.block_name, c.slot_count, json_array_length(c.contents_json), c.contents_json " +
    `FROM observed_containers c JOIN protected_regions r ON ${regionHere} AND lower(r.owner) = lower('${owner}') ` +
    "AND c.block_x BETWEEN r.min_x AND r.max_x AND c.block_y BETWEEN r.min_y AND r.max_y AND c.block_z BETWEEN r.min_z AND r.max_z " +
    `WHERE ${openedHere}) WHERE ${squared} <= ${reach * reach} ORDER BY ${squared}`;
}

/**
 * One row of `ownContainersSql` as a `KnownContainer`: the contents JSON (`[{slot, item, count}]`, as last read) summed per
 * item, first seen first; `items` stays absent for a row with no contents (never opened).
 */
export function containerRow(row: readonly (string | number | null)[]): KnownContainer {
  const base = {
    x: Number(row[0]),
    y: Number(row[1]),
    z: Number(row[2]),
    blockName: String(row[3]),
    slotCount: row[4] === null ? null : Number(row[4]),
    usedSlots: Number(row[5] ?? 0),
  };
  const items = typeof row[6] === "string" ? contentsTotals(row[6]) : null;
  return items === null ? base : { ...base, items };
}

/**
 * The statement reading the contents of the chest at `at` in `dimension` as this bot last saw them open (`observed_containers`,
 * whoever owns it: the bot's own look is the record, a partner's chest is read the same way). One row, the contents JSON;
 * none when it never saw that chest. Null for a dimension that could break the SQL literal.
 */
export function seenContentsSql(at: Position, dimension: string): string | null {
  const here = sameDimensionSql("dimension", dimension);
  if (here === null) return null;
  return `SELECT contents_json FROM observed_containers WHERE block_x = ${Math.floor(at.x)} AND block_y = ${Math.floor(at.y)} AND block_z = ${Math.floor(at.z)} AND ${here} LIMIT 1`;
}

/** A contents JSON (`[{slot, item, count}]`, as last read) summed per item, first seen first; null when it is not that JSON. */
export function contentsTotals(json: string): ItemCount[] | null {
  let slots: readonly { item: string; count: number }[];
  try {
    slots = JSON.parse(json) as readonly { item: string; count: number }[];
  } catch {
    return null;
  }
  const totals = new Map<string, number>();
  for (const { item, count } of slots) totals.set(item, (totals.get(item) ?? 0) + count);
  return [...totals].map(([item, count]) => ({ item, count }));
}

/**
 * Whose chests an any-chest read takes: today only `"any"` (a chest of the dimension, whoever placed or opened it). The
 * ownership seam (owner 2026-12-11: "do not take from a chest owned by another bot ... do not dev this part yet"): a later
 * `"own"` or `"notOwnedByAnother"` is one new case in {@link chestStockSql}, and the compiler lists the callers.
 */
export type ChestScope = "any";

/** The extra condition of a scope (starting with " AND "): none for `"any"`, which has no owner condition. */
function chestScopeSql(scope: ChestScope): string {
  switch (scope) {
    case "any": return "";
  }
}

/**
 * The statement listing the chests of `dimension` whose last opening showed any of `items`, nearest first (horizontally,
 * from `near`), at most `limit` rows `x, y, z, block name, item, count` (one row per chest and item). Null for an item that
 * is no Minecraft id, a dimension that could break the literal, or no items.
 */
export function chestStockSql(items: readonly string[], near: Position, dimension: string, scope: ChestScope, limit: number): string | null {
  const here = sameDimensionSql("dimension", dimension);
  if (items.length === 0 || !items.every(isBlockId) || here === null) return null;
  const [x, z] = [Math.floor(near.x), Math.floor(near.z)];
  const squared = `((block_x - (${x})) * (block_x - (${x})) + (block_z - (${z})) * (block_z - (${z})))`;
  return "SELECT block_x, block_y, block_z, block_name, item_name, item_count FROM observed_container_items " +
    `WHERE ${here} AND item_name IN (${items.map((item) => `'${item}'`).join(", ")})${chestScopeSql(scope)} ORDER BY ${squared}, block_x, block_y, block_z LIMIT ${Math.max(1, Math.floor(limit))}`;
}

/** `(chunk_x - cx)² + (chunk_z - cz)²` of the chunk middles, for the table aliased `prefix` ("c." or ""). */
const chunkDistanceSql = (prefix: string, x: number, z: number) =>
  `((${prefix}chunk_x * 16 + 8 - (${Math.floor(x)})) * (${prefix}chunk_x * 16 + 8 - (${Math.floor(x)})) + (${prefix}chunk_z * 16 + 8 - (${Math.floor(z)})) * (${prefix}chunk_z * 16 + 8 - (${Math.floor(z)})))`;

/** True for a Minecraft id, safe inside an SQL literal (the step schemas check it too). */
const isBlockId = (block: string) => /^[a-z0-9_]+$/u.test(block);

/**
 * The explored chunk of `block` nearest to `from`, as `dimension, middle x, middle z`: one in this dimension beyond
 * `beyond` blocks first; none, one in another dimension (named by its stored dimension). Null for a value that could
 * break the literals.
 */
export function seenAtSql(block: string, from: Position, beyond: number, dimension: string): string | null {
  const here = sameDimensionSql("c.dimension", dimension);
  if (!isBlockId(block) || here === null) return null;
  const squared = chunkDistanceSql("c.", from.x, from.z);
  const far = Math.floor(beyond);
  return "SELECT c.dimension, c.chunk_x * 16 + 8, c.chunk_z * 16 + 8 FROM frontier_chunk_materials m JOIN frontier_chunks c ON c.chunk_key = m.chunk_key " +
    `WHERE m.material = '${block}' AND (NOT (${here}) OR ${squared} > ${far * far}) ORDER BY (NOT (${here})), ${squared} LIMIT 1`;
}

/** The chunk middles (`x, z`) of this dimension where `block` was seen, farther than `beyond`, nearest first, at most `limit`. */
export function seenPlacesSql(block: string, from: Position, beyond: number, limit: number, dimension: string): string | null {
  const here = sameDimensionSql("c.dimension", dimension);
  if (!isBlockId(block) || here === null) return null;
  const squared = chunkDistanceSql("c.", from.x, from.z);
  const far = Math.floor(beyond);
  return "SELECT c.chunk_x * 16 + 8, c.chunk_z * 16 + 8, c.surface_water_fraction, m.sky FROM frontier_chunk_materials m JOIN frontier_chunks c ON c.chunk_key = m.chunk_key " +
    `WHERE m.material = '${block}' AND ${here} AND ${squared} > ${far * far} ORDER BY ${squared} LIMIT ${Math.max(1, Math.floor(limit))}`;
}

/**
 * The distinct names of `blocks` seen in the explored chunks of `dimension` whose middle lies within `within` blocks of
 * `from` (horizontally), by name. Null for no block, a block that is no Minecraft id, or a dimension that could break the
 * literals.
 */
export function seenMaterialsSql(blocks: readonly string[], from: Position, within: number, dimension: string): string | null {
  const here = sameDimensionSql("c.dimension", dimension);
  if (blocks.length === 0 || !blocks.every(isBlockId) || here === null) return null;
  const squared = chunkDistanceSql("c.", from.x, from.z);
  const reach = Math.floor(within);
  return "SELECT DISTINCT m.material FROM frontier_chunk_materials m JOIN frontier_chunks c ON c.chunk_key = m.chunk_key " +
    `WHERE m.material IN (${blocks.map((block) => `'${block}'`).join(", ")}) AND ${here} AND ${squared} <= ${reach * reach} ORDER BY m.material`;
}

/** A neighbour of a home plot gives room to grow only when its ground rises or falls at most this many rows from the site's. */
export const NEIGHBOUR_RISE = 4;

/** A neighbour gives room to grow only when its ground spread is at most this many rows (a plain, not a slope). */
export const NEIGHBOUR_SPREAD = 4;

/**
 * The room around a chunk (alias `c`, ground `g`): its 8 neighbours that are explored (`known`) and, of those, the dry
 * ones with no lava, a ground spread within {@link NEIGHBOUR_SPREAD} and a ground height within {@link NEIGHBOUR_RISE}
 * of the chunk's ground (`room`). An unexplored neighbour is neither; a neighbour of another dimension is neither.
 */
const roomAroundSql = () => {
  // The 8 neighbours are looked up on the UNIQUE (dimension, chunk_x, chunk_z) index: an IN on chunk_x and a range on chunk_z.
  // A range on chunk_x alone scanned every chunk_z in the strip (142 ms per read on 10 000 chunks; 12-17 ms now)
  const neighbours = "FROM frontier_chunks n JOIN frontier_chunk_ground ng ON ng.chunk_key = n.chunk_key WHERE n.dimension = c.dimension " +
    "AND n.chunk_x IN (c.chunk_x - 1, c.chunk_x, c.chunk_x + 1) AND n.chunk_z BETWEEN c.chunk_z - 1 AND c.chunk_z + 1 AND NOT (n.chunk_x = c.chunk_x AND n.chunk_z = c.chunk_z)";
  const room = `(SELECT COUNT(*) ${neighbours} AND ng.wet_columns = 0 AND ng.lava_columns = 0 AND ng.ground_spread <= ${NEIGHBOUR_SPREAD} AND ABS(ng.ground_y - g.ground_y) <= ${NEIGHBOUR_RISE})`;
  const known = `(SELECT COUNT(*) ${neighbours})`;
  return { room, known };
};

/**
 * The explored chunks of `dimension` within `radius` blocks of `from` whose ground rows (`frontier_chunk_ground`) have no
 * lava, best first: dry before wet, then the fewest known bad neighbours (`known - room`; an unexplored neighbour is not
 * bad), the flattest ground, the fewest trees, the nearest. Rows: `chunk_x, chunk_z, ground_y, ground_spread, wet_columns,
 * tree_columns, room, known`. Null for a dimension that could break the literal.
 */
export function homeSitesSql(from: Position, radius: number, dimension: string, limit: number): string | null {
  const here = sameDimensionSql("c.dimension", dimension);
  if (here === null) return null;
  const squared = chunkDistanceSql("c.", from.x, from.z);
  const reach = Math.floor(radius);
  const { room, known } = roomAroundSql();
  // The chunks are read first, inside a box of chunks around `from` (a superset of the circle), so the ground rows are looked
  // up only for those; the room and known subqueries run once per chunk in the inner select; the outer ORDER BY reads their columns
  const box = (coordinate: number) => `${Math.floor((coordinate - reach) / 16) - 1} AND ${Math.floor((coordinate + reach) / 16) + 1}`;
  return "SELECT chunk_x, chunk_z, ground_y, ground_spread, wet_columns, tree_columns, room, known FROM (" +
    `SELECT c.chunk_x, c.chunk_z, g.ground_y, g.ground_spread, g.wet_columns, g.tree_columns, ${room} AS room, ${known} AS known, ${squared} AS dist ` +
    "FROM frontier_chunks c CROSS JOIN frontier_chunk_ground g ON g.chunk_key = c.chunk_key " +
    `WHERE ${here} AND c.chunk_x BETWEEN ${box(from.x)} AND c.chunk_z BETWEEN ${box(from.z)} AND g.lava_columns = 0 AND ${squared} <= ${reach * reach}) ` +
    `ORDER BY (wet_columns > 0), (known - room), ground_spread, tree_columns, dist LIMIT ${Math.max(1, Math.floor(limit))}`;
}

/**
 * The room around the explored chunk of `dimension` that holds `from`: `room, known` (see {@link roomAroundSql}); no row
 * when that chunk is not explored. Null for a dimension that could break the literal.
 */
export function homeHereSql(from: Position, dimension: string): string | null {
  const here = sameDimensionSql("c.dimension", dimension);
  if (here === null) return null;
  const { room, known } = roomAroundSql();
  return `SELECT ${room} AS room, ${known} AS known FROM frontier_chunk_ground g JOIN frontier_chunks c ON c.chunk_key = g.chunk_key ` +
    `WHERE ${here} AND c.chunk_x = ${Math.floor(from.x / 16)} AND c.chunk_z = ${Math.floor(from.z / 16)} LIMIT 1`;
}

const chunkListSql = (chunks: readonly (readonly [number, number])[]) => chunks.map(([x, z]) => `(chunk_x = ${Math.floor(x)} AND chunk_z = ${Math.floor(z)})`).join(" OR ");

/** How many of these chunks of `dimension` were explored, and their mean surface water share (`COUNT, AVG`). */
export function waterShareSql(chunks: readonly (readonly [number, number])[], dimension: string): string | null {
  const here = sameDimensionSql("dimension", dimension);
  return here === null ? null : `SELECT COUNT(*), AVG(surface_water_fraction) FROM frontier_chunks WHERE ${here} AND (${chunkListSql(chunks)})`;
}

/** The explored ones (`chunk_x, chunk_z`) of these chunks of `dimension`. */
export function exploredChunksSql(chunks: readonly (readonly [number, number])[], dimension: string): string | null {
  const here = sameDimensionSql("dimension", dimension);
  return here === null ? null : `SELECT chunk_x, chunk_z FROM frontier_chunks WHERE ${here} AND (${chunkListSql(chunks)})`;
}

/** The middle (`x, z`) of the explored chunk of `dimension` nearest to `from` whose surface is mostly land. */
export function nearestLandSql(from: Position, dimension: string): string | null {
  const here = sameDimensionSql("dimension", dimension);
  return here === null ? null : `SELECT chunk_x * 16 + 8, chunk_z * 16 + 8 FROM frontier_chunks WHERE ${here} AND surface_water_fraction < ${MOSTLY_WATER} ORDER BY ${chunkDistanceSql("", from.x, from.z)} LIMIT 1`;
}

/**
 * The middle (`x, z`) of the explored chunk of `dimension` nearest to `from` whose biome samples include `biome`
 * (`frontier_chunk_biomes`, one row per chunk and biome); null for a value that could break the literals.
 */
export function nearestBiomeSql(biome: string, from: Position, dimension: string): string | null {
  const here = sameDimensionSql("c.dimension", dimension);
  if (!isBlockId(biome) || here === null) return null;
  return "SELECT c.chunk_x * 16 + 8, c.chunk_z * 16 + 8 FROM frontier_chunks c JOIN frontier_chunk_biomes b ON b.chunk_key = c.chunk_key " +
    `WHERE b.biome = '${biome}' AND ${here} ORDER BY ${chunkDistanceSql("c.", from.x, from.z)} LIMIT 1`;
}

/** The biomes sampled in the explored chunks of `dimension`, by name in name order (one row per biome); null for a dimension that could break the literal. */
export function biomesSeenSql(dimension: string): string | null {
  const here = sameDimensionSql("c.dimension", dimension);
  return here === null ? null : "SELECT DISTINCT b.biome FROM frontier_chunks c JOIN frontier_chunk_biomes b ON b.chunk_key = c.chunk_key " +
    `WHERE ${here} ORDER BY b.biome`;
}

/**
 * The chunk columns (x, z) a straight line from `from` to `to` crosses, `from`'s own excluded, in order: sampled every
 * 4 blocks, so no chunk the line goes through is skipped.
 */
export function chunksAlong(from: { readonly x: number; readonly z: number }, to: { readonly x: number; readonly z: number }): readonly (readonly [number, number])[] {
  const chunkOf = (x: number, z: number) => [Math.floor(x / 16), Math.floor(z / 16)] as const;
  const [startX, startZ] = chunkOf(from.x, from.z);
  const length = Math.hypot(to.x - from.x, to.z - from.z);
  const chunks: (readonly [number, number])[] = [];
  const seen = new Set<string>([`${startX},${startZ}`]);
  for (let walked = 4; walked < length + 4; walked += 4) {
    const t = Math.min(1, walked / Math.max(length, 1e-9));
    const chunk = chunkOf(from.x + (to.x - from.x) * t, from.z + (to.z - from.z) * t);
    if (seen.has(`${chunk[0]},${chunk[1]}`)) continue;
    seen.add(`${chunk[0]},${chunk[1]}`);
    chunks.push(chunk);
  }
  return chunks;
}

/** How far from `from` the first of these chunks (in order along a line) that is not `known` is; null when all are. */
export function firstUnseen(from: { readonly x: number; readonly z: number }, chunks: readonly (readonly [number, number])[], known: ReadonlySet<string>): number | null {
  const unseen = chunks.find(([x, z]) => !known.has(`${x},${z}`));
  return unseen === undefined ? null : Math.round(Math.hypot(unseen[0] * 16 + 8 - from.x, unseen[1] * 16 + 8 - from.z));
}

/** Whether two dimension names are the same dimension, whichever spelling (`overworld`, `minecraft:overworld`). */
export const sameDimension = (a: string, b: string) => a.replace(/^minecraft:/u, "") === b.replace(/^minecraft:/u, "");
