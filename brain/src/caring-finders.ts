// Raw caring needs derived from the bot's observed condition.
import { carriesFamily } from "./inventory-room.ts";
import type { OpportunityFacts } from "./opportunities.ts";
import type { BotSnapshot } from "./runtime-client.ts";

export type CaringKind = "tool_wear" | "weapon" | "ranged" | "tools" | "food" | "armour_unworn" | "gear_craftable" | "home" | "bed";
export interface CaringNeed { readonly kind: CaringKind; readonly urgency: number; readonly text: string; readonly basic: boolean }
export interface RangedSources { readonly bow: { readonly item: string; readonly ingredients: readonly string[] } | null; readonly arrow: { readonly item: string; readonly ingredients: readonly string[]; readonly droppedBy: readonly string[] } | null; readonly arrows: number }
/** A bow with fewer arrows than this needs more (estimate). */
export const ARROWS_LOW = 16;
/** Whether the configured stance in this snapshot prefers ranged combat. */
export function prefersRanged(snapshot: BotSnapshot): boolean {
  return snapshot.combatStance?.configured?.prefer_ranged === true;
}
/** The families a melee weapon is carried as. */
export const WEAPON_FAMILIES = ["sword", "axe"] as const;
/** The first tools a player makes by hand (unverified: the break-speed claim for stone and logs has no measurement or Mineflayer line cited). */
export const FIRST_TOOL_FAMILIES = ["pickaxe", "axe"] as const;
/** A tool with this share of its uses left or fewer is nearly worn out. */
const WORN_SHARE = 0.1;
/** ... or with this many uses left or fewer, whatever its tier. */
const WORN_USES = 16;
/** Hunger points of food carried that count as enough for now: a full bar. (unverified: an estimate of a Minecraft day's needs for a working player; the model sees the numbers and decides.) */
const ENOUGH_FOOD_POINTS = 20;
/** Hunger at or under this is starving: sprinting stops at 6 (unverified: the game's sprint rule, no measurement or Mineflayer line cited). */
const STARVING = 6;
/** Hunger at or under this is hungry with little food carried (estimate). */
const HUNGRY = 14;
export interface CaringFacts {
  readonly snapshot: BotSnapshot;
  readonly ownHome: boolean;
  readonly unfinished: boolean;
  readonly smallHouse: OpportunityFacts["smallHouse"];
  readonly carriedBlocks: OpportunityFacts["carriedBlocks"];
  readonly ranged: RangedSources | null;
  readonly prefersRanged?: boolean;
}
export type CaringFinder = (facts: CaringFacts & { readonly basicsFired: boolean }) => readonly CaringNeed[];
/** Hint weights, estimates tuned from runs. */
const URGENCY = { toolWear: 0.6, weaponNight: 0.9, weapon: 0.7, lowArrows: 0.5, tools: 0.5, starving: 1, hungryLowFood: 0.7, lowFood: 0.35, armourUnworn: 0.8, gearCraftable: 0.6, gearCraftableNight: 0.8, homeAfterBasics: 0.45, homeBeforeBasics: 0.3 } as const;

/** The weapon's night terms: night, 3 minutes or less to night, or a hostile in sight (estimates). */
function nightDanger(snapshot: BotSnapshot): boolean {
  const { clock, mobs } = snapshot;
  return clock?.phase === "night" || (clock?.phase === "day" && clock.minutesUntilChange !== null && clock.minutesUntilChange <= 3) || mobs.some((mob) => mob.hostile);
}

/** One need for each tool near its end of life. */
const wornTools: CaringFinder = ({ snapshot }) => snapshot.inventory.flatMap(({ name, durability }) =>
  durability && durability.remaining <= Math.max(WORN_USES, durability.maximum * WORN_SHARE)
    ? [{ kind: "tool_wear", urgency: URGENCY.toolWear, text: `your ${name} has ${durability.remaining} uses left`, basic: false }] : []);

