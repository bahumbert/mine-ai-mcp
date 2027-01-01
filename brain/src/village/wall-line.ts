// The village land's wall line, its plot edges and its stretches (collaboration S5, the walls). The gate columns are in
// wall-gates.ts.
import type { PlotBox } from "../../../src/world/plots.ts";

/** One column of the ground, by its x and z (the y of a wall is not part of the geometry). */
export type Column = { x: number; z: number };

/** The side of the land a wall column faces. */
export type EdgeSide = "north" | "south" | "east" | "west";

/** A run of wall line between two gates or corners. Its id is `side x,z` of its first column. */
export type Stretch = { id: string; side: EdgeSide; columns: Column[] };

export type Bounds = { minX: number; maxX: number; minZ: number; maxZ: number };

/** The land of some boxes: its columns, their keys, the keys outside it, and its bounding box. */
export type Shape = { land: Column[]; landKeys: Set<string>; outside: Set<string>; bounds: Bounds };

/** The longest stretch of wall between two gates or corners. */
const MAX_RUN = 7;

export const SIDES: readonly EdgeSide[] = ["north", "south", "west", "east"];
export const FOUR: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const EIGHT: readonly (readonly [number, number])[] = [
  [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1],
];
const ORTHOGONAL: readonly (readonly [EdgeSide, readonly [number, number]])[] = [
  ["north", [0, -1]], ["south", [0, 1]], ["west", [-1, 0]], ["east", [1, 0]],
];

/** The key "x,z" of a column. */
export function columnKey(column: Column): string {
  return `${column.x},${column.z}`;
}

/** The column one step (dx, dz) away. */
export function step(column: Column, [dx, dz]: readonly [number, number]): Column {
  return { x: column.x + dx, z: column.z + dz };
}

/** Orders columns by z, then x. */
export function byZThenX(a: Column, b: Column): number {
  return a.z - b.z || a.x - b.x;
}

/** Every column of every box, once, in (z, x) order. */
function cellsOf(boxes: readonly PlotBox[]): Column[] {
  const seen = new Map<string, Column>();
  for (const box of boxes) {
    for (let x = box.min.x; x <= box.max.x; x++) {
      for (let z = box.min.z; z <= box.max.z; z++) seen.set(columnKey({ x, z }), { x, z });
    }
  }
  return [...seen.values()].sort(byZThenX);
}

/** The smallest and largest x and z of the columns. */
function boundsOf(columns: readonly Column[]): Bounds {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const column of columns) {
    minX = Math.min(minX, column.x);
    maxX = Math.max(maxX, column.x);
    minZ = Math.min(minZ, column.z);
    maxZ = Math.max(maxZ, column.z);
  }
  return { minX, maxX, minZ, maxZ };
}

/**
 * The land of the boxes, and its outside: what a 4-neighbour walk from beyond the bounding box reaches without
 * crossing land (so the cells of an enclosed hole are not outside).
 */
export function shapeOf(boxes: readonly PlotBox[]): Shape {
  const land = cellsOf(boxes);
  const landKeys = new Set(land.map(columnKey));
  const bounds = boundsOf(land);
  const low = { x: bounds.minX - 1, z: bounds.minZ - 1 };
  const high = { x: bounds.maxX + 1, z: bounds.maxZ + 1 };
  const outside = new Set<string>([columnKey(low)]);
  const queue: Column[] = [low];
  while (queue.length > 0) {
    const cell = queue.pop();
    if (cell === undefined) break;
    for (const delta of FOUR) {
      const next = step(cell, delta);
      const nextKey = columnKey(next);
      if (next.x < low.x || next.x > high.x || next.z < low.z || next.z > high.z) continue;
      if (landKeys.has(nextKey) || outside.has(nextKey)) continue;
      outside.add(nextKey);
      queue.push(next);
    }
  }
  return { land, landKeys, outside, bounds };
}

/**
 * The wall line: the land columns with an 8-neighbour outside the land. A hole inside the land is not outside, so
 * its cells are not on the line.
 */
export function wallLine(boxes: readonly PlotBox[]): Column[] {
  const { land, outside } = shapeOf(boxes);
  return land.filter((column) => EIGHT.some((delta) => outside.has(columnKey(step(column, delta)))));
}

/** The columns on the edge of each box (its outermost ring), once each. */
export function plotEdges(boxes: readonly PlotBox[]): Column[] {
  const seen = new Map<string, Column>();
  for (const box of boxes) for (const column of edgesOf(box).flat()) seen.set(columnKey(column), column);
  return [...seen.values()].sort(byZThenX);
}

/** The integers from `from` to `to`, both included (none when `to` is below `from`). */
export function range(from: number, to: number): number[] {
  const out: number[] = [];
  for (let value = from; value <= to; value++) out.push(value);
  return out;
}

