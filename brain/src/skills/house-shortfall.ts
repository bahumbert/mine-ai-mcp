// What a build stops for want of blocks: a stage's, and the final check's (whatever a call places is in its bill).
import { billOfMaterials, cellsCountedOnce, type MaterialCount, type WorldCell } from "../building/blueprint.ts";
import type { HousePlan } from "../building/plan.ts";
import { finalCheckCells, missingForStage, stageCells, stagesBuilt, type StageShortfall } from "../building/stage-progress.ts";
import type { FirstStepChoices } from "../building/templates.ts";
import { billShortfall } from "../relations/items.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { withDoorWords } from "./house-materials.ts";

/** A stage whose blocks are not carried, told by {@link stageRefusal}: `start` is the first stage of this call, `remaining` the bill the house takes from it. */
interface StageStop {
  readonly start: number;
  readonly index: number;
  readonly what: string;
  readonly shortfall: StageShortfall;
  readonly again: FirstStepChoices;
  readonly remaining: readonly MaterialCount[];
  /** The cells of the stage still to place. */
  readonly cells: readonly WorldCell[];
}

/** The stop before stage `index`: `failed` when this call built no stage before it, else `done` naming the last stage built. */
export function stageRefusal(plan: HousePlan, { start, index, what, shortfall, again, remaining, cells }: StageStop): SkillResult {
  return index === start
    ? { status: "failed", detail: missingForStage(plan, index, what, shortfall, { fresh: false, again }), bill: remaining, stageBill: billOfMaterials(cells) }
    : { status: "done", goesOn: `stage ${index}`, detail: stagesBuilt(plan, start, index, shortfall, again) };
}

/** What the house takes when the call that ends in the final check built no stage: `bill`, counted from call `first` on. */
export interface Unbuilt {
  readonly bill: readonly MaterialCount[];
  readonly first: number;
}

/**
 * The final check's stop: the blocks of the house's cells not read as standing (`finalCheckCells`) must be carried, else
 * the step ends before any is placed, naming the first stage the bag no longer covers with what that stage lacks (the next
 * build names the next one). With `unbuilt` it is `failed` as a first stage's refusal is, keeping its bill and the cells
 * not standing before it. Without (this call built stages) it is `done`, the part done being the last stage: the record
 * keeps its last part, so the repeat checks that part again and bills these cells. Null when the bag covers every stage:
 * the final check places them. `stopped` when a cancel came during the reads of a house with cells to bill (with none,
 * `buildParts` answers the cancel before it sends anything).
 */
export async function billFinalCheck(context: SkillContext, house: { readonly plan: HousePlan; readonly namedDoor: string | undefined }, what: string, again: FirstStepChoices, unbuilt: Unbuilt | null): Promise<SkillResult | null> {
  const { plan } = house;
  const cells = await finalCheckCells(plan, context.runtime);
  if (cells.length === 0) return null;
  const status = await context.runtime.status();
  if (context.signal.aborted) return { status: "stopped" };
  const owed = context.owed?.() ?? [];
  const upTo: WorldCell[] = [];
  for (const [index, stage] of plan.stages.entries()) {
    const inStage = new Set(stageCells(plan, stage));
    const lacking = cells.filter((cell) => inStage.has(cell));
    upTo.push(...lacking);
    const { missing, owedNote } = billShortfall(billOfMaterials(upTo), status.inventory, owed);
    if (missing.length === 0) continue;
    const shortfall = { missing, owedNote, scaffold: null };
    const detail = missingForStage(plan, index, what, shortfall, { fresh: false, again });
    const stop: SkillResult = unbuilt === null
      ? { status: "done", goesOn: `stage ${plan.stages.length}`, detail }
      : { status: "failed", detail, bill: withCellsBefore(plan, unbuilt, cells), stageBill: billOfMaterials(lacking) };
    return withDoorWords(context, stop, house, shortfall, again, status.inventory);
  }
  return null;
}

/** `unbuilt`'s bill with the blocks of the `cells` not standing before its first call. */
function withCellsBefore(plan: HousePlan, { bill, first }: Unbuilt, cells: readonly WorldCell[]): MaterialCount[] {
  const later = new Set(cellsCountedOnce(plan.batches).slice(first).flat());
  const counts = new Map(bill.map(({ item, count }) => [item, count]));
  for (const { item, count } of billOfMaterials(cells.filter((cell) => !later.has(cell)))) counts.set(item, (counts.get(item) ?? 0) + count);
  return [...counts].map(([item, count]) => ({ item, count }));
}
