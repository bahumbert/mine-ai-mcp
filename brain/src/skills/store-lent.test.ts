// What store_items says of a deposit whose window the server closed, into another bot's chest, the home's or the
// warehouse's, and the next store from there.
import assert from "node:assert/strict";
import test from "node:test";
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { stepSchema } from "../actions.ts";
import type { HomeRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestAsks } from "../relations/chest-asks.ts";
import { ChestBoard, leftToTake } from "../relations/chest-board.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { warehouseMember } from "../village/village-fixtures.test.ts";
import { claimRow, claimWorld, granted, IN_HOUSE, onContainer, opened, playerLeave, THEOS_CLAIM, type ClaimWorld } from "./claim-chest-fixtures.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const COBBLE = (count: number) => ({ name: "cobblestone", count });

/** Ayla with 8 cobblestone, and Theo's yes to 16 in the chest of his house. */
function letIn() {
  const world = claimWorld([{ at: IN_HOUSE, holds: {} }], [COBBLE(8)]);
  granted(world.runtime, { cobblestone: 16 });
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of ["Ayla", "Theo"]) board.join(name);
  const at = monotonicNow();
  board.post({ owner: "Theo", asker: "Ayla", op: "put", items: [{ item: "cobblestone", count: 16 }], say: "Room?", postedAt: at, dimension: "minecraft:overworld" });
  board.answer("Theo", "Ayla", { lend: "yes", places: [{ ...IN_HOUSE, blockName: "chest", items: [] }] }, at);
  return { world, board };
}

async function store(world: ClaimWorld, board: ChestBoard): Promise<SkillResult> {
  const step = stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }] });
  return runStep(step, contextFor(world.runtime, { self: "Ayla", home: () => null, chestBoard: board }));
}

const detailOf = (result: SkillResult): string => (result.status === "stopped" ? "" : result.detail);

/** The first deposit moves `count` of the 8 and then loses its window, as the runtime says it. */
function closesWindow({ runtime }: Pick<ClaimWorld, "runtime">, count: number) {
  const error = useContainerOutcomes.windowClosedOnDeposit(`${count} cobblestone`, true);
  onContainer(runtime, "deposit", 1, () => {
    runtime.failNext.use_container = { status: "partial", error, effect: () => runtime.addItem("cobblestone", -count) };
  });
  return error;
}

test("a put that all went in before the window closed says what is in and what to look at, not that it could not", async () => {
  const { world, board } = letIn();
  const error = closesWindow(world, 8);

  const result = await store(world, board);

  assert.equal(result.status, "done");
  const chest = `"Theo"'s chest at x=40 y=64 z=0`;
  assert.ok(detailOf(result).startsWith(`put 8 cobblestone in ${chest}; `), detailOf(result));
  assert.ok(detailOf(result).includes(`; ${chest}: ${error}`), detailOf(result));
  assert.doesNotMatch(detailOf(result), /could not put/u);
  // The next action from there, the chest gone as the text said it may be: it is said once, and not walked to again.
  world.held.clear();
  world.runtime.addItem("cobblestone", 4);
  const gone = await store(world, board);
  assert.equal(gone.status, "failed");
  assert.match(detailOf(gone), /CONTAINER_NOT_PRESENT/u);
  const before = opened(world.runtime).length;
  await store(world, board);
  assert.equal(opened(world.runtime).length, before);
});

/** A store into the bot's own chest and one into the village's warehouse, each with one chest standing. */
const OWN_STORES = [
  {
    to: "home", at: { x: 1, y: 64, z: -2 },
    bot: () => {
      const door = { x: 0, y: 64, z: 0 };
      const home: HomeRecord = { name: "your home", door, facing: "south", dimension: "overworld", min: { x: -2, y: 63, z: -4 }, max: { x: 2, y: 68, z: 0 }, house: { size: "small", style: "medieval", door, facing: "south", materials: {} } };
      return { runtime: new FakeRuntime(), extra: { home: () => home } };
    },
  },
  {
    to: "warehouse", at: { x: 1, y: 64, z: 14 },
    bot: () => {
      const { ayla } = warehouseMember();
      return { runtime: ayla.runtime, extra: { areas: ayla.memory.areas, villageMove: ayla.controller, home: () => ayla.memory.home } };
    },
  },
];

