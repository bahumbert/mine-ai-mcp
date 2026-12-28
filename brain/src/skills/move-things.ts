// move_things (collaboration S2b, spec D8 steps 1-4): one trip from the old house's chests to the new home. What an earlier
// trip carried is stored first, then the old chests give what the free slots take, and it walks home and stores that. The
// haul note (`haul-record.ts`) names what is carried from before each withdraw, so a cut trip loses no record of it. With
// every old chest read and empty, the old land is given back (step 4, `give-back-old-land.ts`) and the journal gets a
// `hauled` line and an `old_land_released` line.
import { placeText } from "#src/world/place-text.js";
import { sameDimension } from "../bot-data-sql.ts";
import type { ActOutcome } from "../body.ts";
import { lookAnswer, tellingTrades } from "../gathering/chest-stock.ts";
import { carried } from "../gathering/stacks.ts";
import { INVENTORY_SLOTS } from "../inventory-room.ts";
import { stackSizeOf } from "../newest-registry.ts";
import type { BotSnapshot, KnownContainer, Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { oldLand, readOldChests, type ReleasedPlaces } from "../village/old-land.ts";
import { keepLastOfKind } from "./drop-items.ts";
import { leaveReleasedHouses, releaseOrTell, type GiveBack, type OldLandRead } from "./give-back-old-land.ts";
import { add, countsOf, entriesOf, haulOf, listed, type Counts, type Haul } from "./haul-record.ts";
import { CHEST_WAY_OUT, homeLack, storeHome } from "./store-home.ts";

const WHY = "Carry my things from my old house to my new home.";
const NO_OLD_HOUSE = "you have no old house to empty: move_things is only for a house you moved out of";
const POCKETS_FULL = "your pockets are full: store_items or drop_item first, then move_things again";
const AGAIN = "then move_things again (what you carry from your old house is remembered)";
const nowhereToPutIt = (lack: string): string => `${lack}, so nothing was taken from your old chests, which stay yours: ${CHEST_WAY_OUT}`;

/** The free pockets: the inventory less what is worn and what is in the off-hand, which are not pockets. */
const freeSlots = ({ inventory, armour, offHand }: BotSnapshot): number => Math.max(0, INVENTORY_SLOTS - (inventory.length - (armour?.worn.length ?? 0) - (offHand ? 1 : 0)));

/** The old chests ({@link readOldChests}), nearest first. */
async function oldChests(context: SkillContext, old: readonly ProtectedArea[], areas: readonly ProtectedArea[], self: string, from: Position, dimension: string): Promise<KnownContainer[]> {
  const distance = (chest: Position) => Math.hypot(chest.x - from.x, chest.z - from.z);
  return (await readOldChests(context.runtime, old, areas, self, dimension)).sort((a, b) => distance(a) - distance(b));
}

/** What the trip read before anything moved. */
interface TripReads extends OldLandRead {
  readonly chests: KnownContainer[];
}

/**
 * The reads of the trip, before anything is moved: the old chests, or the step's end. With no old land left, a house an
 * earlier give-back left noted on the land it released is given up here (its own read of the areas was cut or failed).
 */
async function readTrip(context: SkillContext, oldDoor: Position, released: ReleasedPlaces): Promise<TripReads | { readonly end: SkillResult }> {
  const home = context.home?.() ?? null;
  const { self } = context;
  if (home?.moved !== true || self === undefined) return { end: { status: "failed", detail: NO_OLD_HOUSE } };
  const { dimension, position } = await context.runtime.status();
  if (!sameDimension(home.dimension, dimension)) return { end: { status: "failed", detail: `your home is in ${home.dimension}: go there first, then move_things again` } };
  try {
    const regions = await context.runtime.readProtectedRegions();
    if (!regions.complete) throw new Error("the protected areas could not be read in full");
    const areas = regions.values;
    const old = oldLand(areas, self, dimension, home, oldDoor);
    if (old.length === 0) {
      const gaveUp = leaveReleasedHouses(context, released, areas, dimension);
      return { end: gaveUp === null ? { status: "failed", detail: NO_OLD_HOUSE } : { status: "done", detail: gaveUp } };
    }
    return { chests: await oldChests(context, old, areas, self, position, dimension), old, areas, dimension };
  } catch (error) {
    if (context.signal.aborted) return { end: { status: "stopped" } };
    return { end: { status: "failed", detail: `could not read your land and chests (${error instanceof Error ? error.message : String(error)}): nothing was moved; send move_things again` } };
  }
}

/** What storing the haul did: the step's words, whether it ends the trip (`failed`), or "stopped". */
type Stored = { readonly words: readonly string[]; readonly stored: boolean; readonly failed?: true; readonly noFreeCell?: true } | "stopped";

/** What a deposit can take of `item`: what is carried, less what is worn or in the off-hand. */
function depositable({ inventory, armour, offHand }: BotSnapshot, item: string): number {
  const worn = armour?.worn.filter((piece) => piece.item === item).length ?? 0;
  return Math.max(0, carried(inventory, item) - worn - (offHand?.name === item ? offHand.count : 0));
}

/**
 * Stores the haul in the home (`store_items`' home part). What that keeps on purpose, or is no longer carried (put on
 * counts), leaves the note; the rest stays in it, and no room or a failed walk fails the trip.
 */
async function storeHaul(context: SkillContext, haul: Haul, tally: Counts): Promise<Stored> {
  const before = await context.runtime.status();
  const held = entriesOf(haul.carried()).map(({ item, count }) => ({ item, count: Math.min(count, depositable(before, item)) })).filter(({ count }) => count > 0);
  const { entries, kept } = keepLastOfKind(held, before.inventory);
  haul.keep(countsOf(entries.map(({ item, count }) => ({ item, count: count ?? 0 }))));
  if (entries.length === 0) return { words: kept, stored: false };
  // `storeHome`, never `storeItems`: the old house's things go home, not into a chest another lent room in.
  const result = await storeHome(context, { skill: "store_items", items: entries }, WHY, "send move_things again");
  const after = await context.runtime.status();
  const went = countsOf(entries.map(({ item }) => ({ item, count: carried(before.inventory, item) - carried(after.inventory, item) })));
  for (const [item, count] of went) add(tally, item, count);
  const left = countsOf(entries.map(({ item, count }) => ({ item, count: Math.min((count ?? 0) - (went.get(item) ?? 0), depositable(after, item)) })));
  haul.keep(left);
  if (result.status === "stopped") return "stopped";
  const stored = went.size > 0;
  // All of it is in: a failure that came after (the body taken) leaves nothing to say or do again.
  if (left.size === 0) return { words: [...(result.status === "done" ? [result.detail] : [`stored ${listed(went)} in your home`]), ...kept], stored };
  const next = result.status === "failed" ? AGAIN : `no room at home for the rest: make room or carry a chest, ${AGAIN}`;
  return { words: [result.detail, next, ...kept], stored, failed: true, ...(result.status === "failed" && result.noFreeCell === true && { noFreeCell: true as const }) };
}

/** What the free slots, and the part stacks of the same item, take of `contents`, in their order. */
function takesFor(snapshot: BotSnapshot, contents: Counts): Counts {
  let free = freeSlots(snapshot);
  const takes: Counts = new Map();
  for (const [item, count] of contents) {
    const size = stackSizeOf(item) ?? 1;
    const part = snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + Math.max(0, size - stack.count), 0);
    const take = Math.min(count, part + free * size);
    free -= Math.max(0, Math.ceil((take - part) / size));
    add(takes, item, take);
  }
  return takes;
}

