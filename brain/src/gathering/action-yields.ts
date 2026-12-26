// What one gathering action may bring into the bag, and what its answer says it brought: a partner's payment made meanwhile is told from it.
import { z } from "zod";
import { mostDrops } from "#src/world/block-drops.ts";
import type { ActOutcome } from "../body.ts";
import type { ItemCount } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { readBag } from "./stacks.ts";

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

const collectedSchema = z.object({ collected: z.object({ gainedByItem: z.record(z.string(), z.number()), blocksBroken: z.number(), lostDrops: z.number().default(0) }) });
const huntedSchema = z.object({ hunt: z.object({ drop: z.string(), gained: z.number() }) });
const craftedSchema = z.object({ craft: z.object({ items: z.array(z.object({ item: z.string(), gained: z.number() })) }) });
const smeltedSchema = z.object({ smelt: z.object({ outputItem: z.string().nullable(), produced: z.number() }) });

/**
 * What the action's answer says it brought, null when it says nothing. A craft and a smelt count what they made. A
 * `collect_block` counts what the bag gained, a payment made meanwhile among it: no more of it is its own than the blocks it
 * broke can drop (game data). A hunt's answer counts the bag alone and names no bound: all of it is taken as its own.
 */
function answerOf(tool: BringingTool, input: Input, result: unknown): readonly ItemCount[] | null {
  if (tool === "collect_block") {
    const collected = collectedSchema.safeParse(result).data?.collected;
    if (collected === undefined) return null;
    const most = mostDrops(String(input.block_name));
    const dropped = Math.max(0, collected.blocksBroken - collected.lostDrops);
    return Object.entries(collected.gainedByItem).map(([item, gained]) => ({ item, count: Math.min(gained, dropped * (most.get(item) ?? 1)) }));
  }
  if (tool === "collect_mob_drop") {
    const hunt = huntedSchema.safeParse(result).data?.hunt;
    return hunt === undefined ? null : [{ item: hunt.drop, count: hunt.gained }];
  }
  if (tool === "craft_item") return craftedSchema.safeParse(result).data?.craft.items.map(({ item, gained }) => ({ item, count: gained })) ?? null;
  const smelt = tool === "smelt_item" ? smeltedSchema.safeParse(result).data?.smelt : undefined;
  return smelt === undefined || smelt.outputItem === null ? null : [{ item: smelt.outputItem, count: smelt.produced }];
}

/**
 * Runs one action that brings items. In a hand-off the trades are told as it starts, and by its answer what it brought. An
 * action that ends without saying (`use_bucket`, a refusal, one that throws) brought what it was asked for when it
 * succeeded, else nothing known.
 */
export async function bringing(context: Pick<SkillContext, "runtime" | "takingOut">, action: Action, run: () => Promise<ActOutcome>): Promise<ActOutcome> {
  if (context.takingOut === undefined) return run();
  const { inventory } = await context.runtime.status();
  const answered = context.takingOut(itemsOf(action).map((item) => ({ item, count: Infinity })), inventory);
  let brought: readonly ItemCount[] = [];
  try {
    const outcome = await run();
    brought = answerOf(action.tool, action.input, outcome.result) ?? (outcome.status === "succeeded" ? askedOf(action) : []);
    return outcome;
  } finally {
    answered(brought, await readBag(context.runtime));
  }
}
