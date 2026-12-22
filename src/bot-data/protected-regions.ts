import { z } from "zod";
import type { BlockCorner, ProtectedRegion } from "../world/protected-regions.js";
import type { PlotKind } from "../world/plots.js";
import type { BotDataOperation } from "./bot-data-operations.js";
import { BotDataWorkerLost } from "./bot-data-worker-lost.js";
import { listRegionsOp, protectPlotOp, protectRegionOp, unprotectRegionOp } from "./operations/setup.js";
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
}

/** A plot (ADR-035): its kind and centre; its box follows from them (`plotBox`, world/plots.ts). */
export interface PlotRegionRequest {
  readonly dimension: string;
  readonly kind: PlotKind;
  readonly centre: BlockCorner;
  readonly owner: string;
  readonly label: string;
  readonly reason: string;
  readonly createdBy: string;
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
  plot_kind: z.enum(["home", "farm", "pen"]).nullable(),
  centre_x: z.number().int().nullable(),
  centre_y: z.number().int().nullable(),
  centre_z: z.number().int().nullable(),
  land_id: z.number().int().positive().nullable(),
});

function parseRegion(row: SqlBotDataRow): ProtectedRegion {
  const parsed = rowSchema.parse(row);
  const base = {
    regionId: parsed.region_id,
    dimension: parsed.dimension,
    min: { x: parsed.min_x, y: parsed.min_y, z: parsed.min_z },
    max: { x: parsed.max_x, y: parsed.max_y, z: parsed.max_z },
    owner: parsed.owner,
    label: parsed.label,
    landId: parsed.land_id,
  };
  if (parsed.plot_kind === null) return Object.freeze(base);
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

function parseRegions(rows: readonly SqlBotDataRow[]): readonly ProtectedRegion[] {
  return Object.freeze(rows.map(parseRegion));
}

/**
 * The bot's protected regions, kept in memory: navigation asks about them for every break it prices, far too often
 * for a query. Each protect, plot and unprotect is one store operation that returns the list it left, so the copy is
 * exact after every write; `reload()` reads the list again after the store starts over. Hosts sharing one database
 * (`--bot-data-scope shared`) see each other's regions only after a restart (regions shared between bots wait for
 * the Phase 5 store).
 */
export class ProtectedRegionStore {
  readonly #data: SqlBotData;
  #regions: readonly ProtectedRegion[];

  private constructor(data: SqlBotData, regions: readonly ProtectedRegion[]) {
    this.#data = data;
    this.#regions = regions;
  }

  /** Reads the stored regions once; the start-up block awaits it before the first listener. */
  static async open(data: SqlBotData): Promise<ProtectedRegionStore> {
    return new ProtectedRegionStore(data, parseRegions(await data.run(listRegionsOp, undefined)));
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
    this.#regions = parseRegions(regions);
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
    this.#regions = parseRegions(regions);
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

  /** Removes one region; null when there is no such region. */
  async unprotect(regionId: number): Promise<ProtectedRegion | null> {
    const { region, regions } = await this.#write(unprotectRegionOp, { regionId });
    this.#regions = parseRegions(regions);
    return region === null ? null : parseRegion(region);
  }

  /** Reads the stored regions again. */
  async reload(): Promise<void> {
    this.#regions = parseRegions(await this.#data.run(listRegionsOp, undefined));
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
