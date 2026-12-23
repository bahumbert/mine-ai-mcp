// A pending restock of a gathering: the kept items a craft used up that are still short, and the collects held near for it.
import { shortfall } from "../building/blueprint.ts";
import type { BotRuntime, ItemCount } from "../runtime-client.ts";
import type { Knowledge } from "./how-to-get.ts";
import { planRound, type RoundFacts } from "./plan-round.ts";
import type { Stacks } from "./stacks.ts";

/**
 * The kept stock a craft raised `wanted` above the bill and that is still short: the restock still to do. Only raised
 * items count, so a kept item a smelt or a meal burns (coal, food) is not restocked by a craft's raise.
 */
export function restockShort(wanted: readonly ItemCount[], bill: readonly ItemCount[], keep: readonly ItemCount[], inventory: Stacks): ItemCount[] {
  const raised = new Set(wanted.filter((entry) => !bill.some((asked) => asked.item === entry.item && asked.count >= entry.count)).map(({ item }) => item));
  return shortfall(keep.filter(({ item }) => raised.has(item)), inventory);
}

/**
 * While something is `short` to restock: the collects the asked items need at any depth of their recipes, planned without
 * it. Only these go far (spec l6d-s7 S2). `asked`: the bill's items not carried. Null when nothing is short, or when no
 * plan covers the asked items.
 */
export async function askedCollectsWhileRestocking(runtime: BotRuntime, short: readonly ItemCount[], asked: readonly ItemCount[], inventory: Stacks, knowledge: Knowledge, facts: RoundFacts): Promise<ReadonlySet<string> | null> {
  if (short.length === 0) return null;
  // Fewer blocks need a lost tool's class here than in the round's own plan, so this plan must not settle what is lost.
  const apart = { ...knowledge, lost: new Set(knowledge.lost), lostItems: new Map(knowledge.lostItems) };
  const plan = await planRound(runtime, asked, inventory, apart, facts);
  return typeof plan === "string" ? null : new Set(plan.collect.keys());
}
