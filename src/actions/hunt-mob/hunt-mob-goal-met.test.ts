// Plan 2026-12-20-goal-met-reads-done Task 2: a hunt or cull answers by its goal. Once the request's count (or the cull's end) was
// observed, the answer is `succeeded` whatever came after (an unsafe handoff, an interruption), and `afterGoal` names it;
// `partial` needs a counted gain. The old answers were `partial` for both (a met hunt read as failed by the brain).
import minecraftData from "minecraft-data";
import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import { listenersAddedSince } from "../../test-support/fake-bot/index.js";
import type { ActionContext } from "../action.js";
import { huntMob, type HuntMobDependencies } from "./hunt-mob.js";
import { cows, cullOf, dependencies, fakeCombat, fillInventory, huntBot, huntOf, killing, mob, outcome, ownPen } from "./hunt-mob-fixtures.test.js";

const UNSAFE = { observedAt: 1, kind: "unsafe", reason: "No withdrawal route.", position: { x: 0, y: 64, z: 0 } } as const;
const reflex = () => new Error("[HUNGER] reflex took the body");

/** `count` sheep wool wanted, nobody to fight: the loose wool is picked up by the gather (the count reaches `carried`). */
const woolOf = (count: number) => ({ ...huntOf("sheep", "white_wool"), count });

/** A finish that waits for the abort and rejects with its reason, as the real handoff loop does (`handoff.ts:68-69` `signal.throwIfAborted()`). */
function finishAbortedBy(controller: AbortController, beforeAbort: () => void = () => {}): HuntMobDependencies["finish"] {
  return (signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    beforeAbort();
    controller.abort(reflex());
  });
}

/** Every event the bot had no listener for before the run still has none after it (T6). */
function assertNoListenersLeft(bot: Bot, added: (event: string) => number): void {
  for (const event of bot.eventNames()) assert.equal(added(String(event)), 0, `a listener on "${String(event)}" outlived the hunt`);
}

// ---- the ordinary hunt ----

// The answer of the first hunt itself is `hunt-mob.test.ts` "a met quota answers succeeded after an unsafe handoff".
test("the next hunt on a bot a met hunt left with an unsafe body runs and finishes", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([], inventory);
  let unsafe = true;
  const run = () => {
    const before = inventory.count;
    return huntMob(bot, woolOf(1), {}, {
      ...dependencies(bot, inventory, []),
      gatherLoadedDrops: async () => { inventory.count = before + 1; return 1; },
      finish: async (signal) => (unsafe ? UNSAFE : fakeCombat.finish(signal)),
    });
  };
  const first = await run();
  assert.equal(first.handoff.kind, "unsafe");
  unsafe = false;
  const second = await run();
  assert.equal(second.status, "succeeded", "the next action runs from the unsafe end state");
  assert.equal(second.status === "succeeded" ? second.afterGoal : "x", undefined);
  assert.equal(second.handoff.kind, "safe");
  assert.equal(second.hunt.gained, 1);
});

test("a quota short of its count keeps partial after an unsafe handoff and names the code in the error", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([], inventory);
  const result = await huntMob(bot, woolOf(2), {}, {
    ...dependencies(bot, inventory, []),
    gatherLoadedDrops: async () => { inventory.count = 1; return 1; },
    finish: async () => UNSAFE,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.hunt.gained, 1);
  assert.equal(result.handoff.kind, "unsafe");
  assert.match(result.error, /\[HUNT_UNSAFE_HANDOFF\] No withdrawal route\./u);
});

test("an abort while a met hunt finishes answers succeeded with the interruption, and leaves no listener", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([], inventory);
  const added = listenersAddedSince(bot);
  const controller = new AbortController();
  const context: ActionContext = { signal: controller.signal };
  const result = await huntMob(bot, woolOf(1), context, {
    ...dependencies(bot, inventory, []),
    gatherLoadedDrops: async () => { inventory.count = 1; return 1; },
    finish: finishAbortedBy(controller),
  });
  assert.equal(result.status, "succeeded");
  assert.equal(result.status === "succeeded" ? result.afterGoal : "", "[HUNT_HANDOFF_INTERRUPTED] [HUNGER] reflex took the body");
  assert.equal("error" in result, false);
  assert.equal(result.termination, "quantity_collected");
  assert.equal(result.handoff.kind, "interrupted");
  assert.equal(result.hunt.gained, 1);
  assertNoListenersLeft(bot, added);
});

test("an abort while finishing, with the count no longer carried, is not a met hunt", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([], inventory);
  const controller = new AbortController();
  const result = await huntMob(bot, woolOf(1), { signal: controller.signal }, {
    ...dependencies(bot, inventory, []),
    gatherLoadedDrops: async () => { inventory.count = 1; return 1; },
    finish: finishAbortedBy(controller, () => { inventory.count = 0; }),
  });
  assert.equal(result.status, "failed");
  assert.equal(result.hunt.gained, 0);
  assert.equal(result.handoff.kind, "interrupted");
  assert.match(result.error, /\[HUNGER\] reflex took the body/u);
});

test("an abort right after the last pickup, before the collection is observed again, answers succeeded", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([], inventory);
  const controller = new AbortController();
  const result = await huntMob(bot, woolOf(1), { signal: controller.signal }, {
    ...dependencies(bot, inventory, []),
    gatherLoadedDrops: async () => { inventory.count = 1; controller.abort(reflex()); return 1; },
  });
  assert.equal(result.status, "succeeded");
  assert.equal(result.status === "succeeded" ? result.afterGoal : "", "[HUNT_HANDOFF_INTERRUPTED] [HUNGER] reflex took the body");
  assert.equal(result.termination, "quantity_collected");
  assert.equal(result.handoff.kind, "interrupted");
});

