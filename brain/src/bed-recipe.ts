// The bed need and the bed item's recipe ingredients: a leaf module (it imports no caring or skill module), so a skill that builds a home can read them without an import cycle.
import { carriesFamily } from "./inventory-room.ts";
import type { BotRuntime, BotSnapshot, ItemCount } from "./runtime-client.ts";

/** Whether the bed need is wanted: no bed carried and no bed respawn point. */
export function bedNeedFires(snapshot: BotSnapshot): boolean {
  return !carriesFamily(snapshot.inventory, "bed") && snapshot.respawn?.kind !== "bed";
}

/** Each runtime's found bed recipe ingredients, per bed item: a found edge is kept, a failed or edge-less lookup is asked again. */
const bedEdges = new WeakMap<BotRuntime, Map<string, readonly ItemCount[]>>();

/** The recipe edge's ingredients for `item`, or null when no lookup found the edge (cached once found). */
export async function bedIngredients(runtime: BotRuntime, item: string): Promise<readonly ItemCount[] | null> {
  const known = bedEdges.get(runtime)?.get(item);
  if (known !== undefined) return known;
  const edge = (await runtime.craftingNeeds([{ item, count: 1 }]).catch(() => null))?.recipes?.find((recipe) => recipe.result === item);
  if (edge === undefined) return null;
  const edges = bedEdges.get(runtime) ?? new Map<string, readonly ItemCount[]>();
  edges.set(item, edge.ingredients);
  bedEdges.set(runtime, edges);
  return edge.ingredients;
}

/** The names of the blocks the bed's recipe takes, while a bed is needed; empty when none is, or when the recipe is not read. */
export async function bedIngredientNames(runtime: BotRuntime, snapshot: BotSnapshot): Promise<ReadonlySet<string>> {
  if (!bedNeedFires(snapshot) || !snapshot.bedItem) return new Set();
  const ingredients = await bedIngredients(runtime, snapshot.bedItem);
  return new Set(ingredients?.map((ingredient) => ingredient.item) ?? []);
}
