// The one chest rig of the brain tests (chest-fixtures, used by claim-chest-fixtures too): it refuses, fills and answers
// "partial" as `use_container` does (review scenes S2).
import assert from "node:assert/strict";
import test from "node:test";
import { useContainerOutcomes } from "#src/actions/use-container/contract.js";
import type { CarriedStack, Position } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { chest, type Chest, granted, known, playChests } from "./chest-fixtures.test.ts";
import { claimWorld, IN_HOUSE } from "./claim-chest-fixtures.test.ts";

const AT: Position = { x: 2, y: 64, z: 2 };

function rig(chests: readonly Chest[], inventory: readonly CarriedStack[] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [...inventory] };
  playChests(runtime, chests);
  return runtime;
}

/** One `use_container` call, as settled. */
async function use(runtime: FakeRuntime, operation: "inspect" | "deposit" | "withdraw", items: readonly [string, number][] = [], at: Position = AT) {
  const answer = await runtime.submit("use_container", { operation, ...at, ...(operation !== "inspect" && { items: items.map(([item_name, count]) => ({ item_name, count })) }) });
  if (answer.state !== "settled") throw new Error("expected a settled answer");
  const container = answer.result?.container as { transfers?: { item: string; requested: number; transferred: number; status: string }[]; contents?: unknown[] } | undefined;
  return { status: answer.status, error: answer.error, moved: container?.transfers?.map((t) => [t.item, t.transferred, t.requested]), contents: container?.contents };
}

const bag = (runtime: FakeRuntime) => Object.fromEntries(runtime.snapshot.inventory.map(({ name, count }) => [name, count]));

