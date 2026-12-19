// pen-bring: the pen's bring, leads the animals of one kind near the bot into the pen (plan 2026-12-14-animal-farm-capture b6; split out of pen.ts by plan 2026-12-19 l6-review-b-fixes Task 4).
import { leadAnimalsOutcomes, leadAnimalsResultSchema, type LeadAnimalsReceipt } from "#src/actions/lead-animals/contract.js";
import type { PenPlan } from "../building/pen.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { receiptOf, resultOf } from "./single-action.ts";
import { cellText, fail, penInReach, planOf, save, type PenStep } from "./pen-note.ts";

/** The cell in the middle of the pen's inside, at its floor (an even side takes the lower of its two middle cells): where `lead_animals` leads the followers to. */
function insideCentre({ inside }: PenPlan): Position {
  return { x: Math.floor((inside.min.x + inside.max.x) / 2), y: inside.min.y, z: Math.floor((inside.min.z + inside.max.z) / 2) };
}

/** What a bring ended with, as facts: the runtime's own done line, the followers inside and outside the pen, and what the gates read at the end. */
function broughtText(receipt: LeadAnimalsReceipt): string {
  const outside = Math.max(0, receipt.followed - receipt.inside);
  const gates = receipt.gateOpen === true ? "a gate of your pen reads open" : receipt.gateOpen === false ? "the gates read shut" : "the gates were not read";
  const where = { x: Math.floor(receipt.at.x), y: Math.floor(receipt.at.y), z: Math.floor(receipt.at.z) };
  return `${leadAnimalsOutcomes.done(receipt.animal, receipt.followed, where, receipt.lost)}; ${receipt.inside} inside your pen${outside > 0 ? `, ${outside} outside` : ""}, ${gates}`;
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
  if (context.signal.aborted) return { status: "stopped" };
  if (outcome.status !== "succeeded") return resultOf("lead_animals", outcome, "");
  const receipt = receiptOf(leadAnimalsResultSchema, outcome.result);
  if (receipt === null) return { status: "done", detail: `led ${step.animal}; the runtime gave no counts` };
  const detail = broughtText(receipt);
  const now = context.pen?.() ?? null;
  if (now === null) return { status: "done", detail };
  const brought = { animal: step.animal, inside: receipt.inside, lost: receipt.lost, at: new Date().toISOString() };
  return { status: "done", detail: await save(context, { ...now, lastBrought: brought }) ? detail : `${detail}; the note of your pen could not be saved` };
}
