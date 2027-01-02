// What a gathering keeps when a source refuses mid-round: the refused furnace inputs the rest of it smelts, and the setback that goes on.
import { describeMaterials } from "../building/blueprint.ts";
import { errorCode, type ItemCount } from "../runtime-client.ts";
import type { FailedGather, RoundOutcome, RoundState } from "./gather-materials.ts";
import { type Knowledge } from "./how-to-get.ts";
import { itemsNeeding } from "./made-from.ts";
import { carried, type Stacks } from "./stacks.ts";

/** Connect a failed source block to the asked crafts, using the drops learned during this gathering. */
export function unavailableItemsNote(block: string | undefined, bill: readonly ItemCount[], knowledge: Knowledge): string {
  if (block === undefined) return "";
  const inputs = [block, ...[...knowledge.source].filter(([, source]) => source === block).map(([item]) => item)];
  const needed = itemsNeeding(inputs, bill);
  return needed.length === 0 ? "" : `; ${block} is for ${describeMaterials(needed)}`;
}

/** Notes a failed round the gathering goes on from; its refusal heads a later failure, a hostile contact's never does. */
export function setback(state: RoundState, step: FailedGather, push = true, refused = errorCode(step.detail) !== "HOSTILE_CONTACT"): void {
  if (push) state.actions.push(`setback (${step.detail})`);
  if (refused) state.lastRefusal = step;
}

/**
 * A planned furnace input's source refused while some of that input is carried: the refusal is kept for the gathering
 * and the round is a setback, so the next rounds smelt what is carried (live 2026-12-09: 4 raw beef, no cow for a
 * fifth, none cooked). Never for an input the gathering itself asks for, nor twice for one input. A round of several hunts
 * (`step.refused`, plan 2026-12-21-meat-asks Task 2) keeps each refused input and goes on when any furnace input is carried.
 */
export function keepInputRefusal({ step, plan, state, knowledge }: RoundOutcome, inventory: Stacks): boolean {
  if (step.status !== "failed") return false;
  const refusedJobs = plan.smelt.filter(({ input }) => refusedSourceOf(input, step, plan, knowledge)
    && !knowledge.inputRefused.has(input) && !state.wanted.some(({ item }) => item === input));
  const furnaceCarried = plan.smelt.some(({ input }) => carried(inventory, input) > 0);
  const kept = step.refused === undefined ? refusedJobs.filter(({ input }) => carried(inventory, input) > 0).slice(0, 1)
    : furnaceCarried ? refusedJobs : [];
  // Asked items a furnace does not take (white_wool from sheep, in a round that also got beef): no hunt is planned for
  // them again, and the round's furnace jobs go on (review s10 S1, live-side the same as a furnace input's refusal).
  const unsmelted = step.refused === undefined || !furnaceCarried ? []
    : step.refused.filter((item) => state.wanted.some((entry) => entry.item === item) && !plan.smelt.some((job) => job.input === item));
  if (kept.length === 0 && unsmelted.length === 0) return false;
  for (const { input } of kept) knowledge.inputRefused.set(input, step);
  for (const item of unsmelted) knowledge.refusedItems.add(item);
  setback(state, step);
  return true;
}

/** Whether `step` is the refusal of `input`'s own source: its hunt's (listed in `refused`, or equal to the stored one), or its block proved exhausted. */
function refusedSourceOf(input: string, step: FailedGather, plan: RoundOutcome["plan"], knowledge: RoundOutcome["knowledge"]): boolean {
  if (step.refused?.includes(input) === true) return true;
  const hunted = knowledge.huntFailed.get(input);
  if (hunted?.status === "failed" && hunted.detail === step.detail) return true;
  return step.sourceExhausted !== undefined && step.sourceExhausted === step.unavailable
    && [...plan.collect.values()].some(({ block, drop }) => block === step.unavailable && (drop ?? block) === input);
}
