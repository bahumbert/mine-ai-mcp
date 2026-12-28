// Chests for brain tests, played over the shared runtime fake as `use_container` plays them: a slot holds one stack of the
// game's size, a transfer that moves less than asked is short with the runtime's own codes, another's chest is paid from
// its owner's take or put grant, and a chest that is not there answers as a gone one. Not modelled: the bag's 36 slots, a
// worn piece, a grant's end time, `organize` (answered as an inspect).
import { settleTransfers, type TransferExecution } from "#src/actions/use-container/attempt-counts.js";
import { parseUseContainerRequest, type RequestedContainerItem, useContainerOutcomes } from "#src/actions/use-container/contract.js";
import { stackSizeOf } from "../newest-registry.ts";
import type { ForegroundState, KnownContainer, Position } from "../runtime-client.ts";
import type { FakeRuntime } from "../testing.ts";

/** A chest of the world: what it holds, how many slots it has and, when it is another's, whose it is. */
export interface Chest { readonly at: Position; readonly holds: Map<string, number>; readonly slots: number; readonly owner?: string }

export const chest = (at: Position, holds: Readonly<Record<string, number>> = {}, slots = 27): Chest => ({ at, holds: new Map(Object.entries(holds)), slots });

/** How many of an item one slot holds: the game's stack size (an item no registry knows: 64). */
const stackOf = (item: string): number => stackSizeOf(item) ?? 64;

/** The chest's slots as an inspect lists them: one stack a slot. */
function contentsOf(holds: ReadonlyMap<string, number>): { slot: number; item: string; count: number }[] {
  const stacks = [...holds].flatMap(([item, total]) => Array.from({ length: Math.ceil(total / stackOf(item)) }, (_, index) => ({ item, count: Math.min(stackOf(item), total - index * stackOf(item)) })));
  return stacks.map((stack, slot) => ({ slot, ...stack }));
}

/** The row `known_containers` has of a chest. */
export const known = (world: Chest): KnownContainer => ({
  ...world.at, blockName: "chest", slotCount: world.slots, usedSlots: contentsOf(world.holds).length,
  items: [...world.holds].map(([item, count]) => ({ item, count })),
});

/** The items a transfer of `use_container` names. */
export const itemsOf = (input: Readonly<Record<string, unknown>>) => input.items as { item_name: string; count: number }[];

type GrantKind = "take" | "put";
type GrantRows = FakeRuntime["chestGrantRows"];
/** The put grant's rows where a test gives the two grants apart; else `chestGrantRows` answers both. */
const PUT_ROWS = new WeakMap<FakeRuntime, GrantRows>();
/** Whose grant the rows are, where not the player Theo's (`chestGrantRows` set by hand is his too). */
const GRANTOR = new WeakMap<FakeRuntime, string>();

/** The grant rows the runtime holds: what each item still allows of `owner`'s chests; `kind`: of that grant only, the other one's as it was. */
export function granted(runtime: FakeRuntime, left: Readonly<Record<string, number>>, kind?: GrantKind, owner = "Theo"): void {
  const rows = Object.entries(left).map(([item, count]) => [item, count, "2999-01-01T00:00:00.000Z"] as const);
  GRANTOR.set(runtime, owner);
  if (kind === "put") {
    PUT_ROWS.set(runtime, rows);
    return;
  }
  if (kind === "take" && !PUT_ROWS.has(runtime)) PUT_ROWS.set(runtime, runtime.chestGrantRows);
  if (kind === undefined) PUT_ROWS.delete(runtime);
  runtime.chestGrantRows = rows;
}

/** The rows of one grant of `owner`'s chests, as `queryBotData` answers them. */
export function grantRows(runtime: FakeRuntime, kind: GrantKind, owner: string): GrantRows {
  if (owner.toLowerCase() !== (GRANTOR.get(runtime) ?? "Theo").toLowerCase()) return [];
  return (kind === "put" ? PUT_ROWS.get(runtime) : undefined) ?? runtime.chestGrantRows;
}

/** `owner`'s grant pays `count` of `item`: its rows of that item go down, the first first. */
function spend(runtime: FakeRuntime, kind: GrantKind, owner: string, item: string, count: number): void {
  let owed = count;
  const rows = grantRows(runtime, kind, owner).map(([name, remaining, end]) => {
    const paid = name === item ? Math.min(remaining, owed) : 0;
    owed -= paid;
    return [name, remaining - paid, end] as const;
  });
  if (kind === "put" && PUT_ROWS.has(runtime)) PUT_ROWS.set(runtime, rows);
  else runtime.chestGrantRows = rows;
}

const key = (at: Position) => `${at.x},${at.y},${at.z}`;

/** Where a chest stands, or none: a list, or a world that judges it anew at each call. */
export type ChestsOfWorld = readonly Chest[] | ((at: Position) => Chest | undefined | Promise<Chest | undefined>);

/** What one call of `use_container` answers, and what it moves once it settles. */
interface Played {
  readonly status: "succeeded" | "partial" | "failed";
  readonly error: string | null;
  readonly result: Readonly<Record<string, unknown>>;
  readonly move: () => void;
}

const refused = (error: string): Played => ({ status: "failed", error, result: { status: "failed", error }, move: () => {} });

