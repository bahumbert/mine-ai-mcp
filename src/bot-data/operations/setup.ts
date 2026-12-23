// Bot-data operations for the setup group: the protected regions (read at start, written by the region actions).
// Registered by ./index.ts. Each body runs on the store's connection; its args are structured-clone data and its
// rows are parsed by the caller (`protected-regions.ts`).
import type { DatabaseSync } from "node:sqlite";
import { decidePlot, insideColumns, landCount, MAX_LANDS, sameOwner, type LandRow, type PlotKind } from "../../world/plots.js";
import { defineBotDataOperation, rows } from "../bot-data-operations.js";
import type { ReleasedSeen } from "../../world/protected-regions.js";
import type { PlotRegionRequest, RegionRequest } from "../protected-regions.js";
import type { SqlBotDataRow } from "../sql-bot-data.js";

/** The columns every region read returns, in the order `protected-regions.ts` parses them. */
const REGION_COLUMNS =
  "region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, plot_kind, centre_x, centre_y, centre_z, land_id, created_by_bot_id, village, seen";

export interface ProtectRegionArgs {
  readonly request: RegionRequest;
  readonly createdAt: string;
  /** The side limit of a box (`MAX_REGION_SIDE`); the land limit is `MAX_LANDS` (world/plots.ts). */
  readonly maxSide: number;
}

export interface ProtectPlotArgs {
  readonly request: PlotRegionRequest;
  readonly createdAt: string;
}

/** What the box rule decided; `created` and `existing` name the region's id. */
export type ProtectRegionDecision =
  | { readonly kind: "created" | "existing"; readonly regionId: number }
  | { readonly kind: "too_large"; readonly side: number }
  | { readonly kind: "limit_reached" }
  | { readonly kind: "built_box_outside_plot"; readonly regionId: number }
  | { readonly kind: "land_not_plot"; readonly regionId: number };

/** What the plot rule decided; `plot_overlap` names the row it overlaps. */
export type ProtectPlotDecision =
  | { readonly kind: "created" | "existing"; readonly regionId: number }
  | { readonly kind: "plot_overlap"; readonly regionId: number }
  | { readonly kind: "not_touching"; readonly plotKind: PlotKind }
  | { readonly kind: "limit_reached" };

export interface ProtectResult<Decision> {
  readonly decision: Decision;
  /** The stored regions after the decision, read in the same operation. */
  readonly regions: SqlBotDataRow[];
}

export interface UnprotectRegionResult {
  /** The row, or null when there is no such region. */
  readonly region: SqlBotDataRow | null;
  /** False when the row is another bot's (`botId` given and not its creator): nothing is removed or written then. */
  readonly removed: boolean;
  readonly regions: SqlBotDataRow[];
}

export interface RemoveSeenResult {
  /** False when the row is not stored, is no longer seen, or is another bot's (nothing is written then). */
  readonly removed: boolean;
  readonly regions: SqlBotDataRow[];
}

/** Every stored region, in id order. */
export const listRegionsOp = defineBotDataOperation<void, SqlBotDataRow[]>(
  "list-regions",
  (database) => regionRows(database),
  { kind: "read" },
);

/**
 * Decides and writes one box: the side limit, then the same box for the same owner (already stored, nothing written),
 * then the land of a built box (`land`: a plot of this owner that holds the box), else a new land, then the insert.
 * The new list is read in the same operation.
 */
export const protectRegionOp = defineBotDataOperation<ProtectRegionArgs, ProtectResult<ProtectRegionDecision>>(
  "protect-region",
  (database, args) => ({ decision: decideBox(database, args), regions: regionRows(database) }),
);

/**
 * Decides and writes one plot (`decidePlot`, world/plots.ts, over the rows read here). The new list is read in the same
 * operation.
 */
export const protectPlotOp = defineBotDataOperation<ProtectPlotArgs, ProtectResult<ProtectPlotDecision>>(
  "protect-plot",
  (database, args) => ({ decision: decidePlotRow(database, args), regions: regionRows(database) }),
);

/**
 * Removes one region by id. When its land's first plot goes, the land's other rows take the smallest remaining plot
 * as their first (a reused id never merges two lands). The new list is read in the same operation.
 */
export const unprotectRegionOp = defineBotDataOperation<{ readonly regionId: number; readonly botId: string | null }, UnprotectRegionResult>(
  "unprotect-region",
  (database, { regionId, botId }) => {
    const region = rows(database, `SELECT ${REGION_COLUMNS} FROM protected_regions WHERE region_id = ?`, [regionId])[0] ?? null;
    const removed = region !== null && !isPeerRow(region, botId);
    if (region !== null && removed) {
      removeRegionRow(database, regionId);
      // A seen plot leaves a release record, so the next zone pass does not store it again. `removeSeenOp` leaves none.
      if (Number(region.seen) === 1 && region.plot_kind !== null) recordRelease(database, region);
    }
    return { region, removed, regions: regionRows(database) };
  },
);

