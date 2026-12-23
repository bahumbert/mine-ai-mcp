import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import type { CraftApplication } from "../utils/craft-plan.js";
import { raceSignal } from "../utils/race-signal.js";
import { sleepMs } from "../utils/wall-timers.js";
import { sameItemVariant } from "./item-variant.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForServerAnswer, waitForServerTicks } from "./world-age.js";

export type CraftExecution =
  | { readonly kind: "completed"; readonly completedSteps: number }
  | { readonly kind: "failed"; readonly completedSteps: number; readonly cause: unknown };

type ItemLoader = (registry: Bot["registry"]) => typeof Item;
// A literal `require`, not `createRequire(import.meta.url)`: the setup's bundle follows it (a createRequire resolves at run time from a folder with no node_modules).
const loadItem = require("prismarine-item") as ItemLoader;

/** A copy of the carried stacks and empty slots that applications are stepped on, one at a time. */
interface CarriedRoom {
  readonly stacks: { readonly item: Item; count: number }[];
  emptySlots: number;
}

function copyCarriedRoom(bot: Bot): CarriedRoom {
  const stacks = bot.inventory.items().map((item) => ({ item, count: item.count }));
  return { stacks, emptySlots: bot.inventory.inventoryEnd - bot.inventory.inventoryStart - stacks.length };
}

/**
 * Native craft stores each application's output before starting the next one. Steps one application on `room`: its
 * ingredients leave, its outputs are stored. Returns the refusal text when an output has no room (`room` is then spent).
 */
function stepApplicationRoom(bot: Bot, room: CarriedRoom, recipe: CraftApplication["recipe"]): string | null {
  const Item = loadItem(bot.registry);
  const { stacks } = room;
  for (const ingredient of recipe.delta) {
    if (ingredient.count >= 0) continue;
    let remaining = -ingredient.count;
    for (const stack of stacks) {
      if (
        stack.item.type !== ingredient.id ||
        (ingredient.metadata != null && stack.item.metadata !== ingredient.metadata)
      )
        continue;
      const consumed = Math.min(remaining, stack.count);
      if (consumed === 0) continue;
      stack.count -= consumed;
      remaining -= consumed;
      if (stack.count === 0) room.emptySlots += 1;
      if (remaining === 0) break;
    }
  }
  for (const output of recipe.delta) {
    if (output.count <= 0) continue;
    const item = new Item(output.id, output.count, output.metadata ?? 0);
    let remaining = output.count;
    for (const stack of stacks) {
      if (stack.count === 0 || !sameItemVariant(stack.item, item)) continue;
      const stored = Math.min(remaining, Math.max(0, stack.item.stackSize - stack.count));
      stack.count += stored;
      remaining -= stored;
    }
    const neededSlots = Math.ceil(remaining / item.stackSize);
    if (neededSlots > room.emptySlots) {
      // Minecraft may permit a different click sequence; this executor stores
      // every native application separately and must not let putAway toss it.
      return `This crafting execution needs inventory room to store ${output.count} ${item.name} before the next recipe application.`;
    }
    room.emptySlots -= neededSlots;
    // The slots just filled take the next application's output too.
    for (; remaining > 0; remaining -= item.stackSize) stacks.push({ item, count: Math.min(remaining, item.stackSize) });
  }
  return null;
}

/**
 * The largest number of applications, up to `wanted`, whose outputs the carried slots can store one after the other
 * (the room rule of `stepApplicationRoom`, stepped on a copy). None fitting throws the first application's refusal.
 */
function applicationsThatFit(bot: Bot, recipe: CraftApplication["recipe"], wanted: number): number {
  const room = copyCarriedRoom(bot);
  for (let fits = 0; fits < wanted; fits += 1) {
    const refusal = stepApplicationRoom(bot, room, recipe);
    if (refusal === null) continue;
    if (fits === 0) throw new Error(refusal);
    return fits;
  }
  return wanted;
}

/** Time for the slot updates that follow an unreadable whole-inventory packet (see `craftChunk`). */
const UNSEEN_RESULT_SETTLE_MS = 1_500;

type CraftOutput = { readonly id: number; readonly count: number };

/** What the crafting windows of a request's table crafts did: each craft's opens and how long its window took (server ticks). */
export interface TableWindowTally {
  /** Crafting windows that opened for the table crafts. */
  opens: number;
  /** The longest wait from a table craft's start to its window. */
  waitTicksMax: number;
  /** Set when a table craft ended on the window bound: its server ticks from start to failure. */
  timedOutAfterTicks?: number;
}

export function newTableWindowTally(): TableWindowTally {
  return { opens: 0, waitTicksMax: 0 };
}

/**
 * The native craft calls a request's attempts abandoned, which may still prove a receipt or clean up. A raced abort
 * returns the attempt at once; the call it left behind is the server's work, so a resume waits for it before it plans.
 */
