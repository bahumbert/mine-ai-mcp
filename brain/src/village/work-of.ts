// What a bot still has to get from the world for an item: the leaves of its recipe tree, each with the activity that gets
// it (collaboration S2b, spec D2). A craft is split by the planner's missing list, a smelt by its first non-ore input; a
// leaf is what get_items would gather, hunt or farm. Ready from carried is nothing; an unknown item is nothing. Game data
// only: no table of items here.
import type { Activity } from "../activities.ts";
import type { GameFacts } from "../agent/game-facts.ts";
import { FOOD } from "../gathering/food-source.ts";
import { FOOD_WAY_DEPTH, isOre, nearbyWoods, newKnowledge, obtainedBy } from "../gathering/how-to-get.ts";
import { carriedOf } from "../relations/items.ts";
import type { BotRuntime, ItemCount } from "../runtime-client.ts";

/** One thing still to get from the world: `count` of `item`, got by `activity`. */
export interface WorkLeaf {
  readonly item: string;
  readonly count: number;
  readonly activity: Activity;
}

/** The leaves still to get for `count` of `item`, at most `FOOD_WAY_DEPTH` crafts or smelts deep. */
export async function workOf(runtime: BotRuntime, facts: Pick<GameFacts, "withActivities">, item: string, count: number): Promise<WorkLeaf[]> {
  // FOOD is the any-food sentinel of get_items, not an item with one recipe tree: food is chosen by its own skill.
  if (item === FOOD) return [];
  return workAt(runtime, facts, item, count, FOOD_WAY_DEPTH, []);
}

/** `levels` is the crafts and smelts still allowed above this item; `onPath` the items already being made (a cycle ends). */
async function workAt(
  runtime: BotRuntime,
  facts: Pick<GameFacts, "withActivities">,
  item: string,
  count: number,
  levels: number,
  onPath: readonly string[],
): Promise<WorkLeaf[]> {
  if (onPath.includes(item)) return [];
  const how = await obtainedBy(runtime, item);
  switch (how.way) {
    case "none":
      return [];
    case "gather":
    case "hunt":
    case "farm": {
      const [leaf] = await facts.withActivities([{ item, count }]);
      return leaf === undefined ? [] : [{ item, count, activity: leaf.activity }];
    }
    case "craft": {
      if (levels === 0) return [];
      const needs = await runtime.craftingNeeds([{ item, count }], await nearbyWoods(runtime, newKnowledge()));
      return workEach(runtime, facts, needs.missing, levels - 1, [...onPath, item]);
    }
    case "smelt": {
      if (levels === 0) return [];
      // The first recipe with a non-ore input (ores cook only into what mining them drops: how-to-get's filter).
      const recipes = (await runtime.smeltingRecipes([item])).recipes[item] ?? [];
      for (const recipe of recipes) {
        const input = recipe.inputs.find((name) => !isOre(name));
        if (input === undefined) continue;
        const toGet = Math.ceil(count / recipe.count) - await carriedInputs(runtime, recipes);
        return toGet <= 0 ? [] : workAt(runtime, facts, input, toGet, levels - 1, [...onPath, item]);
      }
      return [];
    }
  }
}

/** How many of the inputs of any of `recipes` the bot carries: each is one smelt less to fetch for. */
async function carriedInputs(runtime: BotRuntime, recipes: readonly { readonly inputs: readonly string[] }[]): Promise<number> {
  const { inventory } = await runtime.status();
  return [...new Set(recipes.flatMap(({ inputs }) => inputs))].reduce((sum, name) => sum + carriedOf(inventory, name), 0);
}

async function workEach(
  runtime: BotRuntime,
  facts: Pick<GameFacts, "withActivities">,
  items: readonly ItemCount[],
  levels: number,
  onPath: readonly string[],
): Promise<WorkLeaf[]> {
  const leaves: WorkLeaf[] = [];
  for (const { item, count } of items) leaves.push(...(await workAt(runtime, facts, item, count, levels, onPath)));
  return leaves;
}
