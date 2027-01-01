// The hungry question (plan 2026-12-16-l6-food-first Task 4, spec D5): when a hungry bot with no food is asked, what it is told, and the food it can name.
import { targetItems, type Step } from "../actions.ts";
import { carriesFood, FOOD, foodSources, type FoodSource } from "../gathering/food-source.ts";
import type { Persona } from "../persona.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";
import { REGENERATION_HUNGER } from "../../../src/world/food.ts";
import { sleepMs } from "../wall-timers.ts";
import type { SituationInfo } from "./situations.ts";

/** The persona setting's default: the bar at or under which a bot with no food is asked (the ticket's number). */
export const HUNGRY_AT_DEFAULT = 6;
/** The persona's bar, or the default. */
export const hungryAtOf = (persona: Pick<Persona, "settings">): number => persona.settings.hungryAt ?? HUNGRY_AT_DEFAULT;
/** A new question each this many hunger points lower than the last one answered (an estimate: 3 questions per fall at the default). */
export const HUNGER_ASK_STEP = 3;
/** How many of an item the menu's get_items options ask for (an estimate: a meal's worth, as the options of the night menu are round numbers). */
export const HUNGRY_FETCH_COUNT = 5;
/** The reading of the food sources is cut here, its answer then none (an estimate; a slow read holds no other event: it only delays the question that asks for food, `asksFood`). */
export const HUNGRY_READ_MS = 5_000;
/** The details the watch ends its question with: food carried again, and no more hunger. */
export const HUNGER_ENDS = { carried: "food carried again", fed: "no longer hungry" } as const;

/** What the question's texts say of the bot. */
export interface HungerState {
  readonly food: number;
}

export const hungerCause = ({ food }: HungerState): string => `You are hungry (${food}/20) and carry no food`;
export const hungerObjective = ({ food }: HungerState): string => `you are hungry (${food}/20) with no food: decide what to do now`;

/** Whether the status says what each stack is: an older runtime sends no families, and then nothing says that no food is carried. */
export function carriedKnown(snapshot: Pick<BotSnapshot, "inventory">): boolean {
  return snapshot.inventory.every((stack) => stack.families !== undefined);
}

/**
 * Whether the question asks for food (plan 2026-12-27-fix-hurt-no-food Task 10): a hungry bot, or a hurt one under the healing
 * bar with no food carried and an inventory that says what each stack is (without families nothing new is asked).
 */
export function asksFood(info: SituationInfo, snapshot: BotSnapshot): boolean {
  if (info.kind === "hungry") return true;
  return info.kind === "low_health" && snapshot.food < REGENERATION_HUNGER && carriedKnown(snapshot) && !carriesFood(snapshot);
}

/** Why an open question ends with no cut of the step it chose, or null while the bot is still hungry with no food. */
export function hungerEnd(snapshot: BotSnapshot, hungryAt: number): string | null {
  if (carriesFood(snapshot)) return HUNGER_ENDS.carried;
  return snapshot.food > hungryAt ? HUNGER_ENDS.fed : null;
}

/**
 * The rule over snapshots: due when the bot is at or under the bar, carries no food (an avoided one, rotten flesh, is none) and
 * has not been asked since the last reset, or 3 points lower than the last question it answered. The mark is the hunger of
 * the last question; one that ended with no answer gives its mark back. Reset: hunger above the bar, food carried, a death.
 */
export class HungerWatch {
  #asked: number | null = null;
  #before: number | null = null;
  #open = false;

  /** Resets and gives a lost question's mark back: call it first at each observation, `open` telling whether a hungry question is still on. */
  settle(snapshot: BotSnapshot, hungryAt: number, open: boolean): void {
    if (this.#open && !open) { this.#asked = this.#before; this.#open = false; }
    if (snapshot.food > hungryAt || carriesFood(snapshot)) this.reset();
  }

  reset(): void {
    this.#asked = null;
    this.#before = null;
    this.#open = false;
  }

  due(snapshot: BotSnapshot, hungryAt: number): boolean {
    if (snapshot.food > hungryAt || snapshot.health <= 0 || !carriedKnown(snapshot) || carriesFood(snapshot)) return false;
    return this.#asked === null || snapshot.food <= this.#asked - HUNGER_ASK_STEP;
  }

  /** A question is raised at this hunger. */
  mark(food: number): void {
    this.#before = this.#asked;
    this.#asked = food;
    this.#open = true;
  }

  /** The question got an answer (a carry on included): its mark stays. */
  answered(): void {
    this.#open = false;
  }
}

/**
 * The food the question that asks for food (`asksFood`: hungry, or hurt under the healing bar with no food) names, and the words that say a step already gets food. The foods of the game are read once for the
 * session (the runtime keeps them); the sources are read before each model request of a question, with its signal, and kept per
 * question: a menu built again (a retry, a later call) shows the last read.
 */
export class HungerFoods {
  #names: ReadonlySet<string> | null = null;
  #reading = false;
  readonly #sources = new WeakMap<SituationInfo, readonly FoodSource[]>();

  /** `runtime` and `self` (the bot's name) are read at each use: the bot may be restarted between two reads. */
  constructor(private readonly runtime: () => BotRuntime, private readonly self: () => string) {}

  /** Starts the read of the foods of the game, once it has not succeeded: a failed read is made again at the next call. */
  warm(): void {
    if (this.#names !== null || this.#reading) return;
    this.#reading = true;
    void this.runtime().foods().then((foods) => { this.#names = new Set(foods.map(({ name }) => name)); }, () => undefined).finally(() => { this.#reading = false; });
  }

  /** The step gets food: it fetches the word `food` or a food of the game, or it is an `eat` or a `farm`. Foods not read yet: it does not (the bot is asked). */
  getting(step: Step | undefined): boolean {
    if (step === undefined) return false;
    if (step.skill === "eat" || step.skill === "farm") return true;
    return targetItems(step).some(({ item }) => item === FOOD || this.#names?.has(item) === true);
  }

  sourcesOf(info: SituationInfo): readonly FoodSource[] | undefined {
    return this.#sources.get(info);
  }

  /**
   * Reads the sources for this question; a read that fails, takes longer than `HUNGRY_READ_MS` or is given up (`yieldTo`: another
   * decision is waiting behind this one, which must not wait for a read) gives none. An abort of `signal` leaves what was kept.
   */
  async read(info: SituationInfo, snapshot: BotSnapshot, signal: AbortSignal, yieldTo: AbortSignal): Promise<void> {
    if (!asksFood(info, snapshot)) return;
    const done = new AbortController();
    const bound = AbortSignal.any([signal, done.signal, yieldTo]);
    const none = sleepMs(HUNGRY_READ_MS, bound).then((): readonly FoodSource[] => [], (): readonly FoodSource[] => []);
    const sources = await Promise.race([foodSources(this.runtime(), this.self(), snapshot, bound).catch((): readonly FoodSource[] => []), none]);
    done.abort();
    if (!signal.aborted) this.#sources.set(info, yieldTo.aborted ? [] : sources);
  }
}
