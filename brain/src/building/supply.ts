// What the bot can supply for a bill of materials (spec 2026-12-24-small-homes D4 "Which"): carried or in its home's chests,
// a block that drops it seen within SUPPLY_RANGE (or a routine block), or crafted or smelted from what is supplied, two
// levels deep. A failed read gives null for the whole bill: never a line that says "not seen".
import { ROUTINE_MATERIALS } from "#src/runtime/frontier.js";
import type { FixedGameData } from "../gathering/fixed-game-data.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import type { MaterialCount } from "./blueprint.ts";

/** How far (horizontally, in blocks) a seen block may be from the bot to count as supply: an estimate (spec D4). */
export const SUPPLY_RANGE = 256;

/** Craft or smelt levels above what is carried or dropped: a pane crafted from smelted glass is two (spec D4). */
const SUPPLY_LEVELS = 2;

/** One way to make an item: a craft needs all its parts, a smelt any one of them. */
export interface MakeWay {
  readonly kind: "craft" | "smelt";
  readonly parts: readonly MaterialCount[];
}

/** The reads a supply check makes; {@link supplyReadsOf} answers them from the runtime. */
export interface SupplyReads {
  /** How many of an item the bot carries (or keeps in its home's chests). */
  held(item: string): Promise<number>;
  /** The blocks an item drops from by an ordinary break, planted crops left out. */
  dropBlocks(item: string): Promise<readonly string[]>;
  /** Which of these blocks the bot's map saw within range, by name; null when the read failed. */
  seenBlocks(blocks: readonly string[]): Promise<readonly string[] | null>;
  /** The ways to make `count` of an item: its recipes and its furnace recipes. */
  waysOf(item: string, count: number): Promise<readonly MakeWay[]>;
}

/**
 * The items of `bill` the bot cannot supply, or null when a read failed (an item whose supply it could not check gets no
 * line at all).
 */
export async function supplyOf(bill: readonly MaterialCount[], reads: SupplyReads): Promise<{ readonly missing: string[] } | null> {
  try {
    const missing: string[] = [];
    for (const { item, count } of bill) {
      if (!(await suppliedAt(item, count, SUPPLY_LEVELS, reads))) missing.push(item);
    }
    return { missing };
  } catch {
    return null;
  }
}

/** Whether `count` of `item` is carried, dropped within range, or made from supplied parts `levels` deep. */
async function suppliedAt(item: string, count: number, levels: number, reads: SupplyReads): Promise<boolean> {
  if ((await reads.held(item)) >= count) return true;
  if (await dropsSupplied(item, reads)) return true;
  if (levels === 0) return false;
  for (const way of await reads.waysOf(item, count)) {
    const supplied = way.kind === "craft" ? await allSupplied(way.parts, levels - 1, reads) : await anySupplied(way.parts, levels - 1, reads);
    if (supplied) return true;
  }
  return false;
}

/** Every part supplied (a craft). */
async function allSupplied(parts: readonly MaterialCount[], levels: number, reads: SupplyReads): Promise<boolean> {
  for (const part of parts) {
    if (!(await suppliedAt(part.item, part.count, levels, reads))) return false;
  }
  return true;
}

/** Any one part supplied (a smelt: any one of its inputs cooks). */
async function anySupplied(parts: readonly MaterialCount[], levels: number, reads: SupplyReads): Promise<boolean> {
  for (const part of parts) {
    if (await suppliedAt(part.item, part.count, levels, reads)) return true;
  }
  return false;
}

/**
 * Whether a break drops the item where the bot can get it: one of its drop blocks is routine (stone, dirt, ores…), or
 * the bot's map saw one of them within range. A seen read that failed throws (the whole check is then null).
 */
async function dropsSupplied(item: string, reads: SupplyReads): Promise<boolean> {
  const blocks = await reads.dropBlocks(item);
  if (blocks.length === 0) return false;
  if (blocks.some((block) => ROUTINE_MATERIALS.has(block))) return true;
  const seen = await reads.seenBlocks(blocks);
  if (seen === null) throw new Error(`the seen read for ${item} failed`);
  return seen.length > 0;
}

/**
 * The reads of a supply check: `held` as given (the caller counts the carried and home-chest stacks), seen blocks from the
 * map within {@link SUPPLY_RANGE} of `from`, and what no world changes from `data`: drop blocks (planted crops left out),
 * every crafting recipe of an item and its furnace recipes. A seen question is asked of the runtime once for these reads'
 * lifetime: several bills (one per house offered) repeat it.
 */
export function supplyReadsOf(runtime: BotRuntime, from: Position, held: (item: string) => number | Promise<number>, data: FixedGameData): SupplyReads {
  const asked = new Map<string, Promise<unknown>>();
  const once = <Answer>(question: string, read: () => Promise<Answer>): Promise<Answer> => {
    const known = asked.get(question) as Promise<Answer> | undefined;
    if (known !== undefined) return known;
    const answer = read();
    asked.set(question, answer);
    return answer;
  };
  return {
    held: async (item) => held(item),
    dropBlocks: (item) => once(`drops ${item}`, () => data.dropBlocks(runtime, item)),
    seenBlocks: (blocks) => once(`seen ${blocks.join()}`, () => runtime.seenMaterials(blocks, from, SUPPLY_RANGE)),
    waysOf: (item, count) => once(`ways ${count} ${item}`, async () => {
      // An unknown furnace answer throws, so the whole check is null (never "not seen").
      const furnace = await data.furnaceRecipes(runtime, item);
      const crafts = data.craftRecipes(item).map((recipe): MakeWay => ({
        kind: "craft",
        parts: recipe.parts.map((part) => ({ item: part.item, count: part.count * Math.ceil(count / recipe.makes) })),
      }));
      const smelts = furnace.map((recipe): MakeWay => ({ kind: "smelt", parts: recipe.inputs.map((input) => ({ item: input, count: Math.ceil(count / recipe.count) })) }));
      return [...crafts, ...smelts];
    }),
  };
}
