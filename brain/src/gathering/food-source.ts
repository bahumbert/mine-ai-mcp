// The food sources the bot knows, nearest first: what it carries to cook, the chests it knows, the animals loaded and the places it saw some (spec 2026-12-16-l6-food-first D2).
import { surfaceFirst } from "#src/world/sighting-words.js";
import { animalMobs, freeAnimals } from "../animals-nearby.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import type { Food } from "../world-reads.ts";
import { chestsHolding, type HeldStock } from "./chest-stock.ts";
import { canFight, HUNT_CHANCE } from "./how-to-get.ts";
import { CHEST_FETCH_RANGE } from "./limits.ts";
import type { MobWhereabouts } from "./mob-source.ts";

/** The family's name in the runtime (`src/world/item-families.ts`): the word `get_items` and the hunger rule use for any food. */
export const FOOD = "food";
/** The family of the foods the automatic eaters never choose (rotten flesh, raw chicken...): the runtime owns its name (`src/world/item-families.ts`). */
export const AVOIDED_FOOD = "avoided_food";

/** One place the bot can get food from: `item` is what to ask for there (the cooked form, or the raw one when the bot's own rule lets it eat that now). */
export interface FoodSource {
  readonly kind: "carried" | "stored" | "animal" | "sighting";
  readonly item: string;
  /** What is there to take: the raw food carried, or what the chests hold; null for an animal. */
  readonly held: number | null;
  readonly mob: string | null;
  readonly at: Position | null;
  readonly distance: number;
}

/** A stack of the food family that the automatic eaters may choose (an avoided food is not one). */
export function isFoodStack(stack: { readonly families?: readonly string[] | undefined }): boolean {
  return stack.families?.includes(FOOD) === true && !stack.families.includes(AVOIDED_FOOD);
}

/** Whether the inventory holds a food (raw included). */
export function carriesFood(snapshot: Pick<BotSnapshot, "inventory">): boolean {
  return snapshot.inventory.some(isFoodStack);
}

/** The bot's own raw-food rule (`view_status` `rawFood`) lets it eat raw food now; a runtime that sent no rule says no. */
function rawAllowedNow(snapshot: BotSnapshot): boolean {
  const rule = snapshot.rawFood;
  if (rule === undefined || rule.allow === "never") return false;
  if (rule.allow === "always") return true;
  return snapshot.food <= rule.hungerAtMost || (snapshot.health < rule.healthBelow && snapshot.food < rule.regenerationHunger);
}

/**
 * Every food source the bot knows, the carried ones first, then nearest first. A part that fails to read gives none of its kind;
 * the list of foods failing rejects (every part needs it), so the caller says so and asks again later. An aborted read gives none.
 * `self` (null: none) is the bot whose other owners' chests are no source (`chestsHolding`).
 */
export async function foodSources(runtime: BotRuntime, self: string | null, snapshot: BotSnapshot, signal: AbortSignal): Promise<readonly FoodSource[]> {
  const foods = await runtime.foods();
  const [chests, living] = await Promise.all([chestSources(runtime, self, snapshot, foods).catch(() => []), livingSources(runtime, snapshot, foods).catch(() => [])]);
  if (signal.aborted) return [];
  return [...carriedSources(snapshot), ...chests, ...living]
    .sort((a, b) => Number(b.kind === "carried") - Number(a.kind === "carried") || a.distance - b.distance);
}

/** Raw food carried that cooks into something better: the cooked form is the item. */
function carriedSources(snapshot: BotSnapshot): FoodSource[] {
  return snapshot.foods.flatMap((food) => food.cooksInto == null ? [] : [{ kind: "carried" as const, item: food.cooksInto.name, held: food.count, mob: null, at: null, distance: 0 }]);
}

