// What a reflex changed in the inventory while it held the body: the receipt a preempted request returns with.
import assert from "node:assert/strict";
import test from "node:test";
import type { ActionExecution } from "../actions/index.js";
import { ActionRunner } from "./action-runner.js";
import type { Continuation } from "./abort.js";
import { createFakeBot, flush } from "../test-support/fake-bot/index.js";
import { itemOf } from "../test-support/fake-bot/fake-inventory.js";
import { carriedCounts, reflexInventoryChange, withReflexChange } from "./reflex-inventory.js";
import { stubAction, started, untilOwner, type StubResult } from "./action-runner-fixtures.test.js";

const CONTACT = "[HOSTILE_CONTACT] evade response for zombie#12 at 1,2,3 (4.0 blocks).";
const SETTLED = "[HOSTILE_SETTLED] evade ended with capability_limit at health 6: x.";
const CHANGED = "While a reflex had the body the inventory changed: +2 rotten_flesh, -1 arrow.";
const CANCEL = { kind: "cancel", cause: { kind: "preempted", by: "hostile_reflex" } } as const;

/** Counts a stack by item name, the way `carriedCounts` reads a bot: the map a runner's `inventory` option returns. */
function counted(entries: Record<string, number>): Map<string, number> {
  return new Map(Object.entries(entries));
}

/** A task that runs until a reflex takes the body, then returns `result` (as an executor that settles its own way does). */
function cutTask(runs: { count: number }, result: StubResult, execution: ActionExecution = { kind: "resumable_task" }) {
  return stubAction(async (_request, context) => {
    runs.count += 1;
    if (runs.count === 1) {
      await new Promise<void>((resolve) => context.signal?.addEventListener("abort", () => resolve(), { once: true }));
    }
    return result;
  }, execution);
}

/** A reflex that changes the inventory after it has the body, then hands it back with `continuation`. */
function reflexChanging(runner: ActionRunner, inventory: Map<string, number>, continuation: Continuation) {
  return runner.claim("hostile_reflex", CONTACT, async () => {
    await new Promise((resolve) => setImmediate(resolve));
    inventory.set("rotten_flesh", 2);
    inventory.set("arrow", 2);
    return { value: null, continuation };
  });
}

// ── The change and its sentence ─────────────────────────────────────────────

test("the change names each gain and loss once, gains first, each group sorted by name", () => {
  const before = counted({ stone: 4, arrow: 3, bread: 1 });
  const now = counted({ rotten_flesh: 2, cooked_beef: 1, bread: 1 });
  assert.equal(reflexInventoryChange(before, now),
    "While a reflex had the body the inventory changed: +1 cooked_beef, +2 rotten_flesh, -3 arrow, -4 stone.");
});

test("no change, or no reading on either side, names nothing", () => {
  assert.equal(reflexInventoryChange(counted({ arrow: 3 }), counted({ arrow: 3 })), null);
  assert.equal(reflexInventoryChange(null, counted({ arrow: 3 })), null);
  assert.equal(reflexInventoryChange(counted({ arrow: 3 }), null), null);
});

test("a failed result with no error takes the change as its error", () => {
  assert.deepEqual(withReflexChange({ status: "failed", error: "" }, CHANGED), { status: "failed", error: CHANGED });
});

// ── Reading the bot ─────────────────────────────────────────────────────────

test("the carried counts read the grid, armour, main, hotbar, offhand and cursor, never the crafting result; a stack moved between them names no change", () => {
  const { bot, inventory } = createFakeBot({ slots: {
    0: { name: "stick", count: 4 }, 5: { name: "iron_helmet", count: 1 }, 9: { name: "arrow", count: 3 },
    36: { name: "bread", count: 1 }, 45: { name: "shield", count: 1 },
  } });
  assert.deepEqual(Object.fromEntries(carriedCounts(bot)), { arrow: 3, bread: 1, iron_helmet: 1, shield: 1 });
  const before = carriedCounts(bot);
  inventory.updateSlot(1, itemOf(bot.registry, "arrow", 3));
  inventory.updateSlot(9, null as never);
  assert.equal(reflexInventoryChange(before, carriedCounts(bot)), null);
  bot.inventory.selectedItem = itemOf(bot.registry, "arrow", 3);
  inventory.updateSlot(1, null as never);
  assert.equal(carriedCounts(bot).get("arrow"), 3);
  assert.equal(reflexInventoryChange(before, carriedCounts(bot)), null);
});

