// Making one of its own houses the home (set_home): the house it stands in, else the nearest door within reach.
import { SET_HOME_RANGE } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { boxOfHouse } from "../building/house-facts.ts";
import { ownDoorKey } from "../memory-places.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { distanceBetween } from "./positions.ts";
import { placeText } from "#src/world/place-text.js";

export { SET_HOME_RANGE };

/** An own house with its record, as the skill reads it. */
type OwnHouse = KnownPlace & { readonly house: NonNullable<KnownPlace["house"]> };

/** Whether its protected box holds the cell under the bot's feet. */
export function holdsFeet(place: OwnHouse, feet: Position): boolean {
  const { min, max } = boxOfHouse(place.house);
  const [x, y, z] = [feet.x, feet.y, feet.z].map(Math.floor) as [number, number, number];
  return x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z;
}

/**
 * Whether a house is the home's: the same door in the same dimension (names repeat, so a name never tells). A note
 * with no dimension (an older one) is in the home's, as every reader treats it.
 */
export function isHomeHouse(home: HomeRecord | null | undefined, door: Position, dimension: string | undefined): boolean {
  return home !== null && home !== undefined && home.door.x === door.x && home.door.y === door.y && home.door.z === door.z && (dimension === undefined || sameDimension(home.dimension, dimension));
}

/**
 * Writes whether a small home's door hangs, as a read of its doorway shows it, in the home record and in the house's
 * place (review 2026-12-24 level6-fixes s6 F2). Hung: its door is never dug and the home is never shut with blocks.
 * Not hung: a loaded doorway held no door, so the home is one with no door again.
 */
export function markHomeHung(records: Pick<SkillContext, "home" | "setHome" | "ownHouses" | "remember">, door: Position, dimension: string | undefined, hung = true): void {
  const differs = (house: { readonly hung?: boolean }) => (house.hung === true) !== hung;
  const marked = <House extends { readonly hung?: boolean }>({ hung: _was, ...house }: House) => ({ ...house, ...(hung && { hung }) });
  const home = records.home?.() ?? null;
  if (home !== null && differs(home.house) && isHomeHouse(home, door, dimension)) records.setHome?.({ ...home, house: marked(home.house) });
  for (const place of records.ownHouses?.() ?? []) {
    const house = place.house;
    if (house?.starter !== true || !differs(house) || house.door.x !== door.x || house.door.y !== door.y || house.door.z !== door.z) continue;
    if (dimension === undefined || house.dimension === undefined || sameDimension(house.dimension, dimension)) records.remember?.({ ...place, house: marked(house) });
  }
}

/**
 * Every own house it knows, for `set_home` to choose among: the latest note of each door, and the home from its record
 * under its house name (its learned copy, and a copy under the "your home: ..." entry, are never listed twice).
 */
export function ownHousesOf(places: readonly KnownPlace[], home: HomeRecord | null): KnownPlace[] {
  const byDoor = new Map<string, KnownPlace>();
  for (const place of places) {
    const key = ownDoorKey(place);
    if (key !== null && !isHomeHouse(home, place.house!.door, place.house!.dimension)) byDoor.set(key, place);
  }
  const { x, y, z } = home?.door ?? { x: 0, y: 0, z: 0 };
  const homeHouse: KnownPlace[] = home === null ? [] : [{ name: home.name, detail: `door ${x} ${y} ${z} facing ${home.facing}`, own: true, house: { ...home.house, dimension: home.dimension } }];
  return [...byDoor.values(), ...homeHouse];
}

/** A home given up stays a place of its own, as improved so far (its record held the latest state; its older notes did not). */
export function rememberFormerHome(context: Pick<SkillContext, "remember">, previous: HomeRecord): void {
  context.remember?.({ name: previous.name, detail: `door ${previous.door.x} ${previous.door.y} ${previous.door.z} facing ${previous.facing}`, own: true, house: { ...previous.house, dimension: previous.dimension } });
}

/**
 * Makes the house of its own it stands in its home, else the nearest one whose door is within {@link SET_HOME_RANGE}
 * blocks, in this dimension. The home is then the house `improve_house` works on first and the one the places list names.
 */
export async function setHome(context: SkillContext): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  const own = (context.ownHouses?.() ?? []).filter((place): place is OwnHouse => place.own === true && place.house !== undefined);
  if (own.length === 0) return { status: "failed", detail: "you have built no house of your own" };
  const here = own.filter((place) => place.house.dimension === undefined || sameDimension(place.house.dimension, snapshot.dimension));
  if (here.length === 0) return { status: "failed", detail: `you have no house of your own in this dimension (${snapshot.dimension.replace(/^minecraft:/u, "")})` };
  const byDistance = here.map((place) => ({ place, distance: distanceBetween(snapshot.position, place.house.door) })).sort((a, b) => a.distance - b.distance);
  const chosen = byDistance.find(({ place }) => holdsFeet(place, snapshot.position)) ?? byDistance.find(({ distance }) => distance <= SET_HOME_RANGE);
  if (chosen === undefined) {
    const { place, distance } = byDistance[0]!;
    return { status: "failed", detail: `no house of yours within ${SET_HOME_RANGE} blocks; the nearest is ${place.name} ${Math.ceil(distance)} blocks away (door ${placeText(place.house.door)})` };
  }
  const { place } = chosen;
  const { door, facing } = place.house;
  const dimension = place.house.dimension ?? snapshot.dimension;
  const previous = context.home?.() ?? null;
  if (!isHomeHouse(previous, door, dimension)) {
    if (previous !== null) rememberFormerHome(context, previous);
    const { min, max } = boxOfHouse(place.house);
    context.setHome?.({ name: place.name, door, facing, dimension, min, max, house: { ...place.house, dimension }, ...(previous?.moved === true && { moved: true }) });
  }
  return { status: "done", detail: `this is your home now: ${place.name}, door ${placeText(door)}` };
}
