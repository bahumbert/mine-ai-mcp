// One objective on the agent's stack (Work), the step decision and run it is worked with, and the kinds of work that end an objective.
import type { Step } from "../actions.ts";
import type { Activity, ActionTime, ActivityPhase } from "../activities.ts";
import type { StepCaves } from "../cave-evidence.ts";
import type { Objective, StepRecord, WorkDecision } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { arrivalsSince, madeFromStock, type StockEvent, shortfallLevels, stockLevels } from "../stock-log.ts";
import type { BotSnapshot } from "../runtime-client.ts";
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
  /** Bedtime's exact life/order guard, checked with the final fresh status before skill dispatch. */
  canStart?: (snapshot: BotSnapshot | null, dispatch?: boolean) => boolean;
}

/** One objective on the stack and what was done for it. */
export interface Work {
  readonly objective: Objective;
  /** When it was taken on: wall ms for the socialising routine (a talk ended since then is the one it came for), and the same moment monotonic for the conversation controller's ask stamps. */
  readonly startedAt: number;
  readonly startedAtMonotonic: number;
  start: { readonly carried: ReadonlyMap<string, number>; readonly at: number } | null;
  lastSnapshot: BotSnapshot | null;
  doneSteps: number;
  readonly doneLabels: string[];
  readonly steps: StepRecord[];
  /** What was carried after each of `steps` (name:count, sorted; null when unknown); not shown to the model, so prompts do not change. */
  readonly carried: (string | null)[];
  taken: number;
  badReplies: number;
  sentBacks: number;
  /** The last step the order check said goes on, or failed on: asked once per step. */
  checked: StepRecord | null;
  /** Order checks in a row with the model away, on the same step. */
  checkAway: number;
  /** Aborts the step running now: the objective is set aside or stopped, the agent goes on. */
  step: AbortController | null;
  /** The step running now and its controller, for the monitor and the situation events (null when none runs). */
  running: { readonly step: Step; readonly controller: AbortController; requestShelterExit?: (requested: boolean) => void; shelterBegunByDay?: boolean; shelterPhase?: boolean } | null;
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
  /** The items its get_items and craft_item steps went out to obtain: not junk when a full inventory is cleared. */
  readonly wanted: Set<string>;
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
  /** A give of stock was refused by the consent check (`NOT_TRUSTED`): an order that does not end done, with `handed` still false, answers its asker refused. */
  stockRefused: boolean;
  /** A give of items reached the requester (the partner took some): the order's end then never answers its asker refused. */
  handed: boolean;
  /** The bag as this work last read it (totals) and the stock log's length then: what arrives after it is found against it (`arrivalsSince`). */
  seen: { readonly totals: ReadonlyMap<string, number>; readonly mark: number } | null;
  /** What arrived of each item between this work's steps (a partner's give, another order's fetch): stock of this work, not its gain. */
  readonly arrived: Map<string, number>;
  /** The explores of this objective that found nothing, by target; filled for an own objective only (an order or a situation never counts one). */
  readonly misses: Misses;
  /** The kept places an explore of this objective already told (`<mob>:<x>:<z>`) and the items a get_items already told (`get_items:<item>`): each is told once, a new objective tells it again. */
  readonly toldPlaces: Set<string>;
  /** The animal species an explore of this objective stopped for, or saw where it started: each is offered once, a new objective offers it again. */
  readonly animalsOffered: Set<string>;
}

/**
 * Whether the steps of this work get what the animals in sight give (`GameFacts.animalUses`: the animals line's uses and an
 * explore's stop): an own objective, or the work of a hungry question's chosen step; never an order or another situation (spec
 * 2026-12-16-l6-explore-enough D6, 2026-12-16-l6-food-first D5). The one place that says it.
 */
export function getsAnimalUses(work: Pick<Work, "objective" | "situation">): boolean {
  return work.objective.requester === null && (work.situation === null || isHungrySituation(work));
}

