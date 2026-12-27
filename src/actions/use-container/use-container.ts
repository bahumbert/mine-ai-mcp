import { containerCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import type { SqlBotData } from "../../bot-data/index.js";
import {
  forgetContainerObservation,
  recordContainerObservation,
  type ContainerContent,
} from "../../bot-data/index.js";
import { createMovements, type Navigate, type NavigationRuntime } from "../../navigation/index.js";
import type { Position3 } from "../../navigation/world/world.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { asVec3 } from "../../utils/index.js";
import { chestOpeningObstruction } from "../../world/chest-clearance.js";
import { isLocationOwnedContainer } from "../../world/containers.js";
import { familyIndexOf } from "../../world/item-families.js";
import type { ObserveRequest } from "../../session/request.js";
import { defineAction, type ActionContext, type RequestExecution } from "../action.js";
import { wornSlot } from "../worn-slot.js";
import { approachInSight, sightWalkWith, type SightApproach } from "../block-in-sight.js";
import {
  OpenedContainer,
  UseContainerActionError,
  type ContainerBlock,
  type ContainerLayoutAttempt,
} from "./opened-container.js";
import { ownerGate, type OwnerGate } from "./container-owner.js";
import { carriedOf, itemCount, reserveFromGrant, type AttemptGrant, type GrantReservation } from "./grant-use.js";
import type { ClickWaitTiming } from "./window-answer.js";
import {
  attemptSentences,
  carriedCounts,
  countsByTransfer,
  depositedCounts,
  movedByEarlierAttempts,
  movedSomething,
  newAttemptCounts,
  recordAttemptCounts,
  refusalThen,
  settleTransfers,
  type TransferExecution,
  withEarlierMoves,
  type AttemptCounts,
} from "./attempt-counts.js";
import {
  parseUseContainerRequest,
  USE_CONTAINER,
  USE_CONTAINER_DESCRIPTION,
  useContainerInputSchema,
  useContainerResultSchema,
  useContainerAnnotations,
  useContainerOutcomes,
  type ContainerTarget,
  type ContainerTransferResult,
  type ContainerUseEvidence,
  type UseContainerRequest,
  type UseContainerResult,
} from "./contract.js";

interface TransferBatchExecution {
  readonly items: readonly TransferExecution[];
  readonly compaction: ContainerLayoutAttempt | { readonly kind: "not_attempted" };
}

type InspectRequest = Extract<UseContainerRequest, { readonly operation: "inspect" }>;
type TransferRequest = Extract<UseContainerRequest, { readonly operation: "deposit" | "withdraw" }>;
type OrganizeRequest = Extract<UseContainerRequest, { readonly operation: "organize" }>;
type InspectTarget = Extract<ContainerTarget, { readonly operation: "inspect" }>;
type TransferTarget = Extract<ContainerTarget, { readonly operation: "deposit" | "withdraw" }>;
type OrganizeTarget = Extract<ContainerTarget, { readonly operation: "organize" }>;

export interface UseContainerDependencies {
  readonly navigate: Navigate;
  readonly createMovements: typeof createMovements;
  readonly now: () => Date;
  /** The clock the waits for the server's answers to a click read; the wall clock when absent (a test passes the fake clock's). */
  readonly waitTiming?: ClickWaitTiming;
}

function productionDependencies(navigate: Navigate): UseContainerDependencies {
  return { navigate, createMovements, now: () => new Date() };
}

function target(bot: Bot, request: InspectRequest): InspectTarget;
function target(bot: Bot, request: TransferRequest): TransferTarget;
function target(bot: Bot, request: OrganizeRequest): OrganizeTarget;
function target(bot: Bot, request: UseContainerRequest): ContainerTarget;
function target(bot: Bot, request: UseContainerRequest): ContainerTarget {
  const position = {
    dimension: bot.game.dimension,
    x: request.x,
    y: request.y,
    z: request.z,
  };
  if (request.operation === "inspect") return { ...position, operation: "inspect" };
  if (request.operation === "organize") {
    return {
      ...position,
      operation: "organize",
      itemOrder: [...request.itemOrder],
    };
  }
  return {
    ...position,
    operation: request.operation,
    items: request.items.map(({ itemName: item, count: requested }) => ({ item, requested })),
  };
}

function requestedItemNames(request: UseContainerRequest): readonly string[] {
  if (request.operation === "inspect") return [];
  if (request.operation === "organize") return request.itemOrder;
  return request.items.map(({ itemName }) => itemName);
}

function resolveItemTypes(bot: Bot, request: UseContainerRequest): ReadonlyMap<string, number> {
  const itemTypes = new Map<string, number>();
  const unknown: string[] = [];
  for (const itemName of requestedItemNames(request)) {
    const registryItem = bot.registry.itemsByName[itemName];
    if (registryItem) itemTypes.set(itemName, registryItem.id);
    else unknown.push(itemName);
  }
  if (unknown.length > 0) throw new UseContainerActionError(useContainerOutcomes.unknownItems(unknown));
  return itemTypes;
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const rightValues = new Set(right);
  return left.every((value) => rightValues.has(value));
}

/** What one container request keeps across the attempts a reflex splits it into. */
interface ContainerProgress {
  /** Carried counts of the requested items when the request began: what moved since is the difference. */
  readonly carriedBefore: ReadonlyMap<string, number>;
  /** What the container held when the request first opened it (null until then): the chest's own share of the change. */
  contentsAtFirstOpening: readonly ContainerContent[] | null;
  /** What the ended attempts moved, and how they ended. */
  readonly counts: AttemptCounts;
}

type ContainerObservation = Pick<ContainerUseEvidence, "blockName" | "slotCount" | "contents" | "observedAt">;

async function executeTransferBatch(
  bot: Bot,
  { operation, items }: TransferRequest,
  { container, itemTypes, before, grant }: TransferAttempt,
  alreadyMoved: readonly number[],
  signal?: AbortSignal,
): Promise<TransferBatchExecution> {
  const executions: TransferExecution[] = [];
  for (const [index, item] of items.entries()) {
    if (signal?.aborted) break;
    const itemType = itemTypes.get(item.itemName)!;
    const available = operation === "deposit" ? bot.inventory.count(itemType, null) : itemCount(before.contents, item.itemName);
    const attempted = Math.min(available, item.count - alreadyMoved[index]!);
    const attempt =
      attempted <= 0 ? { kind: "not_attempted" as const } : await container.transfer(operation, itemType, attempted, signal, grant?.kind === "take");
    executions.push({ ...item, available, attempt });
  }
  // A granted take leaves the owner's chest as it lies: a compaction cut short gives the bot the stack in hand, not granted.
  const compaction: TransferBatchExecution["compaction"] =
    operation === "withdraw" && grant === null && container.isCurrent() ? await container.compact(signal) : { kind: "not_attempted" };
  // A window the server closed has no compaction result to report.
  return { items: executions, compaction: container.isCurrent() ? compaction : { kind: "not_attempted" } };
}

/**
 * Bring the container into sight: a use needs a clear line from the eye to one of its faces, not just a distance
 * (`approachInSight`). A route the pathfinder could not finish is a `UseContainerActionError`, as before.
 */
function reachContainer(
  bot: Bot,
  position: ReturnType<typeof asVec3>,
  context: ActionContext,
  dependencies: UseContainerDependencies,
): Promise<SightApproach> {
  const walk = sightWalkWith(bot, dependencies, context.signal);
  return approachInSight(bot, position, (goal, options) =>
    walk(goal, options).catch((cause: unknown) => {
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new UseContainerActionError(useContainerOutcomes.routeStopped(reason), { cause });
    }),
  );
}

/** A standing cell as the outcome texts print it: whole block numbers. */
function standingCell(at: Position3): Position3 {
  return { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
}

/** Read the open container, memorize it, and return what was seen. */
function observeContainer(
  bot: Bot,
  data: SqlBotData,
  container: OpenedContainer,
  block: ContainerBlock,
  dependencies: UseContainerDependencies,
): ContainerObservation {
  const contents = container.contents();
  const observedAt = dependencies.now().toISOString();
  recordContainerObservation(data, {
    dimension: bot.game.dimension,
    x: block.position.x,
    y: block.position.y,
    z: block.position.z,
    blockName: block.name,
    slotCount: container.slotCount,
    contents,
    observedByBotId: bot.username,
    observedAt,
  });
  return { blockName: block.name, slotCount: container.slotCount, contents, observedAt };
}

/** What one deposit or withdraw attempt runs on: the open container, its observations and its grant (take or put), if any. */
interface TransferAttempt {
  readonly container: OpenedContainer;
  readonly itemTypes: ReadonlyMap<string, number>;
  readonly before: ContainerObservation;
  readonly observeAgain: () => ContainerObservation;
  readonly grant: AttemptGrant | null;
  /** Forget the stored contents when the loaded cell no longer holds a container. */
  readonly forgetIfGone: () => void;
}

/** A reflex split an earlier attempt that did move items, and the grant now refuses the rest: report what moved. */
function refusedRemainder(
  bot: Bot,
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
  return { status: "partial", error, container: { ...target(bot, request), ...before, transfers } };
}

/** The status of a finished batch: its own error first, then what the withdraw says about how its attempts ended. */
function transferOutcome(
  transferTarget: TransferTarget,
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
    : { status: "failed", error, target: transferTarget, container: containerEvidence };
}

/** Deposit or withdraw what earlier attempts have not moved yet, and judge the whole request by what moved in all. */
async function transferResult(
  bot: Bot,
  request: TransferRequest,
  progress: ContainerProgress,
  attempt: TransferAttempt,
  context: ActionContext,
): Promise<UseContainerResult> {
  const { container, before, observeAgain, grant } = attempt;
  const { counts } = progress;
  const transferTarget = target(bot, request);
  const carriedAtStart = carriedCounts(bot);
  progress.contentsAtFirstOpening ??= before.contents;
  const alreadyMoved = movedByEarlierAttempts(bot, progress, request.operation, request.items, before.contents);

  let reservation: GrantReservation | null = null;
  if (grant !== null) {
    const reserved = await reserveFromGrant(bot, grant, request.items, alreadyMoved, before.blockName, asVec3(request));
    if ("refusal" in reserved) {
      if (alreadyMoved.some((moved) => moved > 0)) return refusedRemainder(bot, request, counts, before, reserved.refusal, alreadyMoved);
      return { status: "failed", error: withEarlierMoves(counts, reserved.refusal), target: transferTarget };
    }
    reservation = reserved.reservation;
  }

  let execution: TransferBatchExecution | undefined;
  let after: ContainerObservation | undefined;
  let attemptMoved: ReadonlyMap<string, number> = new Map();
  try {
    execution = await executeTransferBatch(bot, request, attempt, alreadyMoved, context.signal);
    // A withdraw whose window the server closed is not read again: the window's slots are the client's prediction.
    after = request.operation === "withdraw" && !container.isCurrent() ? before : observeAgain();
    context.signal?.throwIfAborted();
  } finally {
    // Also when a cut throws out of the compaction: the store says what the chest holds now, not before the withdrawal
    // (a window the server closed is not read, as above).
    if (execution === undefined && container.isCurrent()) observeAgain();
    // A granted attempt (a withdraw's take, a deposit's put) settles its grant; a withdraw also counts what it got.
    if (request.operation === "withdraw" || grant !== null) {
      attemptMoved = await recordAttemptCounts(bot, counts, {
        container,
        items: request.items,
        carriedAtStart,
        grant,
        reservation,
        before: before.contents,
        after: after?.contents,
        execution,
        aborted: context.signal?.aborted === true,
      });
    }
  }
  if (request.operation === "withdraw" && !container.isCurrent()) attempt.forgetIfGone();
  if (counts.unknown !== null) return { status: "failed", error: counts.unknown, target: transferTarget };

  // A granted put counts what left the bag, as its grant does: the chest's gain would count another player's add too.
  const moved =
    request.operation === "withdraw"
      ? countsByTransfer(execution.items, counts.moved)
      : grant?.kind === "put"
        ? countsByTransfer(execution.items, attemptMoved).map((share, index) => alreadyMoved[index]! + share)
        : depositedCounts(execution.items, before.contents, after.contents, alreadyMoved);
  const transfers = settleTransfers(request.operation, execution.items, moved, (item) => wornSlot(bot, item));
  // `after` is the opening's read when the server closed this attempt's window.
  return transferOutcome(transferTarget, { ...transferTarget, ...after, transfers }, transfers, execution.compaction, counts, after === before);
}

/** Lay the container out in the requested order; the plan is made again from what the container holds now. */
async function organizeResult(
  bot: Bot,
  container: OpenedContainer,
  request: OrganizeRequest,
  observeAgain: () => ContainerObservation,
  context: ActionContext,
): Promise<UseContainerResult> {
  const organizeTarget = target(bot, request);
  const observedItemNames = container.observedItemNames();
  if (!sameStringSet(observedItemNames, request.itemOrder)) {
    return {
      status: "failed",
      error: useContainerOutcomes.itemOrderMismatch(observedItemNames, request.itemOrder),
      target: organizeTarget,
    };
  }

  const plan = container.planOrganization(request.itemOrder);
  const organization = await container.organize(plan, context.signal);
  const after = observeAgain();
  context.signal?.throwIfAborted();
  const containerEvidence: ContainerUseEvidence = {
    ...organizeTarget,
    ...after,
    plannedContents: [...plan.contents],
    matchedSlots: organization.matchedSlots,
    contentsPreserved: organization.contentsPreserved,
    playerInventoryPreserved: organization.playerInventoryPreserved,
    cursorEmpty: organization.cursorEmpty,
  };
  if (
    organization.execution.kind === "completed" &&
    organization.matchedSlots === plan.stacks.length &&
    after.contents.length === plan.stacks.length &&
    organization.contentsPreserved &&
    organization.playerInventoryPreserved &&
    organization.cursorEmpty
  ) {
    return { status: "succeeded", container: containerEvidence };
  }

  const error =
    organization.execution.kind === "failed"
      ? useContainerOutcomes.organizeFailed(organization.execution.cause)
      : useContainerOutcomes.organizeIncomplete(
          organization.matchedSlots,
          plan.stacks.length,
          organization.contentsPreserved,
          organization.playerInventoryPreserved,
          organization.cursorEmpty,
        );
  return organization.execution.movedStacks > 0
    ? { status: "partial", error, container: containerEvidence }
    : { status: "failed", error, target: organizeTarget, container: containerEvidence };
}

/** What one attempt runs on the open window: read and store it, then do the operation. */
async function useOpenContainer(
  bot: Bot,
  data: SqlBotData,
  request: UseContainerRequest,
  progress: ContainerProgress,
  opened: { readonly container: OpenedContainer; readonly block: ContainerBlock; readonly itemTypes: ReadonlyMap<string, number>; readonly grant: AttemptGrant | null },
  context: ActionContext,
  dependencies: UseContainerDependencies,
): Promise<UseContainerResult> {
  const { container, block, itemTypes, grant } = opened;
  const observeAgain = () => observeContainer(bot, data, container, block, dependencies);
  const before = observeAgain();
  context.signal?.throwIfAborted();

  if (request.operation === "inspect") return { status: "succeeded", container: { ...target(bot, request), ...before } };
  if (request.operation === "organize") return await organizeResult(bot, container, request, observeAgain, context);
  const forgetIfGone = () => {
    const now = bot.blockAt(block.position);
    if (now && !isLocationOwnedContainer(familyIndexOf(bot), now.name)) forgetContainerObservation(data, target(bot, request));
  };
  return await transferResult(bot, request, progress, { container, itemTypes, before, observeAgain, grant, forgetIfGone }, context);
}

/** One attempt: reach and open the exact container, then do the operation's share of the request still owed. */
async function attemptContainerUse(
  bot: Bot,
  data: SqlBotData,
  request: UseContainerRequest,
  progress: ContainerProgress,
  context: ActionContext,
  dependencies: UseContainerDependencies,
): Promise<UseContainerResult> {
  context.signal?.throwIfAborted();
  const targetValue = target(bot, request);
  // Once a count is unknown, a later attempt takes nothing: it says so at once, without opening.
  if (progress.counts.unknown !== null) return { status: "failed", error: progress.counts.unknown, target: targetValue };
  /** A refusal before the window opens, with what earlier attempts of this request got. */
  const refused = (error: string): UseContainerResult => ({ status: "failed", error: withEarlierMoves(progress.counts, error), target: targetValue });
  try {
    const itemTypes = resolveItemTypes(bot, request);
    const position = asVec3(request);
    const sight = await reachContainer(bot, position, context, dependencies);
    if (sight.kind === "unloaded") return refused(useContainerOutcomes.blockUnloaded);
    if (sight.kind === "route_stopped") {
      throw new UseContainerActionError(useContainerOutcomes.routeStopped(sight.route));
    }
    if (sight.kind === "not_in_sight") {
      throw new UseContainerActionError(useContainerOutcomes.notInSight(position, standingCell(sight.from)));
    }
    if (sight.kind === "walk_failed") {
      throw new UseContainerActionError(
        useContainerOutcomes.sightWalkFailed(position, standingCell(sight.from), sight.route),
      );
    }

    const block = bot.blockAt(position);
    if (!block) return refused(useContainerOutcomes.blockUnloaded);
    if (!isLocationOwnedContainer(familyIndexOf(bot), block.name)) {
      forgetContainerObservation(data, targetValue);
      return refused(useContainerOutcomes.unsupportedBlock(block.name));
    }

    let grant: AttemptGrant | null = null;
    if (request.operation !== "inspect") {
      const gate: OwnerGate = await ownerGate(
        bot,
        data,
        request,
        block,
        progress.contentsAtFirstOpening === null,
        dependencies.now().getTime(),
      );
      if ("refusal" in gate) return refused(gate.refusal);
      grant = gate.grant;
    }

    const obstruction = chestOpeningObstruction(bot, block.name, position);
    if (obstruction) return refused(obstruction);
    using container = await OpenedContainer.open(bot, block, dependencies.waitTiming, context.signal);
    try {
      return await useOpenContainer(bot, data, request, progress, { container, block, itemTypes, grant }, context, dependencies);
    } finally {
      // Every way out: a window the server closed, or a stack left in hand, has the inventory resent before the next read.
      await container.syncAfterClose();
    }
  } catch (cause) {
    context.signal?.throwIfAborted();
    if (cause instanceof UseContainerActionError) return refused(cause.message);
    throw cause;
  }
}

function inventoryCounts(bot: Bot): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of bot.inventory.items()) counts[item.name] = (counts[item.name] ?? 0) + item.count;
  return counts;
}

