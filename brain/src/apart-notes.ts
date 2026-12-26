// The notes kept one per bot and read apart from the memory recall: the shelter hole and the wall cells it placed.
// Their queries, what is read back of them, their saves and the forgetting of the older ones.
import type { StartReader } from "./agent/start-reads.ts";
import type { Body } from "./body.ts";
import { memoryNote, parseMemory, PREFIX, type ShelterHole } from "./memory.ts";
import type { BotRuntime } from "./runtime-client.ts";
import { wallBuiltSchema, type BuiltCell } from "./village/notes.ts";
import { restoreBuiltCells, type WallReader } from "./village/wall-watch.ts";

/** What saving a note and forgetting older ones takes: the bot's name, its store, its body and its log. */
export interface NoteSaver {
  readonly username: string;
  readonly runtime: Pick<BotRuntime, "queryBotData">;
  readonly body: Pick<Body, "act">;
  readonly log: (line: string) => void;
}

/** This bot's shelter notes, newest first, as `note_id` and `context` (for {@link staleShelterNotes}). */
export function shelterNotesQuery(username: string): string {
  const prefix = `${PREFIX}: shelter `;
  return `SELECT note_id, context FROM main.notes WHERE bot_id = '${username.replaceAll("'", "''")}' ` +
    `AND substr(context, 1, ${prefix.length}) = '${prefix}' ORDER BY note_id DESC`;
}

/** The newest wall-cells note alone, as `note_id` and `context`: the start's own read of it ({@link recallWallCells}), the shelter being read with the memory. */
export function wallCellsQuery(username: string): string {
  const prefix = `${PREFIX}: village_built `;
  return `SELECT note_id, context FROM main.notes WHERE bot_id = '${username.replaceAll("'", "''")}' AND substr(context, 1, ${prefix.length}) = '${prefix}' ORDER BY note_id DESC LIMIT 1`;
}

/** The newest shelter note, then the newest wall-cells note, which is long and would cut the recall query's answer short. */
export function apartNotesQuery(username: string): string {
  return `SELECT * FROM (${shelterNotesQuery(username)} LIMIT 1) UNION ALL SELECT * FROM (${wallCellsQuery(username)})`;
}

/** The wall cells of the newest `village_built` note among rows of `note_id` and `context`; none without a readable one. */
export function recallWallBuilt(rows: readonly (readonly unknown[])[]): readonly BuiltCell[] {
  const context = rows.map((row) => String(row[1] ?? "")).find((text) => text.startsWith(`${PREFIX}: village_built `));
  if (context === undefined) return [];
  try {
    const parsed = wallBuiltSchema.safeParse(JSON.parse(context.slice(context.indexOf("{"))));
    return parsed.success ? parsed.data.cells : [];
  } catch {
    return [];
  }
}

/**
 * This bot's wall-cells notes, newest first, as `note_id` and the start of `context` (for {@link staleWallBuiltNotes}): a
 * whole note is long, and the store drops the rows past its answer's cap, which would leave the oldest for good.
 */
export function wallBuiltNotesQuery(username: string): string {
  const prefix = `${PREFIX}: village_built `;
  return `SELECT note_id, substr(context, 1, ${prefix.length}) AS context FROM main.notes WHERE bot_id = '${username.replaceAll("'", "''")}' ` +
    `AND substr(context, 1, ${prefix.length}) = '${prefix}' ORDER BY note_id DESC`;
}

/**
 * The ids of the wall-cells notes but the newest (it holds the whole list), from rows of `note_id` and `context`, newest
 * first. A query answer holds 100 rows, under the ids one `note_delete` takes: the rest go after later saves.
 */
export function staleWallBuiltNotes(rows: readonly (readonly unknown[])[]): number[] {
  const ids: number[] = [];
  for (const [id, context] of rows) {
    if (String(context ?? "").startsWith(`${PREFIX}: village_built `) && typeof id === "number") ids.push(id);
  }
  return ids.slice(1);
}

/**
 * Reads the notes kept apart: the wall cells into `reader` (see {@link restoreBuiltCells}), and returns the shelter hole.
 * Throws when the store cannot be read, leaving `reader` as it was.
 */
export async function recallApartNotes(saver: NoteSaver, reader: WallReader): Promise<ShelterHole | null> {
  const rows = await saver.runtime.queryBotData(apartNotesQuery(saver.username));
  restoreBuiltCells(reader, recallWallBuilt(rows));
  return recallShelter(rows);
}

