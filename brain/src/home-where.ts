// home-where.ts: the words the chat prompt's request gets for her home: its box, middle and door, or that she has none.
import type { HomeRecord } from "./mind.ts";
import { sameDimension } from "./bot-data-sql.ts";
import { cellText } from "./skills/pen-note.ts";

/**
 * Where her home is, for a request about it: its box, its middle and its door in her dimension; that she has none, or
 * that it is in another dimension (then only the door, as a place to go).
 */
export function homeWhere(home: HomeRecord | null | undefined, dimension: string): string {
  if (home === null || home === undefined) return "you have no home yet";
  if (!sameDimension(home.dimension, dimension)) return `your home is in another dimension: door ${cellText(home.door)}`;
  const middle = { x: Math.floor((home.min.x + home.max.x) / 2), y: Math.floor((home.min.y + home.max.y) / 2), z: Math.floor((home.min.z + home.max.z) / 2) };
  return `around your home: the house from ${cellText(home.min)} to ${cellText(home.max)}, its middle ${cellText(middle)}, door ${cellText(home.door)}`;
}
