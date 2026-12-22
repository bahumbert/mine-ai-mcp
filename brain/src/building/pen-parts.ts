// A pen's parts the bot carries and its bill: the fences and gate it holds, and what a pen of each size takes (plan 2026-12-20 ranching-sooner Task 2).
import { carried } from "../gathering/stacks.ts";
import type { BlockKind } from "../runtime-blocks.ts";
import type { CarriedStack } from "../runtime-client.ts";
import { PEN_SIZES, planPen } from "./pen.ts";

/** The fences and the gate it carries: the member of each game tag it carries the most of (a pen is one kind of fence). */
export interface PenParts {
  readonly fence: CarriedStack | null;
  readonly gate: CarriedStack | null;
}

/** The block kinds of the names it asks for, as `blockKinds` answers them (a name it does not know may be left out). */
export type KindsReader = (names: readonly string[]) => Promise<Readonly<Record<string, BlockKind | null | undefined>>>;

/** The pen's parts in `inventory`: the kinds are read by `kinds` (the caller's reader, so the caller decides whether a read is cached). */
export async function carriedParts(kinds: KindsReader, inventory: readonly CarriedStack[]): Promise<PenParts> {
  const names = [...new Set(inventory.map((stack) => stack.name))];
  const read = await kinds(names);
  const most = (tag: string): CarriedStack | null => names
    .filter((name) => read[name]?.tags?.includes(tag) === true)
    .map((name) => ({ name, count: carried(inventory, name) }))
    .sort((a, b) => b.count - a.count)[0] ?? null;
  return { fence: most("fences"), gate: most("fence_gates") };
}

/** The fences and gates one pen of `size` takes. */
export function penBillCounts(size: number = PEN_SIZES.min): { readonly size: number; readonly fences: number; readonly gates: number } {
  const plan = planPen({ x: 0, y: 0, z: 0 }, "north", size);
  return { size, fences: plan.fences, gates: plan.gates.length };
}

/** What a pen takes (the smallest size's counts) against what the bot carries; `largest` is the largest size it carries enough for, null when even the smallest is short. */
export interface PenBill {
  readonly size: number;
  readonly fences: number;
  readonly gates: number;
  readonly carriedFences: number;
  readonly carriedGates: number;
  readonly largest: number | null;
  /** The kind the pen is for, when the bot has pens and this kind has none (`penBillFor`); absent: the bill of a bot with no pen. */
  readonly forAnimal?: string;
}

export function penBill(parts: PenParts): PenBill {
  const smallest = penBillCounts();
  const carriedFences = parts.fence?.count ?? 0;
  const carriedGates = parts.gate?.count ?? 0;
  let largest: number | null = null;
  for (let size = PEN_SIZES.max; size >= PEN_SIZES.min && largest === null; size--) {
    const counts = penBillCounts(size);
    if (counts.fences <= carriedFences && counts.gates <= carriedGates) largest = size;
  }
  return { size: smallest.size, fences: smallest.fences, gates: smallest.gates, carriedFences, carriedGates, largest };
}

/** The pen line of the work prompt (level 0: the whole bill; level 1: the short line). */
export function penBillText(bill: PenBill, level: 0 | 1): string {
  const kind = bill.forAnimal;
  if (level === 1) return `- Pen: none${kind === undefined ? "" : ` for ${kind}`}; size ${bill.size} takes ${bill.fences} fences and ${bill.gates} fence gates; you carry ${bill.carriedFences} and ${bill.carriedGates}.`;
  if (bill.largest === null) {
    return `- Pen: you have no pen${kind === undefined ? "" : ` for ${kind}`}; the smallest that takes animals, size ${bill.size}, takes ${bill.fences} fences and ${bill.gates} fence gates (each of one kind of the game's fences and fence_gates); you carry ${bill.carriedFences} fences and ${bill.carriedGates} fence gates: get_items fetches the rest, then ${kind === undefined ? "pen build" : `pen do:"build","size":${bill.size},"animal":"${kind}"`}.`;
  }
  return `- Pen: you have no pen${kind === undefined ? "" : ` for ${kind}`}; you carry the ${bill.fences} fences and ${bill.gates} fence gates a size ${bill.size} pen takes (fences for size ${bill.largest} at most).`;
}
