// A pen's fence ring, gate and protected box: pure geometry; `penState` reads a block area that was already read.
import { PEN_MIN_INSIDE } from "#src/actions/lead-animals/contract.js";
import { LEAD_PEN_MAX_INSIDE } from "#src/actions/lead-animals/lead-constants.js";
import { areaKey, type BlockArea } from "../runtime-client.ts";
import { FACING_VECTOR, type Facing, type Position } from "./blueprint.ts";

/** The sizes offered: the smallest and largest inside a bring into a pen is admitted for (`lead_animals`); a pen built before is kept whatever its size. */
export const PEN_SIZES = { min: PEN_MIN_INSIDE, max: LEAD_PEN_MAX_INSIDE } as const;
/** The sizes a pen can have: 3 is the smallest ring with two gates side by side that are not corners (at size 2 the second gate lands on a corner); pens built before plan a6 are size 3 or 4 and are still mended, culled and counted. */
const PEN_PLAN_SIZES = { min: 3, max: PEN_SIZES.max } as const;

export interface PenPlan {
  readonly inside: { readonly min: Position; readonly max: Position };
  readonly ring: readonly Position[];
  /** The first gate: `gate`, the cell the pen is entered by; it keeps every key. */
  readonly gate: Position;
  /** `[gate]`, or `[gate, next]` where `next` is the ring cell beside `gate` one step toward the side's high end. */
  readonly gates: readonly Position[];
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
 * cells beyond it. The ring is the perimeter one cell outside the inside, the gate's row included. With two gates
 * the second is the ring cell beside the first, one step toward the side's high end (never a corner: `high + 1` is).
 */
export function planPen(gate: Position, facing: Facing, size: number, gates: 1 | 2 = 2): PenPlan {
  if (!Number.isInteger(size) || size < PEN_PLAN_SIZES.min || size > PEN_PLAN_SIZES.max) {
    throw new Error(`[PEN_SIZE] a pen is ${PEN_PLAN_SIZES.min} to ${PEN_PLAN_SIZES.max} blocks a side, not ${size}.`);
  }
  const low = -Math.floor(size / 2); // an even size puts the gate on the upper of its two middle cells
  const high = low + size - 1;
  const inside = boundsOf([penCell(gate, facing, 1, low), penCell(gate, facing, size, high)]);
  const ring = [
    ...range(low - 1, high + 1).flatMap((side) => [penCell(gate, facing, 0, side), penCell(gate, facing, size + 1, side)]),
    ...range(1, size).flatMap((distance) => [penCell(gate, facing, distance, low - 1), penCell(gate, facing, distance, high + 1)]),
  ].sort((a, b) => a.x - b.x || a.z - b.z);
  const gateCells = gates === 2 ? [gate, penCell(gate, facing, 0, 1)] : [gate];
  return {
    inside,
    ring,
    gate,
    gates: gateCells,
    facing,
    fences: ring.length - gateCells.length,
    box: {
      min: { x: inside.min.x - 1, y: gate.y - 1, z: inside.min.z - 1 },
      max: { x: inside.max.x + 1, y: gate.y + 1, z: inside.max.z + 1 },
    },
  };
}

/**
 * The pen whose middle is `middle` (the cell at the middle of its inside, task 4b-1 point 1): its gate is the cell
 * `floor((size + 1) / 2)` blocks back from the middle, against the facing, and the pen is {@link planPen} from there.
 */
export function planPenAround(middle: Position, facing: Facing, size: number): PenPlan {
  const back = Math.floor((size + 1) / 2);
  const [dx, dz] = FACING_VECTOR[facing];
  return planPen({ x: middle.x - dx * back, y: middle.y, z: middle.z - dz * back }, facing, size);
}

/**
 * What a read of a pen's ring shows: the ring cells other than the gates that do not hold a `fences` block (`gone`), the
 * gate cells holding no `fence_gates` block (`gatesMissing`), the gates' `open` as the caller read them in `plan.gates`
 * order (`gateOpen`: true when any reads open, false when all read shut, null when one is unknown), and the ring cells the
 * read does not cover (`unread`: never counted as gone or missing).
 */
export interface PenState {
  readonly gone: readonly Position[];
  readonly gatesMissing: readonly Position[];
  readonly gateOpen: boolean | null;
  readonly unread: readonly Position[];
}

export function penState(area: BlockArea, plan: PenPlan, gateOpen: readonly (boolean | null)[]): PenState {
  const gone: Position[] = [];
  const gatesMissing: Position[] = [];
  const unread: Position[] = [];
  for (const cell of plan.ring) {
    const isGate = plan.gates.some((gate) => gate.x === cell.x && gate.y === cell.y && gate.z === cell.z);
    const name = area.blocks.get(areaKey(cell.x, cell.y, cell.z));
    const kind = name === undefined ? undefined : area.kinds[name];
    if (name === undefined || kind === undefined || kind.known === false) unread.push(cell);
    else if (kind.tags?.includes(isGate ? "fence_gates" : "fences") !== true) {
      if (isGate) gatesMissing.push(cell);
      else gone.push(cell);
    }
  }
  const open = gateOpen.includes(true) ? true : gateOpen.includes(null) ? null : false;
  return { gone, gatesMissing, gateOpen: open, unread };
}
