// breed: feed two grown animals of a kind (`breed_animals`) and say what the runtime saw; the receipt goes on the result for the herd note (plan 2026-12-14-animal-breeding Task 10, Task 11); `in: "pen"` picks the pair inside the pen, and says why when it cannot (plan 2026-12-19-l6-review-b-fixes Task 10, s1 F1).
import { breedAnimalsOutcomes, breedAnimalsResultSchema } from "#src/actions/breed-animals/contract.js";
import type { Step } from "../actions.ts";
import type { PenCensus } from "../memory.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { penInsideNear, type PenBox } from "./pen-box.ts";
import { receiptOf, resultOf } from "./single-action.ts";

/**
 * What `in: "pen"` decided: `within` is the pen's box only when the bot is near the pen and a fresh census holds two grown of the kind;
 * `census` is the fresh read when one was made; `unused` is the words why the pen was not used. Without `in` all three are null.
 */
export type PenChoice = { readonly within: PenBox | null; readonly census: PenCensus | null; readonly unused: string | null };

const NO_CHOICE: PenChoice = { within: null, census: null, unused: null };

function notUsed(why: string, census: PenCensus | null = null): PenChoice {
  return { within: null, census, unused: why };
}

/**
 * The pen's inside box for a breed with `in: "pen"`: the bot is near the pen (`penInsideNear`), and a fresh census of the pen
 * holds two grown of the kind. Without `in` the pen is not read at all. The saved census is not used: the pair is in the pen now.
 */
export async function penChoice(context: SkillContext, step: Extract<Step, { skill: "breed" }>): Promise<PenChoice> {
  if (step.in !== "pen") return NO_CHOICE;
  const near = await penInsideNear(context);
  if ("why" in near) return notUsed(near.why);
  const answer = (await context.penCensus?.()) ?? { kind: "not_loaded" as const };
  if (answer.kind === "not_loaded") return notUsed("your pen is not in view now");
  if (answer.kind === "failed") return notUsed("the read of your pen failed");
  if (answer.kind === "no_pen") return notUsed("you have no pen");
  const grown = answer.census.animals.find((kind) => kind.name === step.animal)?.adults ?? 0;
  if (grown < 2) return notUsed(`your pen holds ${grown} grown ${step.animal}: two are needed`, answer.census);
  return { within: near.box, census: answer.census, unused: null };
}

/**
 * Runs `breed_animals` for the step's animal (and food when it names one); the runtime's refusals pass through as the
 * step's failure text, whatever fed so far. A done call hands its receipt on as `bred`: the herd note reads it, never the
 * text. A done call always has its young and its food (the runtime settles `succeeded` with both); an answer that does
 * not read as a receipt is still a done step. A `in: "pen"` the pen could not serve is said after the call's own text
 * (`"in":"pen" not used`), and the pair is then picked near the bot.
 */
export async function breed(context: SkillContext, step: Extract<Step, { skill: "breed" }>, why: string): Promise<SkillResult> {
  const choice = await penChoice(context, step);
  if (context.signal.aborted) return { status: "stopped" };
  const input = {
    animal: step.animal,
    ...(step.food !== undefined && { food: step.food }),
    ...(choice.within !== null && { within: choice.within }),
  };
  const outcome = await context.body.act("breed_animals", input, why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  const receipt = outcome.status === "succeeded" ? receiptOf(breedAnimalsResultSchema, outcome.result) : null;
  const doneLine = receipt !== null && receipt.young !== null && receipt.food !== null
    ? breedAnimalsOutcomes.done(receipt.animal, receipt.food, receipt.young.position, receipt.foodUnconfirmed, receipt.foodHeld === true)
    : `fed ${step.animal}`;
  const result = resultOf("breed_animals", outcome, doneLine);
  if (result.status === "stopped") return result;
  const said = choice.unused === null ? result : { ...result, detail: `${result.detail}; "in":"pen" not used: ${choice.unused}` };
  return said.status === "done" && receipt !== null ? { ...said, bred: receipt } : said;
}
