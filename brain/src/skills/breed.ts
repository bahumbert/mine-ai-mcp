// breed: feed two grown animals of a kind (`breed_animals`) and say what the runtime saw; the receipt goes on the result for the herd note (plan 2026-12-14-animal-breeding Task 10, Task 11).
import { breedAnimalsOutcomes, breedAnimalsResultSchema } from "#src/actions/breed-animals/contract.js";
import type { Step } from "../actions.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { receiptOf, resultOf } from "./single-action.ts";

/**
 * Runs `breed_animals` for the step's animal (and food when it names one); the runtime's refusals pass through as the
 * step's failure text, whatever fed so far. A done call hands its receipt on as `bred`: the herd note reads it, never the
 * text. A done call always has its young and its food (the runtime settles `succeeded` with both); an answer that does
 * not read as a receipt is still a done step.
 */
export async function breed(context: SkillContext, step: Extract<Step, { skill: "breed" }>, why: string): Promise<SkillResult> {
  const input = { animal: step.animal, ...(step.food !== undefined && { food: step.food }) };
  const outcome = await context.body.act("breed_animals", input, why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  const receipt = outcome.status === "succeeded" ? receiptOf(breedAnimalsResultSchema, outcome.result) : null;
  const doneLine = receipt !== null && receipt.young !== null && receipt.food !== null
    ? breedAnimalsOutcomes.done(receipt.animal, receipt.food, receipt.young.position, receipt.foodUnconfirmed)
    : `fed ${step.animal}`;
  const result = resultOf("breed_animals", outcome, doneLine);
  return result.status === "done" && receipt !== null ? { ...result, bred: receipt } : result;
}
