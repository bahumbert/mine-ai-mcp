// The gate columns of the village land's wall line (collaboration S5, the walls): one gate per side a door is nearest, one
// gate per box that wants a way out, the fallback gate, one gate per part of the land that no gate reaches, and the
// breach of the bot's own old wall where a sealed part opens onto it (`cut`).
import type { PlotBox } from "../../../src/world/plots.ts";
import {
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
import { holds } from "./wall-survey.ts";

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
  /** The door of the home: the fallback gate's reference, and the walk's start when no door is given. */
  homeDoor: Column;
  /** The plot boxes of the members' houses: a part wholly inside them is a house's own room, never sealed. */
  houses?: readonly PlotBox[];
  /**
   * Keys ("x,z") of old wall columns the bot placed, each with the neighbour keys its noted cells open onto (spec D9,
   * `opensThrough`): a sealed part may take one of them as a gate (a breach).
   */
  openable?: ReadonlyMap<string, ReadonlySet<string>>;
};

/** A new gate: its id names its side and column ("gate north -3,-10"), its side is the line side it stands on. `cut`: a breach of the bot's own old wall. */
export type Gate = { id: string; side: EdgeSide; x: number; z: number; cut?: true };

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

/** The sides of the land, as the walls of the line give them: a door's side is the wall it is nearest. */
type Frame = { wall: ReadonlyMap<EdgeSide, readonly Column[]> };

/** The sides wanted: those of the doors (the wall each is nearest). */
function wantedSides(input: GateInput, frame: Frame): Set<EdgeSide> {
  const wanted = new Set<EdgeSide>();
  for (const door of input.doors) {
    const side = nearestWallSide(door, frame.wall);
    if (side !== undefined) wanted.add(side);
  }
  return wanted;
}

/** The wanting boxes in a fixed order, so the gates do not depend on the input order. */
function sortedWanting(boxes: readonly PlotBox[]): PlotBox[] {
  return [...boxes].sort((a, b) => a.min.z - b.min.z || a.min.x - b.min.x || a.max.z - b.max.z || a.max.x - b.max.x);
}

/** The point a side's gate is placed near: the first door on that side (a side is wanted only through a door). */
function referenceOf(side: EdgeSide, input: GateInput, frame: Frame): Column | undefined {
  return input.doors.filter((d) => nearestWallSide(d, frame.wall) === side).sort(byZThenX)[0];
}

/** The gate of one side: the open level column of that side nearest its door. */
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

/** The middle of a part: the mean of its columns. */
function midOf(part: readonly Column[]): { x: number; z: number } {
  return {
    x: part.reduce((sum, c) => sum + c.x, 0) / part.length,
    z: part.reduce((sum, c) => sum + c.z, 0) / part.length,
  };
}

/** The open level column next to a part that is nearest the part's middle. */
function pocketGate(part: readonly Column[], opens: readonly Column[]): Column | undefined {
  const cells = new Set(part.map(columnKey));
  const adjacent = opens.filter((c) => FOUR.some((delta) => cells.has(columnKey(step(c, delta)))));
  const mid = midOf(part);
  return [...adjacent].sort((a, b) => dist2(a, mid) - dist2(b, mid) || byZThenX(a, b))[0];
}

/** The land's columns that are no wall line and no barrier: the parts a gate can reach. */
function interiorOf(shape: Shape, lineKeys: ReadonlySet<string>, blocked: ReadonlySet<string>): Column[] {
  return shape.land.filter((c) => !lineKeys.has(columnKey(c)) && !blocked.has(columnKey(c)));
}

/**
 * One gate for each part of the land that the barriers cut off and no gate reaches. A barrier is an opening where a
 * gate stands on it. Only the land inside the wall line is walked, so a part cannot be reached through the wall. The
 * gates that reach a part are the exits (`gates`: the standing ones that lead out and the new ones).
 */
