/**
 * What mobs drop: each supported version's entity loot tables (generated from its server jar by `mob-drops-extract.ts`,
 * see `data/mob-drops/`), and which mobs an item is hunted from.
 */
import drops_1_21_4 from "./data/mob-drops/1.21.4.json" with { type: "json" };
import type { LivingWays } from "./protected-animals.js";
import { spawnsIn } from "./mob-spawns.js";
import { nearestShipped } from "./shipped-data.js";
import { withSimilar } from "./similar-names.js";

/**
 * One item a mob can drop, at its best chance (no looting, conditions on the kill left out). `variant` marks an item only
 * some of the mob's variants drop (a sheep's colour decides its wool): the runtime's own, never shown to a model as "always".
 */
export interface MobDrop {
  readonly item: string;
  readonly chance: number;
  readonly variant?: true;
}

interface MobDropsData {
  readonly version: string;
  readonly mobs: Readonly<Record<string, readonly MobDrop[]>>;
}

/** Shipped data files, by version. Add a file with `mob-drops-extract.ts`, then list it here. */
const SHIPPED: readonly MobDropsData[] = [drops_1_21_4 as MobDropsData];

/** One mob an item is hunted from (`variant`: see `MobDrop`; the view's answer never carries it). */
export interface MobSource {
  readonly mob: string;
  readonly chance: number;
  readonly variant?: true;
}

/** The mob drops for `version` (see `nearestShipped`), else null. */
export function mobDropsData(version: string): MobDropsData | null {
  return nearestShipped(version, SHIPPED);
}

/** What `mob` drops for `version`, in the data's order (by item name; own keys only: `[]` for an unknown mob or no data). */
export function dropsOfMob(mob: string, version: string): readonly MobDrop[] {
  const mobs = mobDropsData(version)?.mobs ?? {};
  return Object.hasOwn(mobs, mob) ? mobs[mob]! : [];
}

/** The mobs that drop `item`, likeliest first, then by name. */
export function mobSourcesOf(item: string, version: string): readonly MobSource[] {
  const mobs = mobDropsData(version)?.mobs ?? {};
  const sources: MobSource[] = [];
  for (const [mob, drops] of Object.entries(mobs)) {
    const drop = drops.find((candidate) => candidate.item === item);
    if (drop !== undefined) sources.push(drop.variant === true ? { mob, chance: drop.chance, variant: true } : { mob, chance: drop.chance });
  }
  return sources.sort((a, b) => b.chance - a.chance || a.mob.localeCompare(b.mob));
}

/** One mob an item is hunted from, with where it can be found from the bot's position. */
export interface RankedMobSource extends Omit<MobSource, "variant"> {
  /** The mob spawns naturally in some biome of the bot's dimension (false when the dimension is unknown). */
  readonly spawnsInDimension: boolean;
  /** How many of that mob are loaded now and may be hunted (animals inside a protected region are not counted). */
  readonly loaded: number;
}

/**
 * The mobs that drop `item`, best first for a hunt from `dimension`: some loaded nearby, then spawning naturally in
 * this dimension (worldgen biome spawners), then the likelier drop, then by name. `loadedCount` counts a mob's loaded entities.
 */
export function rankedMobSources(item: string, version: string, dimension: string | undefined, loadedCount: (mob: string) => number): readonly RankedMobSource[] {
  return mobSourcesOf(item, version)
    .map(({ mob, chance }) => ({ mob, chance, spawnsInDimension: spawnsIn(mob, dimension, version), loaded: loadedCount(mob) }))
    .sort((a, b) =>
      Number(b.loaded > 0) - Number(a.loaded > 0) ||
      Number(b.spawnsInDimension) - Number(a.spawnsInDimension) ||
      b.chance - a.chance ||
      a.mob.localeCompare(b.mob));
}

/** The living ways of a mob name (`livingWaysOf` in `protected-animals.ts`). */
export type LivingWaysOf = (name: string) => LivingWays;

const ALIVE_WITH_FOOD = "alive: lead_animals or breed_animals with its food, use_on_animals";
const ALIVE_BY_USE = "alive: use_on_animals";

/**
 * "cow is a mob, not an item: alive: lead_animals or breed_animals with its food, use_on_animals; killed it drops beef, leather
 * (get_items beef hunts it)" when `name` is an entity id (what a model asks for when it wants the food a cow gives), else null.
 * The alive clause comes first when the mob can be reached alive (a farm animal: `living`); the drops come from the mob loot
 * tables, in the data's order.
 */
export function mobNotItemAnswer(name: string, entitiesByName: Readonly<Record<string, unknown>>, version: string, living: LivingWaysOf): string | null {
  if (entitiesByName[name] === undefined) return null;
  const drops = [...(mobDropsData(version)?.mobs[name] ?? [])].sort((a, b) => b.chance - a.chance || a.item.localeCompare(b.item));
  const ways = living(name);
  const alive = ways.food ? ALIVE_WITH_FOOD : ways.use ? ALIVE_BY_USE : null;
  const killed = drops.length === 0 ? null : `it drops ${drops.map((drop) => drop.item).join(", ")} (get_items ${drops[0]!.item} hunts it)`;
  if (alive === null) return killed === null ? `${name} is a mob, not an item` : `${name} is a mob, not an item: ${killed}`;
  return `${name} is a mob, not an item: ${alive}${killed === null ? "" : `; killed ${killed}`}`;
}

/** What to tell about an item id the registry does not know: the mob it names and what that drops, else its closest ids ("raw_beef (closest: beef, cooked_beef)"). */
export function unknownItemAnswer(name: string, names: Iterable<string>, entitiesByName: Readonly<Record<string, unknown>>, version: string, living: LivingWaysOf): string {
  return mobNotItemAnswer(name, entitiesByName, version, living) ?? withSimilar(name, names);
}
