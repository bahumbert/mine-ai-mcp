// breed: feed two grown animals of a kind (`breed_animals`) and say what the runtime saw; the receipt goes on the result for the herd note (plan 2026-12-14-animal-breeding Task 10, Task 11); `in: "pen"` picks the pair inside the pen, and says why when it cannot (plan 2026-12-19-l6-review-b-fixes Task 10, s1 F1).
import { breedAnimalsOutcomes, breedAnimalsResultSchema, type BreedAnimalsReceipt } from "#src/actions/breed-animals/contract.js";
import type { Step } from "../actions.ts";
import type { ActOutcome } from "../body.ts";
import type { KnownPen, PenCensus } from "../memory.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { penInsideNear, type PenBox } from "./pen-box.ts";
import { penStep } from "./pen-note.ts";
import { fewerClause, gatesAfterVisit } from "./pen-visit.ts";
import { receiptOf, resultOf } from "./single-action.ts";
import { answered } from "./step-outcome.ts";

/**
 * What `in: "pen"` decided: `within` is the pen's box only when the bot is near the pen and a fresh census holds two grown of the kind;
 * `pen` is the pen note that box is of (the visit shuts its gates); `census` is the fresh read when one was made; `unused` is the words
 * why the pen was not used. Without `in` all four are null.
 */
export type PenChoice = { readonly within: PenBox | null; readonly pen: KnownPen | null; readonly census: PenCensus | null; readonly unused: string | null };

const NO_CHOICE: PenChoice = { within: null, pen: null, census: null, unused: null };

function notUsed(why: string, census: PenCensus | null = null): PenChoice {
  return { within: null, pen: null, census, unused: why };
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
  return { within: near.box, pen: near.pen, census: answer.census, unused: null };
}

/**
 * Runs `breed_animals` for the step's animal (and food when it names one); the runtime's refusals pass through as the
 * step's failure text, whatever fed so far. A done call hands its receipt on as `bred`: the herd note reads it, never the
 * text. A done call always has its young and its food (the runtime settles `succeeded` with both); an answer that does
 * not read as a receipt is still a done step. A `in: "pen"` the pen could not serve is said after the call's own text
 * (`"in":"pen" not used`), and the pair is then picked near the bot. A breed that went into the pen ends by reading and shutting its
 * gates (`visitClauses`; plan 2026-12-19 l6-review-b-fixes Task 12, s2 B1).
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
  const receipt = outcome.status === "succeeded" ? receiptOf(breedAnimalsResultSchema, outcome.result) : null;
  const doneLine = receipt !== null && receipt.young !== null && receipt.food !== null
    ? breedAnimalsOutcomes.done(receipt.animal, receipt.food, receipt.young.position, receipt.foodUnconfirmed, receipt.foodHeld === true)
    : `fed ${step.animal}`;
  const result = resultOf("breed_animals", outcome, doneLine);
  if (result.status === "stopped") return result;
  // A stop after the call answered is read after the answer (plan 2026-12-20-goal-met-reads-done Task 6a): the young were born, so the step is done with its receipt and the pen visit is not run.
  if (context.signal.aborted && !answered(outcome)) return { status: "stopped" };
  if (choice.pen !== null && context.signal.aborted) return withPenNote(choice, stoppedBeforeVisit(outcome, result, choice.pen), receipt);
  const visited = choice.pen === null ? result : await visitClauses(context, choice.pen, choice.census, outcome, result);
  if (visited.status === "stopped") return visited;
  return withPenNote(choice, visited, receipt);
}

/** The step's answer with the words of a pen `in: "pen"` could not serve, and the receipt of a done call handed on as `bred`. */
function withPenNote(choice: PenChoice, visited: Exclude<SkillResult, { status: "stopped" }>, receipt: BreedAnimalsReceipt | null): SkillResult {
  const said = choice.unused === null ? visited : { ...visited, detail: `${visited.detail}; "in":"pen" not used: ${choice.unused}` };
  return said.status === "done" && receipt !== null ? { ...said, bred: receipt } : said;
}