function pocketGates(shape: Shape, lineKeys: ReadonlySet<string>, blocked: ReadonlySet<string>, opens: readonly Column[], gates: readonly Column[]): Column[] {
  const interior = interiorOf(shape, lineKeys, blocked);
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
 * The walk from the doors: the 4-neighbour steps to each land column that is neither wall line nor barrier, breadth
 * first (a door's own column is 0). A column no walk reaches is absent from the map.
 */
function walkFrom(doors: readonly Column[], shape: Shape, lineKeys: ReadonlySet<string>, blocked: ReadonlySet<string>): Map<string, number> {
  const walk = new Map<string, number>();
  const walkable = (column: Column) => shape.landKeys.has(columnKey(column)) && !lineKeys.has(columnKey(column)) && !blocked.has(columnKey(column));
  let frontier = uniqueColumns(doors);
  for (const door of frontier) walk.set(columnKey(door), 0);
  for (let distance = 1; frontier.length > 0; distance++) {
    const reached = frontier.flatMap((cell) => FOUR.map((delta) => step(cell, delta)));
    frontier = uniqueColumns(reached.filter((column) => walkable(column) && !walk.has(columnKey(column))));
    for (const column of frontier) walk.set(columnKey(column), distance);
  }
  return walk;
}

/** The columns of a list, each once, in the order they first come. */
function uniqueColumns(columns: readonly Column[]): Column[] {
  return [...new Map(columns.map((column) => [columnKey(column), column])).values()];
}

/** A column's walk: the smallest walk among its 4 neighbours, none of them reached counting as the longest (Infinity). */
function walkOf(column: Column, walk: ReadonlyMap<string, number>): number {
  return Math.min(...FOUR.map((delta) => walk.get(columnKey(step(column, delta))) ?? Infinity));
}

/**
 * The gate of a box that wants a way out: none when a gate already lies in the box (`has`: the standing exits and the
 * gates chosen so far), else the open level column of the box with the shortest walk from a door (ties: byZThenX).
 */
function boxGate(box: PlotBox, has: readonly Column[], opens: readonly Column[], walk: ReadonlyMap<string, number>): Column | undefined {
  const inBox = (c: Column) => c.x >= box.min.x && c.x <= box.max.x && c.z >= box.min.z && c.z <= box.max.z;
  if (has.some(inBox)) return undefined;
  const candidates = opens.filter(inBox);
  return [...candidates].sort((a, b) => {
    const walkA = walkOf(a, walk);
    const walkB = walkOf(b, walk);
    return walkA === walkB ? byZThenX(a, b) : walkA < walkB ? -1 : 1;
  })[0];
}

/** The land's outline, its wall line's keys and its barriers that no standing gate lies on: what a walk of the land sees. */
type LandFrame = { shape: Shape; lineKeys: ReadonlySet<string>; blocked: ReadonlySet<string> };

function landFrameOf(input: GateInput): LandFrame {
  const standingKeys = new Set(input.standing.map(columnKey));
  return {
    shape: shapeOf(input.boxes),
    lineKeys: new Set(input.line.map(columnKey)),
    blocked: new Set([...input.barriers].filter((key) => !standingKeys.has(key))),
  };
}

/** The parts of the land that no gate in `gateKeys` reaches and that are no house's room (not every column in a house). */
function sealedPartsOf(frame: LandFrame, houses: readonly PlotBox[], gateKeys: ReadonlySet<string>): Column[][] {
  const parts = partsOf(interiorOf(frame.shape, frame.lineKeys, frame.blocked));
  return parts.filter((part) => !servedBy(part, gateKeys) && !part.every((c) => holds(houses, c)));
}

/** A wall column of the bot's that opens a sealed part: a line column (`line`), or an inner one into a served part. */
type Breach = { column: Column; side: EdgeSide; line: boolean };

/** The side a step points to, as the side of the land it leads to: `dz` -1 is north (spec D9). */
function sideOfStep([dx, dz]: readonly [number, number]): EdgeSide {
  if (dz === -1) return "north";
  if (dz === 1) return "south";
  return dx === 1 ? "east" : "west";
}

/** What a breach is judged against: the land, the sealed part's columns, the columns of the served parts, the sides. */
type BreachSite = { frame: LandFrame; partKeys: ReadonlySet<string>; servedKeys: ReadonlySet<string>; sideOf: (c: Column) => EdgeSide | undefined };

/** The breach at one wall column, if it opens onto the part (its noted neighbours in the part, and outside or served). */
function breachOf(column: Column, opens: ReadonlySet<string>, site: BreachSite): Breach | undefined {
  const key = columnKey(column);
  if (!site.frame.shape.landKeys.has(key) || ![...opens].some((k) => site.partKeys.has(k))) return undefined;
  if (site.frame.lineKeys.has(key)) {
    const side = site.sideOf(column);
    const leadsOut = [...opens].some((k) => site.frame.shape.outside.has(k));
    return side !== undefined && leadsOut ? { column, side, line: true } : undefined;
  }
  const beyond = FOUR.find((delta) => site.servedKeys.has(columnKey(step(column, delta))) && opens.has(columnKey(step(column, delta))));
  return beyond === undefined ? undefined : { column, side: sideOfStep(beyond), line: false };
}

/**
 * The breach of one sealed part: the wall columns of the bot's that open onto it, a line column before an inner one,
 * then the one nearest the part's middle (ties byZThenX). Undefined when no column of the bot's opens onto it.
 */
function breachIn(part: readonly Column[], openable: ReadonlyMap<string, ReadonlySet<string>>, site: BreachSite): Breach | undefined {
  const found = new Map<string, Breach>();
  for (const cell of part) {
    for (const delta of FOUR) {
      const column = step(cell, delta);
      const key = columnKey(column);
      const opens = openable.get(key);
      if (opens === undefined || found.has(key) || site.partKeys.has(key)) continue;
      const breach = breachOf(column, opens, site);
      if (breach !== undefined) found.set(key, breach);
    }
  }
  const all = [...found.values()];
  const lines = all.filter((b) => b.line);
  const mid = midOf(part);
  const best = (list: readonly Breach[]) => [...list].sort((a, b) => dist2(a.column, mid) - dist2(b.column, mid) || byZThenX(a.column, b.column))[0];
  return lines.length > 0 ? best(lines) : best(all);
}

/**
 * The breaches of the land (spec D9): while a sealed part has a wall column of the bot's that opens onto it, that column is
 * cut as a gate. A cut column is open land from then on, so the parts are judged again: a second sealed part may open onto
 * the first. `gates`: the exits so far (standing and new).
 */
function breachesOf(input: GateInput, frame: LandFrame, gates: readonly Column[], sideOf: (c: Column) => EdgeSide | undefined): Breach[] {
  const openable = input.openable ?? new Map<string, ReadonlySet<string>>();
  if (openable.size === 0) return [];
  const houses = input.houses ?? [];
  const blocked = new Set(frame.blocked);
  const cuts: Breach[] = [];
  for (;;) {
    const gateKeys = new Set([...gates, ...cuts.map((b) => b.column)].map(columnKey));
    const current: LandFrame = { ...frame, blocked };
    const servedKeys = new Set(
      partsOf(interiorOf(current.shape, current.lineKeys, blocked)).filter((p) => servedBy(p, gateKeys)).flat().map(columnKey),
    );
    const next = sealedPartsOf(current, houses, gateKeys)
      .map((part) => breachIn(part, openable, { frame: current, partKeys: new Set(part.map(columnKey)), servedKeys, sideOf }))
      .find((b) => b !== undefined);
    if (next === undefined) return cuts;
    cuts.push(next);
    blocked.delete(columnKey(next.column));
  }
}

/**
 * The first column (by byZThenX) of each sealed part of the land that has a 4 neighbour in `walls` (the bot's own old wall
 * columns): the parts a breach may open. `gates`: the gates there are, standing or new. A house's room is no part.
 */
export function sealedParts(input: GateInput, gates: readonly Column[], walls: ReadonlySet<string>): Column[] {
  const frame = landFrameOf(input);
  const gateKeys = new Set(gates.map(columnKey));
  return sealedPartsOf(frame, input.houses ?? [], gateKeys)
    .filter((part) => part.some((c) => FOUR.some((delta) => walls.has(columnKey(step(c, delta))))))
    .map((part) => [...part].sort(byZThenX)[0]!);
}

/**
 * The new gates of the land: one per side a door is nearest and not served yet, one per box that wants a way out and
 * has no gate in it (the open column with the shortest walk from a door), one at the level column nearest the home door
 * when no door side is wanted and no gate or standing gate leads out, and one per part of the land (cut by the barriers)
 * that no gate reaches, then the breach gates (`cut`: a wall column of the bot's own that a sealed part opens onto, spec D9).
 * A standing gate counts only where it leads out (isExit). Returns the new gates, sorted by column.
 */
export function gateColumns(input: GateInput): Gate[] {
  const land = landFrameOf(input);
  const { shape, lineKeys, blocked } = land;
  const exits = (c: Column) => isExit(c, shape, lineKeys, blocked);
  const opens = input.line.filter((c) => input.levels.has(columnKey(c)) && exits(c)).sort(byZThenX);
  const sideOf = (c: Column) => sideOfLine(c, shape.outside);
  const frame: Frame = { wall: wallBySide(input.line, sideOf) };
  const wanted = wantedSides(input, frame);
  const standingExits = input.standing.filter(exits);
  const served = new Set(standingExits.map(sideOf).filter((side): side is EdgeSide => side !== undefined));
  const walk = walkFrom(input.doors.length > 0 ? input.doors : [input.homeDoor], shape, lineKeys, blocked);

  const gates: Column[] = [];
  for (const side of SIDES) {
    if (!wanted.has(side) || served.has(side)) continue;
    const gate = sideGate(side, input, frame, opens, sideOf);
    if (gate !== undefined) gates.push(gate);
  }
  for (const box of sortedWanting(input.wanting)) {
    const gate = boxGate(box, [...standingExits, ...gates], opens, walk);
    if (gate !== undefined) gates.push(gate);
  }
  if (wanted.size === 0 && gates.length === 0 && standingExits.length === 0) {
    const near = [...opens].sort((a, b) => dist2(a, input.homeDoor) - dist2(b, input.homeDoor) || byZThenX(a, b))[0];
    if (near !== undefined) gates.push(near);
  }
  gates.push(...pocketGates(shape, lineKeys, blocked, opens, [...standingExits, ...gates]));
  // A column can be chosen twice (a side's gate and a box's gate): each column is kept once. A breach column never
  // is one of these: a gate beside a sealed part would have served it.
  const plain = uniqueColumns(gates).flatMap((c) => gateAt(c, sideOf));
  const cut = breachesOf(input, land, [...standingExits, ...gates], sideOf).flatMap((b) => gateAt(b.column, () => b.side).map((g) => ({ ...g, cut: true as const })));
  return [...plain, ...cut].sort(byZThenX);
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
