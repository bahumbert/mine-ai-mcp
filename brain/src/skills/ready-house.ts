// The ready step a refusal of a small house names: the full blocks the bot carries that already cover a temporary house (build).
import { MAX_LISTED_BLOCKS, type Step } from "../actions.ts";
import type { MaterialCount } from "../building/blueprint.ts";
import { cheapHouseBlocks } from "../building/materials.ts";
import type { HousePlan } from "../building/plan.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";

/**
 * The wording of a refusal's ready step: the bench arm `house ready` of `.agent/bench/replay-l6fix.ts` (13 of 42 recorded
 * calls then sent a `build` with a list of blocks, against 0 of 42 with the refusal alone), letter for letter.
 */
export const READY_HOUSE = { lead: "; or now, a temporary house from the full blocks you carry: ", trail: " (improve_house swaps in your style's blocks later)", also: "; it also takes " };

/**
 * For a small house of her own refused for what she lacks: the `build` step the blocks she carries already cover (a list
 * of full blocks that stay in place), and the door and sign it still takes. Empty when only the door and the sign are
 * missing (the refusal already names them), when no carried blocks cover the house or when their kinds cannot be read.
 */
export async function readyHouseClause({ context, step, plan, inventory, missing, sign, at }: { context: SkillContext; step: Extract<Step, { skill: "build" }>; plan: HousePlan; inventory: BotSnapshot["inventory"]; missing: readonly MaterialCount[]; sign: string | null; at: Position | null }): Promise<string> {
  const door = plan.materials.door ?? plan.template.palette.door;
  // The ready step names no template: it builds the small house of her own style, which is what this refusal is for.
  if (step.template !== undefined || (step.size ?? "small") !== "small" || missing.every(({ item }) => item === door || item === sign)) return "";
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
