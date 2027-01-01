// The chests of a player's claim, for a leave that names none (spec 2026-12-23-collab-s2a-chests D10): the bot walks to each
// claim of the player, reads the containers standing there and keeps those the chest rule gives that player.
import { quotedName } from "#src/actions/chest-access/contract.ts";
import { chestOwnerOf } from "#src/world/chest-owner.js";
import { placeText } from "#src/world/place-text.js";
import { plotBox, sameOwner } from "#src/world/plots.js";
import { plotBoxesIn, readChestFacts, storageBlocks, type ChestFacts, type StorageBlock } from "../chest-facts.ts";
import type { ActOutcome } from "../body.ts";
import { leftToTake, opOf, type ChestLoan, type ChestOp } from "../relations/chest-board.ts";
import type { BotSnapshot, ItemCount, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { findPlayer, GO_TO_RANGE, navigateInput } from "../skills/positions.ts";
import { houseClaims } from "../village/land.ts";
import { asBack, grantKey, loanGrantsLeft, lookAnswer, neededOf, stockOfPlaces, type HeldStock } from "./chest-stock.ts";
import { stalledRequest } from "./gather-action.ts";
import { CHEST_FETCH_RANGE } from "./limits.ts";

type Claim = ChestFacts["boxes"][number];

/**
 * One thing a look for a player's chests comes to: the chests found at one claim, why one gives none (in words for the
 * result), or the walk that was cut (an abort, or a reflex or an event took the body), after which nothing more is done.
 */
export type ClaimLook =
  // `last`: no claim of theirs is left to walk to after this one.
  | { readonly chests: readonly StorageBlock[]; readonly last: boolean }
  // `bare`: the claim was loaded and looked through, and holds no chest of theirs.
  // `held`: the walk there spent a hold (`stalledRequest`); a fetch ends with it, the same order would meet it again.
  | { readonly note: string; readonly bare?: true; readonly held?: ActOutcome }
  | { readonly cut: ActOutcome };

const gone = (name: string): string => `${name} is not in the game: their chests are left alone; try again when they are back`;
/** The next step where their chests give nothing. */
const WITHOUT = "do without their chests";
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

/** Why one claim, looked through, shows no chest of theirs: said only when no claim has one. */
interface NoChest {
  readonly note: string;
  readonly bare: true;
}

/** What one claim the bot walked to shows. */
type AtClaim = { readonly chests: readonly StorageBlock[] } | { readonly note: string } | { readonly none: NoChest };

/** The containers of one claim's area that are `owner`'s, nearest first, judged by the claims as they are now that the bot is there. */
async function chestsAt(context: SkillContext, owner: string, claim: Claim): Promise<AtClaim> {
  const name = quotedName(owner);
  const at = placeOf(claim);
  const now = await context.runtime.status();
  if (findPlayer(now, owner) === undefined) return { note: gone(name) };
  const known = await claimsOf(context, owner, now.dimension);
  if (known === null) return { note: unread(name) };
  const where = `${name}'s claim at ${placeText(at)}`;
  if (!known.theirs.some((other) => flatDistance(placeOf(other), at) === 0)) return { note: `${where} is gone: what stood there is not theirs to lend now; ${WITHOUT}` };
  const { min, max } = areaOf(claim);
  const { containers, unloaded } = await storageBlocks(context.runtime, min, max);
  const plots = plotBoxesIn(await context.runtime.protectedRegions().catch(() => []), now.dimension);
  const theirs = containers.filter((cell) => {
    const judged = chestOwnerOf(known.facts.boxes, [cell], [], known.facts.placed.has(`${cell.x},${cell.y},${cell.z}`), plots);
    return judged !== null && sameOwner(judged, owner);
  });
  if (theirs.length > 0) return { chests: theirs.toSorted((a, b) => flatDistance(a, now.position) - flatDistance(b, now.position)) };
  // Not loaded is not "no chest": this claim was not looked through, so it is said whatever the others show.
  if (unloaded) return { note: `${where} is not loaded: go_to it, then try again` };
  return { none: { note: `you found no chest of ${name}'s at their claim at ${placeText(at)}; ${WITHOUT}`, bare: true } };
}

/** The player's claims to walk to from `start`, nearest first, or why there is none. */
async function claimsToVisit(context: SkillContext, owner: string, start: BotSnapshot): Promise<readonly Claim[] | string> {
  const name = quotedName(owner);
  if (findPlayer(start, owner) === undefined) return gone(name);
  const known = await claimsOf(context, owner, start.dimension);
  if (known === null) return unread(name);
  if (known.theirs.length === 0) return `you know no claim of ${name} here: their chests cannot be found; ${WITHOUT}`;
  return known.theirs.toSorted((a, b) => flatDistance(placeOf(a), start.position) - flatDistance(placeOf(b), start.position));
}

/**
 * The chests of the player `owner`, claim by claim, nearest first: the bot walks to each claim, then reads which containers
 * there are theirs. A claim with no chest is said only when no claim had one. The caller stops asking once it has enough.
 */
export async function* claimChests(context: SkillContext, owner: string, why: string): AsyncGenerator<ClaimLook> {
  const start = await context.runtime.status();
  const claims = await claimsToVisit(context, owner, start);
  if (typeof claims === "string") return yield { note: claims };
  const empty: NoChest[] = [];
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
      yield { note: `could not walk to ${where}: ${walk.error ?? walk.status}; go_to it, then try again`, ...(stalledRequest(walk.error ?? undefined) && { held: walk }) };
      continue;
    }
    const look = await chestsAt(context, owner, claim);
    if ("none" in look) empty.push(look.none);
    else if ("chests" in look) {
      found = true;
      yield { chests: look.chests, last: claim === claims.at(-1) };
    } else yield look;
  }
  if (!found) yield* empty;
}

