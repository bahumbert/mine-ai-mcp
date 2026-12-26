// What a situation event shows the model (spec D5): the facts, the Weigh line and the options, all from the snapshot and the stack.
import { sameDimension } from "../bot-data-sql.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import { decimal, homePlace, nearestOwnHome, oneLine, promptFact } from "../condition.ts";
import type { SkillName } from "../actions.ts";
import { templateOfHouse } from "../building/templates.ts";
import { homeLayout, type HomeLayout } from "../shelter/home-shelter.ts";
import { homeOccupant } from "../shelter/home-shut.ts";
import { goHomeCell, homeShelterOption, shutsNightOut } from "./shut-in-menu.ts";
import type { KnownPlace, Objective } from "../mind.ts";
import { BOLDNESS, BOLDNESS_SETTING, riskScore, type BoldnessValue, type CautionDraw, wordsOr } from "../../../src/world/risk-score.ts";
export { boldnessLevel } from "../../../src/world/risk-score.ts";
import { cut } from "../prompt-budget.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { matchesOfferedForm } from "./offered-form.ts";
import { BEDTIME_START_TICK, TICKS_PER_MINUTE, bedtimeActive, coordinates, type HitFact, type SituationInfo } from "./situations.ts";
import { distanceBetween } from "../skills/positions.ts";
import { sameCell } from "../skills/structure-audit.ts";
import { placeText } from "#src/world/place-text.js";
import { hasBed } from "./bed-availability.ts";
import type { LastDeath } from "../last-death.ts";
import { deathsOnTheWay, noWeaponFact, pileDeathsClause, pileNowFact, pileOfferLabel, pilePlaceFact, sinceDeathClause, tripDeathsClause, wayHomeFact } from "../death-danger.ts";
import { RECENT_DEATH_TICKS } from "../death-places.ts";
import { itemsLostAtDeath, nothingLostReason, pileToRecover } from "../../../src/bot-data/death-loss.ts";
import { animalMobs, freeAnimals, waterClause } from "../animals-nearby.ts";
import { FOOD, type FoodSource } from "../gathering/food-source.ts";
import { HUNGRY_FETCH_COUNT } from "./hunger-watch.ts";

// "Close" home: the walk home takes no longer than the walk-time budget the night score allows (plan
// 2026-11-17-p4-18-night-options-a4 Task 6, owner 2026-11-17 ~11:40: 15 s is too close, "one minute away at most",
// the distance depends on boldness too). The budget: 30 s at score 0, 10 s more per score point, at most 60 s.
// The walk speed is the measured effective speed home (plan Task 0 (b): median 3.08 blocks/s over 185 `go_to` walks of
// 50+ blocks); `WALK_BLOCKS_PER_SECOND` in shelter/spot.ts (4.3) stays for the shelter's own spot ranking.
export const HOME_WALK_BLOCKS_PER_SECOND = 3.08;
export const HOME_CLOSE_MIN_SECONDS = 30;
export const HOME_CLOSE_SECONDS_PER_SCORE = 10;
export const HOME_CLOSE_MAX_SECONDS = 60;
export const nightScore = (boldness: BoldnessValue, snapshot: BotSnapshot): number => riskScore(boldness, snapshot.combat?.exposure);

/** The first part of the Weigh line: a word with the five words it can be, a number with the scale's two ends (spec 2026-12-23-temperament-words section 5). */
export function weighBoldness(boldness: BoldnessValue): string {
  if (typeof boldness === "string") return `boldness ${boldness} (${wordsOr(BOLDNESS)})`;
  return `boldness ${boldness} on a scale from ${BOLDNESS_SETTING.min} (${BOLDNESS[0]}) to ${BOLDNESS_SETTING.max} (${BOLDNESS[BOLDNESS.length - 1]})`;
}
const round1 = (value: number): number => Math.round(10 * value) / 10;
/** The farthest straight distance (blocks) that still counts as a close home at this night score (plan Task 6). */
export const homeCloseBlocks = (score: number): number =>
  round1(Math.min(HOME_CLOSE_MAX_SECONDS, HOME_CLOSE_MIN_SECONDS + HOME_CLOSE_SECONDS_PER_SCORE * score) * HOME_WALK_BLOCKS_PER_SECOND);

export interface SituationOption {
  readonly label: string;
  /** One JSON object as text: the step the model answers with. */
  readonly form: string;
}

/** A step the menu hid on purpose: its form, as it would have been offered, and the hidden text that says why. */
export interface WithheldStep {
  readonly form: string;
  readonly text: string;
}

