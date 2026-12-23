// The pens the character keeps, as one list (plan 2026-12-21-several-pens D1): a pen is replaced by its key, removed by it,
// and the list is saved as one note at a time. Which pen a step means is picked by pen-choice.ts.
import type { Body } from "../body.ts";
import { penKey, queuePensNote, savePensNote, type KnownPen } from "../memory.ts";

/** The pens an agent memory keeps, and how many pens notes are being saved now (see {@link writePens}). */
export interface PenNotes {
  pens: readonly KnownPen[];
  penSaves: number;
}

/** The pen replaces the one of its key in place; a pen of a new key is appended. The other pens stay the same objects. */
export function withPen(pens: readonly KnownPen[], pen: KnownPen): readonly KnownPen[] {
  const key = penKey(pen);
  const at = pens.findIndex((known) => penKey(known) === key);
  if (at === -1) return [...pens, pen];
  return pens.map((known, index) => (index === at ? pen : known));
}

/** The pens without the one of its key (the state does not count: a key is the dimension and the gate). */
export function withoutPen(pens: readonly KnownPen[], pen: KnownPen): readonly KnownPen[] {
  const key = penKey(pen);
  return pens.filter((known) => penKey(known) !== key);
}

/**
 * Saves the list as the pens note, one save at a time: a second save while one is in flight is refused and logged, so the
 * note on disk is always the list of the save that succeeded. On success the list becomes the kept one.
 */
export async function writePens(
  notes: PenNotes,
  body: Body,
  log: (line: string) => void,
  pens: readonly KnownPen[],
): Promise<boolean> {
  if (notes.penSaves > 0) {
    log("a pen note is already being saved");
    return false;
  }
  notes.penSaves += 1;
  const saved = await savePensNote(body, log, pens).finally(() => { notes.penSaves -= 1; });
  if (saved) notes.pens = pens;
  return saved;
}

/** Takes the pen out of the list and saves the list; a pen the list does not hold is already gone (true, no note). */
export async function dropPen(notes: PenNotes, body: Body, log: (line: string) => void, pen: KnownPen): Promise<boolean> {
  if (withoutPen(notes.pens, pen).length === notes.pens.length) return true;
  return writePens(notes, body, log, withoutPen(notes.pens, pen));
}

/** Keeps a changed census in the list at once and queues the pens note; the note follows when the body frees. */
export function saveCensusPen(notes: PenNotes, body: Body, log: (line: string) => void, pen: KnownPen): void {
  notes.pens = withPen(notes.pens, pen);
  queuePensNote(body, log, notes.pens);
}

/** Keeps a pen seen by a read in the list, without writing a note (the read's own note decides what is saved). */
export function keepSeenPen(notes: PenNotes, pen: KnownPen): void {
  notes.pens = withPen(notes.pens, pen);
}
