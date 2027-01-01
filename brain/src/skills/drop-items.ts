// Making room in the inventory and giving items up: drop_item, with its chest deposit and the room made for crafts.
import { privateContainers } from "../chest-facts.ts";
import { placeText } from "#src/world/place-text.js";
import { HOME_CHEST_REACH } from "../agent/agent-memory.ts";
import { homeChestRoom, noFreeCellOf } from "../agent/home-view.ts";
import { dropEntries, type Step } from "../actions.ts";
import { hasRoom, sameDimension } from "../bot-data-sql.ts";
import { bestTool, burialRefusalText, carriedRows, CHEST_REACH, heldKinds as chestHeldKinds, INVENTORY_SLOTS, junkHint, junkStacks, KEPT_KINDS, kindOf, type StoreHint, storeHintFor } from "../inventory-room.ts";
import { carriedOf, heldKinds, spareEntry } from "../relations/items.ts";
import type { BotSnapshot, CarriedStack, KnownContainer } from "../runtime-client.ts";
import { homeHereIn, setDownWordsFor } from "../set-down-words.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import type { ActOutcome } from "../body.ts";
import { type StorePlace, usableWarehouse, warehouseTakesNow } from "../village/warehouse.ts";
import { answered } from "./step-outcome.ts";

/**
 * Frees a slot for a craft or a smelt from the carried items neither its own work nor the objective needs (the same
 * sparing as {@link dropItems}): one stack at a time, the kind with most stacks first (`junkStacks`' order), until a slot is free. `inputs` are what the
 * craft or the smelt consumes: never dropped, whatever the objective says (run 13: a full inventory of cobblestone lost
 * all of it to a stone shovel craft). False for an order (no `needed`), when everything carried is needed, or when no
 * slot came free: the failure then names what to drop.
 */
export async function makeRoom(context: SkillContext, inputs: ReadonlySet<string>): Promise<boolean> {
  if (context.needed === undefined) return false;
  for (let attempt = 0; attempt < INVENTORY_SLOTS; attempt++) {
    const before = await context.runtime.status();
    // The kind junkStacks lists first (most stacks: a lone bucket or pair of shears is never first), and a count drops
    // the kind's stacks in inventory order: the first stack's count frees exactly the first stack.
    // A kind an open trade owes all of is never junk; a partly owed one is dropped down to its spare (spareEntry).
    const [kind] = junkStacks(before, new Set([...context.needed(before), ...(context.billed ?? []), ...inputs, ...heldKinds(context.owed?.() ?? [], before.inventory)]));
    if (kind === undefined) return false;
    // Room for a craft is no putting away: it is never refused.
    const dropped = await dropItems({ ...context, burialRefusal: undefined }, { skill: "drop_item", items: [{ item: kind.name, count: kind.stacks[0]! }] }, "Make room in the inventory for what I am crafting.");
    if (dropped.status !== "done") return false;
    if (carriedRows((await context.runtime.status()).inventory).length < INVENTORY_SLOTS) return true;
  }
  return false;
}

/** What the action says it really dropped (its `drop.dropped` counts); null when the result carries none. */
function reallyDropped(result: Readonly<Record<string, unknown>> | undefined): { item: string; count: number }[] | null {
  const dropped = (result?.drop as { dropped?: unknown } | undefined)?.dropped;
  if (!Array.isArray(dropped)) return null;
  return dropped
    .map((entry: { item?: unknown; dropped?: unknown }) => ({ item: String(entry.item), count: Number(entry.dropped) }))
    .filter((entry) => entry.count > 0);
}

/** One entry an item: its counts added up, and no count (all of it) where any entry of it names none. */
export function oneEntryPerItem(entries: readonly { item: string; count?: number | undefined }[]): { item: string; count?: number }[] {
  const merged = new Map<string, { item: string; count?: number }>();
  for (const { item, count } of entries) {
    const prior = merged.get(item);
    const sum = prior === undefined ? count : prior.count === undefined || count === undefined ? undefined : prior.count + count;
    merged.set(item, { item, ...(sum !== undefined && { count: sum }) });
  }
  return [...merged.values()];
}

