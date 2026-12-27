// What a withdraw got and what a deposit put, counted from the bot's own side across its attempts, and what each transfer of a batch moved.
import type { Bot } from "mineflayer";
import type { ContainerContent } from "../../bot-data/index.js";
import { useContainerOutcomes, type ContainerTransferResult, type RequestedContainerItem } from "./contract.js";
import type { ContainerOperationAttempt, OpenedContainer, WindowClose } from "./opened-container.js";
import { carriedOf, itemCount, settleGrant, type AttemptGrant, type GrantReservation, type OverGrant } from "./grant-use.js";
import type { PutTally } from "./put-tally.js";

/** One item of a batch as an attempt ran it. */
export interface TransferExecution extends RequestedContainerItem {
  readonly available: number;
  readonly attempt: ContainerOperationAttempt | { readonly kind: "not_attempted" };
}

/** What a request's ended attempts moved; a later attempt's result carries it. */
export interface AttemptCounts {
  /** Which way the request moves items: the sentences say "got" or "put in". */
  readonly operation: "deposit" | "withdraw";
  /**
   * By item, each attempt counted from its own start to its own end: what a withdraw got (inventory gain), what a deposit
   * took out of the bag (`put-tally.ts`).
   */
  readonly moved: Map<string, number>;
  /** One sentence per item an attempt moved beyond its grant. */
  readonly overGrant: string[];
  closedByServer: boolean;
  unanswered: boolean;
  /** Set once the server did not resend the inventory after a close: no count is stated and no later attempt moves anything. */
  unknown: string | null;
}

export function newAttemptCounts(operation: AttemptCounts["operation"]): AttemptCounts {
  return { operation, moved: new Map(), overGrant: [], closedByServer: false, unanswered: false, unknown: null };
}

/** How many of each item the bot carries now, read from the open window's player slots when one is open. */
export function carriedCounts(bot: Bot): Map<string, number> {
  const window = bot.currentWindow;
  const stacks = window ? window.slots.slice(window.inventoryStart, window.inventoryEnd) : bot.inventory.items();
  const names = new Set(stacks.flatMap((stack) => (stack ? [stack.name] : [])));
  return new Map([...names].map((name) => [name, carriedOf(bot, name)]));
}

/** One attempt as it ends, however it ends. */
export interface AttemptEnd {
  readonly container: OpenedContainer;
  readonly items: readonly RequestedContainerItem[];
  readonly carriedAtStart: ReadonlyMap<string, number>;
  /** A deposit's count from the attempt's start; null for a withdraw, which counts its gain since `carriedAtStart`. */
  readonly putTally: PutTally | null;
  readonly grant: AttemptGrant | null;
  readonly reservation: GrantReservation | null;
  readonly before: readonly ContainerContent[];
  readonly after: readonly ContainerContent[] | undefined;
  readonly execution: { readonly items: readonly TransferExecution[] } | undefined;
  readonly aborted: boolean;
}

/** The gain of each requested item, and of a stack that was in hand at a close, since the attempt's start. */
function gainsSince(bot: Bot, carriedAtStart: ReadonlyMap<string, number>, items: readonly RequestedContainerItem[], heldAtClose: string | null) {
  const names = new Set(items.map(({ itemName }) => itemName));
  if (heldAtClose !== null) names.add(heldAtClose);
  return new Map([...names].map((name) => [name, Math.max(0, carriedOf(bot, name) - (carriedAtStart.get(name) ?? 0))]));
}

/**
 * A deposit's count by item: the bag's (`put-tally.ts`), or what its stacks saw reach the chest where that is more (a
 * partial pick-up hides part of the bag's drop). A window the server closed shows only predictions: the bag's alone then.
 */