/** The reflex's melee weapon and the danger around it. */
const weapon: CaringFinder = ({ snapshot, prefersRanged }) => {
  if (prefersRanged) return [];
  const { combat, inventory } = snapshot;
  if (combat ? combat.melee !== null : WEAPON_FAMILIES.some((family) => carriesFamily(inventory, family))) return [];
  const bow = combat?.bow && combat.arrows === 0 ? `; your ${combat.bow} has no arrows` : "";
  return [{ kind: "weapon", urgency: nightDanger(snapshot) ? URGENCY.weaponNight : URGENCY.weapon, basic: true, text: `no weapon: your fight reflex fights bare-handed; get_items makes a sword or an axe from what you carry${bow}` }];
};

/** Whether a ranged stance (`preferred`) needs its supplies now: the snapshot has combat and the bow is missing or has fewer than ARROWS_LOW arrows. */
export function rangedNeedFires(snapshot: BotSnapshot, preferred: boolean): boolean {
  const combat = snapshot.combat;
  return preferred && combat !== undefined && (combat.bow === null || combat.arrows < ARROWS_LOW);
}

/** The ranged supplies a stance needs, with sources only when known. */
const ranged: CaringFinder = ({ snapshot, prefersRanged, ranged: sources }) => {
  if (!rangedNeedFires(snapshot, prefersRanged === true) || !snapshot.combat) return [];
  const bow = snapshot.combat.bow ?? null;
  const arrows = snapshot.combat.arrows ?? 0;
  const ingredients = sources?.arrow?.ingredients.length ? ` from ${sources.arrow.ingredients.join(", ")}` : "";
  const drops = sources?.arrow?.droppedBy.length ? `, or dropped by ${sources.arrow.droppedBy.join(", ")}` : "";
  const arrowItem = sources?.arrow ? `get_items ${sources.arrow.item}${sources.arrow.ingredients.length ? ` (from ${sources.arrow.ingredients.join(", ")})` : ""}` : "get more arrows";
  const bowItem = sources?.bow ? `; get_items ${sources.bow.item}${sources.bow.ingredients.length ? ` (from ${sources.bow.ingredients.join(", ")})` : ""}` : "";
  const text = bow === null ? `no bow: your stance prefers ranged${bowItem}; arrows (you carry ${arrows})${ingredients}${drops}` : `your ${bow} has ${arrows} arrows; ${arrowItem}${drops}`;
  return [{ kind: "ranged", urgency: bow === null ? (nightDanger(snapshot) ? URGENCY.weaponNight : URGENCY.weapon) : URGENCY.lowArrows, basic: bow === null, text }];
};

/** Missing first tools, using the runtime's families. */
const tools: CaringFinder = ({ snapshot }) => {
  const missing = FIRST_TOOL_FAMILIES.filter((family) => !carriesFamily(snapshot.inventory, family));
  return missing.length ? [{ kind: "tools", urgency: URGENCY.tools, basic: true, text: `${missing.map((name) => `no ${name}`).join(", ")}: stone and logs break slowly by hand; get_items makes them` }] : [];
};

/** Food carried and animals visible, with the existing opportunity wording. */
const food: CaringFinder = ({ snapshot }) => {
  const points = snapshot.foods.reduce((sum, entry) => sum + entry.points * entry.count, 0);
  if (points >= ENOUGH_FOOD_POINTS) return [];
  const carried = snapshot.foods.length === 0 ? "you carry no food" : `you carry food for ${points} hunger points (${snapshot.foods.map((entry) => `${entry.count} ${entry.name}`).join(", ")})`;
  const starving = snapshot.food <= STARVING ? ": you are starving, food comes before anything else; a new crop takes many minutes to grow, an animal near is quicker" : "";
  const animals = snapshot.mobs.filter((mob) => !mob.hostile).map((mob) => `${mob.count} ${mob.name} ${Math.round(mob.distance)} blocks away`);
  const near = animals.length ? `; animals in sight: ${animals.join(", ")}` : "";
  return [{ kind: "food", urgency: snapshot.food <= STARVING ? URGENCY.starving : snapshot.food <= HUNGRY ? URGENCY.hungryLowFood : URGENCY.lowFood, basic: true, text: `${carried}; your hunger is ${snapshot.food}/20${starving}${near}` }];
};

