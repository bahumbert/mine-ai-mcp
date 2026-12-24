/** A filled box of cells for a fake world, in the `"x,y,z"` form `createFakeBot` reads. */
import type { FakeCell } from "./fake-bot/index.js";

/** Every cell of the box from `from` to `to` (corners included) holding `block`. */
export function cellsIn(from: readonly [number, number, number], to: readonly [number, number, number], block: FakeCell): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = from[0]; x <= to[0]; x++) for (let y = from[1]; y <= to[1]; y++) for (let z = from[2]; z <= to[2]; z++) cells[`${x},${y},${z}`] = block;
  return cells;
}
