// The lent-chest part of store_items (collaboration S2a D11): what another owner let the bot leave is put into that owner's chests, under the leave and its grant.
import type { Step } from "../actions.ts";
import { quotedName } from "#src/actions/chest-access/contract.ts";
import { grantKey, loanGrantsLeft, loansIn, transfersOf } from "../gathering/chest-stock.ts";
import { claimChests, closedLoan } from "../gathering/claim-chests.ts";
import { useLentChest } from "../gathering/lent-takes.ts";
import { CHEST_FETCH_RANGE, MAX_CHEST_STOPS } from "../gathering/limits.ts";
import { leftToTake, type ChestLoan } from "../relations/chest-board.ts";
import type { ItemCount } from "../relations/types.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { placeText } from "#src/world/place-text.js";
import type { ActOutcome } from "../body.ts";
import { distanceBetween } from "./positions.ts";
import { countGone, deposit, itemsToStore, ledgerOf, listItems, noteFailure, remainingOf, sparedEntries, type Ledger } from "./store-deposit.ts";

/** What went into other owners' chests under their put leaves: a clause for each chest, one for each not put into. */
interface LentPuts {
  readonly ledger: Ledger;
  readonly into: string[];
  readonly refused: string[];
  /** The chests it has gone to: {@link MAX_CHEST_STOPS} at most. */
  stops: number;
}

/**
 * Puts into the chests of the owners that said yes to a put what their grants still allow of what the step stores (spec
 * 2026-12-23-collab-s2a-chests D11), before anything goes home; goods an open trade owes stay. A refusal is said and the
 * next chest tried. "stopped" when the step was aborted; null with no leave open here: no query, no action.
 */
export async function putInLent(context: SkillContext, step: Extract<Step, { skill: "store_items" }>, before: BotSnapshot, why: string, retry?: string): Promise<LentPuts | "stopped" | null> {
  const { chestBoard: board, self } = context;
  const loans = board === undefined || self === undefined ? undefined : loansIn(board, self, before.dimension, "put");
  if (self === undefined || loans === undefined || loans.size === 0) return null;
  const grants = await loanGrantsLeft(context.runtime, self, loans, "put");
  const { target } = itemsToStore(step.items, before.inventory);
  const free = itemsToStore(sparedEntries(context.owed?.() ?? [], step.items, before.inventory).entries, before.inventory).target;
  const lent: LentPuts = { ledger: await ledgerOf(context, target, retry), into: [], refused: [], stops: 0 };
  for (const [owner, loan] of loans) {
    if (await putIntoChests(context, lent, loan, owner, { grants, free, from: before.position }, why) === "stopped") return "stopped";
    if (lent.ledger.interrupted) break;
  }
  return lent;
}

/**
 * Goes to the chest at `at` and deposits there what `wanted` still gives on arrival: the bag is read between the two, so
 * what the walk spent (blocks to bridge or pillar with) is not counted as put. `gone`: what the deposit moved; `whole`: all
 * it was sent with left the bag, however it ended (a window the server closed after).
 */
async function reachAndPut(context: SkillContext, ledger: Ledger, at: Position, wanted: () => readonly ItemCount[], why: string): Promise<{ outcome: ActOutcome; gone: readonly ItemCount[]; whole: boolean }> {
  context.heading?.({ x: at.x, z: at.z });
  try {
    const reached = await context.body.act("use_container", { operation: "inspect", x: at.x, y: at.y, z: at.z }, why, { signal: context.signal });
    ledger.inventory = (await context.runtime.status()).inventory;
    const items = wanted();
    if (context.signal.aborted || reached.status !== "succeeded" || items.length === 0) return { outcome: reached, gone: [], whole: false };
    const outcome = await deposit(context, at, items, why);
    const gone = await countGone(context, ledger);
    const whole = items.every(({ item, count }) => gone.some((left) => left.item === item && left.count >= count));
    return { outcome, gone, whole };
  } finally {
    context.heading?.(null);
  }
}

/** One owner's leave as a store goes through it. */
interface Leave {
  readonly loan: ChestLoan;
  /** How many of each item the leave and the grant rows still allow; lowered by each deposit. */
  readonly allows: Map<string, number>;
  /** What the step would still put under this leave: none once the owner took it back. */
  readonly wanted: () => ItemCount[];
  /** Where the store began. */
  readonly from: Position;
}

/**
 * {@link putInLent} for one owner's leave: no more than it and its grant allow, nor than is `free` to give, into the chests
 * the yes named, or, for a player, whose yes names none, those found in their claim.
 */