/** What the old chests gave this trip, what they still hold as far as it knows, and what went wrong. */
interface Taking {
  readonly took: Counts;
  readonly left: Counts;
  /** The chests `left` is in. */
  leftIn: number;
  /** The chests it did not look into and has no contents of. */
  unread: number;
  readonly problems: string[];
  /** The home cannot take a load as it is (`homeLack`): the chests are read, so empty ones give the land back, and nothing is taken. */
  readonly noRoomAtHome?: true;
  /** Set when the trip ends at once: stopped by the agent, or the body was taken (with why). */
  end?: "stopped" | { readonly taken: string };
}

/** Notes what a chest still holds (undefined: not known). */
function noteLeft(taking: Taking, holding: Counts | undefined): void {
  if (holding === undefined) taking.unread += 1;
  else if (holding.size > 0) {
    taking.leftIn += 1;
    for (const [item, count] of holding) add(taking.left, item, count);
  }
}

const knownHolding = (chest: KnownContainer): Counts | undefined => (chest.items === undefined ? undefined : countsOf(chest.items));

/** Whether the step ends after `outcome`: an abort, or a `cancelled` with no abort of ours (a reflex or an event took the body). */
function endOf(context: SkillContext, outcome: ActOutcome): Taking["end"] {
  if (context.signal.aborted) return "stopped";
  return outcome.status === "cancelled" ? { taken: outcome.error ?? "cancelled" } : undefined;
}

