// use_on: use a carried item on the grown animals of a kind (`use_on_animals`), say what the game gave back and tell the agent what it learned (plan 2026-12-14-animal-farm-shearing f4).
import { useOnAnimalsOutcomes, useOnAnimalsResultSchema, type UseOnAnimalsReceipt } from "#src/actions/use-on-animals/contract.js";
import { sameDimension } from "../bot-data-sql.ts";
import { planPen } from "../building/pen.ts";
import type { Step } from "../actions.ts";
import type { KnownPen, PenCensus } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { fewerClause, gatesAfterVisit, visitBefore } from "./pen-visit.ts";
import { receiptOf, resultOf } from "./single-action.ts";

/** How near the bot stands to its pen's gate for `use_on` to work the pen's own animals (the spec's 16 blocks, on x and z). */
const PEN_REACH = 16;

/** Whether the pen's last census counts grown or young animals of the kind inside it. */
function countedInside(pen: KnownPen, animal: string): boolean {
  return pen.census?.animals.some((kind) => kind.name === animal && kind.adults + kind.young > 0) ?? false;
}

/**
 * The pen and its inside box, when the bot is within {@link PEN_REACH} of its gate and the last census counts the kind inside:
 * `use_on_animals` then reaches the animals of its own pen (a protected region it otherwise leaves alone), and the step
 * reads and shuts the pen's gates after it. Null otherwise.
 */
async function insideOwnPen(context: SkillContext, animal: string): Promise<{ readonly pen: KnownPen; readonly box: { readonly min: Position; readonly max: Position } } | null> {
  const pen = context.pen?.() ?? null;
  if (pen === null || !countedInside(pen, animal)) return null;
  const status = await context.runtime.status();
  if (!sameDimension(pen.dimension, status.dimension)) return null;
  const away = Math.hypot(status.position.x - pen.gate.x, status.position.z - pen.gate.z);
  return away <= PEN_REACH ? { pen, box: planPen(pen.gate, pen.facing, pen.size, pen.gates ?? 1).inside } : null;
}

/**
 * What a use in the pen says after it: the gates read and shut from outside ({@link gatesAfterVisit}), the pen counted again, and the animals
 * gone from it named ({@link fewerClause}; the use kills none, so none are expected gone). Null when a stop came while the gates were shut:
 * the step is then stopped. Plan 2026-12-19 l6-review-b-fixes Task 3 (review s2 B1, second site).
 */
async function penAfterUse(context: SkillContext, pen: KnownPen, before: PenCensus | null): Promise<string | null> {
  const gates = await gatesAfterVisit(context, pen);
  if ("stopped" in gates) return null;
  const after = (await context.penCensus?.()) ?? { kind: "no_pen" as const };
  return context.signal.aborted ? null : `; ${gates.clause}${fewerClause(before, after, null)}`;
}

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

/**
 * Runs `use_on_animals` for the step's animal and item; the runtime's refusals pass through as the step's failure. A done
 * use that gained items is told to the agent (`rememberAnimalUse`), from the runtime's confirmed `gained` only: a use that
 * gave nothing, a failed one and a stopped one tell nothing, so an older note stays. Near its pen with the kind counted
 * inside, the call takes the pen's inside box as `within` ({@link insideOwnPen}), reads the pen's census before, and after
 * the call (done or failed, its status stays its own) shuts the pen's gates and says so, with the animals gone ({@link penAfterUse}).
 */
export async function useOn(context: SkillContext, step: Extract<Step, { skill: "use_on" }>, why: string): Promise<SkillResult> {
  const own = await insideOwnPen(context, step.animal);
  if (context.signal.aborted) return { status: "stopped" };
  const before = own === null ? null : await visitBefore(context);
  if (context.signal.aborted) return { status: "stopped" };
  const outcome = await context.body.act("use_on_animals", { animal: step.animal, item: step.item, ...(own !== null && { within: own.box }) }, why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  const receipt = outcome.status === "succeeded" ? receiptOf(useOnAnimalsResultSchema, outcome.result) : null;
  if (receipt !== null && receipt.gained.length > 0) context.rememberAnimalUse?.({ animal: step.animal, item: step.item, gained: receipt.gained });
  const result = resultOf("use_on_animals", outcome, receipt === null ? `used ${step.item} on ${step.animal}` : describeReceipt(receipt));
  if (own === null || result.status === "stopped") return result; // `resultOf` answers done or failed only; its declared type also holds `stopped`, which narrows the detail below
  const visit = await penAfterUse(context, own.pen, before);
  return visit === null ? { status: "stopped" } : { ...result, detail: `${result.detail}${visit}` };
}
