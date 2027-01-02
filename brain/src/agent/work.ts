// One objective on the agent's stack (Work), the step decision and run it is worked with, and the kinds of work that end an objective.
import { describeStep, type Step, targetItems } from "../actions.ts";
import type { Activity, ActionTime, ActivityPhase } from "../activities.ts";
import type { StepCaves } from "../cave-evidence.ts";
import type { LastDeath } from "../last-death.ts";
import type { Objective, StepRecord, WorkDecision } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { Misses } from "./searches.ts";
import type { SituationInfo } from "./situations.ts";

/** A situation event on the stack (a night, a respawn, low health): what raised it and the order that was on top when it came. */
export interface SituationState {
  readonly info: SituationInfo;
  /** The order that was on top when the situation came, or null: a situation over the own goal has none. */
  readonly order: Work | null;
  /** Whether the model was told this situation's latest decision (a decision per situation, not per poll). */
  told: boolean;
  /** Whether the question of its chosen step held the way-out line (`agent/way-out.ts`). */
  wayOutShown?: boolean;
  /** Bedtime's exact life/order guard, checked with the final fresh status before skill dispatch. */
  canStart?: (snapshot: BotSnapshot | null, dispatch?: boolean) => boolean;
}

/** The trade a step hint offered this objective, until an ask of it is agreed, refused or unanswered (`fetch-trade.ts`). */
export interface HintedTrade {
  readonly item: string;
  /** The bots the hint named. */
  readonly names: readonly string[];
  /** The hinted fetch: what an event that stops a step finds running while the ask is made. */
  readonly step: Step;
  /** A walk to a named bot is read as the trade: until another answer came or something went above the objective. */
  next: boolean;
}

/** An ask a step made whose trade may still be agreed or come to nothing. */
export interface MadeAsk {
  readonly partner: string;
  /** The ask's own start: a talk or a deal from before it is not its own. */
  readonly since: number;
  readonly sinceMonotonic: number;
  /** The hint the ask took: reading its trade later uses up this one only, never a newer one. */
  readonly hint: HintedTrade;
  /** The record of `Work.steps` that says what became of it. */
  record: StepRecord;
}

