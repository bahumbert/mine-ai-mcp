// What one gathering action may bring into the bag, and what its answer says it brought: a partner's payment made meanwhile is told from it.
import { z } from "zod";
import { mostDrops } from "#src/world/block-drops.ts";
import type { ActOutcome } from "../body.ts";
import type { ItemCount } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { carried, readBag, type Stacks } from "./stacks.ts";

/** The actions of a gathering that bring items. A walk brings none. */
export type BringingTool = "collect_block" | "collect_mob_drop" | "craft_item" | "smelt_item" | "use_bucket";

type Input = Readonly<Record<string, unknown>>;

const craftInputSchema = z.object({ items: z.array(z.object({ item_name: z.string(), count: z.number() })) });

/** One action to run. `makes`: the item a smelt or a filled bucket gives, which no input names. */
interface Action { readonly tool: BringingTool; readonly input: Input; readonly makes?: string }

/** What the action is asked for, by name and count. */
function askedOf({ tool, input, makes }: Action): readonly ItemCount[] {
  const count = Number(input.count ?? 1);
  if (makes !== undefined) return [{ item: makes, count }];
  if (tool === "craft_item") return (craftInputSchema.safeParse(input).data?.items ?? []).map((made) => ({ item: made.item_name, count: made.count }));
  if (tool === "collect_mob_drop") return [{ item: String(input.drop_name), count }];
  return tool === "collect_block" ? [{ item: String(input.drop ?? input.block_name), count }] : [];
}

/** Every item the action may bring. A block brings what its loot table names, whatever the tool. */
function itemsOf(action: Action): readonly string[] {
  const dropped = action.tool === "collect_block" ? [...mostDrops(String(action.input.block_name)).keys()] : [];
  return [...new Set([...askedOf(action).map(({ item }) => item), ...dropped])];
}

const collectedSchema = z.object({ collected: z.object({ gainedByItem: z.record(z.string(), z.number()), blocksBroken: z.number(), lostDrops: z.number().default(0), fortune: z.boolean().default(false) }) });
const huntedSchema = z.object({ hunt: z.object({ drop: z.string(), gained: z.number() }) });
const craftedSchema = z.object({ craft: z.object({ items: z.array(z.object({ item: z.string(), gained: z.number() })) }) });
const smeltedSchema = z.object({ smelt: z.object({ outputItem: z.string().nullable(), produced: z.number() }) });
/** The progress of a craft or a smelt (`craftCheckpointSchema`, `smeltCheckpointSchema`): all that one cut before its end answers. */
const craftProgressSchema = z.object({ items: z.array(z.object({ item: z.string(), gained: z.number(), crafted: z.number() })) });
const smeltProgressSchema = z.object({ outputItem: z.string().nullable(), produced: z.number() });

/**
 * What the action's answer says it brought, null when it says nothing. A craft and a smelt count what they made. A
 * `collect_block` counts what the bag gained, a payment made meanwhile among it: no more of it is its own than the blocks it
 * broke can drop (game data), and all of it where the data does not say (a tool with fortune, a mod's block). A hunt's answer
 * counts the bag alone and names no bound: all of it is taken as its own.
 */
function answerOf(tool: BringingTool, input: Input, result: unknown): readonly ItemCount[] | null {
  if (tool === "collect_block") {
    const collected = collectedSchema.safeParse(result).data?.collected;
    if (collected === undefined) return null;
    const most = mostDrops(String(input.block_name));
    const dropped = Math.max(0, collected.blocksBroken - collected.lostDrops);
    const mostOf = (item: string) => dropped === 0 ? 0 : dropped * (collected.fortune ? Infinity : most.get(item) ?? Infinity);
    return Object.entries(collected.gainedByItem).map(([item, gained]) => ({ item, count: Math.min(gained, mostOf(item)) }));
  }
  if (tool === "collect_mob_drop") {
    const hunt = huntedSchema.safeParse(result).data?.hunt;
    return hunt === undefined ? null : [{ item: hunt.drop, count: hunt.gained }];
  }
  if (tool === "craft_item") return craftedSchema.safeParse(result).data?.craft.items.map(({ item, gained }) => ({ item, count: gained })) ?? null;
  const smelt = tool === "smelt_item" ? smeltedSchema.safeParse(result).data?.smelt : undefined;
  return smelt === undefined || smelt.outputItem === null ? null : [{ item: smelt.outputItem, count: smelt.produced }];
}

/** What a craft or a smelt with no answer of its own had made when it ended, by the runtime's record of it; null when none tells. */
function madeByThen(tool: BringingTool, progress: unknown): readonly ItemCount[] | null {
  if (tool === "craft_item") return craftProgressSchema.safeParse(progress).data?.items.map(({ item, gained, crafted }) => ({ item, count: Math.max(0, Math.min(gained, crafted)) })) ?? null;
  const smelt = tool === "smelt_item" ? smeltProgressSchema.safeParse(progress).data : undefined;
  if (smelt === undefined) return null;
  return smelt.outputItem === null ? [] : [{ item: smelt.outputItem, count: smelt.produced }];
}

/**
 * What an ended action brought. One that does not say brought what it was asked for when it succeeded, up to that count of
 * what the bag gained when it was cut (what it made it keeps), and nothing known when it failed or was never sent.
 */
function broughtBy(action: Action, outcome: ActOutcome, before: Stacks, after: Stacks | null): readonly ItemCount[] {
  const told = answerOf(action.tool, action.input, outcome.result) ?? madeByThen(action.tool, outcome.checkpoint);
  if (told !== null) return told;
  if (outcome.status === "succeeded") return askedOf(action);
  if (outcome.status !== "cancelled" || outcome.unsent === true || after === null) return [];
  return askedOf(action).map(({ item, count }) => ({ item, count: Math.max(0, Math.min(count, carried(after, item) - carried(before, item))) }));
}

/** Runs one action that brings items. In a hand-off the trades are told as it starts, and what it brought as it ends (nothing known when it throws). */
export async function bringing(context: Pick<SkillContext, "runtime" | "takingOut">, action: Action, run: () => Promise<ActOutcome>): Promise<ActOutcome> {
  if (context.takingOut === undefined) return run();
  const { inventory } = await context.runtime.status();
  const answered = context.takingOut(itemsOf(action).map((item) => ({ item, count: Infinity })), inventory);
  let outcome: ActOutcome | null = null;
  try {
    outcome = await run();
    return outcome;
  } finally {
    const after = await readBag(context.runtime);
    answered(outcome === null ? [] : broughtBy(action, outcome, inventory, after), after);
  }
}
