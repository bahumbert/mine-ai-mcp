// The other owners' chests the brain leaves alone (spec 2026-12-23-collab-s2a-chests D6): the claims of a dimension and this
// bot's placed containers, read from its data, and the rows that a claim judges to be another's chest (`chestOwnerOf`, the
// rule the runtime refuses by, D1).
import { QUERY_BOT_DATA_MAX_ROWS } from "#src/bot-data/query-result.js";
import { chestOwnerOf, holds, NO_PLOTS, type OwnedBox, type PlotBoxes, type Position3 } from "#src/world/chest-owner.js";
import { sameOwner } from "#src/world/plots.js";
import { containerRow, type KnownContainer, sameDimension, sameDimensionSql } from "./bot-data-sql.ts";
import { STORAGE_FAMILY } from "./inventory-room.ts";
import { UNLOADED_CELL } from "./runtime-blocks.ts";
import type { BotRuntime } from "./runtime-client.ts";
import type { KnowledgeRead } from "./runtime-query.ts";
import { plotBoxesFor, type ProtectedRegion } from "../../src/world/protected-regions.ts";

/** The claims of a dimension and the containers this bot placed there (keyed `x,y,z`): what a judge of chests needs. */
export interface ChestFacts {
  readonly boxes: readonly OwnedBox[];
  readonly placed: ReadonlySet<string>;
}

/** A read-only statement over the bot's data, as rows of cells in column order (`query_bot_data`). */
export type BotDataQuery = (sql: string) => Promise<readonly (readonly (string | number | null)[])[]>;

const NAME = /^\w{1,16}$/u;

/**
 * The facts `self` needs in `dimension`: every claim of the dimension (either spelling) and, when there is one, the containers
 * `self` placed there. Both are read in pages of {@link QUERY_BOT_DATA_MAX_ROWS} (the server answers at most that many rows)
 * until a page is short. Null for a name or a dimension that could break an SQL literal (no query is asked), or for a read that
 * fails: the rows then stay as they were, and the runtime still refuses another's chest.
 */
export async function readChestFacts(query: BotDataQuery, self: string, dimension: string): Promise<ChestFacts | null> {
  const claimsHere = sameDimensionSql("c.dimension", dimension);
  const placedHere = sameDimensionSql("dimension", dimension);
  if (!NAME.test(self) || claimsHere === null || placedHere === null) return null;
  try {
    const boxes = (await readPages(query, (offset) => `SELECT c.owner, c.kind, c.min_x, c.min_y, c.min_z, c.max_x, c.max_y, c.max_z, c.door_x, c.door_y, c.door_z, c.claimed_at FROM observed_claims c WHERE ${claimsHere} ORDER BY c.sign_key LIMIT ${QUERY_BOT_DATA_MAX_ROWS} OFFSET ${offset}`))
      .flatMap((row) => {
        const box = boxOfRow(row, self);
        return box === null ? [] : [box];
      });
    if (boxes.length === 0) return { boxes, placed: new Set() };
    const placedRows = await readPages(query, (offset) => `SELECT block_x, block_y, block_z FROM placed_containers WHERE placed_by_bot_id = '${self}' AND ${placedHere} ORDER BY block_x, block_y, block_z LIMIT ${QUERY_BOT_DATA_MAX_ROWS} OFFSET ${offset}`);
    return { boxes, placed: new Set(placedRows.map((row) => `${Number(row[0])},${Number(row[1])},${Number(row[2])}`)) };
  } catch {
    return null;
  }
}

/** The chest facts as one model call reads them: read at the first line that asks ({@link readChestFacts}), the same answer to the next. */
export function chestFactsOnce(query: BotDataQuery, self: string, dimension: string): () => Promise<ChestFacts | null> {
  let read: Promise<ChestFacts | null> | null = null;
  return () => (read ??= readChestFacts(query, self, dimension));
}

/** Every row of a statement read in pages: `sqlAt(offset)` is asked until a page holds fewer than {@link QUERY_BOT_DATA_MAX_ROWS} rows. */
async function readPages(query: BotDataQuery, sqlAt: (offset: number) => string): Promise<readonly (readonly (string | number | null)[])[]> {
  const rows: (readonly (string | number | null)[])[] = [];
  for (let offset = 0; ; offset += QUERY_BOT_DATA_MAX_ROWS) {
    const page = await query(sqlAt(offset));
    rows.push(...page);
    if (page.length < QUERY_BOT_DATA_MAX_ROWS) return rows;
  }
}

/** One claim row of `readChestFacts` (owner, kind, min x y z, max x y z, door x y z or nulls, claimed at); null for any other shape. */
function boxOfRow(row: readonly (string | number | null)[], self: string): OwnedBox | null {
  const [owner, kind, minX, minY, minZ, maxX, maxY, maxZ, doorX, doorY, doorZ, claimedAt] = row;
  if (row.length !== 12 || typeof owner !== "string" || (kind !== "structure" && kind !== "area") || typeof claimedAt !== "string") return null;
  if (typeof minX !== "number" || typeof minY !== "number" || typeof minZ !== "number") return null;
  if (typeof maxX !== "number" || typeof maxY !== "number" || typeof maxZ !== "number") return null;
  const noDoor = doorX === null && doorY === null && doorZ === null;
  const hasDoor = typeof doorX === "number" && typeof doorY === "number" && typeof doorZ === "number";
  if (!noDoor && !hasDoor) return null;
  const door: Position3 | null = hasDoor ? { x: doorX, y: doorY, z: doorZ } : null;
  return { owner, kind, own: sameOwner(owner, self), claimedAt, min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ }, door };
}