/** Opens the chest, then withdraws what fits; the note names it before the withdraw and what came after it. */
async function takeFromChest(context: SkillContext, haul: Haul, chest: KnownContainer, taking: Taking): Promise<void> {
  const { x, y, z, blockName } = chest;
  const where = `the ${blockName} at ${placeText(chest)}`;
  const opened = await context.body.act("use_container", { operation: "inspect", x, y, z }, WHY, { signal: context.signal });
  taking.end = endOf(context, opened);
  if (taking.end !== undefined) return;
  // A gone chest is empty.
  if (opened.code === "CONTAINER_NOT_PRESENT") return;
  const seen = lookAnswer(opened);
  if (opened.status !== "succeeded" || seen === null) {
    taking.problems.push(`could not open ${where}: ${opened.error ?? opened.status}`);
    return noteLeft(taking, knownHolding(chest));
  }
  const holding = countsOf(seen.contents);
  const snapshot = await context.runtime.status();
  const before = snapshot.inventory;
  const takes: Counts = taking.noRoomAtHome === true ? new Map() : takesFor(snapshot, holding);
  if (takes.size === 0) return noteLeft(taking, holding);
  const noted = haul.carried();
  const planned = new Map(noted);
  for (const [item, count] of takes) add(planned, item, count);
  haul.keep(planned);
  const items = entriesOf(takes).map(({ item, count }) => ({ item_name: item, count }));
  const withdraw = () => context.body.act("use_container", { operation: "withdraw", x, y, z, items }, WHY, { signal: context.signal });
  // What comes out is its own: the trades are told, so no partner's payment or posted need is counted from it.
  const { takingOut } = context;
  const outcome = takingOut === undefined ? await withdraw() : (await tellingTrades(context, { x, y, z, blockName, takes: entriesOf(takes) }, { takingOut, at: snapshot }, withdraw)).outcome;
  const after = (await context.runtime.status()).inventory;
  const out: { item: string; count: number }[] = [];
  for (const item of takes.keys()) {
    const gained = Math.max(0, carried(after, item) - carried(before, item));
    if (gained > 0) out.push({ item, count: gained });
    add(noted, item, gained);
    add(taking.took, item, gained);
    const rest = holding.get(item)! - gained;
    if (rest > 0) holding.set(item, rest);
    else holding.delete(item);
  }
  const gave = out.length;
  // What comes out of its own chests is its stock, on an order too: not fetched work.
  if (gave > 0) context.tookStock?.(out);
  haul.keep(noted);
  taking.end = endOf(context, outcome);
  if (gave === 0 && taking.end === undefined) taking.problems.push(`could not take from ${where}: ${outcome.error ?? outcome.status}`);
  noteLeft(taking, holding);
}

/**
 * Opens every old chest, and takes into the free slots what they hold. A chest is opened even with no free slot when it is not
 * known to hold something (the release of the old land needs every chest read, and an empty chest needs no pocket).
 */
async function takeFromOld(context: SkillContext, haul: Haul, chests: readonly KnownContainer[], lack: string | null): Promise<Taking> {
  const taking: Taking = { took: new Map(), left: new Map(), leftIn: 0, unread: 0, problems: [], ...(lack !== null && { noRoomAtHome: true as const }) };
  for (const chest of chests) {
    // A full pack takes nothing: a chest known to hold something is not opened (no withdraw), and is counted as still holding it.
    const known = knownHolding(chest);
    if (known !== undefined && known.size > 0 && freeSlots(await context.runtime.status()) === 0) {
      noteLeft(taking, known);
      continue;
    }
    context.heading?.({ x: chest.x, z: chest.z });
    try {
      await takeFromChest(context, haul, chest, taking);
    } finally {
      context.heading?.(null);
    }
    if (taking.end !== undefined) break;
  }
  if (lack !== null && taking.left.size + taking.unread > 0) taking.problems.push(nowhereToPutIt(lack));
  return taking;
}

/** What the old chests still hold, in words; with nothing left and nothing moved, that there was nothing to carry. */
function leftWords(chests: number, taking: Taking, moved: boolean): string[] {
  if (chests === 0) return ["no chest of yours stands on your old land: nothing to carry"];
  const words: string[] = [];
  if (taking.left.size > 0) words.push(`your old chests still hold ${listed(taking.left)} (in ${taking.leftIn} of them)${taking.noRoomAtHome === true ? "" : ": send move_things again for them"}`);
  if (taking.unread > 0) words.push(`${taking.unread} of your old chests ${taking.unread === 1 ? "was" : "were"} not looked into: send move_things again`);
  if (words.length === 0 && taking.problems.length === 0) words.push(moved ? "your old chests hold nothing more" : "your old chests hold nothing: nothing to carry");
  return words;
}

/** Journals what the trip stored at home, once: `went` is cleared, so a later journal of the trip adds nothing twice. */
function journalHauled(context: SkillContext, went: Counts): void {
  if (went.size === 0) return;
  context.villageMove?.journalHaul?.({ kind: "village", event: "hauled", detail: `carried ${listed(went)} from your old house to your home` });
  went.clear();
}