/**
 * The last tool of a class, the last bed and the last boat stay in the inventory: one is kept, the best carried (`bestTool`)
 * (live 2026-10-10 run 8: Ayla dropped her stone pickaxe, axe, shovel, boat and bed; Yuki her axe while crafting one).
 */
export function keepLastOfKind(entries: readonly { item: string; count?: number }[], inventory: readonly CarriedStack[]): { entries: { item: string; count?: number }[]; kept: string[] } {
  const carried = (item: string) => inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
  const result = oneEntryPerItem(entries);
  const kept: string[] = [];
  for (const kind of KEPT_KINDS) {
    const owned = [...new Set(inventory.filter((stack) => kindOf(stack) === kind).map((stack) => stack.name))];
    if (owned.length === 0) continue;
    const dropping = (item: string) => { const entry = result.find((candidate) => candidate.item === item); return entry === undefined ? 0 : Math.min(entry.count ?? carried(item), carried(item)); };
    if (owned.some((item) => carried(item) - dropping(item) > 0)) continue;
    const keep = bestTool(inventory.filter((stack) => kindOf(stack) === kind))!.name;
    const entry = result.find((candidate) => candidate.item === keep);
    if (entry === undefined) continue;
    entry.count = Math.max(0, dropping(keep) - 1);
    kept.push(`kept 1 ${keep}: your only ${kind}`);
  }
  return { entries: result.filter((entry) => entry.count !== 0), kept };
}

/** What a drop deposits before it buries: the own chest, what goes into it, and the kinds the own chests already hold a full stack of. */
interface ChestDeposit {
  readonly chest: KnownContainer;
  readonly held: ReadonlySet<string>;
  readonly items: readonly { readonly item_name: string; readonly count: number }[];
}

/**
 * The deposit of a drop: into the nearest own chest (one she placed, or one in her own protected region) in the dimension she
 * is in, within {@link CHEST_REACH} blocks, that has a slot free or was never opened. Only the kinds the chests in that read do
 * not hold a full stack of ({@link heldKinds}, summed over all of them, a full chest too) go in: the rest is for the burial
 * (owner 2026-12-12: a home must not fill with cobblestone). Null when there is no chest, the protected areas cannot be read
 * whole or nothing is to go in: all is then buried as ever (run 15 N5: 378 cobblestone buried while a chest stood by the house;
 * review 2026-10-19 #8: a village chest, the Nether).
 */
async function ownChestDeposit(context: SkillContext, entries: readonly { item: string; count?: number }[], before: BotSnapshot): Promise<ChestDeposit | null> {
  if (context.self === undefined) return null;
  // A warehouse plot's chests are stores for the members, never the place a drop deposits into (collaboration S3 D5).
  const chests = await privateContainers(context.runtime, context.self, before.position, CHEST_REACH, before.dimension);
  const chest = chests.find(hasRoom);
  if (chest === undefined) return null;
  const held = chestHeldKinds(chests);
  const items = entries.filter((entry) => !held.has(entry.item)).map((entry) => ({ item_name: entry.item, count: Math.min(entry.count ?? carriedOf(before.inventory, entry.item), carriedOf(before.inventory, entry.item)) })).filter((entry) => entry.count > 0);
  return items.length === 0 ? null : { chest, held, items };
}

/**
 * Sends the deposit (`use_container`: it walks to the chest itself) and reads what went in; the kinds that did not go in come
 * back as `rest`, for the burial. `"stopped"` on an abort; null when the deposit moved nothing: the items are then buried as
 * ever. A result where the deposit ends the step, with nothing buried ({@link depositBroke}).
 */