/**
 * The rows that are not another owner's chest. A row is judged by its one cell (`chestOwnerOf` with no cells above it): the
 * brain cannot see a double chest's other half nor the container above, so those stay the runtime's refusal to say. Every row
 * stays when no facts were read or no claim exists.
 */
export function ownChests<T extends { readonly x: number; readonly y: number; readonly z: number }>(rows: readonly T[], facts: ChestFacts | null, plots: PlotBoxes = NO_PLOTS): readonly T[] {
  if (facts === null || facts.boxes.length === 0) return rows;
  return rows.filter((row) => chestOwnerOf(facts.boxes, [row], [], facts.placed.has(`${row.x},${row.y},${row.z}`), plots) === null);
}

/** A storage container standing in the world. */
export interface StorageBlock extends Position3 {
  readonly blockName: string;
}

/**
 * The storage containers (the game's family) standing in the box `min`..`max`, read from the world; `unloaded`: part of
 * the box was not loaded, so there may be more.
 */
export async function storageBlocks(runtime: Pick<BotRuntime, "blocksIn" | "itemFamily">, min: Position3, max: Position3): Promise<{ readonly containers: readonly StorageBlock[]; readonly unloaded: boolean }> {
  const [{ blocks }, family] = await Promise.all([runtime.blocksIn(min, max), runtime.itemFamily(STORAGE_FAMILY)]);
  const storage = new Set(family);
  const containers = [...blocks].filter(([, name]) => storage.has(name)).map(([key, blockName]) => {
    const [x = 0, y = 0, z = 0] = key.split(",").map(Number);
    return { x, y, z, blockName };
  });
  return { containers, unloaded: [...blocks.values()].includes(UNLOADED_CELL) };
}

/**
 * The containers `self` knows near a point that are its private stores: none of a village warehouse's, whose chests every
 * member shares, even one it placed (collaboration S3 D5; plan 2026-12-25-collab-after-trust Task 1b). None when either
 * read fails or the protected areas are not read whole: no chest is then sure to be no warehouse's.
 */
export async function privateContainers(runtime: Pick<BotRuntime, "knownContainers" | "readProtectedRegions">, self: string, near: Position3, within: number, dimension: string): Promise<readonly KnownContainer[]> {
  const areas = areasOnce(runtime);
  const chests = await runtime.knownContainers(self, near, within, dimension, areas.readProtectedRegions).catch(() => []);
  return withoutWarehouseChests(areas, chests, dimension).catch(() => []);
}

/** The protected areas as one look at the chests reads them: read at the first filter that asks, and the same answer to the next. */
export function areasOnce(runtime: Pick<BotRuntime, "readProtectedRegions">): Pick<BotRuntime, "readProtectedRegions"> {
  let read: ReturnType<BotRuntime["readProtectedRegions"]> | null = null;
  return { readProtectedRegions: () => (read ??= runtime.readProtectedRegions()) };
}

/** `chests` of `dimension` less a village warehouse's. Throws when the protected areas cannot be read whole: no chest is then sure to be no warehouse's. */
export async function withoutWarehouseChests<Chest extends Position3>(runtime: Pick<BotRuntime, "readProtectedRegions">, chests: readonly Chest[], dimension: string): Promise<readonly Chest[]> {
  if (chests.length === 0) return chests;
  const areas = await runtime.readProtectedRegions();
  if (!areas.complete) throw new Error("the protected areas were not read whole");
  const warehouses = plotBoxesIn(areas.values, dimension).stores;
  return chests.filter((chest) => !warehouses.some((box) => holds(box, chest)));
}

/** The plot boxes of the bot's protected areas in `dimension` (an area without a dimension counts in it): what `ownChests` reads for the warehouses. */
export function plotBoxesIn(areas: readonly (Pick<ProtectedRegion, "min" | "max" | "village" | "plot"> & { readonly dimension?: string })[], dimension: string): PlotBoxes {
  return plotBoxesFor(areas.filter((area) => area.dimension === undefined || sameDimension(area.dimension, dimension)));
}

/**
 * The chests the bot knows of near a point (`sql`: its rows, null for none), judged by `ownChests`, with the evidence of the
 * read: `complete` is false when the rows were cut or the read failed, so a caller that gives land back never trusts a short list.
 */
export async function readKnownChests(
  sql: string | null,
  rows: (sql: string) => Promise<KnowledgeRead<readonly (string | number | null)[]>>,
  query: BotDataQuery,
  self: string,
  dimension: string,
  regions: () => Promise<Parameters<typeof plotBoxesIn>[0]>,
): Promise<KnowledgeRead<KnownContainer>> {
  if (sql === null) return { values: [], complete: true };
  const read = await rows(sql);
  const facts = await readChestFacts(query, self, dimension);
  return { values: ownChests(read.values.map(containerRow), facts, plotBoxesIn(await regions(), dimension)), complete: read.complete };
}