for (const { to, at, bot } of OWN_STORES) {
  test(`a store to the ${to} that all went in before the window closed is done and says to look at the chest; the next one with the chest gone fails at once`, async () => {
    const { runtime, extra } = bot();
    runtime.simulateInventory = true;
    runtime.snapshot = { ...runtime.snapshot, inventory: [COBBLE(8)], chestItem: "chest" };
    runtime.containers = [{ ...at, blockName: "chest", slotCount: 27, usedSlots: 0 }];
    runtime.world.set(`${at.x},${at.y},${at.z}`, "chest");
    const error = closesWindow({ runtime }, 8);
    const step = () => runStep(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }], to }), contextFor(runtime, { self: "Ayla", ...extra }));

    const result = await step();

    assert.equal(result.status, "done", detailOf(result));
    assert.ok(detailOf(result).includes(`; the chest at x=${at.x} y=${at.y} z=${at.z}: ${error}`), detailOf(result));
    runtime.addItem("cobblestone", 4);
    runtime.failNext.use_container = { error: useContainerOutcomes.unsupportedBlock("air") };
    const sent = runtime.submitted.filter((call) => call.tool === "use_container").length;
    const gone = await step();
    assert.equal(gone.status, "failed");
    assert.match(detailOf(gone), /CONTAINER_NOT_PRESENT/u);
    assert.equal(runtime.submitted.filter((call) => call.tool === "use_container").length, sent + 1);
  });
}

for (const { to, at, bot } of OWN_STORES) {
  test(`a store to the ${to} that fails after a closed window still says to look at that chest`, async () => {
    const { runtime, extra } = bot();
    runtime.simulateInventory = true;
    runtime.snapshot = { ...runtime.snapshot, inventory: [COBBLE(8), { name: "chest", count: 1, families: ["storage"] }], chestItem: "chest" };
    runtime.containers = [{ ...at, blockName: "chest", slotCount: 27, usedSlots: 0 }];
    runtime.world.set(`${at.x},${at.y},${at.z}`, "chest");
    const error = closesWindow({ runtime }, 5);
    runtime.failures.place_block = "[PLACE_FAILED] the block did not appear";

    const result = await runStep(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }], to }), contextFor(runtime, { self: "Ayla", ...extra }));

    assert.equal(result.status, "failed", detailOf(result));
    assert.equal(detailOf(result).split(`the chest at x=${at.x} y=${at.y} z=${at.z}: ${error}`).length, 2, detailOf(result));
  });
}

/** Mia's house next door: the other owner an offer of room could name. */
const MIAS_HOUSE = { owner: "Mia", kind: "structure" as const, own: false, claimedAt: "2026-12-23T10:00:00.000Z", min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 }, door: null };
/** Theo's chest with every slot taken by what the leave does not name. */
const FULL = { dirt: 27 * 64 };

/** Each way Theo's one chest can take nothing, and the `use_container` calls of three stores. */
const SHUT: readonly { chest: string; holds: Record<string, number>; arrange: (world: ClaimWorld) => void; calls: number }[] = [
  { chest: "full", holds: FULL, arrange: () => {}, calls: 2 },
  { chest: "gone as it is opened", holds: {}, arrange: (world) => world.held.clear(), calls: 1 },
  { chest: "broken, so no chest of theirs is found", holds: {}, arrange: (world) => { world.held.clear(); world.runtime.world.clear(); }, calls: 0 },
];

for (const { chest, holds, arrange, calls } of SHUT) {
  // A bot's yes names the chest, so the broken one is the gone one there.
  for (const lender of chest.startsWith("broken") ? ["player"] : ["bot", "player"]) {
    test(`a ${lender}'s put leave whose chest is ${chest}: it ends at the next settle, is walked to no more and another owner can be asked`, async () => {
      const world = claimWorld([{ at: IN_HOUSE, holds }], [COBBLE(8)]);
      granted(world.runtime, { cobblestone: 8 });
      const board = lender === "player" ? playerLeave("Ayla", [{ item: "cobblestone", count: 8 }], "put") : letIn().board;
      board.join("Mia");
      const chests = new ChestAsks({ self: "Ayla", board, runtime: world.runtime, grantMinutes: 10, now: monotonicNow, isOnline: () => true, isAgent: (name) => name !== "Theo", score: async () => {}, log: () => {} });
      await chests.settle();
      arrange(world);

      await store(world, board);
      await chests.settle();
      const walked = world.runtime.submitted.length;
      const offer = chests.offer([MIAS_HOUSE], world.runtime.snapshot, [], "put");
      const lines = await chests.lines(undefined);
      await store(world, board);
      await store(world, board);

      assert.deepEqual([board.loansTo("Ayla"), offer?.owner, lines.states], [[], "Mia", []]);
      assert.deepEqual([opened(world.runtime).length, world.runtime.submitted.length], [calls, walked]);
      assert.equal(world.runtime.chestAccesses.at(-1)?.operation, "revoke");
    });
  }
}

