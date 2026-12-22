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
 * A loaded species as the bot may hunt it, its animals outside the bot's protected areas: `count` is how many they are,
 * `distance` and `position` are the nearest one's; null when every loaded one is protected (a penned animal is no food the
 * bot may take). The one reader of `protected` and `free`: whatever offers, names or counts animals to hunt goes through it.
 * The runtime's water count covers the penned ones too, so it is left out when some are protected.
 */
export function freeAnimals(mob: NearbyMob): NearbyMob | null {
  const { protected: penned = 0, free, inWater, ...species } = mob;
  if (penned <= 0) return mob;
  const count = mob.count - penned;
  if (count <= 0) return null;
  return { ...species, count, ...(free === undefined ? {} : { distance: free.distance, position: free.position }) };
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
 * inside the same parentheses and moves nothing. A use or clause of a mob that is no animal here is never shown. The
 * runtime's water count (`12 in water`, {@link waterClause}) follows the use, at every level of every line; its young and
 * breedable facts are not in this line: the goal and chat hint keep those words ({@link animalsWithFacts} is the work line).
 */
export function animalsNearby(mobs: readonly NearbyMob[], uses: Readonly<Record<string, string>> = {}, learned: Readonly<Record<string, string>> = {}): string[] {
  return animalLines(mobs, uses, learned, noFacts);
}

const noFacts = (): string[] => [];

/**
 * {@link animalsNearby} with the facts of each animal in its parentheses, after its uses and before its learned clause: the
 * young count (`1 young`), then the food a breedable kind eats (`eats your wheat_seeds`). A kind with no facts reads as before.
 */
export function animalsWithFacts(mobs: readonly NearbyMob[], uses: Readonly<Record<string, string>> = {}, learned: Readonly<Record<string, string>> = {}): string[] {
  return animalLines(mobs, uses, learned, animalFacts);
}

/** The facts the work line says of one animal: its young count, then the food it eats when it is breedable. */
function animalFacts(mob: NearbyMob): string[] {
  const young = (mob.young ?? 0) > 0 ? [`${mob.young} young`] : [];
  return [...young, ...(mob.breedable === undefined ? [] : [`eats your ${mob.breedable.food}`])];
}

/**
 * How many of the species' loaded animals have their feet in water, as the runtime counts them: `12 in water`. A fact the
 * brain cannot read from blocks; it says nothing about what to do. Empty for none, a zero or a count not above 0.
 */
export function waterClause(mob: NearbyMob): string {
  return mob.inWater !== undefined && mob.inWater > 0 ? `${mob.inWater} in water` : "";
}

/** The animal lines, animals with a use first; `facts` gives the parts that go between the use and the learned clause. */
function animalLines(
  mobs: readonly NearbyMob[],
  uses: Readonly<Record<string, string>>,
  learned: Readonly<Record<string, string>>,
  facts: (mob: NearbyMob) => readonly string[],
): string[] {
  const useOf = (mob: NearbyMob): string => uses[mob.name] ?? "";
  const inParentheses = (mob: NearbyMob): string => [useOf(mob), waterClause(mob), ...facts(mob), learned[mob.name] ?? ""].filter((part) => part !== "").join("; ");
  const words = (mob: NearbyMob): string => `${mob.count} ${mob.name} ${Math.round(mob.distance)} blocks away${inParentheses(mob) === "" ? "" : ` (${inParentheses(mob)})`}`;
  const animals = animalMobs(mobs);
  return [...animals.filter((mob) => useOf(mob) !== ""), ...animals.filter((mob) => useOf(mob) === "")].map(words);
}
