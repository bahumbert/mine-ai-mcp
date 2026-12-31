// What the runtime answers a `use_container` call with: a transfer judged over a chest and a bag as the runtime counts it,
// for the fake runtime, the chest rig (`skills/chest-fixtures.test.ts`) and tests that script how a withdrawal ends.
import { settleTransfers, type TransferExecution } from "#src/actions/use-container/attempt-counts.js";
import { type ContainerTransferResult, parseUseContainerRequest, type RequestedContainerItem, useContainerOutcomes } from "#src/actions/use-container/contract.js";
import { stackSizeOf } from "./newest-registry.ts";
import type { KnownContainer, Position } from "./runtime-client.ts";
import type { FakeRuntime } from "./testing.ts";

/** One item of a transfer: what was asked, and what the chest itself was seen to lose or gain. */
interface Moved {
  readonly item: string;
  readonly requested: number;
  readonly transferred: number;
}

/** `container.transfers` of a finished deposit or withdrawal, a partial one included (`settleTransfers`, src/actions/use-container/use-container.ts); a cut one, or one that found no way, answers none. */
export function transfersOf(moved: readonly Moved[]): Readonly<Record<string, unknown>> {
  return { container: { transfers: moved.map((m) => ({ ...m, status: m.transferred === m.requested ? "succeeded" : m.transferred > 0 ? "partial" : "failed" })) } };
}

/** How many of an item one slot holds: the game's stack size (an item no registry knows: 64). */
const stackOf = (item: string): number => stackSizeOf(item) ?? 64;

/** A chest's slots as an inspect lists them: one stack a slot. */
export function contentsOf(holds: ReadonlyMap<string, number>): { slot: number; item: string; count: number }[] {
  const stacks = [...holds].flatMap(([item, total]) => Array.from({ length: Math.ceil(total / stackOf(item)) }, (_, index) => ({ item, count: Math.min(stackOf(item), total - index * stackOf(item)) })));
  return stacks.map((stack, slot) => ({ slot, ...stack }));
}

/** A deposit or a withdrawal as a request names it, the runtime's own parse: an item named twice is one item. */
export function transferOf(input: Readonly<Record<string, unknown>>): Extract<ReturnType<typeof parseUseContainerRequest>, { readonly items: readonly RequestedContainerItem[] }> {
  const request = parseUseContainerRequest(input);
  if (request.operation !== "deposit" && request.operation !== "withdraw") throw new Error(`not a transfer: ${request.operation}`);
  return request;
}

/** One item of a transfer as it runs: what there was to move, how it ended and what moved. */
function moveOne(operation: "deposit" | "withdraw", holds: Map<string, number>, bag: Map<string, number>, slots: number, { itemName: item, count }: RequestedContainerItem) {
  const inChest = holds.get(item) ?? 0;
  const available = operation === "deposit" ? (bag.get(item) ?? 0) : inChest;
  const attempted = Math.min(available, count);
  const stack = stackOf(item);
  // A chest a test set over its slots has no room.
  const room = operation === "withdraw" ? Infinity : Math.max(0, Math.ceil(inChest / stack) * stack - inChest + (slots - contentsOf(holds).length) * stack);
  const moved = Math.min(attempted, room);
  const delta = operation === "deposit" ? moved : -moved;
  if (inChest + delta === 0) holds.delete(item);
  else holds.set(item, inChest + delta);
  bag.set(item, (bag.get(item) ?? 0) - delta);
  const attempt: TransferExecution["attempt"] =
    attempted <= 0 ? { kind: "not_attempted" }
    : moved === attempted ? { kind: "completed" }
    : { kind: "failed", inDoubt: false, cause: new Error(`destination full: the container has no free slot or partial ${item} stack left. Free a slot in the container or use another container, then deposit again.`) };
  return { execution: { itemName: item, count, available, attempt }, moved };
}

/** How a finished batch is answered, as `transferOutcome` (`transfer-result.ts`) judges it. */
function judged(transfers: ReturnType<typeof settleTransfers>) {
  const error = transfers.every(({ status }) => status === "succeeded") ? null : useContainerOutcomes.batchIncomplete(transfers);
  const status = error === null ? "succeeded" as const : transfers.some(({ transferred }) => transferred > 0) ? "partial" as const : "failed" as const;
  return { status, error, transfers };
}

/**
 * A transfer of `items` over a chest of `slots` slots holding `held`, with `carried` in the bag: the answer, what each
 * item moved and what the chest holds after. Nothing given is changed.
 */
export function judgeTransfer(operation: "deposit" | "withdraw", items: readonly RequestedContainerItem[], held: ReadonlyMap<string, number>, slots: number, carried: ReadonlyMap<string, number>) {
  const holds = new Map(held);
  const bag = new Map(carried);
  const runs = items.map((item) => moveOne(operation, holds, bag, slots, item));
  const answer = judged(settleTransfers(operation, runs.map((run) => run.execution), runs.map((run) => run.moved), () => null));
  return { ...answer, moved: runs.map((run) => ({ item: run.execution.itemName, count: run.moved })), holds };
}

/** A bag or a chest as counts by item. */
export function countsOf(stacks: readonly { readonly name: string; readonly count: number }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { name, count } of stacks) counts.set(name, (counts.get(name) ?? 0) + count);
  return counts;
}