/**
 * One request's executor: the carried counts at `begin` live across attempts, so an attempt after a reflex moves only
 * what is still owed and the result covers the whole request.
 */
export function beginUseContainer(
  bot: Bot,
  data: SqlBotData,
  request: UseContainerRequest,
  observe: ObserveRequest | undefined,
  dependencies: UseContainerDependencies,
): RequestExecution<UseContainerResult> {
  const progress: ContainerProgress = {
    carriedBefore: new Map(requestedItemNames(request).map((itemName) => [itemName, carriedOf(bot, itemName)])),
    contentsAtFirstOpening: null,
    counts: newAttemptCounts(),
  };
  const inventoryBefore = observe ? inventoryCounts(bot) : null;
  observe?.(() => ({ baseline: { inventory: inventoryBefore },
    checkpoint: { phase: request.operation, inventory: inventoryCounts(bot), windowOpen: bot.currentWindow != null,
      requested: request.operation === "deposit" || request.operation === "withdraw" ? request.items.map((item) => ({ ...item })) : [] },
    completion: { kind: "event", observed: false, owes: "Container observation or requested transfer/layout operations confirmed before closing the window." },
  }));
  return (context) => attemptContainerUse(bot, data, request, progress, context, dependencies);
}

/** Open one exact container, execute one requested container transaction, and retain its observed slot layout. */
export function useContainer(
  bot: Bot,
  data: SqlBotData,
  request: UseContainerRequest,
  context: ActionContext,
  dependencies: UseContainerDependencies,
): Promise<UseContainerResult> {
  return beginUseContainer(bot, data, request, context.observeProgress, dependencies)(context);
}