/** The refusal of a grant that does not cover every item asked (`grantShortfall`, `grant-use.ts`), or null. */
function grantShort(runtime: FakeRuntime, kind: GrantKind, owner: string, items: readonly RequestedContainerItem[], at: Position): string | null {
  const left = items.map(({ itemName: item, count }) => ({ item, count, remaining: grantRows(runtime, kind, owner).reduce((sum, [name, remaining]) => sum + (name === item ? remaining : 0), 0) }));
  if (left.every(({ count, remaining }) => remaining >= count)) return null;
  const allowed = left.filter(({ remaining }) => remaining > 0).map(({ item, remaining }) => `${remaining} ${item}`).join(", ");
  if (allowed === "") return (kind === "put" ? useContainerOutcomes.notYoursToPut : useContainerOutcomes.notYours)("chest", at, owner);
  return kind === "put" ? `you may put ${allowed} in ${JSON.stringify(owner)}'s chest` : `you may take ${allowed} from ${JSON.stringify(owner)}`;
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
    : { kind: "failed", clicked: moved > 0, cause: new Error(`destination full: the container has no free slot or partial ${item} stack left. Free a slot in the container or use another container, then deposit again.`) };
  return { execution: { itemName: item, count, available, attempt }, moved };
}

/** A deposit or a withdrawal over a chest: judged and counted as the runtime does, moved when the call settles. */
function transfer(runtime: FakeRuntime, world: Chest, operation: "deposit" | "withdraw", input: Readonly<Record<string, unknown>>): Played {
  const kind: GrantKind = operation === "deposit" ? "put" : "take";
  // The runtime's own parse: an item named twice is one item.
  const request = parseUseContainerRequest(input);
  if (request.operation !== "deposit" && request.operation !== "withdraw") throw new Error(`not a transfer: ${request.operation}`);
  const short = world.owner === undefined ? null : grantShort(runtime, kind, world.owner, request.items, request);
  if (short !== null) return refused(short);
  const holds = new Map(world.holds);
  const bag = new Map<string, number>();
  for (const { name, count } of runtime.snapshot.inventory) bag.set(name, (bag.get(name) ?? 0) + count);
  const runs = request.items.map((item) => moveOne(operation, holds, bag, world.slots, item));
  const transfers = settleTransfers(operation, runs.map((run) => run.execution), runs.map((run) => run.moved), () => null);
  // As `transferOutcome` (`transfer-result.ts`) judges a finished batch.
  const error = transfers.every(({ status }) => status === "succeeded") ? null : useContainerOutcomes.batchIncomplete(transfers);
  const status = error === null ? "succeeded" : transfers.some(({ transferred }) => transferred > 0) ? "partial" : "failed";
  const move = () => {
    for (const { execution: { itemName }, moved } of runs) {
      const delta = operation === "deposit" ? moved : -moved;
      const left = (world.holds.get(itemName) ?? 0) + delta;
      if (left === 0) world.holds.delete(itemName);
      else world.holds.set(itemName, left);
      runtime.addItem(itemName, -delta);
      if (world.owner !== undefined) spend(runtime, kind, world.owner, itemName, moved);
    }
  };
  const container = { operation, blockName: "chest", slotCount: world.slots, contents: contentsOf(holds), transfers };
  return { status, error, result: { status, ...(error !== null && { error }), container }, move };
}

function play(runtime: FakeRuntime, world: Chest | undefined, input: Readonly<Record<string, unknown>>): Played {
  if (world === undefined) return refused(useContainerOutcomes.unsupportedBlock("air"));
  if (input.operation === "deposit" || input.operation === "withdraw") return transfer(runtime, world, input.operation, input);
  const container = { operation: "inspect", blockName: "chest", slotCount: world.slots, contents: contentsOf(world.holds) };
  return { status: "succeeded", error: null, result: { status: "succeeded", container }, move: () => {} };
}

/**
 * Plays `use_container` over `chests`. A `failNext`, `succeedNext` or `failures` set by a test before the call answers
 * instead, and moves nothing. The items move in `succeedEffects.use_container`, so a test may wrap it.
 */
export function playChests(runtime: FakeRuntime, chests: ChestsOfWorld): void {
  const at = typeof chests === "function" ? chests : (cell: Position) => chests.find((one) => key(one.at) === key(cell));
  const moves = new WeakMap<Readonly<Record<string, unknown>>, () => void>();
  runtime.succeedEffects.use_container = (input) => moves.get(input)?.();
  // The answers armed here, told from a test's own.
  let armedSuccess: FakeRuntime["succeedNext"]["use_container"];
  let armedFailure: FakeRuntime["failNext"]["use_container"];
  const arm = async (input: Readonly<Record<string, unknown>>) => {
    const world = await at(input as unknown as Position);
    if (armedSuccess !== undefined && runtime.succeedNext.use_container === armedSuccess) delete runtime.succeedNext.use_container;
    if (armedFailure !== undefined && runtime.failNext.use_container === armedFailure) delete runtime.failNext.use_container;
    if (runtime.failNext.use_container !== undefined || runtime.succeedNext.use_container !== undefined) return;
    const played = play(runtime, world, input);
    moves.set(input, played.move);
    // Only a call that moves something: neither a look nor a failed one runs `succeedEffects`.
    const effect = () => { if (input.operation !== "inspect" && played.status !== "failed") runtime.succeedEffects.use_container?.(input); };
    if (played.status === "succeeded") armedSuccess = runtime.succeedNext.use_container = { result: played.result, effect };
    else if (runtime.failures.use_container === undefined) armedFailure = runtime.failNext.use_container = { error: played.error!, status: played.status, result: played.result, effect };
  };
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input): Promise<ForegroundState> => {
    if (tool === "use_container") await arm(input);
    return submit(tool, input);
  };
}