export interface SituationView {
  readonly caution?: SituationCaution;
  readonly home: { readonly distance: number; readonly closeLimit: number; readonly class: "close" | "far" } | null;
  readonly facts: readonly string[];
  /** The facts the shrink floor keeps: for a hit, who hit and how, the hostiles beside and the relation line; empty for other kinds. */
  readonly kept: readonly string[];
  /** Exactly five: boldness, gear, health, food, whose work. */
  readonly weigh: readonly string[];
  readonly options: readonly SituationOption[];
  /** Explanations for the journal and monitor; the prompt shows the no-ground one (`noGround`), the go-back one (`notRecover`), and any one whose step was picked all the same (`withheld`). */
  readonly hidden: readonly string[];
  /** The hidden steps (only when there are any): a decision that picks one is asked again, never run. */
  readonly withheld?: readonly WithheldStep[];
  /** The flow's own no-ground text when the dig was withheld for the ground (`withoutShelter`); the model reads it on the options line. */
  readonly noGround?: string;
  /** Why the go-back trip is hidden as tried (spec D1): the model reads it on the options line, under Not listed. */
  readonly notRecover?: string;
  /** `notRecover` without its trip deaths, only when it names some: what a prompt over its budget says instead. */
  readonly notRecoverShort?: string;
  /** A dig runs now (only when true): the ground where it would stand is not readable. */
  readonly sheltering?: boolean;
  /** The close small home the ground read checks: the menu lists its shut-in or its stay, or hides the dig because its door hangs. */
  readonly homeCheck?: HomeCheck;
}

export interface HomeCheck {
  readonly layout: HomeLayout;
  /** The menu lists the shut-in: the read says whether the home can be shut. A hung home is read for its walls and for its door. */
  readonly shutIn: boolean;
  /** The menu lists the stay behind the door of a hung home. */
  readonly stay?: true;
  /** Why the plain dig stays hidden when the home does not shut the night out (a wall open, blocks short, unread); null: offered. */
  readonly plainHidden: string | null;
  /** Why it is hidden when the home is found hung with its walls whole. */
  readonly hungHidden: string | null;
  /** The go home option the shut-in hid, with its place; null: it hid none. */
  readonly walk: HiddenWalk | null;
  /** Where the plain dig stands among the options. */
  readonly at: number;
  /** A home recorded hung with no stay listed, should the read find its door gone: the go home option the shut-in then hides, and why the plain dig is hidden beside it. */
  readonly gone?: { readonly goHome: SituationOption | undefined; readonly dig: string | null };
}

interface HiddenWalk { readonly at: number; readonly option: SituationOption }

export type SituationCaution = CautionDraw & { readonly boldness: BoldnessValue; readonly exposure: number | null };

export interface SituationViewInput {
  readonly caution?: SituationCaution;
  readonly info: SituationInfo;
  readonly snapshot: BotSnapshot;
  readonly places: readonly KnownPlace[];
  /** The work running or set aside, null when none. */
  readonly objective: Objective | null;
  /** A pushed situation's later call: option 1 leaves the event. */
  readonly pushed: boolean;
  /** The fight reflex's current view; absent or malformed, the reflex option is not offered. */
  readonly combatStance?: CombatStanceView;
  readonly skills: readonly SkillName[];
  readonly boldness: BoldnessValue;
  /** The top ordinary work's objective (situations skipped): whose work. */
  readonly ordinary: Objective | null;
  readonly deaths: { readonly total: number; readonly atNight: number };
  /** Night holds in the overworld (`SituationWatch.nightActive()`). */
  readonly night: boolean;
  readonly timeOfDay: number | null;
  readonly sheltering?: boolean;
  /** The shelter is a `sleep` step's (not a dig's): the shelter phase of the sleep step. */
  readonly bedShelter?: boolean;
  /** The running step is the shut-in of her small home: no dig of either kind is offered. */
  readonly shutInRunning?: boolean;
  /** The shut-in failed earlier this night (`FailedSteps.homeShutInFailed`): the plain dig is offered beside it. */
  readonly shutInFailed?: boolean;
  /** The running step is `recover_items` (its trip to the pile is on its way): the menu says so when it offers go back. */
  readonly recovering?: boolean;
  /** The step an earlier event chose that has not started: option 1 lets it run. */
  readonly chosen?: string;
  /** Whether a trip to this pile was already tried from here with the same things carried (`FailedSteps.pileTried`); absent: never. */
  readonly pileTried?: (pile: LastDeath, snapshot: BotSnapshot) => boolean;
  /** How the bot's last pile trips went (`FailedSteps.tripOutcomes`), named in the go-back offer's label; absent: none went. */
  readonly tripOutcomes?: { readonly trips: number; readonly died: number };
  /** A hungry question's food sources as last read, nearest first; absent or empty: the menu names none. */
  readonly foods?: readonly FoodSource[];
}

/** A bed in the inventory (family `bed`): a `sleep` places it at night whatever the clock (plan 2026-12-07-l4b-shelter-bed-2). */
export function carriedBed(snapshot: BotSnapshot): boolean {
  return snapshot.inventory.some((stack) => stack.families?.includes("bed") === true);
}

/** The step object as the model writes it: one key, its JSON text. */
function step(value: Record<string, string | number | boolean>): string {
  return JSON.stringify(value);
}

