// Adds the learned use-on clause (from the animal_use notes) to a fetch or hunt answer.
import type { SkillContext, SkillResult } from "../skills.ts";
import { carried } from "./stacks.ts";

/**
 * A fetch or hunt answer (done or failed) for an item that one of this bot's `animal_use` notes gained, while the note's used
 * item is carried, ends with the learned fact, one clause per (used item, item) pair: ` (shears: use_on takes white_wool
 * without a kill)` (plan 2026-12-14-animal-farm-shearing f5). A fact from the notes only, no advice and no item named here;
 * a stopped answer, no note, or an inventory that cannot be read leaves the answer as it is.
 */
export async function withUseOnClause(context: Pick<SkillContext, "runtime" | "animalUseNotes">, items: readonly string[], result: SkillResult): Promise<SkillResult> {
  if (result.status === "stopped") return result;
  const pairs = new Map<string, { readonly used: string; readonly item: string }>();
  for (const note of context.animalUseNotes?.() ?? []) {
    for (const { item } of note.gained) if (items.includes(item)) pairs.set(`${note.item} ${item}`, { used: note.item, item });
  }
  if (pairs.size === 0) return result;
  const inventory = (await context.runtime.status().catch(() => null))?.inventory;
  if (inventory === undefined) return result;
  const clauses = [...pairs.values()].filter(({ used }) => carried(inventory, used) > 0).map(({ used, item }) => ` (${used}: use_on takes ${item} without a kill)`);
  return clauses.length === 0 ? result : { ...result, detail: `${result.detail}${clauses.join("")}` };
}
