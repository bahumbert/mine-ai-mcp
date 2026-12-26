// What the game's data answers and no world changes: crafting recipes, furnace recipes and what blocks drop. Each is read
// once, kept for the life of the process and shared by its characters (game data, no bot's own knowledge).
import type { BotRuntime, ItemCount } from "../runtime-client.ts";
import { smeltRecipesOf } from "./how-to-get.ts";
import { newestRecipes } from "./made-from.ts";

/** One crafting recipe of an item: how many it makes and what it takes. */
export interface CraftRecipe { readonly makes: number; readonly parts: readonly ItemCount[] }
/** One furnace recipe of an item: how many it makes, from any one of its inputs. */
export interface FurnaceRecipe { readonly count: number; readonly inputs: readonly string[] }

export class FixedGameData {
  private readonly drops = new Map<string, readonly string[]>();
  private readonly furnace = new Map<string, readonly FurnaceRecipe[]>();

  /** Every crafting recipe of an item, from the recipe data itself: unlike the runtime's plan, no bag chooses among them. */
  craftRecipes(item: string): readonly CraftRecipe[] {
    const { itemsByName, items, recipes } = newestRecipes();
    const id = itemsByName[item]?.id;
    if (id === undefined) return [];
    return (recipes[String(id)] ?? []).map((recipe) => {
      const parts = new Map<string, number>();
      for (const part of [...(recipe.ingredients ?? []), ...(recipe.inShape ?? []).flat()]) {
        const name = part === null ? undefined : items[part]?.name;
        if (name !== undefined) parts.set(name, (parts.get(name) ?? 0) + 1);
      }
      return { makes: recipe.result.count, parts: [...parts].map(([name, count]) => ({ item: name, count })) };
    });
  }

  /** The blocks an item drops from by an ordinary break, planted crops left out; a failed read is not kept. */
  async dropBlocks(runtime: Pick<BotRuntime, "blockSources">, item: string): Promise<readonly string[]> {
    const known = this.drops.get(item);
    if (known !== undefined) return known;
    const sources = (await runtime.blockSources([item]))[item];
    // No entry: the server does not know the item (the recipe data is newer than some). Nothing drops it; not kept.
    if (sources === undefined) return [];
    const blocks = sources.filter((source) => !source.planted).map((source) => source.block);
    this.drops.set(item, blocks);
    return blocks;
  }

  /** The furnace recipes making an item; throws on a failed or unknown read, which is not kept. */
  async furnaceRecipes(runtime: Pick<BotRuntime, "smeltingRecipes">, item: string): Promise<readonly FurnaceRecipe[]> {
    const known = this.furnace.get(item);
    if (known !== undefined) return known;
    const knowledge = await runtime.smeltingRecipes([item]);
    if (knowledge.status === "unknown") throw new Error(`the furnace recipes of ${item} are unknown`);
    // No entry: the server does not know the item, so no furnace makes it there; not kept.
    if (knowledge.recipes[item] === undefined) return [];
    const recipes = smeltRecipesOf(knowledge.recipes, item).map(({ count, inputs }) => ({ count, inputs }));
    this.furnace.set(item, recipes);
    return recipes;
  }
}