export interface PendingNativeCrafts {
  readonly settling: Set<Promise<void>>;
  /** An abandoned 2x2 craft: its grid and cursor go back to the inventory when the executor closes window 0. */
  gridAbandoned: boolean;
  /**
   * World ages at which an abandoned table use was sent with no window yet. Mineflayer keeps watching such a use for its
   * window (`craft-late-table.js`), and the next crafting window opening answers the oldest watch, so the window is not
   * the next attempt's. Each record ends after `LATE_TABLE_AGE_TICKS`, as the watch does.
   */
  owedTableWindows: number[];
}

/** Mineflayer's `LATE_TABLE_AGE_TICKS` (`craft-late-table.js:6`): a table use's window is watched for two time packets. */
const LATE_TABLE_AGE_TICKS = 40;

export function newPendingNativeCrafts(): PendingNativeCrafts {
  return { settling: new Set(), gridAbandoned: false, owedTableWindows: [] };
}

/** Whether a crafting window opening at world age `age` answers an abandoned table use still watched; consumes that use. */
function takeOwedTableWindow(pending: PendingNativeCrafts | undefined, age: number): boolean {
  if (!pending) return false;
  pending.owedTableWindows = pending.owedTableWindows.filter((sentAge) => age - sentAge < LATE_TABLE_AGE_TICKS);
  return pending.owedTableWindows.shift() !== undefined;
}

/**
 * Before any attempt plans (a fresh request too): the earlier native calls end (read-only, bounded by their own
 * timeouts), then the server's answer to a close that held the cursor arrives (the patch's `bot.cursorHeldAtClose`, the
 * age of that close): world age moved `SERVER_ANSWER_TICKS` past it, which also covers an abandoned 2x2 craft's grid.
 * The client's cursor then goes (the server's `set_cursor_item` is not applied by Mineflayer; the cursor of an
 * answered close is empty or was returned as `set_slot`; `src/actions/use-container/window-answer.ts:62` and the scenarios `craft-player-cancel`
 * and `craft-cursor-cancel` measure it), never before and never on a stopped clock (no answer, no prediction). An abandoned 2x2 craft without a held cursor waits the same time from now. `signal` is the resume's: a
 * reflex interrupts the wait and the next resume still waits.
 */
export async function settlePendingNativeCrafts(bot: Bot, pending: PendingNativeCrafts, signal?: AbortSignal): Promise<void> {
  if (pending.settling.size > 0) await raceSignal(Promise.all([...pending.settling]), signal);
  const closed = bot.cursorHeldAtClose;
  if (!closed && !pending.gridAbandoned) return;
  if (!closed) {
    await waitForServerTicks(bot, SERVER_ANSWER_TICKS, { signal });
    pending.gridAbandoned = false;
    return;
  }
  const answer = await waitForServerAnswer(bot, closed.age, { wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS, signal });
  // A later close during the wait replaced the record: its answer is the next settle's to wait for.
  if (bot.cursorHeldAtClose !== closed) return;
  bot.cursorHeldAtClose = null;
  if (answer === "moved") bot.inventory.selectedItem = null;
  pending.gridAbandoned = false;
}

/**
 * Close the player window, only while no other window is current: `closeWindow` clears whatever window is current,
 * so a container a successor opened is left alone (the native call closes its own table).
 */
function closePlayerWindowIfFree(bot: Bot): void {
  if (bot.currentWindow !== null) return;
  // A close that fails (a lost socket) must not replace what ended the attempt: its outcome stands, like the patch's closeTableQuietly.
  try {
    void Promise.resolve(bot.closeWindow(bot.inventory)).catch(() => undefined);
  } catch {}
}

/**
 * One native call of `count` applications of one recipe (a table opens once per call, not once per application). On a
 * server whose whole-inventory packet this client cannot read (modded items, NeoForge, live 2026-10-07), the crafting
 * result can arrive inside it and Mineflayer reports "Server did not update crafting result" for a craft the server did:
 * the 2x2 window is closed (the grid goes back to the inventory), and once the slot updates have come, the results in
 * the inventory count as crafted. Any other failure part-way (round trips off: no receipt) credits the applications
 * before the failing one from the same gain, never the failing one itself.
 */
