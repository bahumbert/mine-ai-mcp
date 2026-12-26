// The weapon rule of the goal's trade line (plan 2026-12-24-wild-trade-a2 Task 10b): while a need for a weapon, a bow,
// armour or food is open, a bot is asked in that line only for what answers it.
import { ANSWERED_BY, craftsArmour, type CaringKind, type WeightedNeed } from "../caring.ts";
import { BodyDown } from "../body-down.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { OpportunitySource } from "./house-opportunities.ts";

/** The need whose families answer `need` when no trade is put beside it, else null. Shown or not is no matter. */
function holdsTradeBack({ kind, urgency, basic }: WeightedNeed, snapshot: BotSnapshot): CaringKind | null {
  if (kind === "gear_craftable") return craftsArmour(snapshot) ? "armour_unworn" : null;
  // A bow short of arrows and food a little short are lacks a trade may go beside.
  const holds = kind === "weapon" || kind === "armour_unworn" || (kind === "ranged" && basic) || (kind === "food" && urgency === 1);
  return holds ? kind : null;
}

/** The items that answer the open needs which hold a trade back; null with no such need. A family not read answers none. */
export async function answeringItems(source: Pick<OpportunitySource, "runtime" | "log">, snapshot: BotSnapshot, needs: readonly WeightedNeed[]): Promise<ReadonlySet<string> | null> {
  const open = needs.flatMap((need) => holdsTradeBack(need, snapshot) ?? []);
  if (open.length === 0) return null;
  try {
    const members = await Promise.all([...new Set(open.flatMap((kind) => ANSWERED_BY[kind]))].map((family) => source.runtime.itemFamily(family)));
    return new Set(members.flat());
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    source.log(`could not tell what answers its open needs: ${String(error)}`);
    return new Set();
  }
}