export function formatUseContainerResult(result: UseContainerResult): string {
  switch (result.status) {
    case "succeeded":
      return formatContainerEvidence(result.container);
    case "partial":
      return formatContainerEvidence(result.container, result.error);
    case "failed":
      return result.container
        ? formatContainerEvidence(result.container, result.error)
        : `**Observed stop:** ${result.error}`;
  }
}

function formatContainerEvidence(container: ContainerUseEvidence, error?: string): string {
  const lines = [
    `Opened **${container.blockName}** at \`${container.x}, ${container.y}, ${container.z}\` in \`${container.dimension}\`.`,
    `- Operation: ${container.operation}`,
    `- Storage slots: ${container.slotCount}`,
  ];
  if (container.operation === "deposit" || container.operation === "withdraw") {
    lines.push(
      ...container.transfers.map(
        (transfer) =>
          `- ${transfer.item}: ${transfer.transferred}/${transfer.requested} (${transfer.status})` +
          ("error" in transfer ? ` — ${transfer.error}` : ""),
      ),
    );
  } else if (container.operation === "organize") {
    lines.push(
      `- Planned occupied slots matched: ${container.matchedSlots}/${container.plannedContents.length}`,
      `- Container contents preserved: ${container.contentsPreserved}`,
      `- Player inventory preserved: ${container.playerInventoryPreserved}`,
      `- Cursor empty: ${container.cursorEmpty}`,
    );
  }
  lines.push(
    `- Contents: ${container.contents.length === 0 ? "empty" : container.contents.map(({ slot, item, count }) => `[${slot}] ${item} x${count}`).join(", ")}`,
    `- Memorized at: ${container.observedAt}`,
    "- Queryable storage memory: `observed_container_slots` and `observed_container_items`",
  );
  if (error) lines.push("", `**Observed stop:** ${error}`);
  return lines.join("\n");
}

export function createUseContainerAction(
  bot: Bot,
  navigation: NavigationRuntime,
  data: SqlBotData,
  dependencies: UseContainerDependencies = productionDependencies(navigation.navigate),
) {
  return defineAction({
    checkpointSchema: containerCheckpointSchema,
    name: USE_CONTAINER,
    description: USE_CONTAINER_DESCRIPTION,
    inputSchema: useContainerInputSchema,
    resultSchema: useContainerResultSchema,
    formatResult: formatUseContainerResult,
    execution: {
      kind: "resumable_task",
      prepare: (signal) => prepareBotForMovement(bot, navigation, signal),
    },
    annotations: useContainerAnnotations,
    parse: parseUseContainerRequest,
    begin: (request, _lifetime, observe) => beginUseContainer(bot, data, request, observe, dependencies),
  });
}
