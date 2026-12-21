// The store's answer to a protect_region call, read as an outcome (ADR-012, ADR-035): the box, and the plot, land and
// dimension when the store sent them.
import { regionResultSchema } from "./runtime-schemas.ts";
import type { AreaOutcome } from "./runtime-types.ts";

/** A region answer as an outcome: `created` and the plot, land and dimension only when the store sent them. */
export async function regionOutcome(answer: Promise<unknown>): Promise<AreaOutcome> {
  const { result } = regionResultSchema.parse(await answer);
  if (result.status !== "succeeded" || !result.region) return { status: "failed", error: result.error ?? result.status };
  const { regionId, label, owner, min, max, dimension, plot, landId } = result.region;
  return {
    status: "succeeded",
    area: {
      regionId, label, owner, min, max,
      ...(dimension !== undefined && { dimension }),
      ...(plot !== undefined && { plot: { kind: plot.kind, centre: plot.centre } }),
      ...(landId !== undefined && { landId }),
    },
    ...(result.created !== undefined && { created: result.created }),
  };
}
