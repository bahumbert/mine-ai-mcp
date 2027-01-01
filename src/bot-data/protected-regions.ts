import { z } from "zod";
import type { BlockCorner, ProtectedRegion, ReleasedSeen } from "../world/protected-regions.js";
import { PLOT_KINDS, type PlotKind } from "../world/plots.js";
import type { BotDataOperation } from "./bot-data-operations.js";
import { BotDataWorkerLost } from "./bot-data-worker-lost.js";
import { dataVersionOp } from "./operations/places.js";
import { listRegionsOp, listReleasedOp, protectPlotOp, protectRegionOp, removeSeenOp, setSeenVillageOp, unprotectRegionOp } from "./operations/setup.js";
import type { SqlBotData, SqlBotDataRow } from "./sql-bot-data.js";

/** A region is one build, not a claim on the map (territories are Phase 5). */
export const MAX_REGION_SIDE = 64;

/** A box: its corners, its owner and, for a built box, the land of the plot it is in (`land`: that plot's region id). */
export interface RegionRequest {
  readonly dimension: string;
  readonly min: BlockCorner;
  readonly max: BlockCorner;
  readonly owner: string;
  readonly label: string;
  readonly reason: string;
  readonly createdBy: string;
  readonly land?: number;
  /** A village region (collaboration S1): stored flagged; absent or false is an ordinary region. */
  readonly village?: boolean;
  /** A seen region (collaboration S2, D7): the zone pass's row, stored for another owner; absent or false is an ordinary one. */
  readonly seen?: boolean;
  /** A seen plain box's sign door: the block its release is recorded under (stored only with `seen`; no other box keeps one). */
  readonly door?: BlockCorner;
}

/**
 * A plot (ADR-035): its kind and centre; its box follows from them (`plotBox`, world/plots.ts). `small`: a home's 9 x 9
 * plot. `village`: a village plot (collaboration S1). `createdBy` is the storing bot's name, which a village ask may
 * also touch the plots of.
 */
export interface PlotRegionRequest {
  readonly dimension: string;
  readonly kind: PlotKind;
  readonly centre: BlockCorner;
  readonly small?: true;
  readonly owner: string;
  readonly label: string;
  readonly reason: string;
  readonly createdBy: string;
  readonly village?: boolean;
  /** A seen plot (collaboration S2, D7): the zone pass's row, stored for another owner. */
  readonly seen?: boolean;
}

export type ProtectOutcome =
  | { readonly kind: "created" | "existing"; readonly region: ProtectedRegion }
  | { readonly kind: "too_large"; readonly side: number }
  | { readonly kind: "limit_reached" }
  | { readonly kind: "built_box_outside_plot"; readonly regionId: number }
  | { readonly kind: "land_not_plot"; readonly regionId: number };

export type PlotOutcome =
  | { readonly kind: "created" | "existing"; readonly region: ProtectedRegion }
  | { readonly kind: "plot_overlap"; readonly region: ProtectedRegion }
  | { readonly kind: "not_touching"; readonly plotKind: PlotKind }
  | { readonly kind: "limit_reached" };

export type UnprotectOutcome =
  | { readonly kind: "removed"; readonly region: ProtectedRegion }
  | { readonly kind: "not_found" }
  /** Another bot stored it (a shared file written by several hosts): only that bot may remove it. */
  | { readonly kind: "not_held"; readonly region: ProtectedRegion };

const rowSchema = z.object({
  region_id: z.number().int().positive(),
  dimension: z.string().min(1),
  min_x: z.number().int(),
  min_y: z.number().int(),
  min_z: z.number().int(),
  max_x: z.number().int(),
  max_y: z.number().int(),
  max_z: z.number().int(),
  owner: z.string().min(1),
  label: z.string().min(1),
  plot_kind: z.enum(PLOT_KINDS).nullable(),
  centre_x: z.number().int().nullable(),
  centre_y: z.number().int().nullable(),
  centre_z: z.number().int().nullable(),
  land_id: z.number().int().positive().nullable(),
  created_by_bot_id: z.string().min(1),
  village: z.number().int().min(0).max(1),
  seen: z.number().int().min(0).max(1),
});

/**
 * A stored row as a region. `ownBotId`: the id this bot's regions carry in `created_by_bot_id`; a row another bot
 * stored (another host of a shared file, `--bot-data-scope shared`) is a `peer` region. Null: every row of the file is
 * this bot's own (the default per-bot file has one writer).
 */
