// The danger at a death's place as the respawn facts and the death-place line show it (spec D3-D5): depth, the mobs
// recorded at the death, the mobs the game shows now, the way home past a death place, and whether the bot is armed.
// Facts only (rule #0): no text here decides a choice; the menu and the model's answer stay as they are.
import { sameDimension } from "./bot-data-sql.ts";
import { promptFact } from "./condition.ts";
import { TICKS_PER_MINUTE } from "./agent/situations.ts";
import { deathPlaces, DEATH_PLACE_RADIUS, RECENT_DEATH_TICKS, recentDeathsInWindow, type DeathPlace } from "./death-places.ts";
import type { DeathPlaceFacts, HostileGroup, LastDeath } from "./last-death.ts";
import { FAILED_STEP_MINUTES } from "./mind.ts";
import type { BotSnapshot, Position } from "./runtime-client.ts";
import { distanceBetween } from "./skills/positions.ts";
import { itemsLostAtDeath } from "../../src/bot-data/death-loss.ts";

/** At most this many species in one fact (spec Global: at most 3 shown; the runtime records at most 4). */
export const SPECIES_SHOWN = 3;

/** A death during a pile trip, or within this many minutes after its end, is one of that trip's deaths (`FailedSteps.tripOutcomes`). */
export const DEATH_AFTER_TRIP_MINUTES = 10;

/** `N blocks below the surface` for a feet block at `at` (D = surfaceY - floor(y), N = max(1, D)); null when the surface is unknown or the sky is open (feet y above the surface: open sky, a partial block such as farmland or a path included). */
export function belowSurfaceText(place: DeathPlaceFacts | undefined, at: Position): string | null {
  if (place === undefined || place.surfaceY === null) return null;
  if (at.y > place.surfaceY) return null;
  const depth = place.surfaceY - Math.floor(at.y);
  const blocks = Math.max(1, depth);
  return `${blocks} ${blocks === 1 ? "block" : "blocks"} below the surface`;
}

/** The depth of a death place: `27 blocks below the surface (surface at y 59)`, `under the open sky`, or null when unknown. */
export function depthText(place: DeathPlaceFacts | undefined, at: Position): string | null {
  if (place === undefined || place.surfaceY === null) return null;
  const below = belowSurfaceText(place, at);
  return below === null ? "under the open sky" : `${below} (surface at y ${place.surfaceY})`;
}

/** The species list of a fact: count desc, then nearest asc, at most `max` shown; `x1` is not written, distances one decimal. */
export function speciesList(groups: readonly HostileGroup[], max: number, suffix: string): string {
  return [...groups]
    .sort((a, b) => b.count - a.count || a.nearest - b.nearest)
    .slice(0, max)
    .map(({ name, count, nearest }) => `${name}${count === 1 ? "" : ` x${count}`} (${nearest.toFixed(1)}${suffix})`)
    .join(", ");
}

/** The death place (`deathPlaces`) a pile lies at: the nearest within {@link DEATH_PLACE_RADIUS} in its dimension, the newest on a tie; null when none. */
export function placeOfPile(pile: LastDeath, snapshot: BotSnapshot): DeathPlace | null {
  if (!sameDimension(pile.dimension, snapshot.dimension)) return null;
  const near = deathPlaces(snapshot).filter((place) => distanceBetween(place.at, pile.position) <= DEATH_PLACE_RADIUS);
  return near.reduce<DeathPlace | null>((best, place) => (best === null || distanceBetween(place.at, pile.position) < distanceBetween(best.at, pile.position) ? place : best), null);
}

/**
 * What the deaths at a pile's place say (spec A4): `you died at that place 6 times, the last 0.2 game min ago (Oskar fell
 * from a high place)`; the age is `the last time` when the game age is unknown; no parenthesis without a cause, and none
 * at all when `causes` is false (the causes then read on the condition line). Null without a place.
 */
export function pileDeathsClause(pile: LastDeath, snapshot: BotSnapshot, causes = true): string | null {
  const place = placeOfPile(pile, snapshot);
  if (place === null) return null;
  const causesText = !causes || place.causes.length === 0 ? "" : ` (${place.causes.join("; ")})`;
  // An unknown game age leaves only the newest death known: no count and no age (spec A4, review N1).
  if (place.newestTicksAgo === null) return `you died at that place${causesText}`;
  const times = place.count === 1 ? "1 time" : `${place.count} times`;
  return `you died at that place ${times} in the last ${RECENT_DEATH_TICKS / TICKS_PER_MINUTE} game minutes, the last ${(place.newestTicksAgo / TICKS_PER_MINUTE).toFixed(1)} game min ago${causesText}`;
}

