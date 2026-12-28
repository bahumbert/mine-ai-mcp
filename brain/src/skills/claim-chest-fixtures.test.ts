// A player's claim as `get_items` and `store_items` meet it (plan 2026-12-23-collab-s2a-chests Task 20): their claim rows, their
// chests in the world with what each holds, and the leave a yes in chat opened, which names no chest.
import assert from "node:assert/strict";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import type { ItemCount } from "../relations/types.ts";
import type { BlockArea, CarriedStack, Position } from "../runtime-client.ts";
import { UNKNOWN_BOX_KIND } from "../testing-block-facts.ts";
import { FakeRuntime } from "../testing.ts";
import { HOUSE_RECIPES } from "./skill-fixtures.test.ts";

/** Theo's claim: a house with its door at 40 64 -2; the home plot of that door reaches 10 blocks out on x and z. */
export const DOOR = { x: 40, y: 64, z: -2 };
/** Theo's chest inside the house. */
export const IN_HOUSE: Position = { x: 40, y: 64, z: 0 };
/** Theo's chest on the home plot, outside the house. */
export const ON_PLOT: Position = { x: 45, y: 64, z: -2 };
/** A chest inside Mallory's house, which stands on Theo's plot: the oldest structure holding a cell decides it. */
export const MALLORYS: Position = { x: 46, y: 64, z: -5 };

/** A row of `observed_claims` as `readChestFacts` reads it: `owner, kind, min x y z, max x y z, door x y z, claimed at`. */
export type ClaimRow = (string | number | null)[];

export const claimRow = (owner: string, min: Position, max: Position, door: Position | null, kind: "structure" | "area" = "structure"): ClaimRow =>
  [owner, kind, min.x, min.y, min.z, max.x, max.y, max.z, door?.x ?? null, door?.y ?? null, door?.z ?? null, "2026-12-23T10:00:00.000Z"];

export const THEOS_CLAIM = claimRow("Theo", { x: 38, y: 63, z: -2 }, { x: 42, y: 66, z: 2 }, DOOR);
const MALLORY_CLAIM = claimRow("Mallory", { x: 46, y: 63, z: -6 }, { x: 48, y: 66, z: -4 }, null);

const key = ({ x, y, z }: Position): string => `${x},${y},${z}`;

/** A chest of the fake world and what it holds, by item. */
export interface Chest {
  readonly at: Position;
  readonly holds: Readonly<Record<string, number>>;
}

export interface ClaimWorld {
  readonly runtime: FakeRuntime;
  /** What each chest holds now, by cell. */
  readonly held: Map<string, Map<string, number>>;
  /** The claim rows the data answers; a test empties or replaces them. */
  claims: ClaimRow[];
  /** The cells that are a half of a double chest: a look there answers 54 slots. A test gives both halves one contents map. */
  readonly doubles: Set<string>;
}

/** How far from the claim's door its chunks are loaded in the fake world: the bot at 0 64 0 starts with them unloaded. */
const LOADED_WITHIN = 24;

/**
 * A bot at 0 64 0 with Theo in the game. Theo's claim is 40 blocks off and unloaded until the bot walks there; `chests` stand
 * in it. A look into a chest answers what it holds, a withdraw moves it to the inventory and lowers the grant rows, a deposit
 * the other way. No chest of the bot's own is known.
 */
export function claimWorld(chests: readonly Chest[], inventory: readonly CarriedStack[] = []): ClaimWorld {
  const runtime = new FakeRuntime();
  const world: ClaimWorld = { runtime, held: new Map(chests.map(({ at, holds }) => [key(at), new Map(Object.entries(holds))])), claims: [THEOS_CLAIM, MALLORY_CLAIM], doubles: new Set() };
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.itemFamilies = { storage: ["chest", "trapped_chest", "barrel"] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [...inventory], players: [{ username: "Theo", position: null }] };
  for (const { at } of chests) runtime.world.set(key(at), "chest");
  answerData(world);
  unloadFarCells(runtime);
  answerChests(world);
  return world;
}

function answerData(world: ClaimWorld): void {
  const { runtime } = world;
  runtime.queryBotData = async (sql) => {
    runtime.queries.push(sql);
    if (sql.includes("FROM chest_grants")) return runtime.chestGrantRows;
    if (sql.includes("FROM observed_claims")) return world.claims;
    // What this bot saw in the chest it last opened: a bot lender is told it, a player is not.
    if (sql.includes("FROM observed_containers WHERE")) return [["overworld", "chest", 27, JSON.stringify(contentsOf(world, seenCell(sql))), "2026-12-27T10:00:00.000Z"]];
    return [];
  };
}

