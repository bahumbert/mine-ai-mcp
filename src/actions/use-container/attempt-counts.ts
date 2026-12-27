// What a withdraw got, and what a granted deposit put, counted from the bot's own inventory across its attempts, and what each transfer of a batch moved.
import type { Bot } from "mineflayer";
import type { ContainerContent } from "../../bot-data/index.js";
import { useContainerOutcomes, type ContainerTransferResult, type RequestedContainerItem } from "./contract.js";
import type { ContainerOperationAttempt, OpenedContainer, WindowClose } from "./opened-container.js";
import { carriedOf, itemCount, settleGrant, type AttemptGrant, type GrantReservation, type SettledBatch } from "./grant-use.js";

/** One item of a batch as an attempt ran it. */
export interface TransferExecution extends RequestedContainerItem {
  readonly available: number;
  readonly attempt: ContainerOperationAttempt | { readonly kind: "not_attempted" };
}

/** What a request's ended attempts moved; a later attempt's result carries it. */
export interface AttemptCounts {
  /** What a withdraw got by item (inventory gain), each attempt counted from its own start to its own end. */
  readonly moved: Map<string, number>;
  /** One sentence per item an attempt got beyond its grant. */
  readonly overGrant: string[];
  closedByServer: boolean;
  unanswered: boolean;
  /** Set once the server did not resend the inventory after a close: no count is stated and no later attempt takes anything. */
  unknown: string | null;
}

export function newAttemptCounts(): AttemptCounts {
  return { moved: new Map(), overGrant: [], closedByServer: false, unanswered: false, unknown: null };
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
  readonly grant: AttemptGrant | null;
  readonly reservation: GrantReservation | null;
  readonly before: readonly ContainerContent[];
  readonly after: readonly ContainerContent[] | undefined;
  readonly execution: SettledBatch | undefined;
  readonly aborted: boolean;
}

/** The gain of each requested item, and of a stack that was in hand at a close, since the attempt's start. */
function gainsSince(bot: Bot, carriedAtStart: ReadonlyMap<string, number>, items: readonly RequestedContainerItem[], heldAtClose: string | null) {
  const names = new Set(items.map(({ itemName }) => itemName));
  if (heldAtClose !== null) names.add(heldAtClose);
  return new Map([...names].map((name) => [name, Math.max(0, carriedOf(bot, name) - (carriedAtStart.get(name) ?? 0))]));
}

/** The loss of each requested item since the attempt's start: what a deposit took out of the bot's inventory. */
function lossesSince(bot: Bot, carriedAtStart: ReadonlyMap<string, number>, items: readonly RequestedContainerItem[]) {
  return new Map(items.map(({ itemName }) => [itemName, Math.max(0, (carriedAtStart.get(itemName) ?? 0) - carriedOf(bot, itemName))]));
}

/** Why the bot holds more than its grant, by how its window ended. */
function overGrantReason({ closedByServer, heldAtClose }: WindowClose): string {
  const reasons = useContainerOutcomes.overGrantBecause;
  if (heldAtClose === null) return reasons.inventoryGain;
  return closedByServer ? reasons.serverClosedWithStack : reasons.noRoomToPutBack;
}

/**
 * Close and resync the window when it needs it, count what the attempt moved from or into the inventory, settle its
 * grant on that count and keep both in `counts`. A put's grant is settled on the inventory loss, and that loss is returned:
 * a put adds nothing to `counts` (its result is read from the window, `depositedCounts`), but an unknown count or an
 * unanswered click still reaches `counts`, as a failed result or the unconfirmed sentence. Returns each item's gain (a put's loss).
 */
