/** The nearest grown animal of a kind that a call may use, and the words that tell the model where it is. */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { Position3 } from "../utils/index.js";
import { observeMobAge } from "./mob-age.js";

/** The nearest grown animal: its distance from the origin and the cell it stands in. */
export interface GrownAnimalSpot {
  readonly distance: number;
  readonly at: { readonly x: number; readonly y: number; readonly z: number };
}

/**
 * A valid, grown (adult) entity: the only kind a use or a refusal names. An entity whose age `observeMobAge` reads as
 * "unknown" is neither named nor counted as skipped.
 */
export const isGrownAnimal = (bot: Bot, animal: Entity | undefined): animal is Entity =>
  animal !== undefined && animal.isValid && observeMobAge(bot, animal) === "adult";

/**
 * `nearest` is null when no allowed grown animal is loaded (the nearest allowed one, at any distance); `skipped` counts the
 * grown ones within `reach` of `from` that `allowed` refused.
 */
export interface NearestGrownAnimal {
  readonly nearest: GrownAnimalSpot | null;
  readonly skipped: number;
}

/** The loaded grown animals of the kind, nearest to `from` first among those `allowed` accepts. */
export function nearestGrownAnimal(
  bot: Bot,
  animal: string,
  from: Position3,
  reach: number,
  allowed: (entity: Entity) => boolean,
): NearestGrownAnimal {
  const distanceFrom = (position: Position3) => Math.hypot(position.x - from.x, position.y - from.y, position.z - from.z);
  const grown = Object.values(bot.entities).filter((entity) => entity.name === animal && isGrownAnimal(bot, entity));
  const usable = grown.filter(allowed).sort((a, b) => distanceFrom(a.position) - distanceFrom(b.position));
  const skipped = grown.filter((entity) => distanceFrom(entity.position) <= reach && !allowed(entity)).length;
  const first = usable[0];
  if (first === undefined) return { nearest: null, skipped };
  const { x, y, z } = first.position;
  return {
    nearest: { distance: distanceFrom(first.position), at: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) } },
    skipped,
  };
}

/** The clause after a refusal: the nearest allowed grown animal, else how many were refused, else that none is loaded. */
export function nearestGrownClause(animal: string, found: NearestGrownAnimal, boxed: boolean): string {
  const { nearest, skipped } = found;
  if (nearest !== null) {
    const { x, y, z } = nearest.at;
    return `; the nearest grown ${animal} loaded${boxed ? " inside the box" : ""} is ${Math.round(nearest.distance)} blocks away at ${x} ${y} ${z}`;
  }
  if (skipped > 0) return `; ${skipped} grown ${animal} loaded, none that this call may use`;
  return "; none loaded";
}
