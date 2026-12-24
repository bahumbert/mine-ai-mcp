// Crafting one item (craft_item), with the table, the room and the materials it may be short of.
import { CRAFTING_STATION } from "#src/world/workstations.ts";
import type { Step } from "../actions.ts";
import type { Stacks } from "../gathering/stacks.ts";
import { walkToStation } from "../gathering/stations.ts";
import { consumedBy, FULL_INVENTORY } from "../inventory-room.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { houseReserve } from "../walks.ts";
import { makeRoom } from "./drop-items.ts";
import { getItems } from "./get-items.ts";
import { once, wearGained } from "./single-action.ts";

/** The bag now, or null when the runtime cannot say (the craft then reports nothing). */
const bagOf = (context: SkillContext): Promise<Stacks | null> => context.runtime.status().then((status) => status.inventory, () => null);

/** The recipe materials of this craft (`consumedBy`); none when the runtime cannot say. */
const consumedOf = (context: SkillContext, item: string, count: number): Promise<Set<string>> =>
  consumedBy(context.runtime, "craft_item", { items: [{ item_name: item, count }] }).catch(() => new Set<string>());

/**
 * Crafts one item. A table close by is used where it stands; else the runtime sets a carried one down. With no room for
 * the result or the table, room is made from what the work does not need and the craft runs again; with no table
 * carried, one is made first (run 12: "needs inventory room to store 1 stone_shovel", "No crafting_table is carried").
 */
export async function craftItem(context: SkillContext, step: Extract<Step, { skill: "craft_item" }>, why: string): Promise<SkillResult> {
  const before = await context.runtime.status();
  // The walk to a table keeps an unfinished house's blocks (the table may be far: it lays what it needs to cross).
  await walkToStation({ ...context, walkKeep: (await houseReserve(context)).keep }, CRAFTING_STATION);
  const run = async () => {
    // What the craft took and made is read around its action (plan 2026-12-23-relation-score-range-a3 Task 6): a read that fails tells nothing.
    const bagBefore = await bagOf(context);
    const consumed = context.crafted === undefined ? new Set<string>() : await consumedOf(context, step.item, step.count);
    const result = await once(context, "craft_item", { items: [{ item_name: step.item, count: step.count }] }, why, `crafted ${step.count} ${step.item}`);
    const bagAfter = await bagOf(context);
    if (bagBefore !== null && bagAfter !== null) context.crafted?.(bagBefore, bagAfter, consumed);
    return wearGained(context, before, result);
  };
  const first = await run();
  // A craft that stopped part way (`partial`, a full inventory after earlier crafts) is read part done: its room retry runs too.
  const unfinished = first.status === "failed" || (first.status === "done" && first.partly === true);
  if (!unfinished) return first;
  if (FULL_INVENTORY.test(first.detail) && (await makeRoom(context, await consumedBy(context.runtime, "craft_item", { items: [{ item_name: step.item, count: step.count }] })))) return run();
  if (first.status === "done") return first;
  if (/WORKSTATION_NOT_CARRIED/u.test(first.detail)) {
    const table = await getItems(context, [{ item: CRAFTING_STATION, count: 1 }], { purpose: `crafting ${step.item}`, means: true });
    if (table.status === "stopped") return table;
    return table.status === "done" ? run() : { status: "failed", detail: `${first.detail}; making a crafting table failed: ${table.detail}` };
  }
  // Run 12: 16 crafts lacked raw materials; get_items gathers them and crafts (one clear next step).
  return first.detail.includes("CRAFT_MATERIALS_MISSING")
    ? { status: "failed", detail: `${first.detail} craft only uses what you carry: \`get_items ${step.item} ${step.count}\` gathers the missing materials and crafts it.` }
    : first;
}