export async function recordAttemptCounts(bot: Bot, counts: AttemptCounts, end: AttemptEnd): Promise<ReadonlyMap<string, number>> {
  const closing = await end.container.syncAfterClose();
  const open = end.container.isCurrent();
  // A window still open holds the client's own count; a closed one not resent holds none.
  const unknown = !closing.synced && !open;
  const put = end.grant?.kind === "put";
  const moved = unknown
    ? new Map<string, number>()
    : put
      ? lossesSince(bot, end.carriedAtStart, end.items)
      : gainsSince(bot, end.carriedAtStart, end.items, open ? null : closing.heldAtClose);
  const over =
    end.grant !== null && end.reservation !== null
      ? await settleGrant(bot, end.grant, end.reservation, {
          ...end,
          moved,
          afterClose: !open,
          unconfirmed: !closing.synced,
          unanswered: end.container.clickUnanswered,
        })
      : [];
  if (unknown) {
    counts.unknown = useContainerOutcomes.countUnknown(closing.closedByServer);
    return moved;
  }
  if (put) {
    counts.unanswered ||= !closing.synced || end.container.clickUnanswered;
    return moved;
  }
  for (const [name, gain] of moved) counts.moved.set(name, (counts.moved.get(name) ?? 0) + gain);
  counts.closedByServer ||= closing.closedByServer;
  counts.unanswered ||= !closing.synced;
  const why = overGrantReason(closing);
  counts.overGrant.push(...over.map(({ itemName, taken, allowed }) => useContainerOutcomes.overGrant(taken, itemName, allowed, end.grant!.owner, why)));
  return moved;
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
 * What the result says about how the attempts ended; empty for a withdraw that ended as asked. `listsOpening`: the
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

/** A later attempt's refusal, with what the attempts before it got. */
export function withEarlierMoves(counts: AttemptCounts, refusal: string): string {
  const already = movedSomething(counts) ? [useContainerOutcomes.alreadyGot(movedList(counts))] : [];
  return refusalThen(refusal, [...already, ...attemptSentences(counts, false)]);
}

/**
 * How much of each requested item earlier attempts already moved: the smaller of what the inventory changed and what
 * the container changed since the request first opened it. Eaten food (inventory down, chest unchanged) and picked-up
 * items (inventory up, chest unchanged) credit nothing; another bot using the chest at the same time is capped by the
 * inventory change (review 2026-10-19). Two entries naming one item share the moved amount in order.
 */
export function movedByEarlierAttempts(
  bot: Bot,
  progress: { readonly carriedBefore: ReadonlyMap<string, number>; readonly contentsAtFirstOpening: readonly ContainerContent[] | null },
  operation: "deposit" | "withdraw",
  items: readonly RequestedContainerItem[],
  containerNow: readonly ContainerContent[],
): number[] {
  const credited = new Map<string, number>();
  const containerAtFirstOpening = progress.contentsAtFirstOpening ?? containerNow;
  return items.map(({ itemName, count }) => {
    const inventoryChange = carriedOf(bot, itemName) - (progress.carriedBefore.get(itemName) ?? 0);
    const containerChange = itemCount(containerNow, itemName) - itemCount(containerAtFirstOpening, itemName);
    const moved =
      operation === "deposit" ? Math.min(-inventoryChange, containerChange) : Math.min(inventoryChange, -containerChange);
    const mine = Math.min(count, Math.max(0, moved - (credited.get(itemName) ?? 0)));
    credited.set(itemName, (credited.get(itemName) ?? 0) + mine);
    return mine;
  });
}

/** What each deposit moved in all: earlier attempts' share plus what this attempt's window shows the chest gained. */
export function depositedCounts(
  executions: readonly TransferExecution[],
  before: readonly ContainerContent[],
  after: readonly ContainerContent[],
  alreadyMoved: readonly number[],
): number[] {
  return executions.map(({ itemName }, index) => alreadyMoved[index]! + Math.max(0, itemCount(after, itemName) - itemCount(before, itemName)));
}

/** What each transfer moved in all: the count by item, shared in order between entries naming one item, the last taking the rest. */
export function countsByTransfer(executions: readonly TransferExecution[], moved: ReadonlyMap<string, number>): number[] {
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
