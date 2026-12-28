// What a bot keeps of the village wall between reads (collaboration S5, spec D5): the columns and inner runs as last read,
// and what those reads give together: the inner barriers, whether everything was read, and the new gates.
import type { BuiltCell } from "./notes.ts";
import { gateColumns, type Gate, type GateInput } from "./wall-gates.ts";
import { columnKey, type Column, innerRuns } from "./wall-line.ts";
import { newOldKept, type OldKept } from "./wall-old.ts";
import type { WallSite } from "./wall-site.ts";
import type { GateState, StretchState } from "./wall-survey.ts";

/**
 * What one line column holds from its last full read (a read with no unloaded cell). `shut`: the neighbours nobody can
 * walk to from a gate on it (`shutSides`).
 */
export type ColumnKept = { readonly state: StretchState; readonly gate: GateState; readonly level: boolean; readonly shut: ReadonlySet<string> };

/**
 * A wall column of the bot's that opens onto its neighbours once its noted cells are dug (spec D9), as the read saw it: the
 * neighbour keys, the noted cells it digs (`held`, those still holding their block), and the JSON of all its noted cells
 * then (a note that changed since makes the record stale, so it does not open anything).
 */
export type OpenRecord = { readonly column: Column; readonly keys: readonly string[]; readonly held: readonly BuiltCell[]; readonly cells: string };

/** What the wall keeps between passes: the reads per column and per inner run, and the last attempt of each unit. */
export type WallMemo = {
  readonly columns: Map<string, ColumnKept>;
  /** By run id; `columns`: the run as it was read ({@link runColumnsOf}). */
  readonly runs: Map<string, { readonly columns: string; readonly barriers: Column[] }>;
  readonly opens: Map<string, OpenRecord>;
  /** The noted cells of the inner columns (spec D9). */
  readonly old: OldKept;
  /** The pass number of the last attempt at each column (its key) or run (`inner `, then {@link runColumnsOf}); 0 or absent: never tried. */
  readonly tried: Map<string, number>;
  seq: number;
  /** The monotonic time of the last pass; absent after {@link markWallStale}. */
  readAt?: number;
  /** The JSON of the runs last written as a note, so an unchanged wall writes nothing. */
  noted?: string;
};

export function newWallMemo(): WallMemo {
  return { columns: new Map(), runs: new Map(), opens: new Map(), old: newOldKept(), tried: new Map(), seq: 0 };
}

/** The next pass is due: no pass yet, or the period ran out, or {@link markWallStale} was called. */
export function wallDue(memo: WallMemo, now: number, periodMs: number): boolean {
  return memo.readAt === undefined || now - memo.readAt >= periodMs;
}

export function markWallStale(memo: WallMemo): void {
  memo.readAt = undefined;
}

export function runIdOf(run: readonly Column[]): string {
  return `inner ${columnKey(run[0]!)}`;
}

/** All the columns of a run: a run that grew or shrank under its id is another run to the reads. */
export const runColumnsOf = (run: readonly Column[]): string => run.map(columnKey).join(" ");

/** What was kept of the run as it is now; undefined when it was never read in this shape. */
export function keptRunOf(memo: WallMemo, run: readonly Column[]): { readonly barriers: Column[] } | undefined {
  const kept = memo.runs.get(runIdOf(run));
  return kept?.columns === runColumnsOf(run) ? kept : undefined;
}

/** The barrier columns of the wall's inner runs as they are now: a run that is no longer there counts for nothing. */
export function barrierKeys(site: WallSite, memo: WallMemo): Set<string> {
  return new Set(innerRuns(site.land, site.line).flatMap((run) => (keptRunOf(memo, run)?.barriers ?? []).map(columnKey)));
}

export function standingColumns(site: WallSite, memo: WallMemo): Column[] {
  return site.line.filter((column) => memo.columns.get(columnKey(column))?.gate.state === "standing");
}

/** Every line column and inner run has been read: the gates are final. */
export function isComplete(site: WallSite, memo: WallMemo, runs: readonly Column[][]): boolean {
  return site.line.every((column) => memo.columns.has(columnKey(column))) && runs.every((run) => keptRunOf(memo, run) !== undefined);
}

/** The noted cells of one column. */
export function cellsAt(site: WallSite, column: Column): BuiltCell[] {
  return site.built.filter((cell) => cell.x === column.x && cell.z === column.z);
}

function keysWhere(columns: readonly Column[], keep: (column: Column) => boolean): Set<string> {
  return new Set(columns.filter(keep).map(columnKey));
}

/** The gate input of the land as the reads kept it: the openable columns are those whose noted cells are still the read's. */
export function gateInputOf(site: WallSite, memo: WallMemo): GateInput {
  const kept = (column: Column) => memo.columns.get(columnKey(column));
  const openable = new Map<string, ReadonlySet<string>>();
  for (const [key, record] of memo.opens) {
    if (record.cells === JSON.stringify(cellsAt(site, record.column))) openable.set(key, new Set(record.keys));
  }
  return {
    boxes: site.land,
    line: site.line,
    doors: site.doors,
    wanting: site.wanting,
    levels: keysWhere(site.line, (column) => kept(column)?.level === true),
    standing: standingColumns(site, memo),
    shut: new Map(site.line.flatMap((column) => { const found = kept(column); return found === undefined ? [] : [[columnKey(column), found.shut] as const]; })),
    barriers: barrierKeys(site, memo),
    homeDoor: site.homeDoor,
    houses: site.houses,
    openable,
  };
}

/** The new gates of the complete wall, from the reads kept (spec D2 through `gateColumns`). */
export function newGates(site: WallSite, memo: WallMemo): Gate[] {
  return gateColumns(gateInputOf(site, memo));
}
