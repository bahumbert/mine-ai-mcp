// The skills that are one body action: go_to, recover_items, collect_block, eat, equip, hunt, and `once`.
import { z } from "zod";
import { collectBlockResultSchema, sameNeedClause } from "#src/actions/collect-block/contract.js";
import { equipResultSchema } from "#src/actions/equip/contract.js";
import { pickUpItemsResultSchema, type PickUpItemsResult } from "#src/actions/pick-up-items/contract.js";
import { PILE_SCAN_RADIUS, recoveryPileOf } from "../../../src/bot-data/death-loss.ts";
import { stepKey, type Step } from "../actions.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { notNear } from "../gathering/fetch-farther.ts";
import { HUNT_CHANCE } from "../gathering/how-to-get.ts";
import { FETCH_RANGE } from "../gathering/limits.ts";
import { act, lostToolDetail, lostTools } from "../gathering/gather-action.ts";
import { carried } from "../gathering/stacks.ts";
import { arrivals } from "../stock-log.ts";
import { assessHuntFailure, isHuntSourceFailure } from "../gathering/hunt-drops.ts";
import { huntFarther, isNotLoaded, newHuntScope, type HuntAttempt, type HuntWalkContext } from "../gathering/hunt-walk.ts";
import type { ActOutcome } from "../body.ts";
import { noSpareFact } from "../relations/items.ts";
import type { BotSnapshot, ForegroundTool, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { isNoPath, walkKeepInput, walkRelaxing, type WalkKeep } from "../walk-keep.ts";
import { failedStartNote, houseReserve, houseScaffoldKeep, leftOpenWords, openedClauses } from "../walks.ts";
import { getItems } from "./get-items.ts";
import { openDropCall, type DropCall, type DropStep } from "./held-drop.ts";
import { GO_TO_RANGE } from "./positions.ts";
import { holeWalkField } from "../shelter/resume.ts";
import { layoutOfHouse } from "../shelter/home-shelter.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { placeText } from "#src/world/place-text.js";
import { answered, bodyTaken, partDoneDetail, stepOf } from "./step-outcome.ts";

/**
 * Wear only newly gained gear, leaving unrelated carried gear to the model. A failed step wears what it gained too: a piece
 * crafted before the step failed is carried and is worn (plan 2026-12-13-l6fix-armour T4); only a stopped step wears nothing.
 */
export async function wearGained(context: SkillContext, before: BotSnapshot, result: SkillResult): Promise<SkillResult> {
  if (result.status === "stopped" || context.signal.aborted) return result;
  let after: BotSnapshot;
  try {
    after = await context.runtime.status();
  } catch (error) {
    console.warn("Could not read status after gaining items:", error);
    return result;
  }
  if (context.signal.aborted || after.health <= 0) return result;
  const gained = (after.gearBetter ?? []).filter(({ item, sourceSlot }) => sourceSlot !== null && carried(after.inventory, item) > carried(before.inventory, item));
  if (gained.length === 0) return result;
  const names = gained.map(({ item }) => item).join(", ");
  let outcome: ActOutcome;
  try {
    outcome = await context.body.act("equip", { items: gained.map(({ item, sourceSlot }) => ({ item_name: item, source_slot: sourceSlot })) }, "Wear the gear just gained.", { signal: context.signal });
  } catch (error) {
    if (context.signal.aborted) return result;
    return { ...result, detail: `${result.detail}; could not wear ${names}: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (context.signal.aborted || outcome.status === "cancelled") return result;
  const reasons = equipReasons(outcome.result).map((reason) => `; ${reason}`).join("");
  const detail = outcome.status === "succeeded" ? `wore ${names}` : `could not wear ${names}: ${outcome.error ?? outcome.status}${reasons}`;
  return { ...result, detail: `${result.detail}; ${detail}` };
}

/**
 * `doneDetail` is a fixed text, or a function of the action's result for an action whose answer says what happened. A stop is
 * read after the answer: an action that answered (succeeded or partial) before the stop is the step's answer.
 */
export async function once(context: SkillContext, tool: ForegroundTool, input: Record<string, unknown>, rationale: string, doneDetail: string | ((result: unknown) => string), extra?: (result: unknown) => readonly string[]): Promise<SkillResult> {
  return (await actOnce(context, tool, input, rationale, doneDetail, extra)).step;
}

/** {@link once}, and the action's own answer beside the step (null when the step was stopped before an answer). */
async function actOnce(context: SkillContext, tool: ForegroundTool, input: Record<string, unknown>, rationale: string, doneDetail: string | ((result: unknown) => string), extra?: (result: unknown) => readonly string[]): Promise<{ readonly step: SkillResult; readonly outcome: ActOutcome | null }> {
  const outcome = await context.body.act(tool, input, rationale, { signal: context.signal });
  if (context.signal.aborted && !answered(outcome)) return { step: { status: "stopped" }, outcome: null };
  return { step: stepOf(tool, outcome, doneDetail, extra), outcome };
}

/**
 * The receipt of a done call, read with the action's own result schema (a union on `status`): null when the runtime's answer
 * does not read as one (the step is still done: the game did answer). Shared by the skills that word a receipt (`use_on`, `breed`).
 * It reads the succeeded member only: a failed call's receipt (a refusal's `nearest`, say) is read with the schema's own `safeParse`.
 */
export function receiptOf<S extends z.ZodType<{ readonly status: string }>>(schema: S, result: unknown): Omit<Extract<z.output<S>, { status: "succeeded" }>, "status"> | null {
  const parsed = schema.safeParse({ ...(typeof result === "object" && result !== null ? result : {}), status: "succeeded" });
  if (!parsed.success || parsed.data.status !== "succeeded") return null;
  const { status: _status, ...receipt } = parsed.data as Extract<z.output<S>, { status: "succeeded" }>;
  return receipt;
}

/** The step result of one settled action of a step that was not stopped, worded as {@link once} words it (the shared mapping: `stepOf`). */
export const resultOf = stepOf;

/** The end of a walk as `navigate` reports it (`navigationEvidenceSchema.end`, src/actions/navigate/contract.ts:115); loose, as gather-action.ts `navigationLossSchema`. */
const navigationEndSchema = z.object({ navigation: z.object({ end: z.object({ x: z.number(), y: z.number(), z: z.number() }) }) });

/** The words a done go_to gets when it ended on the cell it began on (plan 2026-12-26-l7-find-words T3): nothing was walked. */
const STOOD_WORDS = "; you already stood there: nothing was walked";

/** {@link STOOD_WORDS} when the status read `start` and the walk's end in `result` are one cell (x, y, z floored); else "" (no start read or no end: no words). */
function stoodWords(start: BotSnapshot | null, result: unknown): string {
  const end = navigationEndSchema.safeParse(result);
  if (start === null || !end.success) return "";
  const cell = (at: { readonly x: number; readonly y: number; readonly z: number }) => `${Math.floor(at.x)},${Math.floor(at.y)},${Math.floor(at.z)}`;
  return cell(start.position) === cell(end.data.navigation.end) ? STOOD_WORDS : "";
}

/**
 * A go_to with y walks to that block. Without y (spec D1) it walks to the open floor at x z (`open_floor`: never a cave floor
 * under it; `near_y`, the bot's own height, only picks among the open floors, say a roof or the ground under it), which is
 * read first: the status read is the only place the height comes from, so a failed or stopped read sends no walk.
 * The model's own walk keeps an unfinished house's blocks (`houseReserve`), and on no path is walked once more by the one
 * retry rule (plan 2026-11-14 Task 7b, spec open choice 4). What the walks opened to leave protected areas is said after
 * the result, once per area even when both walks saw it (plan 2026-11-29-destructive-orders-rest-a1 T6).
 */
export async function goTo(context: SkillContext, step: Extract<Step, { skill: "go_to" }>, why: string, options: { readonly startNote?: boolean; readonly drops?: boolean } = {}): Promise<SkillResult> {
  // `drops`: the model's own go_to step, told of the drop below a held walk and able to take it (no other walk is).
  const dropStep: DropStep | null = options.drops === true ? { key: stepKey(step), to: { x: step.x, y: step.y, z: step.z } } : null;
  const call: GoToCall = { why, startNote: options.startNote ?? true, words: walkWords(), dropStep };
  return step.y !== undefined
    ? await goToBlock(context, { x: step.x, y: step.y, z: step.z }, call)
    : await goToOpenFloor(context, step, call);
}

/** What one go_to call gives each of its walks: the reason told, whether a failure names where it started, the words kept, and the step a held drop is kept for. */
interface GoToCall {
  readonly why: string;
  readonly startNote: boolean;
  readonly words: ReturnType<typeof walkWords>;
  /** The key and place of the step as the model sent it (an own door's x z keeps its own), null for a walk that is told no drop. */
  readonly dropStep: DropStep | null;
}

/** The drop call of a go_to begun at `start`; null when the walk is told no drop or where it began cannot be read. */
function dropOf(context: SkillContext, call: GoToCall, start: BotSnapshot | null): DropCall | null {
  if (call.dropStep === null || start === null || context.pileTrips === undefined) return null;
  return openDropCall(context.pileTrips, call.dropStep, start, context.requester);
}

/** A walk's evidence that it passed beside lava (navigationEvidenceSchema.besideLava). */
const besideLavaSchema = z.object({ navigation: z.object({ besideLava: z.object({ steps: z.number(), damage: z.number() }) }) });

/**
 * What the walks of one go_to say after its result: whether one passed beside lava, the areas they opened to leave protected
 * areas (once per area) and the tools they lost; the doorway the last walk left open is said after those (spec D1: a walk's
 * own words, the last walk only).
 */
function walkWords() {
  const opened = new Set<string>();
  const lost = new Set<string>();
  let leftOpen = "";
  let beside = false;
  return {
    saw: (outcome: ActOutcome): void => {
      for (const clause of openedClauses(outcome)) opened.add(clause);
      for (const loss of lostTools(outcome.result)) lost.add(`; ${lostToolDetail(loss)}`);
      leftOpen = leftOpenWords(outcome);
      if (besideLavaSchema.safeParse(outcome.result).success) beside = true;
    },
    text: (): string => `${beside ? ", passed beside lava" : ""}${[...opened].join("")}${[...lost].join("")}${leftOpen}`,
  };
}

/** The walk of a go_to to the block `cell`; the inner cell of an own small home falls back to the walk to its door. */
async function goToBlock(context: SkillContext, cell: Position, call: GoToCall): Promise<SkillResult> {
  const { why, startNote, words } = call;
  // One status read gives the walk's start (its note) and the field of her shelter hole, which the walk out may cross (spec s9
  // SF2); a failed read sends no field: the walk keeps the ordinary protection.
  const start = await statusOrNull(context);
  const keep = (await houseReserve(context)).keep;
  const drop = dropOf(context, call, start);
  const closed = (last: ActOutcome, result: SkillResult) => drop?.close(last, result) ?? result;
  const walkTo = (at: Position, range: number, field: { readonly open_own_plots?: true }) => walkRelaxing(context, keep, [], async (kept: WalkKeep) => {
    const outcome = await context.body.act("navigate", { x: at.x, y: at.y, z: at.z, range, ...field, ...walkKeepInput(kept), ...drop?.input() }, why, { signal: context.signal });
    words.saw(outcome);
    drop?.saw(outcome);
    return outcome;
  }, isNoPath);
  // The inner cell of her own small home is walked to at range 0 (T2 of plan 2026-12-25-vg1-homes): the room's cell beside the door.
  // A hung door's column at its height (or one block above) is walked to inside (T2 of plan 2026-12-26-l7-homes, H4): the cell walked is then the inner one.
  const home = ownHomeInner(context, cell, start) ?? ownHomeOfDoorColumn(context, cell, start);
  const walked = home?.inner ?? cell;
  const outcome = await walkTo(walked, home === null ? GO_TO_RANGE : 0, holeField(context, start));
  if (context.signal.aborted && !answered(outcome)) return closed(outcome, { status: "stopped" });
  // A failed inner walk goes to the door cell instead, and the result is that walk's. A reflex that took the body (a cover
  // refusal, a cancel) sends no second walk: the body is not free to walk again.
  if (home === null || outcome.status !== "failed" || bodyTaken(outcome)) return closed(outcome, await walkResult(context, walked, outcome, words.text(), start, startNote));
  // The door walk starts where the inner walk left the bot: its field is read again (RF4b #1, review r4 #2).
  const second = await walkTo(home.door, GO_TO_RANGE, holeField(context, await statusOrNull(context)));
  if (context.signal.aborted && !answered(second)) return closed(second, { status: "stopped" });
  // No standing words: the inner walk may have moved the bot, so the door walk's end says nothing of whether this step walked.
  return closed(second, await walkResult(context, home.door, second, `${words.text()}; the walk to the cell inside failed first, this result is the walk to the door`, start, startNote, null));
}

/** The walk of a go_to with no y: to the open floor at x z, or the walk home when x z is an own small home's door. */
async function goToOpenFloor(context: SkillContext, step: Extract<Step, { skill: "go_to" }>, call: GoToCall): Promise<SkillResult> {
  const { why, startNote, words } = call;
  let here: BotSnapshot;
  try {
    here = await context.runtime.status();
  } catch (error) {
    if (context.signal.aborted) return { status: "stopped" };
    return { status: "failed", detail: `could not read where you stand: ${error instanceof Error ? error.message : String(error)}` };
  }
  // A stop during the read sends no walk. Body.act would also refuse an aborted call; this line keeps the rule at the step.
  if (context.signal.aborted) return { status: "stopped" };
  // The x z of an own small home's door, with no y, is the walk to that home (RF4b #3, review r4): it goes on as the walk with y
  // at the door's height, to the inner cell when the door is hung (its fallback to the door included), else to the door cell.
  // Any other x z is the walk to the open floor below.
  const ownDoor = ownSmallHomes(context, here).find(({ door }) => door.x === step.x && door.z === step.z);
  if (ownDoor !== undefined) return goToBlock(context, ownDoor.hung ? ownDoor.inner : ownDoor.door, call);
  const field = holeWalkField(here.position, context.shelter?.() ?? null);
  const drop = dropOf(context, call, here);
  const walk = async (kept: WalkKeep) => {
    const outcome = await context.body.act("navigate", { x: step.x, z: step.z, near_y: Math.floor(here.position.y), open_floor: true, range: GO_TO_RANGE, ...field, ...walkKeepInput(kept), ...drop?.input() }, why, { signal: context.signal });
    words.saw(outcome);
    drop?.saw(outcome);
    return outcome;
  };
  const doneDetail = (result: unknown): string => {
    const end = navigationEndSchema.safeParse(result);
    return end.success ? `reached ${placeText({ x: Math.floor(end.data.navigation.end.x), y: Math.floor(end.data.navigation.end.y), z: Math.floor(end.data.navigation.end.z) })}${stoodWords(here, result)}` : `reached the ground at ${step.x} ${step.z}`;
  };
  // The house's blocks are read after the status read: a failed or stopped read sends no walk and asks nothing else.
  const outcome = await walkRelaxing(context, (await houseReserve(context)).keep, [], walk, isNoPath);
  const result: SkillResult = context.signal.aborted && !answered(outcome)
    ? { status: "stopped" }
    : await noted(context, worded(resultOf("navigate", outcome, doneDetail), words.text()), here, startNote);
  return drop?.close(outcome, result) ?? result;
}

/** The status read before a walk, or null when it cannot be read: the walk's note is then left out, never guessed. */
async function statusOrNull(context: SkillContext): Promise<BotSnapshot | null> {
  return context.runtime.status().catch(() => null);
}

/** The field of her shelter hole a walk from `start` sends (`holeWalkField`): none when the status was not read, so the walk keeps the ordinary protection. */
function holeField(context: SkillContext, start: BotSnapshot | null): { readonly open_own_plots?: true } {
  return start === null ? {} : holeWalkField(start.position, context.shelter?.() ?? null);
}

/** A failed walk's result with where it started after its words (`failedStartNote`); other results and a null start unchanged. */
async function noted(context: SkillContext, result: SkillResult, start: BotSnapshot | null, startNote: boolean): Promise<SkillResult> {
  if (result.status !== "failed" || start === null || !startNote) return result;
  return { ...result, detail: `${result.detail}${await walkStartNote(context, start)}` };
}

/** Where the walk that started at `start` ended, as a note after its failure; empty when the status cannot be read. */
async function walkStartNote(context: SkillContext, start: BotSnapshot): Promise<string> {
  try {
    return await failedStartNote(context.runtime, start, await context.runtime.status(), "walk");
  } catch {
    return "";
  }
}

/** A step's result with `words` after its detail (a stopped step has none). */
function worded(result: SkillResult, words: string): SkillResult {
  return result.status === "stopped" ? result : { ...result, detail: `${result.detail}${words}` };
}

/**
 * The step result of a walk to `at` with `words` after it, and the start note on a failure. A go_to with y whose block has no footing gets the x z offer (spec D1).
 * `from` is the status the walk began at, read before it (`stoodWords`); null when the walk's start proves nothing about the step, so a done walk says no more.
 */
async function walkResult(context: SkillContext, at: Position, outcome: ActOutcome, words: string, start: BotSnapshot | null, startNote: boolean, from: BotSnapshot | null = start): Promise<SkillResult> {
  const result = await noted(context, worded(resultOf("navigate", outcome, (answer) => `reached ${placeText(at)}${stoodWords(from, answer)}`), words), start, startNote);
  // No footing at y: name the same x z without y, the walk that goes to the ground there (spec D1). The outcome's code
  // decides, never its text (as claim-sign.ts `signOutcome`).
  if (result.status !== "failed" || outcome.code !== "NAVIGATION_TARGET_UNSUPPORTED") return result;
  // An own small home's door x z walks to the home (RF4b #3), not to the open floor: offering that walk would loop.
  if (ownSmallHomes(context, start).some(({ door }) => door.x === at.x && door.z === at.z)) return result;
  return { status: "failed", detail: `${result.detail}; {"skill":"go_to","x":${at.x},"z":${at.z}} (no "y") walks to the open floor there` };
}

/**
 * The inner cell and the door of a small home of the bot's own (the record's or another of its houses), when `at` is that
 * inner cell in that home's dimension; else null. The dimension is the one the walk's start status read (`start`); no
 * start read gives null: the walk keeps its ordinary range.
 */
function ownHomeInner(context: SkillContext, at: Position, start: BotSnapshot | null): { readonly inner: Position; readonly door: Position } | null {
  const home = ownSmallHomes(context, start).find(({ inner }) => inner.x === at.x && inner.y === at.y && inner.z === at.z);
  return home === undefined ? null : { inner: home.inner, door: home.door };
}

/**
 * The own hung small home whose door column `at` is: the door's x and z, at the door's height or one block above (T2 of plan
 * 2026-12-26-l7-homes, H4); its inner cell and door, else null. An unhung door, or another height, is no column of the home.
 */
function ownHomeOfDoorColumn(context: SkillContext, at: Position, start: BotSnapshot | null): { readonly inner: Position; readonly door: Position } | null {
  const home = ownSmallHomes(context, start).find(({ door, hung }) => hung && door.x === at.x && door.z === at.z && (at.y === door.y || at.y === door.y + 1));
  return home === undefined ? null : { inner: home.inner, door: home.door };
}

/** An own small home: its inner cell, its door cell and whether its door is hung. */
type OwnHome = { readonly inner: Position; readonly door: Position; readonly hung: boolean };

/** The own small homes (the record's or another of its houses) in the dimension of `start`; no start read gives none. */
function ownSmallHomes(context: SkillContext, start: BotSnapshot | null): OwnHome[] {
  if (start === null) return [];
  const record = context.home?.() ?? null;
  const houses = [...(record === null ? [] : [{ ...record.house, dimension: record.dimension }]), ...(context.ownHouses?.() ?? []).flatMap(({ house }) => house === undefined ? [] : [house])];
  const homes: OwnHome[] = [];
  for (const house of houses) {
    if (house.starter !== true || (house.dimension !== undefined && !sameDimension(house.dimension, start.dimension))) continue;
    const inner = layoutOfHouse(house, context.templates)?.inner;
    if (inner !== undefined) homes.push({ inner, door: house.door, hung: house.hung === true });
  }
  return homes;
}

/**
 * Recover at the runtime's retained death site. The detail is one line the model's prompt can cut: a failure starts with its
 * error code and reason, then the gains and the counts (a cut keeps the start, prompt-parts.ts).
 * The first trip to a pile is never refused; a repeat from the same place with the same things carried, after a trip that
 * found no route or ended in a death, fails at once with no body action (`FailedSteps.pileTripRefusal`). A status that cannot
 * be read sends a bare trip as it was: the runtime decides, and no trip is recorded. A chosen point with no status to read
 * fails instead, since its pile cannot be looked up; nothing is sent.
 */
export async function recoverItems(context: SkillContext, why: string, point: { readonly x: number; readonly z: number } | null = null): Promise<SkillResult> {
  // The status before the pickup tells which gear the pickup gained (a piece picked up is worn, even when the pickup is incomplete).
  const before = await context.runtime.status().catch(() => null);
  // A chosen point names the retained pile at it (Task 8b); none there, or no status to read it from, is no pile: nothing is sent.
  const chosen = point === null || before === null ? null : recoveryPileOf(before.lastDeath, before.recentDeaths ?? [], before.inventory, before.position, before.dimension, point);
  if (point !== null && chosen === null) {
    if (context.signal.aborted) return { status: "stopped" };
    return { status: "failed", detail: before === null
      ? `Your status could not be read, so the pile at ${point.x} ${point.z} was not looked up; send the same step again.`
      : `[NOTHING_LOST] No pile of yours that can still be recovered lies within ${PILE_SCAN_RADIUS} blocks of ${point.x} ${point.z}; name one of the piles offered, or omit x and z.` };
  }
  if (context.pileTrips !== undefined) {
    if (context.signal.aborted) return { status: "stopped" };
    if (before !== null) {
      const refusal = context.pileTrips.pileTripRefusal(before, chosen);
      if (refusal !== null) return { status: "failed", detail: refusal };
      context.pileTrips.beginPileTrip(before, chosen);
    }
  }
  const input = chosen === null ? { recover_death_items: true } : { recover_death_items: true, x: chosen.position.x, y: chosen.position.y, z: chosen.position.z };
  const outcome = await context.body.act("pick_up_items", input, why, { signal: context.signal });
  const result = pickUpItemsResultSchema.safeParse(outcome.result);
  // What the pile brought back is stock, told before an abort returns: the items are in the bag already (stock-log.ts).
  const after = await context.runtime.status().catch(() => null);
  const brought = before !== null && after !== null ? arrivals(before.inventory, after.inventory) : result.success ? Object.entries(result.data.pickup.gainedByItem).map(([item, count]) => ({ item, count })) : [];
  // The pile the runtime visited is named by its receipt, or else by the chosen point: it can be an earlier death's pile, not the last death's.
  const visited = result.success ? result.data.pickup.recovery?.observedAt : undefined;
  if (brought.length > 0) context.recoveredPile?.(brought, visited ?? chosen?.observedAt ?? before?.lastDeath?.observedAt);
  if (context.signal.aborted && !answered(outcome)) return { status: "stopped" };
  const picked = stepOf("pick_up_items", outcome,
    () => result.success ? recoveryLine(result.data.pickup, "recovered") : "recovery completed; pickup counts were not reported",
    () => outcome.status !== "succeeded" && result.success ? [recoveryLine(result.data.pickup, "gained")] : []);
  // A failed trip names where it started (Task 6 of plan 2026-12-25-vg1-work), after what the pickup gained and wore.
  return before === null ? picked : noted(context, await wearGained(context, before, picked), before, true);
}

/** `gained` or `recovered` the confirmed items (`nothing` or `none` when none), then the observed and collected counts. */
function recoveryLine(pickup: PickUpItemsResult["pickup"], verb: "recovered" | "gained"): string {
  const gains = Object.entries(pickup.gainedByItem).map(([item, count]) => `${item} +${count}`).join(", ");
  const empty = verb === "recovered" ? "nothing" : "none";
  return `${verb} ${gains || empty}; observed ${pickup.observed}, collected ${pickup.collected}`;
}

export async function collectBlock(context: SkillContext, step: Extract<Step, { skill: "collect_block" }>, why: string): Promise<SkillResult> {
  // Within the fetch range, like get_items: a trip is a go_to of its own (spec 2026-10-03 fetch-range).
  // Others' sign claims are passed over by the tool unless the step says otherwise (spec 2026-11-25-sign-claims D6).
  const ignoreClaims = step.ignore_claims === true;
  const policy = context.cavePolicy;
  const caveInput = policy === undefined ? {} : policy.caveBoldness === undefined ? { cave_caution: policy.caveCaution } : { cave_boldness: policy.caveBoldness };
  const outcome = await context.body.act("collect_block", { block_name: step.block, count: step.count, max_distance: FETCH_RANGE, ...(ignoreClaims && { ignore_claims: true }), ...caveInput }, why, { signal: context.signal });
  context.onCollectEvidence?.(outcome.result);
  if (context.signal.aborted && !answered(outcome)) return { status: "stopped" };
  const detail = collectDetail(outcome.result, outcome.status === "succeeded");
  const stepResult = stepOf("collect_block", outcome, detail ?? `collected ${step.count} ${step.block}`, () => outcome.status !== "succeeded" && detail !== null ? [detail] : []);
  return stepResult.status === "failed" ? { status: "failed", detail: await notNear({ ...context, ignoreClaims }, step.block, stepResult.detail) } : stepResult;
}

/** Describe confirmed gains on substitution or interruption, without renaming the requested block's ordinary success. */
function collectDetail(result: unknown, succeeded: boolean): string | null {
  const collected = collectBlockResultSchema.safeParse(result).data?.collected;
  if (collected === undefined) return null;
  const sameNeed = collected.caves?.sameNeed;
  if (succeeded && !sameNeed) return null;
  const gains = Object.entries(collected.gainedByItem).filter(([, count]) => count > 0).map(([item, count]) => ({ item, count }));
  if (gains.length === 0) return null;
  const gain = `collected ${describeMaterials(gains)}`;
  if (!sameNeed) return gain;
  const recipe = sameNeed.forItem === null ? "" : ` (${sameNeed.forItem})`;
  return `${gain}; ${sameNeedClause(sameNeed, recipe)}`;
}

/** Eats the named food, unless an agreed trade owes, or a trade that ended holds, all of what is carried of it. */
export async function eat(context: SkillContext, step: Extract<Step, { skill: "eat" }>, why: string): Promise<SkillResult> {
  const owed = context.owed?.() ?? [];
  const fact = owed.length === 0 ? null : noSpareFact(owed, (await context.runtime.status()).inventory, step.food);
  // No refusal from the bar here: golden apples and chorus fruit are edible when it is full, so the game answers.
  return fact === null ? await once(context, "eat_food", { food_name: step.food }, why, `ate ${step.food}`) : { status: "failed", detail: fact };
}

export async function equip(context: SkillContext, step: Extract<Step, { skill: "equip" }>, why: string): Promise<SkillResult> {
  if (step.best) return await equipBest(context, why);
  return await once(context, "equip", { items: [{ item_name: step.item }] }, why, `equipped ${step.item}`, equipReasons);
}

/** The `error` of each item the equip refused (`equipped: false`), in the runtime's order; none when the result does not parse (Task 12 of plan 2026-12-25-vg1-work). */
function equipReasons(result: unknown): string[] {
  const parsed = equipResultSchema.safeParse(result);
  if (!parsed.success) return [];
  return parsed.data.equip.equipped.flatMap((entry) => (!entry.equipped && entry.error ? [entry.error] : []));
}

/**
 * `equip best` says what it wore, or that nothing better was carried. A partial or failed run keeps its failed status
 * and its error, then names the items it did wear or refuse (the runtime answers `partial` for a mix, `equip.ts:253-259`).
 */
async function equipBest(context: SkillContext, why: string): Promise<SkillResult> {
  const outcome = await context.body.act("equip", { best: true }, why, { signal: context.signal });
  if (context.signal.aborted && !answered(outcome)) return { status: "stopped" };
  const parts = bestParts(outcome.result);
  if (outcome.status === "succeeded") return stepOf("equip", outcome, parts === null ? "wore the best carried gear" : parts.length === 0 ? "nothing better is carried" : parts.join("; "));
  return stepOf("equip", outcome, "", () => parts ?? []);
}

/** What the equip evidence says per item, or null when the result does not parse (an older runtime). */
function bestParts(result: unknown): string[] | null {
  const parsed = equipResultSchema.safeParse(result);
  if (!parsed.success) return null;
  const entries = parsed.data.equip.equipped;
  const worn = entries.filter((entry) => entry.equipped).map((entry) => entry.item);
  const refused = entries.filter((entry) => !entry.equipped).map((entry) => `could not wear ${entry.item}: ${entry.error ?? "refused"}`);
  return [...(worn.length === 0 ? [] : [`wore ${worn.join(", ")}`]), ...refused];
}

/**
 * The mob's own drops decide what a hunt is for (spec 2026-12-16-l6-food-first D3): the asked item among them, or no drops read, hunts as
 * before; a raw drop that smelts into the asked item is hunted, then cooked as `get_items` cooks; no such drop fails before any walk.
 */
export async function hunt(context: SkillContext, step: Extract<Step, { skill: "hunt" }>, why: string): Promise<SkillResult> {
  const cooked = await huntForCooked(context, step, why);
  if (cooked !== null) return cooked;
  return await huntCall(context, step.mob, step.drop, step.count, why);
}

type HuntStep = Extract<Step, { skill: "hunt" }>;

/**
 * One `collect_mob_drop` as a step. A refusal that names its source (`isHuntSourceFailure`) is read for other sources, a part-done
 * hunt too (it stays done, `partly`, with the leads appended); a source read cut by a stop leaves a part-done answer as it is.
 */
async function huntCall(context: SkillContext, mob: string, drop: string, count: number, why: string): Promise<SkillResult> {
  const { step, outcome } = await actOnce(context, "collect_mob_drop", { mob_name: mob, drop_name: drop, count }, why, `got ${count} ${drop} from ${mob}`);
  if (step.status === "failed" && isNotLoaded(step)) return await huntWalked(context, mob, drop, count, why, step.detail);
  if (step.status === "failed") return await assessHuntFailure(context, drop, mob, step);
  if (step.status !== "done" || step.partly !== true || outcome?.error == null || !isHuntSourceFailure(outcome.error)) return step;
  const assessed = await assessHuntFailure(context, drop, mob, { status: "failed", detail: outcome.error });
  return assessed.status === "failed" ? { status: "done", partly: true, detail: partDoneDetail(assessed.detail) } : step;
}

/**
 * A hunt refused as not loaded walks to where its animal was last seen (`huntFarther`), each walk kept as a means fetch's walk is
 * (`houseScaffoldKeep`); the answer is the last hunt's, with the walks named (plan 2026-12-27-fix-meat-hunts Task 2, spec "Way 1").
 */
async function huntWalked(context: SkillContext, mob: string, drop: string, count: number, why: string, refusal: string): Promise<SkillResult> {
  const start = await context.runtime.status().catch(() => null);
  // The house's keep is read at the first walk, not before a hunt that walks nowhere.
  let keep: Promise<WalkKeep> | null = null;
  const walk: HuntWalkContext = {
    runtime: context.runtime,
    signal: context.signal,
    progress: context.progress,
    walk: async (place, rationale) => {
      keep ??= houseScaffoldKeep(context);
      return walkRelaxing(context, await keep, [], (kept) => act(context, "navigate", { x: place.x, z: place.z, near_y: Math.floor(place.y), range: 12, ...walkKeepInput(kept) }, rationale), (result) => result?.status === "failed" && result.detail.startsWith("[NAVIGATION_STOPPED]"));
    },
  };
  let got = `got ${count} ${drop} from ${mob}`;
  const farther = await huntFarther(walk, { mob, drop, purpose: why, scope: newHuntScope(), refusal: { status: "failed", detail: refusal } }, () => attemptHunt(context, mob, drop, count, why, (detail) => { got = detail; }));
  if (farther.result === null) return { status: "done", detail: got };
  const raw = farther.result;
  if (raw.status !== "failed") return { status: "stopped" };
  // A part-done hunt stays done even when the stop came during its read of the alternatives (`huntCall`'s rule).
  const assessed = await assessHuntFailure(context, drop, mob, raw);
  const named = `${farther.walked}${assessed.status === "failed" ? assessed.detail : raw.detail}`;
  if (farther.part) return { status: "done", partly: true, detail: partDoneDetail(named) };
  if (assessed.status !== "failed") return { status: "stopped" };
  const now = farther.moved && start !== null ? await context.runtime.status().catch(() => null) : null;
  const note = start !== null && now !== null ? await failedStartNote(context.runtime, start, now, "walk") : "";
  return { ...assessed, detail: `${named}${note}` };
}

/**
 * One `collect_mob_drop` sent by the walks of a refused hunt: its result (null: the drop was got, and `onGot` takes the step's words,
 * with what came after it) and whether some of it was got.
 */
async function attemptHunt(context: SkillContext, mob: string, drop: string, count: number, why: string, onGot: (detail: string) => void): Promise<HuntAttempt> {
  const { step, outcome } = await actOnce(context, "collect_mob_drop", { mob_name: mob, drop_name: drop, count }, why, `got ${count} ${drop} from ${mob}`);
  if (step.status === "stopped") return { result: { status: "stopped" }, part: false };
  if (step.status === "done" && step.partly !== true) {
    onGot(step.detail);
    return { result: null, part: false };
  }
  const detail = outcome?.error ?? (step.status === "failed" ? step.detail : "");
  return { result: { status: "failed", detail }, part: step.status === "done" };
}

/** The result of a hunt for an item the mob does not drop but its raw drop smelts into; null when the hunt goes as asked (item dropped, nothing read, no smelting known). */
async function huntForCooked(context: SkillContext, step: HuntStep, why: string): Promise<SkillResult | null> {
  const drops = (await context.runtime.mobWhereabouts([step.mob]).catch(() => null))?.[step.mob]?.drops;
  if (context.signal.aborted) return { status: "stopped" };
  if (drops === undefined || drops.length === 0 || drops.some(({ item }) => item === step.drop)) return null;
  const smelting = await context.runtime.smeltingRecipes([step.drop]).catch(() => null);
  if (context.signal.aborted) return { status: "stopped" };
  if (smelting === null || smelting.status !== "known") return null;
  const inputs = (smelting.recipes[step.drop] ?? []).flatMap((recipe) => recipe.inputs);
  const raw = drops.find(({ item }) => inputs.includes(item));
  if (raw === undefined) return await notItsDrop(context, step, drops.map(({ item }) => item), inputs);
  // The raw food is progress towards the cooked one the step was asked for (no-gain stop).
  context.wants?.([raw.item]);
  const hunted = await huntCall(context, step.mob, raw.item, step.count, why);
  if (hunted.status !== "done" || hunted.partly === true) return hunted;
  // The hunt answered, then the stop came: nothing is cooked after it (the raw food stays carried; `get_items` cooks it later).
  if (context.signal.aborted) return { status: "done", detail: `${hunted.detail}; not cooked: stopped` };
  const made = await getItems(context, [{ item: step.drop, count: step.count }]);
  if (made.status === "done") return { status: "done", detail: `${hunted.detail}; ${made.detail}` };
  return made.status === "failed" ? { ...made, detail: `${step.count} ${raw.item} carried (hunted from ${step.mob}), not cooked: ${made.detail}; get_items ${step.drop} cooks what is carried` } : made;
}

/** A hunt for what the mob never drops fails before any walk: what it drops, and the mobs that give the item or its smelting inputs. */
async function notItsDrop(context: SkillContext, step: HuntStep, dropped: readonly string[], inputs: readonly string[]): Promise<SkillResult> {
  const asked = [step.drop, ...inputs];
  const read = await context.runtime.mobSources(asked).catch(() => ({}) as Awaited<ReturnType<SkillContext["runtime"]["mobSources"]>>);
  if (context.signal.aborted) return { status: "stopped" };
  const comes = asked.flatMap((item) => {
    const mobs = [...new Set((read[item] ?? []).filter(({ chance }) => chance >= HUNT_CHANCE).map(({ mob }) => mob))];
    return mobs.length === 0 ? [] : [`${item} comes from ${mobs.join(", ")}`];
  });
  return { status: "failed", detail: `[HUNT_NOT_ITS_DROP] ${step.mob} never drops ${step.drop}: it drops ${dropped.join(", ")}${comes.length === 0 ? "" : `. ${comes.join("; ")}`}` };
}