/** What a breed in the pen says when a stop came once the call had answered and its food was put away: the gates and the pen were not read after it. */
const penNotChecked = (pen: KnownPen): string => `the pen was not checked after: stopped; ${penStep(pen, "build")} checks and shuts the gates`;
/** What a breed in the pen says when the food may still be in the bot's hand: the gates are not shut, the herd would follow. */
const foodMayStillBeHeld = (pen: KnownPen): string => `the gates of your pen were not shut: the food may still be in your hand, so the animals would follow you out; put it away, then ${penStep(pen, "build")} shuts them`;
/** What a breed in the pen says when a survival reflex or a death took the body: nothing is sent to the gates now. */
const bodyTakenOver = (pen: KnownPen): string => `the gates of your pen were not read: your body was taken over; ${penStep(pen, "build")} checks and shuts them`;
/** The runtime's codes of the refusals it returns before the run and before `stowFood`, with no `foodHeld` (`breed-animals.ts:297,310`); `BREED_NO_FOOD` is also `foodGone`'s code, told apart by `foodHeld`. */
const REFUSED_BEFORE_ENTRY: readonly string[] = ["BREED_NO_PAIR", "BREED_NO_FOOD_TAG", "BREED_NO_FOOD"];

/**
 * How a breed call that sent `within` ended, decided in this order and from the outcome, never the text: `taken` (a cancel that is not
 * ours: a reflex or a death took the body; its result carries `foodHeld: false` too, so the status comes first), `never_entered` (the
 * body refused it, or the runtime refused it before the run with no `foodHeld`), `put_away` (it ran, `foodHeld` false), `held` (it ran
 * and `foodHeld` is true or was not told). `foodHeld` is read with the action's own union: a failed or cancelled result carries `error`,
 * which `receiptOf` (the done variant) does not accept.
 */
function endOf(outcome: ActOutcome): "taken" | "never_entered" | "put_away" | "held" {
  if (outcome.status === "cancelled") return "taken";
  const foodHeld = breedAnimalsResultSchema.safeParse(outcome.result).data?.foodHeld;
  if (outcome.status === "refused" || (foodHeld === undefined && outcome.code !== null && REFUSED_BEFORE_ENTRY.includes(outcome.code))) return "never_entered";
  return foodHeld === false ? "put_away" : "held";
}

/**
 * The end of a breed that sent `within` and answered, then a stop: the visit is not run (no walk, no gate read, no census), and the answer says what
 * that leaves, by `endOf`: food still held says the herd would follow (`foodMayStillBeHeld`), food put away says the pen was not checked, a call
 * that never entered adds nothing.
 */
function stoppedBeforeVisit(outcome: ActOutcome, result: Exclude<SkillResult, { status: "stopped" }>, pen: KnownPen): Exclude<SkillResult, { status: "stopped" }> {
  const end = endOf(outcome);
  if (end === "never_entered" || end === "taken") return result;
  return { ...result, detail: `${result.detail}; ${end === "held" ? foodMayStillBeHeld(pen) : penNotChecked(pen)}` };
}

/**
 * The end of a breed that sent `within` (the bot may have gone into the pen): a walk in opens a gate and does not shut it. Four ends
 * (`endOf`): a body taken over reads and sends nothing and says so; a call that never entered adds nothing; with the food put away the
 * gates are read and shut and the pen is counted again for the animals that left; with the food held or not told nothing is walked (a walk
 * out with the food in hand makes the herd follow through the open gate) and the answer says why. A stop, also after the second census read,
 * returns `stopped`, the gates as they are. The status of the call stays its own.
 */
async function visitClauses(context: SkillContext, pen: KnownPen, before: PenCensus | null, outcome: ActOutcome, result: Exclude<SkillResult, { status: "stopped" }>): Promise<SkillResult> {
  const end = endOf(outcome);
  if (end === "never_entered") return result;
  if (end === "taken") return { ...result, detail: `${result.detail}; ${bodyTakenOver(pen)}` };
  if (end === "held") return { ...result, detail: `${result.detail}; ${foodMayStillBeHeld(pen)}` };
  const gates = await gatesAfterVisit(context, pen);
  if ("stopped" in gates) return { status: "stopped" };
  const after = (await context.penCensus?.()) ?? { kind: "not_loaded" as const };
  if (context.signal.aborted) return { status: "stopped" };
  return { ...result, detail: `${result.detail}; ${gates.clause}${fewerClause(before, after, null)}` };
}
