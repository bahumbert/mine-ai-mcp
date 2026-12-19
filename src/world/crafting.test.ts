import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { getEventListeners } from "node:events";
import { Vec3 } from "vec3";
import { craftingBot, craftingTableWindow } from "../test-support/crafting.js";
import { type FakeClock, createFakeClock, flush, listenersAddedSince } from "../test-support/fake-bot/index.js";
import { planCraftingFromInventory } from "../utils/craft-plan.js";
import { type PendingNativeCrafts, type TableWindowTally, executeCraftPlan, newPendingNativeCrafts, newTableWindowTally } from "./crafting.js";

test("a full inventory refuses the first planks application before its output would be dropped", async () => {
  const { bot, craftCalls, counts } = craftingBot({ cobblestone: 35 * 64, oak_log: 2 });
  const target = bot.registry.itemsByName.oak_planks!;
  const plan = planCraftingFromInventory(bot, [{ id: target.id, name: target.name, count: 8 }]);
  assert.equal(plan.kind, "ready");
  const result = await executeCraftPlan(bot, plan.applications, null);
  assert.equal(result.kind, "failed");
  assert.match(String(result.cause), /execution needs inventory room.*oak_planks/);
  assert.equal(counts.get(bot.registry.itemsByName.oak_log!.id), 2);
  assert.deepEqual(craftCalls, []);
});

const capacityControls: readonly Readonly<Record<string, number>>[] = [
  { cobblestone: 34 * 64, oak_log: 2 },
  { cobblestone: 35 * 64, oak_log: 1 },
  { cobblestone: 34 * 64, oak_log: 2, oak_planks: 60 },
  // A renamed partial stack does not take the plain output, but an empty slot still does.
  { cobblestone: 33 * 64, oak_log: 2, renamed_oak_planks: 60 },
];
for (const carried of capacityControls) {
  test(`one application can store planks with ${JSON.stringify(carried)}`, async () => {
    const { bot, craftCalls } = craftingBot(carried);
    const target = bot.registry.itemsByName.oak_planks!;
    const selected = bot.recipesAll(target.id, null, null)[0]!;
    assert.deepEqual(await executeCraftPlan(bot, [{ recipe: selected, applications: 1 }], null), {
      kind: "completed",
      completedSteps: 1,
    });
    assert.deepEqual(craftCalls, ["oak_planks"]);
  });
}

test("renamed planks do not make room for plain planks: the output of a craft with no empty slot is refused before it would be dropped", async () => {
  const { bot, craftCalls } = craftingBot({ cobblestone: 34 * 64, oak_log: 2, renamed_oak_planks: 60 });
  const selected = bot.recipesAll(bot.registry.itemsByName.oak_planks!.id, null, null)[0]!;
  const result = await executeCraftPlan(bot, [{ recipe: selected, applications: 1 }], null);
  assert.equal(result.kind, "failed");
  assert.match(String((result as { cause: unknown }).cause), /execution needs inventory room.*oak_planks/);
  assert.deepEqual(craftCalls, []);
});

// The native craft lifetime (Mineflayer patch craft-lifetime.js) is a controlled promise here: orchestration of the executor, no Minecraft answer.
type Output = { readonly id: number; readonly count: number };
type NativeOptions = { readonly signal?: AbortSignal; readonly onCrafted?: (output: Output) => void };
type Bot = ReturnType<typeof craftingBot>["bot"];
type OpenWindow = NonNullable<Bot["currentWindow"]>;
/** A real prismarine window, the kind a successor's chest opens. */
const chestWindow = (bot: Bot) =>
  createRequire(import.meta.url)("prismarine-windows")(bot.version).createWindow(7, "minecraft:generic_9x3", "Chest", 27) as OpenWindow;
const oneApplication = (bot: Bot) => [
  { recipe: bot.recipesAll(bot.registry.itemsByName.oak_planks!.id, null, null)[0]!, applications: 1 },
];

/** Native `craft` calls the test settles by hand. A settled call "clicks" only while the signal it was given has not aborted, as the lifetime permits. */
function holdNativeCrafts(bot: Bot) {
  const held: { options: NativeOptions | undefined; settle: (error?: Error) => void }[] = [];
  const clicksAfterAbort: string[] = [];
  const craft = (_recipe: unknown, _count: number, _table: unknown, options?: NativeOptions) =>
    new Promise<void>((resolve, reject) =>
      held.push({
        options,
        settle: (error) => {
          if (!options?.signal?.aborted) clicksAfterAbort.push("the old native call clicked after its attempt aborted");
          if (error) reject(error);
          else resolve();
        },
      }),
    );
  Object.assign(bot, { craft });
  return { held, clicksAfterAbort };
}

