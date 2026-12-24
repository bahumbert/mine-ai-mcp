// Which wooden door a temporary house can have: the carried or own one, else the one the bot can craft from the wood near it.
import { BodyDown, type BotRuntime, type CraftingNeeds, type ItemCount } from "../runtime-client.ts";
import type { BotSnapshot } from "../runtime-status.ts";
import { nearbyWoods, newKnowledge } from "../gathering/how-to-get.ts";
import { needsTable, TABLE } from "../gathering/plan-round.ts";
import { carriedDoor } from "./materials.ts";

/** The last answer the planner settled, per runtime: asked again only when the inventory, the chunk or `own` changes. */
const settled = new WeakMap<BotRuntime, { readonly key: string; readonly door: string }>();

/**
 * Which wooden door a temporary house gets: `own` when it is carried, else a carried door the hand opens, else the door
 * the planner can craft now, else the door whose missing wood is nearest and smallest, else `own`. Any failure gives `own`.
 */
export async function houseDoor(runtime: BotRuntime, own: string | undefined, snapshot: Pick<BotSnapshot, "inventory" | "position">): Promise<string | undefined> {
  const { inventory, position } = snapshot;
  if (own !== undefined && inventory.some((stack) => stack.name === own)) return own;
  try {
    // Same inventory, chunk and own as the settled answer: the carried check below would give the same result, so skip it.
    const key = `${inventory.map((stack) => `${stack.name}:${stack.count}`).join(",")}|${Math.floor(position.x) >> 4},${Math.floor(position.z) >> 4}|${own ?? ""}`;
    const remembered = settled.get(runtime);
    if (own !== undefined && remembered?.key === key) return remembered.door;

    const kinds = await runtime.blockKinds(inventory.map((stack) => stack.name));
    const carried = carriedDoor(inventory, (name) => kinds[name]);
    if (carried !== undefined) return carried;
    if (own === undefined) return undefined;

    const members = await runtime.itemFamily("wooden_door");
    const candidates = [own, ...members.filter((door) => door !== own)];
    const near = await nearbyWoods(runtime, newKnowledge());
    const table = await needsTable(runtime, inventory);
    const plans: { readonly door: string; readonly needs: CraftingNeeds }[] = [];
    for (const door of candidates) {
      const request: ItemCount[] = table ? [TABLE, { item: door, count: 1 }] : [{ item: door, count: 1 }];
      plans.push({ door, needs: await runtime.craftingNeeds(request, near) });
    }

    const door = plans.find((plan) => plan.needs.status === "ready")?.door ?? nearestShortage(plans, own, near);
    if (door === undefined) return own;
    settled.set(runtime, { key, door });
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
 * The candidate with every missing material near: fewest missing units, then own, then the one whose farthest missing log
 * comes first in `near` (a door that needs two woods waits for the second one, so it ranks by that one).
 */
function nearestShortage(plans: readonly { readonly door: string; readonly needs: CraftingNeeds }[], own: string, near: readonly string[]): string | undefined {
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
