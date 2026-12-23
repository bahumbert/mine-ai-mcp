import type { BuildCell } from "../navigation/processes/building/build-process.js";

// The build tests' cell list: each [x, y, z] becomes a cell of `blockName` (cobblestone by default).
export function cells(list: [number, number, number][], blockName = "cobblestone"): BuildCell[] {
  return list.map(([x, y, z]) => ({ position: { x, y, z }, blockName }));
}