/**
 * Removes one row the zone pass saw, only while it is still seen and it is not another bot's: a row the pass no longer
 * sees (turned told) stays. No release record is written: the pass may store the row again. The new list is read in the
 * same operation.
 */
export const removeSeenOp = defineBotDataOperation<{ readonly regionId: number; readonly botId: string | null }, RemoveSeenResult>(
  "remove-seen",
  (database, { regionId, botId }) => {
    const row = rows(database, "SELECT seen, created_by_bot_id FROM protected_regions WHERE region_id = ?", [regionId])[0];
    const removed = row !== undefined && Number(row.seen) === 1 && !isPeerRow(row, botId);
    if (removed) removeRegionRow(database, regionId);
    return { removed, regions: regionRows(database) };
  },
);

/** Every release record, in the order they were made. */
export const listReleasedOp = defineBotDataOperation<void, ReleasedSeen[]>(
  "list-released-seen",
  (database) => rows(database, "SELECT dimension, plot_kind, centre_x, centre_y, centre_z, owner FROM released_seen ORDER BY released_id", [])
    .map((row) => ({
      dimension: String(row.dimension),
      kind: row.plot_kind === null ? null : (String(row.plot_kind) as PlotKind),
      centre: { x: Number(row.centre_x), y: Number(row.centre_y), z: Number(row.centre_z) },
      owner: String(row.owner),
    })),
  { kind: "read" },
);

/** A row another bot created, as the store's `peer` rule reads it: only when this store has a bot id. */
function isPeerRow(row: SqlBotDataRow, botId: string | null): boolean {
  return botId !== null && String(row.created_by_bot_id) !== botId;
}

/** Deletes one row; when its land's first plot goes, the land's other rows take the smallest remaining plot as their first. */
function removeRegionRow(database: DatabaseSync, regionId: number): void {
  const successor = rows(
    database,
    "SELECT region_id FROM protected_regions WHERE land_id = ? ORDER BY plot_kind IS NULL, region_id LIMIT 1",
    [regionId],
  )[0];
  if (successor !== undefined) {
    const successorId = Number(successor.region_id);
    database.prepare("UPDATE protected_regions SET land_id = CASE WHEN region_id = ? THEN NULL ELSE ? END WHERE land_id = ?")
      .run(successorId, successorId, regionId);
  }
  database.prepare("DELETE FROM protected_regions WHERE region_id = ?").run(regionId);
}

/** Records a released plot (`released_seen`); a plot already recorded stays as it is (only a duplicate is ignored). */
function recordRelease(database: DatabaseSync, region: SqlBotDataRow): void {
  database.prepare(
    "INSERT INTO released_seen (dimension, plot_kind, centre_x, centre_y, centre_z, owner) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
  ).run(String(region.dimension), String(region.plot_kind), Number(region.centre_x), Number(region.centre_y), Number(region.centre_z), String(region.owner));
}

function decideBox(database: DatabaseSync, { request, createdAt, maxSide }: ProtectRegionArgs): ProtectRegionDecision {
  const side = Math.max(request.max.x - request.min.x, request.max.y - request.min.y, request.max.z - request.min.z) + 1;
  if (side > maxSide) return { kind: "too_large", side };
  // Protecting a house again on resume, after a restart or twice by mistake changes nothing. The owner is compared
  // with `sameOwner` (world/plots.ts), as every reader compares owners.
  const sameBox = rows(
    database,
    `SELECT region_id, owner FROM protected_regions
      WHERE dimension = ? AND min_x = ? AND min_y = ? AND min_z = ? AND max_x = ? AND max_y = ? AND max_z = ?
      ORDER BY region_id`,
    [request.dimension, request.min.x, request.min.y, request.min.z, request.max.x, request.max.y, request.max.z],
  );
  const existing = sameBox.find((region) => sameOwner(String(region.owner), request.owner));
  if (existing !== undefined) return { kind: "existing", regionId: Number(existing.region_id) };
  const all = landRows(database);
  let landId: number | null = null;
  if (request.land === undefined) {
    if (landCount(all) >= MAX_LANDS) return { kind: "limit_reached" };
  } else {
    // A built box takes the land of the plot it is in: `land` must name this owner's plot in this dimension (a missing
    // id, a box or another owner's row is no plot of the land), and the box's columns must lie in that plot.
    const plot = all.find((row) => row.regionId === request.land);
    if (plot === undefined || plot.plot === undefined || plot.dimension !== request.dimension || !sameOwner(plot.owner, request.owner)) {
      return { kind: "land_not_plot", regionId: request.land };
    }
    if (!insideColumns({ min: request.min, max: request.max }, plot)) {
      return { kind: "built_box_outside_plot", regionId: request.land };
    }
    landId = plot.landId ?? plot.regionId;
  }
  const regionId = insertRegion(database, {
    dimension: request.dimension, min: request.min, max: request.max, owner: request.owner, label: request.label,
    reason: request.reason, createdBy: request.createdBy, createdAt, plot: undefined, landId, village: request.village === true,
  });
  return { kind: "created", regionId };
}