function parseRegion(row: SqlBotDataRow, ownBotId: string | null): ProtectedRegion {
  const parsed = rowSchema.parse(row);
  const peer = ownBotId !== null && parsed.created_by_bot_id !== ownBotId;
  const base = {
    regionId: parsed.region_id,
    dimension: parsed.dimension,
    min: { x: parsed.min_x, y: parsed.min_y, z: parsed.min_z },
    max: { x: parsed.max_x, y: parsed.max_y, z: parsed.max_z },
    owner: parsed.owner,
    label: parsed.label,
    landId: parsed.land_id,
    heldBy: parsed.created_by_bot_id,
    peer,
    // Only this bot's own village row carries the flag: an ordinary row reads with no `village` key, as before the
    // column, and a peer's flag is its host's knowledge, never read here (ADR-035 point 6).
    ...(parsed.village === 1 && !peer ? { village: true } : {}),
    // The seen flag is this bot's own too, and only on a plot or a plain box: a built box (a row with a land and no plot
    // kind) is kept by its land, so the zone pass never drops it.
    ...(parsed.seen === 1 && !peer && (parsed.plot_kind !== null || parsed.land_id === null) ? { seen: true as const } : {}),
  };
  if (parsed.plot_kind === null) {
    // Only a seen plain box keeps a centre with no plot kind: its sign's door (collaboration S1c).
    const { centre_x: x, centre_y: y, centre_z: z } = parsed;
    if (base.seen !== true || x === null || y === null || z === null) return Object.freeze(base);
    return Object.freeze({ ...base, door: Object.freeze({ x, y, z }) });
  }
  if (parsed.centre_x === null || parsed.centre_y === null || parsed.centre_z === null) {
    throw new Error(`Protected region ${parsed.region_id} is a plot with no centre.`);
  }
  return Object.freeze({
    ...base,
    plot: Object.freeze({
      kind: parsed.plot_kind,
      centre: Object.freeze({ x: parsed.centre_x, y: parsed.centre_y, z: parsed.centre_z }),
    }),
  });
}

function parseRegions(rows: readonly SqlBotDataRow[], ownBotId: string | null): readonly ProtectedRegion[] {
  return Object.freeze(rows.map((row) => parseRegion(row, ownBotId)));
}

/**
 * The bot's protected regions, kept in memory: navigation asks about them for every break it prices, far too often
 * for a query. Each protect, plot and unprotect is one store operation that returns the list it left, so the copy is
 * exact after every write; `reload()` reads the list again after the store starts over. Hosts sharing one database
 * (`--bot-data-scope shared`) see each other's regions after a `refresh()`, and the ones another host stored are
 * `peer` regions here. The regions of the other bots' own files are not this store's: `peer-regions.ts` reads them,
 * and only when the host shares regions (`--share-regions`, off by default: ADR-035 point 6).
 */
export class ProtectedRegionStore {
  readonly #data: SqlBotData;
  readonly #botId: string | null;
  #regions: readonly ProtectedRegion[];
  /** `PRAGMA data_version` at the last `refresh()` (or at the open). */
  #dataVersion: number;

  private constructor(data: SqlBotData, botId: string | null, regions: readonly ProtectedRegion[], dataVersion: number) {
    this.#data = data;
    this.#botId = botId;
    this.#regions = regions;
    this.#dataVersion = dataVersion;
  }

  /**
   * Reads the stored regions once; the start-up block awaits it before the first listener. `botId`: the id this bot's
   * regions carry in `created_by_bot_id`; any other row is a peer's. Left out: every row is this bot's own.
   */
  static async open(data: SqlBotData, botId: string | null = null): Promise<ProtectedRegionStore> {
    const dataVersion = await data.run(dataVersionOp, undefined);
    return new ProtectedRegionStore(data, botId, parseRegions(await data.run(listRegionsOp, undefined), botId), dataVersion);
  }

  list(): readonly ProtectedRegion[] {
    return this.#regions;
  }

