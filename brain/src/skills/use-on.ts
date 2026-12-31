// use_on: use a carried item on the grown animals of a kind (`use_on_animals`), say what the game gave back and tell the agent what it learned (plan 2026-12-14-animal-farm-shearing f4).
import { runtimeFailureSchema } from "#src/actions/action.js";
import { useOnAnimalsOutcomes, useOnAnimalsResultSchema, type UseOnAnimalsReceipt } from "#src/actions/use-on-animals/contract.js";
import type { Step } from "../actions.ts";
import type { ActOutcome } from "../body.ts";
import type { KnownPen, PenCensus } from "../memory.ts";
import { homeHereIn, setDownWordsFor } from "../set-down-words.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { usableWarehouse } from "../village/warehouse.ts";
import { penInsideNear, type PenBox } from "./pen-box.ts";
import { penStep } from "./pen-note.ts";
import { afterPenCall, visitBefore, type VisitEnd } from "./pen-visit.ts";
import { receiptOf, resultOf } from "./single-action.ts";
import { answered } from "./step-outcome.ts";

/** Whether a census counts grown or young animals of the kind inside the pen. */
function counts(census: PenCensus, animal: string): boolean {
  return census.animals.some((kind) => kind.name === animal && kind.adults + kind.young > 0);
}

/** Whether the pen's saved note counts grown or young animals of the kind inside it (the fallback when no fresh read is made). */
function countedInside(pen: KnownPen, animal: string): boolean {
  return pen.census ? counts(pen.census, animal) : false;
}

/**
 * The pen, its inside box and the census read before the use, when the bot is near its gate ({@link penInsideNear}) and the kind is
 * counted inside: `use_on_animals` then reaches the animals of its own pen (a protected region it otherwise leaves alone), and the
 * step reads and shuts the pen's gates after it. Near the gate the pen is read fresh first: that read decides, and the saved note
 * decides only when the read did not load. Null otherwise.
 */
async function insideOwnPen(context: SkillContext, animal: string): Promise<{ readonly pen: KnownPen; readonly box: PenBox; readonly before: PenCensus | null } | null> {
  const near = await penInsideNear(context);
  if (!("box" in near)) return null;
  const fresh = await visitBefore(context);
  if (fresh !== null) return counts(fresh, animal) ? { ...near, before: fresh } : null;
  return countedInside(near.pen, animal) ? { ...near, before: null } : null;
}

/** What a use says of a pen when a stop came once the call had answered: the gates and the pen were not read after it. */
const penNotChecked = (pen: KnownPen, named: string): string => `${named} was not checked after: stopped; ${penStep(pen, "build")} checks and shuts its gates`;
/** The runtime's codes of the refusals it returns before the run (`use-on-animals.ts` `useOnAnimalsCall`). */
const REFUSED_BEFORE_ENTRY: readonly string[] = ["USE_NOT_AN_ANIMAL", "USE_NOT_CARRIED"];

/**
 * How a use call ended ({@link VisitEnd}), from the outcome, never the text: `taken` (a cancel that is not ours), `never_entered`
 * (refused before the run), `held` (`foodHeld` true: the item is a food of the kind and no hotbar slot took it; or untold, the call
 * having ended with no result of the action's own: nothing shows the food was put away), else `put_away` (the action tells `foodHeld`
 * for every food of the kind, so an item its result says nothing of is not one).
 */
function endOf(outcome: ActOutcome): VisitEnd {
  if (outcome.status === "cancelled") return "taken";
  if (outcome.status === "refused" || (outcome.code !== null && REFUSED_BEFORE_ENTRY.includes(outcome.code))) return "never_entered";
  if (outcome.result === undefined || runtimeFailureSchema.safeParse(outcome.result).success) return "held";
  return useOnAnimalsResultSchema.safeParse(outcome.result).data?.foodHeld === true ? "held" : "put_away";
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
 * gave nothing, a failed one and a stopped one tell nothing, so an older note stays. Near its pen the step reads the pen's
 * census first; when that read (or, if it did not load, the pen's note) counts the kind inside, the call takes the pen's
 * inside box as `within` ({@link insideOwnPen}), and after the call (done or failed, its status stays its own) shuts the
 * gates of that pen, and of a pen of its own the bot ends in with no `within`, and says so ({@link afterPenCall}).
 */
export async function useOn(context: SkillContext, step: Extract<Step, { skill: "use_on" }>, why: string): Promise<SkillResult> {
  const own = await insideOwnPen(context, step.animal);
  const outcome = await context.body.act("use_on_animals", { animal: step.animal, item: step.item, ...(own !== null && { within: own.box }) }, why, { signal: context.signal });
  // A stop after the call answered is read after the answer (plan 2026-12-20-goal-met-reads-done Task 6a): the uses were made and their gains are told; only the pen visit is not run.
  if (context.signal.aborted && !answered(outcome)) return { status: "stopped" };
  const receipt = outcome.status === "succeeded" ? receiptOf(useOnAnimalsResultSchema, outcome.result) : null;
  if (receipt !== null && receipt.gained.length > 0) context.rememberAnimalUse?.({ animal: step.animal, item: step.item, gained: receipt.gained });
  const result = resultOf("use_on_animals", outcome, receipt === null ? `used ${step.item} on ${step.animal}` : describeReceipt(receipt));
  if (result.status === "stopped") return result; // `resultOf` answers done or failed only; its declared type also holds `stopped`
  return await afterPenCall(context, { end: endOf(outcome), sent: own, notChecked: penNotChecked }, await withSetDownWords(context, step.item, result));
}

type DoneOrFailed = Extract<SkillResult, { status: "done" | "failed" }>;

/**
 * A failed use of a carried item of a kind no step sets down says how it is set down (set-down-words.ts): the words follow the
 * refusal's text and replace none of it.
 */
async function withSetDownWords(context: SkillContext, item: string, result: DoneOrFailed): Promise<DoneOrFailed> {
  if (result.status !== "failed") return result;
  // Read after the use: a read that fails keeps the refusal as it is, so the pen's gates are still checked after it (pen-visit.ts).
  const after = await context.runtime.status().catch(() => null);
  if (after === null) return result;
  const words = setDownWordsFor(after.inventory.filter((stack) => stack.name === item), homeHereIn(context.home?.() ?? null, after.dimension), usableWarehouse(context.villageMove?.warehouse, context.areas ?? [], after.dimension) !== null);
  return words === null ? result : { ...result, detail: `${result.detail}; ${words}` };
}