function putMoved(tally: PutTally, execution: AttemptEnd["execution"], closedByServer: boolean): ReadonlyMap<string, number> {
  const seen = new Map<string, number>();
  for (const { itemName, attempt } of closedByServer ? [] : (execution?.items ?? [])) {
    if (attempt.kind !== "not_attempted") seen.set(itemName, (seen.get(itemName) ?? 0) + (attempt.seenInChest ?? 0));
  }
  return new Map([...tally.moved()].map(([name, count]) => [name, Math.max(count, seen.get(name) ?? 0)]));
}

/** Why the bot holds more than its take grant, by how its window ended. */
function overGrantReason({ closedByServer, heldAtClose }: WindowClose): string {
  const reasons = useContainerOutcomes.overGrantBecause;
  if (heldAtClose === null) return reasons.inventoryGain;
  return closedByServer ? reasons.serverClosedWithStack : reasons.noRoomToPutBack;
}

/** The sentence for each item the attempt moved beyond its grant: taken (a withdraw) or put in (a deposit). */
function overGrantSentences(counts: AttemptCounts, grant: AttemptGrant, over: readonly OverGrant[], closing: WindowClose): string[] {
  return over.map(({ itemName, taken, allowed }) =>
    counts.operation === "deposit"
      ? useContainerOutcomes.overPut(taken, itemName, allowed, grant.owner)
      : useContainerOutcomes.overGrant(taken, itemName, allowed, grant.owner, overGrantReason(closing)),
  );
}

/**
 * Close and resync the window when it needs it, count what the attempt moved on the bot's side, settle its grant on that
 * count and keep it in `counts`.
 */
export async function recordAttemptCounts(bot: Bot, counts: AttemptCounts, end: AttemptEnd): Promise<void> {
  const closing = await end.container.syncAfterClose();
  const open = end.container.isCurrent();
  // A window still open holds the client's own count; a closed one not resent holds none.
  const unknown = !closing.synced && !open;
  const moved = unknown
    ? new Map<string, number>()
    : end.putTally
      ? putMoved(end.putTally, end.execution, closing.closedByServer)
      : gainsSince(bot, end.carriedAtStart, end.items, open ? null : closing.heldAtClose);
  const over =
    end.grant !== null && end.reservation !== null
      ? await settleGrant(bot, end.grant, end.reservation, { ...end, moved, afterClose: !open, unconfirmed: !closing.synced })
      : [];
  if (unknown) {
    counts.unknown = useContainerOutcomes.countUnknown(closing.closedByServer, counts.operation);
    return;
  }
  for (const [name, count] of moved) counts.moved.set(name, (counts.moved.get(name) ?? 0) + count);
  // Only a withdraw says the window closed: its sentence is about what the bot got.
  counts.closedByServer ||= counts.operation === "withdraw" && closing.closedByServer;
  counts.unanswered ||= !closing.synced;
  if (end.grant !== null) counts.overGrant.push(...overGrantSentences(counts, end.grant, over, closing));
}

/** Whether the attempts moved anything at all. */
export function movedSomething(counts: AttemptCounts): boolean {
  return [...counts.moved.values()].some((count) => count > 0);
}

/** "64 bread, 3 torch", or "nothing". */
function movedList(counts: AttemptCounts): string {
  const items = [...counts.moved].filter(([, count]) => count > 0).map(([name, count]) => `${count} ${name}`);
  return items.length > 0 ? items.join(", ") : "nothing";
}

/**
 * What the result says about how the attempts ended; empty for a request that ended as asked. `listsOpening`: the
 * result's contents are the ones read before the window closed.
 */
export function attemptSentences(counts: AttemptCounts, listsOpening: boolean): string[] {
  return [
    ...(counts.closedByServer ? [useContainerOutcomes.windowClosed(movedList(counts), listsOpening)] : []),
    ...counts.overGrant,
    ...(counts.unanswered ? [useContainerOutcomes.unansweredClick] : []),
  ];
}

/** `refusal`, then `sentences`; a refusal that ends without a full stop gets one before them. */
export function refusalThen(refusal: string, sentences: readonly string[]): string {
  if (sentences.length === 0) return refusal;
  return [/[.!?]$/.test(refusal) ? refusal : `${refusal}.`, ...sentences].join(" ");
}

