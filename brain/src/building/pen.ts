// A pen's fence ring, gate and protected box: pure geometry; `penState` reads a block area that was already read.
import { areaKey, type BlockArea } from "../runtime-client.ts";
import { FACING_VECTOR, type Facing, type Position } from "./blueprint.ts";

export const PEN_SIZES = { min: 3, max: 9 } as const;

export interface PenPlan {
  readonly inside: { readonly min: Position; readonly max: Position };
  readonly ring: readonly Position[];
  readonly gate: Position;
  readonly facing: Facing;
  readonly fences: number;
  readonly box: { readonly min: Position; readonly max: Position };
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, index) => from + index);
}

/** The cell `distance` blocks from the gate along the facing and `side` blocks across it, on the gate's row. */
function penCell(gate: Position, facing: Facing, distance: number, side: number): Position {
  const [dx, dz] = FACING_VECTOR[facing];
  return { x: gate.x + dx * distance + Math.abs(dz) * side, y: gate.y, z: gate.z + dz * distance + Math.abs(dx) * side };
}

function boundsOf(cells: readonly Position[]): { min: Position; max: Position } {
  const xs = cells.map((cell) => cell.x);
  const ys = cells.map((cell) => cell.y);
  const zs = cells.map((cell) => cell.z);
  return {
    min: { x: Math.min(...xs), y: Math.min(...ys), z: Math.min(...zs) },
    max: { x: Math.max(...xs), y: Math.max(...ys), z: Math.max(...zs) },
  };
}

/**
 * The gate is the ring cell in the middle of the side the pen is entered from; the inside is the `size` x `size`
 * cells beyond it. The ring is the perimeter one cell outside the inside, the gate's row included.
 */
export function planPen(gate: Position, facing: Facing, size: number): PenPlan {
  if (!Number.isInteger(size) || size < PEN_SIZES.min || size > PEN_SIZES.max) {
    throw new Error(`[PEN_SIZE] a pen is ${PEN_SIZES.min} to ${PEN_SIZES.max} blocks a side, not ${size}.`);
  }
  const low = -Math.floor(size / 2); // an even size puts the gate on the upper of its two middle cells
  const high = low + size - 1;
  const inside = boundsOf([penCell(gate, facing, 1, low), penCell(gate, facing, size, high)]);
  const ring = [
    ...range(low - 1, high + 1).flatMap((side) => [penCell(gate, facing, 0, side), penCell(gate, facing, size + 1, side)]),
    ...range(1, size).flatMap((distance) => [penCell(gate, facing, distance, low - 1), penCell(gate, facing, distance, high + 1)]),
  ].sort((a, b) => a.x - b.x || a.z - b.z);
  return {
    inside,
    ring,
    gate,
    facing,
    fences: ring.length - 1,
    box: {
      min: { x: inside.min.x - 1, y: gate.y - 1, z: inside.min.z - 1 },
      max: { x: inside.max.x + 1, y: gate.y + 1, z: inside.max.z + 1 },
    },
  };
}

/**
 * What a read of a pen's ring shows: the ring cells other than the gate that do not hold a `fences` block (`gone`), whether
 * the gate's cell holds no `fence_gates` block (`gateMissing`), the gate's `open` as the caller read it (null: unknown), and
 * the ring cells the read does not cover (`unread`: never counted as gone).
 */
export interface PenState {
  readonly gone: readonly Position[];
  readonly gateMissing: boolean;
  readonly gateOpen: boolean | null;
  readonly unread: readonly Position[];
}

export function penState(area: BlockArea, plan: PenPlan, gateOpen: boolean | null): PenState {
  const gone: Position[] = [];
  const unread: Position[] = [];
  let gateMissing = false;
  for (const cell of plan.ring) {
    const isGate = cell.x === plan.gate.x && cell.y === plan.gate.y && cell.z === plan.gate.z;
    const name = area.blocks.get(areaKey(cell.x, cell.y, cell.z));
    const kind = name === undefined ? undefined : area.kinds[name];
    if (name === undefined || kind === undefined || kind.known === false) unread.push(cell);
    else if (kind.tags?.includes(isGate ? "fence_gates" : "fences") !== true) {
      if (isGate) gateMissing = true;
      else gone.push(cell);
    }
  }
  return { gone, gateMissing, gateOpen, unread };
}
