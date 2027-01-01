// The bot's own watch on its village wall (collaboration S5, Task 10): when a pass of wall-read.ts runs, what it keeps
// between passes, the log of failed reads and the `village_wall` note.
import { sameDimension } from "../bot-data-sql.ts";
import { landOutOfReach } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import { areaKey } from "../runtime-client.ts";
import type { SignClaimFact } from "../runtime-signs.ts";
import type { Position, ProtectedArea } from "../runtime-types.ts";
import { isHomeHouse } from "../skills/set-home.ts";
import { onVillageLand, villageLand } from "./land.ts";
import { type BuiltCell, WALL_BUILT_MAX_CELLS } from "./notes.ts";
import { holdsNoted } from "./wall-noted.ts";
import { takeGoneCells } from "./wall-old.ts";
import { newWallMemo, wallDue, type WallMemo } from "./wall-memo.ts";
import { readWall } from "./wall-read.ts";
import { type WallFacts, type WallNoteRun, wallNoteRuns } from "./wall-runs.ts";
import type { WallSource } from "./wall-site.ts";

/**
 * The wall's memo, the home record it was read for, the last read's facts (its standing cells, for T24), whether the last
 * read failed, whether the bot is a member here now (a member of the home's village in the home's dimension), the wall
 * cells it placed itself (its newest `village_built` note), which stay with the world whatever home it keeps, whether that
 * note was read (no save replaces it before), and the cells a step sent blocks to and could not see yet (kept in this
 * process only).
 */
export type WallReader = { memo: WallMemo; home: HomeRecord | null; facts?: WallFacts; failing: boolean; member: boolean; built: readonly BuiltCell[]; builtRead: boolean; unsettled: readonly BuiltCell[] };

export function newWallReader(): WallReader {
  return { memo: newWallMemo(), home: null, failing: false, member: false, built: [], builtRead: false, unsettled: [] };
}

/** Puts the note's cells, just read, under those kept since the start, which count as newer: from now a save holds both. */
export function restoreBuiltCells(reader: WallReader, noted: readonly BuiltCell[]): void {
  const kept = reader.built;
  reader.built = noted;
  addBuiltCells(reader, kept);
  reader.builtRead = true;
}

/** Drops the cells a step dug out of the wall (spec D3, D9): whatever block they held, the note no longer keeps them. */
export function forgetBuiltCells(reader: WallReader, gone: readonly BuiltCell[]): void {
  const keys = new Set(gone.map((cell) => areaKey(cell.x, cell.y, cell.z)));
  reader.built = reader.built.filter((cell) => !keys.has(areaKey(cell.x, cell.y, cell.z)));
}

/** Adds the cells a step placed to those kept, a cell placed again counting as new; returns the whole list the note holds. */
export function addBuiltCells(reader: WallReader, cells: readonly BuiltCell[]): readonly BuiltCell[] {
  const kept = new Map<string, BuiltCell>();
  for (const cell of [...reader.built, ...cells]) {
    const key = areaKey(cell.x, cell.y, cell.z);
    kept.delete(key);
    kept.set(key, cell);
  }
  reader.built = [...kept.values()].slice(-WALL_BUILT_MAX_CELLS);
  return reader.built;
}

/**
 * Reads the cells a step could not see: those holding their block are the bot's own, the others are dropped, unloaded ones
 * wait. A noted cell among them that no longer holds its block (a cut dug it) leaves the note.
 */
async function settleUnseen(reader: WallReader, source: WallSource, keep: (cells: readonly BuiltCell[]) => void): Promise<void> {
  const cells = reader.unsettled;
  if (cells.length === 0) return;
  const bound = (pick: (...values: number[]) => number): Position => ({ x: pick(...cells.map((c) => c.x)), y: pick(...cells.map((c) => c.y)), z: pick(...cells.map((c) => c.z)) });
  const read = await source.blocksIn(bound(Math.min), bound(Math.max)).catch(() => undefined);
  if (read === undefined) return;
  const seen = ({ x, y, z }: BuiltCell) => read.blocks.get(areaKey(x, y, z)) ?? "unloaded";
  const settled = new Set(cells.filter((cell) => seen(cell) !== "unloaded"));
  reader.unsettled = reader.unsettled.filter((cell) => !settled.has(cell));
  const placed = [...settled].filter((cell) => holdsNoted(cell.block, seen(cell)));
  const looked = new Set([...settled].map(({ x, y, z }) => areaKey(x, y, z)));
  const gone = reader.built.filter((cell) => looked.has(areaKey(cell.x, cell.y, cell.z)) && !holdsNoted(cell.block, seen(cell)));
  forgetBuiltCells(reader, gone);
  if (placed.length > 0 || gone.length > 0) keep(addBuiltCells(reader, placed));
}