async function putIntoChests(context: SkillContext, lent: LentPuts, loan: ChestLoan, owner: string, { grants, free, from }: { grants: ReadonlyMap<string, number>; free: ReadonlyMap<string, number>; from: Position }, why: string): Promise<"stopped" | "went on" | "closed" | "all shut"> {
  const { ledger } = lent;
  const allows = new Map(leftToTake(loan).map(({ item, count }) => [item, Math.min(count, grants.get(grantKey(owner, item)) ?? 0)]));
  const spare = (): ItemCount[] => [...remainingOf(ledger)]
    .map(([item, left]) => ({ item, count: Math.min(left, (free.get(item) ?? 0) - (ledger.moved.get(item) ?? 0)) }))
    .filter(({ count }) => count > 0);
  // What the leave holds is read at each chest: its lender may lower it during the step.
  const held = (item: string): number => leftToTake(loan).find((entry) => entry.item === item)?.count ?? 0;
  const wanted = (): ItemCount[] => loan.stopped ? [] : spare().map(({ item, count }) => ({ item, count: Math.min(count, allows.get(item) ?? 0, held(item)) })).filter(({ count }) => count > 0);
  const leave: Leave = { loan, allows, wanted, from };
  if (loan.ask.player !== true) return putAtPlaces(context, lent, leave, loan.ask.answer?.lend === "yes" ? loan.ask.answer.places : [], why);
  // Nothing carried that the leave names: no walk to their claim.
  if (!spare().some(({ item }) => leftToTake(loan).some((entry) => entry.item === item))) return "went on";
  return putInClaim(context, lent, leave, why);
}

/**
 * Puts into the chests of a player's claim, one claim at a time (`claimChests`): no walk for a leave that holds no more.
 * A look through every claim of theirs that found no chest able to take more, each gone, full or none there, closes the leave.
 */
async function putInClaim(context: SkillContext, lent: LentPuts, leave: Leave, why: string): Promise<"stopped" | "went on"> {
  const { loan, wanted } = leave;
  if (wanted().length === 0) {
    const closed = await closedLoan(context, loan, wanted());
    if (closed !== null) lent.refused.push(closed);
    return "went on";
  }
  let looked = false;
  let mayTake = false;
  for await (const look of claimChests(context, loan.ask.owner, why)) {
    if ("cut" in look) {
      if (context.signal.aborted) return "stopped";
      noteFailure(lent.ledger, look.cut, "navigate");
      return "went on";
    }
    if ("note" in look) {
      lent.refused.push(look.note);
      looked ||= look.bare === true;
      mayTake ||= look.bare !== true;
      continue;
    }
    const end = await putAtPlaces(context, lent, leave, look.chests, why);
    if (end === "stopped") return "stopped";
    looked = true;
    mayTake ||= end !== "all shut";
    if (end === "closed" || lent.ledger.interrupted || wanted().length === 0) {
      // A claim not walked to may still take: it keeps the leave.
      mayTake ||= !look.last;
      break;
    }
  }
  if (looked && !mayTake) context.chestBoard?.closeLeave(loan);
  return "went on";
}

/**
 * Puts what the leave wants into `places`, nearest first, none past {@link CHEST_FETCH_RANGE}. A yes that named its chests
 * has {@link MAX_CHEST_STOPS} a step at most; the chests of a player's claim stand together, and each is tried, the leave
 * read again before each ("closed" when it holds no more, "all shut" when each was tried and can take nothing more).
 */
async function putAtPlaces(context: SkillContext, lent: LentPuts, { loan, allows, wanted, from }: Leave, places: readonly (Position & { readonly blockName: string })[], why: string): Promise<"stopped" | "went on" | "closed" | "all shut"> {
  const { ledger, into, refused } = lent;
  const player = loan.ask.player === true;
  let shutSeen = 0;
  for (const place of places.toSorted((a, b) => distanceBetween(a, from) - distanceBetween(b, from))) {
    if (!loan.stopped && wanted().length === 0) break;
    const closed = player ? await closedLoan(context, loan, leftToTake(loan)) : null;
    if (closed !== null) {
      refused.push(closed);
      return "closed";
    }
    if (wanted().length === 0 || (!player && lent.stops >= MAX_CHEST_STOPS)) break;
    const chest = `${quotedName(loan.ask.owner)}'s chest at ${placeText(place)}`;
    if (distanceBetween(place, from) > CHEST_FETCH_RANGE) {
      refused.push(`${chest} is more than ${CHEST_FETCH_RANGE} blocks off: not put there`);
      continue;
    }
    if (!player) lent.stops += 1;
    const { outcome, gone, whole, shut } = await useLentChest(context, loan, async () => {
      const put = await reachAndPut(context, ledger, place, wanted, why);
      return { ...put, chest: place, moved: put.gone, error: put.outcome.error, counted: transfersOf(put.outcome) };
    });
    if (shut === true) shutSeen += 1;
    for (const { item, count } of gone) allows.set(item, (allows.get(item) ?? 0) - count);
    if (gone.length > 0) into.push(`put ${listItems(new Map(gone.map(({ item, count }) => [item, count])))} in ${chest}`);
    if (context.signal.aborted) return "stopped";
    if (outcome.status === "succeeded") continue;
    noteFailure(ledger, outcome, "use_container");
    if (ledger.interrupted) break;
    refused.push(whole ? `${chest}: ${ledger.lastError}` : `could not put into ${chest}: ${ledger.lastError}`);
  }
  return shutSeen > 0 && shutSeen === places.length ? "all shut" : "went on";
}
