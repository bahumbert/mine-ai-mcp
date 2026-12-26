// Which kind of an interchangeable ingredient the bot names: the one it carries, else the one it can make from what it has, else the nearest loaded, else the first kind in registry order.
import type { Bot } from "mineflayer";
import { itemTagsOf } from "./item-tags.js";
import { sameNeedItems } from "./same-need.js";

export interface InterchangeableNeed {
  /** The kind to name: a kind the bot carries, else one it can make, else the nearest loaded, else the first kind in registry order. */
  readonly name: string;
  /** ` (any <tag> do)`, or ` (or <kinds>)` when the kinds share no tag, or "" when the ingredient is its own need. */
  readonly note: string;
  /** Every kind that can stand in for the ingredient, registry order. */
  readonly kinds: readonly string[];
}

/** How far a block of a kind's ingredient may be for the nearest-kind step. */
const NEAREST_BLOCK_DISTANCE = 64;

type RecipeLike = { readonly delta: readonly { readonly id: number; readonly count: number }[] };

/** The recipes that make the item `itemName` (one per result). */
function recipesFor(bot: Bot, itemName: string): readonly RecipeLike[] {
  const id = bot.registry.itemsByName[itemName]?.id;
  if (id === undefined) return [];
  const { Recipe } = (require("prismarine-recipe") as (registry: Bot["registry"]) => { Recipe: { find(id: number, count: null): RecipeLike[] } })(bot.registry);
  return Recipe.find(id, null);
}

/** The item names a recipe takes in (negative counts in its delta). */
function ingredientNames(bot: Bot, recipe: RecipeLike): string[] {
  return recipe.delta
    .filter((item) => item.count < 0)
    .map((item) => bot.registry.items[item.id]?.name)
    .filter((name): name is string => name !== undefined);
}

function carriedOf(bot: Bot, itemName: string): number {
  const id = bot.registry.itemsByName[itemName]?.id;
  return id === undefined ? 0 : bot.inventory.count(id, null);
}

/** The first kind (registry order) whose recipe takes each ingredient name. */
function kindByIngredient(bot: Bot, kinds: readonly string[]): Map<string, string> {
  const pairs = kinds.flatMap((kind) => recipesFor(bot, kind).flatMap((recipe) => ingredientNames(bot, recipe).map((item) => [item, kind] as const)));
  const kindsByIngredient = new Map<string, string>();
  for (const [item, kind] of pairs) if (!kindsByIngredient.has(item)) kindsByIngredient.set(item, kind);
  return kindsByIngredient;
}

/** The kind whose recipe takes the nearest loaded block of its ingredient, or null when none is loaded near. One scan for all kinds. */
function nearestKind(bot: Bot, kindsByIngredient: ReadonlyMap<string, string>): string | null {
  const ids = [...kindsByIngredient.keys()].map((name) => bot.registry.blocksByName[name]?.id).filter((id): id is number => id !== undefined);
  if (ids.length === 0 || !bot.entity) return null;
  const [found] = bot.findBlocks({ matching: ids, count: 1, maxDistance: NEAREST_BLOCK_DISTANCE });
  const block = found ? bot.blockAt(found) : null;
  return block ? kindsByIngredient.get(block.name) ?? null : null;
}

/** The tag that names the kinds all together: fewest members, then shortest name. */
function sharedTagNote(bot: Bot, kinds: readonly string[]): string | null {
  const version = bot.version;
  const [first, ...rest] = kinds.map((kind) => itemTagsOf(kind, version));
  const shared = (first ?? []).filter((tag) => rest.every((tags) => tags.includes(tag)));
  if (shared.length === 0) return null;
  const sizeOf = (tag: string) => bot.registry.itemsArray.filter((item) => itemTagsOf(item.name, version).includes(tag)).length;
  const best = shared
    .map((tag) => ({ tag, size: sizeOf(tag) }))
    .sort((a, b) => a.size - b.size || a.tag.length - b.tag.length || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))[0]!;
  return ` (any ${best.tag} do)`;
}

/** The kind the bot should name for an ingredient of `result`, with the note that says what else would do. */
export function interchangeableNeed(bot: Bot, ingredient: string, result: string): InterchangeableNeed {
  const others = sameNeedItems(bot.registry, ingredient, result).items;
  if (others.length === 0) return { name: ingredient, note: "", kinds: [ingredient] };

  const kinds = [...new Set([ingredient, ...others])]
    .sort((a, b) => (bot.registry.itemsByName[a]?.id ?? 0) - (bot.registry.itemsByName[b]?.id ?? 0));

  const mostCarried = kinds.reduce((best, kind) => (carriedOf(bot, kind) > carriedOf(bot, best) ? kind : best), kinds[0]!);
  let name = carriedOf(bot, mostCarried) > 0 ? mostCarried : null;

  // A kind made from an ingredient the bot carries (planks from a carried log).
  name ??= kinds.find((kind) => recipesFor(bot, kind).some((recipe) =>
    ingredientNames(bot, recipe).some((item) => carriedOf(bot, item) > 0))) ?? null;

  // A kind made from an ingredient whose block is nearest.
  name ??= nearestKind(bot, kindByIngredient(bot, kinds)) ?? kinds[0]!;

  const note = sharedTagNote(bot, kinds) ?? ` (or ${kinds.filter((kind) => kind !== name).join(", ")})`;
  return { name, note, kinds };
}
