// Raw caring needs derived from the bot's observed condition.
import { describePlaces } from "#src/world/sighting-words.js";
import { HOME_SHELTER_FORM, SHELTER_FORM } from "./agent/situation-options.ts";
import { animalsNearby } from "./animals-nearby.ts";
import { sameDimension } from "./bot-data-sql.ts";
import { hereClause, sitesClause, type HomeSite, type Surroundings } from "./building/site-survey.ts";
import { moveInLine, noHouseLine, offerLine, type NormalHouseRead, type OldBed } from "./agent/normal-house-offer.ts";
import { ENOUGH_FOOD_POINTS } from "./engine-settings.ts";
import type { MobSource } from "./gathering/mob-source.ts";
import { nearlyWorn } from "./carried-stack.ts";
import { carried as carriedCount } from "./gathering/stacks.ts";
import { STORAGE_FAMILY, bestTool, carriesFamily } from "./inventory-room.ts";
import { isFoodStack } from "./gathering/food-source.ts";
import { bedNeedFires } from "./bed-recipe.ts";
import { fewerSince, type KnownPen, type PenCensus } from "./memory.ts";
import type { BotSnapshot, ItemCount, Position } from "./runtime-client.ts";
import { cookableFoods } from "./status-snapshot.ts";

export { bedNeedFires };

export type CaringKind = "tool_wear" | "weapon" | "ranged" | "tools" | "food" | "armour_unworn" | "gear_craftable" | "tool_upgrade" | "home" | "home_door" | "home_sign" | "home_grow" | "home_move" | "home_bed" | "bed"| "chest" | "old_home" | "home_light" | "member_need";
export interface CaringNeed { readonly kind: CaringKind; readonly urgency: number; readonly text: string; readonly basic: boolean; readonly item?: string }
/** A member's told need of a family it lacks, that this bot may spare for (`memberNeedsFor`, care.ts). */
export interface MemberNeed { readonly member: string; readonly kind: CaringKind; readonly family: string }
export interface RangedSources { readonly bow: { readonly item: string; readonly ingredients: readonly string[] } | null; readonly arrow: { readonly item: string; readonly ingredients: readonly string[]; readonly droppedBy: readonly string[] } | null; readonly arrows: number }
/** One mob-sourced ingredient of a bed's recipe: its count, the first source (`from`) and the first source the bot can hunt now (`hunt`, or null). */
export interface BedMobSource { readonly item: string; readonly count: number; readonly from: MobSource; readonly hunt: MobSource | null }
/** A bed's recipe: the item, its ingredients (the planner's edge) and the mob sources of the ingredients that drop from mobs. */
export interface BedSources { readonly item: string; readonly ingredients: readonly ItemCount[]; readonly mobs: readonly BedMobSource[] }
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
/** Hunger at or under this is starving: sprinting stops at 6 (unverified: the game's sprint rule, no measurement or Mineflayer line cited). */
const STARVING = 6;
/** Hunger at or under this is hungry with little food carried (estimate). */
const HUNGRY = 14;
/** A chest's craft answer: ready from what is carried, the materials it lacks, or `other` (no plan, or not known). */
export type CraftOffer = { readonly status: "ready" } | { readonly status: "missing_materials"; readonly missing: readonly ItemCount[] } | { readonly status: "other" };
/** The chest need's fact: the item a chest is made of, the chests inside the home box, the craft answer, and `shared`: a shared warehouse is usable too. */
export interface ChestFacts { readonly item: string; readonly homeChests: number; readonly craft: CraftOffer; readonly shared?: true }
/**
 * The light of the home as its last read left it (`AgentMemory.homeLight`): the points of the room and, once the room is
 * covered, of the home's area that no light reaches and that have a place for a light block (`areaUncovered` null: not
 * read yet), the light block (`light.block`) carried (null: none) and, for the zone that needs it, the craft clause the
 * reader worked out (spec D5, without its leading `; `).
 */
export interface HomeLightFacts {
  readonly interiorUncovered: number;
  readonly areaUncovered: number | null;
  /** The home's land holds a village row: the area is the bot's part of the village's ground. */
  readonly village?: boolean;
  readonly block: { readonly name: string; readonly count: number } | null;
  readonly lightBlock: string;
  readonly craft: string;
}
/**
 * The small home a bot with no house of its own would start (a starter template): its full blocks, the carried ones it may
 * use, and the site its step builds at (null: where the bot stands). Absent or null: the no-house hint names no step.
 */
export interface StarterFacts { readonly template: string; readonly blocks: number; readonly carried: number; readonly at: Position | null; readonly dig?: SiteDig | null }
/**
 * What a build at the bot's own ground digs first (`siteDig`): the blocks dug, over how many layers, and whether liquid
 * there is filled first. Read at the bot's position, as the home line's step builds where it stands.
 */
export interface SiteDig { readonly blocks: number; readonly layers: number; readonly liquid: boolean }
/**
 * The bot's own small home (its record is a starter): the door and the sign it still needs, each as the item to get (null:
 * nothing to get). The step builds at the home's door (`at`; null: where the bot stands).
 */
