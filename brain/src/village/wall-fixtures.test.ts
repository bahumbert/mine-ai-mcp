// The shapes the village wall tests are built from: wall-line.test.ts and wall-gates.test.ts.
import { plotBox, type PlotBox } from "../../../src/world/plots.ts";
import type { Column } from "./wall-line.ts";

export const HOST: { x: number; y: number; z: number } = { x: 0, y: 64, z: 0 };

/** The column keys of a list, for set comparisons. */
export function keys(columns: readonly Column[]): string[] {
  return columns.map((column) => `${column.x},${column.z}`).sort();
}

/** A home plot box at `centre`, its columns as the wall reads them. */
export function home(centre: { x: number; y: number; z: number }): PlotBox {
  return plotBox("home", centre);
}

/** A flat box from x0..x1 and z0..z1, at height 64 to 67. */
export function box(x0: number, z0: number, x1: number, z1: number): PlotBox {
  return { min: { x: x0, y: 64, z: z0 }, max: { x: x1, y: 67, z: z1 } };
}
