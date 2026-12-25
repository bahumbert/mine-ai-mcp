// The gate columns of the village land's wall line (collaboration S5, the walls): one gate per side wanted, the fallback
// gate, and one gate per part of the land that no gate reaches.
import type { PlotBox } from "../../../src/world/plots.ts";
import {
  type Bounds,
  byZThenX,
  type Column,
  columnKey,
  type EdgeSide,
  FOUR,
  type Shape,
  SIDES,
  shapeOf,
  sideOfLine,
  step,
} from "./wall-line.ts";

export type GateInput = {
  /** The plot boxes of the village land (plots and the houses that touch them). */
  boxes: readonly PlotBox[];
  /** The wall line (wallLine(boxes)). */
  line: readonly Column[];
  /** Door columns of the members' houses. */
  doors: readonly Column[];
  /** Boxes that want a way out (farms, pens, warehouses). */
  wanting: readonly PlotBox[];
  /** Keys ("x,z") of line columns a gate may take: the level ones. */
  levels: ReadonlySet<string>;
  /** Fence gates standing on the line already. */
  standing: readonly Column[];
  /** Keys ("x,z") of barrier columns: old walls that shut a part of the land off. */
  barriers: ReadonlySet<string>;
  /** The door of the home, the fallback gate's reference. */
  homeDoor: Column;
};

/** A new gate: its id names its side and column ("gate north -3,-10"), its side is the line side it stands on. */
export type Gate = { id: string; side: EdgeSide; x: number; z: number };

/** The gate at a column, with its id; a line column with no side (none in practice: a gate opens outside) makes no gate. */
function gateAt(column: Column, sideOf: (c: Column) => EdgeSide | undefined): Gate[] {
  const side = sideOf(column);
  return side === undefined ? [] : [{ id: `gate ${side} ${column.x},${column.z}`, side, x: column.x, z: column.z }];
}

function dist2(a: Column, b: { x: number; z: number }): number {
  return (a.x - b.x) ** 2 + (a.z - b.z) ** 2;
}

/** The wall columns of each side: the line columns by the side they face. */
function wallBySide(line: readonly Column[], sideOf: (c: Column) => EdgeSide | undefined): Map<EdgeSide, Column[]> {
  const wall = new Map<EdgeSide, Column[]>(SIDES.map((side) => [side, []]));
  for (const column of line) {
    const side = sideOf(column);
    if (side !== undefined) wall.get(side)?.push(column);
  }
  return wall;
}

/**
 * The side of the wall a point is nearest to: the distance to the nearest wall column of each side. Ties go north,
 * south, west, east.
 */
function nearestWallSide(point: Column, wall: ReadonlyMap<EdgeSide, readonly Column[]>): EdgeSide | undefined {
  let best: EdgeSide | undefined;
  let bestDistance = Infinity;
  for (const side of SIDES) {
    for (const column of wall.get(side) ?? []) {
      const distance = dist2(column, point);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = side;
      }
    }
  }
  return best;
}

/** The sides of the land a box touches. */
function touchedSides(box: PlotBox, bounds: Bounds): EdgeSide[] {
  const sides: EdgeSide[] = [];
  if (box.min.z === bounds.minZ) sides.push("north");
  if (box.max.z === bounds.maxZ) sides.push("south");
  if (box.min.x === bounds.minX) sides.push("west");
  if (box.max.x === bounds.maxX) sides.push("east");
  return sides;
}

/** The middle of a box's edge on `side`, as a column of that edge. */
function edgeMiddle(box: PlotBox, side: EdgeSide): Column {
  const midX = Math.floor((box.min.x + box.max.x) / 2);
  const midZ = Math.floor((box.min.z + box.max.z) / 2);
  if (side === "north") return { x: midX, z: box.min.z };
  if (side === "south") return { x: midX, z: box.max.z };
  if (side === "west") return { x: box.min.x, z: midZ };
  return { x: box.max.x, z: midZ };
}

