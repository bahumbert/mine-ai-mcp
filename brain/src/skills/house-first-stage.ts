// The refusal of a new house for what its first stage lacks: what to fetch, the door words, and the small home the carried blocks already cover.
import type { Step } from "../actions.ts";
import { billOfMaterials } from "../building/blueprint.ts";
import type { HousePlan } from "../building/plan.ts";
import { callWorks, missingForStage, scaffoldNeed, stageCells } from "../building/stage-progress.ts";
import type { FirstStepChoices } from "../building/templates.ts";
import { billShortfall } from "../relations/items.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { signedBill, signToFetch } from "./claim-sign.ts";
import { withDoorWords } from "./house-materials.ts";
import { starterOffer } from "./small-home-build.ts";

/** What {@link firstStageRefusal} reads of the build so far. */
interface NewHouse {
  readonly context: SkillContext;
  readonly step: Extract<Step, { skill: "build" }>;
  readonly plan: HousePlan;
  readonly what: string;
  readonly snapshot: BotSnapshot;
  readonly own: boolean;
  readonly untracked: string;
  /** The door the step named, for the door words a refusal ends with (`withDoorWords`). */
  readonly namedDoor: string | undefined;
  readonly again: FirstStepChoices;
  readonly site: string;
}

/**
 * The refusal of a new house whose first stage is not carried, with the bills the step's record keeps; null when it is.
 * Only what that stage needs, named as the step that fetches it: get_items adds to what she carries, so asking for the
 * whole bill fetched it twice and filled her inventory (live 2026-10-02). And what it needs to stand on, when some of its
 * cells are out of reach of the ground (the whole bill is kept off the scaffold list while the house is built).
 */
export async function firstStageRefusal({ context, step, plan, what, snapshot, own, untracked, namedDoor, again, site }: NewHouse): Promise<SkillResult | null> {
  const first = stageCells(plan, plan.stages[0]!);
  // The selected sign is added to the first stage's bill without crafting during construction; a house with no sign cell asks none.
  const sign = plan.sign === null ? null : await signToFetch(context.runtime);
  const bill = billOfMaterials(first);
  const { missing, owedNote } = billShortfall(signedBill(bill, sign), snapshot.inventory, context.owed?.() ?? []);
  const scaffold = scaffoldNeed(callWorks(plan, plan.stages[0]!, first), plan.site.door.y, snapshot.inventory, snapshot.policy?.scaffoldBlocks, plan.bill.map((entry) => entry.item));
  if (missing.length === 0 && scaffold === null) return null;
  // The starter step the blocks she carries cover, for an own house while she has no home (spec 2026-12-24-small-homes D6).
  // The step names no `as`, so a house built "as" something gets none: it would be a home.
  const ready = missing.length > 0 && own && step.as === undefined && plan.template.structure === "house" ? await starterOffer(context, snapshot) : "";
  // The house's whole bill (and sign) goes with the refusal: the step's record keeps it, its work keeps the names. The refused stage's own bill says when the build can start.
  const refused = await withDoorWords(context, { status: "failed", detail: missingForStage(plan, 0, what, { missing, owedNote, scaffold }, { fresh: true, newSite: untracked, again }), site, bill: signedBill(plan.bill, sign), stageBill: signedBill(bill, sign) }, { plan, namedDoor }, { missing, scaffold }, again, snapshot.inventory);
  // Last, after the door words: they are about this house, the starter step is about another one.
  return refused.status === "failed" ? { ...refused, detail: `${refused.detail}${ready}` } : refused;
}