/** One objective on the stack and what was done for it. */
export interface Work {
  /** The unused step hint of this objective, null with none. */
  hint: HintedTrade | null;
  /** Its last ask, while what became of the trade is still to be read; null with none. */
  asked: MadeAsk | null;
  readonly objective: Objective;
  /** When it was taken on: wall ms for the socialising routine (a talk ended since then is the one it came for), and the same moment monotonic for the conversation controller's ask stamps. */
  readonly startedAt: number;
  readonly startedAtMonotonic: number;
  start: { readonly carried: ReadonlyMap<string, number>; readonly at: number } | null;
  lastSnapshot: BotSnapshot | null;
  doneSteps: number;
  readonly doneLabels: string[];
  /** Its last `store_items` that knew left things for lack of room: its work calls offer room in another's chest. */
  noRoom?: boolean;
  /** This work, for storing, was told once that a drop would bury what a store keeps: the next drop buries (`skills/drop-items.ts`). */
  burialRefused?: boolean;
  readonly steps: StepRecord[];
  /** What was carried after each of `steps` (name:count, sorted; null when unknown); not shown to the model, so prompts do not change. */
  readonly carried: (string | null)[];
  taken: number;
  badReplies: number;
  sentBacks: number;
  /** The last step the order check said goes on, or failed on: asked once per step. */
  checked: StepRecord | null;
  /** The last step the order check answered "goes on" about (`partLeft`); a failed check sets none. */
  saidLeft: StepRecord | null;
  /** Order checks in a row with the model away, on the same step. */
  checkAway: number;
  /** Aborts the step running now: the objective is set aside or stopped, the agent goes on. */
  step: AbortController | null;
  /** The step running now and its controller, for the monitor and the situation events (null when none runs). */
  running: { readonly step: Step; readonly controller: AbortController; /** What a situation is told is running, where the step's own words would say otherwise. */ readonly words?: string; requestShelterExit?: (requested: boolean) => void; shelterBegunByDay?: boolean; shelterPhase?: boolean } | null;
  /** The bot a trading objective asked: a deal with it since the objective began meets it. */
  askedPartner: string | null;
  /** The bots this objective's asks were turned down by (a no or no answer): a trading plan does not ask them again. */
  turnedDownBy: Set<string>;
  /** A situation's state, or null for an objective the character or a player took on. */
  situation: SituationState | null;
  /** The step a situation chose already, run next without a model call (its decision was made when it was raised). */
  planned: StepDecision | null;
  /** The last thing a skill said it started doing, and when a line about it was last asked for (an order's progress). */
  lastFact: string;
  spokenAt: number;
  /** The skill whose steps failed last, and how many times in a row. */
  failing: { skill: string; count: number };
  /** Who the order came from by whisper: its progress and its end are whispered back to them (spec 2026-10-09, C). */
  whisperTo: string | null;
  /** Step key -> refusals since that step last ran (rule 2: three end the objective); counted by the mind, reset here. */
  readonly refused: Map<string, number>;
  /** One-time validation corrections already sent back for this objective. */
  readonly sentBackSteps: Set<string>;
  /** The items its get_items, craft_item, hunt and trade steps went out to obtain, each with the count it wants to carry (`wantFromStep`): not junk when a full inventory is cleared. */
  readonly wanted: Map<string, number>;
  /** Each block its collect_block steps mined, and what breaking it gives (game data): the block is had once its drop is carried. */
  readonly mined: Map<string, readonly string[]>;
  /** A step of this work has made a farm, a pen or a house: the work turn no longer says the order's place. */
  built: boolean;
  /** The items of a refused build's or improve's bill: kept while the work goes on, cleared when a build or improve is done (a full inventory spares them). */
  readonly billed: Set<string>;
  /** Where a level_area around each player (lower-case name) was first aimed in this objective: later steps reuse it (run 13). */
  readonly levelSites: Map<string, { readonly x: number; readonly y: number; readonly z: number }>;
  /** The tool classes whose tool broke in this objective and was not made again: the next fetch makes it first (N7). */
  readonly toolsLost: Set<string>;
  /**
   * What its time counts for: the objective's purpose, until one of its steps builds, improves a house or farms; from
   * then on that, except that a caring build keeps caring (run 11, 2026-10-14: houses were labelled crafting, mining or
   * woodcutting by the goal tier).
   */
  purpose: Activity | null;
  /** What was carried (totals per item) when its first step was chosen, null before: what is carried above it is its own work's gain. */
  startInventory: ReadonlyMap<string, number> | null;
  /** How many events of the bot's stock log came before this objective's start: the log after it is this work's (stock-log.ts). */
  stockMark: number;
  /** The score change the stock this order gave away cost its requester (negative; asking-cost.ts): a refusal is judged without it. */
  stockCost: number;
  /** Whether this order's stock gift is charged already: one charge per order (the first give of stock sets it). */
  stockCharged: boolean;
  /** A `give_item` to the requester was refused by the consent check (`NOT_TRUSTED`): the order's end with `handed` still false answers its asker refused. */
  stockRefused: boolean;
  /** A give of items reached the requester (the partner took some): the order's end then never answers its asker refused. */
  handed: boolean;
  /** The bag as this work last read it (totals) and the stock log's length then: what arrives after it is found against it (`OrderStock`). */
  seen: { readonly totals: ReadonlyMap<string, number>; readonly mark: number } | null;
  /** The explores of this objective that found nothing, by target; filled for an own objective only (an order or a situation never counts one). */
  readonly misses: Misses;
  /** The creatures an explore of this objective already told the kept places of (by name, `sheep`) and the items a get_items already told (`get_items:<item>`): each is told once, a new objective tells it again. */
  readonly toldPlaces: Set<string>;
  /** The animal species an explore of this objective stopped for, or saw where it started: each is offered once, a new objective offers it again. */
  readonly animalsOffered: Set<string>;
  /** The partner of the pending move this own building objective was picked for, or was running with its partner online when the move was pending: its end comes when that move is made (plan 2026-12-23-collab-s1-move-in Task 9m). */
  move?: string;
  /** For an own goal: when the facts it was chosen from were read (`monotonicNow`), before its goal call; a move agreed since was not among them. */
  chosenAt?: number;
  /** An order to go and trade with someone: when its terms were proposed (wall ms), null before. Only a trade made since then ends it. */
  proposedAt: number | null;
}