/** The work of a hungry question's chosen step: its food need is open by definition. */
export function isHungrySituation(work: Pick<Work, "situation">): boolean {
  return work.situation?.info.kind === "hungry";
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
  /** The gate a step left open inside its pen, named at the end away from it (the record's last words), when one is named. */
  readonly leftOpen?: string;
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

/**
 * Reads the bag before one of this work's steps: what arrived since its last read, outside the stock log, is not its work
 * (`arrived`); a death since then lost what arrived before it. The read becomes `seen`.
 */
export function readBagBeforeStep(work: Work, inventory: BotSnapshot["inventory"], stock: readonly StockEvent[]): void {
  const now = inventoryTotals(inventory);
  if (work.seen !== null) {
    const since = stock.slice(work.seen.mark);
    // A death lost the bag that was read before it: only what came after the last death is measured, from an empty bag.
    const died = since.findLastIndex((event) => event.kind === "died");
    const base = died < 0 ? work.seen.totals : new Map<string, number>();
    if (died >= 0) work.arrived.clear();
    for (const [item, count] of arrivalsSince(base, now, since.slice(died + 1))) work.arrived.set(item, (work.arrived.get(item) ?? 0) + count);
  }
  work.seen = { totals: now, mark: stock.length };
}

/**
 * Closes one step of this work: its carried count is kept, and the bag after a step whose status was read (a stopped one
 * included) becomes `seen`: what the step brought is its own, not arrived. A death during the step lost what had arrived.
 */
export function noteStepEnd(work: Work, carried: Work["carried"][number], after: BotSnapshot | null, stock: readonly StockEvent[]): void {
  work.carried.push(carried);
  if (after === null) return;
  if (stock.slice(work.seen?.mark ?? stock.length).some((event) => event.kind === "died")) work.arrived.clear();
  work.seen = { totals: inventoryTotals(after.inventory), mark: stock.length };
}

/**
 * The stock of the objective since its first step (stock-log.ts): the levels its start and its takes make, the made events
 * since, and what the bag holds now. Null before the first step.
 */
function stockAt(work: Work, inventory: BotSnapshot["inventory"], stock: readonly StockEvent[]): { readonly levels: ReadonlyMap<string, number>; readonly shortfall: ReadonlyMap<string, number>; readonly now: ReadonlyMap<string, number>; readonly since: readonly StockEvent[] } | null {
  if (work.startInventory === null) return null;
  const since = stock.slice(work.stockMark);
  return { levels: stockLevels(work.startInventory, since), shortfall: shortfallLevels(work.startInventory, since), now: inventoryTotals(inventory), since };
}

/**
 * How many of an item `inventory` holds above what the objective started with, less what its stock made (a craft of stock
 * is stock, plan a3 Task 6) and what arrived between its steps from someone else (`arrived`): what its own work fetched
 * (none before its first step).
 */
export function gainedIn(work: Work, inventory: BotSnapshot["inventory"], stock: readonly StockEvent[]): (item: string) => number {
  const now = inventoryTotals(inventory);
  // What the bag holds above the stock it started with: a take from a chest or a death pile is stock, not gained (stock-log.ts);
  // so is what arrived between its steps from someone else (`arrived`), and what the objective's stock made.
  const levels = work.startInventory === null ? null : stockLevels(work.startInventory, stock.slice(work.stockMark));
  const made = madeFromOwnStock(work, inventory, stock);
  return (item) => levels === null ? 0 : Math.max(0, (now.get(item) ?? 0) - (levels.get(item) ?? 0) - (work.arrived.get(item) ?? 0) - made(item).count);
}

/** What the objective's own stock made of an item (`ConsentInput.fromCrafts`): nothing before its first step. */
export function madeFromOwnStock(work: Work, inventory: BotSnapshot["inventory"], stock: readonly StockEvent[]): (item: string) => { readonly count: number; readonly of: readonly string[] } {
  const at = stockAt(work, inventory, stock);
  return (item) => at === null ? { count: 0, of: [] } : madeFromStock(item, at.since, (kind) => at.shortfall.get(kind) ?? 0, (kind) => at.now.get(kind) ?? 0);
}

/** Skills that are an end in themselves: an objective that runs one is for that work (its fetches included). */
export const ENDS: ReadonlyMap<Step["skill"], Activity> = new Map([["build", "building"], ["improve_house", "building"], ["farm", "farming"]]);
export const DONE_LABELS_KEPT = 20;

export function newWork(objective: Objective, whisperTo: string | null = null, situation: SituationState | null = null, planned: StepDecision | null = null): Work {
  return { objective, startedAt: Date.now(), startedAtMonotonic: monotonicNow(), start: null, lastSnapshot: null, doneSteps: 0, doneLabels: [], steps: [], carried: [], taken: 0, badReplies: 0, sentBacks: 0, checked: null, checkAway: 0, step: null, running: null, situation, planned, lastFact: "", spokenAt: monotonicNow(), failing: { skill: "", count: 0 }, whisperTo, refused: new Map(), sentBackSteps: new Set(), wanted: new Set(), built: false, billed: new Set(), levelSites: new Map(), toolsLost: new Set(), purpose: objective.purpose, misses: new Misses(), toldPlaces: new Set(), animalsOffered: new Set(), startInventory: null, stockMark: 0, stockCost: 0, stockCharged: false, stockRefused: false, handed: false, seen: null, arrived: new Map() };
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
