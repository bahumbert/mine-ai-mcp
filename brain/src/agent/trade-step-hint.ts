// The trade hint at a step (spec 2026-12-24-wild-trade F5): an own objective's get_items or explore that falls short, and
// that trading may save, is named after with whom to ask; the step's own result stays as it was. The same step sent again
// runs. It states facts; the model chooses.
import { targetItems, type Step } from "../actions.ts";
import { BodyDown } from "../body-down.ts";
import { ANSWERED_BY, caringAnswer, caringNeeds, prefersRanged, type CaringFacts, type CaringKind } from "../caring.ts";
import { nearlyWorn } from "../carried-stack.ts";
import { AVOIDED_FOOD } from "../gathering/food-source.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { stepTradeWords } from "../opportunities.ts";
import { stackSizeOf } from "../relations/item-ids.ts";
import { carriedOf } from "../relations/items.ts";
import { NO_STOCK, ownChestWith } from "../relations/own-chests.ts";
import type { AskedBot } from "../relations/trade-hint.ts";
import { MINUTE_MS, type ItemCount } from "../relations/types.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { isCreature } from "../skills/explore.ts";
import { answersCarried } from "../skills/get-items-carried.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import type { GameFacts } from "./game-facts.ts";
import { drawPull } from "./goal-input.ts";
import type { OpportunitySource } from "./house-opportunities.ts";
import { houseTradeNeeds } from "./house-trade-needs.ts";
import { acquaintancesFor, partners, type TradeWorkHost } from "./trade-work.ts";
import type { Work } from "./work.ts";

/** An item hinted is not hinted again for this long: the model has had its say on it. */
const HINT_AGAIN_MS = 10 * MINUTE_MS;

/** The families a weapon, a tool, armour and food are carried as: what the caring needs are answered by. */
const NEED_FAMILIES: readonly string[] = [...ANSWERED_BY.weapon, ...ANSWERED_BY.ranged, ...ANSWERED_BY.tools, ...ANSWERED_BY.armour_unworn, ...ANSWERED_BY.food, AVOIDED_FOOD];

/** What a step sets out to fetch: a `get_items` list, or what an `explore` looks for. A creature, a biome and `food` are no item. */
function fetchedBy(step: Step): readonly ItemCount[] {
  const asked = step.skill === "get_items" ? targetItems(step)
    : step.skill === "explore" && step.for !== undefined && !isCreature(step.for) ? [{ item: step.for, count: 1 }]
      : [];
  return asked.filter(({ item }) => stackSizeOf(item) !== null);
}

/**
 * The first item of a fetch the bag still falls short of, with the count still missing: a get_items wants what `wanted`
 * says (the bag's count at its start plus the count asked); an explore wants one more. Undefined when none is short.
 */
function shortOf(fetched: readonly ItemCount[], inventory: BotSnapshot["inventory"], work: Work, step: Step): ItemCount | undefined {
  for (const { item, count } of fetched) {
    const carried = carriedOf(inventory, item);
    const target = step.skill === "explore" ? carried + 1 : (work.wanted.get(item) ?? carried + count);
    if (carried < target) return { item, count: target - carried };
  }
  return undefined;
}

/**
 * Whether a step's result fell short of what it set out to get: failed, done part way, or an explore that saw none of what
 * it sought (it still answers done). Only such a result is named after with trading.
 */
export function fellShort(step: Step, result: SkillResult): boolean {
  if (result.status === "failed") return true;
  if (result.status !== "done" || result.told === true) return false;
  return result.partly === true || (step.skill === "explore" && result.explored?.found === false);
}

/** Only the character's own objective is hinted: an order, a situation, a trade's hand-off and a village errand (its need is the poster's) fetch as they are told. */
const ownFetch = ({ objective, situation }: Work): boolean => objective.requester === null && situation === null && objective.handoff === undefined && objective.needErrand === undefined;

/** The caring needs for a weapon, armour, a tool or food. */
const SURVIVAL: ReadonlySet<CaringKind> = new Set(["weapon", "ranged", "tools", "tool_wear", "food", "armour_unworn"]);

