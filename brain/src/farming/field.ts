// The field standing on a farm plot, read from the world: the size its farmland reaches, that farmland and what grows over it.
import type { BlockArea, BotRuntime, Position } from "../runtime-client.ts";
import { areaKey } from "../runtime-types.ts";
import { FARM_SIZES, type FarmSize } from "./plot.ts";

/** What stands on a farm plot: the size its farmland reaches, that farmland (`x,z`), and the blocks over it, counted. */
export interface Field {
  readonly size: FarmSize;
  readonly farmland: ReadonlySet<string>;
  readonly over: ReadonlyMap<string, number>;
}

/** How far the largest farm reaches from its middle. */
const REACH = (FARM_SIZES[FARM_SIZES.length - 1]! - 1) / 2;

/**
 * The field around `centre` (soil on its row or one under it). Its size is that of the outermost ring holding farmland,
 * never its built box: a stopped growth leaves a box larger than its field. Null with no farmland.
 */
function readField(area: BlockArea, centre: Position): Field | "unloaded" | null {
  const farmland = new Set<string>();
  const over = new Map<string, number>();
  let ring = 0;
  for (let dx = -REACH; dx <= REACH; dx += 1) for (let dz = -REACH; dz <= REACH; dz += 1) {
    const [x, z] = [centre.x + dx, centre.z + dz];
    const column = [-1, 0, 1].map((up) => area.blocks.get(areaKey(x, centre.y + up, z)));
    if (column.some((block) => block === undefined || block === "unloaded")) return "unloaded";
    const [under, level, above] = column as [string, string, string];
    const top = level === "farmland" ? above : under === "farmland" ? level : null;
    if (top === null || (dx === 0 && dz === 0)) continue;
    farmland.add(`${x},${z}`);
    if (top !== "air") over.set(top, (over.get(top) ?? 0) + 1);
    ring = Math.max(ring, Math.abs(dx), Math.abs(dz));
  }
  return ring === 0 ? null : { size: (2 * ring + 1) as FarmSize, farmland, over };
}

/** The blocks of the largest farm's square around `centre`, and the field standing there (see {@link readField}). */
export async function plotField(runtime: BotRuntime, centre: Position): Promise<{ readonly area: BlockArea; readonly field: Field | "unloaded" | null }> {
  const area = await runtime.blocksIn({ x: centre.x - REACH, y: centre.y - 1, z: centre.z - REACH }, { x: centre.x + REACH, y: centre.y + 1, z: centre.z + REACH });
  return { area, field: readField(area, centre) };
}