/** The dig option's form and its label (also the start of every reason it is withheld). */
export const SHELTER_FORM = step({ skill: "dig_shelter" });
export const SHELTER_OPTION_LABEL = "dig an emergency shelter here";
/** The shut-in of her own small home: its form and its label (spec 2026-12-24-small-homes D2a). */
export const HOME_SHELTER_FORM = step({ skill: "dig_shelter", home: true });
export const HOME_SHELTER_LABEL = "go home and shut yourself in until day (blocks close the doorway; you sleep there when a bed is in the room or carried; it is opened again when day comes)";
/** The same offer when a carried bed finds no pair of the room and none stands there (`shut-in-menu.ts`). */
export const HOME_SHELTER_NO_PAIR_LABEL = "go home and shut yourself in until day (blocks close the doorway; you sleep there when a bed is in the room; it is opened again when day comes)";
/** Why the plain dig is hidden beside the shut-in. */
const SHUT_IN_DIG_REASON = `your small home is close: shut yourself in it instead (${HOME_SHELTER_FORM})`;
/** Why go home is hidden beside the shut-in. */
export const SHUT_IN_WALK_REASON = `shutting yourself in walks home by itself (${HOME_SHELTER_FORM})`;
const RECOVER_FORM = step({ skill: "recover_items" });
export const RECOVER_OPTION_LABEL = "go back for your things";
const NO_TRIP_OUTCOMES = { trips: 0, died: 0 };
/** Why the dig is hidden at night with a carried bed: the sleep step digs its shelter. */
const BED_DIG_REASON = "sleep digs a shelter for your carried bed";
/** The facts of a shelter a `sleep` step dug: a choice that is not yet started would end it, so the fact is not shown with one. */
const SLEEP_SHELTER_FACT = "sleep is running in its shelter; carry on keeps it.";
/** The trip to the pile runs (its death, if any, is not shown yet): the menu's go back is that trip, and a pick of it keeps it (`apply`). */
const RECOVER_RUNNING_FACT = "recover_items is running, on its way to your things; carry on keeps it.";
/** The facts of a running dig. It names the dig as a choice only where the menu lists it: a hidden one is refused when picked. */
export const digShelterFact = (digListed: boolean): string => `dig_shelter is running; any step you choose${digListed ? ", dig_shelter included," : ""} first ends this shelter (climbing out of a dug hole); carry on keeps this shelter as it is. sleep with a carried bed digs its own shelter when no protected region is here.`;

/**
 * The entry of the menu's hidden steps that a pick matches, by the one rule for "on the menu". The offered forms are
 * tested first: the shut-in of the small home is not the hidden plain dig, though it has that dig's one key.
 */
export function withheldMatch(view: SituationView, pick: unknown): WithheldStep | undefined {
  if (view.options.some(({ form }) => matchesOfferedForm(JSON.parse(form), pick))) return undefined;
  return view.withheld?.find(({ form }) => matchesOfferedForm(JSON.parse(form), pick));
}

/** The menu without the dig, for the ground the dig's own search found unfit; a view with no dig option is returned as it is. */
export function withoutShelter(view: SituationView, noGround: string): SituationView {
  if (!view.options.some(({ form }) => form === SHELTER_FORM)) return view;
  const text = `${SHELTER_OPTION_LABEL}: ${noGround}`;
  return { ...view, options: view.options.filter(({ form }) => form !== SHELTER_FORM), hidden: [...view.hidden, text], withheld: [...(view.withheld ?? []), { form: SHELTER_FORM, text }], noGround };
}

/**
 * The menu without the small home's shut-in and with the plain dig as `plainHidden` leaves it (null: offered), go home
 * offered again: for a home the ground read found it cannot shut, or that shuts nothing out. A view with no home to check
 * is returned as it is.
 */
export function withPlainDig(view: SituationView, plainHidden: string | null = view.homeCheck?.plainHidden ?? null): SituationView {
  const { homeCheck, withheld: before = [], ...rest } = view;
  if (homeCheck === undefined) return view;
  const { walk, at } = homeCheck;
  // What the home had hidden: the plain dig, given or hidden afresh below, and go home, offered again.
  const freed = before.filter(({ form }) => form === SHELTER_FORM || form === walk?.option.form);
  const text = plainHidden === null ? null : `${SHELTER_OPTION_LABEL}: ${plainHidden}`;
  const withheld = [...before.filter((entry) => !freed.includes(entry)), ...(text === null ? [] : [{ form: SHELTER_FORM, text }])];
  const options = rest.options.filter(({ form }) => form !== HOME_SHELTER_FORM && form !== SHELTER_FORM);
  if (text === null) options.splice(at, 0, { label: SHELTER_OPTION_LABEL, form: SHELTER_FORM });
  if (walk !== null) options.splice(walk.at, 0, walk.option);
  const hidden = [...rest.hidden.filter((line) => !freed.some((entry) => entry.text === line)), ...(text === null ? [] : [text])];
  const facts = rest.facts.map((fact) => fact === digShelterFact(true) || fact === digShelterFact(false) ? digShelterFact(text === null) : fact);
  return { ...rest, facts, options, hidden, ...(withheld.length === 0 ? {} : { withheld }) };
}

/** Whether a home at this straight distance is close at the night score: the one test of the menu and the goal prompt's door line. */
const homeIsClose = (distance: number, boldness: BoldnessValue, snapshot: BotSnapshot): boolean => Math.round(distance) <= homeCloseBlocks(nightScore(boldness, snapshot));