async function storeInChest(context: SkillContext, { chest, held, items }: ChestDeposit, entries: readonly { item: string; count?: number }[], before: BotSnapshot, why: string): Promise<Stored | SkillResult | "stopped" | null> {
  const outcome = await context.body.act("use_container", { operation: "deposit", x: chest.x, y: chest.y, z: chest.z, items }, why, { signal: context.signal });
  // A deposit that answered (`succeeded`, or `partial` when a stop came after it) is the step's result even then (plan 2026-12-20-goal-met-reads-done Task 6c).
  if (context.signal.aborted && !answered(outcome)) return "stopped";
  const partAbort = context.signal.aborted && outcome.status === "partial";
  const after = await context.runtime.status();
  const free = Math.max(0, INVENTORY_SLOTS - carriedRows(after.inventory).length);
  const room = free === 0 ? "the inventory is still full" : `the inventory has room again: ${free} of ${INVENTORY_SLOTS} slots free`;
  const where = `in your chest at ${placeText(chest)}`;
  const counted = (list: readonly { item_name: string; count: number }[]) => list.map((entry) => `${entry.count} ${entry.item_name}`).join(", ");
  const whole = `stored ${counted(items)} ${where}`;
  if (outcome.status === "succeeded") return { head: whole, room, rest: entries.filter((entry) => held.has(entry.item) && carriedOf(before.inventory, entry.item) > 0) };
  // A deposit not answered whole (a full chest, a window the server closed, a reflex's cut, an unconfirmed count): the bag
  // says what left it, and only the rest is owed a drop.
  const went = items.map((entry) => ({ item_name: entry.item_name, count: Math.min(entry.count, carriedOf(before.inventory, entry.item_name) - carriedOf(after.inventory, entry.item_name)) })).filter((entry) => entry.count > 0);
  const allSent = items.every((entry) => went.some((gone) => gone.item_name === entry.item_name && gone.count === entry.count));
  const rest = stillOwed(entries, before.inventory, after.inventory);
  const broke = depositBroke(outcome, { allSent, rest, sent: counted(items), went: went.length === 0 ? null : `stored ${counted(went)} ${where}`, at: placeText(chest) });
  if (broke !== null) return broke;
  // Nothing went in: buried as ever.
  if (went.length === 0 && outcome.status !== "partial") return null;
  // All in, and the server closed the window: the chest may be gone.
  const closed = outcome.error?.includes("[CONTAINER_WINDOW_CLOSED]") === true ? `; the chest at ${placeText(chest)}: ${outcome.error}` : "";
  const head = allSent && !partAbort ? `${whole}${closed}` : `part of the deposit reached your chest at ${placeText(chest)} (${outcome.error ?? `use_container ${outcome.status}`})`;
  return { head, room, rest, ...(partAbort && { partly: true }) };
}

/** What a deposit that did not succeed did, as {@link depositBroke} says it. */
interface Deposited {
  /** All that was sent left the bag. */
  readonly allSent: boolean;
  /** What of the step is still to give up. */
  readonly rest: readonly { item: string; count?: number }[];
  /** The counts that were sent, in words, and where the chest stands. */
  readonly sent: string;
  readonly at: string;
  /** What of them is in the chest, in words; null when nothing is seen to be. */
  readonly went: string | null;
}

/**
 * The result of a drop whose deposit ends the step, so that nothing is buried: one a reflex or an event cut with something
 * still to give up (the body is taken), or one whose count the server never confirmed with a part unaccounted for (the bag
 * may not show what went in: burying the count could give up twice as much). Null when the step goes on.
 */
function depositBroke(outcome: ActOutcome, { allSent, rest, sent, at, went }: Deposited): SkillResult | null {
  if (outcome.status === "cancelled" && rest.length > 0) {
    const owed = rest.map(({ item, count }) => (count === undefined ? item : `${count} ${item}`)).join(", ");
    const cut = `${outcome.error ?? "use_container cancelled"} (the body was taken: a reflex or an event cut it short; send drop_item for the ${owed} still to give up when it is over)`;
    return { status: "failed", detail: went === null ? cut : `${cut}; ${went}` };
  }
  if (allSent || outcome.error?.includes("[CONTAINER_COUNT_UNCONFIRMED]") !== true) return null;
  return { status: "failed", detail: `how much of the ${sent} went into your chest at ${at} is not known (${outcome.error}); nothing was buried: check what you carry, then send drop_item for what you still mean to give up` };
}

