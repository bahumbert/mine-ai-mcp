// Minecraft's item registry for the trade checks: whether an id exists and how many of it fit in one slot.
import minecraftData from "minecraft-data";

interface Registry {
  readonly itemsByName: Readonly<Record<string, { readonly stackSize?: number } | undefined>>;
}

const REGISTRY_VERSION = (minecraftData as unknown as { readonly supportedVersions: { readonly pc: readonly string[] } }).supportedVersions.pc.at(-1) ?? "";
export const DEFAULT_STACK = 64;

/** The slot size of an item id from the newest registry minecraft-data ships; null when no such item. */
export function stackSizeOf(item: string): number | null {
  const found = (minecraftData(REGISTRY_VERSION) as unknown as Registry | undefined)?.itemsByName[item];
  return found === undefined ? null : found.stackSize ?? DEFAULT_STACK;
}

/** Longest run of words that makes one item id ("iron ingot" = 2, "white stained glass" = 3). */
const MAX_ID_WORDS = 3;

/** The item id the `n` words from `at` name ("iron ingots" -> iron_ingot, the plural cut), else undefined. */
function itemNamedAt(words: readonly string[], at: number, n: number): string | undefined {
  const id = words.slice(at, at + n).join("_");
  return [id, id.replace(/s$/u, "")].find((candidate) => stackSizeOf(candidate) !== null);
}

/** Item ids named in the text ("3 iron ingots" -> iron_ingot, longest id first), each once, in text order. */
export function itemsNamed(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z]+(?:_[a-z]+)*/gu) ?? [];
  const found: string[] = [];
  for (let at = 0; at < words.length;) {
    let matched = 0;
    for (let n = Math.min(MAX_ID_WORDS, words.length - at); n >= 1 && matched === 0; n--) {
      const item = itemNamedAt(words, at, n);
      if (item === undefined) continue;
      if (!found.includes(item)) found.push(item);
      matched = n;
    }
    at += Math.max(1, matched);
  }
  return found;
}
