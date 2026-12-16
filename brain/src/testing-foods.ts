// Test fixture: the foods of the shipped 1.21.4 registry as `view_block_drops` `foods` lists them, so no test keeps a food list of its own.
import minecraftData from "minecraft-data";
import { smeltingData } from "#src/world/smelting.ts";
import { vanillaItemFamilies } from "./testing-item-families.ts";
import type { BotSnapshot } from "./runtime-client.ts";
import type { Food } from "./world-reads.ts";

const VERSION = "1.21.4";

let kept: readonly Food[] | null = null;

/**
 * Every registry food the automatic eaters may choose (the `food` family, not `avoided_food`), best points first, then name,
 * each with the cooked form its smelting gives when that has more points: what `src/actions/view-block-drops/foods.ts`
 * answers for a 1.21.4 server, built from the same registry and smelting data.
 */
export function shippedFoods(): readonly Food[] {
  if (kept !== null) return kept;
  const registry = minecraftData(VERSION).foodsByName;
  const recipes = smeltingData(VERSION)?.recipes ?? [];
  kept = Object.keys(registry)
    .filter((name) => !vanillaItemFamilies(name).includes("avoided_food"))
    .map((name) => {
      const cooked = recipes
        .filter((recipe) => recipe.inputs.includes(name) && registry[recipe.output] !== undefined && registry[recipe.output]!.foodPoints > registry[name]!.foodPoints)
        .map((recipe) => recipe.output)
        .sort((a, b) => registry[b]!.foodPoints - registry[a]!.foodPoints)[0];
      return { name, points: registry[name]!.foodPoints, cooksInto: cooked === undefined ? null : { name: cooked, points: registry[cooked]!.foodPoints } };
    })
    .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
  return kept;
}

/** The families a stack of `name` reports on a 1.21.4 server: its vanilla ones, and `food` when the registry lists it as food. */
export function foodFamilies(name: string): string[] {
  const food = minecraftData(VERSION).foodsByName[name] === undefined ? [] : ["food"];
  return [...food, ...vanillaItemFamilies(name)].sort();
}

/** An inventory stack of `name` as `view_status` lists it, with the families a 1.21.4 server reports for it. */
export function stackOf(name: string, count: number): BotSnapshot["inventory"][number] {
  return { name, count, durability: null, families: foodFamilies(name) };
}
