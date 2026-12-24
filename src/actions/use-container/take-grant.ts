// The take grant of one owner's chest for a withdraw: reserved before the clicks, settled after them (spec D3).
import type { Bot } from "mineflayer";
import type { ContainerContent, SqlBotData } from "../../bot-data/index.js";
import { openGrants, reserveGrant, returnGrant } from "../../bot-data/index.js";
import { asVec3 } from "../../utils/index.js";
import { useContainerOutcomes, type RequestedContainerItem } from "./contract.js";

/** A take grant of one owner's chest, as one attempt uses it (spec D2). `now` is epoch ms. */
export interface TakeGrant {
  readonly data: SqlBotData;
  readonly owner: string;
  readonly now: number;
}

/** What one attempt reserved from a take grant: one row per item, in the order reserved, and the inventory then. */
export interface TakeReservation {
  readonly items: readonly { readonly itemName: string; readonly count: number }[];
  readonly ids: readonly number[];
  readonly carriedAtStart: readonly number[];
}

/** An item's attempt as settleTake reads it: a failed one says whether it sent a click. */
export type SettledAttempt = { readonly kind: "completed" | "not_attempted" } | { readonly kind: "failed"; readonly clicked: boolean };

/** The batch as settleTake reads it: each item's attempt (a granted take compacts nothing). */
export interface SettledBatch {
  readonly items: readonly { readonly attempt: SettledAttempt }[];
}

type GrantPosition = ReturnType<typeof asVec3>;

export function itemCount(contents: readonly ContainerContent[], itemName: string): number {
  return contents.filter(({ item }) => item === itemName).reduce((total, { count }) => total + count, 0);
}

/**
 * What the bot carries of `itemName`. While a container window is open the server sends the player's slots as that
 * window's, so `bot.inventory` is stale then: the window's player slots are read instead.
 */
export function carriedOf(bot: Bot, itemName: string): number {
  const registryItem = bot.registry.itemsByName[itemName];
  if (!registryItem) return 0;
  const window = bot.currentWindow;
  if (!window) return bot.inventory.count(registryItem.id, null);
  return window.slots
    .slice(window.inventoryStart, window.inventoryEnd)
    .reduce((total, item) => total + (item?.type === registryItem.id ? item.count : 0), 0);
}

/**
 * The refusal of a take the grant does not cover (spec D2): what it still allows, or "not yours" when it allows nothing.
 */
function takeRefusal(
  blockName: string,
  position: GrantPosition,
  owner: string,
  left: readonly { readonly itemName: string; readonly remaining: number }[],
): string {
  const allowed = left.filter(({ remaining }) => remaining > 0);
  if (allowed.length === 0) return useContainerOutcomes.notYours(blockName, position, owner);
  const items = allowed.map(({ itemName, remaining }) => `${remaining} ${itemName}`).join(", ");
  return `you may take ${items} from ${JSON.stringify(owner)}`;
}

/**
 * Before the window opens (first attempt): the take grant of `owner` must cover every item asked, else the refusal says
 * what it still allows. Null when it covers the request.
 */
export async function takeShortfall(
  bot: Bot,
  data: SqlBotData,
  items: readonly RequestedContainerItem[],
  blockName: string,
  position: GrantPosition,
  owner: string,
  now: number,
): Promise<string | null> {
  const mine = (await openGrants(data, bot.username, now)).filter(
    (grant) => grant.operation === "take" && grant.owner === owner.toLowerCase(),
  );
  const left = items.map(({ itemName, count }) => ({
    itemName,
    count,
    remaining: mine.filter((grant) => grant.itemName === itemName).reduce((total, grant) => total + grant.remaining, 0),
  }));
  if (left.every(({ count, remaining }) => remaining >= count)) return null;
  return takeRefusal(blockName, position, owner, left);
}

/**
 * Spec D3, reserve: the take grant holds what this attempt will try to move (the request less what earlier attempts
 * moved), one row per item, before the first click. All or nothing: a short grant refuses the attempt whole.
 */
export async function reserveTake(
  bot: Bot,
  take: TakeGrant,
  items: readonly RequestedContainerItem[],
  alreadyMoved: readonly number[],
  blockName: string,
  position: GrantPosition,
): Promise<{ readonly refusal: string } | { readonly reservation: TakeReservation | null }> {
  const reserving = items.flatMap(({ itemName, count }, index) => {
    const owed = count - alreadyMoved[index]!;
    return owed > 0 ? [{ itemName, count: owed }] : [];
  });
  if (reserving.length === 0) return { reservation: null };
  const reserved = await reserveGrant(take.data, bot.username, take.owner, "take", reserving, take.now);
  if (!reserved.ok) return { refusal: takeRefusal(blockName, position, take.owner, reserved.left) };
  return {
    reservation: {
      items: reserving,
      ids: reserved.ids,
      carriedAtStart: reserving.map(({ itemName }) => carriedOf(bot, itemName)),
    },
  };
}

/**
 * Spec D3, settle: the reserved amount less what the chest lost or the inventory gained (the larger of the two) goes
 * back to the same row. Only when every click was answered, the cursor is empty and the attempt was not aborted; any
 * doubt keeps the reservation spent.
 */
export async function settleTake(
  bot: Bot,
  take: TakeGrant,
  reservation: TakeReservation,
  before: readonly ContainerContent[],
  execution: SettledBatch | undefined,
  after: readonly ContainerContent[] | undefined,
  aborted: boolean,
): Promise<void> {
  if (execution === undefined || after === undefined || aborted) return;
  // A failed attempt that sent no click moved nothing, so it gives its share back; one that sent a click keeps it spent.
  if (execution.items.some(({ attempt }) => attempt.kind === "failed" && attempt.clicked)) return;
  if (bot.currentWindow?.selectedItem !== null) return;
  for (const [index, { itemName, count }] of reservation.items.entries()) {
    const chestLost = Math.max(0, itemCount(before, itemName) - itemCount(after, itemName));
    const inventoryGained = Math.max(0, carriedOf(bot, itemName) - reservation.carriedAtStart[index]!);
    const back = count - Math.max(chestLost, inventoryGained);
    if (back > 0) await returnGrant(take.data, reservation.ids[index]!, back);
  }
}
