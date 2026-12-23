/** `breed_animals`' young: the wait for it, the herd count and the rest it sets (split out of `breed-animals.ts`). */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { observeMobAge } from "../../world/mob-age.js";
import { waitForServerPaced } from "../../world/server-paced.js";
import { BREED_RANGE, BREED_REST_TICKS, PAIR_RANGE, insideBox } from "./breed-pair.js";
import { BREED_LOVE_TICKS, type BreedPosition, type BreedWithin } from "./contract.js";
import { distanceBetween, positionOf, restMapOf, type Run, type Tally } from "./breed-run.js";

/** A young of the kind that was not loaded before the first send, flagged baby, within the pair range of a parent. */
export function findYoung(run: Run): Entity | null {
  const { bot, request, tally, baseline } = run;
  // A parent that walked on is read where it stands now; one that left is read where it was fed.
  const parents = tally.fedAnimals.map(({ id }, index) => (bot.entities[id]?.isValid ? positionOf(bot.entities[id]) : tally.parents[index]!));
  return Object.values(bot.entities).find((entity) =>
    entity.name === request.animal && entity.isValid && !baseline.has(entity.id) && observeMobAge(bot, entity) === "baby"
    && parents.some((parent) => distanceBetween(parent, entity.position) <= PAIR_RANGE)) ?? null;
}

/** Take back the feed counted before a send that did not happen or was refused. */
export function unsend(tally: Tally): void {
  tally.fed -= 1;
  tally.parents.pop();
  tally.fedAnimals.pop();
}

/** Grown and young animals of the kind within 16 blocks of a point (inside `within` when the call has one), as they stand now. */
export function countNear(bot: Bot, animal: string, at: BreedPosition, within?: BreedWithin): { readonly adults: number; readonly young: number } {
  const near = Object.values(bot.entities).filter((entity) =>
    entity.name === animal && entity.isValid && distanceBetween(at, entity.position) <= BREED_RANGE
    && (within === undefined || insideBox(entity.position, within)));
  return {
    adults: near.filter((entity) => observeMobAge(bot, entity) === "adult").length,
    young: near.filter((entity) => observeMobAge(bot, entity) === "baby").length,
  };
}

/** A young was seen: keep it in the receipt, count the herd around the first parent, and keep both parents resting. */
export function recordYoung(run: Run, young: Entity): void {
  const { bot, request, tally } = run;
  tally.young = { entityId: young.id, position: positionOf(young) };
  const near = countNear(bot, request.animal, tally.parents[0]!, request.within);
  tally.adultsNear = near.adults;
  tally.youngNear = near.young;
  const age = bot.time?.age ?? null;
  if (age === null) return;
  const rest = restMapOf(bot);
  for (const { key } of tally.fedAnimals) rest.set(key, age + BREED_REST_TICKS);
}

/** Wait for the young until the first parent's love span is over (world age, first hearts + 600), the server's age packets bounding it. */
export async function waitForYoung(run: Run): Promise<Entity | null> {
  const { bot, signal, tally } = run;
  const age = bot.time?.age ?? null;
  const left = tally.firstHeartsAge === null || age === null ? BREED_LOVE_TICKS : Math.max(0, tally.firstHeartsAge + BREED_LOVE_TICKS - age);
  await waitForServerPaced(bot, left, { signal, until: () => findYoung(run) !== null });
  return findYoung(run);
}
