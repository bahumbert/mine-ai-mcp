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
