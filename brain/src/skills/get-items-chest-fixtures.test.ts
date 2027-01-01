// What the tests of get_items at chests share: a bot that knows the chests of the stock read's rows, a loan from Ayla,
// and the chests of both played by the one rig (`chest-fixtures`).
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestBoard, type ChestPlace } from "../relations/chest-board.ts";
import { FakeRuntime } from "../testing.ts";
import { contentsOf } from "../testing-containers.ts";
import { type Chest, chest, chestsOfRows, granted, playChests, seenCell } from "./chest-fixtures.test.ts";
import { HOUSE_RECIPES } from "./skill-fixtures.test.ts";

/** A row of the any-chest read: `x, y, z, block name, item, count`. */
export type Row = readonly [number, number, number, string, string, number];

/** The row of `observed_containers` of a chest opened, as it stands in the world: `dimension, block name, slot count, contents, time`; none for no chest. */
const seenRows = (chest: Chest | undefined) => (chest === undefined ? [] : [["overworld", "chest", chest.slots, JSON.stringify(contentsOf(chest.holds)), "2026-12-25T10:00:00.000Z"] as const]);

export const GET = (count: number) => ({ skill: "get_items" as const, items: [{ item: "oak_log", count }] });
export const GET_ITEM = (item: string, count: number) => ({ skill: "get_items" as const, items: [{ item, count }] });
export const GRANT = (item: string, remaining: number): readonly [string, number, string] => [item, remaining, "2099-01-01T00:00:00.000Z"];
export const place = (x: number, held: number, blockName = "chest"): ChestPlace => ({ x, y: 64, z: 0, blockName, items: [{ item: "bread", count: held }] });

/** The chests Ayla's yes named to each bot, which stand in its world as hers. */
const LENT = new WeakMap<FakeRuntime, Chest[]>();

/** A bot at 0 64 0 that knows these chests (the SQL answers every row, whatever the statement, but no claim or placed container), which hold what the rows say. */
export function chestRuntime(rows: readonly Row[], inventory: FakeRuntime["snapshot"]["inventory"] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory };
  const own = chestsOfRows(rows);
  const stands = (at: Chest["at"]) => (one: Chest) => one.at.x === at.x && one.at.y === at.y && one.at.z === at.z;
  // A chest Ayla lent is hers in the world, also where a row of the stock read names its cell.
  const chestAt = (at: Chest["at"]) => LENT.get(runtime)?.find(stands(at)) ?? own.find(stands(at));
  runtime.queryBotData = async (sql) => {
    runtime.queries.push(sql);
    if (sql.includes("FROM chest_grants")) return runtime.chestGrantRows;
    if (/FROM observed_claims|FROM placed_containers WHERE/u.test(sql)) return [];
    // What this bot saw in the chest it last opened.
    if (sql.includes("FROM observed_containers WHERE")) return seenRows(chestAt(seenCell(sql)));
    return rows;
  };
  // Every grant here is Ayla's.
  granted(runtime, {}, undefined, "Ayla");
  playChests(runtime, chestAt);
  return runtime;
}

/**
 * Ayla's answer to Tester's ask for bread, a yes that lends the chests `places`; the board the context carries. They stand
 * in the world of `runtime` as hers, holding what `holding` says where that is no longer what the yes named, unless `hers`
 * is false: the cells then hold what the bot's own rows say.
 */
export function lentBy(runtime: FakeRuntime, places: readonly ChestPlace[], hers = true, holding: readonly ChestPlace[] = places): ChestBoard {
  if (hers) LENT.set(runtime, holding.map(({ x, y, z, items }) =>({ ...chest({ x, y, z }, Object.fromEntries(items.map(({ item, count }) => [item, count]))), owner: "Ayla" })));
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Tester");
  board.post({ owner: "Ayla", asker: "Tester", items: [{ item: "bread", count: 8 }], say: "Could I take bread from your chest?", postedAt: monotonicNow(), dimension: "minecraft:overworld" });
  board.answer("Ayla", "Tester", { lend: "yes", places }, monotonicNow());
  return board;
}

/** The error the runtime gives a withdraw of a list that moved `moved` of the `asked` of one item. */
export const shortBatch = (item: string, asked: number, moved: number) => useContainerOutcomes.batchIncomplete([
  { status: "partial", item, requested: asked, transferred: moved, error: useContainerOutcomes.transferIncomplete("withdraw", moved, asked) },
]);

/** The error of a withdraw of a list whose chest holds none of its one item now. */
export const emptyBatch = (item: string, asked: number) => useContainerOutcomes.batchIncomplete([
  { status: "failed", item, requested: asked, transferred: 0, error: useContainerOutcomes.unavailable("withdraw", item, 0, asked) },
]);

/** The grant ledger goes down by what a withdraw a test scripts took (the rig does it for the ones it plays). */
export function spendGrant(runtime: FakeRuntime, item: string, count: number): void {
  runtime.chestGrantRows = runtime.chestGrantRows.map(([name, remaining, end]) => [name, name === item ? Math.max(0, remaining - count) : remaining, end] as const);
}

export const calls = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
export const carried = (runtime: FakeRuntime, item: string) => runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
export const detailOf = (result: { status: string; detail?: string }) => result.detail ?? "";

/** The stock reports a step makes, in order (plan 2026-12-23-relation-score-range-a2 Task 4). */
export function reports() {
  const took: { item: string; count: number }[][] = [];
  return { took, tookStock: (taken: readonly { item: string; count: number }[]) => took.push([...taken]) };
}