export interface SmallHomeFacts {
  readonly template: string; readonly at: Position | null; readonly door: string | null; readonly sign: string | null;
  /** The blocks still missing to shut its doorway tonight (0: enough carried); null or absent: the door line says nothing of tonight. */
  readonly tonightShort?: number | null;
  /** A wall or roof cell open tonight, with the build that fills it (`breachWords`): the shut-in is not offered. */
  readonly openWall?: string;
  /** A shut-in of it failed earlier tonight (`FailedSteps.homeShutInFailed`). */
  readonly shutInFailed?: boolean;
  /** The bag less what trades are owed, from which a part is hung; absent: the whole bag. */
  readonly free?: BotSnapshot["inventory"];
}
export interface CaringFacts {
  readonly snapshot: BotSnapshot;
  readonly ownHome: boolean;
  readonly unfinished: boolean;
  /** The small home a bot with no house would start (absent or null: the no-house hint has no step). */
  readonly starter?: StarterFacts | null;
  /** The step that finishes its own small home standing half built; with it the no-house hint offers no new one. */
  readonly halfBuiltStep?: string | null;
  /** The bot's own small home, when its record is a starter (absent or null: no door or sign hint). */
  readonly smallHome?: SmallHomeFacts | null;
  readonly ranged: RangedSources | null;
  readonly prefersRanged?: boolean;
  readonly foodReserve?: number;
  /** The bed's recipe facts (null or absent: the bed need keeps its old text). */
  readonly bed?: BedSources | null;
  /** The best known house sites, best first (the survey; absent or empty: the home hint names none). */
  readonly homeSites?: readonly HomeSite[];
  /** Why no ready `build` step is offered where the bot stands, near another's land (absent or empty: it is); only with no known site. */
  readonly noHouseHere?: string;
  /** The room the bot's own chunk gives to grow on (absent or null: the home hint names no here). */
  readonly homeHere?: Surroundings | null;
  /** The chest need's fact (null or absent: no need). */
  readonly chest?: ChestFacts | null;
  /** The home's light read (null or absent: no home or no read yet, no need). */
  readonly homeLight?: HomeLightFacts | null;
  /** A moved home still leaves land of the old house (`oldLand`): the old house's need (absent or false: none). */
  readonly oldLandLeft?: boolean;
  /** What the chests known on that land held when last opened, per item (absent or empty: nothing known to be there). */
  readonly oldThings?: readonly ItemCount[];
  /** The home is a claimed house: one with no plan, which may have nowhere to put a load. */
  readonly claimedHome?: boolean;
  /** The normal house offer of a small home with its door and sign (null or absent: no offer line; spec D4). */
  readonly normalHouse?: NormalHouseRead | null;
  /** The finished house of her own to move into (null or absent: no move-in line; spec D4). */
  readonly moveIn?: { readonly kind: string; readonly at: Position } | null;
  /** Her respawn point is still the bed in the small home she moved out of (null or absent: no line; spec D4). */
  readonly oldBed?: OldBed | null;
  /** The members' told needs this bot may spare for (absent or empty: no care offer). */
  readonly memberNeeds?: readonly MemberNeed[];
  /** The bag less what trades are owed: what a care offer may spare (absent: the whole bag). */
  readonly spareInventory?: BotSnapshot["inventory"];
}
export type CaringFinder = (facts: CaringFacts) => readonly CaringNeed[];
/** Hint weights, estimates tuned from runs. */
/** A need is shown when its weighted urgency reaches this (`caring.ts`); the neutral weight is 1. */
export const CARING_SHOW_AT = 0.4;
/** The urgencies of the home's light needs, for the light block's kept need (`AgentMemory.lightBlockKept`). */
export const HOME_LIGHT_URGENCY = { inside: 0.55 /* estimate: below the bed and the chest, above the area */, area: 0.45 /* estimate: just over the show threshold at the neutral weight */ } as const;
/** The home's light need's urgency from its uncovered point counts: the room's first, the area's only with none in the room; 0 when neither. */
export function homeLightUrgency(interiorUncovered: number, areaUncovered: number): number {
  if (interiorUncovered > 0) return HOME_LIGHT_URGENCY.inside;
  return areaUncovered > 0 ? HOME_LIGHT_URGENCY.area : 0;
}
const URGENCY = { toolWear: 0.6, weaponNight: 1, rangedNight: 0.9, noWeapon: 0.77 /* estimate: a bot with no weapon by day, over the home, its door and the bed, under unworn armour (spec 2026-12-24-small-homes D5) */, bowBesideBlade: 0.7, lowArrows: 0.5, tools: 0.5, starving: 1, hungryLowFood: 0.7, lowFood: 0.35, armourUnworn: 0.8, gearCraftable: 0.6, gearCraftableNight: 0.8, toolUpgrade: 0.55, home: 0.75, homeDoor: 0.75, homeSign: 0.65, homeGrow: 0.45 /* estimate: over the show line, under weapon and armour (spec D4) */, homeMove: 0.45, homeBed: 0.45 /* estimate, spec D4: as moving in */, chest: 0.7 /* estimate: a home without storage, under the bed */, oldHome: 0.7 /* spec 2026-12-23-collab-s2b-needs D8 */, homeLightInside: HOME_LIGHT_URGENCY.inside, homeLightArea: HOME_LIGHT_URGENCY.area, memberNeed: 0.45 /* estimate: just over the show line at the neutral weight; a carefree persona's weight keeps it under */, upgradeBeforeHome: 0.3, toolUpgradeBeforeHome: CARING_SHOW_AT } as const;
/** The armour slots of the status contract (`ARMOUR_SLOT_NAMES`, `src/actions/view-status/armour-next.ts`; the `armourNext` enum of `status-schema.ts`). */
const ARMOUR_SLOTS: readonly string[] = ["head", "torso", "legs", "feet"];