/** `closeWindow` as `inventory.js:469` does it: a packet for that window id, and whatever window was current is gone. */
function recordClosedWindows(bot: Bot) {
  const closed: number[] = [];
  Object.assign(bot, {
    closeWindow: async (window: { id: number }) => {
      closed.push(window.id);
      bot.currentWindow = null;
    },
  });
  return closed;
}

const abortReasons = ["request cancelled", "active run cancelled", "reflex took the body"];

for (const reason of abortReasons) {
  test(`after "${reason}" the old native craft is invalidated at once: it clicks nothing, the attempt ends with the reason`, async () => {
    const { bot } = craftingBot({ oak_log: 1 });
    const { held, clicksAfterAbort } = holdNativeCrafts(bot);
    const pending = newPendingNativeCrafts();
    const attempt = new AbortController();
    const running = executeCraftPlan(bot, oneApplication(bot), null, attempt.signal, undefined, pending);
    attempt.abort(new Error(reason));
    await assert.rejects(running, new RegExp(reason));
    assert.equal(pending.settling.size, 1, "the abandoned call is kept for the resume");
    held[0]!.settle(new Error("Crafting was abandoned (cancelled or disconnected): it sends no more inventory clicks"));
    await flush();
    assert.deepEqual([clicksAfterAbort, pending.settling.size, getEventListeners(attempt.signal, "abort").length], [[], 0, 0]);
  });
}

for (const aborted of [true, false]) {
  test(`a player-window close that throws does not replace ${aborted ? "the abort reason" : "the result"}: tried once, the grid still kept for the resume`, async () => {
    const { bot } = craftingBot({ oak_log: 1 });
    const { held } = holdNativeCrafts(bot);
    const closeAttempts: number[] = [];
    const pending = newPendingNativeCrafts();
    const attempt = new AbortController();
    const running = executeCraftPlan(bot, oneApplication(bot), null, attempt.signal, undefined, pending);
    // After the initial cleanup: a lost connection makes the socket write throw.
    Object.assign(bot, {
      closeWindow: (window: { id: number }) => {
        closeAttempts.push(window.id);
        throw new Error("socket ended");
      },
    });
    if (aborted) attempt.abort(new Error("reflex took the body"));
    else held[0]!.settle();
    if (aborted) await assert.rejects(running, /reflex took the body/);
    else assert.equal((await running).kind, "completed");
    assert.deepEqual([closeAttempts, pending.gridAbandoned], [[0], aborted]);
  });
}

for (const reason of [abortReasons[0]!, abortReasons[2]!]) {
  for (const successorOpen of [false, true]) {
    test(`after "${reason}" ${successorOpen ? "a container that replaced the window while the old call was awaited gets no close" : "the executor closes the player window once"}; nothing is credited`, async () => {
      const { bot } = craftingBot({ oak_log: 1 });
      const { held } = holdNativeCrafts(bot);
      const closed = recordClosedWindows(bot);
      const credited: Output[] = [];
      const attempt = new AbortController();
      const successor = chestWindow(bot);
      // Registered before the executor's own listeners: the successor is current before its cleanup runs.
      if (successorOpen) attempt.signal.addEventListener("abort", () => (bot.currentWindow = successor), { once: true });
      const running = executeCraftPlan(bot, oneApplication(bot), null, attempt.signal, (output) => credited.push(output));
      closed.splice(0); // the initial cleanup precedes this invocation's acquisition
      attempt.abort(new Error(reason));
      await assert.rejects(running, new RegExp(reason));
      assert.deepEqual(closed, successorOpen ? [] : [0]);
      assert.equal(bot.currentWindow, successorOpen ? successor : null);
      held[0]!.settle(new Error("abandoned"));
      assert.deepEqual(credited, []);
    });
  }
}

test("a table an earlier attempt left open is closed by its id before the first craft call, then the player window", async () => {
  const { bot } = craftingBot({ oak_log: 1 });
  const { held } = holdNativeCrafts(bot);
  const closed = recordClosedWindows(bot);
  bot.currentWindow = chestWindow(bot);
  const running = executeCraftPlan(bot, oneApplication(bot), null);
  assert.deepEqual([closed, held.length], [[7, 0], 1]);
  held[0]!.settle();
  await running;
});

