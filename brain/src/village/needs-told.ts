// The caring needs a village card tells (L3): the shown needs a member can answer by bringing an item, narrowed to the families
// the bot still lacks. A home not built and a dark one have no family to bring; a needed armour piece is carried already.
import { ANSWERED_BY, type WeightedNeed } from "../caring.ts";
import { ARROWS_LOW, type CaringKind } from "../caring-finders.ts";
import { carriesFamily } from "../inventory-room.ts";
import type { BotSnapshot } from "../runtime-client.ts";

type Carried = readonly Pick<BotSnapshot["inventory"][number], "families" | "count">[];

/** A caring need as a card tells it: its kind and the families of it a member can still bring. */
export interface NeedTold {
  readonly kind: CaringKind;
  readonly families: readonly string[];
}

/**
 * Whether the bot holds enough of a family not to be brought it: food never (a meal runs out), what a launcher shoots from
 * the ranged finder's own bound, anything else from one item. The ranged table names the launcher first.
 */
function holdsEnough(kind: CaringKind, family: string, inventory: Carried): boolean {
  if (kind === "food") return false;
  if (kind !== "ranged" || family === ANSWERED_BY.ranged[0]) return carriesFamily(inventory, family);
  return inventory.filter((stack) => stack.families?.includes(family)).reduce((sum, stack) => sum + stack.count, 0) >= ARROWS_LOW;
}

/** The shown needs a card tells, each with the families still missing; a need with none left is not told. */
export function toldNeeds(needs: readonly WeightedNeed[], inventory: Carried): NeedTold[] {
  return needs.filter((need) => need.shown && need.kind !== "armour_unworn")
    .map((need) => ({ kind: need.kind, families: ANSWERED_BY[need.kind].filter((family) => !holdsEnough(need.kind, family, inventory)) }))
    .filter((told) => told.families.length > 0);
}

/** The set to tell again when it differs from the last one told, null when it is the same (its order, by urgency, is no change). */
export function toldChange(previous: readonly NeedTold[], next: readonly NeedTold[]): readonly NeedTold[] | null {
  const key = (set: readonly NeedTold[]) => set.map((told) => `${told.kind}:${told.families.join()}`).sort().join(";");
  return key(previous) === key(next) ? null : next;
}