function decidePlotRow(database: DatabaseSync, { request, createdAt }: ProtectPlotArgs): ProtectPlotDecision {
  const village = request.village === true;
  const decision = decidePlot(landRows(database), {
    dimension: request.dimension, owner: request.owner, kind: request.kind, centre: request.centre,
    village, self: request.createdBy,
  });
  switch (decision.kind) {
    case "existing":
      // The same plot asked again as a village plot: this bot's own stored row takes the flag (nothing else changes).
      // Another host's row of a shared file is never flagged here: its host decides what it knows (ADR-035 point 6).
      if (village && decision.row.village !== true) {
        database.prepare("UPDATE protected_regions SET village = 1 WHERE region_id = ? AND created_by_bot_id = ?")
          .run(decision.row.regionId, request.createdBy);
      }
      return { kind: "existing", regionId: decision.row.regionId };
    case "plot_overlap":
      return { kind: "plot_overlap", regionId: decision.row.regionId };
    case "not_touching":
      return { kind: "not_touching", plotKind: request.kind };
    case "limit_reached":
      return { kind: "limit_reached" };
    case "create": {
      const regionId = insertRegion(database, {
        dimension: request.dimension, min: decision.box.min, max: decision.box.max, owner: request.owner,
        label: request.label, reason: request.reason, createdBy: request.createdBy, createdAt,
        plot: { kind: request.kind, centre: request.centre }, landId: decision.landId, village,
      });
      return { kind: "created", regionId };
    }
  }
}

interface NewRegion {
  readonly dimension: string;
  readonly min: { readonly x: number; readonly y: number; readonly z: number };
  readonly max: { readonly x: number; readonly y: number; readonly z: number };
  readonly owner: string;
  readonly label: string;
  readonly reason: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly plot: { readonly kind: PlotKind; readonly centre: { readonly x: number; readonly y: number; readonly z: number } } | undefined;
  readonly landId: number | null;
  readonly village: boolean;
}

/** Writes one row and returns its id. A plot's centre columns are set exactly when its kind is. */
function insertRegion(database: DatabaseSync, region: NewRegion): number {
  const row = database.prepare(`
        INSERT INTO protected_regions
          (dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at,
           plot_kind, centre_x, centre_y, centre_z, land_id, village)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING region_id
      `).get(
    region.dimension,
    region.min.x, region.min.y, region.min.z,
    region.max.x, region.max.y, region.max.z,
    region.owner, region.label, region.reason, region.createdBy, region.createdAt,
    region.plot?.kind ?? null, region.plot?.centre.x ?? null, region.plot?.centre.y ?? null, region.plot?.centre.z ?? null,
    region.landId, region.village ? 1 : 0,
  );
  if (!row) throw new Error("Protected region insert returned no stored row.");
  return Number(row.region_id);
}

/** The stored rows as the plot rule reads them. */
function landRows(database: DatabaseSync): LandRow[] {
  return rows(database, `SELECT ${REGION_COLUMNS} FROM protected_regions ORDER BY region_id`, []).map((row) => ({
    regionId: Number(row.region_id),
    dimension: String(row.dimension),
    owner: String(row.owner),
    min: { x: Number(row.min_x), y: Number(row.min_y), z: Number(row.min_z) },
    max: { x: Number(row.max_x), y: Number(row.max_y), z: Number(row.max_z) },
    plot: row.plot_kind === null ? undefined : {
      kind: String(row.plot_kind) as PlotKind,
      centre: { x: Number(row.centre_x), y: Number(row.centre_y), z: Number(row.centre_z) },
    },
    landId: row.land_id === null ? null : Number(row.land_id),
    village: Number(row.village) === 1,
  }));
}

function regionRows(database: DatabaseSync): SqlBotDataRow[] {
  return rows(database, `SELECT ${REGION_COLUMNS} FROM protected_regions ORDER BY region_id`, []);
}