/** The chest behind what a bot knows of one, to judge a transfer on: its listed items, then its free slots. */
export function chestBehind({ items = [], slotCount, usedSlots }: Pick<KnownContainer, "items" | "slotCount" | "usedSlots">) {
  const holds = countsOf(items.map(({ item, count }) => ({ name: item, count })));
  return { holds, slots: slotCount === null ? 27 : slotCount - (usedSlots ?? 0) + contentsOf(holds).length };
}

/** The fake runtime's side of a transfer: its bag and the chests it knows. */
export interface TransferringBag {
  readonly containers: readonly KnownContainer[];
  readonly carriedCounts: () => Map<string, number>;
  readonly addItem: (item: string, delta: number) => void;
  /** Puts `next` in the place of a known chest: the record a test declared stays as it wrote it. */
  readonly replace: (known: KnownContainer, next: KnownContainer) => void;
}

/** A known chest after a transfer left `holds` in it. */
function keptChest(known: KnownContainer, holds: ReadonlyMap<string, number>): KnownContainer {
  const usedSlots = (known.usedSlots ?? 0) - contentsOf(chestBehind(known).holds).length + contentsOf(holds).length;
  return { ...known, usedSlots, items: [...holds].filter(([, count]) => count > 0).map(([item, count]) => ({ item, count })) };
}

/**
 * A transfer the fake runtime settles. With `own`, a test's effect plays the chest, and the answer is what the bag then
 * shows it moved. With none, the chest the runtime knows at that cell plays it ({@link judgeTransfer}) and keeps what was
 * moved, one it does not know as an empty one of 27 slots, and the items leave or join the bag.
 */
export function settleDefaultTransfer(bag: TransferringBag, input: Readonly<Record<string, unknown>>, own: ((input: Readonly<Record<string, unknown>>) => void) | undefined) {
  const request = transferOf(input);
  const { operation, items } = request;
  const sign = operation === "deposit" ? -1 : 1;
  const before = bag.carriedCounts();
  if (own !== undefined) {
    own(input);
    const after = bag.carriedCounts();
    const moved = items.map(({ itemName, count }) => Math.min(count, Math.max(0, sign * ((after.get(itemName) ?? 0) - (before.get(itemName) ?? 0)))));
    const executions = items.map(({ itemName, count }) => ({ itemName, count, available: operation === "deposit" ? (before.get(itemName) ?? 0) : count, attempt: { kind: "completed" as const } }));
    return judged(settleTransfers(operation, executions, moved, () => null));
  }
  const known = bag.containers.find((chest) => sameCell(chest, request));
  const { holds, slots } = chestBehind(known ?? { slotCount: null, usedSlots: 0 });
  const answer = judgeTransfer(operation, items, holds, slots, before);
  for (const { item, count } of answer.moved) bag.addItem(item, sign * count);
  if (known !== undefined) bag.replace(known, keptChest(known, answer.holds));
  return answer;
}

const sameCell = (a: Position, b: Position): boolean => a.x === b.x && a.y === b.y && a.z === b.z;

/** Runs `on` with each submit of `operation`'s use_container, before the submit goes on. */
export function whenSubmitted(runtime: FakeRuntime, operation: string, on: () => void): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    if (tool === "use_container" && input.operation === operation) on();
    return submit(tool, input);
  };
}

/** Scripts the next deposit only (its `failNext` or `succeedNext`): a look at the chest before it answers as ever. */
export function atNextDeposit(runtime: FakeRuntime, script: () => void): void {
  let due = true;
  whenSubmitted(runtime, "deposit", () => {
    if (due) script();
    due = false;
  });
}

/** A transfer that did not move everything, as `settleTransfers` (src/actions/use-container/use-container.ts:216) reports a chest that took only a part. */
function shortTransfer({ item, requested, transferred }: Moved): ContainerTransferResult {
  const status = transferred > 0 ? "partial" : "failed";
  return { status, item, requested, transferred, error: useContainerOutcomes.transferIncomplete("deposit", transferred, requested) } as ContainerTransferResult;
}

/**
 * Every deposit into a chest from now on takes `took` of each item, fewer than asked, and settles as the runtime does for a
 * part (`transferResult`, src/actions/use-container/use-container.ts:317-321): `partial` with its transfers, and the text of
 * `useContainerOutcomes.batchIncomplete` (src/actions/use-container/contract.ts:266). It is the next settle of the deposit
 * (`failNext`, set when it is submitted); what the chest took leaves the bag then, as the effect of the answer.
 */
export function partialDeposits(runtime: FakeRuntime, took: number): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    if (tool === "use_container" && input.operation === "deposit") {
      const transfers = (input.items as { item_name: string; count: number }[]).map(({ item_name: item, count }) => shortTransfer({ item, requested: count, transferred: Math.min(count, took) }));
      runtime.failNext.use_container = { error: useContainerOutcomes.batchIncomplete(transfers), status: "partial", result: { container: { transfers } }, effect: () => { for (const { item, transferred } of transfers) runtime.addItem(item, -transferred); } };
    }
    return submit(tool, input);
  };
}