/** The four edges of one box's ring, each walked along it: top, right, bottom, left. */
function edgesOf(box: PlotBox): Column[][] {
  const xs = range(box.min.x, box.max.x);
  const zs = range(box.min.z, box.max.z);
  return [
    xs.map((x) => ({ x, z: box.min.z })),
    zs.map((z) => ({ x: box.max.x, z })),
    [...xs].reverse().map((x) => ({ x, z: box.max.z })),
    [...zs].reverse().map((z) => ({ x: box.min.x, z })),
  ];
}

/** Plot edges that are not on the wall line, in runs of at most 7 along each box's edges. */
export function innerRuns(boxes: readonly PlotBox[], line: readonly Column[]): Column[][] {
  const taken = new Set(line.map(columnKey));
  const ordered = [...boxes].sort((a, b) => a.min.z - b.min.z || a.min.x - b.min.x || a.max.z - b.max.z || a.max.x - b.max.x);
  const runs: Column[][] = [];
  for (const box of ordered) {
    for (const edge of edgesOf(box)) runs.push(...freeRuns(edge, taken));
  }
  return runs.flatMap(chunks);
}

/** The runs of an edge's columns that are not taken yet; each column taken is marked, and a taken one breaks a run. */
function freeRuns(edge: readonly Column[], taken: Set<string>): Column[][] {
  const runs: Column[][] = [];
  let run: Column[] = [];
  for (const column of edge) {
    const key = columnKey(column);
    if (taken.has(key)) {
      if (run.length > 0) runs.push(run);
      run = [];
      continue;
    }
    taken.add(key);
    run.push(column);
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

/** Runs of columns that are next to each other along `axis` (same other coordinate). */
function consecutiveRuns(columns: readonly Column[], axis: "x" | "z"): Column[][] {
  const other = axis === "x" ? "z" : "x";
  const sorted = [...columns].sort((a, b) => a[other] - b[other] || a[axis] - b[axis]);
  const runs: Column[][] = [];
  for (const column of sorted) {
    const run = runs[runs.length - 1];
    const last = run?.[run.length - 1];
    if (run !== undefined && last !== undefined && last[other] === column[other] && column[axis] === last[axis] + 1) {
      run.push(column);
    } else {
      runs.push([column]);
    }
  }
  return runs;
}

/** A run cut into pieces of at most MAX_RUN columns. */
function chunks(run: readonly Column[]): Column[][] {
  const out: Column[][] = [];
  for (let i = 0; i < run.length; i += MAX_RUN) out.push(run.slice(i, i + MAX_RUN));
  return out;
}

/**
 * The side a wall column faces: by its orthogonal outside neighbour (north, south, west, east, in that order); a
 * corner with only a diagonal outside neighbour faces north when that neighbour is to the north, else south.
 */
export function sideOfLine(column: Column, outside: ReadonlySet<string>): EdgeSide | undefined {
  for (const [side, delta] of ORTHOGONAL) {
    if (outside.has(columnKey(step(column, delta)))) return side;
  }
  const diagonal = EIGHT.find((delta) => delta[0] !== 0 && delta[1] !== 0 && outside.has(columnKey(step(column, delta))));
  if (diagonal === undefined) return undefined;
  return diagonal[1] === -1 ? "north" : "south";
}

/** The stretches of one side's columns: runs along the side, cut at 7 columns. */
function stretchesOn(side: EdgeSide, columns: readonly Column[]): Stretch[] {
  const axis = side === "north" || side === "south" ? "x" : "z";
  const out: Stretch[] = [];
  for (const run of consecutiveRuns(columns, axis)) {
    for (const part of chunks(run)) {
      const first = part[0];
      if (first !== undefined) out.push({ id: `${side} ${columnKey(first)}`, side, columns: part });
    }
  }
  return out;
}

/**
 * The stretches of the wall line: the line cut at its gates, at the ends of each side's run and at 7 columns. Each
 * column belongs to the side it faces (sideOfLine), so a non-rectangular land is cut right. Ids are `side x,z` of the
 * first column; sorted by id.
 */
export function stretches(boxes: readonly PlotBox[], line: readonly Column[], gates: readonly Column[]): Stretch[] {
  const { outside } = shapeOf(boxes);
  const gateKeys = new Set(gates.map(columnKey));
  const bySide = new Map<EdgeSide, Column[]>(SIDES.map((side) => [side, []]));
  for (const column of line) {
    if (gateKeys.has(columnKey(column))) continue;
    const side = sideOfLine(column, outside);
    if (side !== undefined) bySide.get(side)?.push(column);
  }
  return SIDES.flatMap((side) => stretchesOn(side, bySide.get(side) ?? []))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