/**
 * Whether a gate at a column leads out of the village, the one rule of an exit (a new gate's place, a standing gate's
 * worth): the column is on the line, with an interior 4-neighbour (land, not line, not a barrier: the gate's inward
 * cell) and an outside one. A plot corner, the concave corner of an L and a column whose every other neighbour is
 * wall have no such pair.
 */
export function isExit(column: Column, shape: Shape, lineKeys: ReadonlySet<string>, blocked: ReadonlySet<string>): boolean {
  const neighbours = FOUR.map((delta) => columnKey(step(column, delta)));
  const interior = neighbours.some((key) => shape.landKeys.has(key) && !lineKeys.has(key) && !blocked.has(key));
  return lineKeys.has(columnKey(column)) && interior && neighbours.some((key) => shape.outside.has(key));
}

/** The sides of the land, as the walls of the line give them (a door's side) and as the bounding box's edges do (a want). */
type Frame = { bounds: Bounds; wall: ReadonlyMap<EdgeSide, readonly Column[]> };

/** The sides wanted: those of the doors (the wall each is nearest) and those of the boxes that want a way out. */
function wantedSides(input: GateInput, frame: Frame): Set<EdgeSide> {
  const wanted = new Set<EdgeSide>();
  for (const door of input.doors) {
    const side = nearestWallSide(door, frame.wall);
    if (side !== undefined) wanted.add(side);
  }
  for (const box of input.wanting) for (const side of touchedSides(box, frame.bounds)) wanted.add(side);
  return wanted;
}

/** The wanting boxes in a fixed order, so the reference of a side does not depend on the input order. */
function sortedWanting(boxes: readonly PlotBox[]): PlotBox[] {
  return [...boxes].sort((a, b) => a.min.z - b.min.z || a.min.x - b.min.x || a.max.z - b.max.z || a.max.x - b.max.x);
}

/** The point a side's gate is placed near: the first door on that side, else the edge of the first box wanting it. */
function referenceOf(side: EdgeSide, input: GateInput, frame: Frame): Column | undefined {
  const door = input.doors.filter((d) => nearestWallSide(d, frame.wall) === side).sort(byZThenX)[0];
  if (door !== undefined) return door;
  const box = sortedWanting(input.wanting).find((b) => touchedSides(b, frame.bounds).includes(side));
  return box === undefined ? undefined : edgeMiddle(box, side);
}

/** The gate of one side: the open level column of that side nearest its reference (the door, or the edge's middle). */
function sideGate(side: EdgeSide, input: GateInput, frame: Frame, opens: readonly Column[], sideOf: (c: Column) => EdgeSide | undefined): Column | undefined {
  const reference = referenceOf(side, input, frame);
  if (reference === undefined) return undefined;
  const candidates = opens.filter((c) => sideOf(c) === side);
  return [...candidates].sort((a, b) => dist2(a, reference) - dist2(b, reference) || byZThenX(a, b))[0];
}

/** Whether a part of the interior has a gate 4-adjacent to it. A gate is on the line, never inside the interior. */
function servedBy(part: readonly Column[], gateKeys: ReadonlySet<string>): boolean {
  return part.some((cell) => FOUR.some((delta) => gateKeys.has(columnKey(step(cell, delta)))));
}

/** The open level column next to a part that is nearest the part's middle. */
function pocketGate(part: readonly Column[], opens: readonly Column[]): Column | undefined {
  const cells = new Set(part.map(columnKey));
  const adjacent = opens.filter((c) => FOUR.some((delta) => cells.has(columnKey(step(c, delta)))));
  const mid = {
    x: part.reduce((sum, c) => sum + c.x, 0) / part.length,
    z: part.reduce((sum, c) => sum + c.z, 0) / part.length,
  };
  return [...adjacent].sort((a, b) => dist2(a, mid) - dist2(b, mid) || byZThenX(a, b))[0];
}

/**
 * One gate for each part of the land that the barriers cut off and no gate reaches. A barrier is an opening where a
 * gate stands on it. Only the land inside the wall line is walked, so a part cannot be reached through the wall. The
 * gates that reach a part are the exits (`gates`: the standing ones that lead out and the new ones).
 */
