// The chests of a player's claim, for a leave that names none (spec 2026-12-23-collab-s2a-chests D10): the bot walks to each
// claim of the player, reads the containers standing there and keeps those the chest rule gives that player.
import { quotedName } from "#src/actions/chest-access/contract.ts";
import { chestOwnerOf } from "#src/world/chest-owner.js";
import { placeText } from "#src/world/place-text.js";
import { plotBox, sameOwner } from "#src/world/plots.js";
import { plotBoxesIn, readChestFacts, storageBlocks, type ChestFacts, type StorageBlock } from "../chest-facts.ts";
import type { ActOutcome } from "../body.ts";
import { leftToTake, type ChestLoan } from "../relations/chest-board.ts";
import type { BotSnapshot, ItemCount, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { findPlayer, GO_TO_RANGE, navigateInput } from "../skills/positions.ts";
import { houseClaims } from "../village/land.ts";
import { grantKey, grantsLeft, seenContents, stockOfPlaces, type HeldStock } from "./chest-stock.ts";
import { CHEST_FETCH_RANGE, MAX_CHEST_STOPS } from "./limits.ts";

type Claim = ChestFacts["boxes"][number];

/**
 * One thing a look for a player's chests comes to: the chests found at one claim, why one gives none (in words for the
 * result), or the walk that was cut (an abort, or a reflex or an event took the body), after which nothing more is done.
 */
export type ClaimLook =
  | { readonly chests: readonly StorageBlock[] }
  | { readonly note: string }
  | { readonly cut: ActOutcome };

const gone = (name: string): string => `${name} is not in the game: their chests are left alone`;
const unread = (name: string): string => `the claims could not be read, so ${name}'s chests cannot be found now: try again`;

/** The claims of `dimension` in this bot's data, and among them those of the player `owner`; null when they cannot be read. */
async function claimsOf({ runtime, self, areas }: SkillContext, owner: string, dimension: string): Promise<{ readonly facts: ChestFacts; readonly theirs: readonly Claim[] } | null> {
  const facts = await readChestFacts((sql) => runtime.queryBotData(sql), self ?? "", dimension);
  if (facts === null) return null;
  return { facts, theirs: houseClaims(facts.boxes, areas ?? [], dimension).filter((claim) => !claim.own && sameOwner(claim.owner, owner)) };
}

/** Where a claim is walked to and named by: its door, else the middle of its box. */
const placeOf = ({ door, min, max }: Claim): Position => door ?? { x: Math.floor((min.x + max.x) / 2), y: min.y, z: Math.floor((min.z + max.z) / 2) };

const flatDistance = (a: Position, b: Position): number => Math.hypot(a.x - b.x, a.z - b.z);

/** The box a claim's containers can stand in: its own, and with a door the home plot of that door. */
function areaOf({ min, max, door }: Claim): { readonly min: Position; readonly max: Position } {
  if (door === null) return { min, max };
  const plot = plotBox("home", door);
  const least = (axis: "x" | "y" | "z") => Math.min(min[axis], plot.min[axis]);
  const most = (axis: "x" | "y" | "z") => Math.max(max[axis], plot.max[axis]);
  return { min: { x: least("x"), y: least("y"), z: least("z") }, max: { x: most("x"), y: most("y"), z: most("z") } };
}

/** Walks to a claim: to its door, else to the open floor at its middle. */
async function walkToClaim(context: SkillContext, claim: Claim, from: Position, why: string): Promise<ActOutcome> {
  const { x, y, z } = placeOf(claim);
  const input = claim.door === null ? { x, z, near_y: Math.floor(from.y), open_floor: true, range: GO_TO_RANGE } : navigateInput({ x, y, z }, GO_TO_RANGE);
  context.heading?.({ x, z });
  try {
    return await context.body.act("navigate", input, why, { signal: context.signal });
  } finally {
    context.heading?.(null);
  }
}

/** The containers of one claim's area that are `owner`'s, nearest first, judged by the claims as they are now that the bot is there. */
async function chestsAt(context: SkillContext, owner: string, claim: Claim): Promise<ClaimLook | { readonly none: string }> {
  const name = quotedName(owner);
  const at = placeOf(claim);
  const now = await context.runtime.status();
  if (findPlayer(now, owner) === undefined) return { note: gone(name) };
  const known = await claimsOf(context, owner, now.dimension);
  if (known === null) return { note: unread(name) };
  const where = `${name}'s claim at ${placeText(at)}`;
  if (!known.theirs.some((other) => flatDistance(placeOf(other), at) === 0)) return { note: `${where} is gone: what stood there is not theirs to lend now` };
  const { min, max } = areaOf(claim);
  const { containers, unloaded } = await storageBlocks(context.runtime, min, max);
  const plots = plotBoxesIn(await context.runtime.protectedRegions().catch(() => []), now.dimension);
  const theirs = containers.filter((cell) => {
    const judged = chestOwnerOf(known.facts.boxes, [cell], [], known.facts.placed.has(`${cell.x},${cell.y},${cell.z}`), plots);
    return judged !== null && sameOwner(judged, owner);
  });
  if (theirs.length > 0) return { chests: theirs.toSorted((a, b) => flatDistance(a, now.position) - flatDistance(b, now.position)) };
  return { none: unloaded ? `${where} is not loaded: go_to it, then try again` : `you found no chest of ${name}'s at their claim at ${placeText(at)}` };
}

/** The player's claims to walk to from `start`, nearest first and {@link MAX_CHEST_STOPS} at most, or why there is none. */
async function claimsToVisit(context: SkillContext, owner: string, start: BotSnapshot): Promise<readonly Claim[] | string> {
  const name = quotedName(owner);
  if (findPlayer(start, owner) === undefined) return gone(name);
  const known = await claimsOf(context, owner, start.dimension);
  if (known === null) return unread(name);
  if (known.theirs.length === 0) return `you know no claim of ${name} here: their chests cannot be found`;
  return known.theirs.toSorted((a, b) => flatDistance(placeOf(a), start.position) - flatDistance(placeOf(b), start.position)).slice(0, MAX_CHEST_STOPS);
}

/**
 * The chests of the player `owner`, claim by claim, nearest first: the bot walks to each claim, then reads which containers
 * there are theirs. A claim with no chest is said only when no claim had one. The caller stops asking once it has enough.
 */
export async function* claimChests(context: SkillContext, owner: string, why: string): AsyncGenerator<ClaimLook> {
  const start = await context.runtime.status();
  const claims = await claimsToVisit(context, owner, start);
  if (typeof claims === "string") return yield { note: claims };
  const empty: string[] = [];
  let found = false;
  for (const claim of claims) {
    const where = `${quotedName(owner)}'s claim at ${placeText(placeOf(claim))}`;
    if (flatDistance(placeOf(claim), start.position) > CHEST_FETCH_RANGE) {
      yield { note: `${where} is more than ${CHEST_FETCH_RANGE} blocks off: go_to it first` };
      continue;
    }
    const walk = await walkToClaim(context, claim, start.position, why);
    if (context.signal.aborted || walk.status === "cancelled") return yield { cut: walk };
    if (walk.status !== "succeeded") {
      yield { note: `could not walk to ${where}: ${walk.error ?? walk.status}; go_to it, then try again` };
      continue;
    }
    const look = await chestsAt(context, owner, claim);
    if ("none" in look) empty.push(look.none);
    else {
      found ||= "chests" in look;
      yield look;
    }
  }
  if (!found) for (const note of empty) yield { note };
}

/** What a look for a player's lent goods came to: the stock rows of their chests, what to say, and the cut that ends the step. */
export interface ClaimStock {
  readonly rows: readonly HeldStock[];
  readonly notes: readonly string[];
  readonly cut?: ActOutcome;
}

/** One player's loan being looked for: what the fetch is short of that it lends. */
interface Borrowing {
  readonly context: SkillContext;
  readonly loan: ChestLoan;
  readonly short: readonly ItemCount[];
}

const TAKE_WHY = "Look into the chests of the player who lent me from them.";

/** The items of `short` the grant rows still allow of this loan, read now. */
async function allowed({ context, loan, short }: Borrowing): Promise<{ readonly items: readonly ItemCount[]; readonly grants: ReadonlyMap<string, number> }> {
  const { owner } = loan.ask;
  const grants = await grantsLeft(context.runtime, context.self ?? "", [owner]);
  return { grants, items: short.filter(({ item }) => (grants.get(grantKey(owner, item)) ?? 0) > 0) };
}

const ended = (name: string): string => `what ${name} lent you has ended or is not recorded yet: nothing is taken from their chests`;

/**
 * Looks into `chests` in turn, adding to `places` those that hold an asked item, until what is short is seen or
 * {@link MAX_CHEST_STOPS} chests were looked into (`looked` counts them); the cut outcome when the step must end.
 */
async function lookInto({ context, loan, short }: Borrowing, chests: readonly StorageBlock[], seen: Seen): Promise<ActOutcome | null> {
  for (const chest of chests) {
    if (seen.looked >= MAX_CHEST_STOPS || covered(short, seen)) break;
    seen.looked += 1;
    const { x, y, z, blockName } = chest;
    const opened = await context.body.act("use_container", { operation: "inspect", x, y, z }, TAKE_WHY, { signal: context.signal });
    if (context.signal.aborted || opened.status === "cancelled") return opened;
    const contents = opened.status === "succeeded" ? seenContents(opened) : null;
    if (contents === null) {
      seen.notes.push(`could not look into the ${blockName} at ${placeText(chest)} of ${quotedName(loan.ask.owner)}'s: ${opened.error ?? opened.status}`);
      continue;
    }
    const items = short.map(({ item }) => ({ item, count: contents.filter((slot) => slot.item === item).reduce((sum, { count }) => sum + count, 0) })).filter(({ count }) => count > 0);
    if (items.length > 0) seen.places.push({ x, y, z, blockName, items });
  }
  return null;
}

/** What the looks of one loan have seen so far. */
interface Seen {
  readonly places: Parameters<typeof stockOfPlaces>[1][number][];
  readonly notes: string[];
  looked: number;
}

const covered = (short: readonly ItemCount[], { places }: Seen): boolean =>
  short.every(({ item, count }) => places.flatMap((place) => place.items).filter((held) => held.item === item).reduce((sum, held) => sum + held.count, 0) >= count);

/** The look for one player's loan: at each claim, a stop by the player or the end of the grant since the walk began ends it. */
async function borrow(borrowing: Borrowing, seen: Seen): Promise<ActOutcome | null> {
  const { context, loan } = borrowing;
  const { owner } = loan.ask;
  const name = quotedName(owner);
  if ((await allowed(borrowing)).items.length === 0) {
    seen.notes.push(ended(name));
    return null;
  }
  for await (const look of claimChests(context, owner, TAKE_WHY)) {
    if ("cut" in look) return look.cut;
    if ("note" in look) {
      seen.notes.push(look.note);
      continue;
    }
    const open = (await allowed(borrowing)).items;
    if (loan.stopped || open.length === 0) {
      seen.notes.push(loan.stopped ? `${name} took back what they lent you: nothing is taken from their chests` : ended(name));
      return null;
    }
    const cut = await lookInto({ ...borrowing, short: open }, look.chests, seen);
    if (cut !== null) return cut;
    if (covered(open, seen)) break;
  }
  if (seen.looked > 0 && seen.places.length === 0 && seen.notes.length === 0) seen.notes.push(`${name}'s chests hold no ${borrowing.short.map(({ item }) => item).join(" or ")} now`);
  return null;
}

/**
 * The stock of the chests of each player who lent in chat, so with no chest named: only for what `items` asks that the
 * loan still lends and the chests in range already known (`stock`) do not cover.
 */
export async function claimStock(context: SkillContext, loans: ReadonlyMap<string, ChestLoan>, items: readonly ItemCount[], stock: readonly HeldStock[], near: Position): Promise<ClaimStock> {
  const rows: HeldStock[] = [];
  const notes: string[] = [];
  for (const [owner, loan] of loans) {
    if (loan.ask.player !== true) continue;
    const have = (item: string) => [...stock, ...rows].filter((row) => row.item === item && row.distance <= CHEST_FETCH_RANGE).reduce((sum, row) => sum + row.count, 0);
    const lent = leftToTake(loan);
    const short = items.map(({ item, count }) => ({ item, count: Math.min(count - have(item), lent.find((entry) => entry.item === item)?.count ?? 0) })).filter(({ count }) => count > 0);
    if (short.length === 0) continue;
    const seen: Seen = { places: [], notes, looked: 0 };
    const cut = await borrow({ context, loan, short }, seen);
    if (cut !== null) return { rows, notes, cut };
    rows.push(...stockOfPlaces(owner, seen.places, items.map(({ item }) => item), near, (await grantsLeft(context.runtime, context.self ?? "", [owner]))));
  }
  return { rows, notes };
}