/** What of `entries` a deposit left to drop: all of a kind asked without a count, else the asked count less what left the bag. */
function stillOwed(entries: readonly { item: string; count?: number }[], before: BotSnapshot["inventory"], after: BotSnapshot["inventory"]): { item: string; count?: number }[] {
  return entries.flatMap(({ item, count }) => {
    const carried = carriedOf(after, item);
    if (count === undefined) return carried > 0 ? [{ item }] : [];
    const owed = Math.min(carried, count - (carriedOf(before, item) - carried));
    return owed > 0 ? [{ item, count: owed }] : [];
  });
}

/** A deposit the step read: its text, the room text, the kinds left for the burial; `partly` when the chest got only a part. */
type Stored = { head: string; room: string; rest: { item: string; count?: number }[]; partly?: true };

/**
 * What the refusal of a drop says about storing: the home's distance from the bot and whether a chest in its box (or a carried
 * container) can take items. The chests are read at the home's door, not near the bot (`storeInChest` reads near the bot). Null
 * with no home, no name to read chests under, the home in another dimension, or a read of the chests that failed.
 */
async function storeHintAtHome(context: SkillContext, before: BotSnapshot): Promise<StoreHint | null> {
  const home = context.home?.() ?? null;
  if (home === null || context.self === undefined || !sameDimension(before.dimension, home.dimension)) return null;
  // A read that fails says nothing of the chests: today's text, as the step runner's (no read yet is no hint there too).
  const chests = await context.runtime.knownContainers(context.self, home.door, HOME_CHEST_REACH, home.dimension).catch(() => null);
  if (chests === null) return null;
  const { room, held, chests: inside } = homeChestRoom(home, chests);
  return storeHintFor(before, { distance: Math.hypot(before.position.x - home.door.x, before.position.z - home.door.z), room, held, ...(context.noFreeCellKept?.(chests) === true && { noFreeCell: noFreeCellOf(home, inside) }) });
}

/** What a refused drop says may go instead, with how to store first ({@link junkHint}). */
async function refusedDropHint(context: SkillContext, before: BotSnapshot, spared: ReadonlySet<string>): Promise<string> {
  const shared = usableWarehouse(context.villageMove?.warehouse, context.areas ?? [], before.dimension) !== null;
  return junkHint(before, spared, await storeHintAtHome(context, before), undefined, false, shared);
}

/** Whether the warehouse the bot may use (never one of a village it is no member of) can take things now. */
async function sharedStoreTakes(context: SkillContext, before: BotSnapshot): Promise<boolean> {
  const note = usableWarehouse(context.villageMove?.warehouse, context.areas ?? [], before.dimension);
  return note !== null && warehouseTakesNow(context.runtime, note, { inventory: before.inventory, chestItem: before.chestItem, owed: context.owed?.() ?? [] });
}

/**
 * The place `store_items` can take things now, the character's `first` before the other: the warehouse
 * ({@link sharedStoreTakes}), or a home of the bot's dimension whose store has room. Null with neither.
 */
async function storePlaceNow(context: SkillContext, before: BotSnapshot, first: StorePlace): Promise<StorePlace | null> {
  for (const place of first === "home" ? (["home", "warehouse"] as const) : (["warehouse", "home"] as const)) {
    const takes = place === "warehouse" ? await sharedStoreTakes(context, before) : (await storeHintAtHome(context, before))?.room === true;
    if (takes) return place;
  }
  return null;
}

/**
 * In work for storing, once: a drop that would bury what `store_items` can keep now is refused with that step (plan
 * 2026-12-29-put-away-not-buried: told to put spare things away, two bots of two buried them and said they were tucked
 * away). The same drop sent again buries: the choice stays the model's. `entries` are what the step still gives up, `deposit`
 * what an own chest takes of them; only what would be buried is named. Null to go on.
 */
