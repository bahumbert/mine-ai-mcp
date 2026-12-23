// What the bot lacks that an animal drops (food, a bed's wool) and the words that tell it (plan 2026-12-16-l6-explore-enough Task 8, spec D6).
import { BREED_FOOD_MIN } from "#src/actions/breed-animals/contract.js";
import { bedNeedFires, findCaringNeeds, type BedSources } from "./caring-finders.ts";
import type { FoodWay } from "./gathering/how-to-get.ts";
import { carried } from "./gathering/stacks.ts";
import type { MobWhereabouts } from "./gathering/mob-source.ts";
import type { KnownPen } from "./memory.ts";
import { penWords } from "./skills/pen-note.ts";
import type { BotSnapshot } from "./runtime-client.ts";

/** What a mob drops, as `view_block_drops` says it (`food`: the game's food points of the item, null when it is no food). */
export type MobDrops = NonNullable<MobWhereabouts["drops"]>;

/**
 * What the bot lacks and an animal can give: the food words (null: food is no need) and each carried-short item with its
 * count and what it is for. A later need adds one entry here and in `openNeeds`; a pen's clause is no need (`penClause`).
 */
export interface OpenNeeds {
  readonly food: string | null;
  readonly items: readonly { readonly item: string; readonly missing: number; readonly forWhat: string }[];
}

/**
 * The needs an animal could answer. Food: carried points under `foodReserve` (the caring need's own test, its default
 * reserve when none is given). The bed: its wool and other mob-made ingredients not carried in full, while no bed is
 * carried and no bed is the respawn point (`bedNeedFires`); `bed` null: no bed need. `hungry` (a hungry question's work): the food
 * need is open whatever the reserve says.
 */
export function openNeeds(snapshot: BotSnapshot, bed: BedSources | null, foodReserve: number | undefined, hungry = false): OpenNeeds {
  const caring = findCaringNeeds({ snapshot, ownHome: false, unfinished: false, smallHouse: [], carriedBlocks: [], ranged: null, foodReserve });
  const points = snapshot.foods.reduce((sum, entry) => sum + entry.points * entry.count, 0);
  const food = hungry || caring.some((need) => need.kind === "food") ? (snapshot.foods.length === 0 ? "you carry no food" : `you carry little food (${points} points)`) : null;
  const items = bed === null || !bedNeedFires(snapshot) ? [] : bed.mobs.flatMap(({ item, count }) => {
    const missing = count - carried(snapshot.inventory, item);
    return missing > 0 ? [{ item, missing, forWhat: "a bed" }] : [];
  });
  return { food, items };
}

/**
 * The food a kind is penned or bred with (plan 2026-12-20-ranching-sooner Task 3b, N1): the first food the bot carries,
 * else the first listed; `others` counts the other foods the kind eats; `carried` is the bot's count of `food`.
 * `eats` is not empty here: a caller with no food list does not ask.
 */
export function foodFor(eats: readonly string[], inventory: BotSnapshot["inventory"]): { food: string; others: number; carried: number } {
  const food = eats.find((item) => carried(inventory, item) > 0) ?? eats[0];
  return { food, others: eats.length - 1, carried: carried(inventory, food) };
}

/**
 * The food a breed line names for a kind (plan 2026-12-21-ranching-food-and-gates Task 3, spec D2): the first carried food
 * of `eats` carried at `BREED_FOOD_MIN` or more, whatever its way (how rare it is matters to getting it, not to using it, s5 S2);
 * else the first carried one that is not `rare` or `none`; else the first fetched one, else the first usable farmed one whose
 * crop is the food itself, then any usable farmed one. A farmed food is usable when its seed is fetched or carried. A food
 * with no way in `ways` reads as fetched. `grows` is set when the named food is farmed. Null: no food to name, so no breed entry.
 */
export function breedChoice(eats: readonly string[], inventory: BotSnapshot["inventory"], ways: ReadonlyMap<string, FoodWay>): { food: string; others: number; carried: number; grows?: { crop: string; seed: string } } | null {
  const wayOf = (item: string): FoodWay => ways.get(item) ?? { way: "fetch" };
  const usableFarm = (item: string) => {
    const way = wayOf(item);
    return way.way === "farm" && (way.seedFetch || carried(inventory, way.seed) > 0) ? way : null;
  };
  const food = eats.find((item) => carried(inventory, item) >= BREED_FOOD_MIN)
    ?? eats.find((item) => carried(inventory, item) > 0 && wayOf(item).way !== "rare" && wayOf(item).way !== "none")
    ?? eats.find((item) => wayOf(item).way === "fetch")
    ?? eats.find((item) => usableFarm(item)?.crop === item)
    ?? eats.find((item) => usableFarm(item) !== null);
  if (food === undefined) return null;
  const way = wayOf(food);
  return { food, others: eats.length - 1, carried: carried(inventory, food), ...(way.way === "farm" ? { grows: { crop: way.crop, seed: way.seed } } : {}) };
}

/**
 * What a pen does with one kind in sight, in the animals line's words (plan 2026-12-20-ranching-sooner Task 3a): with no pen,
 * `could be penned: they follow <food>`; with a pen a bring can use (`bringable`) that holds fewer than 2 grown of the kind,
 * `your <kind> pen holds <n>: pen bring leads them in, <food> held` (`your pen` for a pen made for any kind); else "". `follows` is the list of items that make the kind follow
 * when held: its tempt tag's items (a horse's golden apple, carrot), or its foods when the game has no tempt tag. `<food>` is
 * `foodFor`'s food, then ` or <k> other foods` when the kind takes more than one.
 */
export function penClause(species: string, follows: readonly string[], inventory: BotSnapshot["inventory"], pen: KnownPen | null, bringable: boolean): string {
  const { food: first, others } = foodFor(follows, inventory);
  const food = `${first}${others > 0 ? ` or ${others} other foods` : ""}`;
  if (pen === null) return `could be penned: they follow ${food}`;
  if (!bringable) return "";
  const adults = pen.census?.animals.find((kind) => kind.name === species)?.adults ?? 0;
  return adults < 2 ? `${penWords(pen)} holds ${adults}: pen bring leads them in, ${food} held` : "";
}

/**
 * What one animal gives of what the bot lacks, in the animals line's words: its best food drop (most food points, then the
 * likelier drop) with the food words, then each needed item it drops (`white_wool: 3 more for a bed`), joined by `; `.
 * Empty when it gives none.
 */
export function usesOf(drops: MobDrops, needs: OpenNeeds): string {
  const foods = drops.filter((drop) => drop.food !== null && drop.food > 0).sort((a, b) => (b.food ?? 0) - (a.food ?? 0) || b.chance - a.chance);
  const best = needs.food === null ? undefined : foods[0];
  const food = best === undefined ? [] : [`${best.item}: ${needs.food}`];
  const items = needs.items.filter(({ item }) => drops.some((drop) => drop.item === item)).map(({ item, missing, forWhat }) => `${item}: ${missing} more for ${forWhat}`);
  return [...food, ...items].join("; ");
}