test("an abort right after the last pickup of a larger request stays partial with the gain", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([], inventory);
  const controller = new AbortController();
  const result = await huntMob(bot, woolOf(2), { signal: controller.signal }, {
    ...dependencies(bot, inventory, []),
    gatherLoadedDrops: async () => { inventory.count = 1; controller.abort(reflex()); return 1; },
  });
  assert.equal(result.status, "partial");
  assert.equal(result.hunt.gained, 1);
  assert.match(result.error, /\[HUNGER\] reflex took the body/u);
});

test("a hunt that attacked and found its target gone with nothing gained answers failed, not partial", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([mob(7, minecraftData("1.21.4").entitiesByName.sheep!.id, "sheep", 3)], inventory);
  const result = await huntMob(bot, woolOf(1), {}, {
    ...dependencies(bot, inventory, []),
    engageTarget: async () => ({ outcome: outcome("target_lost", 2), deathPosition: null }),
  });
  assert.equal(result.hunt.gained, 0);
  assert.equal(result.hunt.attacks, 2);
  assert.equal(result.termination, "no_loaded_targets");
  assert.equal(result.status, "failed");
  assert.match(result.error, /^\[HUNT_TARGET_NOT_LOADED\]/u);
});

test("a hunt that gained a part of its count and found no more answers partial", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([], inventory);
  const result = await huntMob(bot, woolOf(3), {}, {
    ...dependencies(bot, inventory, []),
    gatherLoadedDrops: async () => { inventory.count = 1; return 1; },
  });
  assert.equal(result.status, "partial");
  assert.equal(result.hunt.gained, 1);
});

// ---- the cull ----

test("a cull that met max_kills answers succeeded after an unsafe handoff, with the code in afterGoal", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3]), inventory, 20, { dropName: "beef" });
  const { id } = await ownPen(bot, t);
  const result = await huntMob(bot, cullOf(id, 1), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, []), finish: async () => UNSAFE });
  assert.equal(result.status, "succeeded");
  assert.match(result.status === "succeeded" ? (result.afterGoal ?? "") : "", /^\[HUNT_UNSAFE_HANDOFF\] No withdrawal route\./u);
  assert.equal("error" in result, false);
  assert.equal(result.hunt.cull?.end, "max_kills");
  assert.equal(result.handoff.kind, "unsafe");

  const next = await huntMob(bot, cullOf(id, 1), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, []) });
  assert.equal(next.status, "succeeded", "the next cull runs from the unsafe end state");
  assert.equal(next.handoff.kind, "safe");
  assert.equal(next.hunt.kills, 1);
});

test("a cull short of max_kills stays partial after an unsafe handoff", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2]), inventory, 20, { dropName: "beef" });
  const { id } = await ownPen(bot, t);
  const result = await huntMob(bot, cullOf(id, 2), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, []), finish: async () => UNSAFE });
  assert.equal(result.status, "partial");
  assert.equal(result.hunt.kills, 1);
  assert.match(result.error, /\[HUNT_UNSAFE_HANDOFF\] No withdrawal route\./u);
});

test("a cull that ended on a full inventory and is aborted during its handoff answers succeeded", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = await ownPen(bot, t);
  const controller = new AbortController();
  const added = listenersAddedSince(bot);
  const result = await huntMob(bot, cullOf(id, 3, 0), { signal: controller.signal }, {
    ...dependencies(bot, inventory, []),
    engageTarget: killing(bot, []),
    sweepDropsAfterDeath: async () => { fillInventory(bot); return 0; },
    finish: finishAbortedBy(controller),
  });
  assert.equal(result.status, "succeeded");
  assert.equal(result.status === "succeeded" ? result.afterGoal : "", "[HUNT_HANDOFF_INTERRUPTED] [HUNGER] reflex took the body");
  assert.equal(result.hunt.cull?.end, "inventory_full");
  assert.equal(result.termination, "inventory_full", "the text names one ending: the same one the un-aborted cull answers");
  assert.equal(result.handoff.kind, "interrupted");
  assertNoListenersLeft(bot, added);
});

test("a cull aborted right after its kill bound was met answers succeeded; aborted short of it, partial", async (t) => {
  for (const [max, status] of [[1, "succeeded"], [2, "partial"]] as const) {
    const inventory = { count: 0 };
    const bot = huntBot(cows([2]), inventory, 20, { dropName: "beef" });
    const { id } = await ownPen(bot, t);
    const controller = new AbortController();
    const result = await huntMob(bot, cullOf(id, max), { signal: controller.signal }, {
      ...dependencies(bot, inventory, []),
      engageTarget: killing(bot, [], () => controller.abort(reflex())),
    });
    assert.equal(result.status, status, `max_kills ${max}`);
    assert.equal(result.hunt.kills, 1);
    if (result.status === "succeeded") assert.match(result.afterGoal ?? "", /\[HUNGER\] reflex took the body/u);
    else assert.match(result.error, /\[HUNGER\] reflex took the body/u);
  }
});

for (const abortsDuringFight of [true, false]) test(`a cull that attacked and killed nothing answers failed (aborted: ${abortsDuringFight})`, async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2]), inventory, 20, { dropName: "beef" });
  const { id } = await ownPen(bot, t);
  const controller = new AbortController();
  const result = await huntMob(bot, cullOf(id, 1), { signal: controller.signal }, {
    ...dependencies(bot, inventory, []),
    engageTarget: async () => {
      if (abortsDuringFight) controller.abort(reflex());
      return { outcome: outcome("target_lost", 2), deathPosition: null };
    },
  });
  assert.equal(result.hunt.attacks, 2);
  assert.equal(result.hunt.kills, 0);
  assert.equal(result.status, "failed", "attacks alone are no part of the goal");
});