/** What is said of a leave that no longer holds, by what it lets the bot do. */
const CLOSED: Readonly<Record<ChestOp, { readonly stopped: (name: string) => string; readonly ended: (name: string) => string }>> = {
  take: {
    stopped: (name) => `${name} took back what they lent you: nothing more is taken from their chests; ask_chest asks again`,
    ended: (name) => `what ${name} lent you has ended or is not recorded yet: nothing more is taken from their chests; send get_items again shortly, or ask_chest again`,
  },
  put: {
    stopped: (name) => `${name} took back their leave: nothing more is put there; ask_chest asks again`,
    ended: (name) => `what ${name} let you put in their chests has ended or is not recorded yet: nothing more is put there; send the same store_items step again shortly, or ask_chest again`,
  },
};

/**
 * Why nothing (more) may be done in a player's chests now, read at this moment: they left the game, took it back, or no
 * grant row allows any of `items`; null while the leave holds.
 */
export async function closedLoan(context: SkillContext, loan: ChestLoan, items: readonly ItemCount[]): Promise<string | null> {
  const { owner } = loan.ask;
  const name = quotedName(owner);
  if (findPlayer(await context.runtime.status(), owner) === undefined) return gone(name);
  const op = opOf(loan.ask);
  if (loan.stopped) return CLOSED[op].stopped(name);
  const grants = await loanGrantsLeft(context.runtime, context.self ?? "", new Map([[owner, loan]]), op);
  return items.some(({ item }) => (grants.get(grantKey(owner, item)) ?? 0) > 0) ? null : CLOSED[op].ended(name);
}

const sayOnce = (notes: string[], note: string): void => void (notes.includes(note) || notes.push(note));

/**
 * The rows of `rows` whose lender still lends, read before each stop: a lender's stop ends its rows at once, and a player
 * who left or whose grant ended gives no more of what is `short`; `notes` says why.
 */
export async function stillLent(context: SkillContext, loans: ReadonlyMap<string, ChestLoan>, rows: readonly HeldStock[], short: readonly ItemCount[], notes: string[]): Promise<readonly HeldStock[]> {
  const shut = new Set<string>();
  for (const [owner, loan] of loans) {
    const theirs = rows.filter((row) => row.owner === owner);
    const due = leftToTake(loan).filter(({ item }) => theirs.some((row) => row.item === item) && short.some((need) => need.item === item));
    const why = loan.ask.player === true && due.length > 0 ? await closedLoan(context, loan, due) : null;
    if (why !== null) sayOnce(notes, why);
    if (why !== null || loan.stopped) shut.add(owner);
  }
  return rows.filter((row) => row.owner === undefined || !shut.has(row.owner));
}

/** What a look for a player's lent goods came to: the stock rows of their chests, what to say, and the cut that ends the step. */
export interface ClaimStock {
  readonly rows: readonly HeldStock[];
  /** What to say of the lenders' chests; {@link stillLent} adds to it during the stops. */
  readonly notes: string[];
  readonly cut?: ActOutcome;
}

/** One player's loan being looked for: what the fetch is short of that it lends. */
interface Borrowing {
  readonly context: SkillContext;
  readonly loan: ChestLoan;
  readonly short: readonly ItemCount[];
}

const TAKE_WHY = "Look into the chests of the player who lent me from them.";

/** The slots of one chest block: an answer with more is a double chest, whose two halves each answer the whole of it. */
const ONE_CHEST_SLOTS = 27;

/** What the looks of one loan have seen so far. */
interface Seen {
  readonly places: Parameters<typeof stockOfPlaces>[1][number][];
  /** The double chests opened, each with all it answered: its other half answers the same beside it. */
  readonly doubles: (StorageBlock & { readonly whole: string })[];
  readonly notes: string[];
  looked: number;
}

