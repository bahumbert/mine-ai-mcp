// The old stretches of the wall (collaboration S5, spec D9): the cells the bot placed that now lie on an inner edge of the
// land, as the inner runs' reads saw them, and whether the new line is built so they may be taken down.
import { areaKey, type BlockArea } from "../runtime-client.ts";
import type { PlotBox } from "../../../src/world/plots.ts";
import type { BuiltCell } from "./notes.ts";
import { type Column, columnKey } from "./wall-line.ts";
import { holdsNoted } from "./wall-noted.ts";
import { holds, type StretchState } from "./wall-survey.ts";

/**
 * An old stretch: the noted cells of one inner run that still hold their block, `columns` those they stand on. Its id names the
 * run's first column (`old x,z`), so it stays the same while part of it is dug.
 */
export type OldStretch = { readonly id: string; readonly columns: readonly Column[]; readonly cells: readonly BuiltCell[] };

/**
 * What the inner runs' reads keep of the noted cells: by column those still holding their block, the block over them that a
 * dig would leave hanging, and the cells seen gone.
 */
export interface OldKept {
  readonly held: Map<string, readonly BuiltCell[]>;
  readonly under: Map<string, string>;
  /** Noted cells read as another block, not yet dropped from the note (see {@link takeGoneCells}). */
  gone: BuiltCell[];
}

export const newOldKept = (): OldKept => ({ held: new Map(), under: new Map(), gone: [] });

const cellKey = (cell: BuiltCell): string => `${areaKey(cell.x, cell.y, cell.z)} ${cell.block}`;

/**
 * The solid block of another's right over a held cell, which digging it would leave hanging; undefined when there is none.
 * Leaves hang by themselves and count for nothing.
 */
function hangingOver(read: BlockArea, held: readonly BuiltCell[]): string | undefined {
  const own = new Set(held.map((cell) => cell.y));
  for (const { x, y, z } of held) {
    const name = read.blocks.get(areaKey(x, y + 1, z)) ?? "";
    const over = read.kinds[name];
    if (!own.has(y + 1) && over?.solid === true && over.tags?.includes("leaves") !== true) return name;
  }
  return undefined;
}

/** Keeps what a read saw of one inner column's noted cells: a cell it did not see loaded stays as it was. */
export function keepNotedCells(read: BlockArea, kept: OldKept, column: Column, noted: readonly BuiltCell[]): void {
  const held: BuiltCell[] = [];
  for (const cell of noted) {
    const name = read.blocks.get(areaKey(cell.x, cell.y, cell.z));
    if (holdsNoted(cell.block, name)) held.push(cell);
    else if (name !== undefined && name !== "unloaded") kept.gone.push(cell);
  }
  const key = columnKey(column);
  const over = hangingOver(read, held);
  kept.held.set(key, held.sort((a, b) => a.y - b.y));
  if (over === undefined) kept.under.delete(key);
  else kept.under.set(key, over);
}

/** The cells of the note `built` that a read saw as another block since the last call: the note drops them. */
export function takeGoneCells(kept: OldKept, built: readonly BuiltCell[]): BuiltCell[] {
  const gone = new Set(kept.gone.map(cellKey));
  kept.gone = [];
  return built.filter((cell) => gone.has(cellKey(cell)));
}

/** What says which of the bot's noted cells a take-down may dig: the land's private boxes and the note. */
type OldLand = { readonly houses: readonly PlotBox[]; readonly foreign: readonly PlotBox[]; readonly built: readonly BuiltCell[] };

/** The id a take-down names an inner run's old stretch by. */
export const oldIdOf = (run: readonly Column[]): string => `old ${columnKey(run[0]!)}`;

/** A column of the bot's old wall that no take-down digs, and why. */
export type LeftColumn = Column & ({ readonly why: "house" | "taken" } | { readonly why: "under"; readonly block: string });

/** The column's noted cells still holding their block and still noted. */
function ownCells(kept: OldKept, noted: ReadonlySet<string>, column: Column): BuiltCell[] {
  return (kept.held.get(columnKey(column)) ?? []).filter((cell) => noted.has(cellKey(cell)));
}

/**
 * Why a column is left standing: one in a house or a foreign area is never dug, and a column is taken down whole or not at
 * all, so neither is one with another's block over the bot's cells. Undefined: a take-down digs it.
 */
function leftBy(land: OldLand, kept: OldKept, column: Column): LeftColumn | undefined {
  const at = { x: column.x, z: column.z };
  if (holds(land.houses, column)) return { ...at, why: "house" };
  if (holds(land.foreign, column)) return { ...at, why: "taken" };
  const block = kept.under.get(columnKey(column));
  return block === undefined ? undefined : { ...at, why: "under", block };
}

/** The old stretches of the land as read: per inner run, the noted cells of the columns a take-down digs. */
export function oldStretches(land: OldLand, kept: OldKept, runs: readonly (readonly Column[])[]): OldStretch[] {
  const noted = new Set(land.built.map(cellKey));
  return runs.flatMap((run): OldStretch[] => {
    const columns = run.filter((column) => leftBy(land, kept, column) === undefined && ownCells(kept, noted, column).length > 0);
    if (columns.length === 0) return [];
    return [{ id: oldIdOf(run), columns, cells: columns.flatMap((column) => ownCells(kept, noted, column)) }];
  });
}

/** The columns of the runs that hold the bot's noted cells and that no take-down digs, in the runs' order. */
export function leftColumns(land: OldLand, kept: OldKept, runs: readonly (readonly Column[])[]): LeftColumn[] {
  const noted = new Set(land.built.map(cellKey));
  return runs.flat().flatMap((column): LeftColumn[] => {
    const left = leftBy(land, kept, column);
    return left === undefined || ownCells(kept, noted, column).length === 0 ? [] : [left];
  });
}

/**
 * Whether anything of the line is still to build: a stretch column with cells to fill or clear (a gap is none) or a listed gate
 * on the line that is not standing. Old stretches are taken down only once nothing is (spec D9).
 */
export function lineBuildable(
  line: readonly Column[],
  states: (column: Column) => StretchState | undefined,
  gates: readonly (Column & { readonly standing: boolean })[],
): boolean {
  const gated = new Set(gates.map(columnKey));
  const onLine = new Set(line.map(columnKey));
  if (gates.some((gate) => !gate.standing && onLine.has(columnKey(gate)))) return true;
  return line.some((column) => {
    const state = gated.has(columnKey(column)) ? undefined : states(column);
    return state !== undefined && (state.fill.length > 0 || state.clear.length > 0);
  });
}
