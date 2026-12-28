// What store_items says of a deposit whose window the server closed, into another bot's chest, the home's or the
// warehouse's, and the next store from there.
import assert from "node:assert/strict";
import test from "node:test";
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { stepSchema } from "../actions.ts";
import type { HomeRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { warehouseMember } from "../village/village-fixtures.test.ts";
import { claimWorld, granted, IN_HOUSE, onContainer, opened, type ClaimWorld } from "./claim-chest-fixtures.test.ts";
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

test("a put of which a part stayed in the bag as the window closed still says it could not put", async () => {
  const { world, board } = letIn();
  const error = closesWindow(world, 5);

  const result = await store(world, board);

  assert.ok(detailOf(result).includes(`could not put into "Theo"'s chest at x=40 y=64 z=0: ${error}`), detailOf(result));
});
