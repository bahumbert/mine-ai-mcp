import { z } from "zod";
import type { BlockCorner, ProtectedRegion } from "../world/protected-regions.js";
import { listRegionsOp, protectRegionOp, unprotectRegionOp } from "./operations/setup.js";
import type { SqlBotData, SqlBotDataRow } from "./sql-bot-data.js";

/** The route check walks every region for each break it prices, so the list stays short. */
export const MAX_PROTECTED_REGIONS = 64;
/** A region is one build, not a claim on the map (territories are Phase 5). */
export const MAX_REGION_SIDE = 64;

export interface RegionRequest {
  readonly dimension: string;
  readonly min: BlockCorner;
  readonly max: BlockCorner;
  readonly owner: string;
  readonly label: string;
  readonly reason: string;
  readonly createdBy: string;
}

export type ProtectOutcome =
  | { readonly kind: "created" | "existing"; readonly region: ProtectedRegion }
  | { readonly kind: "too_large"; readonly side: number }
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
});

function parseRegion(row: SqlBotDataRow): ProtectedRegion {
  const parsed = rowSchema.parse(row);
  return Object.freeze({
    regionId: parsed.region_id,
    dimension: parsed.dimension,
    min: { x: parsed.min_x, y: parsed.min_y, z: parsed.min_z },
    max: { x: parsed.max_x, y: parsed.max_y, z: parsed.max_z },
    owner: parsed.owner,
    label: parsed.label,
  });
}

function parseRegions(rows: readonly SqlBotDataRow[]): readonly ProtectedRegion[] {
  return Object.freeze(rows.map(parseRegion));
}

/**
 * The bot's protected regions, kept in memory: navigation asks about them for every break it prices, far too often
 * for a query. Each protect and unprotect is one store operation that returns the list it left, so the copy is exact
 * after every write; `reload()` reads the list again after the store starts over. Hosts sharing one database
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
    const { decision, regions } = await this.#data.run(protectRegionOp, {
      request,
      createdAt: now.toISOString(),
      limits: { maxRegions: MAX_PROTECTED_REGIONS, maxSide: MAX_REGION_SIDE },
    });
    this.#regions = parseRegions(regions);
    switch (decision.kind) {
      case "too_large":
      case "limit_reached":
        return decision;
      case "created":
      case "existing": {
        const region = this.#regions.find((stored) => stored.regionId === decision.regionId);
        if (region === undefined) throw new Error(`Protected region ${decision.regionId} was not read back.`);
        return { kind: decision.kind, region };
      }
    }
  }

  /** Removes one region; null when there is no such region. */
  async unprotect(regionId: number): Promise<ProtectedRegion | null> {
    const { region, regions } = await this.#data.run(unprotectRegionOp, { regionId });
    this.#regions = parseRegions(regions);
    return region === null ? null : parseRegion(region);
  }

  /** Reads the stored regions again: the death path of the store, once a store worker starts over (Task B9a). */
  async reload(): Promise<void> {
    this.#regions = parseRegions(await this.#data.run(listRegionsOp, undefined));
  }
}
