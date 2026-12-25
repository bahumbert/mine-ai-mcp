// The refusal of a new house for what its first stage lacks: what to fetch, and the house the carried blocks already cover.
import { MAX_LISTED_BLOCKS, type Step } from "../actions.ts";
import { billOfMaterials, type MaterialCount } from "../building/blueprint.ts";
import { cheapHouseBlocks } from "../building/materials.ts";
import type { HousePlan } from "../building/plan.ts";
import { callWorks, missingForStage, scaffoldNeed, stageCells } from "../building/stage-progress.ts";
import type { FirstStepChoices } from "../building/templates.ts";
import { billShortfall } from "../relations/items.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { signToFetch } from "./claim-sign.ts";

/** A bill with one of the sign to fetch when one must be: the first stage's (what the refusal asks), or the house's whole one (what its result keeps). */
function signedBill(bill: readonly MaterialCount[], sign: string | null): readonly MaterialCount[] {
  return sign === null ? bill : [...bill, { item: sign, count: 1 }];
}

/**
 * The wording of a refusal's ready step: the bench arm `house ready` of `.agent/bench/replay-l6fix.ts` (13 of 42 recorded
 * calls then sent a `build` with a list of blocks, against 0 of 42 with the refusal alone), letter for letter.
 */
const READY_HOUSE = { lead: "; or now, a temporary house from the full blocks you carry: ", trail: " (improve_house swaps in your style's blocks later)", also: "; it also takes " };

/**
 * For a small house of her own refused for what she lacks: the `build` step the blocks she carries already cover (a list
 * of full blocks that stay in place), and the door and sign it still takes. Empty when only the door and the sign are
 * missing (the refusal already names them), when no carried blocks cover the house or when their kinds cannot be read.
 */
async function readyHouseClause({ context, step, plan, inventory, missing, sign, at }: { context: SkillContext; step: Extract<Step, { skill: "build" }>; plan: HousePlan; inventory: BotSnapshot["inventory"]; missing: readonly MaterialCount[]; sign: string | null; at: Position | null }): Promise<string> {
  const door = plan.materials.door ?? plan.template.palette.door;
  // The ready step names no template: it builds the small house of her own style, which is what this refusal is for.
  // It names no `as` either, so a house built "as" something gets none: it would be a home.
  if (step.as !== undefined || step.template !== undefined || (step.size ?? "small") !== "small" || missing.every(({ item }) => item === door || item === sign)) return "";
  let cheap: ReturnType<typeof cheapHouseBlocks>;
  try {
    const kinds = await context.runtime.blockKinds(inventory.map((stack) => stack.name));
    cheap = cheapHouseBlocks(plan.template, inventory, (name) => kinds[name], MAX_LISTED_BLOCKS);
  } catch {
    return "";
  }
  if (!("blocks" in cheap)) return "";
  const ready = JSON.stringify({ skill: "build", structure: "house", size: "small", own: true, materials: cheap.blocks, ...(at !== null && at) });
  const takes = [cheap.door ? null : `1 ${cheap.styleDoor}`, sign === null ? null : `1 ${sign}`].filter((item) => item !== null);
  return `${READY_HOUSE.lead}${ready}${READY_HOUSE.trail}${takes.length === 0 ? "" : READY_HOUSE.also + takes.join(", ")}`;
}

/** What {@link firstStageRefusal} reads of the build so far. */
interface NewHouse {
  readonly context: SkillContext;
  readonly step: Extract<Step, { skill: "build" }>;
  readonly plan: HousePlan;
  readonly what: string;
  readonly snapshot: BotSnapshot;
  readonly own: boolean;
  readonly at: Position | null;
  readonly untracked: string;
  readonly again: FirstStepChoices;
  readonly site: string;
}

/** The refusal of a new house whose first stage cannot be built with what is carried, with the bills the step's record keeps; null when it can. */
export async function firstStageRefusal({ context, step, plan, what, snapshot, own, at, untracked, again, site }: NewHouse): Promise<SkillResult | null> {
  // Only what the first stage needs, named as the step that fetches it: get_items adds to what she carries, so asking
  // for the whole bill fetched it twice and filled her inventory (live 2026-10-02).
  // And what it needs to stand on, when some of its cells are out of reach of the ground (the whole bill is kept off the scaffold list while the house is built).
  const first = stageCells(plan, plan.stages[0]!);
  // The selected sign is added to the first stage's bill without crafting during construction; a house with no sign cell asks none.
  const sign = plan.sign === null ? null : await signToFetch(context.runtime);
  const bill = billOfMaterials(first);
  const { missing, owedNote } = billShortfall(signedBill(bill, sign), snapshot.inventory, context.owed?.() ?? []);
  const scaffold = scaffoldNeed(callWorks(plan, plan.stages[0]!, first), plan.site.door.y, snapshot.inventory, snapshot.policy?.scaffoldBlocks, plan.bill.map((entry) => entry.item));
  if (missing.length === 0 && scaffold === null) return null;
  // The step the blocks she carries already cover, for a small house of her own (the refusal's ready step of the bench arm).
  const ready = missing.length > 0 && own ? await readyHouseClause({ context, step, plan, inventory: snapshot.inventory, missing, sign, at }) : "";
  // The house's whole bill (and sign) goes with the refusal: the step's record keeps it, its work keeps the names. The refused stage's own bill says when the build can start.
  return { status: "failed", detail: `${missingForStage(plan, 0, what, { missing, owedNote, scaffold }, { fresh: true, newSite: untracked, again })}${ready}`, site, bill: signedBill(plan.bill, sign), stageBill: signedBill(bill, sign) };
}
