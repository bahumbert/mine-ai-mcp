// The pen the animal checks share: one fence ring, one gate and one rule for "inside" (the fence's centre line).
// Pure geometry on plain points: a check passes it `subject.world(...)` cells, a unit test passes numbers.

export type Point = { x: number; y: number; z: number };

/** Cells of the ring and of the 3x3 inside, in arena-local coordinates (the ring is the cells at 2 from the centre cell). */
export const PEN_AXIS = [-2, -1, 0, 1, 2] as const;
/** The gate in the north side of the ring: its panel runs east-west, the doorway is x..x+1 and animals pass along z. */
export const PEN_GATE = [0, -60, -2] as const;
/** The centre cell of the pen. */
export const PEN_CENTRE = [0, -60, 0] as const;
export const PEN_RING: readonly (readonly [number, number])[] = PEN_AXIS.flatMap((x) =>
  PEN_AXIS.filter((z) => Math.abs(x) === 2 || Math.abs(z) === 2).map((z) => [x, z] as const));

/** The fence's centre line is the middle of the ring's outer cells, not the border of the inside cells (plan 2026-12-14-animal-farm-capture, real-server finding): -1.5 and 2.5 from the centre cell's corner. */
const CENTRE_LINE_MIN = PEN_AXIS[0] + 0.5;
const CENTRE_LINE_MAX = PEN_AXIS[PEN_AXIS.length - 1]! + 0.5;
/** How high the doorway is for an animal: the fence's collision shape is 1.5 blocks high (facts `animal-farm.md` G1). */
const DOORWAY_HEIGHT = 1.5;

/** An animal is inside when its position is within the fence's centre line (a position on the line counts as inside), whatever cell it stands in. `centre` is the world corner of the centre cell. */
export function insidePenCentreLine(centre: Point, position: Point): boolean {
  return position.x >= centre.x + CENTRE_LINE_MIN && position.x <= centre.x + CENTRE_LINE_MAX &&
    position.z >= centre.z + CENTRE_LINE_MIN && position.z <= centre.z + CENTRE_LINE_MAX;
}

/** A fence cell of a pen with its gate cell as origin: `gate` marks a gate block in the doorway (plan 2026-12-14-animal-farm-capture-a2, G18). */
export interface PenCell { readonly x: number; readonly z: number; readonly gate: boolean }

/**
 * The fence ring of a pen `half` cells each side of the gate, in the gate cell's frame (the gate cell is (0, 0), its inside z 1..2*half+1, the
 * north wall z 0, the south wall z 2*half+2). One gate sits at (0, 0); two gates side by side at (0, 0) and (1, 0). A 3x3 ring with one gate is `penRing(1, 1)`.
 */
export function penRing(half: number, gates: 1 | 2): PenCell[] {
  const south = 2 * half + 2;
  const cells: PenCell[] = [];
  for (let x = -half - 1; x <= half + 1; x += 1) {
    for (let z = 0; z <= south; z += 1) {
      const wall = Math.abs(x) === half + 1 || z === 0 || z === south;
      if (wall) cells.push({ x, z, gate: z === 0 && (x === 0 || (gates === 2 && x === 1)) });
    }
  }
  return cells;
}

/** The fence's centre line lies half a cell beyond the inside, at the middle of the ring cells. */
const CENTRE_LINE_OUT = 0.5;

/** The inside of a pen `half` cells each side of the gate, the centre line rule of `insidePenCentreLine` in the gate cell's frame: `local` is the point minus the gate cell's world corner. */
export function insidePen(half: number, local: Point): boolean {
  return local.x >= -half - CENTRE_LINE_OUT && local.x <= half + 1 + CENTRE_LINE_OUT && local.z >= CENTRE_LINE_OUT && local.z <= 2 * half + 2 + CENTRE_LINE_OUT;
}

/** Whether the straight step `before` -> `after` crosses the gate's centre plane inside the doorway (x within the gate cell, the body's feet within its height); never a step that stays on one side. `gate` is the world corner of the gate cell. */
export function throughPenGate(gate: Point, before: Point, after: Point): boolean {
  return gatePlaneCrossing(gate, before, after) !== null;
}

/** "in" when the step crosses the doorway from the outside (north) to the pen, "out" the other way, null when it crosses nowhere in the doorway. */
export function gatePlaneCrossing(gate: Point, before: Point, after: Point): "in" | "out" | null {
  const fraction = (gate.z + 0.5 - before.z) / (after.z - before.z);
  if (!(fraction >= 0 && fraction <= 1)) return null;
  const x = before.x + fraction * (after.x - before.x);
  const y = before.y + fraction * (after.y - before.y);
  if (!(x >= gate.x && x <= gate.x + 1 && y >= gate.y && y < gate.y + DOORWAY_HEIGHT)) return null;
  return after.z > before.z ? "in" : "out";
}
