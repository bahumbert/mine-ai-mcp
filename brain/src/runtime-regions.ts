// Protected areas as the runtime answers them (ADR-012, ADR-035): the outcome of protect_region and unprotect_region
// (the box, and the plot, land and dimension when the store sent them), the bot's own rows of bot data, and
// view_protected_regions (plan 2026-11-25-sign-claims-a3 T14).
import { z } from "zod";
import { viewProtectedRegionsResultSchema } from "#src/actions/view-protected-regions/contract.ts";
import type { PlotKind } from "../../src/world/plots.ts";
import { regionResultSchema } from "./runtime-schemas.ts";
import type { AreaOutcome, AreaRequest, PlotRequest, Position, ProtectedArea as StoredArea } from "./runtime-types.ts";

/** A box this bot never digs or scaffolds in (ADR-012), as the runtime reports it. */
export interface ProtectedArea extends StoredArea {
  /** The bot whose data holds it, set only for another bot's area; then `regionId` is -1: a peer's id belongs to another file. */
  readonly holder?: string;
}

/** What `protect_region` takes for a box. */
export function protectRegionInput(request: AreaRequest): Record<string, unknown> {
  return { corner_a: request.min, corner_b: request.max, label: request.label, reason: request.reason, ...(request.owner !== undefined && { owner: request.owner }), ...(request.land !== undefined && { land: request.land }), ...(request.village === true && { village: true }) };
}

/** What `protect_region` takes for a plot. */
export function protectPlotInput(request: PlotRequest): Record<string, unknown> {
  return { plot: { kind: request.kind, center: request.centre, ...(request.small === true && { small: true }) }, label: request.label, reason: request.reason, ...(request.owner !== undefined && { owner: request.owner }), ...(request.village === true && { village: true }) };
}

/** A region answer as an outcome: `created` and the plot, land and dimension only when the store sent them. */
export async function regionOutcome(answer: Promise<unknown>): Promise<AreaOutcome> {
  const { result } = regionResultSchema.parse(await answer);
  if (result.status !== "succeeded" || !result.region) return { status: "failed", error: result.error ?? result.status };
  const { regionId, label, owner, min, max, dimension, plot, landId, village, seen } = result.region;
  return {
    status: "succeeded",
    area: {
      regionId, label, owner, min, max,
      ...(dimension !== undefined && { dimension }),
      ...(plot !== undefined && { plot: { kind: plot.kind, centre: plot.centre } }),
      ...(landId !== undefined && { landId }),
      ...(village !== undefined && { village }),
      ...(seen === true && { seen: true }),
    },
    ...(result.created !== undefined && { created: result.created }),
  };
}

/**
 * Every protected box this bot created, oldest first (read through query_bot_data). The rows are kept to
 * `created_by_bot_id` = `self`, so another bot's rows are never read (ADR-035 point 6); a name that is not a Minecraft
 * username throws, so nothing is spliced into the statement unchecked. The columns after the first nine are the
 * dimension, the plot (ADR-035), the land, the village flag (collaboration S1) and, last, the seen flag (collaboration
 * S1c). `after` is the last id of the page before: a store answer holds only so many rows.
 */
export function ownRegionsSql(self: string, after = 0): string {
  if (!/^[A-Za-z0-9_]{1,16}$/u.test(self)) throw new TypeError(`not a Minecraft username: ${JSON.stringify(self)}`);
  return `SELECT region_id, label, owner, min_x, min_y, min_z, max_x, max_y, max_z, dimension, plot_kind, centre_x, centre_y, centre_z, land_id, village, seen FROM protected_regions WHERE created_by_bot_id = '${self}' AND region_id > ${after} ORDER BY region_id`;
}

/** A row of {@link ownRegionsSql}; a row without the columns after the ninth (an older store) keeps its five fields and its own id as the land; the village and seen flags are set only on a flagged row. */
export function protectedAreaOfRow(row: readonly (string | number | null)[]): ProtectedArea {
  return {
    regionId: Number(row[0]),
    label: String(row[1]),
    owner: String(row[2]),
    min: { x: Number(row[3]), y: Number(row[4]), z: Number(row[5]) },
    max: { x: Number(row[6]), y: Number(row[7]), z: Number(row[8]) },
    ...(row[9] !== undefined && { dimension: String(row[9]) }),
    ...(row[10] !== null && row[10] !== undefined && {
      plot: { kind: String(row[10]) as PlotKind, centre: { x: Number(row[11]), y: Number(row[12]), z: Number(row[13]) } },
    }),
    ...(row[14] !== undefined && { landId: row[14] === null ? null : Number(row[14]) }),
    ...(Number(row[15]) === 1 && { village: true }),
    ...(Number(row[16]) === 1 && { seen: true }),
  };
}

/** The view_protected_regions input that asks for the other bots' areas within `radius` of `center`'s block. */
export function peerRegionsInput(center: Position, radius: number) {
  return { x: Math.floor(center.x), y: Math.floor(center.y), z: Math.floor(center.z), radius, peers_only: true };
}

/**
 * The other bots' areas of a view_protected_regions answer, parsed with the tool's own contract; a refusal throws (the
 * site check then keeps to her own areas). A peer's row has no id of hers: `regionId` -1, `holder` the bot holding it.
 */
export function peerAreasOfReply(reply: unknown): ProtectedArea[] {
  const { result } = z.object({ result: viewProtectedRegionsResultSchema }).parse(reply);
  if (result.status !== "succeeded") throw new Error(`[view_protected_regions] ${result.error}`);
  return result.regions.map(({ heldBy, label, owner, min, max }) => ({ regionId: -1, holder: heldBy, label, owner, min, max }));
}
