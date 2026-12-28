// Another member's warehouse in the place of this bot's unfinished one, told from what the bot knows: its places note
// and its village rows. A replaced warehouse is not to be finished, so every text that would name a step on it asks here.
import { isVillageWarehouse } from "../../../src/world/protected-regions.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";

interface KnownWarehouse {
  readonly builder: string;
  readonly door: Position;
}

/**
 * Another member's warehouse this bot knows, by its note (`known`) or by its village row (the older word of its own can
 * stay in the note); null with none.
 */
export function otherWarehouse(self: string, known: KnownWarehouse | null, areas: readonly ProtectedArea[]): KnownWarehouse | null {
  if (known !== null && !sameOwner(known.builder, self)) return known;
  const row = areas.find((area) => isVillageWarehouse(area) && !sameOwner(area.owner, self));
  return row?.plot === undefined ? null : { builder: row.owner, door: row.plot.centre };
}

/** Whether `house` is this bot's warehouse that another member's replaced for the village. */
export function isReplacedWarehouse(house: Pick<UnfinishedHouse, "as"> | null | undefined, self: string, known: KnownWarehouse | null, areas: readonly ProtectedArea[]): boolean {
  return house?.as === "warehouse" && otherWarehouse(self, known, areas) !== null;
}

/** {@link otherWarehouse} from what a skill's context tells. */
export function otherWarehouseFromSkill(context: SkillContext): KnownWarehouse | null {
  return otherWarehouse(context.self ?? "", context.villageMove?.warehouse?.known() ?? null, context.areas ?? []);
}

/** {@link isReplacedWarehouse} from what a skill's context tells. */
export function isReplacedFromSkill(context: SkillContext, house: Pick<UnfinishedHouse, "as"> | null | undefined): boolean {
  return house?.as === "warehouse" && otherWarehouseFromSkill(context) !== null;
}