async function refuseBurialOnce(context: SkillContext, entries: readonly { item: string; count?: number }[], deposit: ChestDeposit | null, before: BotSnapshot): Promise<SkillResult | null> {
  const refusal = context.burialRefusal;
  if (refusal === undefined || refusal.work.burialRefused === true) return null;
  const buried = entries.filter(({ item }) => (deposit === null || deposit.held.has(item)) && carriedOf(before.inventory, item) > 0);
  if (buried.length === 0) return null;
  const place = await storePlaceNow(context, before, refusal.first);
  // A stop while the chests were read: nothing was told, so the refusal is still owed.
  if (context.signal.aborted) return { status: "stopped" };
  if (place === null) return null;
  refusal.work.burialRefused = true;
  // A count is named only where the drop gave up less than is carried: without one the store takes all of the kind.
  const named = buried.map(({ item, count }) => (count !== undefined && count < carriedOf(before.inventory, item) ? { item, count } : { item }));
  return { status: "failed", mend: true, detail: burialRefusalText(named, place) };
}

/**
 * Buries the items in a pit; only a place with no pit within reach (water all around, bedrock) puts them on the ground,
 * and the action itself walks off from them. The step says what was really dropped, never what was asked (live 2026-10-10 run 7: 26
 * identical drops each "done" while the action dropped 0), and whether the inventory has room again.
 */
export async function dropItems(context: SkillContext, step: Extract<Step, { skill: "drop_item" }>, why: string): Promise<SkillResult> {
  const before = await context.runtime.status();
  const own = keepLastOfKind(dropEntries(step), before.inventory);
  // The work's items are spared only while something else could go: with everything needed, keeping them all made
  // a full inventory a dead end (run 11, 2026-10-14: Mira, "nothing dropped; kept all 100 cobblestone" 16 times).
  const workNeeds = new Set([...(context.needed?.(before) ?? []), ...(context.billed ?? [])]);
  const needed = before.inventory.some((stack) => !workNeeds.has(stack.name)) ? workNeeds : new Set<string>();
  const kept = [...own.kept];
  const wanted = own.entries.filter((entry) => {
    // A tool, bed or boat asked to go is a copy: the last of the class was kept above.
    if (!needed.has(entry.item) || before.inventory.some((stack) => stack.name === entry.item && kindOf(stack) !== null)) return true;
    const all = carriedOf(before.inventory, entry.item);
    kept.push(`kept all ${Math.min(entry.count ?? all, all)} ${entry.item}: your current work needs them`);
    return false;
  });
  const entries = wanted.flatMap((entry) => {
    const spare = spareEntry(context.owed?.() ?? [], before.inventory, entry, "drop");
    if (spare.kept !== null) kept.push(spare.kept);
    return spare.entry === null ? [] : [spare.entry];
  });
  // A refusal says the room (`refusalRoomHint`), or the same drop came back (run 11: up to 7 times in a row).
  const hinted = new Set([...needed, ...(context.owed?.() ?? []).map((o) => o.item)]);
  if (entries.length === 0) {
    // The words say how an asked kind is set down (set-down-words.ts); they follow today's text, never replace it.
    const asked = new Set(dropEntries(step).map((entry) => entry.item));
    const words = setDownWordsFor(before.inventory.filter((stack) => asked.has(stack.name)), homeHereIn(context.home?.() ?? null, before.dimension), usableWarehouse(context.villageMove?.warehouse, context.areas ?? [], before.dimension) !== null);
    return { status: "failed", detail: `nothing dropped; ${kept.join("; ")}${hinted.size === 0 ? "" : `; ${await refusalRoomHint(context, before, hinted)}`}${words === null ? "" : `; ${words}`}` };
  }
  const deposit = await ownChestDeposit(context, entries, before);
  const refused = await refuseBurialOnce(context, entries, deposit, before);
  if (refused !== null) return refused;
  const stored = deposit === null ? null : await storeInChest(context, deposit, entries, before, why);
  if (stored === "stopped") return { status: "stopped" };
  if (stored === null) return bury(context, entries, kept, why);
  if ("status" in stored) return stored;
  // A kind a chest already holds a full stack of is buried (the deposit above took the others): one detail for both.
  if (stored.rest.length === 0 && stored.partly !== true) return { status: "done", detail: `${stored.head}; ${stored.room}` };
  // A stop after the deposit: its text is the result; a burial that did not run is said when one is left, and the step is part done (resending it buries the rest).
  if (context.signal.aborted) {
    if (stored.rest.length === 0) return { status: "done", partly: true, detail: `${stored.head}; ${stored.room}` };
    const left = stored.rest.map((entry) => entry.item).join(", ");
    return { status: "done", partly: true, detail: `${stored.head}; ${stored.room}; the burial of ${left} was stopped: drop ${stored.rest.length === 1 ? "it" : "them"} again to bury ${stored.rest.length === 1 ? "it" : "them"}` };
  }
  const buried = await bury(context, stored.rest, kept, why);
  if (buried.status === "stopped") return buried;
  return { status: "done", detail: buried.status === "done" ? `${stored.head}; ${buried.detail}` : `${stored.head}; could not bury ${stored.rest.map((entry) => entry.item).join(", ")}: ${buried.detail}` };
}