// ── The runner's receipts ───────────────────────────────────────────────────

for (const [kind, execution] of [["resumable", { kind: "resumable_task" }], ["non-resumable", { kind: "task" }]] as const) {
  test(`a reflex that cuts a ${kind} request with a verdict cancel names its change in the interruptions and the error`, async () => {
    const inventory = counted({ arrow: 3 });
    const runs = { count: 0 };
    const runner = new ActionRunner({ inventory: () => inventory });
    const pending = runner.run(cutTask(runs, { status: "cancelled", error: CONTACT }, execution), { block_name: "iron_ore" });
    await started(runs, 1);
    const claim = reflexChanging(runner, inventory, CANCEL);
    assert.equal(claim.kind, "claimed");
    const output = await pending;
    assert.deepEqual(output.result, { status: "cancelled", error: `${CONTACT} ${CHANGED}` });
    assert.deepEqual(output.interruptions, [CHANGED]);
    assert.equal(runs.count, 1);
  });
}

test("a cut request with no change in the inventory gets no change line", async () => {
  const inventory = counted({ arrow: 3 });
  const runs = { count: 0 };
  const runner = new ActionRunner({ inventory: () => inventory });
  const pending = runner.run(cutTask(runs, { status: "cancelled", error: CONTACT }), { block_name: "iron_ore" });
  await started(runs, 1);
  const claim = runner.claim("hostile_reflex", CONTACT, async () => ({ value: null, continuation: CANCEL }));
  assert.equal(claim.kind, "claimed");
  const output = await pending;
  assert.deepEqual(output.result, { status: "cancelled", error: CONTACT });
  assert.equal(output.interruptions, undefined);
});

test("a resumed request gets no change line, even when the reflex changed the inventory", async () => {
  const inventory = counted({ arrow: 3 });
  const runs = { count: 0 };
  const runner = new ActionRunner({ inventory: () => inventory });
  const pending = runner.run(cutTask(runs, { status: "succeeded" }), { block_name: "iron_ore" });
  await started(runs, 1);
  reflexChanging(runner, inventory, { kind: "resume" });
  const output = await pending;
  assert.equal(runs.count, 2);
  assert.deepEqual(output.result, { status: "succeeded" });
  assert.deepEqual(output.interruptions, [CONTACT]);
});

test("a succeeded result gets the change line in its interruptions only", async () => {
  const inventory = counted({ arrow: 3 });
  const runs = { count: 0 };
  const runner = new ActionRunner({ inventory: () => inventory });
  const pending = runner.run(cutTask(runs, { status: "succeeded" }), { block_name: "iron_ore" });
  await started(runs, 1);
  reflexChanging(runner, inventory, CANCEL);
  const output = await pending;
  assert.deepEqual(output.result, { status: "succeeded" });
  assert.deepEqual(output.interruptions, [CHANGED]);
});

test("a held request that is released without a resume gets the change line once", async () => {
  const inventory = counted({ arrow: 3 });
  const runs = { count: 0 };
  const runner = new ActionRunner({ inventory: () => inventory });
  const pending = runner.run(cutTask(runs, { status: "cancelled", error: CONTACT }), { block_name: "iron_ore" });
  await started(runs, 1);
  reflexChanging(runner, inventory, { kind: "hold", owner: "hostile_reflex", backstopTicks: 600, reason: SETTLED });
  await flush();
  assert.equal(runner.releaseHold("hostile_reflex", "cancel"), true);
  const output = await pending;
  assert.equal(output.result.status, "cancelled");
  assert.equal(output.result.error?.split(CHANGED).length, 2);
  assert.equal(output.interruptions?.filter((line) => line === CHANGED).length, 1);
});

test("a failed result that reports the preemption gets the reflex's reason, then the change line last", async () => {
  const inventory = counted({ arrow: 3 });
  const runner = new ActionRunner({ inventory: () => inventory });
  const runs = { count: 0 };
  const pending = runner.run(cutTask(runs, { status: "failed", error: CONTACT }), { block_name: "iron_ore" });
  await started(runs, 1);
  reflexChanging(runner, inventory, { kind: "return", reason: "[HOSTILE_STALLED] stopped." });
  const output = await pending;
  assert.deepEqual(output.result, { status: "failed",
    error: `${CONTACT} [HOSTILE_STALLED] stopped. While a reflex had the body the inventory changed: +2 rotten_flesh, -1 arrow.` });
});

