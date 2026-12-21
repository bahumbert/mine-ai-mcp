// The crafting windows a resumed craft request counted before it ended stay on its result, whichever way the next attempt ends.
import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationRuntime } from "../../navigation/index.js";
import {
  craftingBot,
  opensTableWindowDuringCraft,
  reflexAfterCrafts,
  TEMPORARY_TABLE_POSITION,
  tableOperations,
} from "../../test-support/crafting.js";
import { createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import type { WorkstationOperations } from "../temporary-workstation.js";
import { beginCraftItem, type CraftItemRequest } from "./index.js";

const navigation = {} as NavigationRuntime;
type Scene = ReturnType<typeof craftingBot>;

/** Two stone pickaxes: each is one table craft with its own window. */
const TWO_PICKAXES: CraftItemRequest = { items: [{ itemName: "stone_pickaxe", count: 2 }] };
const ONE_WINDOW = { opens: 1, waitTicksMax: 0 };

/**
 * Attempt 1 crafts one pickaxe on the table in reach (one window) and a reflex aborts it; `arrange` changes the world;
 * attempt 2 is the result, with the `windowOpen` listeners the two attempts left on the bot.
 */
async function secondAttemptAfter(
  { bot }: Scene,
  request: CraftItemRequest,
  arrange: () => void,
  operations?: WorkstationOperations,
  settle: <Value>(attempt: Promise<Value>) => Promise<Value> = (attempt) => attempt,
) {
  opensTableWindowDuringCraft(bot);
  const [first] = reflexAfterCrafts(bot, [1]);
  const added = listenersAddedSince(bot);
  const run = beginCraftItem(bot, navigation, request, () => {}, undefined, operations);
  await assert.rejects(run(first!), /reflex took the body/);
  arrange();
  const result = await settle(run({ signal: new AbortController().signal }));
  return { result, windowListeners: added("windowOpen") };
}

// Each row ends the resumed attempt at a different return of craftBatch; the window of attempt 1 is the same on all.
// Not rate-bound: no server wait is reached on these paths (the window wait itself is tested at both rates in crafting.test.ts).
const endings: readonly {
  readonly name: string;
  readonly error: RegExp;
  readonly scene: () => Scene;
  /** Changes the world between the attempts; a returned check runs on the result and shows the row reached its return. */
  readonly arrange: (scene: Scene) => void | (() => void);
}[] = [
  {
    // A registry that lost the item between attempts: no live path (an unknown name fails the first attempt), the return still carries what was counted.
    name: "the item is unknown at the resume",
    error: /UNKNOWN_CRAFT_ITEMS/,
    scene: () => craftingBot({ cobblestone: 6, stick: 4 }, true),
    arrange: ({ bot }) => {
      const { stone_pickaxe: _gone, ...itemsByName } = bot.registry.itemsByName;
      Object.assign(bot, { registry: { ...bot.registry, itemsByName } });
    },
  },
  {
    // The cobblestone is gone before the resume plans: the first plan of the batch is short.
    name: "the materials are gone before the resume plans",
    error: /CRAFT_MATERIALS_MISSING/,
    scene: () => craftingBot({ cobblestone: 6, stick: 4 }, true),
    arrange: ({ bot, counts }) => {
      counts.set(bot.registry.itemsByName.cobblestone!.id, 0);
    },
  },
  {
    // No table in reach or carried and no planks to make one: the station's own plan fails.
    name: "no table can be prepared for the rest",
    error: /No crafting table is in reach or carried[\s\S]*CRAFT_MATERIALS_MISSING/,
    scene: () => craftingBot({ cobblestone: 6, stick: 4 }, true),
    arrange: ({ bot }) => {
      bot.findBlocks = () => [];
    },
  },
  {
    // The table made for the batch cannot be crafted: the station fails after its plan was ready.
    name: "the table made for the batch fails to craft",
    error: /CRAFT_EXECUTION_FAILED[\s\S]*boom/,
    scene: () => craftingBot({ cobblestone: 6, stick: 4, oak_planks: 4 }, true),
    arrange: ({ bot }) => {
      bot.findBlocks = () => [];
      const original = bot.craft.bind(bot);
      bot.craft = async (recipe, ...rest) => {
        if (bot.registry.items[recipe.result.id]?.name === "crafting_table") throw new Error("boom");
        return original(recipe, ...rest);
      };
    },
  },
  {
    // The cobblestone goes while the station looks for the table (a reflex dropped it): the second plan is short.
    name: "the materials are gone once the station is ready",
    error: /CRAFT_MATERIALS_MISSING/,
    scene: () => craftingBot({ cobblestone: 6, stick: 4 }, true),
    arrange: ({ bot, counts }) => {
      // The station looks for its table with `findBlocks`, and that search counts.
      const originalFindBlocks = bot.findBlocks.bind(bot);
      let looks = 0;
      bot.findBlocks = (...argumentsValue) => {
        looks += 1;
        counts.set(bot.registry.itemsByName.cobblestone!.id, 0);
        return originalFindBlocks(...argumentsValue);
      };
      // The station looks for its table only once the first plan was ready: a short first plan would never get here.
      return () => assert.equal(looks, 1, "the station looked for the table, so the second plan is the one that failed");
    },
  },
];

for (const { name, error, scene: sceneOf, arrange } of endings) {
  test(`a resumed request ends with the table window of the aborted attempt when ${name}`, async () => {
    const scene = sceneOf();
    const checks: (() => void)[] = [];
    const { result, windowListeners } = await secondAttemptAfter(scene, TWO_PICKAXES, () => {
      const check = arrange(scene);
      if (typeof check === "function") checks.push(check);
    });

    assert.notEqual(result.status, "succeeded");
    assert.match(String((result as { error?: string }).error), error);
    assert.deepEqual(result.craft.tableWindow, ONE_WINDOW, "the window of attempt 1 is on the result of attempt 2");
    for (const check of checks) check();
    assert.equal(windowListeners, 0, "no windowOpen listener is left on the bot");
  });
}

// Rate-bound: a held table that the server shows gone is known only 40 server ticks after the send (`heldWorkstation`).
for (const ticksPerSecond of [20, 10]) {
  test(`a resumed temporary-table request whose table is gone ends with the table window of the aborted attempt (${ticksPerSecond} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const scene = craftingBot({ crafting_table: 1, cobblestone: 6, stick: 4 }, false, [], { clock, server: { ticksPerSecond } });
    const { bot, counts, harness } = scene;
    const calls: string[] = [];
    const operations = tableOperations(bot, harness.world, counts, calls);

    const { result, windowListeners } = await secondAttemptAfter(
      scene,
      { ...TWO_PICKAXES, temporaryWorkstation: true },
      () => {
        // The server shows the table gone: the cell the placement set is air again.
        harness.world.setCell(TEMPORARY_TABLE_POSITION, "air");
      },
      operations,
      (attempt) => clock.settle(attempt, 10_000),
    );

    assert.match(String((result as { error?: string }).error), /WORKSTATION_NOT_CARRIED/);
    assert.deepEqual(result.craft.tableWindow, ONE_WINDOW);
    assert.deepEqual(calls, ["place"], "the table was placed once, by attempt 1");
    assert.equal(windowListeners, 0, "no windowOpen listener is left on the bot");
    assert.equal(clock.pendingGlobalTimers(), 0, "the 40-tick wait left no timer");
  });
}