/** What a full pack leaves in the old chests, from what was last seen of each: no chest is opened to say it. */
function heldWords(chests: readonly KnownContainer[]): string[] {
  const seen: Taking = { took: new Map(), left: new Map(), leftIn: 0, unread: 0, problems: [] };
  for (const chest of chests) noteLeft(seen, knownHolding(chest));
  return [`as last seen, your old chests hold ${listed(seen.left)} (in ${seen.leftIn} of them)`, ...(seen.unread > 0 ? [`${seen.unread} of them not looked into yet`] : [])];
}

/** The result of a trip that ran to its walk home: failed when storing or giving back failed, or nothing moved and a chest refused. */
function tripResult(chests: number, earlier: Exclude<Stored, "stopped">, taking: Taking, home: Exclude<Stored, "stopped">, giveBack: GiveBack): SkillResult {
  const took = taking.took.size === 0 ? [] : [`took ${listed(taking.took)} from your old chests`];
  const moved = took.length > 0 || earlier.stored || home.stored;
  const detail = [...earlier.words, ...took, ...home.words, ...taking.problems, ...leftWords(chests, taking, moved), ...giveBack.words].join("; ");
  if (home.failed === true || giveBack.failed === true || (!moved && taking.problems.length > 0)) return { status: "failed", detail, ...(home.noFreeCell === true && { noFreeCell: true as const }) };
  // The part names what remains, so two equal loads are two parts and no stuck step (`step-loop-rules.ts`).
  const remains = [...(taking.left.size > 0 ? [`${listed(taking.left)} left`] : []), ...(taking.unread > 0 ? [`${taking.unread} of the chests not looked into`] : [])];
  const goesOn = taking.took.size > 0 && remains.length > 0;
  return { status: "done", detail, ...(goesOn && { goesOn: `${took[0]} (${remains.join(", ")})` }) };
}

/** One trip: the haul of an earlier one is stored, the old chests are emptied into the free slots, and that is stored at home. */
export async function moveThings(context: SkillContext): Promise<SkillResult> {
  const note = haulOf(context);
  if (note === undefined) return { status: "failed", detail: NO_OLD_HOUSE };
  const went: Counts = new Map();
  try {
    return await runTrip(context, note.haul, note.oldDoor, went);
  } finally {
    // A trip that ends before its home store still journals what it stored.
    journalHauled(context, went);
  }
}

async function runTrip(context: SkillContext, haul: Haul, oldDoor: Position, went: Counts): Promise<SkillResult> {
  const trip = await readTrip(context, oldDoor, haul.released());
  if ("end" in trip) return trip.end;
  const earlier = await storeHaul(context, haul, went);
  if (earlier === "stopped") return { status: "stopped" };
  if (earlier.failed === true) return { status: "failed", detail: earlier.words.join("; "), ...(earlier.noFreeCell === true && { noFreeCell: true as const }) };
  // A full pack takes nothing from a chest known to hold something: that is said before any walk, and no chest is opened.
  if (freeSlots(await context.runtime.status()) === 0 && trip.chests.some((chest) => (knownHolding(chest)?.size ?? 0) > 0)) {
    return { status: "failed", detail: [...earlier.words, ...heldWords(trip.chests), POCKETS_FULL].join("; ") };
  }
  // Asked before any withdraw: goods taken out of a chest with nowhere to go stay in the pockets, and a death drops them.
  const newHome = trip.chests.length > 0 ? await homeLack(context, WHY, "send move_things again") : { lack: null };
  if ("ended" in newHome) return newHome.ended.status === "failed" ? { status: "failed", detail: [...earlier.words, newHome.ended.detail].join("; ") } : newHome.ended;
  const taking = await takeFromOld(context, haul, trip.chests, newHome.lack);
  if (taking.end === "stopped") return { status: "stopped" };
  if (taking.end !== undefined) {
    const took = taking.took.size === 0 ? [] : [`took ${listed(taking.took)} from your old chests`];
    return { status: "failed", detail: [...earlier.words, ...took, `${taking.end.taken} (the body was taken: a reflex or an event cut it short; send move_things again when it is over)`].join("; ") };
  }
  const home = await storeHaul(context, haul, went);
  if (home === "stopped") return { status: "stopped" };
  journalHauled(context, went);
  // Released only when every old chest was read this trip and is empty, and the haul is all in the home.
  const releasable = taking.problems.length === 0 && taking.unread === 0 && taking.left.size === 0 && home.failed !== true && haul.carried().size === 0;
  const giveBack = await releaseOrTell(context, haul, oldDoor, trip, releasable);
  if (giveBack.stopped === true) return { status: "stopped", ...(giveBack.words.length > 0 && { gaveUp: giveBack.words.join("; ") }) };
  return tripResult(trip.chests.length, earlier, taking, home, giveBack);
}
