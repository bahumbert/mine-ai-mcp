// The wall columns a bot claims, in memory: one holder per column of a dimension. The village board keeps the map and asks
// these functions (`claimColumns`, `releaseColumns`, `heldColumns` on `VillageBoard`); a restart frees them.
import { sameDimension } from "../bot-data-sql.ts";
import { bareDimension } from "../land/plots.ts";
import { columnKey, type Column } from "./wall-line.ts";

/** The claims of the board, keyed by dimension and column. */
export type WallClaims = Map<string, { readonly dimension: string; readonly column: Column; readonly by: string }>;

/** Same bot as the board's name key (lower case). */
const sameBot = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function claimKey(dimension: string, column: Column): string {
  return `${bareDimension(dimension)}\u0000${columnKey(column)}`;
}

/**
 * Holds the columns of a wall for `by` in `dimension`. Refused, with the holder's name, when a column is held by another
 * bot; a refused claim holds none of its columns. A bot's repeat claim of its own columns is ok.
 */
export function claimWallColumns(claims: WallClaims, dimension: string, columns: readonly Column[], by: string): { ok: true } | { holder: string } {
  for (const column of columns) {
    const held = claims.get(claimKey(dimension, column));
    if (held !== undefined && !sameBot(held.by, by)) return { holder: held.by };
  }
  // The holder keeps the name it first claimed under: a repeat claim in another case stores nothing new.
  const holder = columns.map((column) => claims.get(claimKey(dimension, column))?.by).find((name) => name !== undefined) ?? by;
  for (const column of columns) claims.set(claimKey(dimension, column), { dimension, column, by: holder });
  return { ok: true };
}

/** Frees every column `by` holds; the columns of other bots stay held. */
export function releaseWallColumns(claims: WallClaims, by: string): void {
  for (const [mapKey, claim] of claims) {
    if (sameBot(claim.by, by)) claims.delete(mapKey);
  }
}

/** The columns held in `dimension`, each with its holder. */
export function heldWallColumns(claims: WallClaims, dimension: string): { x: number; z: number; by: string }[] {
  const held: { x: number; z: number; by: string }[] = [];
  for (const claim of claims.values()) {
    if (sameDimension(claim.dimension, dimension)) held.push({ x: claim.column.x, z: claim.column.z, by: claim.by });
  }
  return held;
}