/** A later attempt's refusal, with what the attempts before it moved. */
export function withEarlierMoves(counts: AttemptCounts, refusal: string): string {
  const already = movedSomething(counts) ? [useContainerOutcomes.alreadyMoved(counts.operation, movedList(counts))] : [];
  return refusalThen(refusal, [...already, ...attemptSentences(counts, false)]);
}

/**
 * How much of each requested item earlier attempts already moved, at most the count asked. A deposit: its own count of
 * each attempt. A withdraw: the smaller of what the inventory changed and what the container changed since the request
 * first opened it, so picked-up items (inventory up, chest unchanged) credit nothing and another bot using the chest at
 * the same time is capped by the inventory change (review 2026-10-19); entries naming one item share it in order.
 */
export function movedByEarlierAttempts(
  bot: Bot,
  progress: {
    readonly carriedBefore: ReadonlyMap<string, number>;
    readonly contentsAtFirstOpening: readonly ContainerContent[] | null;
    readonly counts: AttemptCounts;
  },
  items: readonly RequestedContainerItem[],
  containerNow: readonly ContainerContent[],
): number[] {
  if (progress.counts.operation === "deposit") {
    return countsByTransfer(items, progress.counts.moved).map((moved, index) => Math.min(items[index]!.count, moved));
  }
  const credited = new Map<string, number>();
  const containerAtFirstOpening = progress.contentsAtFirstOpening ?? containerNow;
  return items.map(({ itemName, count }) => {
    const inventoryChange = carriedOf(bot, itemName) - (progress.carriedBefore.get(itemName) ?? 0);
    const containerChange = itemCount(containerNow, itemName) - itemCount(containerAtFirstOpening, itemName);
    const moved = Math.min(inventoryChange, -containerChange);
    const mine = Math.min(count, Math.max(0, moved - (credited.get(itemName) ?? 0)));
    credited.set(itemName, (credited.get(itemName) ?? 0) + mine);
    return mine;
  });
}

/** What each transfer moved in all: the count by item, shared in order between entries naming one item, the last taking the rest. */
export function countsByTransfer(executions: readonly RequestedContainerItem[], moved: ReadonlyMap<string, number>): number[] {
  const left = new Map(moved);
  return executions.map(({ itemName, count }, index) => {
    const rest = left.get(itemName) ?? 0;
    const namedAgain = executions.slice(index + 1).some((later) => later.itemName === itemName);
    const share = namedAgain ? Math.min(count, rest) : rest;
    left.set(itemName, rest - share);
    return share;
  });
}

/** Each item's status from what moved in all; a withdraw that got more than asked is met. */
export function settleTransfers(
  operation: "deposit" | "withdraw",
  executions: readonly TransferExecution[],
  moved: readonly number[],
  wornSlotOf: (item: string) => string | null,
): ContainerTransferResult[] {
  return executions.map((execution, index) => {
    const transferred = moved[index]!;
    const item = execution.itemName;
    const requested = execution.count;
    const met = operation === "withdraw" ? transferred >= requested : transferred === requested;
    if (met) return { status: "succeeded", item, requested, transferred };

    // A deposit that found none carried: a worn piece is the reason, not a shortage (the bot keeps what it wears).
    const worn = operation === "deposit" && execution.available === 0 ? wornSlotOf(item) : null;
    const error =
      execution.attempt.kind === "failed"
        ? useContainerOutcomes.transferFailed(operation, execution.attempt.cause)
        : worn
          ? useContainerOutcomes.itemWorn(item, worn)
          : execution.available < requested
            ? useContainerOutcomes.unavailable(operation, item, execution.available, requested)
            : useContainerOutcomes.transferIncomplete(operation, transferred, requested);
    return transferred > 0
      ? { status: "partial", item, requested, transferred, error }
      : { status: "failed", item, requested, transferred: 0, error };
  });
}