/** The room and doorway of a small home with no door hung that stands in this dimension, from its template; else null. */
export function openHomeLayout(house: NonNullable<KnownPlace["house"]>, dimension: string): HomeLayout | null {
  if (house.starter !== true || house.hung === true) return null;
  if (house.dimension !== undefined && !sameDimension(house.dimension, dimension)) return null;
  const template = templateOfHouse(house);
  return template === undefined ? null : homeLayout({ template, house });
}

/**
 * The small home the shelter step can mean tonight, hung or not: the home record's house (the only one the step reads)
 * when it is a small home, the nearest own house and close; else null.
 */
function closeSmallHome(places: readonly KnownPlace[], snapshot: BotSnapshot, boldness: BoldnessValue): { readonly layout: HomeLayout; readonly hung: boolean } | null {
  const record = places.find((place) => place.home === true && place.house !== undefined)?.house;
  const layout = record === undefined ? null : openHomeLayout({ ...record, hung: false }, snapshot.dimension);
  const nearest = nearestOwnHome(places, snapshot);
  if (layout === null || nearest === null || !sameCell(nearest.door, record!.door) || !homeIsClose(nearest.distance, boldness, snapshot)) return null;
  return { layout, hung: record!.hung === true };
}

/**
 * The close small home the goal prompt's door line can name a shut-in of, or null: no player or hostile mob in its room or
 * doorway (spec 2026-12-24-small-homes D2a "The offer"). The caller has read the door cell and found no door, so the
 * record's `hung` is not asked; its walls and doorway are `shutRefusal`'s to check, as for the night menu.
 */
export function shutInLayout(places: readonly KnownPlace[], snapshot: BotSnapshot, boldness: BoldnessValue): HomeLayout | null {
  const home = closeSmallHome(places, snapshot, boldness);
  return home === null || homeOccupant(home.layout, snapshot) !== null ? null : home.layout;
}

/** A walk to a block, rounded down as the runtime's block convention reads it. */
function goTo(at: Position): string {
  return step({ skill: "go_to", x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) });
}

/** The gear the snapshot reports, each part only when known (spec D5 "The Weigh line"), then the risk the gear leaves. */
export function gearFact(snapshot: BotSnapshot): string {
  const parts = [...armourParts(snapshot), ...combatParts(snapshot.combat)];
  return parts.length === 0 ? "gear: unknown" : `gear: ${parts.join(", ")}${riskPart(snapshot)}`;
}

/** The runtime's gear exposure (1 = no gear) as the risk a fight keeps, in percent (spec D2); "" when the runtime sends none. */
function riskPart(snapshot: BotSnapshot): string {
  const exposure = snapshot.combat?.exposure;
  return exposure === undefined ? "" : `; risk with this gear ${Math.round(100 * exposure)}% (100% = no gear)`;
}

/** Null points mean a piece is worn and the server reported no points (view_status contract, `armour`). */
function armourParts(snapshot: BotSnapshot): string[] {
  const points = snapshot.armourPoints;
  if (points === undefined) return [];
  const toughness = (snapshot.armourToughness ?? 0) > 0 ? `, toughness ${snapshot.armourToughness}` : "";
  return [points === null ? `armour worn, points unknown${toughness}` : `armour ${points} points${toughness}`];
}

function combatParts(combat: BotSnapshot["combat"]): string[] {
  if (combat === undefined) return [];
  const parts = [combat.melee === null ? "bare hands" : `melee ${combat.melee}`];
  if (combat.bow !== null) parts.push(combat.arrows > 0 ? `${combat.bow} with ${combat.arrows} arrows` : `${combat.bow}, no arrows`);
  if (combat.shield !== null) parts.push(combat.shield);
  return parts;
}

/** Whose work the ordinary stack holds: an order's requester, the poster of a village errand, the bot's own goal, or nothing. */
function whoseWork(ordinary: Objective | null): string {
  if (ordinary === null) return "no work";
  if (ordinary.needErrand !== undefined) return `asked by ${ordinary.needErrand.poster}`;
  return ordinary.requester === null ? "your own goal" : `order from ${ordinary.requester}`;
}

/** Only an own house with a door record counts (spec D5); outside the overworld it is still in the overworld. */
function homeFacts(places: readonly KnownPlace[], snapshot: BotSnapshot): string[] {
  const home = homePlace(places, snapshot);
  if (home === null) return ["you know no home of yours"];
  if (!sameDimension(snapshot.dimension, "overworld")) return ["your home is in the overworld"];
  return [`your home ${JSON.stringify(cut(oneLine(home.name), 120))} is ${Math.round(home.distance)} blocks away (door at ${coordinates(home.door)})`];
}

function deathsFact(deaths: { readonly total: number; readonly atNight: number }): string {
  return `you died ${deaths.total} times since you woke, ${deaths.atNight} of them at night`;
}

/** The health entry of the Weigh line: the condition line's one decimal (spec D1). */
export function healthFact(snapshot: BotSnapshot): string {
  return `health ${decimal(snapshot.health)}/20`;
}

/** The food entry of the Weigh line: the hunger glosses (minecraft.wiki "Hunger", unverified here) and the carried food (spec D2). */
export function foodFact(snapshot: BotSnapshot): string {
  const food = snapshot.food;
  const heal = food < 18 ? ", you do not heal by yourself" : "";
  const sprint = food <= 6 ? ", you cannot sprint" : "";
  const carried = snapshot.foods.reduce((sum, entry) => sum + entry.points * entry.count, 0);
  return `food ${food}/20${heal}${sprint}, ${carried > 0 ? `carried food ${carried} points` : "no food carried"}`;
}