/** Drops from the note the cells the read saw as another block on an inner edge: they are no longer the bot's own (spec D9). */
function dropGoneCells(reader: WallReader, keep: (cells: readonly BuiltCell[]) => void): void {
  const gone = takeGoneCells(reader.memo.old, reader.built);
  if (gone.length === 0) return;
  forgetBuiltCells(reader, gone);
  keep(reader.built);
}

/** The memo this home's wall is read into, by the watch and by a `wall` step: another home starts over. */
export function wallMemoFor(reader: WallReader, home: HomeRecord): WallMemo {
  // A new record of the same house (improve_house, set_home again) keeps its read; another door is another home.
  if (!isHomeHouse(reader.home, home.door, home.dimension)) {
    reader.memo = newWallMemo();
    reader.facts = undefined;
  }
  reader.home = home;
  return reader.memo;
}

/** The cells that stand at the wall's last read, while the bot is a member in the home's dimension; none otherwise or before a read. */
export function standingCellsOf(reader: WallReader): readonly Position[] {
  return reader.member ? reader.facts?.standing ?? [] : [];
}

/** What the bot gives {@link readVillageWall}: its runtime, its name, its home, where it stands and what it knows. */
export type VillageWallInput = {
  readonly source: WallSource;
  readonly self: string;
  readonly home: HomeRecord | null;
  readonly snapshot: { readonly position: Position; readonly dimension: string };
  readonly areas: readonly ProtectedArea[];
  readonly claims: readonly SignClaimFact[];
  readonly lightBlock: string;
  /** How long a read waits for the next one, in ms of the caller's clock. */
  readonly periodMs: number;
  readonly log: (line: string) => void;
  /** Saves the bot's own wall cells, the whole list, once cells a step could not see turn out to be placed. */
  readonly keepBuilt: (cells: readonly BuiltCell[]) => void;
};

/** The input's source with its failures logged: the first one, then none until a read works again. */
function loggedSource(reader: WallReader, { source, log }: VillageWallInput): WallSource {
  return {
    blocksIn: (min, max) => source.blocksIn(min, max).then(
      (read) => { reader.failing = false; return read; },
      (error: unknown) => {
        if (!reader.failing) log(`could not read your village wall: ${String(error)}`);
        reader.failing = true;
        throw error;
      },
    ),
  };
}

/**
 * The village wall on its own timer (Task 10, spec D7): a member only, within reach of the land, in the home's dimension,
 * whatever the room's light. `write` gets the `village_wall` note's runs and wall time only when the runs changed.
 */
export async function readVillageWall(reader: WallReader, input: VillageWallInput, now: number, write: (note: { runs: WallNoteRun[]; at: string }) => void): Promise<void> {
  const { home, snapshot } = input;
  reader.member = home !== null && sameDimension(snapshot.dimension, home.dimension) && onVillageLand(input.areas, input.self, home.dimension, home.door);
  if (home === null || !reader.member) return;
  const memo = wallMemoFor(reader, home);
  const plots = villageLand(input.areas, input.self, home.dimension, home.door);
  if (landOutOfReach(plots, snapshot, "") !== null) return;
  await settleUnseen(reader, input.source, input.keepBuilt);
  if (!wallDue(memo, now, input.periodMs)) return;
  const facts = await readWall({ source: loggedSource(reader, input), self: input.self, dimension: home.dimension, at: snapshot.position, home, areas: input.areas, claims: input.claims, lightBlock: input.lightBlock, built: reader.built }, reader.memo, now);
  if (facts === undefined) return;
  reader.facts = facts;
  dropGoneCells(reader, input.keepBuilt);
  const runs = wallNoteRuns(reader.memo, facts);
  if (runs !== undefined) write({ runs, at: new Date().toISOString() });
}
