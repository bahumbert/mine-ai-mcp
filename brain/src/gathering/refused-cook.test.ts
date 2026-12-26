// A round that hunts two items, one refused by a source no furnace takes (white_wool from sheep): the raw food the round got is still smelted (review s10 S1).
import assert from "node:assert/strict";
import test from "node:test";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { gatherMaterials, type GatherResult } from "./gather-materials.ts";
import { HostileInterruptions } from "./hostile-interruptions.ts";
import { FakeRuntime } from "../testing.ts";

const HOME = { x: 0, y: 64, z: 0 };
const REFUSAL = "[HUNT_TARGET_NOT_LOADED] No loaded sheep to hunt in sight after observing white_wool 0/4.";
// The real smelt_item code for a furnace transaction that stopped (src/actions/smelt-item/contract.ts `executionFailed`).
const SMELT_FAILURE = "[SMELT_EXECUTION_FAILED] The furnace transaction stopped: furnace closed.";
const TWO_ASKS = [{ item: "white_wool", count: 4 }, { item: "cooked_beef", count: 4 }];

/** A bot with coal and a furnace, a loaded cow (beef) and a loaded sheep (white wool), and cooked beef smelting from beef. */
function refusedWorld(fuel = 8): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.smelting = { cooked_beef: ["beef"] };
  runtime.mobDrops = {
    white_wool: [{ mob: "sheep", chance: 1, hostile: false, loaded: 1 }],
    beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }],
  };
  runtime.snapshot = { ...runtime.snapshot, inventory: [...(fuel > 0 ? [{ name: "coal", count: fuel }] : []), { name: "furnace", count: 1 }] };
  runtime.failNext.collect_mob_drop = { error: REFUSAL };
  return runtime;
}

const gather = (runtime: FakeRuntime, bill: readonly { item: string; count: number }[]) =>
  gatherMaterials({ ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) }, bill, "a test", HOME);
const submitted = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
const carried = (runtime: FakeRuntime, item: string) => runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
const sheepHunts = (runtime: FakeRuntime) => submitted(runtime, "collect_mob_drop").filter((input) => input.drop_name === "white_wool").length;

interface Row {
  readonly name: string;
  readonly world: () => FakeRuntime;
  readonly bill: readonly { item: string; count: number }[];
  readonly check: (runtime: FakeRuntime, result: GatherResult) => void;
}

const rows: readonly Row[] = [
  {
    name: "a refused white_wool hunt does not stop the smelt of the beef the same round got",
    world: () => refusedWorld(),
    bill: TWO_ASKS,
    check: (runtime, result) => {
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.deepEqual(submitted(runtime, "smelt_item").map((input) => [input.item_name, input.count]), [["beef", 4]]);
      assert.equal(carried(runtime, "cooked_beef"), 4);
      assert.equal(carried(runtime, "beef"), 0);
      assert.match(result.detail, /still missing 4 white_wool/u);
      assert.match(result.detail, /\[HUNT_TARGET_NOT_LOADED\]/u);
      assert.deepEqual(result.status === "failed" ? result.refused : undefined, ["white_wool"]);
      assert.equal(sheepHunts(runtime), 1, "the sheep hunt is sent once");
    },
  },
  {
    name: "a smelt that fails after a refused hunt is tried once, and the refusal is still named",
    world: () => {
      const runtime = refusedWorld();
      runtime.failNext.smelt_item = { error: SMELT_FAILURE };
      return runtime;
    },
    bill: TWO_ASKS,
    check: (runtime, result) => {
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.equal(submitted(runtime, "smelt_item").length, 1, "the failed smelt is tried once, not looped");
      assert.equal(sheepHunts(runtime), 1, "the sheep hunt is sent once");
      assert.match(result.detail, /\[SMELT_EXECUTION_FAILED\]/u);
      assert.match(result.detail, /\[HUNT_TARGET_NOT_LOADED\]/u);
      assert.deepEqual(result.status === "failed" ? result.refused : undefined, ["white_wool"]);
    },
  },
  {
    // No coal: the planner takes oak planks as the fuel, so the smelt still runs once. The exact call list is the bound.
    name: "with no fuel carried the round plans its own fuel, smelts once and does not loop",
    world: () => refusedWorld(0),
    bill: TWO_ASKS,
    check: (runtime, result) => {
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.deepEqual(runtime.submitted.map((call) => call.tool), ["collect_block", "collect_mob_drop", "collect_mob_drop", "smelt_item"]);
      assert.equal(carried(runtime, "cooked_beef"), 4);
      assert.equal(sheepHunts(runtime), 1, "the sheep hunt is sent once");
      assert.match(result.detail, /\[HUNT_TARGET_NOT_LOADED\]/u);
    },
  },
  {
    // Guard: nothing to smelt, so the refused hunt ends the gathering as before; no smelt and no second sheep hunt.
    name: "a refused white_wool hunt with no furnace job ends the gathering as before",
    world: () => refusedWorld(),
    bill: [{ item: "white_wool", count: 4 }],
    check: (runtime, result) => {
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.equal(submitted(runtime, "smelt_item").length, 0);
      assert.equal(sheepHunts(runtime), 1, "the sheep hunt is sent once");
      assert.match(result.detail, /\[HUNT_TARGET_NOT_LOADED\]/u);
    },
  },
];

for (const row of rows) {
  test(row.name, async () => {
    const runtime = row.world();
    const result = await gather(runtime, row.bill);
    row.check(runtime, result);
  });
}