/** The respawn's last death and the one pile a recovery trip can reach (spec D3, `pileToRecover`); null when there is no death. */
export function respawnPile(snapshot: BotSnapshot): { readonly last: LastDeath; readonly pile: LastDeath | null } | null {
  const last = snapshot.lastDeath;
  if (last == null) return null;
  return { last, pile: pileToRecover<LastDeath>(last, snapshot.recentDeaths ?? [], snapshot.inventory, snapshot.position, snapshot.dimension).pile };
}

/** Where the respawn's things are, from the fresh snapshot (spec D3, D5): the last death's loss, then the reachable pile. */
function respawnFacts(snapshot: BotSnapshot, found: { readonly last: LastDeath; readonly pile: LastDeath | null }): string[] {
  const { last, pile } = found;
  const facts: string[] = [nothingLostReason(last, snapshot.inventory) === "checked" ? "your things there were already looked for" : lostItemsFact(last.carried, snapshot.inventory)];
  if (pile !== null) {
    if (pile !== last) facts.push(earlierPileFact(pile, snapshot.inventory));
    if (pile.worldTicksAgo !== null) facts.push(`dropped things vanish 5 game minutes after a death while their place is loaded; at most ${(pile.worldTicksAgo / TICKS_PER_MINUTE).toFixed(1)} have passed`);
    if (!sameDimension(pile.dimension, snapshot.dimension)) facts.push(`your things are in ${pile.dimension}`);
    else {
      const distance = distanceBetween(snapshot.position, pile.position);
      const onWay = deathsOnTheWay(snapshot, pile);
      const newest = snapshot.recentDeaths?.[0];
      const unknownOnWay = newest?.worldTicksAgo === null && deathsOnTheWay({ ...snapshot, recentDeaths: [newest] }, pile) > 0;
      const window = unknownOnWay ? "" : ` in ${RECENT_DEATH_TICKS / TICKS_PER_MINUTE} game min`;
      facts.push(`your things are ${Math.round(distance)} blocks away (${(distance / HOME_WALK_BLOCKS_PER_SECOND / 60).toFixed(1)} min walk)${onWay === 0 ? "" : `; ${onWay} ${onWay === 1 ? "death" : "deaths"} on the way${window}`}`);
      // The pile's place, the mobs the game shows around it now and the weapon (spec D3, D5), after its distance.
      // Only a pile in this dimension gets them (spec D3: "When the respawn has a pile in this dimension").
      const place = pilePlaceFact(pile);
      if (place !== null) facts.push(place);
      const now = pileNowFact(pile);
      if (now !== null) facts.push(now);
      const weapon = noWeaponFact(snapshot);
      if (weapon !== null) facts.push(weapon);
    }
  }
  return facts;
}

/** The way home past a death place with mobs the game shows now (spec D4): only in the overworld, to the nearest own home's door. */
function wayFacts(snapshot: BotSnapshot, places: readonly KnownPlace[]): string[] {
  if (!sameDimension(snapshot.dimension, "overworld")) return [];
  const home = nearestOwnHome(places, snapshot);
  const way = home === null ? null : wayHomeFact(snapshot, home.door);
  return way === null ? [] : [way];
}

/** An earlier death's pile the trip goes to: its place, its age when the game age is known, and what it lost. */
function earlierPileFact(pile: LastDeath, inventory: BotSnapshot["inventory"]): string {
  const where = coordinates(pile.position);
  const when = pile.worldTicksAgo === null ? `at an earlier death at ${where} ` : `at your death ${Math.round(pile.worldTicksAgo / TICKS_PER_MINUTE)} game min ago at ${where} `;
  return `${when}${lostItemsFact(pile.carried, inventory)}`;
}

/** Count what did not return in the respawned inventory, largest kinds first. */
function lostItemsFact(carried: NonNullable<BotSnapshot["lastDeath"]>["carried"], inventory: BotSnapshot["inventory"]): string {
  if (carried === null) return "what you carried was not recorded";
  if (carried.length === 0) return "you carried nothing";
  const lost = itemsLostAtDeath(carried, inventory) ?? [];
  if (lost.length === 0) return "you lost nothing (your things came back with you)";
  const total = lost.reduce((sum, [, count]) => sum + count, 0);
  const names = lost.slice(0, 6).map(([name, count]) => count === 1 ? name : `${count} ${name}`);
  if (lost.length > 6) names.push(`and ${lost.length - 6} more kinds`);
  return `you lost ${total} items: ${names.join(", ")}`;
}

/** Beds work from the bedtime tick; before it, the fact says how long to wait. */
function bedsFact(timeOfDay: number): string {
  return `beds work in ${((BEDTIME_START_TICK - timeOfDay) / TICKS_PER_MINUTE).toFixed(1)} min`;
}