/** Whether `chest` is the other half of a double chest already opened: a block of the same kind beside it that answered the same. */
function otherHalf(seen: Seen, chest: StorageBlock, whole: string): boolean {
  return seen.doubles.some((other) => other.blockName === chest.blockName && other.y === chest.y && Math.abs(other.x - chest.x) + Math.abs(other.z - chest.z) === 1 && other.whole === whole);
}

/** Adds what one opened chest holds of `short` to `seen`, a double chest once. */
function keepSeen(short: readonly ItemCount[], seen: Seen, chest: StorageBlock, { contents, slotCount }: NonNullable<ReturnType<typeof lookAnswer>>): void {
  if (slotCount > ONE_CHEST_SLOTS) {
    const whole = JSON.stringify(contents);
    if (otherHalf(seen, chest, whole)) return;
    seen.doubles.push({ ...chest, whole });
  }
  const items = short.map(({ item }) => ({ item, count: contents.filter((slot) => slot.item === item).reduce((sum, { count }) => sum + count, 0) })).filter(({ count }) => count > 0);
  if (items.length > 0) seen.places.push({ ...chest, items });
}

/**
 * Looks into `chests` in turn until what is short is seen (`looked` counts them), the leave read again before each. The cut
 * outcome when the step must end; "closed" when the leave no longer holds.
 */
async function lookInto({ context, loan, short }: Borrowing, chests: readonly StorageBlock[], seen: Seen): Promise<ActOutcome | "closed" | null> {
  for (const chest of chests) {
    if (covered(short, seen)) break;
    const why = await closedLoan(context, loan, short);
    if (why !== null) {
      sayOnce(seen.notes, why);
      return "closed";
    }
    seen.looked += 1;
    const { x, y, z, blockName } = chest;
    const opened = await context.body.act("use_container", { operation: "inspect", x, y, z }, TAKE_WHY, { signal: context.signal });
    if (context.signal.aborted || opened.status === "cancelled" || stalledRequest(opened.error ?? undefined)) return opened;
    const answer = opened.status === "succeeded" ? lookAnswer(opened) : null;
    if (answer === null) seen.notes.push(`could not look into the ${blockName} at ${placeText(chest)} of ${quotedName(loan.ask.owner)}'s: ${opened.error ?? opened.status}; try it again later`);
    else keepSeen(short, seen, chest, answer);
  }
  return null;
}

const covered = (short: readonly ItemCount[], { places }: Seen): boolean =>
  short.every(({ item, count }) => places.flatMap((place) => place.items).filter((held) => held.item === item).reduce((sum, held) => sum + held.count, 0) >= count);

/** The look for one player's loan: no walk for a leave that already holds no more, and none further once what is short is seen. */
async function borrow(borrowing: Borrowing, seen: Seen): Promise<ActOutcome | null> {
  const { context, loan, short } = borrowing;
  const { owner } = loan.ask;
  const closed = await closedLoan(context, loan, short);
  if (closed !== null) {
    sayOnce(seen.notes, closed);
    return null;
  }
  const said = seen.notes.length;
  for await (const look of claimChests(context, owner, TAKE_WHY)) {
    if ("cut" in look) return look.cut;
    if ("note" in look) {
      if (look.held !== undefined) return look.held;
      seen.notes.push(look.note);
      continue;
    }
    const cut = await lookInto(borrowing, look.chests, seen);
    if (cut === "closed") return null;
    if (cut !== null) return cut;
    if (covered(short, seen)) break;
  }
  if (seen.looked > 0 && seen.places.length === 0 && seen.notes.length === said) seen.notes.push(`${quotedName(owner)}'s chests hold no ${short.map(({ item }) => item).join(" or ")} now; ${WITHOUT}`);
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
    // Goods asked back are looked for whatever its own chests hold: they are what the ask was for.
    const have = (item: string) => loan.ask.back === true ? 0 : [...stock, ...rows].filter((row) => row.item === item && row.distance <= CHEST_FETCH_RANGE).reduce((sum, row) => sum + row.count, 0);
    const lent = leftToTake(loan);
    const short = [...neededOf(items)].map(([item, count]) => ({ item, count: Math.min(count - have(item), lent.find((entry) => entry.item === item)?.count ?? 0) })).filter(({ count }) => count > 0);
    if (short.length === 0) continue;
    const seen: Seen = { places: [], doubles: [], notes, looked: 0 };
    const cut = await borrow({ context, loan, short }, seen);
    if (cut !== null) return { rows, notes, cut };
    rows.push(...asBack(loan, stockOfPlaces(owner, seen.places, items.map(({ item }) => item), near, (await loanGrantsLeft(context.runtime, context.self ?? "", new Map([[owner, loan]]))))));
  }
  return { rows, notes };
}
