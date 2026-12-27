// The food options of the hungry question and of the low-health one (spec 2026-12-16-l6-food-first D5; spec 2026-12-27-fix-hurt-no-food D2): the places to fetch food from, and the food a bot eats now.
import type { SkillName } from "../actions.ts";
import { animalMobs, freeAnimals, waterClause } from "../animals-nearby.ts";
import { isFoodStack, FOOD } from "../gathering/food-source.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { placeText } from "#src/world/place-text.js";
import type { SituationOption, SituationViewInput } from "./situation-options.ts";
import { HUNGRY_FETCH_COUNT } from "./hunger-watch.ts";

/** The food a bot eats now: the food it carries with the most points, a stack the automatic eaters may choose first; when it carries only avoided food, the most points of all. Null when it carries none. */
export function foodToEat(snapshot: Pick<BotSnapshot, "foods" | "inventory">): { readonly name: string } | null {
  const mostPoints = (foods: BotSnapshot["foods"]): BotSnapshot["foods"][number] | null => {
    let best: BotSnapshot["foods"][number] | null = null;
    for (const food of foods) if (best === null || food.points > best.points) best = food;
    return best;
  };
  const chosen = snapshot.foods.filter((food) => snapshot.inventory.some((stack) => stack.name === food.name && isFoodStack(stack)));
  return mostPoints(chosen.length > 0 ? chosen : snapshot.foods);
}

/** A `get_items` step for the item the source names, as the model answers it. */
const getItemsForm =(item: string, count: number): string => JSON.stringify({ skill: "get_items", items: [{ item, count }] });

/**
 * The hungry menu's food options (spec D5), after carry on: the nearest chest that holds food and the nearest animal that gives
 * some (loaded, or a kept place), each a `get_items` of the source's own item, except a kept place, which is asked as `food`, the only form that walks to it (`get-items.ts:210`), then a look for food in new land. Each is
 * offered only when the persona has the skill; a read that found nothing leaves the explore alone. A loaded species is counted by
 * its animals outside protected areas, and one in sight with none of them is passed over.
 */
export function hungryOptions(input: SituationViewInput, has: (skill: SkillName) => boolean): SituationOption[] {
  const chest = (input.foods ?? []).find(({ kind }) => kind === "stored");
  const inSight = new Map(animalMobs(input.snapshot.mobs).map((mob) => [mob.name, freeAnimals(mob)]));
  const living = (input.foods ?? []).find(({ kind, mob }) => kind === "sighting" || (kind === "animal" && inSight.get(mob ?? "") !== null));
  const result: SituationOption[] = [];
  if (has("get_items") && chest !== undefined) {
    const count = Math.min(HUNGRY_FETCH_COUNT, chest.held ?? HUNGRY_FETCH_COUNT);
    result.push({ label: `take ${count} ${chest.item} from a chest ${Math.round(chest.distance)} blocks away (it holds ${chest.held})`, form: getItemsForm(chest.item, count) });
  }
  if (has("get_items") && living?.mob != null) {
    const seen = living.kind === "animal" ? inSight.get(living.mob) : undefined;
    const where = living.kind === "sighting" && living.at !== null ? ` at ${placeText({ x: Math.floor(living.at.x), y: Math.floor(living.at.y), z: Math.floor(living.at.z) })}` : "";
    const animal = seen ? `${seen.count} ${living.mob}` : `${living.mob} seen lately`;
    const form = living.kind === "sighting" ? getItemsForm(FOOD, HUNGRY_FETCH_COUNT) : getItemsForm(living.item, HUNGRY_FETCH_COUNT);
    const parentheses = [living.item, seen ? waterClause(seen) : ""].filter((part) => part !== "").join("; ");
    result.push({ label: `hunt the nearest food animal: ${animal} ${Math.round(living.distance)} blocks away${where} (${parentheses})`, form });
  }
  if (has("explore")) result.push({ label: "look for food in new land", form: JSON.stringify({ skill: "explore", toward: "<compass words>" }) });
  return result;
}