test("a late rejection of the old native call, after the attempt unwound and a successor opened, writes and closes nothing", async () => {
  const { bot } = craftingBot({ oak_log: 1 });
  const { held, clicksAfterAbort } = holdNativeCrafts(bot);
  const closed = recordClosedWindows(bot);
  const attempt = new AbortController();
  const running = executeCraftPlan(bot, oneApplication(bot), null, attempt.signal);
  attempt.abort(new Error("reflex took the body"));
  await assert.rejects(running, /reflex took the body/);
  const successor = chestWindow(bot);
  bot.currentWindow = successor;
  closed.splice(0);
  held[0]!.settle(new Error("Event windowOpen did not fire within timeout of 20000ms"));
  await Promise.resolve();
  assert.deepEqual([closed, clicksAfterAbort, bot.currentWindow], [[], [], successor]);
});

for (const [ending, cleanup, kind] of [
  ["its cleanup then rejects (a native rejection is never turned into success)", new Error("Inventory window is no longer active"), "failed"],
  ["the call is then fulfilled (receipt and fulfilment credit once, not twice)", undefined, "completed"],
] as const) {
  test(`a receipt the native call proved is credited once when ${ending}`, async () => {
    const { bot } = craftingBot({ oak_log: 1 });
    const { held } = holdNativeCrafts(bot);
    const planks = { id: bot.registry.itemsByName.oak_planks!.id, count: 4, metadata: null }; // the recipe's own result
    const credited: Output[] = [];
    const running = executeCraftPlan(bot, oneApplication(bot), null, undefined, (output) => credited.push(output));
    held[0]!.options?.onCrafted?.(planks);
    held[0]!.settle(cleanup);
    assert.equal((await running).kind, kind);
    assert.deepEqual(credited, [planks]);
  });
}

for (const failure of ["Event windowOpen did not fire within timeout of 20000ms", "Error: Crafting was abandoned (cancelled or disconnected): it sends no more inventory clicks"]) {
  test(`a native rejection with no receipt (${failure.slice(0, 22)}) credits nothing, whatever was picked up meanwhile`, async () => {
    const { bot, counts } = craftingBot({ oak_log: 1 });
    const { held } = holdNativeCrafts(bot);
    const credited: Output[] = [];
    const running = executeCraftPlan(bot, oneApplication(bot), null, undefined, (output) => credited.push(output));
    counts.set(bot.registry.itemsByName.oak_planks!.id, 4); // an arbitrary pickup
    held[0]!.settle(new Error(failure));
    const result = await running;
    assert.deepEqual([result.kind, result.completedSteps, credited], ["failed", 0, []]);
  });
}

// The table window tally (T3): each native craft on a table counts the crafting windows that open for it.
const WINDOW_OPEN_BOUND_MS = 20_000;
/**
 * Native crafts on the fake clock: call `i` opens its crafting window `afterTicks[i]` server ticks after it starts
 * (`null`: never, so the call fails at Mineflayer's 20 s `windowOpen` bound). The abort signal cuts a call short, as the lifetime does.
 */
function craftsOpeningAfter(bot: Bot, clock: FakeClock, ticksPerSecond: number, afterTicks: readonly (number | null)[]) {
  let call = 0;
  Object.assign(bot, {
    craft: async (_recipe: unknown, _count: number, _table: unknown, options?: NativeOptions) => {
      const ticks = afterTicks[call++];
      if (ticks === null) {
        await clock.sleep(WINDOW_OPEN_BOUND_MS, options?.signal);
        throw new Error(`Event windowOpen did not fire within timeout of ${WINDOW_OPEN_BOUND_MS}ms`);
      }
      await clock.sleep((ticks * 1000) / ticksPerSecond, options?.signal);
      bot.emit("windowOpen", craftingTableWindow(bot) as OpenWindow);
    },
  });
}

/** Three applications of planks: the table plan of the tally tests (its recipe needs no table here; the table is the argument). */
const threeApplications = (bot: Bot) => [{ recipe: bot.recipesAll(bot.registry.itemsByName.oak_planks!.id, null, null)[0]!, applications: 3 }];

