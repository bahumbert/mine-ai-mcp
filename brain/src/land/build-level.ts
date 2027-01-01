// The levelling of a build on a plot (`buildLevel`) and the farm's soil test for its cells (`farmSoilTest`), shared by the skills and the survey.
import type { PlotKind } from "../../../src/world/plots.ts";
import { normalHouseFootprint } from "../building/house-site.ts";
import type { LevelOptions, Zone } from "../building/terrain.ts";
import { farmPlot, type FarmSize } from "../farming/plot.ts";
import { isSoil as farmSoil, type TillFacts } from "../farming/site.ts";
import type { Position } from "../runtime-client.ts";

/**
 * The one levelling call of a build on a plot, shared by the skill and the survey, so the work the model reads is the
 * work done. farm: the field `farmPlot(water, size)` gives (no border, as `farm-skill.ts`), level = water.y + 1, options
 * as today's farm call plus the lower rule on the water's row (amendment a2 D2; `isSoil` defaults to farmland or a block
 * of the `dirt` tag). pen: the 13 x 13 columns centred on the middle at size 9 (the fence box of `planPenAround` plus the
 * row outside it: `floor((size + 1) / 2) + 1` from the middle), level = middle.y, options `{ below: 1 }`. home: the
 * columns every offered house covers from a door at `centre` ({@link normalHouseFootprint}; `size` says nothing of a
 * house), level = the door's row, options `{ below: 1 }` as the house's site preparation.
 * warehouse: levelled flat like a pen (no water, no soil test; collaboration S3 Task 1 gives it the pen's shape).
 */
export function buildLevel(kind: PlotKind, centre: Position, size: number, isSoil?: (name: string, tags: readonly string[]) => boolean): {
  readonly zone: Zone;
  readonly level: number;
  readonly options: LevelOptions & { readonly fillWith?: string };
} {
  if (kind === "farm") {
    const plot = farmPlot(centre, size as FarmSize);
    const water = plot.water;
    return {
      zone: { minX: plot.min.x, maxX: plot.max.x, minZ: plot.min.z, maxZ: plot.max.z },
      level: water.y + 1,
      options: {
        below: 1,
        placedLater: new Set([`${water.x},${water.y},${water.z}`]),
        fillWith: "dirt",
        oneLower: { water: { x: water.x, z: water.z }, newCells: true, isSoil: isSoil ?? farmSoilTest(undefined) },
      },
    };
  }
  if (kind === "home") {
    const { min, max } = normalHouseFootprint(centre);
    return { zone: { minX: min.x, maxX: max.x, minZ: min.z, maxZ: max.z }, level: centre.y, options: { below: 1 } };
  }
  const half = Math.floor((size + 1) / 2) + 1;
  return {
    zone: { minX: centre.x - half, maxX: centre.x + half, minZ: centre.z - half, maxZ: centre.z + half },
    level: centre.y,
    options: { below: 1 },
  };
}

/**
 * The farm's soil test for a cell that is not the water's: the site's rule (farmland, or a block a hoe tills), without the
 * blocks `facts` says a hoe failed on lately.
 */
export function farmSoilTest(facts: TillFacts | undefined): (name: string, tags: readonly string[]) => boolean {
  return (name, tags) => farmSoil(name, new Map([[name, tags]]), false, facts);
}