  async protect(request: RegionRequest, now: Date = new Date()): Promise<ProtectOutcome> {
    const { decision, regions } = await this.#write(protectRegionOp, {
      request,
      createdAt: now.toISOString(),
      maxSide: MAX_REGION_SIDE,
    });
    this.#regions = this.#parse(regions);
    switch (decision.kind) {
      case "too_large":
      case "limit_reached":
      case "built_box_outside_plot":
      case "land_not_plot":
        return decision;
      case "created":
      case "existing":
        return { kind: decision.kind, region: this.#stored(decision.regionId) };
    }
  }

  async protectPlot(request: PlotRegionRequest, now: Date = new Date()): Promise<PlotOutcome> {
    const { decision, regions } = await this.#write(protectPlotOp, { request, createdAt: now.toISOString() });
    this.#regions = this.#parse(regions);
    switch (decision.kind) {
      case "limit_reached":
      case "not_touching":
        return decision;
      case "plot_overlap":
        return { kind: "plot_overlap", region: this.#stored(decision.regionId) };
      case "created":
      case "existing":
        return { kind: decision.kind, region: this.#stored(decision.regionId) };
    }
  }

  /** Removes one region of this bot; a region another bot stored stays (`not_held`), and nothing is written for it. */
  async unprotect(regionId: number): Promise<UnprotectOutcome> {
    const held = this.#regions.find((stored) => stored.regionId === regionId);
    if (held?.peer) return { kind: "not_held", region: held };
    // The operation judges the creator too: a row this store has not read yet (another bot's) is not removed either.
    const { region, removed, regions } = await this.#write(unprotectRegionOp, { regionId, botId: this.#botId });
    this.#regions = this.#parse(regions);
    if (region === null) return { kind: "not_found" };
    return removed
      ? { kind: "removed", region: parseRegion(region, this.#botId) }
      : { kind: "not_held", region: parseRegion(region, this.#botId) };
  }

  /**
   * Removes one row the zone pass saw, while it is still seen (`removeSeenOp`); true when it was removed. A row another
   * bot stored is never removed here, as in `unprotect`, even one this store has not read yet. No release record is written.
   */
  async removeSeen(regionId: number): Promise<boolean> {
    const held = this.#regions.find((stored) => stored.regionId === regionId);
    if (held?.peer) return false;
    const { removed, regions } = await this.#write(removeSeenOp, { regionId, botId: this.#botId });
    this.#regions = this.#parse(regions);
    return removed;
  }

  /**
   * Sets (`true`) or clears the village flag of one row the zone pass saw, while it is still seen (`setSeenVillageOp`);
   * true when it was changed. A row another bot stored is never changed here, as in `removeSeen`.
   */
  async setSeenVillage(regionId: number, village: boolean): Promise<boolean> {
    const held = this.#regions.find((stored) => stored.regionId === regionId);
    if (held?.peer) return false;
    const { changed, regions } = await this.#write(setSeenVillageOp, { regionId, village, botId: this.#botId });
    this.#regions = this.#parse(regions);
    return changed;
  }

  /** The plots and plain boxes the zone pass released (`released_seen`): the pass does not store them again. */
  async released(): Promise<readonly ReleasedSeen[]> {
    return this.#data.run(listReleasedOp, undefined);
  }

  /** Reads the stored regions again. */
  async reload(): Promise<void> {
    this.#regions = this.#parse(await this.#data.run(listRegionsOp, undefined));
  }

  /**
   * Reloads when another connection committed to the file since the last check (hosts sharing one file,
   * `--bot-data-scope shared`); true when it did. `PRAGMA data_version` never moves for this store's own writes, and
   * it is read before the list, so a commit landing between the two is seen at the next call.
   */
  async refresh(): Promise<boolean> {
    const version = await this.#data.run(dataVersionOp, undefined);
    if (version === this.#dataVersion) return false;
    this.#dataVersion = version;
    await this.reload();
    return true;
  }

  #parse(rows: readonly SqlBotDataRow[]): readonly ProtectedRegion[] {
    return parseRegions(rows, this.#botId);
  }

  /**
   * Runs one change of the list. A change that died with its store worker may have committed, so the list is read again
   * from the replacement before the caller hears of the loss: the next route and the next call see what is stored.
   */
  async #write<A, R>(operation: BotDataOperation<A, R>, args: A): Promise<R> {
    try {
      return await this.#data.run(operation, args);
    } catch (cause) {
      // A stopped store cannot be read: the list stays as it was.
      if (cause instanceof BotDataWorkerLost) await this.reload().catch(() => {});
      throw cause;
    }
  }

  #stored(regionId: number): ProtectedRegion {
    const region = this.#regions.find((stored) => stored.regionId === regionId);
    if (region === undefined) throw new Error(`Protected region ${regionId} was not read back.`);
    return region;
  }
}

/**
 * The columns of a read-only read of another bot's file (`peer-regions.ts`): the box, its owner and who stored it. A
 * peer's region is a plain box here (its plot and land mean nothing outside its own file), and a file written before
 * lands has no plot columns to read.
 */
export const PROTECTED_REGION_COLUMNS =
  "region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, created_by_bot_id, " +
  "NULL AS plot_kind, NULL AS centre_x, NULL AS centre_y, NULL AS centre_z, NULL AS land_id, 0 AS village, 0 AS seen";

/** A row of another bot's file as a region: always a `peer`'s. */
export function parsePeerRegion(row: SqlBotDataRow): ProtectedRegion {
  return Object.freeze({ ...parseRegion(row, null), peer: true });
}
