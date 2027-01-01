// An open container window and the stack arithmetic behind a transfer, a compaction and an organizing.
import type { Bot } from "mineflayer";
import type { ContainerContent } from "../../bot-data/index.js";
import { itemVariantKey, sameItemVariant } from "../../world/item-variant.js";
import { openWindow } from "../open-window.js";
import { useContainerOutcomes } from "./contract.js";
import { transferByVariant, type VariantTransferOptions } from "./variant-transfer.js";
import { ClickAnswerTimeout, type ClickWaitTiming, resyncInventory, watchClickAnswer } from "./window-answer.js";

type ContainerWindow = Awaited<ReturnType<Bot["openContainer"]>>;
export type ContainerBlock = NonNullable<ReturnType<Bot["blockAt"]>>;
type ContainerStack = ReturnType<ContainerWindow["containerItems"]>[number];
/**
 * `inDoubt`: the attempt failed after a click whose effect is not known. A refusal before the first click moved nothing,
 * and a failed placing whose clicks the server answered moved what the window shows.
 */
export type ContainerOperationAttempt =
  | { readonly kind: "completed" }
  | { readonly kind: "failed"; readonly cause: unknown; readonly inDoubt: boolean };

export type ContainerLayoutAttempt =
  | { readonly kind: "completed"; readonly movedStacks: number }
  | { readonly kind: "failed"; readonly movedStacks: number; readonly cause: unknown };

interface PlannedContainerStack {
  readonly slot: number;
  readonly count: number;
  readonly representative: ContainerStack;
}

interface OrganizationPlan {
  readonly stacks: readonly PlannedContainerStack[];
  readonly contents: readonly ContainerContent[];
}

interface OrganizationSettlement {
  readonly execution: ContainerLayoutAttempt;
  readonly matchedSlots: number;
  readonly contentsPreserved: boolean;
  readonly playerInventoryPreserved: boolean;
  readonly cursorEmpty: boolean;
}

export class UseContainerActionError extends Error {}

/** How a window ended, read before anything counts the inventory (`syncAfterClose`). */
export interface WindowClose {
  /** The server closed it (the chest broken, a plugin): Mineflayer copies the window's slots to the inventory on its own close only. */
  readonly closedByServer: boolean;
  /** The item of the stack on the window's cursor then, which the server gives back to the inventory. */
  readonly heldAtClose: string | null;
  /** False when the server's answer is missing: the inventory may not show what the bot got. */
  readonly synced: boolean;
  /** The client's own counts stand all the same: a click went unanswered and so did the reread asked after it. */
  readonly predicted: boolean;
}

export class OpenedContainer implements Disposable {
  private closing: Promise<WindowClose> | null = null;
  /** A click the server did not answer: nothing more is waited for while the window is open. */
  private unanswered = false;

  /** Bounded by `WINDOW_OPEN_TICKS` server ticks; a cancel by `signal` rejects with the signal's reason, unwrapped. */
  static async open(bot: Bot, block: ContainerBlock, timing?: ClickWaitTiming, signal?: AbortSignal): Promise<OpenedContainer> {
    try {
      const window = await openWindow(bot, () => bot.openContainer(block), signal);
      return new OpenedContainer(bot, window, timing);
    } catch (cause) {
      signal?.throwIfAborted();
      throw new UseContainerActionError(useContainerOutcomes.openFailed(cause), { cause });
    }
  }

  private constructor(
    private readonly bot: Bot,
    private readonly window: ContainerWindow,
    private readonly timing: ClickWaitTiming | undefined,
  ) {}

  /**
   * Left-click a slot. A click that lands a stack on another stack of its item is a merge in Mineflayer's prediction and
   * may be a swap on the server (two variants: contract check click-window-onto-variant), and `clickWindow` resolves when the
   * packet is written, not when the server answers: the next read of the cursor waits for the world age to move 40 ticks (the server's answer, or its quiet), whatever packets come.
   * A window closed under the call takes no click: Mineflayer would click the player's own window (`currentWindow ||
   * inventory`) with this window's slot numbers, moving her items while this window's stacks never change.
   */
  async clickStack(slot: number, signal?: AbortSignal): Promise<void> {
    if (!this.isCurrent()) {
      throw new Error("The container window closed under it: reopen the container and read what it holds before moving more.");
    }
    const landsOnItsKind = this.window.selectedItem !== null && this.window.slots[slot]?.type === this.window.selectedItem.type;
    const answer = landsOnItsKind ? watchClickAnswer(this.bot, this.window, this.timing) : null;
    try {
      await this.bot.clickWindow(slot, 0, 0);
      await answer?.settle(slot, signal);
    } catch (cause) {
      this.noteUnanswered(cause);
      throw cause;
    } finally {
      answer?.stop();
    }
  }

  /** Whether the window is still the bot's open one; false once the server or the bot closed it. */
  isCurrent(): boolean {
    return this.bot.currentWindow === this.window;
  }