/** The most filling carried food, or null when none is carried. */
function mostFilling(snapshot: BotSnapshot): { readonly name: string } | null {
  let best: { readonly name: string; readonly points: number } | null = null;
  for (const food of snapshot.foods) if (best === null || food.points > best.points) best = food;
  return best;
}

/** A `get_items` step for the item the source names, as the model answers it. */
const getItemsForm = (item: string, count: number): string => JSON.stringify({ skill: "get_items", items: [{ item, count }] });

/**
 * The hungry menu's food options (spec D5), after carry on: the nearest chest that holds food and the nearest animal that gives
 * some (loaded, or a kept place), each a `get_items` of the source's own item, except a kept place, which is asked as `food`, the only form that walks to it (`get-items.ts:210`), then a look for food in new land. Each is
 * offered only when the persona has the skill; a read that found nothing leaves the explore alone. A loaded species is counted by
 * its animals outside protected areas, and one in sight with none of them is passed over.
 */
function hungryOptions(input: SituationViewInput, has: (skill: SkillName) => boolean): SituationOption[] {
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
  if (has("explore")) result.push({ label: "look for food in new land", form: step({ skill: "explore", toward: "<compass words>" }) });
  return result;
}

/** Option 1: carry on (or go back to own goals, or leave a pushed event); an order's requester hears the answer. */
function carryOnOption(input: SituationViewInput, hearing: string): SituationOption {
  const label = input.pushed ? "leave this event" : input.chosen !== undefined ? `carry on with the step chosen just before: ${input.chosen}` : input.objective === null ? "go back to your own goals" : `carry on with ${JSON.stringify(cut(oneLine(input.objective.text), 120))}`;
  return { label: `${label}${hearing}`, form: step({ done: "carry on" }) };
}

/**
 * Why a trip to the pile is hidden as tried (spec D1): the pile's deaths without their causes (the condition line names
 * them), the trip deaths and the deaths after the pile's own; and, when it names trip deaths, the same without them.
 */
function triedReason(pile: LastDeath, snapshot: BotSnapshot, outcomes: { readonly trips: number; readonly died: number }): { readonly notRecover: string; readonly notRecoverShort?: string } {
  const trips = tripDeathsClause(outcomes);
  const reason = (tripsClause: string | null): string => [
    "already tried from here with the same things; it is offered again when where you stand or what you carry changes",
    pileDeathsClause(pile, snapshot, false),
    tripsClause,
    sinceDeathClause(pile, snapshot),
  ].filter((part): part is string => part !== null).join("; ");
  return trips === null ? { notRecover: reason(null) } : { notRecover: reason(trips), notRecoverShort: reason(null) };
}

function options(input: SituationViewInput, hearing: string): { options: SituationOption[]; withheld: WithheldStep[]; home: SituationView["home"]; tried?: ReturnType<typeof triedReason>; homeCheck?: HomeCheck } {
  const { info, snapshot, places, skills, night, timeOfDay } = input;
  const has = (skill: SkillName): boolean => skills.includes(skill);
  const result: SituationOption[] = [carryOnOption(input, hearing)];
  const withheld: WithheldStep[] = [];
  const hide = (form: string, label: string, reason: string): void => { withheld.push({ form, text: `${label}: ${reason}` }); };
  // A hit offers carry on and, with the skill, fight back: the same for every persona and relation (spec D7); the model's answer is its own full step.
  if (info.kind === "hit") {
    if (info.hit !== undefined && has("fight_player")) result.push({ label: "fight back", form: step({ skill: "fight_player", player: info.hit.attacker }) });
    return { options: result, withheld, home: null };
  }
  const home = nearestOwnHome(places, snapshot);
  const nightEvent = (info.kind === "bedtime" ? bedtimeActive(snapshot) : night) && info.kind !== "low_health" && info.kind !== "hungry";
  const lowHealthNight = info.kind === "low_health" && night;
  const availableHome = home !== null && has("go_to") && sameDimension(snapshot.dimension, "overworld") ? home : null;
  const distance = availableHome === null ? null : Math.round(availableHome.distance);
  const score = nightScore(input.boldness, snapshot);
  const limit = homeCloseBlocks(score);
  const close = availableHome !== null && homeIsClose(availableHome.distance, input.boldness, snapshot);
  const shutsOut = home !== null && shutsNightOut(places, home.door);
  // External legacy fixtures draw on without risk evidence; production supplies one frozen draw (risk-curve T4, 2026-11-28).
  const playSafe = info.kind !== "night" || input.caution?.playSafe !== false;
  const drawReason = input.caution === undefined ? "legacy draw-on (no risk evidence)" : `chance ${input.caution.chance}, draw ${input.caution.draw}: off`;
  if (info.kind === "hungry") result.push(...hungryOptions(input, has));
  let goHome: SituationOption | undefined;
  if (availableHome !== null) {
    if (nightEvent && !close && !playSafe) hide(goTo(goHomeCell(places, availableHome, snapshot)), "go home", drawReason);
    else result.push(goHome = { label: "go home", form: goTo(goHomeCell(places, availableHome, snapshot)) });
  }
  // A carried bed is placed at night whatever the clock (plan 2026-12-07-l4b-shelter-bed-2 T6); a respawn bed waits for the bedtime tick.
  const bedSleep = nightEvent && has("sleep") && carriedBed(snapshot);
  if (bedSleep || (nightEvent && timeOfDay !== null && timeOfDay >= BEDTIME_START_TICK && hasBed(snapshot) && has("sleep"))) result.push({ label: "sleep", form: step({ skill: "sleep" }) });
  const closeWords = close ? `home ${distance} blocks away (close: ${limit} or less)` : null;
  const homeCheck = (nightEvent || lowHealthNight) && has("dig_shelter")
    ? addShelter(input, { result, hide }, { closeHome: shutsOut ? closeWords : null, closeIfHung: closeWords, drawReason: playSafe ? null : drawReason, bedSleep, goHome })
    : undefined;
  const found = info.kind === "respawn" ? respawnPile(snapshot) : null;
  let tried: ReturnType<typeof triedReason> | undefined;
  if (found?.pile != null && has("recover_items") && sameDimension(found.pile.dimension, snapshot.dimension)) {
    if (input.pileTried?.(found.pile, snapshot) === true) {
      tried = triedReason(found.pile, snapshot, input.tripOutcomes ?? NO_TRIP_OUTCOMES);
      hide(RECOVER_FORM, RECOVER_OPTION_LABEL, tried.notRecover);
    } else result.push({ label: pileOfferLabel(found.pile, snapshot, input.tripOutcomes ?? NO_TRIP_OUTCOMES), form: RECOVER_FORM });
  } else if (found !== null && found.pile === null) {
    hide(RECOVER_FORM, RECOVER_OPTION_LABEL, nothingLostReason(found.last, snapshot.inventory) === "checked" ? "already looked for" : "you lost nothing");
  }
  const food = info.kind === "low_health" && snapshot.food < 20 && has("eat") ? mostFilling(snapshot) : null;
  if (food !== null) result.push({ label: "eat", form: step({ skill: "eat", food: food.name }) });
  return { options: result, withheld, home: distance === null ? null : { distance, closeLimit: limit, class: close ? "close" : "far" }, ...(tried === undefined ? {} : { tried }), ...(homeCheck === undefined ? {} : { homeCheck }) };
}

