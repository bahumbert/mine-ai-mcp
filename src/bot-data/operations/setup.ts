// Bot-data operations for the setup group: the protected regions (read at start, written by the region actions).
// Registered by ./index.ts. Each body runs on the store's connection; its args are structured-clone data and its
// rows are parsed by the caller (`protected-regions.ts`).
import type { DatabaseSync } from "node:sqlite";
import { defineBotDataOperation, rows } from "../bot-data-operations.js";
import type { RegionRequest } from "../protected-regions.js";
import type { SqlBotDataRow } from "../sql-bot-data.js";

export interface RegionLimits {
  readonly maxRegions: number;
  readonly maxSide: number;
}

export interface ProtectRegionArgs {
  readonly request: RegionRequest;
  readonly createdAt: string;
  readonly limits: RegionLimits;
}

/** What the protect rule decided; `created` and `existing` name the region's id. */
export type ProtectRegionDecision =
  | { readonly kind: "created" | "existing"; readonly regionId: number }
  | { readonly kind: "too_large"; readonly side: number }
  | { readonly kind: "limit_reached" };

export interface ProtectRegionResult {
  readonly decision: ProtectRegionDecision;
  /** The stored regions after the decision, read in the same operation. */
  readonly regions: SqlBotDataRow[];
}

export interface UnprotectRegionResult {
  /** The removed region's row, or null when there is no such region (nothing is written then). */
  readonly region: SqlBotDataRow | null;
  readonly regions: SqlBotDataRow[];
}

/** Every stored region, in id order. */
export const listRegionsOp = defineBotDataOperation<void, SqlBotDataRow[]>(
  "list-regions",
  (database) => regionRows(database),
  { kind: "read" },
);

/**
 * Decides and writes one protect: the side limit, then the same box for the same owner (already stored, nothing
 * written), then the count limit, then the insert. The new list is read in the same operation.
 */
export const protectRegionOp = defineBotDataOperation<ProtectRegionArgs, ProtectRegionResult>(
  "protect-region",
  (database, args) => ({ decision: decideProtect(database, args), regions: regionRows(database) }),
);

/** Removes one region by id; the new list is read in the same operation. */
export const unprotectRegionOp = defineBotDataOperation<{ readonly regionId: number }, UnprotectRegionResult>(
  "unprotect-region",
  (database, { regionId }) => {
    const region = rows(database, "SELECT region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label FROM protected_regions WHERE region_id = ?", [regionId])[0] ?? null;
    if (region !== null) database.prepare("DELETE FROM protected_regions WHERE region_id = ?").run(regionId);
    return { region, regions: regionRows(database) };
  },
);

function decideProtect(database: DatabaseSync, { request, createdAt, limits }: ProtectRegionArgs): ProtectRegionDecision {
  const side = Math.max(request.max.x - request.min.x, request.max.y - request.min.y, request.max.z - request.min.z) + 1;
  if (side > limits.maxSide) return { kind: "too_large", side };
  // Protecting a house again on resume, after a restart or twice by mistake changes nothing. The owner is compared
  // as `sameOwner` (world/protected-regions.ts) compares it: lower-cased, in JavaScript.
  const sameBox = rows(
    database,
    `SELECT region_id, owner FROM protected_regions
      WHERE dimension = ? AND min_x = ? AND min_y = ? AND min_z = ? AND max_x = ? AND max_y = ? AND max_z = ?
      ORDER BY region_id`,
    [request.dimension, request.min.x, request.min.y, request.min.z, request.max.x, request.max.y, request.max.z],
  );
  const owner = request.owner.toLowerCase();
  const existing = sameBox.find((region) => String(region.owner).toLowerCase() === owner);
  if (existing !== undefined) return { kind: "existing", regionId: Number(existing.region_id) };
  const stored = Number(rows(database, "SELECT COUNT(*) AS n FROM protected_regions", [])[0]?.n ?? 0);
  if (stored >= limits.maxRegions) return { kind: "limit_reached" };
  const row = database.prepare(`
        INSERT INTO protected_regions
          (dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING region_id
      `).get(
    request.dimension,
    request.min.x, request.min.y, request.min.z,
    request.max.x, request.max.y, request.max.z,
    request.owner, request.label, request.reason, request.createdBy, createdAt,
  );
  if (!row) throw new Error("Protected region insert returned no stored row.");
  return { kind: "created", regionId: Number(row.region_id) };
}

function regionRows(database: DatabaseSync): SqlBotDataRow[] {
  return rows(database, `
      SELECT region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label
      FROM protected_regions ORDER BY region_id
    `, []);
}
