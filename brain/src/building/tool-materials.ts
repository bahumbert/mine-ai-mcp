// The materials a stone tool's recipes take besides what the wooden tool's also take (game data).
import { newestRecipes } from "../gathering/made-from.ts";

/** One material a stone tool of a class can be made of, and how many of it the recipe takes. */
export interface HeadMaterial {
  readonly item: string;
  readonly count: number;
}

/** The item names each recipe of `item` takes, one per filled slot; [] when there is no such item. */
function recipeIngredients(item: string): string[][] {
  const { itemsByName, items, recipes } = newestRecipes();
  const id = itemsByName[item]?.id;
  return (id === undefined ? [] : recipes[String(id)] ?? []).map((recipe) =>
    (recipe.ingredients ?? recipe.inShape?.flat() ?? []).flatMap((slot) => (slot === null ? [] : [items[slot]!.name])));
}

/**
 * The ways to make a stone tool of `toolClass`: each recipe's own material (what not every wooden recipe of the class
 * takes, so not the stick) and how many of it. One recipe takes one material: they are not mixed. [] when the class has
 * no stone tool.
 */
export function headMaterials(toolClass: string): readonly HeadMaterial[] {
  const wooden = recipeIngredients(`wooden_${toolClass}`);
  const shared = new Set(wooden[0]?.filter((name) => wooden.every((names) => names.includes(name))));
  return recipeIngredients(`stone_${toolClass}`).flatMap((names) => {
    const own = names.filter((name) => !shared.has(name));
    return new Set(own).size === 1 ? [{ item: own[0]!, count: own.length }] : [];
  });
}
