/** The first armour piece a bot with no armour worn could make, and what it lacks: the piece's own recipe step short of what is carried. */
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { Item as PrismarineItem } from "prismarine-item";
import type { Recipe as PrismarineRecipe } from "prismarine-recipe";
import { CRAFTING_STATION } from "../../world/workstations.js";
import { compareGear, fitsGearSlot, gearDataFor, type GearSlot } from "../../world/gear-rank.js";
import { familyIndexOf } from "../../world/item-families.js";
import { serverTagsOf } from "../../world/server-tags.js";
import { planCraftingFromInventory, type CraftPlanEvidence } from "../../utils/craft-plan.js";

/** The armour slots, in the order `view_status` lists them. */
export const ARMOUR_SLOT_NAMES = ["head", "torso", "legs", "feet"] as const;
type ArmourSlot = (typeof ARMOUR_SLOT_NAMES)[number];

export interface ArmourNext {
  readonly slot: ArmourSlot;
  readonly item: string;
  /** A crafting table is needed for it and none is carried. */
  readonly table: boolean;
  /** The ingredients of the piece's own recipe step that the bag lacks; never empty. */
  readonly missing: { readonly item: string; readonly count: number }[];
}

type Planner = typeof planCraftingFromInventory;
interface Option extends ArmourNext { readonly units: number; readonly gear: GearSlot; readonly stats: Parameters<typeof compareGear>[3] }
const memo = new WeakMap<Bot, { key: string; planner: Planner; result: ArmourNext[] }>();
const require = createRequire(import.meta.url);

/**
 * The one armour piece to show for the empty slots: the fewest units short over every empty slot, a tie going to the lower
 * tier. Empty when any armour slot is filled (the prompt shows the piece only when no armour is worn at all, `armourSegments`,
 * so nothing is planned for it: review 2026-12-12 hide F2), a piece for an empty slot is ready now, or no candidate can be
 * planned (a planner that throws counts as not plannable).
 */
export function armourNext(bot: Bot, planner: Planner = planCraftingFromInventory): ArmourNext[] {
  if (ARMOUR_SLOT_NAMES.some((slot) => bot.inventory.slots[bot.getEquipmentDestSlot(slot)] != null)) return [];
  const key = JSON.stringify([serverTagsOf(bot)?.revision ?? null, bot.inventory.slots.map((item) => item && [item.name, item.count, item.durabilityUsed])]);
  const cached = memo.get(bot);
  if (cached?.key === key && cached.planner === planner) return cached.result;
  const result = chooseArmourNext(bot, planner);
  memo.set(bot, { key, planner, result });
  return result;
}

function chooseArmourNext(bot: Bot, planner: Planner): ArmourNext[] {
  const index = familyIndexOf(bot);
  const data = gearDataFor(bot.version);
  const Item = (require("prismarine-item") as (registry: Bot["registry"]) => typeof PrismarineItem)(bot.registry);
  const Recipe = (require("prismarine-recipe") as (registry: Bot["registry"]) => { Recipe: typeof PrismarineRecipe })(bot.registry).Recipe;
  const recipes = (id: number) => Recipe.find(id, null);
  const tableCarried = bot.inventory.items().some((item) => item.name === CRAFTING_STATION);
  const pieces = Object.values(bot.registry.items).map((item) => new Item(item.id, 1));
  const options: Option[] = [];
  for (const slot of ARMOUR_SLOT_NAMES) {
    for (const candidate of pieces.filter((item) => fitsGearSlot(index, data, item, slot))) {
      const answer = planWithoutThrow(bot, planner, candidate, recipes);
      if (answer === null) continue;
      if (answer.kind === "ready") return [];
      const plan = answer.plan;
      const step = plan.steps.find((entry) => entry.item === candidate.name);
      if (step === undefined) continue;
      const missing = step.ingredients
        .map(({ item, count }) => ({ item, count: count - carriedCount(bot, item) }))
        .filter((entry) => entry.count > 0);
      if (missing.length === 0) continue;
      const units = missing.reduce((sum, entry) => sum + entry.count, 0);
      options.push({ slot, item: candidate.name, table: plan.requiresCraftingTable && !tableCarried, missing, units, gear: slot, stats: candidate });
    }
  }
  // Fewest units short first; a tie goes to the lower tier (compareGear reversed: the worse piece first).
  options.sort((a, b) => a.units - b.units || compareGear(index, data, b.gear, b.stats, a.stats));
  const best = options[0];
  return best === undefined ? [] : [{ slot: best.slot, item: best.item, table: best.table, missing: best.missing }];
}

/** The planner's answer for one candidate when it is ready or short of materials; null otherwise, or when it throws (not offered). */
function planWithoutThrow(bot: Bot, planner: Planner, candidate: PrismarineItem, recipes: (id: number) => PrismarineRecipe[]): { kind: "ready" | "missing_materials"; plan: CraftPlanEvidence } | null {
  try {
    const answer = planner(bot, [{ id: candidate.type, name: candidate.name, count: 1 }], { recipes });
    return answer.kind === "ready" || answer.kind === "missing_materials" ? { kind: answer.kind, plan: answer.plan } : null;
  } catch {
    return null;
  }
}

function carriedCount(bot: Bot, name: string): number {
  return bot.inventory.items().reduce((sum, item) => (item.name === name ? sum + item.count : sum), 0);
}
