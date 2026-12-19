// The animals in sight, as the food need and the work Situation word them (the game's mob category, never a name list).
import type { AnimalUse } from "./memory.ts";
import type { NearbyMob } from "./status-snapshot.ts";

/**
 * The loaded animals: the game's animal category and not hostile (some animal-type mobs, such as hoglin, are hostile;
 * with no `kind`, any mob not hostile). Snapshot order is kept.
 */
export function animalMobs(mobs: readonly NearbyMob[]): NearbyMob[] {
  return mobs.filter((mob) => !mob.hostile && (mob.kind === undefined || mob.kind === "animal"));
}

/**
 * What the bot learned a use gives, by animal kind: the newest use of the kind that gave something, its first gained item
 * (`shears gave white_wool`). `uses` is oldest first, as the agent keeps them; a kind with no use that gave something has no clause.
 */
export function learnedClauses(uses: readonly AnimalUse[]): Record<string, string> {
  const clauses: Record<string, string> = {};
  for (const { animal, item, gained } of uses) {
    const first = gained[0];
    if (first !== undefined) clauses[animal] = `${item} gave ${first.item}`;
  }
  return clauses;
}

/**
 * The loaded animals worded as the food hint and the work Situation word them: "3 cow 14 blocks away". With `uses` (what
 * each animal gives that the bot lacks, by animal), an animal with a use says it in parentheses and comes first; each group
 * keeps the snapshot order. With `learned` (what a use gave this bot before, {@link learnedClauses}), the clause comes last
 * inside the same parentheses and moves nothing. A use or clause of a mob that is no animal here is never shown.
 */
export function animalsNearby(mobs: readonly NearbyMob[], uses: Readonly<Record<string, string>> = {}, learned: Readonly<Record<string, string>> = {}): string[] {
  const useOf = (mob: NearbyMob): string => uses[mob.name] ?? "";
  const inParentheses = (mob: NearbyMob): string => [useOf(mob), learned[mob.name] ?? ""].filter((part) => part !== "").join("; ");
  const words = (mob: NearbyMob): string => `${mob.count} ${mob.name} ${Math.round(mob.distance)} blocks away${inParentheses(mob) === "" ? "" : ` (${inParentheses(mob)})`}`;
  const animals = animalMobs(mobs);
  return [...animals.filter((mob) => useOf(mob) !== ""), ...animals.filter((mob) => useOf(mob) === "")].map(words);
}
