// The smelt hands the run's signal to the furnace open, so a cancel reaches the window that open waits for (plan 2026-12-22-level6-leftovers-runtime, Task T8).
import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationRuntime } from "../../navigation/index.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { smeltItem, type SmeltItemDependencies } from "./index.js";

const navigation = {} as NavigationRuntime;

test("the furnace open is handed the run's signal, so a cancel can reach the window it waits for", async () => {
  const { bot } = createFakeBot({ version: "1.21.4", carried: { raw_iron: 3, coal: 1 }, cells: { "2,64,0": "furnace" } });
  const controller = new AbortController();
  let handed: unknown = "not handed";
  const dependencies: SmeltItemDependencies = {
    createMovements: () => ({}) as never,
    navigate: async () => ({ status: "completed", elapsedMs: 0 }),
    // The open stops here: the test reads the signal it was handed, and the smelt ends with the open's failure.
    openFurnace: async (_actor, _block, signal) => {
      handed = signal;
      throw new Error("the furnace open is stopped by the test");
    },
    now: () => performance.now(),
    pause: async () => undefined,
  };
  await smeltItem(bot, navigation, { itemName: "raw_iron", count: 1, fuelItemName: "coal", x: 2, y: 64, z: 0 }, { signal: controller.signal }, dependencies);
  assert.equal(handed, controller.signal);
});
