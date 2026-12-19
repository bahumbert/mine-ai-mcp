// use_on: use a carried item on the grown animals of a kind (`use_on_animals`), say what the game gave back and tell the agent what it learned (plan 2026-12-14-animal-farm-shearing f4).
import { useOnAnimalsOutcomes, useOnAnimalsResultSchema, type UseOnAnimalsReceipt } from "#src/actions/use-on-animals/contract.js";
import type { Step } from "../actions.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { resultOf } from "./single-action.ts";

/**
 * What the runtime observed, as the step's done text: its done line, then what is still to do about it. No table says what
 * an item does to an animal; the text only reports the receipt.
 */
function describeReceipt(receipt: UseOnAnimalsReceipt): string {
  return [
    useOnAnimalsOutcomes.done(receipt.item, receipt.animal, receipt.used, receipt.gained),
    ...(receipt.unchanged > 0 ? [`${receipt.unchanged} of them gave nothing and were not tried again`] : []),
    ...(receipt.onGround > 0 ? [`${receipt.onGround} dropped items are still on the ground: pick_up_items takes them`] : []),
    ...(receipt.unknown > 0 ? ["the answer to the last use was not seen: look at your inventory and the ground"] : []),
  ].join("; ");
}

/** The receipt of a done call, null when the runtime's answer does not read as one (the step is still done: the game did answer). */
function receiptOf(result: unknown): UseOnAnimalsReceipt | null {
  const parsed = useOnAnimalsResultSchema.safeParse({ ...(typeof result === "object" && result !== null ? result : {}), status: "succeeded" });
  if (!parsed.success || parsed.data.status !== "succeeded") return null;
  const { status: _status, ...receipt } = parsed.data;
  return receipt;
}

/**
 * Runs `use_on_animals` for the step's animal and item; the runtime's refusals pass through as the step's failure. A done
 * use that gained items is told to the agent (`rememberAnimalUse`), from the runtime's confirmed `gained` only: a use that
 * gave nothing, a failed one and a stopped one tell nothing, so an older note stays.
 */
export async function useOn(context: SkillContext, step: Extract<Step, { skill: "use_on" }>, why: string): Promise<SkillResult> {
  const outcome = await context.body.act("use_on_animals", { animal: step.animal, item: step.item }, why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  const receipt = outcome.status === "succeeded" ? receiptOf(outcome.result) : null;
  if (receipt !== null && receipt.gained.length > 0) context.rememberAnimalUse?.({ animal: step.animal, item: step.item, gained: receipt.gained });
  return resultOf("use_on_animals", outcome, receipt === null ? `used ${step.item} on ${step.animal}` : describeReceipt(receipt));
}
