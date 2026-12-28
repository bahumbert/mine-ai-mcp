// Bot-data operations for the setup group: the protected regions (read at start, written by the region actions).
// Registered by ./index.ts. Each body runs on the store's connection; its args are structured-clone data and its
// rows are parsed by the caller (`protected-regions.ts`).
import type { DatabaseSync } from "node:sqlite";
import { decidePlot, insideColumns, landCount, MAX_LANDS, plotBox, plotGap, sameOwner, standsBeside } from "../../world/plots.js";
import type { LandRow, PlotAsk, PlotDecision, PlotKind, SideAsk } from "../../world/plots.js";
import { defineBotDataOperation, rows } from "../bot-data-operations.js";
import type { BlockCorner, ReleasedSeen } from "../../world/protected-regions.js";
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

export interface SetSeenVillageResult {
  /** False when the row is not stored, is no longer seen, or is another bot's (nothing is written then). */
  readonly changed: boolean;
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
 * A told or asked box for another owner replaces the seen rows it overlaps (D7), except the plot it is built in; an
 * existing box this bot told or asked loses its seen flag. The new list is read in the same operation.
 */
export const protectRegionOp = defineBotDataOperation<ProtectRegionArgs, ProtectResult<ProtectRegionDecision>>(
  "protect-region",
  (database, args) => ({ decision: decideBox(database, args), regions: regionRows(database) }),
);

/**
 * Decides and writes one plot (`decidePlot`, world/plots.ts, over the rows read here). A told or asked plot for another
 * owner replaces the seen rows it overlaps (D7); an existing plot this bot told or asked loses its seen flag. The new
 * list is read in the same operation.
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
      // A seen plot or plain box with a door (its centre columns) leaves a release record, so the next zone pass does not
      // store it again. `removeSeenOp` leaves none.
      if (Number(region.seen) === 1 && (region.plot_kind !== null || region.centre_x !== null)) recordRelease(database, region);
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
    const removed = isOwnSeenRow(database, regionId, botId);
    if (removed) removeRegionRow(database, regionId);
    return { removed, regions: regionRows(database) };
  },
);

/**
 * Sets or clears the village flag of one seen row (the zone pass's village plot or box), only while it is still seen and
 * it is not another bot's; a told row keeps its flag. The new list is read in the same operation.
 */
export const setSeenVillageOp = defineBotDataOperation<
  { readonly regionId: number; readonly village: boolean; readonly botId: string | null },
  SetSeenVillageResult
>(
  "set-seen-village",
  (database, { regionId, village, botId }) => {
    const changed = isOwnSeenRow(database, regionId, botId);
    if (changed) database.prepare("UPDATE protected_regions SET village = ? WHERE region_id = ?").run(village ? 1 : 0, regionId);
    return { changed, regions: regionRows(database) };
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

/** Whether a row is stored, still seen and not another bot's: the only rows the zone pass may change (`removeSeenOp`, `setSeenVillageOp`). */
function isOwnSeenRow(database: DatabaseSync, regionId: number, botId: string | null): boolean {
  const row = rows(database, "SELECT seen, created_by_bot_id FROM protected_regions WHERE region_id = ?", [regionId])[0];
  return row !== undefined && Number(row.seen) === 1 && !isPeerRow(row, botId);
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

/**
 * Records a released plot or plain box (`released_seen`, its kind NULL for a box, its centre the box's door); a record
 * already made stays as it is (only a duplicate is ignored).
 */
function recordRelease(database: DatabaseSync, region: SqlBotDataRow): void {
  database.prepare(
    "INSERT INTO released_seen (dimension, plot_kind, centre_x, centre_y, centre_z, owner) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
  ).run(
    String(region.dimension),
    region.plot_kind === null ? null : String(region.plot_kind),
    Number(region.centre_x), Number(region.centre_y), Number(region.centre_z),
    String(region.owner),
  );
}

/** A seen row is the zone pass's row of another member: a bot is never asked to store one for its own owner (D7). */
function refuseOwnSeen(request: { readonly owner: string; readonly createdBy: string; readonly seen?: boolean }): void {
  if (request.seen === true && sameOwner(request.owner, request.createdBy)) {
    throw new Error("A seen row cannot be stored for the bot's own owner.");
  }
}

/**
 * The seen rows an ask of this bot replaces (D7, told and asked win): the rows the zone pass saw and this bot stored,
 * that `overlaps` says the ask covers, but no farm or pen for a house, nor the reverse (`standsBeside`). Their ids, in
 * row order.
 */
function seenRowsReplaced(
  database: DatabaseSync,
  ask: SideAsk & { readonly self: string },
  all: readonly LandRow[],
  overlaps: (row: LandRow) => boolean,
): number[] {
  const seenIds = new Set(
    rows(database, "SELECT region_id FROM protected_regions WHERE seen = 1 AND created_by_bot_id = ?", [ask.self])
      .map((row) => Number(row.region_id)),
  );
  return all.filter((row) => seenIds.has(row.regionId) && !standsBeside(row, ask) && overlaps(row)).map((row) => row.regionId);
}

/** Whether a stored row's box and a box request share a block (the same dimension, all three axes). */
function boxesOverlap(row: LandRow, request: RegionRequest): boolean {
  return row.dimension === request.dimension
    && row.min.x <= request.max.x && request.min.x <= row.max.x
    && row.min.y <= request.max.y && request.min.y <= row.max.y
    && row.min.z <= request.max.z && request.min.z <= row.max.z;
}

/**
 * Whether an ask replaces the seen rows it overlaps (D7): a told or asked ask for an owner other than the bot's own. A
 * bot's own plot or box may touch another owner's seen row but never overlap it (D6): the rule refuses it.
 */
function replacesSeen(request: { readonly owner: string; readonly createdBy: string; readonly seen?: boolean }): boolean {
  return request.seen !== true && !sameOwner(request.owner, request.createdBy);
}

/**
 * Clears the zone pass's flag on this bot's row that an ask now tells or asks: it is no longer seen. A plain box that
 * loses its flag also loses its door (its centre columns hold the door only while it is seen).
 */
function clearSeen(database: DatabaseSync, regionId: number, createdBy: string): void {
  database.prepare(
    `UPDATE protected_regions SET seen = 0,
       centre_x = CASE WHEN plot_kind IS NULL THEN NULL ELSE centre_x END,
       centre_y = CASE WHEN plot_kind IS NULL THEN NULL ELSE centre_y END,
       centre_z = CASE WHEN plot_kind IS NULL THEN NULL ELSE centre_z END
     WHERE region_id = ? AND created_by_bot_id = ?`,
  ).run(regionId, createdBy);
}

type BoxPlace = { readonly refusal: ProtectRegionDecision } | { readonly landId: number | null };

/** The land of a box over the rows given: a plain box takes a new land (limited unless seen), a built box its plot's land. */
function placeBox(all: readonly LandRow[], request: RegionRequest, seen: boolean): BoxPlace {
  if (request.land === undefined) {
    return !seen && landCount(all) >= MAX_LANDS ? { refusal: { kind: "limit_reached" } } : { landId: null };
  }
  // A built box takes the land of the plot it is in: `land` must name this owner's plot in this dimension (a missing
  // id, a box or another owner's row is no plot of the land), and the box's columns must lie in that plot.
  const plot = all.find((row) => row.regionId === request.land);
  if (plot === undefined || plot.plot === undefined || plot.dimension !== request.dimension || !sameOwner(plot.owner, request.owner)) {
    return { refusal: { kind: "land_not_plot", regionId: request.land } };
  }
  if (!insideColumns({ min: request.min, max: request.max }, plot)) {
    return { refusal: { kind: "built_box_outside_plot", regionId: request.land } };
  }
  return { landId: plot.landId ?? plot.regionId };
}

function decideBox(database: DatabaseSync, args: ProtectRegionArgs): ProtectRegionDecision {
  const { request, createdAt, maxSide } = args;
  refuseOwnSeen(request);
  const side = Math.max(request.max.x - request.min.x, request.max.y - request.min.y, request.max.z - request.min.z) + 1;
  if (side > maxSide) return { kind: "too_large", side };
  const seen = request.seen === true;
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
  if (existing !== undefined) {
    const regionId = Number(existing.region_id);
    // A told ask flags this bot's seen box as a village row (the plot path flags it too); a box already told stays as it is.
    if (!seen && request.village === true) {
      database.prepare("UPDATE protected_regions SET village = 1 WHERE region_id = ? AND created_by_bot_id = ? AND seen = 1")
        .run(regionId, request.createdBy);
    }
    if (!seen) clearSeen(database, regionId, request.createdBy);
    return { kind: "existing", regionId };
  }
  const all = landRows(database);
  // A told or asked box replaces the seen rows it overlaps (D7), except the plot it is built in (its land's plot is
  // not replaced); a seen box replaces none.
  const replaced = replacesSeen(request)
    ? seenRowsReplaced(database, { owner: request.owner, self: request.createdBy }, all, (row) => row.regionId !== request.land && boxesOverlap(row, request))
    : [];
  let place = placeBox(replaced.length === 0 ? all : all.filter((row) => !replaced.includes(row.regionId)), request, seen);
  if ("refusal" in place) return place.refusal;
  if (replaced.length > 0) {
    for (const id of replaced) removeRegionRow(database, id);
    // Read again: a land may have moved to its successor when its head row went.
    place = placeBox(landRows(database), request, seen);
    if ("refusal" in place) throw new Error("A box was refused after its replaced rows were removed.");
  }
  const regionId = insertRegion(database, {
    dimension: request.dimension, min: request.min, max: request.max, owner: request.owner, label: request.label,
    reason: request.reason, createdBy: request.createdBy, createdAt, plot: undefined, landId: place.landId,
    village: request.village === true, seen, door: seen ? request.door : undefined,
  });
  // A told box built in a seen plot makes that plot told too (D7): the zone pass must not drop the plot under the box.
  if (!seen && request.land !== undefined) clearSeen(database, request.land, request.createdBy);
  return { kind: "created", regionId };
}

function decidePlotRow(database: DatabaseSync, { request, createdAt }: ProtectPlotArgs): ProtectPlotDecision {
  refuseOwnSeen(request);
  const village = request.village === true;
  const seen = request.seen === true;
  const ask: PlotAsk = {
    dimension: request.dimension, owner: request.owner, kind: request.kind, centre: request.centre,
    village, self: request.createdBy, seen,
    ...(request.small === true && { small: true as const }),
  };
  const all = landRows(database);
  const first = decidePlot(all, ask);
  if (first.kind === "existing") {
    // The same plot asked again as a village plot: this bot's own stored row takes the flag (nothing else changes).
    // Another host's row of a shared file is never flagged here: its host decides what it knows (ADR-035 point 6).
    if (village && first.row.village !== true) {
      database.prepare("UPDATE protected_regions SET village = 1 WHERE region_id = ? AND created_by_bot_id = ?")
        .run(first.row.regionId, request.createdBy);
    }
    if (!seen) clearSeen(database, first.row.regionId, request.createdBy);
    return { kind: "existing", regionId: first.row.regionId };
  }
  // A told or asked plot replaces the seen rows it overlaps (D7); a seen plot or this bot's own plot replaces none.
  const askBox = plotBox(request.kind, request.centre, request.small);
  const replaced = replacesSeen(request)
    ? seenRowsReplaced(database, { ...ask, self: request.createdBy }, all, (row) => row.dimension === ask.dimension && plotGap(row, askBox) === -1)
    : [];
  let decision = replaced.length === 0 ? first : decidePlot(all.filter((row) => !replaced.includes(row.regionId)), ask);
  if (decision.kind !== "create") return plotRefusal(decision, request.kind);
  if (replaced.length > 0) {
    for (const id of replaced) removeRegionRow(database, id);
    // Read again: a land may have moved to its successor when its head row went.
    decision = decidePlot(landRows(database), ask);
    if (decision.kind !== "create") throw new Error("A plot was refused after its replaced rows were removed.");
  }
  const regionId = insertRegion(database, {
    dimension: request.dimension, min: decision.box.min, max: decision.box.max, owner: request.owner,
    label: request.label, reason: request.reason, createdBy: request.createdBy, createdAt,
    plot: { kind: request.kind, centre: request.centre }, landId: decision.landId, village, seen,
  });
  return { kind: "created", regionId };
}

/** The outcome of a plot the rule refused (every decision but `create`). */
function plotRefusal(decision: PlotDecision, plotKind: PlotKind): ProtectPlotDecision {
  switch (decision.kind) {
    case "existing":
      return { kind: "existing", regionId: decision.row.regionId };
    case "plot_overlap":
      return { kind: "plot_overlap", regionId: decision.row.regionId };
    case "not_touching":
      return { kind: "not_touching", plotKind };
    case "limit_reached":
      return { kind: "limit_reached" };
    case "create":
      throw new Error("A create is not a refusal.");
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
  /** A seen row (D7): the zone pass's row, stored for another owner. */
  readonly seen: boolean;
  /** A seen plain box's door: stored in the centre columns, which a plain box otherwise leaves NULL. */
  readonly door?: BlockCorner;
}

/**
 * Writes one row and returns its id. The centre columns hold a plot's centre, or a seen plain box's door (the block its
 * release is recorded under); a row with neither leaves them NULL.
 */
function insertRegion(database: DatabaseSync, region: NewRegion): number {
  const centre = region.plot?.centre ?? region.door;
  const row = database.prepare(`
        INSERT INTO protected_regions
          (dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at,
           plot_kind, centre_x, centre_y, centre_z, land_id, village, seen)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING region_id
      `).get(
    region.dimension,
    region.min.x, region.min.y, region.min.z,
    region.max.x, region.max.y, region.max.z,
    region.owner, region.label, region.reason, region.createdBy, region.createdAt,
    region.plot?.kind ?? null, centre?.x ?? null, centre?.y ?? null, centre?.z ?? null,
    region.landId, region.village ? 1 : 0, region.seen ? 1 : 0,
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
    label: String(row.label),
    min: { x: Number(row.min_x), y: Number(row.min_y), z: Number(row.min_z) },
    max: { x: Number(row.max_x), y: Number(row.max_y), z: Number(row.max_z) },
    plot: row.plot_kind === null ? undefined : {
      kind: String(row.plot_kind) as PlotKind,
      centre: { x: Number(row.centre_x), y: Number(row.centre_y), z: Number(row.centre_z) },
    },
    landId: row.land_id === null ? null : Number(row.land_id),
    village: Number(row.village) === 1,
    seen: Number(row.seen) === 1,
  }));
}

function regionRows(database: DatabaseSync): SqlBotDataRow[] {
  return rows(database, `SELECT ${REGION_COLUMNS} FROM protected_regions ORDER BY region_id`, []);
}