/** The weapon's night terms: night, 3 minutes or less to night, or a hostile in sight (estimates). */
function nightDanger(snapshot: BotSnapshot): boolean {
  const { clock, mobs } = snapshot;
  return clock?.phase === "night" || (clock?.phase === "day" && clock.minutesUntilChange !== null && clock.minutesUntilChange <= 3) || mobs.some((mob) => mob.hostile);
}

/** One need for each tool near its end of life. */
const wornTools: CaringFinder = ({ snapshot }) => snapshot.inventory.flatMap((stack) => {
  const { name, durability } = stack;
  return durability && nearlyWorn(stack)
    ? [{ kind: "tool_wear", urgency: URGENCY.toolWear, text: `your ${name} has ${durability.remaining} uses left`, basic: false }] : [];
});

/** Whether it has a melee weapon to fight with: the combat read's, else a carried sword or axe. */
function hasMelee({ combat, inventory }: BotSnapshot): boolean {
  return combat ? combat.melee !== null : WEAPON_FAMILIES.some((family) => carriesFamily(inventory, family));
}

/** Gear names for a hint, a crafting table noted on each that needs one. */
function gearList(items: readonly { readonly item: string; readonly table: boolean }[]): string {
  return items.map((entry) => (entry.table ? `${entry.item} (needs a crafting table)` : entry.item)).join(", ");
}

/** The word a `craft_item` hint uses for the pieces it names: one piece is `it`; two or more share one material, so the step makes `one` of them. */
const makesWord = (items: readonly unknown[]): string => (items.length === 1 ? "it" : "one");

/** The reflex's melee weapon and the danger around it. */
const weapon: CaringFinder = ({ snapshot, prefersRanged }) => {
  if (prefersRanged || hasMelee(snapshot)) return [];
  const { combat } = snapshot;
  const bow = combat?.bow && combat.arrows === 0 ? `; your ${combat.bow} has no arrows` : "";
  return [{ kind: "weapon", urgency: nightDanger(snapshot) ? URGENCY.weaponNight : URGENCY.noWeapon, basic: true, text: `no weapon: your fight reflex fights bare-handed; craft_item makes a sword or an axe from what you carry, get_items fetches what is short${bow}` }];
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
  // The sources do not say whether the bag holds the materials: both steps are named, in the form of the weapon hint (Task 5b).
  const arrowItem = sources?.arrow ? `craft_item makes ${sources.arrow.item} from what you carry, get_items fetches what is short${sources.arrow.ingredients.length ? ` (from ${sources.arrow.ingredients.join(", ")})` : ""}` : "get more arrows";
  const bowItem = sources?.bow ? `; craft_item makes ${sources.bow.item} from what you carry, get_items fetches what is short${sources.bow.ingredients.length ? ` (from ${sources.bow.ingredients.join(", ")})` : ""}` : "";
  const text = bow === null ? `no bow: your stance prefers ranged${bowItem}; arrows (you carry ${arrows})${ingredients}${drops}` : `your ${bow} has ${arrows} arrows; ${arrowItem}${drops}`;
  const bowless = nightDanger(snapshot) ? URGENCY.rangedNight : hasMelee(snapshot) ? URGENCY.bowBesideBlade : URGENCY.noWeapon;
  return [{ kind: "ranged", urgency: bow === null ? bowless : URGENCY.lowArrows, basic: bow === null, text }];
};

/** Missing first tools, using the runtime's families. */
const tools: CaringFinder = ({ snapshot, ownHome }) => {
  if (!ownHome) return [];
  const missing = FIRST_TOOL_FAMILIES.filter((family) => !carriesFamily(snapshot.inventory, family));
  return missing.length ? [{ kind: "tools", urgency: URGENCY.tools, basic: true, text: `${missing.map((name) => `no ${name}`).join(", ")}: stone and logs break slowly by hand; craft_item makes a missing tool from what you carry, get_items fetches what is short` }] : [];
};

/** What carried raw food cooks into, and when the hunger reflex eats it raw (the survival policy's rule); no words when none is carried. */
function rawFoodWords(snapshot: BotSnapshot): string[] {
  const { shown, more } = cookableFoods(snapshot.foods);
  if (shown.length === 0) return [];
  const list = shown.map((entry) => `${entry.count} ${entry.name} (${entry.cooksInto.name} ${entry.cooksInto.points} each)`).join(", ");
  const cooking = `raw food: ${list}${more > 0 ? `, and ${more} more` : ""}; get_items cooks what you carry`;
  const rule = snapshot.rawFood;
  if (rule === undefined) return [cooking];
  if (rule.allow === "never") return [cooking, "the hunger reflex never eats raw food"];
  if (rule.allow === "always") return [cooking, "the hunger reflex eats raw food like any other"];
  return [cooking, `the hunger reflex eats raw food at hunger ${rule.hungerAtMost} or less, or below ${rule.healthBelow} health while hunger is under ${rule.regenerationHunger}`];
}