async function craftChunk(
  bot: Bot,
  recipe: CraftApplication["recipe"],
  count: number,
  craftingTable: NonNullable<Parameters<Bot["craft"]>[2]> | null,
  signal?: AbortSignal,
  onCrafted?: (output: CraftOutput) => void,
  pending?: PendingNativeCrafts,
): Promise<void> {
  const output = recipe.result as CraftOutput;
  const before = bot.inventory.count(output.id, null);
  // A craft the race below gave up on (a death, a reflex) is still the server's: each application is credited by its own
  // receipt (the native call proved its take and storage) or, with none, the moment the call resolves, abort or not, so a
  // resume never crafts it twice. One counter for both; registered before the race, it runs before the abort unwinds.
  let credited = 0;
  const creditUpTo = (applications: number) => {
    for (; credited < Math.min(applications, count); credited += 1) onCrafted?.(output);
  };
  // The signal invalidates the native call synchronously on abort: it writes nothing more and closes only its own table.
  const crafting = bot.craft(recipe, count, craftingTable ?? undefined, { signal, onCrafted: () => creditUpTo(credited + 1) });
  void crafting.then(() => creditUpTo(count), () => undefined);
  // Kept for the resume while the call runs (a late rejection ends here too, so none goes unhandled).
  let nativeEnded = false;
  const ended = () => {
    nativeEnded = true;
    pending?.settling.delete(settled);
  };
  const settled: Promise<void> = crafting.then(ended, ended);
  pending?.settling.add(settled);
  try {
    await raceSignal(crafting, signal);
  } catch (cause) {
    // A call still running when the abort came leaves its grid and cursor to the server (the close of window 0 returns them).
    if (signal?.aborted && !nativeEnded && !craftingTable && pending) pending.gridAbandoned = true;
    signal?.throwIfAborted();
    const unseenResult = /did not update crafting result/u.test(String(cause));
    // A table opens first in a call: one whose window never came made no application, so there is nothing to wait for.
    const tableNeverOpened = /windowOpen did not fire/u.test(String(cause));
    // The failing application is credited from the gain only for the unreadable packet (it may carry the last result too).
    const creditableFromGain = unseenResult ? count : count - 1;
    if (tableNeverOpened || (!unseenResult && creditableFromGain <= credited)) throw cause;
    if (unseenResult && !craftingTable) closePlayerWindowIfFree(bot); // a table's own call closed it
    await sleepMs(UNSEEN_RESULT_SETTLE_MS);
    creditUpTo(Math.min(creditableFromGain, Math.floor((bot.inventory.count(output.id, null) - before) / output.count)));
    if (credited < count) throw cause;
  }
  creditUpTo(count);
}

/**
 * Execute each plan step as native calls of as many applications as the carried slots can store (one call when all
 * fit), and close the inventory afterward. A recipe the game marks as needing no table is crafted in the player window
 * even when `craftingTable` is passed. `onCrafted` hears each application's output the moment its native call proves it
 * (or resolves), so a caller that is aborted later still knows what it made. `pending` keeps the calls an abort leaves
 * running, for the resume. `tableWindow` counts the crafting windows that open for the table calls (none when the
 * table is null).
 */
export async function executeCraftPlan(
  bot: Bot,
  applications: readonly CraftApplication[],
  craftingTable: NonNullable<Parameters<Bot["craft"]>[2]> | null,
  signal?: AbortSignal,
  onCrafted?: (output: CraftOutput) => void,
  pending?: PendingNativeCrafts,
  tableWindow?: TableWindowTally,
): Promise<CraftExecution> {
  let completedSteps = 0;
  const tally = craftingTable ? tableWindow : undefined;
  let craftStartAge = bot.time.age;
  // The tally's opens when the table call now running began; null between calls (an abort there owes nothing).
  let callOpens: number | null = null;
  const countCraftingWindow = (window: { readonly type?: unknown }) => {
    if (!tally || typeof window.type !== "string" || !window.type.startsWith("minecraft:crafting")) return;
    if (takeOwedTableWindow(pending, bot.time.age)) return;
    tally.opens += 1;
    tally.waitTicksMax = Math.max(tally.waitTicksMax, bot.time.age - craftStartAge);
  };
  if (tally) bot.on("windowOpen", countCraftingWindow);
  if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
  bot.closeWindow(bot.inventory);
  try {
    for (const application of applications) {
      // The game's own flag: a recipe that needs no table is crafted in the player window, with or without one in reach.
      const table = application.recipe.requiresTable ? craftingTable : null;
      for (let left = application.applications; left > 0; ) {
        signal?.throwIfAborted();
        const chunk = applicationsThatFit(bot, application.recipe, left);
        craftStartAge = bot.time.age;
        callOpens = table ? (tally?.opens ?? null) : null;
        await craftChunk(bot, application.recipe, chunk, table, signal, onCrafted, pending);
        callOpens = null;
        left -= chunk;
      }
      completedSteps += 1;
    }
    signal?.throwIfAborted();
    return { kind: "completed", completedSteps };
  } catch (cause) {
    // An abort that left a table call without its window: its use may still take a window (see `owedTableWindows`).
    if (signal?.aborted && tally && pending && callOpens !== null && tally.opens === callOpens) pending.owedTableWindows.push(craftStartAge);
    signal?.throwIfAborted();
    if (tally && /windowOpen did not fire/u.test(String(cause))) tally.timedOutAfterTicks = bot.time.age - craftStartAge;
    return { kind: "failed", completedSteps, cause };
  } finally {
    if (tally) bot.off("windowOpen", countCraftingWindow);
    // Also the 2x2 grid and cursor of an abandoned craft, which the server then returns (T4b measures it).
    closePlayerWindowIfFree(bot);
  }
}