/** The trip deaths of the bot's recent trips for lost things (`FailedSteps.tripOutcomes`); null when none of them ended in death (spec D1). */
export function tripDeathsClause(outcomes: { readonly trips: number; readonly died: number }): string | null {
  if (outcomes.died < 1) return null;
  return `you died during or within ${DEATH_AFTER_TRIP_MINUTES} min after ${outcomes.died} of your ${outcomes.trips} ${outcomes.trips === 1 ? "trip" : "trips"} for lost things in the last ${FAILED_STEP_MINUTES} min`;
}

/** How many of the listed distances the since-clause names (the nearest ones, when there are more deaths). */
const SINCE_DISTANCES_NAMED = 3;

/** `21`, `21 and 47`, `21, 47 and 47`: a list of numbers in its words. */
function numberList(values: readonly number[]): string {
  if (values.length <= 1) return values.join("");
  return `${values.slice(0, -1).join(", ")} and ${values.at(-1)}`;
}

/**
 * The deaths after a pile's own, in this dimension and the game window (spec D1): `since the death that left them you died
 * 1 more time in this dimension in the last 20 game min, 21 blocks from them`, the distances of the deaths from the pile
 * (rounded, nearest first; over three deaths, `the nearest 21, 30 and 47 blocks from them`). Null when none came after it.
 * A later death of unknown game age cannot be placed in or out of the window: every death since the pile's is then
 * counted, and no window is claimed.
 */
export function sinceDeathClause(pile: LastDeath, snapshot: BotSnapshot): string | null {
  const after = Date.parse(pile.observedAt);
  const sincePile = (death: LastDeath): boolean => sameDimension(death.dimension, pile.dimension) && Date.parse(death.observedAt) > after;
  const all = (snapshot.recentDeaths ?? []).filter(sincePile);
  const ageUnknown = all.some((death) => death.worldTicksAgo === null);
  const later = ageUnknown ? all : recentDeathsInWindow(snapshot).filter(sincePile);
  if (later.length === 0) return null;
  const distances = later.map((death) => Math.round(distanceBetween(death.position, pile.position))).sort((a, b) => a - b);
  const times = later.length === 1 ? "1 more time" : `${later.length} more times`;
  const shown = later.length <= SINCE_DISTANCES_NAMED ? numberList(distances) : numberList(distances.slice(0, SINCE_DISTANCES_NAMED));
  const named = `${later.length <= SINCE_DISTANCES_NAMED ? "" : "the nearest "}${shown} ${shown === "1" ? "block" : "blocks"} from them`;
  const window = ageUnknown ? "" : ` in the last ${RECENT_DEATH_TICKS / TICKS_PER_MINUTE} game min`;
  return `since the death that left them you died ${times} in this dimension${window}, ${named}`;
}

/**
 * The label of the offer to go back for a pile's things (spec D1). Without a repeat in the bot's own record it is the bare
 * label. A repeat (2 or more deaths within {@link DEATH_PLACE_RADIUS} of the pile in the last window, or a death during or
 * just after one of its recent trips for lost things) adds the parts that are true, in this order: what the death lost,
 * the deaths at the pile, the trip deaths, what the bot carries now. Facts only: nothing is hidden or refused.
 */
export function pileOfferLabel(pile: LastDeath, snapshot: BotSnapshot, outcomes: { readonly trips: number; readonly died: number }): string {
  const label = "go back for your things";
  const near = recentDeathsInWindow(snapshot).filter((death) => distanceBetween(death.position, pile.position) <= DEATH_PLACE_RADIUS).length;
  if (near < 2 && outcomes.died === 0) return label;
  const parts: string[] = [];
  const lost = itemsLostAtDeath(pile.carried, snapshot.inventory);
  if (lost !== null) {
    const items = lost.reduce((sum, [, count]) => sum + count, 0);
    const age = pile.worldTicksAgo === null ? "" : ` ${Math.round(pile.worldTicksAgo / TICKS_PER_MINUTE)} game min ago`;
    parts.push(`you lost ${items} item${items === 1 ? "" : "s"} there${age}`);
  }
  if (near >= 2) parts.push(`you died ${near} times within ${DEATH_PLACE_RADIUS} blocks of it in the last ${RECENT_DEATH_TICKS / TICKS_PER_MINUTE} game min`);
  const trips = tripDeathsClause(outcomes);
  if (trips !== null) parts.push(trips);
  const carried = snapshot.inventory.reduce((sum, item) => sum + item.count, 0);
  parts.push(carried === 0 ? "you carry nothing" : `you carry ${carried} item${carried === 1 ? "" : "s"}`);
  return `${label} (${parts.join(", ")})`;
}