/** Food carried and animals visible, with the existing opportunity wording. */
const food: CaringFinder = ({ snapshot, foodReserve = ENOUGH_FOOD_POINTS }) => {
  const points = snapshot.foods.reduce((sum, entry) => sum + entry.points * entry.count, 0);
  if (points >= foodReserve) return [];
  const carried = snapshot.foods.length === 0 ? "you carry no food" : `you carry food for ${points} of the ${foodReserve} hunger you keep (${snapshot.foods.map((entry) => `${entry.count} ${entry.name}`).join(", ")})`;
  const starving = snapshot.food <= STARVING ? ": you are starving, food comes before anything else; a new crop takes many minutes to grow, an animal near is quicker" : "";
  const animals = animalsNearby(snapshot.mobs);
  const near = animals.length ? `; animals in sight: ${animals.join(", ")}` : "";
  const words = [carried, ...rawFoodWords(snapshot)].join("; ");
  return [{ kind: "food", urgency: snapshot.food <= STARVING ? URGENCY.starving : snapshot.food <= HUNGRY ? URGENCY.hungryLowFood : URGENCY.lowFood, basic: true, text: `${words}; your hunger is ${snapshot.food}/20${starving}${near}` }];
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

/** The first armour piece an empty slot makes once its carried raw inputs are smelted: its `smelt` lists them, none is short, and no craftable gear names its slot. Null from an older runtime or otherwise. */
export function smeltedPiece(snapshot: BotSnapshot): { readonly item: string; readonly table: boolean; readonly smelt: readonly ItemCount[] } | null {
  const piece = snapshot.armourNext?.[0];
  if (!piece || piece.missing.length > 0 || !piece.smelt?.length) return null;
  if ((snapshot.gearCraftable ?? []).some((entry) => entry.slot === piece.slot)) return null;
  return { item: piece.item, table: piece.table, smelt: piece.smelt };
}

/** Whether the gear it can craft, now or once smelted, has an armour piece. */
export const craftsArmour = (snapshot: BotSnapshot): boolean => smeltedPiece(snapshot) !== null || (snapshot.gearCraftable ?? []).some((entry) => ARMOUR_SLOTS.includes(entry.slot));

/** Ready-to-craft gear that beats what the bot wears or holds, and the first armour piece once smelted; the hand entry is the weapon need's while that need is found. Before a home an armour piece shows (spec armour-and-flight D2); other gear stays at 0.3. */
const gearCraftable: CaringFinder = (facts) => {
  const weaponNeeded = weapon(facts).length > 0;
  const items = (facts.snapshot.gearCraftable ?? []).filter((entry) => !(weaponNeeded && entry.slot === "hand"));
  const piece = smeltedPiece(facts.snapshot);
  if (!items.length && piece === null) return [];
  const list = gearList(items);
  const beforeHome = craftsArmour(facts.snapshot) ? CARING_SHOW_AT : URGENCY.upgradeBeforeHome;
  const urgency = !facts.ownHome ? beforeHome : nightDanger(facts.snapshot) ? URGENCY.gearCraftableNight : URGENCY.gearCraftable;
  if (piece === null) return [{ kind: "gear_craftable", urgency, basic: false, text: `you can craft better gear from what you carry: ${list}; craft_item makes ${makesWord(items)}` }];
  const carried = piece.smelt.map(({ item, count }) => `${count} ${item}`).join(" and ");
  const made = `${piece.item}${piece.table ? " (needs a crafting table)" : ""}`;
  const smelted = `your ${carried} are smelted: ${made}`;
  const text = items.length === 0
    ? `you can craft better gear once ${smelted}; get_items smelts and makes it`
    : `you can craft better gear from what you carry: ${list}; craft_item makes ${makesWord(items)}. get_items smelts ${carried} for ${made}`;
  return [{ kind: "gear_craftable", urgency, basic: false, text }];
};

/** The build step of a small home: its template, at the site's door when one is known (`at`), else where the bot stands. */
export function starterStep(template: string, at: Position | null): string {
  return JSON.stringify({ skill: "build", template, own: true, ...(at === null ? {} : { x: at.x, y: at.y, z: at.z }) });
}

/** The small home's offer: with its full blocks carried, that and the step that builds it; short, the count, the fetch, then the step. */
function starterClause({ template, at, blocks, carried, dig }: NonNullable<CaringFacts["starter"]>): string {
  const step = starterStep(template, at);
  const offer = carried >= blocks
    ? `, and you carry the ${blocks} full blocks a small home takes (${carried} usable): ${step} builds it, for safe nights on land of your own`
    : `: a small home takes ${blocks} full blocks of any kind, you carry ${carried}: fetch ${blocks - carried} more (soil or stone), then ${step}`;
  return `${offer}${digClause(dig)}`;
}

/** What the build digs first, said after the offer when there is any (`SiteDig`); none for no dig, or none to dig. */
function digClause(dig: SiteDig | null | undefined): string {
  if (dig === undefined || dig === null || dig.blocks <= 0) return "";
  return `; with no x y z it is built where you stand: ${dig.blocks} blocks are dug first over ${dig.layers} layers${dig.liquid ? ", and liquid there is filled first" : ""}`;
}

/**
 * The no-house hint (spec 2026-12-24-small-homes D2): with no own house, finished or not, the small home's offer
 * (`starterClause`). A small home already half built names only the step that finishes it. The head stays as it always
 * was. A survey's best sites and the room around the bot follow.
 */
const home: CaringFinder = (facts) => {
  if (facts.ownHome) return [];
  const sites = facts.homeSites ?? [];
  const starter = facts.starter;
  // With no known site the ready step would build where the bot stands: near another's land the hint says why it is not offered (`noHouseHere`).
  const ready = starter !== undefined && starter !== null && starter.carried >= starter.blocks;
  const offer = facts.halfBuiltStep ? `: your small home is half built, finish it with ${facts.halfBuiltStep}`
    : starter === undefined || starter === null ? ""
      : ready && sites[0] === undefined && facts.noHouseHere ? facts.noHouseHere : starterClause(starter);
  return [{ kind: "home", urgency: URGENCY.home, basic: false, text: `you have no house of your own yet${offer}${sitesClause(sites, facts.snapshot.position)}${hereClause(facts.homeHere ?? null)}` }];
};

/** How a small home gets a part: hung from what the bot carries, else fetched first. */
function partStep({ snapshot }: CaringFacts, item: string, home: SmallHomeFacts): string {
  const step = starterStep(home.template, home.at);
  return carriedCount(home.free ?? snapshot.inventory, item) > 0 ? `you carry ${item}, hang it with ${step}` : `craft_item makes one ${item} from what you carry, get_items fetches what is short, then ${step}`;
}

/**
 * How the door line ends at night for a close small home: the shut-in step (with the plain dig when that step failed
 * tonight), or the blocks it still lacks (spec D2a).
 */
function tonightClause({ tonightShort: short, openWall, shutInFailed }: SmallHomeFacts): string {
  if (openWall !== undefined) return `; tonight ${openWall}`;
  if (short === null || short === undefined) return "";
  if (short > 0) return `; tonight you need ${short} more ${short === 1 ? "block" : "blocks"} to close it`;
  return `; tonight ${HOME_SHELTER_FORM} closes it${shutInFailed === true ? ` (it failed earlier tonight: ${SHELTER_FORM} digs in instead)` : ""}`;
}

/** A small home with no door hung: the door (the one the bot can have), then the step (spec D2). */
const homeDoor: CaringFinder = (facts) => {
  const { smallHome } = facts;
  if (!smallHome || smallHome.door === null) return [];
  return [{ kind: "home_door", urgency: URGENCY.homeDoor, basic: false, text: `your small home has no door: ${partStep(facts, smallHome.door, smallHome)}${tonightClause(smallHome)}` }];
};

/** A small home with its door hung and no sign: the sign, then the step; nobody else knows the home is hers without one (spec D2). */
const homeSign: CaringFinder = (facts) => {
  const { smallHome } = facts;
  if (!smallHome || smallHome.door !== null || smallHome.sign === null) return [];
  return [{ kind: "home_sign", urgency: URGENCY.homeSign, basic: false, text: `your small home has no sign, so nobody else knows it is yours: ${partStep(facts, smallHome.sign, smallHome)}` }];
};

/** A small home's normal house: the houses it can build beside its land, or the best one's missing items (spec D4). */
const homeGrow: CaringFinder = (facts) => {
  const read = facts.normalHouse;
  if (!read) return [];
  const text = read.qualifying.length > 0 ? offerLine(read.qualifying, read.beside) : read.best ? noHouseLine(read.best) : null;
  return text === null ? [] : [{ kind: "home_grow", urgency: URGENCY.homeGrow, basic: false, text }];
};

/** A finished house of her own: the move-in line, with the step that makes it her home (spec D4). */
const homeMove: CaringFinder = (facts) => {
  const move = facts.moveIn;
  return move ? [{ kind: "home_move", urgency: URGENCY.homeMove, basic: false, text: moveInLine(move.kind, move.at) }] : [];
};

/** The bed left in the small home after the move: where she still respawns, and the steps that move the point (spec D4). */
const homeBed: CaringFinder = (facts) => {
  const old = facts.oldBed;
  if (!old) return [];
  const sleep = '{"skill":"sleep","home":true}';
  const fetch = old.item === null ? "get a bed of any colour with craft_item from what you carry, or get_items for what is short" : `craft_item makes one ${old.item} from what you carry, get_items fetches what is short (${JSON.stringify({ skill: "get_items", items: [{ item: old.item, count: 1 }] })})`;
  const step = old.carried ? `you carry a bed, ${sleep}` : `${fetch}, then ${sleep}`;
  return [{ kind: "home_bed", urgency: URGENCY.homeBed, basic: false, text: `your bed is still in your small home at ${old.at.x} ${old.at.y} ${old.at.z}, so you still respawn there: ${step}` }];
};

/** One mob-sourced ingredient's clause: what is carried, what is loaded or was seen, and the hunt when it is worth it. */
function bedMobClause({ item, count, from, hunt }: BedMobSource, carried: number): string {
  if (carried >= count) return `you carry the ${count} ${item}`;
  const status = (from.loaded ?? 0) > 0 ? `${from.loaded} loaded` : from.sightings?.length ? describePlaces(from.mob, from.sightings) : "none loaded";
  const need = carried > 0 ? `${count - carried} more ${item}` : `${count} ${item}`;
  // A refused hunt's walk (hunt-walk.ts) goes to no cave place: only a loaded animal or a surface place is worth recommending.
  const huntable = hunt !== null && ((hunt.loaded ?? 0) > 0 || (hunt.sightings ?? []).some((place) => place.caveDepth === undefined));
  const recommend = huntable ? `; hunting ${hunt.mob} for the ${need} is strongly recommended` : "";
  return `${item} from ${from.mob}: ${status}${recommend}`;
}

/** Report the known respawn kind without inventing a distance; with the bed's recipe facts, what a bed takes and where its wool comes from. */
const bed: CaringFinder = (facts) => {
  const { snapshot } = facts;
  if (!bedNeedFires(snapshot)) return [];
  const respawn = snapshot.respawn;
  const location = respawn ? `; your respawn point is ${respawn.kind === "world_spawn" ? "world spawn" : "where you last respawned"}${respawn.distance === null ? "" : ` ${respawn.distance} blocks away`}` : "";
  const recipe = facts.bed ? `; a ${facts.bed.item} takes ${facts.bed.ingredients.map(({ item, count }) => `${count} ${item}`).join(", ")}` : "";
  const mobs = facts.bed ? facts.bed.mobs.map((source) => `; ${bedMobClause(source, carriedCount(snapshot.inventory, source.item))}`).join("") : "";
  return [{ kind: "bed", urgency: URGENCY.home, basic: false, text: `you carry no bed${location}${recipe}${mobs}` }];
};

/** The chest need's craft words: what it takes from what is carried, the materials it lacks, or that no way is known now. */
function chestCraftWords(item: string, craft: CraftOffer): string {
  if (craft.status === "ready") return `craft_item makes one ${item} from what you carry, get_items fetches what is short`;
  if (craft.status === "missing_materials" && craft.missing.length > 0) return `one ${item} takes ${craft.missing.map((entry) => `${entry.count} ${entry.item}`).join(", ")}`;
  return "you cannot make one now";
}

/** A home without a chest, and no storage container carried: the bot can keep what it cannot carry in a chest of its home. */
const chest: CaringFinder = ({ ownHome, chest: fact, snapshot }) => {
  if (!ownHome || !fact || fact.homeChests > 0 || carriesFamily(snapshot.inventory, STORAGE_FAMILY)) return [];
  // With a shared warehouse usable a step with no place named may go there: home is named.
  return [{ kind: "chest", urgency: URGENCY.chest, basic: false, text: `you have no chest at home: what you cannot carry gets buried; a chest keeps it with store_items${fact.shared ? ' ("to":"home")' : ""}; ${chestCraftWords(fact.item, fact.craft)}` }];
};

/** How many kinds of the old chests' things the need names: the hint's length stays bounded. */
const OLD_THINGS_NAMED = 3;

/** The old house's words: its things by name, the most first, when a chest there is known to hold some. */
function oldHomeWords(things: readonly ItemCount[]): string {
  if (things.length === 0) return "your old house's land is still yours: move_things brings home anything in chests there, then gives the land up";
  const named = [...things].sort((a, b) => b.count - a.count).slice(0, OLD_THINGS_NAMED).map(({ count, item }) => `${count} ${item}`).join(", ");
  return `${named}${things.length > OLD_THINGS_NAMED ? " and more" : ""} of yours are still in the chests of your old house: move_things carries a load home`;
}

/** Added at a claimed home: whether it takes a load is read from the world, by `move_things` (`homeLack`), never here. */
const CLAIMED_HOME_WORDS = "; move_things says what to do if your claimed house cannot take a load";

/** A moved home whose old house's land is not given up yet. */
const oldHome: CaringFinder = ({ oldLandLeft, oldThings = [], claimedHome }) => (oldLandLeft === true
  ? [{ kind: "old_home", urgency: URGENCY.oldHome, basic: false, text: `${oldHomeWords(oldThings)}${claimedHome === true ? CLAIMED_HOME_WORDS : ""}` }]
  : []);

/** What the light line offers: the step with the carried light block, or the craft clause when none is carried. The model is never told a spacing. */
function lightOffer(zone: "interior" | "area", { block, craft }: HomeLightFacts): string {
  return block === null ? craft : `{"skill":"light_zone","zone":"${zone}"} places your ${block.name} (you carry ${block.count})`;
}

/** A home with points of its room (else of its area) that no light reaches: one line offering the light step; points with no place for a light block fire nothing. */
const homeLight: CaringFinder = ({ homeLight: light }) => {
  if (!light) return [];
  if (light.interiorUncovered > 0) {
    return [{ kind: "home_light", urgency: URGENCY.homeLightInside, basic: false, text: `your home has no light inside: monsters can spawn in it in the dark; ${lightOffer("interior", light)}` }];
  }
  const area = light.areaUncovered ?? 0;
  if (area <= 0) return [];
  const where = light.village === true ? "your part of the village's ground" : "your home's area";
  return [{ kind: "home_light", urgency: URGENCY.homeLightArea, basic: false, text: `${area} spots of ${where} have no light near them: monsters can spawn there in the dark; ${lightOffer("area", light)}` }];
};

/** Suggest the runtime's next tool tier: after a home, or before it when the carried items make it with no table. */
const toolUpgrade: CaringFinder = ({ snapshot, ownHome }) => {
  const upgrade = snapshot.toolUpgrade;
  if (!upgrade) return [];
  // Without a home, only an upgrade the bot can craft from what it carries, with no table, is worth a hint.
  const readyNow = upgrade.ready === true;
  if (!ownHome && !(readyNow && upgrade.table !== true)) return [];
  const next = `a ${upgrade.next} (from ${upgrade.ingredients.join(", ")})`;
  const tierText = upgrade.tier === "lags" ? `your ${upgrade.item} lags your other tools: ${next} would be better`
    : upgrade.tier === "same" && upgrade.harvestGain > 0 ? `your tools share a tier: ${next} harvests ${upgrade.harvestGain} more kinds of blocks than your ${upgrade.item}`
    : `${next} would improve your ${upgrade.item}`;
  // `ready` does not count the table: with a table needed and none carried or near, the step makes the table first, from spare wood, or fetches it.
  const ready = readyNow ? `; ready from what you carry: craft_item ${upgrade.next} makes it${upgrade.table === true ? " (needs a crafting table: with none near and no spare wood, get_items crafting_table first)" : ""}` : "";
  const missing = !readyNow && upgrade.missing?.length ? `; missing: ${upgrade.missing.map((entry) => `${entry.count} ${entry.item}`).join(", ")}` : "";
  const urgency = ownHome ? URGENCY.toolUpgrade : URGENCY.toolUpgradeBeforeHome;
  return [{ kind: "tool_upgrade", urgency, basic: false, item: upgrade.next, text: `${tierText}${ready}${missing}` }];
};

/** The pen line's kinds named at most; the rest are counted (`, <j> more kinds`). */
const PEN_KINDS_SHOWN = 4;
/** The several-pens line shows this many pens' parts, the nearest first; the rest are counted (`| <m> more pens`). */
const PEN_PARTS_SHOWN = 3;
/** The kinds one part of the several-pens line names (the head names the sum of all). */
const PART_KINDS_SHOWN = 2;

/** The kinds inside, most animals first (name for a tie), with their adults and young; `more` counts the kinds past the `limit` shown. */
function penKindWords(animals: PenCensus["animals"], limit: number): { readonly shown: string; readonly more: number } {
  const kinds = animals.filter((kind) => kind.adults + kind.young > 0)
    .sort((a, b) => (b.adults + b.young) - (a.adults + a.young) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const words = kinds.slice(0, limit).map((kind) => `${kind.adults} ${kind.name}${kind.young > 0 ? ` (${kind.young} young)` : ""}`);
  return { shown: words.join(", "), more: kinds.length - limit };
}

/** The pen as the line names it: `your cow pen` for a pen of one kind, `your pen` for any kind (`own` false: without `your`, for a part). */
const penSubject = (pen: KnownPen, own: boolean): string => `${own ? "your " : ""}${pen.animal === undefined ? "" : `${pen.animal} `}pen`;

/** The pen's horizontal distance from the bot, infinite for a pen of another dimension (the gate's distance is not a walk from here). */
const penDistance = (pen: KnownPen, position: Position, dimension: string): number =>
  (sameDimension(pen.dimension, dimension) ? Math.hypot(pen.gate.x - position.x, pen.gate.z - position.z) : Infinity);

/** Where the pen is: its distance from the bot, or, in another dimension, the dimension with no distance. */
const penWhere = (pen: KnownPen, subject: string, position: Position, dimension: string): string =>
  (sameDimension(pen.dimension, dimension) ? `${subject} ${Math.round(penDistance(pen, position, dimension))} blocks away` : `${subject} is in ${pen.dimension}`);

/** What the last census says of the pen: its animals (at most `kindLimit` kinds), the minutes since its last whole read, and the clauses for fewer animals, an open gate, gates missing and fences gone. */
function penReading(pen: KnownPen, now: number, kindLimit: number): string {
  const census = pen.census;
  if (census === undefined) return "not seen yet";
  const minutes = Math.max(0, Math.round((now - Date.parse(census.seenAt)) / 60_000));
  const { shown, more } = penKindWords(census.animals, kindLimit);
  const stamp = shown === "" ? `empty, ${minutes} min ago` : `${shown}${more > 0 ? `, ${more} more kinds` : ""}; ${minutes} min ago`;
  const fewer = fewerSince(pen).map((kind) => `; ${kind.fewer} fewer ${kind.name}`).join("");
  const gate = census.gateOpen === true ? "; gate open" : "";
  const gates = census.gateMissing > 0 ? `; ${census.gateMissing} gates missing` : "";
  const fences = census.gone > 0 ? `; ${census.gone} fences gone` : "";
  return `${stamp}${fewer}${gate}${gates}${fences}`;
}

/**
 * One pen's census as one hint line (plan 2026-12-14-animal-farm-herd e4): its distance from the bot, its animals, the
 * minutes since its last whole read, and the clauses for fewer animals, an open gate, gates missing and fences gone.
 * In another dimension the head names the pen's dimension, with no distance. A pen of one kind says so (`your cow pen`).
 */
function penLine(pen: KnownPen, position: Position, now: number, dimension: string): string {
  return `${penWhere(pen, penSubject(pen, true), position, dimension)}: ${penReading(pen, now, PEN_KINDS_SHOWN)}`;
}

/** The head of the several-pens line: how many pens, and the kinds summed over every pen with a census. */
function pensHead(pens: readonly KnownPen[]): string {
  const seen = pens.flatMap((pen) => pen.census?.animals ?? []);
  const sums = new Map<string, { name: string; adults: number; young: number }>();
  for (const kind of seen) {
    const sum = sums.get(kind.name) ?? { name: kind.name, adults: 0, young: 0 };
    sums.set(kind.name, { ...sum, adults: sum.adults + kind.adults, young: sum.young + kind.young });
  }
  const { shown, more } = penKindWords([...sums.values()], PEN_KINDS_SHOWN);
  // A pen not seen yet is no pen known to be empty: "hold nothing" only when every pen was seen, no clause when none was.
  const unseen = pens.filter((pen) => pen.census === undefined).length;
  const holds = unseen === pens.length || (shown === "" && unseen > 0) ? "" : shown === "" ? " hold nothing" : ` hold ${shown}${more > 0 ? `, ${more} more kinds` : ""}`;
  return `your ${pens.length} pens${holds}`;
}

/**
 * The census of every pen as one hint line (plan 2026-12-21-several-pens D2): one pen gives {@link penLine}; two or more give
 * `your <n> pens hold <the kinds of all>: <part> | <part> | <part>[ | <m> more pens]`, the parts nearest first (a pen of
 * another dimension last), each as the pen's own line without `your` and with at most two kinds, a pen being built as
 * `being built`. Null with no pen.
 */
export function pensLine(pens: readonly KnownPen[], position: Position, now: number, dimension: string): string | null {
  const [only, ...others] = pens;
  if (only === undefined) return null;
  if (others.length === 0) return penLine(only, position, now, dimension);
  const nearestFirst = [...pens].sort((a, b) => penDistance(a, position, dimension) - penDistance(b, position, dimension));
  const parts = nearestFirst.slice(0, PEN_PARTS_SHOWN).map((pen) => {
    const where = penWhere(pen, penSubject(pen, false), position, dimension);
    return `${where}: ${pen.state === "building" ? "being built" : penReading(pen, now, PART_KINDS_SHOWN)}`;
  });
  const unshown = pens.length - PEN_PARTS_SHOWN;
  return `${pensHead(pens)}: ${parts.join(" | ")}${unshown > 0 ? ` | ${unshown} more pen${unshown === 1 ? "" : "s"}` : ""}`;
}

/** A `home_*` kind (`home_bed` among them) is no care offer: the member's house is not an item to bring. */
export const isHomeKind = (kind: CaringKind): boolean => kind.startsWith("home");

/**
 * The item this bot can spare for a member's lack, from its free stacks (`spareInventory`): never the best of its family
 * (the one it keeps, `bestTool`), unless only that stack is carried in two or more. Food: a food whose points keep the rest of
 * the free food at or above the reserve; an avoided food is no spare. Null with none.
 */
function spareItem(stacks: BotSnapshot["inventory"], foods: BotSnapshot["foods"], kind: CaringKind, family: string, foodReserve: number): string | null {
  if (kind === "food") {
    const points = (stack: BotSnapshot["inventory"][number]) => foods.find((entry) => entry.name === stack.name)?.points;
    const total = stacks.reduce((sum, stack) => sum + (isFoodStack(stack) ? (points(stack) ?? 0) * stack.count : 0), 0);
    const spare = stacks.find((stack) => isFoodStack(stack) && points(stack) !== undefined && total - points(stack)! >= foodReserve);
    return spare?.name ?? null;
  }
  const held = stacks.filter((stack) => stack.count > 0 && stack.families?.includes(family));
  const best = bestTool(held);
  if (best === undefined || held.reduce((sum, stack) => sum + stack.count, 0) <= 1) return null;
  const others = held.filter((stack) => stack !== best);
  return bestTool(others.length > 0 ? others : held)?.name ?? null;
}

/** A member's told need this bot can spare for: one care offer per member, never pressing (the goal tier's caring hint). */
const memberNeed: CaringFinder = ({ snapshot, spareInventory, foodReserve = ENOUGH_FOOD_POINTS, memberNeeds = [] }) => {
  const stacks = spareInventory ?? snapshot.inventory;
  const offered = new Set<string>();
  return memberNeeds.flatMap(({ member, kind, family }): CaringNeed[] => {
    if (isHomeKind(kind) || offered.has(member)) return [];
    const item = spareItem(stacks, snapshot.foods, kind, family, foodReserve);
    if (item === null) return [];
    offered.add(member);
    return [{ kind: "member_need", urgency: URGENCY.memberNeed, basic: false, text: `"${member}" of your village is short of ${family}; you carry a spare ${item}: give_item it to them if you want` }];
  });
};

/**
 * Finders in tie-break order. The small home's door and sign come first, then the home line, then the bed: the home text
 * leads the shared house line (plan 2026-12-24-small-homes Task 5, spec D5). The bed-first order was measured on the old
 * house text (bench arm `bed-first`, plan 2026-12-13-l6fix-home-texts Task 2); the new order is for the trial of
 * plan 2026-12-24-small-homes Task 13, with a bed bar and a house bar.
 */
export const CARING_FINDERS: readonly CaringFinder[] = [wornTools, weapon, ranged, tools, food, armour, gearCraftable, toolUpgrade, homeDoor, homeSign, home, homeGrow, homeMove, homeBed, bed, chest, oldHome, homeLight, memberNeed];

/** Find all needs in tie-break order. */
export function findCaringNeeds(facts: CaringFacts): CaringNeed[] {
  return CARING_FINDERS.flatMap((finder) => finder(facts));
}