/** One source per food the known chests within the chest range hold: the nearest chest's place, what all of them hold. */
async function chestSources(runtime: BotRuntime, self: string | null, snapshot: BotSnapshot, foods: readonly Food[]): Promise<FoodSource[]> {
  const rows = (await chestsHolding(runtime, self, foods.map(({ name }) => name), snapshot.position, snapshot.dimension)).filter((row) => row.distance <= CHEST_FETCH_RANGE);
  const byItem = new Map<string, HeldStock[]>();
  for (const row of rows) byItem.set(row.item, [...(byItem.get(row.item) ?? []), row]);
  return [...byItem].map(([item, stock]) => {
    const nearest = [...stock].sort((a, b) => a.distance - b.distance)[0]!;
    return { kind: "stored" as const, item, held: stock.reduce((sum, row) => sum + row.count, 0), mob: null, at: { x: nearest.x, y: nearest.y, z: nearest.z }, distance: nearest.distance };
  });
}

/** The animals loaded the bot may hunt and beat, and the kept places of the animal species with none loaded. */
async function livingSources(runtime: BotRuntime, snapshot: BotSnapshot, foods: readonly Food[]): Promise<FoodSource[]> {
  const animals = animalMobs(snapshot.mobs);
  // A species with a free animal loaded is read from its loaded ones; a penned-only species keeps its sightings (the runtime sends them for it).
  const hunted = new Set(animals.filter((animal) => freeAnimals(animal) !== null).map(({ name }) => name));
  const kept = (snapshot.sightings ?? []).filter(({ species, places }) => !hunted.has(species) && places.length > 0);
  const names = [...new Set([...animals.map(({ name }) => name), ...kept.map(({ species }) => species)])];
  if (names.length === 0) return [];
  const read = await runtime.mobWhereabouts(names);
  const item = foodItemOf(runtime, foods, rawAllowedNow(snapshot));
  const sources: FoodSource[] = [];
  for (const animal of animals) {
    const free = freeAnimals(animal);
    const whereabouts = read[animal.name];
    if (free === null || whereabouts === undefined || whereabouts.hostile || (whereabouts.loaded ?? 0) <= 0 || !canFight(whereabouts)) continue;
    const asked = await item(whereabouts);
    if (asked !== null) sources.push({ kind: "animal", item: asked, held: null, mob: animal.name, at: free.position ?? null, distance: free.distance });
  }
  for (const { species, places } of kept) {
    const whereabouts = read[species];
    if (whereabouts === undefined || whereabouts.hostile || (whereabouts.loaded ?? 0) > 0 || !canFight(whereabouts)) continue;
    const asked = await item(whereabouts);
    const place = [...places].sort(surfaceFirst)[0]!;
    if (asked !== null) sources.push({ kind: "sighting", item: asked, held: null, mob: species, at: { x: place.x, y: place.y, z: place.z }, distance: place.distance });
  }
  return sources;
}

/**
 * What to ask for from a mob: its food drop with the most points among those it gives often enough to hunt for, raw when the
 * bot's rule lets it eat that now (or the food has no cooked form), else the cooked form. A raw drop the automatic eaters avoid
 * (it is on no list of foods) is asked for cooked, its cooked form read once from the smelting data. Null when none can be asked for.
 */
function foodItemOf(runtime: BotRuntime, foods: readonly Food[], rawNow: boolean): (whereabouts: MobWhereabouts) => Promise<string | null> {
  let recipes: Promise<Readonly<Record<string, readonly { readonly inputs: readonly string[] }[]>> | null> | null = null;
  const cookedFrom = async (raw: string): Promise<string | null> => {
    recipes ??= runtime.smeltingRecipes(foods.map(({ name }) => name)).then((smelting) => smelting.recipes).catch(() => null);
    const read = await recipes;
    return Object.entries(read ?? {}).find(([, made]) => made.some((recipe) => recipe.inputs.includes(raw)))?.[0] ?? null;
  };
  return async ({ drops }) => {
    const candidates = (drops ?? []).filter((drop) => drop.food !== null && drop.chance >= HUNT_CHANCE)
      .sort((a, b) => (b.food ?? 0) - (a.food ?? 0) || a.item.localeCompare(b.item));
    for (const { item: drop } of candidates) {
      const listed = foods.find(({ name }) => name === drop);
      const asked = listed === undefined ? await cookedFrom(drop) : rawNow || listed.cooksInto === null ? listed.name : listed.cooksInto.name;
      if (asked !== null) return asked;
    }
    return null;
  };
}
