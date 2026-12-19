// Which two grown animals a breed step feeds: the nearest eligible pair that stands within PAIR_RANGE of each other.
import type { MobAge } from "../../world/mob-age.js";

/** Breeding reaches animals this far from the bot (blocks). */
export const BREED_RANGE = 16;
/**
 * Two parents must stand this close (blocks). Stopgap: 8 is the largest distance the contract check
 * `animal-breed-young` tried (2 and 8 blocks apart each gave a young, 30 of 30 pairs, facts/animals-breeding.md "Measured");
 * no larger distance is measured yet.
 */
export const PAIR_RANGE = 8;
/** Ticks a parent rests after a breed (game wiki value, unverified on the server: facts/animals-breeding.md). */
export const BREED_REST_TICKS = 6000;

export interface BreedCandidate {
  readonly id: number;
  readonly uuid: string;
  readonly age: MobAge;
  readonly distance: number;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
}

/** A box of whole cells, corners included (the pen's inside box): an animal in any part of a corner cell is inside. */
export interface BreedBox {
  readonly min: { readonly x: number; readonly y: number; readonly z: number };
  readonly max: { readonly x: number; readonly y: number; readonly z: number };
}

export interface PickedPair {
  readonly pair: readonly [BreedCandidate, BreedCandidate] | null;
  readonly adults: number;
  readonly young: number;
}

/** Whether a point stands inside the box: the same cell rule as `use_on_animals` (`within`, upper edge one cell past the max corner). */
export function insideBox(position: BreedCandidate["position"], box: BreedBox): boolean {
  return (
    position.x >= box.min.x &&
    position.x < box.max.x + 1 &&
    position.y >= box.min.y &&
    position.y < box.max.y + 1 &&
    position.z >= box.min.z &&
    position.z < box.max.z + 1
  );
}

function distanceBetween(a: BreedCandidate, b: BreedCandidate): number {
  return Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z);
}

/**
 * Pick the pair to feed. Counts the adults and young within BREED_RANGE (inside `within` when given). The pair is the
 * first unordered pair of eligible adults (not resting, distinct entities) within PAIR_RANGE of each other, in order
 * of their summed distance to the bot, then their entity ids. `rest` maps a parent's uuid to the world tick its rest
 * ends; a parent is resting while that tick is later than `now`.
 */
export function pickPair(
  candidates: readonly BreedCandidate[],
  rest: ReadonlyMap<string, number>,
  now: number,
  within?: BreedBox,
): PickedPair {
  const inRange = candidates.filter(
    (c) => c.distance <= BREED_RANGE && (within === undefined || insideBox(c.position, within)),
  );
  const adults = inRange.filter((c) => c.age === "adult");
  const young = inRange.filter((c) => c.age === "baby").length;
  const eligible = adults.filter((c) => !((rest.get(c.uuid) ?? -Infinity) > now));

  const pairs: { first: BreedCandidate; second: BreedCandidate }[] = [];
  for (let i = 0; i < eligible.length; i++) {
    for (let j = i + 1; j < eligible.length; j++) {
      const a = eligible[i];
      const b = eligible[j];
      if (a.id === b.id || distanceBetween(a, b) > PAIR_RANGE) continue;
      pairs.push(a.distance <= b.distance ? { first: a, second: b } : { first: b, second: a });
    }
  }
  pairs.sort(
    (x, y) =>
      x.first.distance + x.second.distance - (y.first.distance + y.second.distance) ||
      Math.min(x.first.id, x.second.id) - Math.min(y.first.id, y.second.id) ||
      Math.max(x.first.id, x.second.id) - Math.max(y.first.id, y.second.id),
  );
  const best = pairs[0];
  return {
    pair: best ? [best.first, best.second] : null,
    adults: adults.length,
    young,
  };
}
