// pen-bring: the pen's bring, leads the animals of one kind near the bot into the pen (plan 2026-12-14-animal-farm-capture b6; split out of pen.ts by plan 2026-12-19 l6-review-b-fixes Task 4).
import { leadAnimalsOutcomes, leadAnimalsResultSchema, type LeadAnimalsReceipt } from "#src/actions/lead-animals/contract.js";
import type { PenPlan } from "../building/pen.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { receiptOf } from "./single-action.ts";
import { afterGoalOf, answered, stepOf } from "./step-outcome.ts";
import { cellText, fail, penInReach, planOf, save, type PenStep } from "./pen-note.ts";

/** The cell in the middle of the pen's inside, at its floor (an even side takes the lower of its two middle cells): where `lead_animals` leads the followers to. */
function insideCentre({ inside }: PenPlan): Position {
  return { x: Math.floor((inside.min.x + inside.max.x) / 2), y: inside.min.y, z: Math.floor((inside.min.z + inside.max.z) / 2) };
}

/**
 * What a bring ended with, as facts: the followers inside the pen, the ones that stayed outside, the lost ones, and what the
 * gates read at the end. No cell: the model acts on the pen, not on a coordinate. The runtime's pen line serves a read gate;
 * a gate not read (rare) is said here, since the runtime has no form for it.
 */
function broughtText(receipt: LeadAnimalsReceipt): string {
  const outside = Math.max(0, receipt.followed - receipt.inside);
  if (receipt.gateOpen === null) return `led ${receipt.inside} ${receipt.animal} into the pen (${receipt.lost} lost${outside > 0 ? `, ${outside} outside` : ""}); the gates were not read`;
  return leadAnimalsOutcomes.donePen(receipt.animal, receipt.inside, outside, receipt.lost, receipt.gateOpen);
}

/**
 * Leads the animals of one kind near the bot into its pen (`lead_animals`, plan 2026-12-14-animal-farm-capture b6): the
 * pen's inside centre, its gates and its inside as the box. The runtime's refusals (a pen too small or too large, none near,
 * no food) pass through as the step's failure text. A done call keeps its counts on the note as `lastBrought`: the note as it
 * stands after the call (a census read meanwhile stays), never the one the step started with.
 */
export async function bringPen(context: SkillContext, step: PenStep): Promise<SkillResult> {
  const kept = await penInReach(context);
  if ("status" in kept) return kept;
  if (step.animal === undefined) return fail('bring needs "animal": which kind to lead into your pen');
  if (kept.state !== "ready") return fail(`your pen at ${cellText(kept.gate)} is still being built: pen build finishes it`);
  if (context.signal.aborted) return { status: "stopped" };
  const plan = planOf(kept);
  context.progress?.(`leading my ${step.animal} into the pen`);
  const outcome = await context.body.act("lead_animals", { animal: step.animal, to: insideCentre(plan), gates: plan.gates, box: plan.inside }, `Lead the ${step.animal} near me into my pen.`, { signal: context.signal });
  // A stop after the lead answered is read after the answer (plan 2026-12-20-goal-met-reads-done Task 6a): the animals were led, so the counts stand.
  if (context.signal.aborted && !answered(outcome)) return { status: "stopped" };
  if (outcome.status !== "succeeded") return stepOf("lead_animals", outcome, "");
  const receipt = receiptOf(leadAnimalsResultSchema, outcome.result);
  const after = afterGoalOf(outcome.result);
  const afterText = after === null ? "" : `; after it: ${after}`;
  if (receipt === null) return { status: "done", detail: `led ${step.animal}; the runtime gave no counts${afterText}` };
  const detail = `${broughtText(receipt)}${afterText}`;
  const now = context.pen?.() ?? null;
  if (now === null) return { status: "done", detail };
  const brought = { animal: step.animal, inside: receipt.inside, lost: receipt.lost, at: new Date().toISOString() };
  return { status: "done", detail: await save(context, { ...now, lastBrought: brought }) ? detail : `${detail}; the note of your pen could not be saved` };
}