  /**
   * Make the inventory readable after the window, before anything counts it: a window the server closed, or one with a
   * stack left in hand (closed here), has its player slots resent by the server. An open window with an empty hand, or
   * one whose click went unanswered, is left as it is, with no wait; `rereadUnanswered` (a deposit's count) closes the
   * latter and asks for the slots too. One close is waited for once.
   */
  syncAfterClose({ rereadUnanswered = false } = {}): Promise<WindowClose> {
    if (this.closing !== null) return this.closing;
    const closedByServer = !this.isCurrent();
    const heldAtClose = this.window.selectedItem?.name ?? null;
    if (!closedByServer && (this.unanswered ? !rereadUnanswered : heldAtClose === null)) {
      return Promise.resolve({ closedByServer, heldAtClose, synced: !this.unanswered, predicted: false });
    }
    const unansweredHere = !closedByServer && this.unanswered;
    if (!closedByServer) this.window.close();
    this.closing = resyncInventory(this.bot, this.timing).then((synced) => ({ closedByServer, heldAtClose, synced, predicted: unansweredHere && !synced }));
    return this.closing;
  }

  private noteUnanswered(cause: unknown): void {
    if (cause instanceof ClickAnswerTimeout) this.unanswered = true;
  }

  get slotCount(): number {
    return this.window.inventoryStart;
  }

  contents(): ContainerContent[] {
    return this.containerStacks().map(({ slot, name: item, count }) => ({ slot, item, count }));
  }

  observedItemNames(): string[] {
    return [...new Set(this.containerStacks().map(({ name }) => name))].sort();
  }

  planOrganization(itemOrder: readonly string[]): OrganizationPlan {
    const groups = groupCompatibleStacks(this.containerStacks());
    const stacks: PlannedContainerStack[] = [];

    for (const itemName of itemOrder) {
      for (const group of groups.filter(({ representative }) => representative.name === itemName)) {
        const fullStacks = Math.floor(group.totalCount / group.representative.stackSize);
        for (let index = 0; index < fullStacks; index += 1) {
          stacks.push({
            slot: stacks.length,
            count: group.representative.stackSize,
            representative: group.representative,
          });
        }
        const remainder = group.totalCount % group.representative.stackSize;
        if (remainder > 0) stacks.push({ slot: stacks.length, count: remainder, representative: group.representative });
      }
    }

    return {
      stacks,
      contents: stacks.map(({ slot, count, representative }) => ({ slot, item: representative.name, count })),
    };
  }

  /**
   * Move up to `count` of an item between the inventory and the container by clicks that tell variants apart (`transferByVariant`; Mineflayer's
   * `deposit` and `withdraw` match by `nbt`, null on 1.21.4). An abort rejects the attempt with the signal's reason after the stack in hand went back.
   * `confirmPickUp` for a take that must not pass `count` (`VariantTransferOptions.confirmPickUp`); a deposit tells `onPut`
   * what each source stack put in.
   */
  async transfer(
    operation: "deposit" | "withdraw",
    itemType: number,
    count: number,
    signal?: AbortSignal,
    { confirmPickUp = false, onPut }: Pick<VariantTransferOptions, "confirmPickUp" | "onPut"> = {},
  ): Promise<ContainerOperationAttempt> {
    let clicked = false;
    let answered = false;
    try {
      await transferByVariant(this.bot, this.window, operation, itemType, count, {
        ...(signal && { signal }),
        ...(this.timing && { timing: this.timing }),
        ...(onPut && { onPut }),
        onClick: () => void (clicked = true),
        onAnsweredFailure: () => void (answered = true),
        confirmPickUp,
      });
      return { kind: "completed" };
    } catch (cause) {
      this.noteUnanswered(cause);
      return { kind: "failed", cause, inDoubt: clicked && !answered };
    }
  }

  async compact(signal?: AbortSignal): Promise<ContainerLayoutAttempt> {
    let movedStacks = 0;
    try {
      for (const group of groupCompatibleStacks(this.containerStacks())) {
        movedStacks += await this.compactGroup(group.representative, signal);
      }
      return { kind: "completed", movedStacks };
    } catch (cause) {
      signal?.throwIfAborted();
      return { kind: "failed", movedStacks, cause };
    }
  }

  async organize(plan: OrganizationPlan, signal?: AbortSignal): Promise<OrganizationSettlement> {
    const containerBefore = stackTotals(this.containerStacks());
    const playerInventoryBefore = stackLayout(this.window.items());
    const execution = await this.executeOrganization(plan, signal);
    const after = this.containerStacks();
    const matchedSlots = plan.stacks.filter((expected) => stackAt(after, expected.slot, expected)).length;

    return {
      execution,
      matchedSlots,
      contentsPreserved: stackTotals(after) === containerBefore,
      playerInventoryPreserved: stackLayout(this.window.items()) === playerInventoryBefore,
      cursorEmpty: this.window.selectedItem === null,
    };
  }