for (const ticksPerSecond of [20, 10]) {
  test(`the window tally counts each table craft's window, its wait and no listener left, at ${ticksPerSecond} tps`, async () => {
    const rows = [
      { name: "windows open in the call's own tick: 3 opens, no wait", table: true, afterTicks: [0, 0, 0], expected: { opens: 3, waitTicksMax: 0 } },
      { name: "the second window comes after one time packet: 20 ticks wait", table: true, afterTicks: [0, 20, 0], expected: { opens: 3, waitTicksMax: 20 } },
      { name: "a plan with no table counts no window", table: false, afterTicks: [0, 0, 0], expected: { opens: 0, waitTicksMax: 0 } },
    ] as const;
    for (const row of rows) {
      const clock = createFakeClock({ mode: "manual" });
      const { bot } = craftingBot({ oak_log: 3 }, true, [], { clock, server: { ticksPerSecond } });
      craftsOpeningAfter(bot, clock, ticksPerSecond, [...row.afterTicks]);
      const added = listenersAddedSince(bot);
      const tally = newTableWindowTally();
      const table = row.table ? bot.blockAt(new Vec3(1, 64, 0))! : null;
      const result = await clock.settle(executeCraftPlan(bot, threeApplications(bot), table, undefined, undefined, undefined, tally), 5_000);
      assert.equal(result.kind, "completed", row.name);
      assert.deepEqual([tally, added("windowOpen")], [row.expected, 0], row.name);
    }
  });

  test(`a table plan whose third window never opens fails after its 20 s bound: ${(WINDOW_OPEN_BOUND_MS / 1000) * ticksPerSecond} ticks at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "manual" });
    const { bot } = craftingBot({ oak_log: 3 }, true, [], { clock, server: { ticksPerSecond } });
    craftsOpeningAfter(bot, clock, ticksPerSecond, [0, 0, null]);
    const added = listenersAddedSince(bot);
    const tally = newTableWindowTally();
    const result = await clock.settle(executeCraftPlan(bot, threeApplications(bot), bot.blockAt(new Vec3(1, 64, 0))!, undefined, undefined, undefined, tally), 30_000);
    assert.equal(result.kind, "failed");
    assert.match(String((result as { cause: unknown }).cause), /windowOpen did not fire/u);
    assert.deepEqual([tally, added("windowOpen")], [{ opens: 2, waitTicksMax: 0, timedOutAfterTicks: (WINDOW_OPEN_BOUND_MS / 1000) * ticksPerSecond }, 0]);
  });

  test(`a table window that never opens on a stopped server fails at its bound with no world age passed: timedOutAfterTicks 0 at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "manual" });
    const { bot, harness } = craftingBot({ oak_log: 3 }, true, [], { clock, server: { ticksPerSecond } });
    craftsOpeningAfter(bot, clock, ticksPerSecond, [0, 0, null]);
    harness.server.stop(); // the clock runs on past the bound; the world age does not move
    const added = listenersAddedSince(bot);
    const tally = newTableWindowTally();
    const result = await clock.settle(executeCraftPlan(bot, threeApplications(bot), bot.blockAt(new Vec3(1, 64, 0))!, undefined, undefined, undefined, tally), 30_000);
    assert.equal(result.kind, "failed");
    assert.deepEqual([tally, added("windowOpen")], [{ opens: 2, waitTicksMax: 0, timedOutAfterTicks: 0 }, 0]);
  });

  test(`a chest window that opens during a table craft is not counted as a table window at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "manual" });
    const { bot } = craftingBot({ oak_log: 3 }, true, [], { clock, server: { ticksPerSecond } });
    Object.assign(bot, {
      craft: async () => {
        bot.emit("windowOpen", chestWindow(bot));
        bot.emit("windowOpen", craftingTableWindow(bot) as OpenWindow);
      },
    });
    const tally = newTableWindowTally();
    const result = await clock.settle(executeCraftPlan(bot, threeApplications(bot), bot.blockAt(new Vec3(1, 64, 0))!, undefined, undefined, undefined, tally), 1_000);
    assert.equal(result.kind, "completed");
    assert.deepEqual(tally, { opens: 3, waitTicksMax: 0 });
  });

  test(`a table craft that fails for another reason sets no timeout at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "manual" });
    const { bot } = craftingBot({ oak_log: 3 }, true, [], { clock, server: { ticksPerSecond } });
    Object.assign(bot, {
      craft: async () => {
        bot.emit("windowOpen", craftingTableWindow(bot) as OpenWindow);
        throw new Error("A window closed while crafting waited for its table to open");
      },
    });
    const tally = newTableWindowTally();
    const result = await clock.settle(executeCraftPlan(bot, threeApplications(bot), bot.blockAt(new Vec3(1, 64, 0))!, undefined, undefined, undefined, tally), 1_000);
    assert.equal(result.kind, "failed");
    assert.deepEqual(tally, { opens: 1, waitTicksMax: 0 });
  });

  // An abandoned table use keeps its window's watch (Mineflayer's craft-late-table.js): the next window answers it, not the next attempt.
  const abandonedTableAttempt = async (bot: Bot, clock: FakeClock, pending: PendingNativeCrafts, tally: TableWindowTally) => {
    const abandon = new AbortController();
    Object.assign(bot, {
      craft: async () => {
        abandon.abort();
        throw new Error("Crafting was abandoned (cancelled or disconnected): it sends no more inventory clicks");
      },
    });
    const table = bot.blockAt(new Vec3(1, 64, 0))!;
    await clock.settle(executeCraftPlan(bot, oneApplication(bot), table, abandon.signal, undefined, pending, tally).catch(() => undefined), 1_000);
  };

  test(`a window that opens in the resumed attempt's first tick answers the abandoned use, not this one: 1 open, 20 ticks wait at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "manual" });
    const { bot } = craftingBot({ oak_log: 3 }, true, [], { clock, server: { ticksPerSecond } });
    const pending = newPendingNativeCrafts();
    const tally = newTableWindowTally();
    await abandonedTableAttempt(bot, clock, pending, tally);
    // The resumed attempt: the abandoned use's late window opens at its start, its own window one time packet later.
    Object.assign(bot, {
      craft: async (_recipe: unknown, _count: number, _table: unknown, options?: NativeOptions) => {
        bot.emit("windowOpen", craftingTableWindow(bot) as OpenWindow);
        await clock.sleep((20 * 1000) / ticksPerSecond, options?.signal);
        bot.emit("windowOpen", craftingTableWindow(bot) as OpenWindow);
      },
    });
    const table = bot.blockAt(new Vec3(1, 64, 0))!;
    const result = await clock.settle(executeCraftPlan(bot, oneApplication(bot), table, undefined, undefined, pending, tally), 5_000);
    assert.equal(result.kind, "completed");
    assert.deepEqual(tally, { opens: 1, waitTicksMax: 20 });
  });

  test(`a window 60 ticks into the resumed attempt is its own: the abandoned use's watch ends at 40 ticks, at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "manual" });
    const { bot } = craftingBot({ oak_log: 3 }, true, [], { clock, server: { ticksPerSecond } });
    const pending = newPendingNativeCrafts();
    const tally = newTableWindowTally();
    await abandonedTableAttempt(bot, clock, pending, tally);
    Object.assign(bot, {
      craft: async (_recipe: unknown, _count: number, _table: unknown, options?: NativeOptions) => {
        await clock.sleep((60 * 1000) / ticksPerSecond, options?.signal);
        bot.emit("windowOpen", craftingTableWindow(bot) as OpenWindow);
      },
    });
    const table = bot.blockAt(new Vec3(1, 64, 0))!;
    const result = await clock.settle(executeCraftPlan(bot, oneApplication(bot), table, undefined, undefined, pending, tally), 10_000);
    assert.equal(result.kind, "completed");
    assert.deepEqual(tally, { opens: 1, waitTicksMax: 60 });
  });

  for (const reason of abortReasons) {
    test(`at ${ticksPerSecond} tps, after "${reason}" during a table window wait, the window listener is removed`, async () => {
      const clock = createFakeClock({ mode: "manual" });
      const { bot } = craftingBot({ oak_log: 3 }, true, [], { clock, server: { ticksPerSecond } });
      craftsOpeningAfter(bot, clock, ticksPerSecond, [null, null, null]);
      const added = listenersAddedSince(bot);
      const attempt = new AbortController();
      const running = executeCraftPlan(bot, threeApplications(bot), bot.blockAt(new Vec3(1, 64, 0))!, attempt.signal, undefined, undefined, newTableWindowTally());
      await clock.advance(100);
      attempt.abort(new Error(reason));
      await assert.rejects(clock.settle(running, 1_000), new RegExp(reason));
      assert.deepEqual([added("windowOpen"), clock.pendingTimers()], [0, 0]);
    });
  }
}