/** Whether what is fetched answers a need she has now for a weapon, armour, a tool or food, by the caring needs' own test. */
async function neededNow(host: TradeWorkHost, snapshot: BotSnapshot, fetched: readonly ItemCount[], { objective }: Work): Promise<boolean> {
  const { runtime, persona } = host.options;
  // A caring objective's steps are how she gets what she needs, ingredients included: while such a need is open none is hinted.
  if (objective.purpose === "caring") {
    const facts: CaringFacts = { snapshot, ownHome: true, unfinished: false, ranged: null, prefersRanged: prefersRanged(snapshot), foodReserve: persona.foodReserve, chest: null };
    if (caringNeeds(facts, 1).some(({ kind }) => SURVIVAL.has(kind))) return true;
  }
  // A worn-out tool's own family too: its replacement is a need whatever the tool.
  const families = [...new Set([...NEED_FAMILIES, ...snapshot.inventory.filter(nearlyWorn).flatMap((stack) => stack.families ?? [])])];
  const members = await Promise.all(families.map(async (family) => ({ family, items: new Set(await runtime.itemFamily(family)) })));
  const names = new Set(fetched.map(({ item }) => item));
  const got = [...names].map((name) => ({ name, count: carriedOf(snapshot.inventory, name) + 1, families: members.filter(({ items }) => items.has(name)).map(({ family }) => family) }));
  const after = { inventory: [...snapshot.inventory.filter((stack) => !names.has(stack.name)), ...got] };
  // `ownHome` true: a first tool is a need here with or without a house.
  return caringAnswer(snapshot, after, prefersRanged(snapshot), true, names, persona.foodReserve);
}

/** The hints one bot has given, in memory only. */
export class TradeStepHints {
  /** Per item, when it was last hinted (monotonic). */
  private readonly hintedAt = new Map<string, number>();

  /** A get_items that has run gets or finds out of reach what it fetches: no longer one only a hint has named. */
  tried(host: TradeWorkHost, step: Step): void {
    if (step.skill === "get_items") host.asks.needs.tried(fetchedBy(step).map(({ item }) => item));
  }

  /**
   * The words a step that fell short is answered with, or null: no hint. A failed read gives null. The signal of `context`
   * is the step's: a step stopped meanwhile is not hinted and spends nothing.
   */
  async hintFor(host: TradeWorkHost, facts: GameFacts, work: Work, step: Step, snapshot: BotSnapshot, context: Pick<SkillContext, "signal" | "toldItems">): Promise<string | null> {
    const fetched = fetchedBy(step);
    // A get_items the bag already answers fetches nothing: there is no fetch for a trade to save.
    if (fetched.length === 0 || (step.skill === "get_items" && answersCarried(context.toldItems, snapshot.inventory, fetched))) return null;
    return this.words(host, facts, work, step, snapshot, context.signal);
  }

  private async words(host: TradeWorkHost, facts: GameFacts, work: Work, step: Step, snapshot: BotSnapshot, signal: AbortSignal): Promise<string | null> {
    const fetched = fetchedBy(step);
    const short = shortOf(fetched, snapshot.inventory, work, step);
    if (short === undefined || !ownFetch(work) || monotonicNow() - (this.hintedAt.get(short.item) ?? -Infinity) < HINT_AGAIN_MS) return null;
    try {
      const found = await this.worthTrading(host, facts, work, snapshot, fetched, short);
      if (found === null || signal.aborted) return null;
      const { need, ask } = found;
      this.hintedAt.set(short.item, monotonicNow());
      // What it was out to get stays wanted: given up, the objective leaves the need the goal's trade line reads.
      // An explore names no count: a larger one the work already wants stays.
      work.wanted.set(need.item, Math.max(need.count, work.wanted.get(need.item) ?? 0));
      host.asks.hinted(need, snapshot.inventory, monotonicNow());
      // What makes a `trade` answer of this objective, and the step an event finds running while it asks.
      work.hint = { item: need.item, names: ask.map(({ name }) => name), step, next: true };
      host.options.log(`trade: step hint ${need.item}`);
      return stepTradeWords(need.item, need.reason, ask);
    } catch (error) {
      if (error instanceof BodyDown) throw error;
      host.options.log(`could not tell whether trading may get ${short.item} instead: ${String(error)}`);
      return null;
    }
  }

  /**
   * The short item with why a trade is worth it and whom to ask, or null. The cheap tests come first. `short` is missing
   * `short.count` now: the need asks for what the step wanted to carry (the count now carried plus the missing one).
   */
  private async worthTrading(host: TradeWorkHost, facts: GameFacts, work: Work, snapshot: BotSnapshot, fetched: readonly ItemCount[], short: ItemCount): Promise<{ readonly need: ItemCount & { readonly reason: string }; readonly ask: readonly AskedBot[] } | null> {
    // What lies in an own chest is fetched from there, not traded for.
    const stock = await host.relations?.ownStock(snapshot) ?? NO_STOCK;
    if (ownChestWith(stock, short.item) !== null) return null;
    const ask = acquaintancesFor(host, snapshot, { ...short, reason: "" });
    if (ask === undefined) return null;
    const { persona, runtime, log } = host.options;
    const source: OpportunitySource = { memory: host.memory, facts, runtime, style: persona.style, self: persona.username, log };
    const [need] = await houseTradeNeeds(source, snapshot, [short], drawPull(source, snapshot, persona, partners(host), 0));
    return need === undefined || await neededNow(host, snapshot, fetched, work) ? null : { need, ask };
  }
}
