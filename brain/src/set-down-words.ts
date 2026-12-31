// The words a refusal adds for an item the bot cannot "set down": no step puts it on the ground or in a place of its own.
// Kinds come from the item's families and the game's station names; no item list.
import { CRAFTING_STATION, SMELTING_STATION } from "#src/world/workstations.ts";
import { sameDimension } from "./bot-data-sql.ts";
import { STORAGE_FAMILY } from "./inventory-room.ts";

/** Whether the bot has a home in its dimension: the words of a bed or a chest name the home only then. */
export function homeHereIn(home: { readonly dimension: string } | null, dimension: string): boolean {
  return home !== null && sameDimension(dimension, home.dimension);
}

/** The item as a refusal sees it: its name and the families the runtime reports for it. */
export interface SetDownStack {
  readonly name: string;
  readonly families?: readonly string[];
}

/**
 * The words that say how a kind of item is put down, or null when no such words apply. `homeHere` is true when the bot has
 * a home in this dimension; a bed and a chest name the home only then. `shared` is true when the bot knows a warehouse it
 * may use: a `store_items` that names no place may then go there (`withStorePlace`), so the words name the home.
 */
export function setDownWords(stack: SetDownStack, homeHere: boolean, shared = false): string | null {
  const families = stack.families ?? [];
  const store = shared ? 'store_items with "to":"home"' : "store_items";
  if (families.includes("bed")) return homeHere ? `${store} stands your bed in your home` : null;
  if (families.includes(STORAGE_FAMILY)) {
    return homeHere ? `${store} puts your chest down at your home when you store something and no chest there has room` : null;
  }
  if (stack.name === SMELTING_STATION) return "no step sets a furnace down: get_items of a cooked or smelted item places it and uses it";
  if (stack.name === CRAFTING_STATION) return "no step sets it down: crafting places it when it needs one";
  if (families.includes("sign") || families.includes("wooden_door")) {
    return "no step sets it down: build at your house's door puts its door and sign in place";
  }
  return null;
}

/**
 * The words for every kept stack of `stacks` that has some, each once, joined with "; " (null when none has). Callers add
 * them after the words a refusal already says.
 */
export function setDownWordsFor(stacks: readonly SetDownStack[], homeHere: boolean, shared = false): string | null {
  const words = [...new Set(stacks.map((stack) => setDownWords(stack, homeHere, shared)).filter((word): word is string => word !== null))];
  return words.length === 0 ? null : words.join("; ");
}
