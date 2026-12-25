// Which wooden door a temporary house can have: the carried or own one, else the one the bot can craft from the wood near it.
import { BodyDown, type BotRuntime, type CraftingNeeds, type ItemCount } from "../runtime-client.ts";
import type { BotSnapshot } from "../runtime-status.ts";
import { nearbyWoods, newKnowledge } from "../gathering/how-to-get.ts";
import { needsTable, TABLE } from "../gathering/plan-round.ts";
import { carriedDoor } from "./materials.ts";

/** The last answer the planner settled, per runtime and family: asked again only when the inventory, the chunk or `own` changes. */
const settled = new WeakMap<BotRuntime, Map<string, { readonly key: string; readonly item: string }>>();

/**
 * Which wooden door a temporary house gets: `own` when it is carried, else a carried door the hand opens, else the door
 * the planner can craft now, else the door whose missing wood is nearest and smallest, else `own`. Any failure gives `own`.
 * With no `own` only a carried door is answered (the planner is asked for a door the house has, never for none).
 */
export function houseDoor(runtime: BotRuntime, own: string | undefined, snapshot: Pick<BotSnapshot, "inventory" | "position">): Promise<string | undefined> {
  return houseItem(runtime, "wooden_door", own, snapshot, async (inventory) => {
    const kinds = await runtime.blockKinds(inventory.map((stack) => stack.name));
    return carriedDoor(inventory, (name) => kinds[name]);
  }, own !== undefined);
}

/** Which sign a small home gets (spec 2026-12-24-small-homes D2): a carried sign of the sign family, else the one the planner can craft, as {@link houseDoor} chooses a door; with none carried, craftable or near, no answer. */
export function houseSign(runtime: BotRuntime, snapshot: Pick<BotSnapshot, "inventory" | "position">): Promise<string | undefined> {
  return houseItem(runtime, "sign", undefined, snapshot, async (inventory) => inventory.find(({ count, families }) => count > 0 && families?.includes("sign") === true)?.name, true);
}

/**
 * The item of `family` a house gets: `own` when it is carried, else `carriedOf`'s answer, else (when `planWithoutOwn`, or
 * with an `own`) the member the planner can craft now, else the member whose missing wood is nearest and smallest, else
 * `own`. A failure gives `own`.
 */
async function houseItem(runtime: BotRuntime, family: string, own: string | undefined, snapshot: Pick<BotSnapshot, "inventory" | "position">, carriedOf: (inventory: BotSnapshot["inventory"]) => Promise<string | undefined>, planWithoutOwn: boolean): Promise<string | undefined> {
  const { inventory, position } = snapshot;
  if (own !== undefined && inventory.some((stack) => stack.name === own)) return own;
  try {
    // Same inventory, chunk and own as the settled answer: the carried check below would give the same result, so skip it.
    const key = `${inventory.map((stack) => `${stack.name}:${stack.count}`).join(",")}|${Math.floor(position.x) >> 4},${Math.floor(position.z) >> 4}|${own ?? ""}`;
    const remembered = settled.get(runtime)?.get(family);
    if (remembered?.key === key) return remembered.item;

    const carried = await carriedOf(inventory);
    if (carried !== undefined) return carried;
    if (own === undefined && !planWithoutOwn) return undefined;

    const members = await runtime.itemFamily(family);
    const candidates = [...(own === undefined ? [] : [own]), ...members.filter((item) => item !== own)];
    const near = await nearbyWoods(runtime, newKnowledge());
    const table = await needsTable(runtime, inventory);
    const plans: { readonly door: string; readonly needs: CraftingNeeds }[] = [];
    for (const door of candidates) {
      const request: ItemCount[] = table ? [TABLE, { item: door, count: 1 }] : [{ item: door, count: 1 }];
      plans.push({ door, needs: await runtime.craftingNeeds(request, near) });
    }

    const door = plans.find((plan) => plan.needs.status === "ready")?.door ?? nearestShortage(plans, own, near);
    if (door === undefined) return own;
    const byFamily = settled.get(runtime) ?? new Map<string, { readonly key: string; readonly item: string }>();
    byFamily.set(family, { key, item: door });
    settled.set(runtime, byFamily);
    return door;
  } catch {
    return own;
  }
}

/**
 * Whether `door` can be had now: carried (`carried`), or crafted from what is carried (a table with it when none is carried or
 * placed near) (`craftable`); undefined otherwise, and when the planner cannot answer. A body that goes down is thrown on.
 */
export async function doorHadNow(runtime: BotRuntime, door: string, inventory: BotSnapshot["inventory"]): Promise<"carried" | "craftable" | undefined> {
  if (inventory.some((stack) => stack.name === door)) return "carried";
  try {
    const table = await needsTable(runtime, inventory);
    const request: ItemCount[] = table ? [TABLE, { item: door, count: 1 }] : [{ item: door, count: 1 }];
    return (await runtime.craftingNeeds(request)).status === "ready" ? "craftable" : undefined;
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return undefined;
  }
}

/**
 * Another wooden door the bot can have now in place of `named`, which cannot be had now (spec D3, part 2): a carried
 * hand-opened door (`carried`), else the first other door of the wooden door family that is craftable (`craftable`).
 * Undefined when none is, and when the planner cannot answer; a body that goes down is thrown on.
 */
export async function otherDoor(runtime: BotRuntime, named: string, inventory: BotSnapshot["inventory"]): Promise<{ readonly door: string; readonly had: "carried" | "craftable" } | undefined> {
  if ((await doorHadNow(runtime, named, inventory)) !== undefined) return undefined;
  try {
    const kinds = await runtime.blockKinds(inventory.map((stack) => stack.name));
    const carried = carriedDoor(inventory, (name) => kinds[name]);
    if (carried !== undefined) return { door: carried, had: "carried" };
    for (const door of await runtime.itemFamily("wooden_door")) {
      if (door !== named && (await doorHadNow(runtime, door, inventory)) === "craftable") return { door, had: "craftable" };
    }
    return undefined;
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return undefined;
  }
}

/**
 * The candidate with every missing material near: fewest missing units, then own, then the one whose farthest missing log
 * comes first in `near` (a door that needs two woods waits for the second one, so it ranks by that one).
 */
function nearestShortage(plans: readonly { readonly door: string; readonly needs: CraftingNeeds }[], own: string | undefined, near: readonly string[]): string | undefined {
  const reachable = plans.flatMap(({ door, needs }, order) => {
    if (needs.status !== "missing_materials" || needs.missing.length === 0) return [];
    if (!needs.missing.every(({ item }) => near.includes(item))) return [];
    const units = needs.missing.reduce((sum, { count }) => sum + count, 0);
    const rank = Math.max(...needs.missing.map(({ item }) => near.indexOf(item)));
    return [{ door, units, own: door === own ? 0 : 1, rank, order }];
  });
  reachable.sort((a, b) => a.units - b.units || a.own - b.own || a.rank - b.rank || a.order - b.order);
  return reachable[0]?.door;
}
