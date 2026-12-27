// Chests for brain tests, played over the shared runtime fake as the game moves items: a deposit and a withdraw move them
// whole, an inspect answers the slots, and a chest that is not there answers as a gone one.
import type { ForegroundState, KnownContainer, Position } from "../runtime-client.ts";
import { transfersOf } from "../testing-containers.ts";
import type { FakeRuntime } from "../testing.ts";

/** A chest of the world: what it holds and how many slots it has. */
export interface Chest { readonly at: Position; readonly holds: Map<string, number>; readonly slots: number }

export const chest = (at: Position, holds: Readonly<Record<string, number>> = {}, slots = 27): Chest => ({ at, holds: new Map(Object.entries(holds)), slots });

/** The row `known_containers` has of a chest. */
export const known = (world: Chest): KnownContainer => ({
  ...world.at, blockName: "chest", slotCount: world.slots, usedSlots: world.holds.size,
  items: [...world.holds].map(([item, count]) => ({ item, count })),
});

/** The items a transfer of `use_container` names. */
export const itemsOf = (input: Readonly<Record<string, unknown>>) => input.items as { item_name: string; count: number }[];

const key = (at: Position) => `${at.x},${at.y},${at.z}`;

/** Plays `use_container` over `chests`. A `failNext.use_container` set before the call answers instead. */
export function playChests(runtime: FakeRuntime, chests: readonly Chest[]): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input): Promise<ForegroundState> => {
    if (tool === "use_container") arm(runtime, chests.find((one) => key(one.at) === key(input as unknown as Position)), input);
    return submit(tool, input);
  };
}

function arm(runtime: FakeRuntime, at: Chest | undefined, input: Readonly<Record<string, unknown>>): void {
  delete runtime.succeedNext.use_container;
  if (at === undefined) {
    runtime.succeedNext.use_container = { result: { status: "failed" }, effect: () => {} };
    runtime.failNext.use_container ??= { error: "[CONTAINER_NOT_PRESENT] The loaded target block is air, not a supported location-owned container." };
    return;
  }
  const contents = [...at.holds].map(([item, count], slot) => ({ slot, item, count }));
  const effect = () => {
    if (input.operation === "inspect") return;
    for (const { item_name: item, count } of itemsOf(input)) {
      const moved = input.operation === "withdraw" ? Math.min(count, at.holds.get(item) ?? 0) : count;
      const left = (at.holds.get(item) ?? 0) + (input.operation === "withdraw" ? -moved : moved);
      if (left === 0) at.holds.delete(item);
      else at.holds.set(item, left);
      runtime.addItem(item, input.operation === "withdraw" ? moved : -moved);
    }
  };
  // A finished transfer says what moved; an inspect moves nothing.
  const moved = input.operation === "inspect" ? [] : itemsOf(input).map(({ item_name: item, count }) => ({ item, requested: count, transferred: input.operation === "withdraw" ? Math.min(count, at.holds.get(item) ?? 0) : count }));
  runtime.succeedNext.use_container = { result: { status: "succeeded", container: { blockName: "chest", slotCount: at.slots, contents, ...(moved.length > 0 && transfersOf(moved).container as object) } }, effect };
}
