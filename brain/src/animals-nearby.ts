// The animals in sight, as the food need and the work Situation word them (the game's mob category, never a name list).
import type { NearbyMob } from "./status-snapshot.ts";

/**
 * The loaded animals: the game's animal category and not hostile (some animal-type mobs, such as hoglin, are hostile;
 * with no `kind`, any mob not hostile). Snapshot order is kept.
 */
export function animalMobs(mobs: readonly NearbyMob[]): NearbyMob[] {
  return mobs.filter((mob) => !mob.hostile && (mob.kind === undefined || mob.kind === "animal"));
}

/**
 * The loaded animals worded as the food hint and the work Situation word them: "3 cow 14 blocks away". With `uses` (what
 * each animal gives that the bot lacks, by animal), an animal with a use says it in parentheses and comes first; each group
 * keeps the snapshot order. A use of a mob that is no animal here is never shown.
 */
export function animalsNearby(mobs: readonly NearbyMob[], uses: Readonly<Record<string, string>> = {}): string[] {
  const useOf = (mob: NearbyMob): string => uses[mob.name] ?? "";
  const words = (mob: NearbyMob): string => `${mob.count} ${mob.name} ${Math.round(mob.distance)} blocks away${useOf(mob) === "" ? "" : ` (${useOf(mob)})`}`;
  const animals = animalMobs(mobs);
  return [...animals.filter((mob) => useOf(mob) !== ""), ...animals.filter((mob) => useOf(mob) === "")].map(words);
}