/** Carried armour for known empty worn slots, or better gear the bot wears less well (the off-hand included; the hand is the weapon's). */
const armour: CaringFinder = ({ snapshot }) => {
  const better = (snapshot.gearBetter ?? []).filter((entry) => entry.slot !== "hand").slice(0, 4);
  if (better.length) return [{ kind: "armour_unworn", urgency: URGENCY.armourUnworn, basic: false, text: `you carry better gear than you wear: ${better.map((entry) => entry.item).join(", ")}: {"skill":"equip","best":true} wears it all` }];
  const pieces = snapshot.armour?.carried.filter((piece) => piece.slot !== undefined && snapshot.armour?.worn.some((worn) => worn.slot === piece.slot && worn.item === null)).slice(0, 4) ?? [];
  if (!pieces.length) return [];
  const slots = [...new Set(pieces.map((piece) => piece.slot))];
  return [{ kind: "armour_unworn", urgency: URGENCY.armourUnworn, basic: false, text: `you carry ${pieces.map((piece) => piece.item).join(", ")} and wear nothing on ${slots.join(", ")}: equip wears them` }];
};

/** Ready-to-craft gear that beats what the bot wears or holds; the hand entry is the weapon need's while that need is found. */
const gearCraftable: CaringFinder = (facts) => {
  const weaponNeeded = weapon(facts).length > 0;
  const items = (facts.snapshot.gearCraftable ?? []).filter((entry) => !(weaponNeeded && entry.slot === "hand"));
  if (!items.length) return [];
  const list = items.map((entry) => (entry.table ? `${entry.item} (needs a crafting table)` : entry.item)).join(", ");
  return [{ kind: "gear_craftable", urgency: nightDanger(facts.snapshot) ? URGENCY.gearCraftableNight : URGENCY.gearCraftable, basic: false, text: `you can craft better gear from what you carry: ${list}; get_items makes them` }];
};

/** Home hints follow the basic needs. */
const home: CaringFinder = (facts) => {
  if (facts.ownHome || facts.unfinished) return [];
  const takes = facts.smallHouse.length ? `; a small house takes ${facts.smallHouse.map((entry) => `${entry.count} ${entry.role}`).join(", ")} blocks` : "";
  const carries = facts.carriedBlocks.length ? `; build can use other blocks per role: you carry ${facts.carriedBlocks.map((entry) => `${entry.count} ${entry.name}`).join(", ")}` : "";
  return [{ kind: "home", urgency: facts.basicsFired ? URGENCY.homeBeforeBasics : URGENCY.homeAfterBasics, basic: false, text: `you have no house of your own yet${takes}${carries}` }];
};

/** Report the known respawn kind without inventing a distance. */
const bed: CaringFinder = (facts) => {
  const { snapshot } = facts;
  if (carriesFamily(snapshot.inventory, "bed") || snapshot.respawn?.kind === "bed") return [];
  const respawn = snapshot.respawn;
  const location = respawn ? `; your respawn point is ${respawn.kind === "world_spawn" ? "world spawn" : "last wake"}${respawn.distance === null ? "" : ` ${respawn.distance} blocks away`}` : "";
  return [{ kind: "bed", urgency: facts.basicsFired ? URGENCY.homeBeforeBasics : URGENCY.homeAfterBasics, basic: false, text: `you carry no bed${location}` }];
};

/** Finders in tie-break order; the two home finders stay last (findCaringNeeds splits on them). */
export const CARING_FINDERS: readonly CaringFinder[] = [wornTools, weapon, ranged, tools, food, armour, gearCraftable, home, bed];

/** Find basic needs before assigning the home needs' urgency. */
export function findCaringNeeds(facts: CaringFacts): CaringNeed[] {
  const basicPass = CARING_FINDERS.slice(0, -2).flatMap((finder) => finder({ ...facts, basicsFired: false }));
  const basicsFired = basicPass.some((need) => need.basic);
  return [...basicPass, ...CARING_FINDERS.slice(-2).flatMap((finder) => finder({ ...facts, basicsFired }))];
}