/** What the night's shelter options weigh besides the small home; a reason is null when it does not hide the plain dig. */
interface ShelterWeights {
  /** A close home that shuts the night out. */
  readonly closeHome: string | null;
  /** The same words for a home the record calls doorless, once a door is found in its doorway. */
  readonly closeIfHung: string | null;
  readonly drawReason: string | null;
  readonly bedSleep: boolean;
  /** The go home option listed, if any. */
  readonly goHome: SituationOption | undefined;
}

/**
 * The night's shelter options, appended to `menu`: the close small home's shut-in, or the stay behind its door when hung
 * (go home hidden beside it, and the plain dig unless it failed tonight), else the plain dig or why it is hidden. Returns
 * what the ground read checks of that home: whether it can be shut, or, hung, its walls and its door.
 */
function addShelter(input: SituationViewInput, menu: { readonly result: SituationOption[]; hide(form: string, label: string, reason: string): void }, { closeHome, closeIfHung, drawReason, bedSleep, goHome }: ShelterWeights): HomeCheck | undefined {
  const { info, snapshot, places, night } = input;
  const { result, hide } = menu;
  const digging = input.shutInRunning === true || (info.kind === "low_health" && night && input.sheltering === true);
  const running = digging ? `${input.bedShelter === true ? "sleep" : "dig_shelter"} is running` : null;
  // Why the plain dig is hidden when no home shuts the night out, and when the close one does.
  const open = running ?? (bedSleep ? BED_DIG_REASON : drawReason);
  const shutOut = running ?? (bedSleep ? BED_DIG_REASON : closeHome ?? drawReason);
  const home = digging ? null : closeSmallHome(places, snapshot, input.boldness);
  const offered = home !== null && homeOccupant(home.layout, snapshot) === null;
  let walk: HiddenWalk | null = null;
  // The shut-in and the stay walk home first, so a walk there is no choice beside them.
  if (offered && goHome !== undefined) {
    walk = { at: result.indexOf(goHome), option: goHome };
    result.splice(walk.at, 1);
    hide(goHome.form, goHome.label, SHUT_IN_WALK_REASON);
  }
  const at = result.length;
  if (offered) result.push(homeShelterOption(home.hung));
  const hidden = offered && input.shutInFailed !== true ? SHUT_IN_DIG_REASON : offered ? open : shutOut;
  if (hidden === null) result.push({ label: SHELTER_OPTION_LABEL, form: SHELTER_FORM });
  else hide(SHELTER_FORM, SHELTER_OPTION_LABEL, hidden);
  if (home === null || !(offered || (home.hung && closeHome !== null))) return undefined;
  const gone = home.hung && !offered ? { gone: { goHome, dig: input.shutInFailed === true ? open : SHUT_IN_DIG_REASON } } : {};
  return { layout: home.layout, shutIn: offered && !home.hung, ...(offered && home.hung && { stay: true as const }), plainHidden: open, hungHidden: running ?? (bedSleep ? BED_DIG_REASON : closeIfHung ?? drawReason), walk, at, ...gone };
}