/**
 * Whether the steps of this work get what the animals in sight give (`GameFacts.animalUses`: the animals line's uses and an
 * explore's stop): an own objective, or the work of a hungry question's chosen step; never an order or another situation (spec
 * 2026-12-16-l6-explore-enough D6, 2026-12-16-l6-food-first D5). The one place that says it.
 */
export function getsAnimalUses(work: Pick<Work, "objective" | "situation">): boolean {
  return work.objective.requester === null && (work.situation === null || isHungrySituation(work));
}

/**
 * Whether the work is the bot's own goal: no order, situation, trade hand-off or village errand (its need is the poster's).
 * Only then is a step's fetch hinted, a village notice given and `ask_help` run.
 */
export function isOwnGoal(work: Pick<Work, "objective" | "situation">): boolean {
  const { requester, handoff, needErrand } = work.objective;
  return requester === null && handoff === undefined && needErrand === undefined && work.situation === null;
}

/** The work of a hungry question's chosen step: its food need is open by definition. */
export function isHungrySituation(work: Pick<Work, "situation">): boolean {
  return work.situation?.info.kind === "hungry";
}

/** What the bot says it is doing (the chat's "Currently doing"): the work on top of its stack with whose it is, then the objectives set aside. */
export function activityText(stack: readonly Pick<Work, "objective" | "situation">[]): string {
  const top = stack.at(-1);
  if (top === undefined) return "idle";
  const whose = top.situation !== null ? "an event" : top.objective.requester === null && top.objective.needErrand === undefined ? "your own goal" : `for ${top.objective.requester ?? top.objective.needErrand?.poster}`;
  const paused = stack.slice(0, -1).map((work) => JSON.stringify(work.objective.text));
  return `${JSON.stringify(top.objective.text)} (${whose})${paused.length === 0 ? "" : `; set aside: ${paused.join(", ")}`}`;
}

/** A decision to run a step. */
export type StepDecision = Extract<WorkDecision, { readonly kind: "step" }>;

/** What a step run left, before it is recorded: its result, when it started, the runtime actions and phases it went through. */
export interface StepRun {
  /** Sealed collect receipts for this step; absent when no exact evidence reached the brain. */
  readonly caves?: StepCaves;
  readonly after: BotSnapshot | null;
  readonly label: string;
  readonly result: SkillResult;
  readonly started: number;
  readonly actions: readonly ActionTime[];
  readonly phases: readonly ActivityPhase[];
  /** Why the no-gain watch stopped the step, or null. */
  readonly stalled: string | null;
  /** Why the death watch ended the step (`you died during this step at x y z ("cause")`), or null. */
  readonly died: string | null;
  /** The death the watch ended the step for; absent when it did not. */
  readonly death?: LastDeath;
  /** The gate a step left open inside its pen, named at the end away from it (the record's last words), when one is named. */
  readonly leftOpen?: string;
  /** The door of a house whose sign was hung at the step's end, after its result was told. */
  readonly signHungAt?: Position;
}

/** How many of each item is carried (totals per name). */
export function inventoryTotals(inventory: BotSnapshot["inventory"]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const { name, count } of inventory) totals.set(name, (totals.get(name) ?? 0) + count);
  return totals;
}

