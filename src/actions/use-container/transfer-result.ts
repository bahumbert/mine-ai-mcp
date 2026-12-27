// The result of a deposit or withdraw: what each transfer moved and how the request ended.
import type { Bot } from "mineflayer";
import { wornSlot } from "../worn-slot.js";
import {
  attemptSentences,
  countsByTransfer,
  depositedCounts,
  movedSomething,
  refusalThen,
  settleTransfers,
  type AttemptCounts,
  type TransferExecution,
} from "./attempt-counts.js";
import {
  useContainerOutcomes,
  type ContainerTarget,
  type ContainerTransferResult,
  type ContainerUseEvidence,
  type UseContainerRequest,
  type UseContainerResult,
} from "./contract.js";
import { carriedOf, itemCount, type AttemptGrant } from "./grant-use.js";
import type { ContainerLayoutAttempt } from "./opened-container.js";

export type TransferRequest = Extract<UseContainerRequest, { readonly operation: "deposit" | "withdraw" }>;
type TransferTarget = Extract<ContainerTarget, { readonly operation: "deposit" | "withdraw" }>;
/** What was read of the open container at one moment. */
export type ContainerObservation = Pick<ContainerUseEvidence, "blockName" | "slotCount" | "contents" | "observedAt">;

/** How one attempt ran its items, and the compaction after them. */
export interface TransferBatchExecution {
  readonly items: readonly TransferExecution[];
  readonly compaction: ContainerLayoutAttempt | { readonly kind: "not_attempted" };
}

/** A reflex split an earlier attempt that did move items, and the grant now refuses the rest: report what moved. */
export function refusedRemainder(
  bot: Bot,
  target: TransferTarget,
  request: TransferRequest,
  counts: AttemptCounts,
  before: ContainerObservation,
  refusal: string,
  alreadyMoved: readonly number[],
): UseContainerResult {
  const notAttempted = request.items.map((item) => ({
    ...item,
    available: request.operation === "deposit" ? carriedOf(bot, item.itemName) : itemCount(before.contents, item.itemName),
    attempt: { kind: "not_attempted" as const },
  }));
  const moved = request.operation === "withdraw" ? countsByTransfer(notAttempted, counts.moved) : alreadyMoved;
  const transfers = settleTransfers(request.operation, notAttempted, moved, (item) => wornSlot(bot, item));
  const error = refusalThen(refusal, attemptSentences(counts, true));
  return { status: "partial", error, container: { ...target, ...before, transfers } };
}

/** The status of a finished batch: its own error first, then what the counts say about how its attempts ended. */
function transferOutcome(
  target: TransferTarget,
  containerEvidence: ContainerUseEvidence,
  transfers: readonly ContainerTransferResult[],
  compaction: TransferBatchExecution["compaction"],
  counts: AttemptCounts,
  listsOpening: boolean,
): UseContainerResult {
  const batchError =
    compaction.kind === "failed"
      ? useContainerOutcomes.compactionFailed(compaction.cause)
      : transfers.every(({ status }) => status === "succeeded")
        ? null
        : useContainerOutcomes.batchIncomplete(transfers);
  const errors = [...(batchError === null ? [] : [batchError]), ...attemptSentences(counts, listsOpening)];
  if (errors.length === 0) return { status: "succeeded", container: containerEvidence };
  const error = errors.join(" ");
  return transfers.some(({ transferred }) => transferred > 0) || movedSomething(counts)
    ? { status: "partial", error, container: containerEvidence }
    : { status: "failed", error, target, container: containerEvidence };
}

/** What a finished attempt left for its result. */
export interface FinishedAttempt {
  readonly execution: TransferBatchExecution;
  readonly before: ContainerObservation;
  /** The opening's read (`before`) when the server closed this attempt's window. */
  readonly after: ContainerObservation;
  readonly grant: AttemptGrant | null;
  readonly counts: AttemptCounts;
  readonly alreadyMoved: readonly number[];
  readonly attemptMoved: ReadonlyMap<string, number>;
}

/** The result of an attempt that ran to its end, judged by what the whole request moved. */
export function finishedTransfer(bot: Bot, target: TransferTarget, request: TransferRequest, finished: FinishedAttempt): UseContainerResult {
  const { execution, before, after, grant, counts, alreadyMoved, attemptMoved } = finished;
  // A granted put counts what left the bag, as its grant does: the chest's gain would count another player's add too.
  const moved =
    request.operation === "withdraw"
      ? countsByTransfer(execution.items, counts.moved)
      : grant?.kind === "put"
        ? countsByTransfer(execution.items, attemptMoved).map((share, index) => alreadyMoved[index]! + share)
        : depositedCounts(execution.items, before.contents, after.contents, alreadyMoved);
  const transfers = settleTransfers(request.operation, execution.items, moved, (item) => wornSlot(bot, item));
  return transferOutcome(target, { ...target, ...after, transfers }, transfers, execution.compaction, counts, after === before);
}