/** "a zombie and a skeleton": the hostiles that stood beside a hit, in the words the runtime sends. */
function besideList(near: readonly string[]): string {
  const names = near.map((name) => `a ${name}`);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
}

/**
 * The facts of a hit (spec D7): who hit, how, how often inside the count window, the hostiles beside, the health, the
 * attacker's relation and the fight the bot is in. `kept` are those a prompt cut to its floor still shows: who hit and how,
 * the count, the hostiles beside and the relation.
 */
function hitFacts(hit: HitFact | undefined, snapshot: BotSnapshot): Pick<SituationView, "facts" | "kept"> {
  if (hit === undefined) return { facts: [], kept: [] };
  const attack = [`${hit.attacker} hit you (${hit.kind ?? "unknown"}${hit.direct === null ? "" : `, by ${hit.direct}`})`];
  if (hit.hits > 0) attack.push(`${hit.attacker} has hit you ${hit.hits} ${hit.hits === 1 ? "time" : "times"} in the last ${hit.minutes} minutes`);
  if (hit.near.length > 0) attack.push(`${besideList(hit.near)} ${hit.near.length === 1 ? "was" : "were"} beside you`);
  const health = `your health ${Number(snapshot.health.toFixed(1))}/20`;
  const relation = hit.relation === null ? [] : [hit.relation];
  const fighting = snapshot.foes !== undefined && snapshot.foes.length > 0 ? [`you are fighting: ${snapshot.foes.join(", ")}`] : [];
  return { facts: [...attack, health, ...relation, ...fighting], kept: [...attack, ...relation] };
}

/** The facts of a night, respawn or low-health event: the home, the deaths, and what its kind adds. */
function eventFacts(input: SituationViewInput, menu: ReturnType<typeof options>): string[] {
  const { info, snapshot, deaths, night, timeOfDay } = input;
  const found = info.kind === "respawn" ? respawnPile(snapshot) : null;
  return [
    ...(info.kind === "bedtime" && input.sheltering && !input.bedShelter ? [digShelterFact(menu.options.some(({ form }) => form === SHELTER_FORM || form === HOME_SHELTER_FORM))] : []),
    ...(input.bedShelter === true && input.chosen === undefined ? [SLEEP_SHELTER_FACT] : []),
    ...(input.recovering === true && menu.options.some(({ form }) => form === RECOVER_FORM) ? [RECOVER_RUNNING_FACT] : []),
    ...homeFacts(input.places, snapshot),
    ...(deaths.total > 0 ? [deathsFact(deaths)] : []),
    ...(found === null ? [] : respawnFacts(snapshot, found)),
    ...(found === null ? [] : wayFacts(snapshot, input.places)),
    ...(night && info.kind !== "low_health" && info.kind !== "hungry" && timeOfDay !== null && timeOfDay < BEDTIME_START_TICK ? [bedsFact(timeOfDay)] : []),
  ];
}

/** The facts, the Weigh line and the options of one event, as the work tier's prompt part shows them (spec D5). */
export function situationView(input: SituationViewInput): SituationView {
  const { info, snapshot } = input;
  const hearing = input.ordinary?.requester ? ` (${input.ordinary.requester} hears what you decide)` : "";
  const menu = options(input, hearing);
  const { facts, kept } = info.kind === "hit" ? hitFacts(info.hit, snapshot) : { facts: eventFacts(input, menu), kept: [] };
  const weigh = [weighBoldness(input.boldness), gearFact(snapshot), healthFact(snapshot), foodFact(snapshot), whoseWork(input.ordinary)];
  const reflex = fightReflexOption(input);
  const hidden = menu.withheld.map(({ text }) => text);
  return { facts, kept, weigh, options: reflex === null ? menu.options : [...menu.options, reflex], hidden, ...(menu.withheld.length === 0 ? {} : { withheld: menu.withheld }), ...menu.tried, ...(menu.homeCheck === undefined ? {} : { homeCheck: menu.homeCheck }), home: menu.home, ...(input.sheltering === true ? { sheltering: true } : {}), ...(input.caution === undefined ? {} : { caution: input.caution }) };
}

/** The fight reflex option at low health and respawn only: its label shows the current stance, its state and the last fights (one line, no semicolon). */
function fightReflexOption(input: SituationViewInput): SituationOption | null {
  const { info, combatStance: view, skills } = input;
  if (info.kind !== "low_health" && info.kind !== "respawn") return null;
  if (!skills.includes("combat_stance") || view == null || typeof view !== "object") return null;
  const { name: rawName } = view;
  if (typeof rawName !== "string" || typeof view.inForce !== "boolean") return null;
  if ((view.refused !== null && typeof view.refused !== "string") || (view.fights !== null && typeof view.fights !== "string")) return null;
  const name = oneLine(rawName);
  if (name.length === 0) return null;
  const state = view.inForce ? "in force" : view.refused !== null ? `refused: ${view.refused}` : "not in force";
  const fights = view.fights === null ? "" : `, last fights: ${oneLine(view.fights)}`;
  return { label: promptFact(`change how your fight reflex acts (now ${name}, ${state}${fights})`), form: step({ skill: "combat_stance", stance: "<name>" }) };
}