/**
 * What a refused drop says of the room: while a slot is free, how many (the drop was refused for what it asked, not for room);
 * with none, what may go instead ({@link refusedDropHint}), so the same drop is not sent again (run 11).
 */
async function refusalRoomHint(context: SkillContext, before: BotSnapshot, hinted: ReadonlySet<string>): Promise<string> {
  const free = Math.max(0, INVENTORY_SLOTS - carriedRows(before.inventory).length);
  if (free > 0) return `you have ${free} of ${INVENTORY_SLOTS} slots free`;
  return refusedDropHint(context, before, hinted);
}

/** Buries `entries` as drop_item's own burial (or puts them on the ground where no pit is possible); `kept` is what the step spared, said with the result. */
async function bury(context: SkillContext, entries: readonly { item: string; count?: number }[], kept: readonly string[], why: string): Promise<SkillResult> {
  const items = entries.map((entry) => ({ item_name: entry.item, ...(entry.count !== undefined && { count: entry.count }) }));
  const act = (input: Record<string, unknown>) => context.body.act("drop_item", { items, allow_equipped: true, ...input }, why, { signal: context.signal });
  // Buried, not tossed at her feet: a toss lands within a block or two, and she picked most of it up again
  // (owner, live 2026-10-07).
  // A drop that answered (`succeeded` or `partial`, counted by `reallyDropped` below) is the result even when a stop came after it.
  let outcome = await act({ in_a_hole: true });
  if (context.signal.aborted && !answered(outcome)) return { status: "stopped" };
  let onGround = false;
  if (outcome.status !== "succeeded" && outcome.code === "DROP_HOLE_UNAVAILABLE") {
    outcome = await act({});
    if (context.signal.aborted && !answered(outcome)) return { status: "stopped" };
    onGround = true;
  }
  const dropped = reallyDropped(outcome.result);
  const total = dropped === null ? (outcome.status === "succeeded" ? 1 : 0) : dropped.reduce((sum, entry) => sum + entry.count, 0);
  if (total === 0) return { status: "failed", detail: `${outcome.error ?? `drop_item ${outcome.status}`}${kept.length > 0 ? `; ${kept.join("; ")}` : ""}` };
  const what = dropped === null ? entries.map((entry) => `${entry.count ?? "all the"} ${entry.item}`).join(", ") : dropped.map((entry) => `${entry.count} ${entry.item}`).join(", ");
  // How much room it made is what a drop is for (live 2026-10-02: 30 of 36 panes dropped freed no slot); say so, or the
  // model does not see the problem solved (owner, live 2026-10-10).
  const free = Math.max(0, INVENTORY_SLOTS - carriedRows((await context.runtime.status()).inventory).length);
  const room = free === 0 ? "the inventory is still full" : `the inventory has room again: ${free} of ${INVENTORY_SLOTS} slots free`;
  const failedPart = outcome.status === "partial" && outcome.error !== null ? ` (${outcome.error})` : "";
  const keptNote = kept.length > 0 ? `; ${kept.join("; ")}` : "";
  return { status: "done", detail: `${onGround ? "dropped" : "buried"} ${what}${onGround ? " on the ground" : ""}${failedPart}${keptNote}; ${room}` };
}
