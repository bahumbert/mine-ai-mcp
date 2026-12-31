// The `build_structure` inputs of a house template's calls: shared by the template build driver, its signs driver and the
// tests (no `run` here).
import { builtBefore, partCells } from "#brain/skills/house-parts.ts";
import { callWorks, scaffoldReserve, stageCells } from "#brain/building/stage-progress.ts";
import type { HousePlan } from "#brain/building/plan.ts";
import type { ItemCount } from "#brain/runtime-client.ts";
import { DEFAULT_SCAFFOLD_BLOCKS } from "#src/survival/policy/contract.ts";

export interface PartInput {
  readonly blocks: readonly Record<string, unknown>[];
  readonly keep: readonly { x: number; y: number; z: number }[];
  /** `reserve_items` of the first pass: the scaffold a later stage stands on, kept by count (empty: none sent). */
  readonly reserve: readonly ItemCount[];
}

/**
 * What the brain's `buildStages` (brain/src/skills.ts) sends each stage as `reserve_items`, per stage: a stage that needs none
 * of its own (no reserve of its cells) and is not the last keeps what the cells of the later stages need to stand on
 * (`scaffoldReserve` over the stages after it, from none carried, with the scaffold list `build` leaves and the bill kept);
 * a stage with its own need, or the last, sends none.
 */
export function stageReserves(plan: HousePlan): ItemCount[][] {
  const kept = plan.bill.map((entry) => entry.item);
  const list = scaffoldListKeepingBill(plan);
  const reserveOf = (range: { readonly first: number; readonly last: number }) => scaffoldReserve(callWorks(plan, range, stageCells(plan, range)), plan.site.door.y, list, kept);
  return plan.stages.map((stage, index) => {
    if (index === plan.stages.length - 1 || reserveOf(stage).length > 0) return [];
    return reserveOf({ first: plan.stages[index + 1]!.first, last: plan.stages.at(-1)!.last });
  });
}

/**
 * What `buildParts` (brain/src/skills/house-parts.ts) sends for each call: its `partCells`, `keep` = every non-air cell
 * of earlier calls (sent only when the run has no protected region: `buildInput`), `reserve` = its stage's
 * (`stageReserves`) when `reserved`. A call with no such cell is null.
 */
export function partInputs(plan: HousePlan, reserved: boolean): (PartInput | null)[] {
  const reserves = reserved ? stageReserves(plan) : [];
  const { sent, lastPart } = partCells(plan.batches);
  return sent.map((batch, part) => {
    const blocks = batch.map(({ x, y, z, block, facing, half, axis }) => ({
      x, y, z, block_name: block,
      ...(facing !== undefined && { facing }),
      ...(half !== undefined && { half }),
      ...(axis !== undefined && { axis }),
    }));
    const stage = plan.stages.findIndex((entry) => part >= entry.first && part <= entry.last);
    return blocks.length === 0 ? null : { blocks, keep: builtBefore(plan.batches, part, lastPart), reserve: reserves[stage] ?? [] };
  });
}

/**
 * The `build_structure` input of a call. With the house's protected region (`region`, from `protectHouse`) every call of both
 * passes names it as `keep_region` and sends no `keep` list, as the brain's `build` does; without one the call sends its keep
 * list, and the audit pass (`auditing`) sends none. The audit pass sends no reserve either, as the brain's does.
 */
export const buildInput = (part: PartInput, auditing: boolean, region?: number) => ({
  blocks: part.blocks, remove_wrong_blocks: true,
  ...(region !== undefined ? { keep_region: region } : !auditing && part.keep.length > 0 && { keep: part.keep }),
  ...(!auditing && part.reserve.length > 0 && { reserve_items: part.reserve }),
});

/**
 * The scaffold list the brain leaves the runtime while it builds: the kinds the default policy admits minus the bill's own
 * (`withMaterialsKept`, brain/src/gathering.ts, around `build`): a block the house needs is never laid as scaffold, so the
 * bill's last cobblestone is not spent on a route.
 */
export function scaffoldListKeepingBill(plan: HousePlan): readonly string[] {
  const billKinds = plan.bill.map((entry) => entry.item);
  return DEFAULT_SCAFFOLD_BLOCKS.filter((block) => !billKinds.includes(block));
}
