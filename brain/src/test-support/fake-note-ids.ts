// The fake runtime's notes under the store's ids: a note keeps its `note_id` when others are deleted, and `note_delete`
// removes the ids it names (`note_id INTEGER PRIMARY KEY`, src/bot-data/bot-data.sql; `note_delete` deletes by id).
import type { FakeRuntime } from "../testing.ts";

/** Makes `runtime` answer its note queries with lasting ids and delete the notes a `note_delete` names. */
export function keepNoteIds(runtime: FakeRuntime): void {
  const ids = new WeakMap<object, number>();
  let last = 0;
  // Numbered as first seen, in the order saved: a newer note has the higher id.
  const idOf = (note: object): number => {
    const known = ids.get(note);
    if (known !== undefined) return known;
    last += 1;
    ids.set(note, last);
    return last;
  };
  const query = runtime.queryBotData.bind(runtime);
  runtime.queryBotData = async (sql) => {
    const rows = await query(sql);
    return sql.includes("FROM main.notes") ? runtime.notes.map((note) => [idOf(note), note.context] as const).reverse() : rows;
  };
  runtime.succeedEffects.note_delete = (input) => {
    const gone = new Set(input.note_ids as number[]);
    runtime.notes = runtime.notes.filter((note) => !gone.has(idOf(note)));
  };
}
