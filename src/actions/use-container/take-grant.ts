// The take grant of one owner's chest for a withdraw: reserved before the clicks, settled after them (spec D3).
import type { Bot } from "mineflayer";
import type { ContainerContent, SqlBotData } from "../../bot-data/index.js";
import { openGrants, reserveGrant, returnGrant, spendGrant } from "../../bot-data/index.js";
import { asVec3 } from "../../utils/index.js";
import { useContainerOutcomes, type RequestedContainerItem } from "./contract.js";

/** A take grant of one owner's chest, as one attempt uses it (spec D2). `now` is epoch ms. */
export interface TakeGrant {
  readonly data: SqlBotData;
  readonly owner: string;
  readonly now: number;
}

/** What one attempt reserved from a take grant: one row per item, in the order reserved, and what each allowed before. */
export interface TakeReservation {
  readonly items: readonly { readonly itemName: string; readonly count: number }[];
  readonly ids: readonly number[];
  readonly allowed: readonly number[];
}

/** An item the bot got beyond what its grant let this attempt take; `allowed` 0 for one the grant does not name. */
export interface OverGrant {
  readonly itemName: string;
  readonly taken: number;
  readonly allowed: number;
}

/** What one attempt of a granted withdraw left, as `settleTake` reads it. */
export interface TakeOutcome {
  /** What the bot's inventory gained of each item, from the attempt's start to its end; empty when unknown. */
  readonly gains: ReadonlyMap<string, number>;
  /** Whether the window was closed when the gains were counted: then every gain came from the chest or its close. */
  readonly afterClose: boolean;
  /** Whether the server's answers are missing, so the gains may be wrong. */
  readonly unconfirmed: boolean;
  readonly before: readonly ContainerContent[];
  readonly execution: SettledBatch | undefined;
  readonly after: readonly ContainerContent[] | undefined;
  readonly aborted: boolean;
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
  return { reservation: { items: reserving, ids: reserved.ids, allowed: reserved.allowed } };
}

/** How much of `itemName` the chest holds less than at the attempt's opening. */
function chestLost({ before, after }: TakeOutcome, itemName: string): number {
  return Math.max(0, itemCount(before, itemName) - itemCount(after ?? before, itemName));
}

/**
 * How much of an item the attempt took from the owner's chest: all it gained once the window is closed; with the window
 * open no more than the chest lost, since bread picked up from the floor is not the owner's.
 */
function takenOf(outcome: TakeOutcome, itemName: string): number {
  const gained = outcome.gains.get(itemName) ?? 0;
  return outcome.afterClose ? gained : Math.min(gained, chestLost(outcome, itemName));
}

/** The items the attempt took beyond what each row allowed (nothing for an item with no row). */
function overGrants(reservation: TakeReservation, outcome: TakeOutcome): OverGrant[] {
  return [...outcome.gains.keys()].flatMap((itemName) => {
    const row = reservation.items.findIndex((reserved) => reserved.itemName === itemName);
    const allowed = reservation.allowed[row] ?? 0;
    const taken = takenOf(outcome, itemName);
    return taken > allowed ? [{ itemName, taken, allowed }] : [];
  });
}

/**
 * Spend what the bot got beyond the reserve: all of every reserved row when it got more than allowed or the count is
 * unconfirmed, else each row's take over its reserve.
 */
async function spendBeyondReserve(take: TakeGrant, reservation: TakeReservation, outcome: TakeOutcome, usedUp: boolean): Promise<void> {
  for (const [index, { itemName, count }] of reservation.items.entries()) {
    const extra = usedUp ? reservation.allowed[index]! : takenOf(outcome, itemName) - count;
    if (extra > 0) await spendGrant(take.data, reservation.ids[index]!, extra);
  }
}

/** Whether nothing casts doubt on the reserve: not aborted, the cursor empty, and no click sent by a failed attempt. */
function mayReturn(bot: Bot, { execution, after, aborted }: TakeOutcome): boolean {
  if (execution === undefined || after === undefined || aborted) return false;
  // A failed attempt that sent no click moved nothing, so it gives its share back; one that sent a click keeps it spent.
  if (execution.items.some(({ attempt }) => attempt.kind === "failed" && attempt.clicked)) return false;
  return bot.currentWindow?.selectedItem === null;
}

/**
 * Spec D3, settle: the grant first pays what the bot got beyond the reserve (`spendBeyondReserve`); then the reserved
 * amount less what the chest lost or the inventory gained (the larger of the two) goes back to the same row, only when
 * every click was answered, the cursor is empty and the attempt was not aborted; any doubt keeps the reservation spent.
 * Answers the items got beyond their grant.
 */
export async function settleTake(bot: Bot, take: TakeGrant, reservation: TakeReservation, outcome: TakeOutcome): Promise<OverGrant[]> {
  const over = overGrants(reservation, outcome);
  const usedUp = over.length > 0 || outcome.unconfirmed;
  await spendBeyondReserve(take, reservation, outcome, usedUp);
  if (usedUp || !mayReturn(bot, outcome)) return over;
  for (const [index, { itemName, count }] of reservation.items.entries()) {
    const back = count - Math.max(chestLost(outcome, itemName), outcome.gains.get(itemName) ?? 0);
    if (back > 0) await returnGrant(take.data, reservation.ids[index]!, back);
  }
  return over;
}