test("a withdraw of more than the chest holds is partial, with the runtime's code and the true count", async () => {
  const world = chest(AT, { bread: 2 });
  const runtime = rig([world]);
  const answer = await use(runtime, "withdraw", [["bread", 5]]);
  assert.equal(answer.status, "partial");
  assert.match(String(answer.error), /^\[CONTAINER_BATCH_INCOMPLETE\] Observed item transfers: bread 2\/5 \(\[CONTAINER_WITHDRAW_SHORTAGE\]/u);
  assert.deepEqual(answer.moved, [["bread", 2, 5]]);
  assert.deepEqual([bag(runtime), [...world.holds]], [{ bread: 2 }, []]);
  const none = await use(runtime, "withdraw", [["bread", 1]]);
  assert.deepEqual([none.status, none.moved], ["failed", [["bread", 0, 1]]]);
});

test("a deposit fills the part stacks and free slots and no more; what found no room is short", async () => {
  const world = chest(AT, { cobblestone: 60 }, 1);
  const runtime = rig([world], [{ name: "cobblestone", count: 10 }, { name: "dirt", count: 3 }]);
  const answer = await use(runtime, "deposit", [["cobblestone", 10], ["dirt", 3]]);
  assert.equal(answer.status, "partial");
  assert.match(String(answer.error), /destination full: the container has no free slot or partial cobblestone stack left/u);
  assert.deepEqual(answer.moved, [["cobblestone", 4, 10], ["dirt", 0, 3]]);
  assert.deepEqual([bag(runtime), [...world.holds]], [{ cobblestone: 6, dirt: 3 }, [["cobblestone", 64]]]);
  const full = await use(runtime, "deposit", [["dirt", 3]]);
  assert.equal(full.status, "failed");
});

test("a deposit of more than is carried puts what is carried", async () => {
  const runtime = rig([chest(AT)], [{ name: "bread", count: 2 }]);
  const answer = await use(runtime, "deposit", [["bread", 5]]);
  assert.deepEqual([answer.status, answer.moved, bag(runtime)], ["partial", [["bread", 2, 5]], {}]);
});

test("a slot holds one stack of the game's size, in the answer and in the known row", async () => {
  const world = chest(AT, { cobblestone: 130, iron_axe: 2 });
  const answer = await use(rig([world]), "inspect");
  assert.deepEqual(answer.contents, [
    { slot: 0, item: "cobblestone", count: 64 }, { slot: 1, item: "cobblestone", count: 64 }, { slot: 2, item: "cobblestone", count: 2 },
    { slot: 3, item: "iron_axe", count: 1 }, { slot: 4, item: "iron_axe", count: 1 },
  ]);
  assert.equal(known(world).usedSlots, 5);
});

test("another's chest refuses the whole call when the grant does not cover every item, and spends what moved when it does", async () => {
  const world = { ...chest(AT, { bread: 9, torch: 9 }), owner: "Theo" };
  const runtime = rig([world], [{ name: "bread", count: 1 }]);
  const none = await use(runtime, "withdraw", [["bread", 1]]);
  assert.deepEqual([none.status, none.error], ["failed", useContainerOutcomes.notYours("chest", AT, "Theo")]);
  granted(runtime, { bread: 3 });
  const short = await use(runtime, "withdraw", [["bread", 2], ["torch", 1]]);
  assert.deepEqual([short.status, short.error], ["failed", 'you may take 3 bread from "Theo"']);
  assert.deepEqual([[...world.holds], bag(runtime)], [[["bread", 9], ["torch", 9]], { bread: 1 }]);
  assert.equal((await use(runtime, "withdraw", [["bread", 2]])).status, "succeeded");
  assert.deepEqual(runtime.chestGrantRows.map(([item, left]) => [item, left]), [["bread", 1]]);
});

test("a take grant opens no deposit and a put grant no withdraw", async () => {
  const world = { ...chest(AT, { bread: 9 }), owner: "Theo" };
  const runtime = rig([world], [{ name: "bread", count: 4 }]);
  granted(runtime, { bread: 3 }, "take");
  const put = await use(runtime, "deposit", [["bread", 1]]);
  assert.deepEqual([put.status, put.error], ["failed", useContainerOutcomes.notYoursToPut("chest", AT, "Theo")]);
  granted(runtime, { bread: 3 }, "put");
  assert.equal((await use(runtime, "withdraw", [["bread", 4]])).error, 'you may take 3 bread from "Theo"', "the take rows are as they were");
  assert.equal((await use(runtime, "deposit", [["bread", 4]])).error, 'you may put 3 bread in "Theo"\'s chest');
  assert.equal((await use(runtime, "deposit", [["bread", 3]])).status, "succeeded");
});

test("a chest in a player's claim is theirs on the claim world too: nothing moves without a grant", async () => {
  const { runtime, held } = claimWorld([{ at: IN_HOUSE, holds: { bread: 6 } }]);
  const answer = await use(runtime, "withdraw", [["bread", 2]], IN_HOUSE);
  assert.deepEqual([answer.status, answer.error], ["failed", useContainerOutcomes.notYours("chest", IN_HOUSE, "Theo")]);
  assert.deepEqual([...held.values()].map((holds) => [...holds]), [[["bread", 6]]]);
});

test("a chest that is not there answers as a gone one, and a test's own failure answers instead of the chest", async () => {
  const world = chest(AT, { bread: 2 });
  const runtime = rig([world]);
  const gone = await use(runtime, "withdraw", [["bread", 1]], { x: 9, y: 64, z: 9 });
  assert.deepEqual([gone.status, gone.error], ["failed", useContainerOutcomes.unsupportedBlock("air")]);
  runtime.failNext.use_container = { error: "scripted" };
  assert.equal((await use(runtime, "withdraw", [["bread", 1]])).error, "scripted");
  runtime.failures.use_container = "scripted for good";
  assert.equal((await use(runtime, "withdraw", [["bread", 5]])).error, "scripted for good");
  delete runtime.failures.use_container;
  assert.deepEqual([...world.holds], [["bread", 2]], "a scripted failure moved nothing");
});