test("a lost connection reads no inventory and names no change", async () => {
  const inventory = counted({ arrow: 3 });
  let reads = 0;
  const runs = { count: 0 };
  const runner = new ActionRunner({ inventory: () => { reads += 1; return inventory; } });
  const pending = runner.run(cutTask(runs, { status: "cancelled", error: CONTACT }), { block_name: "iron_ore" });
  await started(runs, 1);
  const claim = runner.claim("hostile_reflex", CONTACT, () => new Promise<never>(() => {}));
  assert.equal(claim.kind, "claimed");
  if (claim.kind !== "claimed") return;
  const ended = assert.rejects(claim.outcome, /MINECRAFT_DISCONNECTED/);
  await untilOwner(runner, "takeover");
  await flush();
  const readsBefore = reads;
  inventory.set("rotten_flesh", 2);
  runner.disconnect("socket closed during reflex");
  const output = await pending;
  await ended;
  assert.equal(reads, readsBefore);
  assert.equal(output.result.status, "failed");
  assert.doesNotMatch(output.result.error ?? "", /inventory changed/);
  assert.equal(output.interruptions?.some((line) => line.includes("inventory changed")) ?? false, false);
});

test("a request cancelled while its resume waits for a second reflex's body gets the change line", async () => {
  const inventory = counted({ arrow: 3 });
  const runs = { count: 0 };
  const runner = new ActionRunner({ inventory: () => inventory });
  const pending = runner.run(cutTask(runs, { status: "cancelled", error: CONTACT }), { block_name: "iron_ore" }, undefined, 1236, "request-cut-while-resuming");
  await started(runs, 1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const seconds: Array<ReturnType<ActionRunner["claim"]>> = [];
  const remove = runner.onOwnershipChange(() => {
    if (runner.status().owner !== "idle" || seconds.length > 0) return;
    seconds.push(runner.claim("second_reflex", SETTLED, async () => {
      await gate;
      return { value: null, continuation: { kind: "return", reason: null } };
    }));
  });
  const first = reflexChanging(runner, inventory, { kind: "resume" });
  assert.equal(first.kind, "claimed");
  if (first.kind === "claimed") await first.outcome;
  await flush();
  const second = seconds[0];
  if (second?.kind !== "claimed") throw new Error("the second reflex did not take the body as the first let go");
  assert.equal(runner.cancelRequest("request-cut-while-resuming", "operator stop").kind, "cancellation_requested");
  release();
  await second.outcome;
  remove();
  const output = await pending;
  assert.equal(runs.count, 1);
  assert.deepEqual(output.result, { status: "cancelled", error: `${CONTACT} ${CHANGED}` });
  assert.deepEqual(output.interruptions, [CONTACT, CHANGED]);
});

// Each way to stop a request while a reflex holds the body (T13), with an executor that returns its cancel or throws it.
for (const how of ["cancelRequest", "cancelActive", "death", "signal"] as const) {
  for (const throws of [false, true]) {
    test(`${how} while a reflex holds the body names the change in the error (executor ${throws ? "throws" : "returns"})`, async () => {
      const inventory = counted({ arrow: 3 });
      const runs = { count: 0 };
      const runner = new ActionRunner({ inventory: () => inventory });
      const stop = new AbortController();
      const task = stubAction(async (_request, context) => {
        runs.count += 1;
        await new Promise<void>((resolve) => context.signal?.addEventListener("abort", () => resolve(), { once: true }));
        if (throws) context.signal?.throwIfAborted();
        return { status: "cancelled", error: CONTACT };
      }, { kind: "resumable_task" });
      const pending = runner.run(task, { block_name: "iron_ore" }, stop.signal, 1, "cut");
      await started(runs, 1);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      runner.claim("hostile_reflex", CONTACT, async () => {
        await gate;
        return { value: null, continuation: CANCEL };
      });
      await untilOwner(runner, "takeover");
      await flush();
      inventory.set("rotten_flesh", 2);
      inventory.set("arrow", 2);
      if (how === "cancelRequest") runner.cancelRequest("cut", "operator stop");
      else if (how === "cancelActive") runner.cancelActive("operator stop");
      else if (how === "death") runner.cancelActive("died", { kind: "death" });
      else stop.abort("operator stop");
      release();
      const output = await pending;
      assert.notEqual(output.result.status, "succeeded");
      const error = "error" in output.result ? output.result.error : undefined;
      assert.ok(error?.endsWith(CHANGED) === true, String(error));
      assert.equal(output.interruptions?.filter((line) => line === CHANGED).length, 1);
    });
  }
}
