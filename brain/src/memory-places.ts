// Which places a bot keeps and reads back (a house of its own is never lost to newer places), and the SQL that reads them.
import type { KnownPlace } from "./mind.ts";

/** The words `memoryNote` writes for a place of its own: a quote inside a name or a detail is escaped, so never these. */
export const OWN_PLACE_SQL = `instr(context, '"own":true') > 0`;

/** The contexts of the recall query's rows (`note_id`, `context`), newest note first, as `recall` reads them. */
export const newestFirst = (rows: readonly (readonly unknown[])[]): string[] => rows.toSorted((a, b) => Number(b[0]) - Number(a[0])).map((row) => String(row[1] ?? ""));

/** The door and dimension a house is told by. */
function doorKey(house: NonNullable<KnownPlace["house"]>): string {
  return `${house.dimension?.replace(/^minecraft:/u, "") ?? ""} ${house.door.x} ${house.door.y} ${house.door.z}`;
}

/** The door and dimension a house of the bot's own is told by, null for any other place. */
export function ownDoorKey(place: KnownPlace): string | null {
  const house = place.own === true ? place.house : undefined;
  return house === undefined ? null : doorKey(house);
}

/**
 * What the notes of one place share: its house's door for a house (its own, or one built for another player or for the
 * village: two houses of one template share a name), else its name.
 */
export const placeNoteKey = (place: KnownPlace): string => place.house === undefined ? place.name : doorKey(place.house);

/**
 * The door of a house kept past newer places: each of its own, and the warehouse it built, which is no own house yet is
 * how it knows a standing one of its own again.
 */
const keptDoorKey = (place: KnownPlace): string | null => place.house?.as === "warehouse" ? doorKey(place.house) : ownDoorKey(place);

/** The same test on a place note's context. */
export const KEPT_PLACE_SQL = `(${OWN_PLACE_SQL} OR instr(context, '"as":"warehouse"') > 0)`;

/**
 * The SQL of the recall query over this bot's notes (`prefix`: how every note's context starts): the match of a note of a
 * kind, the newest `limit` of them, and the newest note of each house kept (told by its door and dimension).
 */
export function noteSelects<Kind extends string>(username: string, prefix: string) {
  // "relation:" is followed by the partner's name, the other kinds by a space.
  const startOf = (kind: string) => `${prefix}: ${kind}${kind === "relation:" ? "" : " "}`;
  const starts = (kind: Kind | "place") => `substr(context, 1, ${startOf(kind).length}) = '${startOf(kind)}'`;
  const mine = `FROM main.notes WHERE bot_id = '${username.replaceAll("'", "''")}'`;
  const latest = (kind: Kind, limit: number) => `SELECT * FROM (SELECT note_id, context ${mine} AND ${starts(kind)} ORDER BY note_id DESC LIMIT ${limit})`;
  const json = `substr(context, ${startOf("place").length + 1})`;
  // `context` is the one of the row `max` takes (SQLite's bare column).
  const ownHouses = `SELECT * FROM (SELECT max(note_id) AS note_id, context ${mine} AND ${starts("place")} AND ${KEPT_PLACE_SQL} AND json_valid(${json}) GROUP BY json_extract(${json}, '$.place.house.door', '$.place.house.dimension'))`;
  return { starts, latest, ownHouses };
}

/**
 * The places kept, oldest first: at most `limit`, the oldest dropped first, but never a house of its own, the warehouse
 * it built nor the newest place (with more houses than the limit, the list is longer). A house's older note gives way to
 * its newer one, a kept house's only to a kept note of it.
 */
export function keptPlaces(places: readonly KnownPlace[], limit: number): KnownPlace[] {
  const newer = new Set<string>();
  const newerKept = new Set<string>();
  const kept = places.toReversed().filter((place) => {
    if (place.house === undefined) return true;
    const door = doorKey(place.house);
    const keeps = keptDoorKey(place) !== null;
    if ((keeps ? newerKept : newer).has(door)) return false;
    newer.add(door);
    if (keeps) newerKept.add(door);
    return true;
  }).reverse();
  for (let index = 0; kept.length > limit && index < kept.length - 1;) {
    if (keptDoorKey(kept[index]!) === null) kept.splice(index, 1);
    else index += 1;
  }
  return kept;
}
