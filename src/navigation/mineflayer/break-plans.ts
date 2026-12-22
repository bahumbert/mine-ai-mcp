// Break plans per block state (the tool and the dig time a bot needs), per bot, and the table that keeps answers per state.
import type { Bot } from "mineflayer";
import type { ToolSelection } from "../movements/policy.js";
import { selectHarvestTool, toolSelection } from "./harvest-tool.js";
import { blockClass } from "./world.js";
import type { LoadedBlock } from "../world/world.js";

/** What breaking one block state costs with the current inventory, independent of where it sits. */
export interface BreakPlan {
  readonly blockType: number;
  readonly harvestable: boolean;
  readonly requiresExplicitRemoval: boolean;
  readonly tool: ToolSelection;
}

/**
 * Break plans per block state, forgotten whenever the inventory or the bot's
 * status effects change, since both move the fastest tool and its dig time.
 *
 * Search asks about every solid cell a movement could dig through, so this
 * lookup runs thousands of times per search; choosing a tool means a dig-time
 * calculation per carried item, which is far too much to repeat per cell.
 *
 * One cache per bot, not per policy. A policy is made for every route, and a
 * fight or a pickup makes several a minute; a cache with its own listeners
 * on each of them left the inventory with a listener per route ever run.
 */
const breakPlans = new WeakMap<Bot, BreakPlans>();

/** The cached break plans of one bot: the known plans by state id, and the version that counts their forgetting. */
export interface BreakPlans {
  readonly known: Map<number, BreakPlan>;
  /** Counts the times the plans were forgotten, so a table built on them knows when it has gone stale. */
  version: number;
}

/** Reads a bot's break plan per state id, and the version a table built on those plans is checked against. */
export interface BreakPlanner {
  plan(stateId: number): BreakPlan;
  readonly version: number;
}

/** The bot's cached break plans, one cache per bot; the first call attaches its listeners. */
export function breakPlanner(bot: Bot): BreakPlanner {
  const Block = blockClass(bot);
  let plans = breakPlans.get(bot);
  if (!plans) {
    const cache: BreakPlans = { known: new Map<number, BreakPlan>(), version: 0 };
    const forget = () => {
      cache.known.clear();
      cache.version += 1;
    };
    const forgetOwnEffect = (entity: { id: number }) => {
      if (entity.id === bot.entity.id) forget();
    };
    bot.inventory.on("updateSlot", forget);
    bot.on("entityEffect", forgetOwnEffect);
    bot.on("entityEffectEnd", forgetOwnEffect);
    breakPlans.set(bot, cache);
    plans = cache;
  }
  const cache = plans;
  return {
    plan(stateId) {
      let plan = cache.known.get(stateId);
      if (!plan) {
        const block = Block.fromStateId(stateId, 0);
        const tool = selectHarvestTool(bot, block);
        plan = {
          blockType: block.type,
          // Unlike ordinary terrain, a spawner cannot be recovered by mining.
          // Travel through the fortress destroyed the source of later hunts.
          // Explicit excavation remains available through isRequestedBreak.
          requiresExplicitRemoval: block.name === "spawner",
          harvestable: block.canHarvest(tool?.type ?? null),
          tool: toolSelection(bot, block, tool),
        };
        cache.known.set(stateId, plan);
      }
      return plan;
    },
    get version() {
      return cache.version;
    },
  };
}

/**
 * One answer per block state, kept beside the observation it was made from.
 *
 * Search asks the policy about the same few dozen states tens of thousands
 * of times per route, and most of every answer depends on the state alone,
 * so it is settled once per state, the way Baritone's `PrecomputedData`
 * settles a block state's walkability. A state's observation is one shared
 * object in production, so recognising it is a pointer compare; a test that
 * hands in an observation of its own is answered afresh, not from the table.
 */
export class StateTable<T> {
  readonly #blocks: (LoadedBlock | undefined)[];
  readonly #answers: (T | undefined)[];

  constructor(states: number) {
    this.#blocks = new Array<LoadedBlock | undefined>(states).fill(undefined);
    this.#answers = new Array<T | undefined>(states).fill(undefined);
  }

  lookup(block: LoadedBlock): T | undefined {
    return this.#blocks[block.stateId] === block ? this.#answers[block.stateId] : undefined;
  }

  remember(block: LoadedBlock, answer: T): T {
    this.#blocks[block.stateId] = block;
    this.#answers[block.stateId] = answer;
    return answer;
  }

  clear(): void {
    this.#blocks.fill(undefined);
    this.#answers.fill(undefined);
  }
}

/** How many block states the registry names: the size of a table indexed by state id. */
export function stateCount(registry: Bot["registry"]): number {
  let highest = 0;
  for (const block of registry.blocksArray) if (block.maxStateId > highest) highest = block.maxStateId;
  return highest + 1;
}