/** What is carried, as `name:count` sorted (totals per name): compared to tell whether the inventory changed. */
export function carriedOf(snapshot: BotSnapshot): string {
  return [...inventoryTotals(snapshot.inventory)].map(([name, count]) => `${name}:${count}`).sort().join(",");
}

/** What a situation and its journal are told is running. */
export const runningWords = (running: NonNullable<Work["running"]>): string => running.words ?? describeStep(running.step);

/** What a step stopped before its end says. */
export const SET_ASIDE = "set aside for something more urgent, or stopped";

/** Steps kept per objective for the work tier. */
const STEP_MEMORY = 20;

/** Drops the oldest records past {@link STEP_MEMORY}, each with what was carried after it. */
export function trimSteps(work: Work): void {
  if (work.steps.length <= STEP_MEMORY) return;
  work.steps.splice(0, work.steps.length - STEP_MEMORY);
  work.carried.splice(0, work.carried.length - STEP_MEMORY);
}

/** Skills that are an end in themselves: an objective that runs one is for that work (its fetches included). */
export const ENDS: ReadonlyMap<Step["skill"], Activity> = new Map([["build", "building"], ["improve_house", "building"], ["farm", "farming"]]);
export const DONE_LABELS_KEPT = 20;

export function newWork(objective: Objective, whisperTo: string | null = null, situation: SituationState | null = null, planned: StepDecision | null = null): Work {
  return { objective, hint: null, asked: null, startedAt: Date.now(), startedAtMonotonic: monotonicNow(), start: null, lastSnapshot: null, doneSteps: 0, doneLabels: [], steps: [], carried: [], taken: 0, badReplies: 0, sentBacks: 0, checked: null, saidLeft: null, checkAway: 0, step: null, running: null, askedPartner: null, turnedDownBy: new Set(), situation, planned, lastFact: "", spokenAt: monotonicNow(), failing: { skill: "", count: 0 }, whisperTo, refused: new Map(), sentBackSteps: new Set(), wanted: new Map(), mined: new Map(), built: false, billed: new Set(), levelSites: new Map(), toolsLost: new Set(), purpose: objective.purpose, misses: new Misses(), toldPlaces: new Set(), animalsOffered: new Set(), startInventory: null, stockMark: 0, stockCost: 0, stockCharged: false, stockRefused: false, handed: false, seen: null, proposedAt: null };
}

/**
 * Records what a step wants to carry, item by item (`Work.wanted`): `get_items`, `hunt` and `craft_item` each ask so many
 * more, so the want is what `inventory` (the bag at the step's start) holds plus the count. The same item twice in one step
 * adds up; the latest step's count for an item wins. Not `counted` (a chat mod's bot, `localizedChat`): every item is
 * wanted one each, as before counts.
 */
export function wantFromStep(work: Work, step: Step, inventory: BotSnapshot["inventory"], counted = true): void {
  const carried = inventoryTotals(inventory);
  const perItem = new Map<string, number>();
  for (const { item, count } of targetItems(step)) perItem.set(item, (perItem.get(item) ?? 0) + count);
  for (const [item, count] of perItem) work.wanted.set(item, counted ? (carried.get(item) ?? 0) + count : 1);
}

/**
 * A step done in full has its items: each wanted one, as before counts (a full inventory and a failed objective then say
 * no more than that). A part-done step (`partly`) has not: its counts stay.
 */
export function releaseWanted(work: Work, step: Step, done: { readonly partly?: boolean }): void {
  if (done.partly === true) return;
  for (const { item } of targetItems(step)) work.wanted.set(item, 1);
}

/** Model validation is speculative until the work loop accepts its answer or error (P4-18 T8a review). */
export function stageWorkValidation(work: Work) {
  const refused = new Map(work.refused);
  const sentBackSteps = new Set(work.sentBackSteps);
  return { refused, sentBackSteps, commit() {
    work.refused.clear();
    for (const [key, count] of refused) work.refused.set(key, count);
    work.sentBackSteps.clear();
    for (const key of sentBackSteps) work.sentBackSteps.add(key);
  } };
}