/**
 * The start's read of the wall cells into `reader`, made through the start's reader (`agent/start-reads.ts`; the shelter
 * hole is read with the memory, `readMemoryRows`): false when the brain was stopped. A read given up is logged and leaves
 * `reader` unread, so the next save reads the note first ({@link saveWallBuiltNote}).
 */
export async function recallWallCells(reads: StartReader, saver: NoteSaver, reader: WallReader): Promise<boolean> {
  try {
    const read = await reads("wall cells", () => saver.runtime.queryBotData(wallCellsQuery(saver.username)));
    if (!read.done) return false;
    restoreBuiltCells(reader, recallWallBuilt(read.value));
  } catch (error) {
    saver.log(`could not recall its wall cells: ${String(error)}`);
  }
  return true;
}

/** The ids of every shelter note but the newest (one hole is kept per bot), from rows of `note_id` and `context`, newest first. */
export function staleShelterNotes(rows: readonly (readonly unknown[])[]): number[] {
  const ids: number[] = [];
  for (const [id, context] of rows) {
    if (parseMemory(String(context ?? ""))?.kind === "shelter" && typeof id === "number") ids.push(id);
  }
  return ids.slice(1);
}

/** The hole of the newest shelter note, from rows of `note_id` and `context`, newest first: null when there is none or it does not parse. */
export function recallShelter(rows: readonly (readonly unknown[])[]): ShelterHole | null {
  const newest = rows[0];
  if (newest === undefined) return null;
  const memory = parseMemory(String(newest[1] ?? ""));
  return memory?.kind === "shelter" ? memory.hole : null;
}

/** Saves the hole the bot dug in and, once it is saved, deletes the older shelter notes. Never rejects. */
export async function saveShelterNote(saver: NoteSaver, hole: ShelterHole): Promise<void> {
  try {
    const outcome = await saver.body.act("note_save", memoryNote({ kind: "shelter", hole }), "Remember this across restarts.");
    if (outcome.status === "succeeded") await forgetOlderShelters(saver);
    else saver.log(`could not save a memory (${outcome.status}): ${outcome.error ?? ""}`);
  } catch (error) {
    saver.log(`could not save a shelter memory: ${String(error)}`);
  }
}

/** Deletes every shelter note but the newest; a failure leaves the old notes, the monitor shows the newest anyway. */
async function forgetOlderShelters(saver: NoteSaver): Promise<void> {
  const rows = await saver.runtime.queryBotData(shelterNotesQuery(saver.username));
  const stale = staleShelterNotes(rows);
  if (stale.length === 0) return;
  const outcome = await saver.body.act("note_delete", { note_ids: stale }, "Forget the shelter hole I dug in before.");
  if (outcome.status !== "succeeded") saver.log(`could not forget old shelter notes (${outcome.status}): ${outcome.error ?? ""}`);
}

/**
 * Saves the bot's whole list of wall cells as one note, then deletes the older ones. While the stored list was never read
 * (the start's read failed), it is read first and joined to the cells kept since; a read that fails saves nothing, so the
 * stored list is never replaced by a part of it: the next save reads again. Never rejects.
 */
export async function saveWallBuiltNote(saver: NoteSaver, reader: WallReader): Promise<void> {
  if (!reader.builtRead) {
    try {
      await recallApartNotes(saver, reader);
    } catch (error) {
      saver.log(`could not read the note of your wall cells, so they are kept and not saved yet: ${String(error)}`);
      return;
    }
  }
  try {
    const outcome = await saver.body.act("note_save", memoryNote({ kind: "village_built", cells: reader.built }), "Remember this across restarts.");
    if (outcome.status !== "succeeded") {
      saver.log(`could not save a memory (${outcome.status}): ${outcome.error ?? ""}`);
      return;
    }
  } catch (error) {
    saver.log(`could not save a memory: ${String(error)}`);
    return;
  }
  await forgetOlderWallBuilt(saver);
}

/** Deletes the older wall-cells notes; a failure leaves them (the newest is the one read) and the next save tries again. */
async function forgetOlderWallBuilt(saver: NoteSaver): Promise<void> {
  try {
    const stale = staleWallBuiltNotes(await saver.runtime.queryBotData(wallBuiltNotesQuery(saver.username)));
    if (stale.length === 0) return;
    const outcome = await saver.body.act("note_delete", { note_ids: stale }, "Forget the older notes of my wall cells.");
    if (outcome.status !== "succeeded") saver.log(`could not forget old wall-cells notes (${outcome.status}): ${outcome.error ?? ""}`);
  } catch (error) {
    saver.log(`could not forget old wall-cells notes: ${String(error)}`);
  }
}