  private async executeOrganization(plan: OrganizationPlan, signal?: AbortSignal): Promise<ContainerLayoutAttempt> {
    const settledSlots = new Set<number>();
    const compaction = await this.compact(signal);
    if (compaction.kind === "failed") return compaction;
    let movedStacks = compaction.movedStacks;

    try {
      for (const desired of plan.stacks) {
        signal?.throwIfAborted();
        const current = this.containerStacks();
        if (stackAt(current, desired.slot, desired)) {
          settledSlots.add(desired.slot);
          continue;
        }

        const source = current.find(
          (candidate) =>
            !settledSlots.has(candidate.slot) &&
            sameItemVariant(candidate, desired.representative) &&
            candidate.count === desired.count,
        );
        if (!source) {
          throw new Error(`No source stack remained for planned slot ${desired.slot}.`);
        }

        await this.moveStack(source, desired.slot, current, signal);
        movedStacks += 1;
        settledSlots.add(desired.slot);
      }
      return { kind: "completed", movedStacks };
    } catch (cause) {
      signal?.throwIfAborted();
      return { kind: "failed", movedStacks, cause };
    }
  }

  private async compactGroup(representative: ContainerStack, signal?: AbortSignal): Promise<number> {
    let mergedStacks = 0;

    while (true) {
      signal?.throwIfAborted();
      const partials = this.containerStacks()
        .filter((stack) => sameItemVariant(stack, representative) && stack.count < stack.stackSize)
        .sort((left, right) => right.count - left.count);
      if (partials.length < 2) return mergedStacks;

      const destination = partials[0]!;
      const source = partials.at(-1)!;
      await this.clickStack(source.slot, signal);
      await this.clickStack(destination.slot, signal);
      if (this.window.selectedItem) await this.clickStack(source.slot, signal);
      if (this.window.selectedItem) throw new Error("A compacted container stack remained held by the cursor.");
      mergedStacks += 1;
    }
  }

  private async moveStack(
    source: ContainerStack,
    destinationSlot: number,
    current: readonly ContainerStack[],
    signal?: AbortSignal,
  ): Promise<void> {
    // An item's `slot` follows it into the slot it is moved to: read where the stack lies before the first click.
    const sourceSlot = source.slot;
    const destination = current.find(({ slot }) => slot === destinationSlot);
    if (!destination || destination.type !== source.type) {
      await this.moveOrSwapStack(sourceSlot, destinationSlot, signal);
      return;
    }

    // Left-clicking two stacks of one item merges them in Mineflayer's prediction, and the server merges them for one
    // variant but swaps them for two (contract check click-window-onto-variant): use one empty slot as a swap buffer.
    const bufferSlot = this.window.firstEmptyContainerSlot();
    if (bufferSlot === null) {
      throw new Error(
        `No empty container slot was available to swap the stacks of ${source.name} in slots ${sourceSlot} and ${destinationSlot}: a click of one onto the other would merge or swap them unpredictably. Take one stack out of the container to make room, then organize again.`,
      );
    }
    await this.moveOrSwapStack(destinationSlot, bufferSlot, signal);
    await this.moveOrSwapStack(sourceSlot, destinationSlot, signal);
    await this.moveOrSwapStack(bufferSlot, sourceSlot, signal);
  }

  private async moveOrSwapStack(sourceSlot: number, destinationSlot: number, signal?: AbortSignal): Promise<void> {
    await this.clickStack(sourceSlot, signal);
    await this.clickStack(destinationSlot, signal);
    if (this.window.selectedItem) await this.clickStack(sourceSlot, signal);
    if (this.window.selectedItem) throw new Error("A container stack remained held by the cursor after its slot move.");
  }

  private containerStacks(): ContainerStack[] {
    return this.window.containerItems().sort((left, right) => left.slot - right.slot);
  }

  [Symbol.dispose](): void {
    // A window the server closed is not closed again: Mineflayer would lay its stale slots over the inventory.
    if (this.isCurrent()) this.window.close();
  }
}

interface CompatibleStackGroup {
  readonly representative: ContainerStack;
  totalCount: number;
}

function groupCompatibleStacks(stacks: readonly ContainerStack[]): CompatibleStackGroup[] {
  const groups: CompatibleStackGroup[] = [];
  for (const stack of stacks) {
    const existing = groups.find(({ representative }) => sameItemVariant(representative, stack));
    if (existing) existing.totalCount += stack.count;
    else groups.push({ representative: stack, totalCount: stack.count });
  }
  return groups;
}

function stackAt(stacks: readonly ContainerStack[], slot: number, expected: PlannedContainerStack): boolean {
  const actual = stacks.find((stack) => stack.slot === slot);
  return actual !== undefined && sameItemVariant(actual, expected.representative) && actual.count === expected.count;
}

function stackTotals(stacks: readonly ContainerStack[]): string {
  const totals = new Map<string, number>();
  for (const stack of stacks) {
    const identity = itemVariantKey(stack);
    totals.set(identity, (totals.get(identity) ?? 0) + stack.count);
  }
  return JSON.stringify([...totals].sort(([left], [right]) => left.localeCompare(right)));
}

function stackLayout(stacks: readonly ContainerStack[]): string {
  return JSON.stringify(
    stacks
      .map((stack) => ({ slot: stack.slot, identity: itemVariantKey(stack), count: stack.count }))
      .sort((left, right) => left.slot - right.slot),
  );
}