const leftOf = (board: ChestBoard): number[] => board.loansTo("Ayla").flatMap((loan) => leftToTake(loan).map(({ count }) => count));

// After the 8 are in: 26 of 27 slots taken, or 27 with the cobblestone's stack short.
for (const [what, holds] of [["a free slot", { dirt: 25 * 64, cobblestone: 56 }], ["a short stack of the item", { dirt: 26 * 64, cobblestone: 32 }]] as const) {
  test(`a put leave whose chest still has ${what} after the put stays`, async () => {
    const { world, board } = letIn();
    for (const [item, count] of Object.entries(holds)) world.held.get("40,64,0")!.set(item, count);

    await store(world, board);

    assert.deepEqual(leftOf(board), [8]);
  });
}

test("a put leave whose claim cannot be walked to stays", async () => {
  const world = claimWorld([{ at: IN_HOUSE, holds: {} }], [COBBLE(8)]);
  granted(world.runtime, { cobblestone: 8 });
  world.runtime.failNext.navigate = { error: "[NAVIGATE_NO_PATH] no way there" };
  const board = playerLeave("Ayla", [{ item: "cobblestone", count: 8 }], "put");

  await store(world, board);

  assert.deepEqual(leftOf(board), [8]);
});

/** Another house of Theo's, its door at `x`. Cells are loaded within 24 blocks of his first door (x 40) only. */
const secondClaim = (x: number) => claimRow("Theo", { x: x - 2, y: 63, z: -2 }, { x: x + 2, y: 66, z: 2 }, { x, y: 64, z: -2 });

for (const { other, at, left } of [
  { other: "none", at: null, left: [] },
  { other: "one farther off, not looked at yet", at: 52, left: [64] },
  { other: "a nearer one that is not loaded", at: 10, left: [64] },
]) {
  test(`a player's put leave whose chest this put fills, their other claim ${other}: ${left.length === 0 ? "it ends" : "it stays"}`, async () => {
    const world = claimWorld([{ at: IN_HOUSE, holds: { dirt: 26 * 64 } }, ...(at === null ? [] : [{ at: { x: at, y: 64, z: 0 }, holds: {} }])], [COBBLE(64)]);
    world.claims = [THEOS_CLAIM, ...(at === null ? [] : [secondClaim(at)])];
    granted(world.runtime, { cobblestone: 128 });
    const board = playerLeave("Ayla", [{ item: "cobblestone", count: 128 }], "put");

    await store(world, board);

    assert.deepEqual([world.held.get("40,64,0")!.get("cobblestone"), leftOf(board)], [64, left]);
  });
}

for (const { to, at, bot } of OWN_STORES) {
  test(`a store to the ${to} that fails as the window closes says it once, with the chest it was`, async () => {
    const { runtime, extra } = bot();
    runtime.simulateInventory = true;
    runtime.snapshot = { ...runtime.snapshot, inventory: [COBBLE(8)], chestItem: "chest" };
    runtime.containers = [{ ...at, blockName: "chest", slotCount: 27, usedSlots: 0 }];
    runtime.world.set(`${at.x},${at.y},${at.z}`, "chest");
    const error = useContainerOutcomes.windowClosedOnDeposit("nothing", true);
    runtime.failNext.use_container = { error };

    const result = await runStep(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }], to }), contextFor(runtime, { self: "Ayla", ...extra }));

    assert.equal(result.status, "failed", detailOf(result));
    assert.ok(detailOf(result).includes(`the chest at x=${at.x} y=${at.y} z=${at.z}: ${error}`), detailOf(result));
    assert.equal(detailOf(result).split(error).length, 2, detailOf(result));
  });
}

test("a put of which a part stayed in the bag as the window closed still says it could not put", async () => {
  const { world, board } = letIn();
  const error = closesWindow(world, 5);

  const result = await store(world, board);

  assert.ok(detailOf(result).includes(`could not put into "Theo"'s chest at x=40 y=64 z=0: ${error}`), detailOf(result));
});
