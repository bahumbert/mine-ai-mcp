// breed: feed two grown animals of a kind (`breed_animals`) and say what the runtime saw; the receipt goes on the result for the herd note (plan 2026-12-14-animal-breeding Task 10, Task 11); near its pen the pair is picked inside the pen (Task 16).
import { breedAnimalsOutcomes, breedAnimalsResultSchema } from "#src/actions/breed-animals/contract.js";
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { planPen } from "../building/pen.ts";
import type { Position } from "../building/blueprint.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { receiptOf, resultOf } from "./single-action.ts";

/** How far from its pen's gate the bot stands for a breed to pick its pair inside the pen: 16 blocks, horizontally (the spec's range; `penInReach` measures the same way). */
const PEN_BREED_RANGE = 16;

/**
 * The pen's inside box for a breed of this kind: the bot is in the pen's dimension within {@link PEN_BREED_RANGE} blocks of its
 * gate, and the pen's last census holds the kind (adults or young). Null otherwise: the runtime then picks the pair anywhere near.
 */
async function penBoxFor(context: SkillContext, animal: string): Promise<{ readonly min: Position; readonly max: Position } | null> {
  const pen = context.pen?.() ?? null;
  const held = pen?.census?.animals.find((kind) => kind.name === animal);
  if (pen === null || held === undefined || held.adults + held.young === 0) return null;
  const status = await context.runtime.status();
  if (!sameDimension(status.dimension, pen.dimension)) return null;
  if (Math.hypot(status.position.x - pen.gate.x, status.position.z - pen.gate.z) > PEN_BREED_RANGE) return null;
  return planPen(pen.gate, pen.facing, pen.size, pen.gates ?? 1).inside;
}

/**
 * Runs `breed_animals` for the step's animal (and food when it names one); the runtime's refusals pass through as the
 * step's failure text, whatever fed so far. A done call hands its receipt on as `bred`: the herd note reads it, never the
 * text. A done call always has its young and its food (the runtime settles `succeeded` with both); an answer that does
 * not read as a receipt is still a done step.
 */
export async function breed(context: SkillContext, step: Extract<Step, { skill: "breed" }>, why: string): Promise<SkillResult> {
  const within = await penBoxFor(context, step.animal);
  const input = { animal: step.animal, ...(step.food !== undefined && { food: step.food }), ...(within !== null && { within }) };
  const outcome = await context.body.act("breed_animals", input, why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  const receipt = outcome.status === "succeeded" ? receiptOf(breedAnimalsResultSchema, outcome.result) : null;
  const doneLine = receipt !== null && receipt.young !== null && receipt.food !== null
    ? breedAnimalsOutcomes.done(receipt.animal, receipt.food, receipt.young.position, receipt.foodUnconfirmed)
    : `fed ${step.animal}`;
  const result = resultOf("breed_animals", outcome, doneLine);
  return result.status === "done" && receipt !== null ? { ...result, bred: receipt } : result;
}