/** The cell a `seenChestSql` statement asks of, as the world keys its chests. */
const seenCell = (sql: string): string => ["x", "y", "z"].map((axis) => new RegExp(`block_${axis} = (-?\\d+)`, "u").exec(sql)?.[1]).join(",");

/** What the chest at `cell` holds, as a container row lists it. */
const contentsOf = ({ held }: ClaimWorld, cell: string) => [...(held.get(cell) ?? [])].filter(([, count]) => count > 0).map(([item, count], slot) => ({ slot, item, count }));

function unloadFarCells(runtime: FakeRuntime): void {
  const loaded = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max): Promise<BlockArea> => {
    const area = await loaded(min, max);
    const { x, z } = runtime.snapshot.position;
    if (Math.hypot(x - DOOR.x, z - DOOR.z) <= LOADED_WITHIN) return area;
    return { blocks: new Map([...area.blocks.keys()].map((cell) => [cell, "unloaded"])), kinds: { unloaded: UNKNOWN_BOX_KIND } };
  };
}

/** Each `use_container` answers from the chest it names. */
function answerChests(world: ClaimWorld): void {
  const { runtime, held } = world;
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input) => {
    if (tool === "use_container" && input.operation === "inspect") {
      const contents = contentsOf(world, key(input as unknown as Position));
      const slotCount = world.doubles.has(key(input as unknown as Position)) ? 54 : 27;
      runtime.succeedNext.use_container = { result: { container: { slotCount, contents } } };
    }
    return submit(tool, input);
  };
  runtime.succeedEffects.use_container = (input) => {
    const chest = held.get(key(input as unknown as Position));
    const sign = input.operation === "withdraw" ? 1 : -1;
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) {
      const moved = sign === 1 ? Math.min(count, chest?.get(item) ?? 0) : count;
      chest?.set(item, (chest.get(item) ?? 0) - sign * moved);
      runtime.addItem(item, sign * moved);
      runtime.chestGrantRows = runtime.chestGrantRows.map(([name, remaining, end]) => [name, name === item ? Math.max(0, remaining - moved) : remaining, end] as const);
    }
  };
}

/** The grant rows the runtime holds: what each item still allows. */
export function granted(runtime: FakeRuntime, left: Readonly<Record<string, number>>): void {
  runtime.chestGrantRows = Object.entries(left).map(([item, count]) => [item, count, "2999-01-01T00:00:00.000Z"] as const);
}

/** A board on which the player Theo said yes in chat to `self`'s ask: a leave that names no chest. */
export function playerLeave(self: string, items: readonly ItemCount[], op: "take" | "put" = "take", dimension = "minecraft:overworld"): ChestBoard {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join(self);
  const at = monotonicNow();
  board.post({ owner: "Theo", asker: self, ...(op === "put" && { op }), player: true, items, say: "May I?", postedAt: at, dimension });
  assert.equal(board.answer("Theo", self, { lend: "yes", places: [] }, at), true);
  return board;
}

/** Six chests of Theo's in the house beside {@link IN_HOUSE}: with it, seven chests nearer than {@link ON_PLOT}. */
export const SIX_MORE: readonly Position[] = [38, 39, 41, 42].map((x) => ({ x, y: 64, z: 0 })).concat([{ x: 40, y: 64, z: 1 }, { x: 40, y: 64, z: 2 }]);

/** Runs `then` as the `nth` `use_container` of `operation` is sent. */
export function onContainer(runtime: FakeRuntime, operation: string, nth: number, then: () => void): void {
  const submit = runtime.submit.bind(runtime);
  let sent = 0;
  runtime.submit = (tool, input) => {
    if (tool === "use_container" && input.operation === operation && ++sent === nth) then();
    return submit(tool, input);
  };
}

/** The `use_container` calls as `[operation, x, z]`. */
export const opened = (runtime: FakeRuntime): unknown[][] => runtime.submitted.filter((call) => call.tool === "use_container").map(({ input }) => [input.operation, input.x, input.z]);

export const carriedOf = (runtime: FakeRuntime, item: string): number => runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
