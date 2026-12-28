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

/** What the inner runs' reads keep of the noted cells: by column those still holding their block, and those seen gone. */
export interface OldKept {
  readonly held: Map<string, readonly BuiltCell[]>;
  /** Noted cells read as another block, not yet dropped from the note (see {@link takeGoneCells}). */
  gone: BuiltCell[];
}

export const newOldKept = (): OldKept => ({ held: new Map(), gone: [] });

const cellKey = (cell: BuiltCell): string => `${areaKey(cell.x, cell.y, cell.z)} ${cell.block}`;

/**
 * Whether digging the held cells would leave a solid block of another's hanging right over one of them. Leaves hang by
 * themselves and count for nothing.
 */
function leavesHanging(read: BlockArea, held: readonly BuiltCell[]): boolean {
  const own = new Set(held.map((cell) => cell.y));
  return held.some(({ x, y, z }) => {
    const over = read.kinds[read.blocks.get(areaKey(x, y + 1, z)) ?? ""];
    return !own.has(y + 1) && over?.solid === true && over.tags?.includes("leaves") !== true;
  });
}

/**
 * Keeps what a read saw of one inner column's noted cells: a cell it did not see loaded stays as it was. A column is
 * offered to a take-down whole or not at all, so one with a block of another's over the bot's cells holds none.
 */
export function keepNotedCells(read: BlockArea, kept: OldKept, column: Column, noted: readonly BuiltCell[]): void {
  const held: BuiltCell[] = [];
  for (const cell of noted) {
    const name = read.blocks.get(areaKey(cell.x, cell.y, cell.z));
    if (holdsNoted(cell.block, name)) held.push(cell);
    else if (name !== undefined && name !== "unloaded") kept.gone.push(cell);
  }
  kept.held.set(columnKey(column), leavesHanging(read, held) ? [] : held.sort((a, b) => a.y - b.y));
}

/** The cells of the note `built` that a read saw as another block since the last call: the note drops them. */
export function takeGoneCells(kept: OldKept, built: readonly BuiltCell[]): BuiltCell[] {
  const gone = new Set(kept.gone.map(cellKey));
  kept.gone = [];
  return built.filter((cell) => gone.has(cellKey(cell)));
}

/**
 * The old stretches of the land as read: per inner run, its noted cells still holding their block and still noted. A column
 * in a house or a foreign area is never offered.
 */
export function oldStretches(
  land: { readonly houses: readonly PlotBox[]; readonly foreign: readonly PlotBox[]; readonly built: readonly BuiltCell[] },
  kept: OldKept,
  runs: readonly (readonly Column[])[],
): OldStretch[] {
  const noted = new Set(land.built.map(cellKey));
  const offered = (column: Column) => !holds(land.houses, column) && !holds(land.foreign, column);
  return runs.flatMap((run): OldStretch[] => {
    const columns = run.filter((column) => offered(column) && (kept.held.get(columnKey(column)) ?? []).some((cell) => noted.has(cellKey(cell))));
    if (columns.length === 0) return [];
    const cells = columns.flatMap((column) => kept.held.get(columnKey(column))!.filter((cell) => noted.has(cellKey(cell))));
    return [{ id: `old ${columnKey(run[0]!)}`, columns, cells }];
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