/**
 * The pile's place as the respawn prompt states it: its depth and cave, and the mobs recorded there at the death; null without a place.
 * A death with no hostile near names the pile's own recorded cause, quoted as data (spec A4); the other deaths at that place are not its causes.
 */
export function pilePlaceFact(pile: LastDeath): string | null {
  const place = pile.place;
  if (place === undefined) return null;
  const depth = depthText(place, pile.position);
  const cave = belowSurfaceText(place, pile.position) !== null && place.inCave === true ? ", in a cave" : "";
  const cause = pile.cause === null ? "" : promptFact(pile.cause, 60);
  const died = place.hostiles.length === 0
    ? `when you died there${cause === "" ? "" : ` (${JSON.stringify(cause)})`}, no hostile mob was within ${DEATH_PLACE_RADIUS} blocks`
    : `when you died there, hostile mobs within ${DEATH_PLACE_RADIUS} blocks: ${speciesList(place.hostiles, SPECIES_SHOWN, " blocks")}`;
  return depth === null ? died : `your things lie ${depth}${cave}; ${died}`;
}

/** The mobs the game shows around the pile now; null when the field is absent (an older runtime). */
export function pileNowFact(pile: LastDeath): string | null {
  if (pile.hostilesNow === undefined) return null;
  if (pile.hostilesNow === null) return "your things' place is not loaded now";
  if (pile.hostilesNow.length === 0) return `the game shows you no hostile mob within ${DEATH_PLACE_RADIUS} blocks of your things now`;
  return `hostile mobs within ${DEATH_PLACE_RADIUS} blocks of your things now: ${speciesList(pile.hostilesNow, SPECIES_SHOWN, " blocks from them")}`;
}

/** The bot carries no weapon: bare hands and no bow with arrows; null when armed or when the combat state is unknown. */
export function noWeaponFact(snapshot: BotSnapshot): string | null {
  const combat = snapshot.combat;
  if (combat === undefined || combat.melee !== null) return null;
  if (combat.bow !== null && combat.arrows > 0) return null;
  return "you carry no weapon (bare hands, no bow with arrows)";
}

/** Distance from a point to a clamped, three-dimensional straight segment. */
export function segmentDistance(start: Position, end: Position, point: Position): number {
  const dx = end.x - start.x, dy = end.y - start.y, dz = end.z - start.z;
  const length = dx * dx + dy * dy + dz * dz;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy + (point.z - start.z) * dz) / length));
  return Math.hypot(point.x - start.x - t * dx, point.y - start.y - t * dy, point.z - start.z - t * dz);
}

/** Count recent deaths on the straight way, excluding the pile's own place. */
export function deathsOnTheWay(snapshot: BotSnapshot, pile: LastDeath): number {
  if (!sameDimension(snapshot.dimension, pile.dimension)) return 0;
  return recentDeathsInWindow(snapshot).filter((death) =>
    distanceBetween(death.position, pile.position) > DEATH_PLACE_RADIUS
    && segmentDistance(snapshot.position, pile.position, death.position) <= DEATH_PLACE_RADIUS).length;
}

/** The newest recorded death at a death place's position (the place's founding death, `deathPlaces`); undefined when none. */
export function newestDeathAt(snapshot: BotSnapshot, at: Position): LastDeath | undefined {
  return (snapshot.recentDeaths ?? []).find((death) => sameDimension(death.dimension, snapshot.dimension) && distanceBetween(death.position, at) === 0);
}

/** The way home past a death place whose newest death has mobs now (spec D4): the nearest such place, or null. */
export function wayHomeFact(snapshot: BotSnapshot, home: Position): string | null {
  let nearest: { readonly distance: number; readonly groups: readonly HostileGroup[] } | null = null;
  for (const place of deathPlaces(snapshot)) {
    const groups = newestDeathAt(snapshot, place.at)?.hostilesNow;
    if (!groups || groups.length === 0) continue;
    const distance = segmentDistance(snapshot.position, home, place.at);
    if (distance > DEATH_PLACE_RADIUS) continue;
    if (nearest === null || distance < nearest.distance) nearest = { distance, groups };
  }
  return nearest === null ? null : `the game shows you these hostile mobs at the place you died on the straight way home: ${speciesList(nearest.groups, SPECIES_SHOWN, " blocks from that place")}`;
}