function pocketGates(shape: Shape, lineKeys: ReadonlySet<string>, blocked: ReadonlySet<string>, opens: readonly Column[], gates: readonly Column[]): Column[] {
  const interior = shape.land.filter((c) => !lineKeys.has(columnKey(c)) && !blocked.has(columnKey(c)));
  const gateKeys = new Set(gates.map(columnKey));
  const added: Column[] = [];
  for (const part of partsOf(interior)) {
    if (servedBy(part, gateKeys)) continue;
    const near = pocketGate(part, opens);
    if (near === undefined) continue;
    added.push(near);
    gateKeys.add(columnKey(near));
  }
  return added;
}

/**
 * The new gates of the land: one per side wanted and not served yet, one at the level column nearest the home door
 * when nothing is wanted and no standing gate leads out, and one per part of the land (cut by the barriers) that no
 * gate reaches. A standing gate counts only where it leads out (isExit). Returns the new gates, sorted by column.
 */
export function gateColumns(input: GateInput): Gate[] {
  const shape = shapeOf(input.boxes);
  const lineKeys = new Set(input.line.map(columnKey));
  const standingKeys = new Set(input.standing.map(columnKey));
  const blocked = new Set([...input.barriers].filter((key) => !standingKeys.has(key)));
  const exits = (c: Column) => isExit(c, shape, lineKeys, blocked);
  const opens = input.line.filter((c) => input.levels.has(columnKey(c)) && exits(c)).sort(byZThenX);
  const sideOf = (c: Column) => sideOfLine(c, shape.outside);
  const frame: Frame = { bounds: shape.bounds, wall: wallBySide(input.line, sideOf) };
  const wanted = wantedSides(input, frame);
  const standingExits = input.standing.filter(exits);
  const served = new Set(standingExits.map(sideOf).filter((side): side is EdgeSide => side !== undefined));

  const gates: Column[] = [];
  for (const side of SIDES) {
    if (!wanted.has(side) || served.has(side)) continue;
    const gate = sideGate(side, input, frame, opens, sideOf);
    if (gate !== undefined) gates.push(gate);
  }
  if (wanted.size === 0 && standingExits.length === 0) {
    const near = [...opens].sort((a, b) => dist2(a, input.homeDoor) - dist2(b, input.homeDoor) || byZThenX(a, b))[0];
    if (near !== undefined) gates.push(near);
  }
  gates.push(...pocketGates(shape, lineKeys, blocked, opens, [...standingExits, ...gates]));
  // The map keeps one gate per column; the pocket walk never adds a gate that is already in `gates`, so it never meets a duplicate.
  return [...new Map(gates.map((c) => [columnKey(c), c])).values()].sort(byZThenX).flatMap((c) => gateAt(c, sideOf));
}

/** The columns of `keys` reachable from `start` by 4-neighbour steps; marks them in `seen`. */
function floodPart(start: Column, keys: ReadonlySet<string>, seen: Set<string>): Column[] {
  const part: Column[] = [];
  const queue: Column[] = [start];
  seen.add(columnKey(start));
  for (let cell = queue.pop(); cell !== undefined; cell = queue.pop()) {
    part.push(cell);
    for (const delta of FOUR) {
      const next = step(cell, delta);
      const nextKey = columnKey(next);
      if (!keys.has(nextKey) || seen.has(nextKey)) continue;
      seen.add(nextKey);
      queue.push(next);
    }
  }
  return part;
}

/** The parts of `open` that are joined by 4-neighbour steps, each sorted. */
function partsOf(open: readonly Column[]): Column[][] {
  const keys = new Set(open.map(columnKey));
  const seen = new Set<string>();
  const parts: Column[][] = [];
  for (const start of [...open].sort(byZThenX)) {
    if (seen.has(columnKey(start))) continue;
    parts.push(floodPart(start, keys, seen));
  }
  return parts;
}
