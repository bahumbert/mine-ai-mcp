// move_things (collaboration S2b, spec D8 steps 1-3): one trip from the old house's chests to the new home. What an earlier
// trip carried is stored first, then the old chests give what the free slots take, and it walks home and stores that. The
// haul note names what is carried from before each withdraw, so a cut trip loses no record of it.
import { z } from "zod";
import { containerContentSchema } from "#src/actions/use-container/contract.ts";
import { holds } from "#src/world/chest-owner.js";
import { placeText } from "#src/world/place-text.js";
import { sameDimension } from "../bot-data-sql.ts";
import type { ActOutcome } from "../body.ts";
import { ownChests, plotBoxesIn, readChestFacts } from "../chest-facts.ts";
import { carried } from "../gathering/stacks.ts";
import { INVENTORY_SLOTS } from "../inventory-room.ts";
import { stackSizeOf } from "../newest-registry.ts";
import type { BotSnapshot, CarriedStack, KnownContainer, Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import type { HaulNote } from "../village/notes.ts";
import { oldLand } from "../village/old-land.ts";
import { keepLastOfKind } from "./drop-items.ts";
import { storeItems } from "./store-items.ts";

const WHY = "Carry my things from my old house to my new home.";
const NO_OLD_HOUSE = "you have no old house to empty: move_things is only for a house you moved out of";
const POCKETS_FULL = "your pockets are full: store_items or drop_item first, then move_things again";
const AGAIN = "then move_things again (what you carry from your old house is remembered)";

/** What an inspect answers of a chest (`use_container`'s evidence). */
const inspectSchema = z.object({ container: z.object({ contents: z.array(containerContentSchema) }) });

type Counts = Map<string, number>;

const add = (counts: Counts, item: string, count: number): void => void (count > 0 && counts.set(item, (counts.get(item) ?? 0) + count));
const countsOf = (entries: readonly { readonly item: string; readonly count: number }[]): Counts => {
  const counts: Counts = new Map();
  for (const { item, count } of entries) add(counts, item, count);
  return counts;
};
const entriesOf = (counts: Counts): { item: string; count: number }[] => [...counts].map(([item, count]) => ({ item, count }));
const listed = (counts: Counts): string => entriesOf(counts).map(({ item, count }) => `${count} ${item}`).join(", ");
const freeSlots = (inventory: readonly CarriedStack[]): number => Math.max(0, INVENTORY_SLOTS - inventory.length);

/** The haul note of this trip: what it says is carried, and the save that changes it. */
interface Haul {
  carried(): Counts;
  keep(carried: Counts): void;
}

/** The note's `keep` through the village (`saveHaul`); undefined when no village keeps a note or no old door is noted. */
function haulOf(context: SkillContext): { readonly haul: Haul; readonly oldDoor: Position } | undefined {
  const village = context.villageMove;
  const first = village?.haulNote?.() ?? null;
  if (village?.saveHaul === undefined || first === null || first.oldDoor === null) return undefined;
  let note: HaulNote = first;
  const haul: Haul = {
    carried: () => countsOf(note.carried),
    keep: (next) => {
      const carried = entriesOf(next);
      if (JSON.stringify(carried) === JSON.stringify(note.carried)) return;
      note = { ...note, carried };
      village.saveHaul!(note);
    },
  };
  return { haul, oldDoor: first.oldDoor };
}

/**
 * The old chests: the containers it knows near each old plot that lie in an old row and are not another owner's, nearest
 * first. Every read must succeed (it throws otherwise).
 */
async function oldChests(context: SkillContext, old: readonly ProtectedArea[], areas: readonly ProtectedArea[], self: string, from: Position, dimension: string): Promise<KnownContainer[]> {
  const found = new Map<string, KnownContainer>();
  for (const area of old) {
    if (area.plot === undefined) continue;
    const within = Math.ceil(Math.hypot(area.max.x - area.min.x, area.max.z - area.min.z));
    for (const chest of await context.runtime.knownContainers(self, area.plot.centre, within, dimension)) {
      if (old.some((box) => holds(box, chest))) found.set(`${chest.x},${chest.y},${chest.z}`, chest);
    }
  }
  const facts = await readChestFacts((sql) => context.runtime.queryBotData(sql), self, dimension);
  if (facts === null) throw new Error("the claims on your land could not be read");
  const distance = (chest: Position) => Math.hypot(chest.x - from.x, chest.z - from.z);
  return [...ownChests([...found.values()], facts, plotBoxesIn(areas, dimension))].sort((a, b) => distance(a) - distance(b));
}

/** The reads of the trip, before anything is moved: the old chests, or the step's end. */
async function readTrip(context: SkillContext, oldDoor: Position): Promise<{ readonly chests: KnownContainer[] } | { readonly end: SkillResult }> {
  const home = context.home?.() ?? null;
  const { self } = context;
  if (home?.moved !== true || self === undefined) return { end: { status: "failed", detail: NO_OLD_HOUSE } };
  const { dimension, position } = await context.runtime.status();
  if (!sameDimension(home.dimension, dimension)) return { end: { status: "failed", detail: `your home is in ${home.dimension}: go there first, then move_things again` } };
  try {
    const areas = await context.runtime.protectedRegions();
    const old = oldLand(areas, self, dimension, home, oldDoor);
    if (old.length === 0) return { end: { status: "failed", detail: NO_OLD_HOUSE } };
    return { chests: await oldChests(context, old, areas, self, position, dimension) };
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
 * Stores the haul in the home (`store_items`' own function). What that keeps on purpose, or is no longer carried (put on
 * counts), leaves the note; the rest stays in it, and no room or a failed walk fails the trip.
 */
async function storeHaul(context: SkillContext, haul: Haul): Promise<Stored> {
  const before = await context.runtime.status();
  const held = entriesOf(haul.carried()).map(({ item, count }) => ({ item, count: Math.min(count, depositable(before, item)) })).filter(({ count }) => count > 0);
  const { entries, kept } = keepLastOfKind(held, before.inventory);
  haul.keep(countsOf(entries.map(({ item, count }) => ({ item, count: count ?? 0 }))));
  if (entries.length === 0) return { words: kept, stored: false };
  const result = await storeItems(context, { skill: "store_items", items: entries }, WHY, "send move_things again");
  const after = await context.runtime.status();
  const went = countsOf(entries.map(({ item }) => ({ item, count: carried(before.inventory, item) - carried(after.inventory, item) })));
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
function takesFor(inventory: readonly CarriedStack[], contents: Counts): Counts {
  let free = freeSlots(inventory);
  const takes: Counts = new Map();
  for (const [item, count] of contents) {
    const size = stackSizeOf(item) ?? 1;
    const part = inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + Math.max(0, size - stack.count), 0);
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
  const read = inspectSchema.safeParse(opened.result);
  if (opened.status !== "succeeded" || !read.success) {
    taking.problems.push(`could not open ${where}: ${opened.error ?? opened.status}`);
    return noteLeft(taking, knownHolding(chest));
  }
  const holding = countsOf(read.data.container.contents);
  const before = (await context.runtime.status()).inventory;
  const takes = takesFor(before, holding);
  if (takes.size === 0) return noteLeft(taking, holding);
  const noted = haul.carried();
  const planned = new Map(noted);
  for (const [item, count] of takes) add(planned, item, count);
  haul.keep(planned);
  const outcome = await context.body.act("use_container", { operation: "withdraw", x, y, z, items: entriesOf(takes).map(({ item, count }) => ({ item_name: item, count })) }, WHY, { signal: context.signal });
  const after = (await context.runtime.status()).inventory;
  let gave = 0;
  for (const item of takes.keys()) {
    const gained = Math.max(0, carried(after, item) - carried(before, item));
    gave += gained;
    add(noted, item, gained);
    add(taking.took, item, gained);
    const rest = holding.get(item)! - gained;
    if (rest > 0) holding.set(item, rest);
    else holding.delete(item);
  }
  haul.keep(noted);
  taking.end = endOf(context, outcome);
  if (gave === 0 && taking.end === undefined) taking.problems.push(`could not take from ${where}: ${outcome.error ?? outcome.status}`);
  noteLeft(taking, holding);
}

/** Goes to each old chest while a slot is free; the others are counted from what it last saw in them. */
async function takeFromOld(context: SkillContext, haul: Haul, chests: readonly KnownContainer[]): Promise<Taking> {
  const taking: Taking = { took: new Map(), left: new Map(), leftIn: 0, unread: 0, problems: [] };
  for (const chest of chests) {
    if (freeSlots((await context.runtime.status()).inventory) === 0) {
      noteLeft(taking, knownHolding(chest));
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
  return taking;
}

/** What the old chests still hold, in words; with nothing left and nothing moved, that there was nothing to carry. */
function leftWords(chests: number, taking: Taking, moved: boolean): string[] {
  if (chests === 0) return ["no chest of yours stands on your old land: nothing to carry"];
  const words: string[] = [];
  if (taking.left.size > 0) words.push(`your old chests still hold ${listed(taking.left)} (in ${taking.leftIn} of them): send move_things again for them`);
  if (taking.unread > 0) words.push(`${taking.unread} of your old chests ${taking.unread === 1 ? "was" : "were"} not looked into: send move_things again`);
  if (words.length === 0 && taking.problems.length === 0) words.push(moved ? "your old chests hold nothing more" : "your old chests hold nothing: nothing to carry");
  return words;
}

/** The result of a trip that ran to its walk home: failed when storing failed, or nothing moved and a chest refused. */
function tripResult(chests: number, earlier: Exclude<Stored, "stopped">, taking: Taking, home: Exclude<Stored, "stopped">): SkillResult {
  const took = taking.took.size === 0 ? [] : [`took ${listed(taking.took)} from your old chests`];
  const moved = took.length > 0 || earlier.stored || home.stored;
  const detail = [...earlier.words, ...took, ...home.words, ...taking.problems, ...leftWords(chests, taking, moved)].join("; ");
  if (home.failed === true || (!moved && taking.problems.length > 0)) return { status: "failed", detail, ...(home.noFreeCell === true && { noFreeCell: true as const }) };
  // The part names what remains, so two equal loads are two parts and no stuck step (`step-loop-rules.ts`).
  const remains = [...(taking.left.size > 0 ? [`${listed(taking.left)} left`] : []), ...(taking.unread > 0 ? [`${taking.unread} of the chests not looked into`] : [])];
  const goesOn = taking.took.size > 0 && remains.length > 0;
  return { status: "done", detail, ...(goesOn && { goesOn: `${took[0]} (${remains.join(", ")})` }) };
}

/** One trip: the haul of an earlier one is stored, the old chests are emptied into the free slots, and that is stored at home. */
export async function moveThings(context: SkillContext): Promise<SkillResult> {
  const note = haulOf(context);
  if (note === undefined) return { status: "failed", detail: NO_OLD_HOUSE };
  const { haul, oldDoor } = note;
  const trip = await readTrip(context, oldDoor);
  if ("end" in trip) return trip.end;
  const earlier = await storeHaul(context, haul);
  if (earlier === "stopped") return { status: "stopped" };
  if (earlier.failed === true) return { status: "failed", detail: earlier.words.join("; "), ...(earlier.noFreeCell === true && { noFreeCell: true as const }) };
  if (trip.chests.length > 0 && freeSlots((await context.runtime.status()).inventory) === 0) {
    return { status: "failed", detail: [...earlier.words, POCKETS_FULL].join("; ") };
  }
  const taking = await takeFromOld(context, haul, trip.chests);
  if (taking.end === "stopped") return { status: "stopped" };
  if (taking.end !== undefined) {
    const took = taking.took.size === 0 ? [] : [`took ${listed(taking.took)} from your old chests`];
    return { status: "failed", detail: [...earlier.words, ...took, `${taking.end.taken} (the body was taken: a reflex or an event cut it short; send move_things again when it is over)`].join("; ") };
  }
  const home = await storeHaul(context, haul);
  return home === "stopped" ? { status: "stopped" } : tripResult(trip.chests.length, earlier, taking, home);
}
