// The spans a gap jump may clear, and the door and gate panels it may neither pass nor land in.
import { isOpenablePanel } from "../world/block-geometry.js";
import type { ExpansionCells } from "./expansion-cells.js";

/**
 * Every span a jump may clear. Parkour is the sprint-only gap crossing: it
 * owns the four-block span nothing else reaches and the ascending variants
 * that clear a gap and gain a block at the same time. Generated at a flat two
 * blocks, as it once was, it was an exact duplicate of jump.
 */
export const GAP_SPANS = [
  { distance: 2, kind: "jump", sprinting: false, rise: 0 },
  { distance: 3, kind: "sprint_jump", sprinting: true, rise: 0 },
  { distance: 4, kind: "parkour", sprinting: true, rise: 0 },
  { distance: 2, kind: "parkour", sprinting: true, rise: 1 },
  { distance: 3, kind: "parkour", sprinting: true, rise: 1 },
] as const;

/**
 * Whether a door or gate panel stands in one of a column's cells from `bottom` to `top`. A jump takes off on forward
 * progress alone and cannot make up in flight the sideways room a panel takes, so none may stand where the body passes.
 */
export function panelInColumn(cells: ExpansionCells, x: number, z: number, bottom: number, top: number): boolean {
  for (let y = bottom; y <= top; y += 1) if (isOpenablePanel(cells.look(x, y, z))) return true;
  return false;
}
