import assert from "node:assert/strict";
import test from "node:test";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { type Goal, liveBlockReader } from "../../navigation/index.js";
import { setCarriedCount } from "../../test-support/carried-counts.js";
import { type FakeBot, type FakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { observation } from "../../test-support/navigation.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { parseDropItemRequest } from "./contract.js";
import { formatDropItemResult, dropItem } from "./drop-item.js";
import { deps, dropBot, dropTest, type Stack } from "./drop-item-fixtures.test.js";
import { handOverLine, PLAYER_EYE_HEIGHT, tossAimHeight } from "./hand-over.js";
import { clearOfOthers } from "./hand-over-clearance.js";

interface Collect {
  readonly by: "recipient" | "giver" | "other";
  /** Clock time after the toss at which the server announces the pickup. */
  readonly afterMs: number;
  /** The packet's `pickupItemCount`; the tossed stack's count when omitted. */
  readonly count?: number;
}

const RECIPIENT_ID = 42;
const OTHER_PLAYER_ID = 5_000;

interface HandOverOptions {
  readonly carried?: readonly Stack[];
  /** The server takes this long (clock time) to accept a toss (unmeasured: a stopgap of this test, not a game answer). */
  readonly tossDelayMs?: number;
  /** The server announces these pickups (raw `collect` packets) after the toss; the giver's also puts the items back in its inventory. */
  readonly collects?: Collect | readonly Collect[];
}

/** The giver walks off the toss, as the action's own walk does, so the server's pickup delay does not hand it back its toss. */
const stepAway = (bot: FakeBot) => {
  bot.entity.position.x -= 3;
  return { status: "completed", elapsedMs: 5 };
};

/** A giver on the shared fake with a recipient `Dev` beside it; the server announces the pickups `options.collects` lists. */
function handOver(clock: FakeClock, options: HandOverOptions = {}) {
  const made = dropBot(
    {
      carried: options.carried ?? [{ name: "oak_log", count: 3 }],
      players: {
        Dev: { id: RECIPIENT_ID, position: { x: 0, y: 64, z: 1.5 } },
        Other: { id: OTHER_PLAYER_ID, position: { x: 20, y: 64, z: 20 } },
      },
      tossWaitsForSpawn: true,
    },
    clock,
  );
  const { bot, harness } = made;
  const afterTossRuns: (() => void)[] = [];
  /** Runs `then` `afterMs` of clock after the toss went out. */
  const afterToss = (afterMs: number, then: () => void) => afterTossRuns.push(() => void setTimeout(then, afterMs));
  const seen = new Set<number>(Object.values(bot.entities).map((entity) => entity.id));
  const announce = (collect: Collect, entity: Entity, name: string, stackCount: number) => {
    const count = collect.count ?? stackCount;
    const collector = { giver: bot.entity, other: bot.entities[OTHER_PLAYER_ID]!, recipient: bot.entities[RECIPIENT_ID]! }[collect.by];
    if (collect.by === "giver") {
      const type = bot.registry.itemsByName[name]!.id;
      setCarriedCount(harness.inventory, bot.registry, type, bot.inventory.count(type, null) + count);
    }
    harness.entities.takenBy(collector, entity, count);
  };
  const tossed = () => {
    const entity = Object.values(bot.entities).find((candidate) => candidate.name === "item" && !seen.has(candidate.id) && candidate.getDroppedItem());
    if (entity) {
      seen.add(entity.id);
      const stack = entity.getDroppedItem()!;
      for (const collect of [options.collects ?? []].flat()) afterToss(collect.afterMs, () => announce(collect, entity, stack.name, stack.count));
    }
    for (const run of afterTossRuns.splice(0)) run();
  };
  const tossStack = bot.tossStack.bind(bot);
  bot.tossStack = async (stack) => {
    if (options.tossDelayMs) await clock.sleep(options.tossDelayMs);
    await tossStack(stack);
    tossed();
  };
  const toss = bot.toss.bind(bot);
  bot.toss = async (type, metadata, count) => {
    if (options.tossDelayMs) await clock.sleep(options.tossDelayMs);
    await toss(type, metadata, count);
    tossed();
  };
  return { ...made, afterToss };
}

const handOverRequest = parseDropItemRequest({ items: [{ item_name: "oak_log" }], to_player: "Dev" });
/** The dependencies of a hand-over: the giver steps away from the toss; `handoverWallMs` is the wall bound on the clock the test moves. */
const handOverDeps = (bot: FakeBot, handoverWallMs: number, navigate: () => Promise<unknown> | unknown = () => stepAway(bot)) =>
  deps({ handoverWallMs, navigate: (async () => navigate()) as never });
/** The server's age moves 20 ticks per second of clock: a wall bound above this ends no wait before the 100 ticks that settle it. */
const WELL_PAST_SETTLING_MS = 30_000;

dropTest("hand-over: the recipient collects -> succeeded, collected true", async ({ clock, run }) => {
  const { bot } = handOver(clock, { collects: { by: "recipient", afterMs: 40 } });
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 1_000), createDiscardedItems()));
  assert.equal(result.status, "succeeded");
  assert.equal(result.drop.recipient?.collected, true);
  assert.equal(result.drop.recipient?.settled, true);
  assert.equal(result.drop.recipient?.collectedCount, 3);
  assert.equal(result.drop.recipient?.tossedCount, 3);
  assert.match(formatDropItemResult(result), /Handed to \*\*Dev\*\*/);
});

dropTest("hand-over: the giver collects its toss back -> failed [DROP_PICKED_UP]", async ({ clock, run }) => {
  const { bot } = handOver(clock, { collects: { by: "giver", afterMs: 40 } });
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 1_000), createDiscardedItems()));
  assert.equal(result.status, "failed");
  assert.ok(result.drop.dropped[0]?.error?.startsWith("[DROP_PICKED_UP]"));
  assert.equal(result.drop.recipient?.collected, false);
});

// A toss the server accepts late (60 ms) is the case the old wall timer lost: it moved the age 30 ms after the call began,
// before the wait read its start age, and only the wall bound ended the wait.
for (const tossDelayMs of [0, 60]) {
  dropTest(`hand-over: nobody takes it (toss accepted after ${tossDelayMs} ms) and the world age moves 100 ticks -> settled, nothing taken, before the wall bound`, async ({ clock, run }) => {
    const { bot } = handOver(clock, { tossDelayMs });
    const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, WELL_PAST_SETTLING_MS), createDiscardedItems()));
    assert.equal(result.status, "succeeded");
    assert.equal(result.drop.recipient?.collected, false);
    assert.equal(result.drop.recipient?.collectedCount, 0);
    assert.equal(result.drop.recipient?.settled, true, "the server's age ended the wait, not the wall bound");
    assert.match(formatDropItemResult(result), /Left at \*\*Dev\*\*'s feet: they took 0 of 3/);
  });
}

dropTest("hand-over: the world age has not moved 100 ticks when the wall bound ends the wait -> unsettled", async ({ clock, run }) => {
  const { bot } = handOver(clock);
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 200), createDiscardedItems()));
  assert.equal(result.drop.recipient?.collected, false);
  assert.equal(result.drop.recipient?.settled, false);
  assert.match(formatDropItemResult(result), /Tossed to \*\*Dev\*\*; the server has not said yet whether they took them \(0 of 3 seen taken\)/);
});

dropTest("hand-over: no world age at the toss -> only the wall bound ends the wait, unsettled", async ({ clock, run }) => {
  const { bot } = handOver(clock);
  // Mineflayer's `time.js` reads null for everything until the first `update_time` packet (the fake answers so with `timePacketYet: false`).
  Object.defineProperty(bot, "time", { configurable: true, value: { age: null } });
  // The wait for a still recipient counts world age too: with none it would end the call before the toss, so it is answered here.
  const stillRecipient = { ...handOverDeps(bot, 150), awaitStillRecipient: async () => "still" as const };
  const result = await run(dropItem(bot, handOverRequest, {}, stillRecipient, createDiscardedItems()));
  assert.equal(result.drop.recipient?.settled, false);
});

dropTest("hand-over: a server that lags keeps the wait open until the pickup packet arrives (review B1)", async ({ clock, run }) => {
  const { bot, afterToss } = handOver(clock, { collects: { by: "recipient", afterMs: 500 } });
  let ended = false;
  let endedBeforePacket: boolean | null = null;
  // Only one jump of the server's age (20 ticks) has passed when this reads: nothing is settled, the packet has not come.
  afterToss(400, () => {
    endedBeforePacket = ended;
  });
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 3_000), createDiscardedItems()).finally(() => {
    ended = true;
  }));
  assert.equal(endedBeforePacket, false, "still waiting for the server's answer");
  assert.equal(result.drop.recipient?.collected, true);
  assert.equal(result.drop.recipient?.settled, true);
});

dropTest("hand-over: a partial pickup counts what the packet says, not the whole stack (review 6)", async ({ clock, run }) => {
  const { bot } = handOver(clock, { carried: [{ name: "oak_log", count: 4 }], collects: { by: "recipient", afterMs: 30, count: 2 } });
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, WELL_PAST_SETTLING_MS), createDiscardedItems()));
  assert.equal(result.drop.recipient?.collectedCount, 2);
  assert.equal(result.drop.recipient?.collected, false);
  assert.equal(result.drop.recipient?.settled, true);
  assert.match(formatDropItemResult(result), /Left at \*\*Dev\*\*'s feet: they took 2 of 4/);
});

dropTest("hand-over: two partial pickups of one stack add up and end the wait as taken", async ({ clock, run }) => {
  const { bot } = handOver(clock, {
    carried: [{ name: "oak_log", count: 4 }],
    collects: [{ by: "recipient", afterMs: 30, count: 2 }, { by: "recipient", afterMs: 60, count: 2 }],
  });
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 5_000), createDiscardedItems()));
  assert.equal(result.drop.recipient?.collectedCount, 4);
  assert.equal(result.drop.recipient?.collected, true);
  assert.equal(result.drop.recipient?.settled, true);
});

dropTest("hand-over: another player takes it all -> not the recipient's, and the wait ends at once", async ({ clock, run }) => {
  const { bot } = handOver(clock, { collects: { by: "other", afterMs: 30 } });
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 5_000), createDiscardedItems()));
  assert.equal(result.drop.recipient?.collectedCount, 0);
  assert.equal(result.drop.recipient?.collected, false);
  assert.equal(result.drop.recipient?.settled, true);
  assert.deepEqual(result.drop.recipient?.takenByOthers, ["Other"]);
  assert.match(formatDropItemResult(result), /Left at \*\*Dev\*\*'s feet: they took 0 of 3.*Other picked up what they did not\./);
});

dropTest("hand-over: another player takes part of it -> the recipient took nothing, settled at 100 ticks", async ({ clock, run }) => {
  const { bot } = handOver(clock, { carried: [{ name: "oak_log", count: 4 }], collects: { by: "other", afterMs: 30, count: 1 } });
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, WELL_PAST_SETTLING_MS), createDiscardedItems()));
  assert.equal(result.drop.recipient?.collectedCount, 0);
  assert.equal(result.drop.recipient?.settled, true);
});

dropTest("hand-over: the giver picking back what was not taken leaves 'took X of N' at the toss, not the net drop (review 2026-10-24, 3)", async ({ clock, run }) => {
  const { bot } = handOver(clock, {
    carried: [{ name: "oak_log", count: 4 }],
    collects: [{ by: "recipient", afterMs: 30, count: 2 }, { by: "giver", afterMs: 60, count: 2 }],
  });
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, WELL_PAST_SETTLING_MS), createDiscardedItems()));
  assert.equal(result.drop.dropped[0]?.dropped, 2, "the net drop counts what came back");
  assert.equal(result.drop.recipient?.tossedCount, 4);
  assert.match(formatDropItemResult(result), /Left at \*\*Dev\*\*'s feet: they took 2 of 4/);
});

test("hand-over lines: settled partial, unsettled and collected", () => {
  const at = { x: 0, y: 64, z: 0 };
  const recipient = { name: "Dev", distance: 1.5, position: at, collected: false, collectedCount: 2, tossedCount: 4, settled: true };
  assert.match(handOverLine(recipient, at), /Left at \*\*Dev\*\*'s feet: they took 2 of 4/);
  assert.match(handOverLine({ ...recipient, settled: false }, at), /Tossed to \*\*Dev\*\*; the server has not said yet whether they took them \(2 of 4 seen taken\)/);
  assert.match(handOverLine({ ...recipient, collected: true, collectedCount: 4 }, at), /Handed to \*\*Dev\*\* from 1.5 blocks away/);
});

dropTest("hand-over: the giver aims the toss at the recipient", async ({ clock, run }) => {
  const { bot, lookedAt } = handOver(clock, { collects: { by: "recipient", afterMs: 10 } });
  await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 500), createDiscardedItems()));
  assert.equal(lookedAt.length, 1);
  assert.equal(lookedAt[0]!.y, 64 + tossAimHeight(Math.hypot(0.5, 1)), "aimed at the height that lands the toss at their feet");
});

dropTest("hand-over: the giver steps away after the toss", async ({ clock, run }) => {
  const { bot } = handOver(clock, { collects: { by: "recipient", afterMs: 10 } });
  let routes = 0;
  await run(
    dropItem(
      bot,
      handOverRequest,
      {},
      handOverDeps(bot, 500, () => {
        routes += 1;
        return stepAway(bot);
      }),
      createDiscardedItems(),
    ),
  );
  assert.ok(routes > 0, "the giver routed away from the toss (the recipient was already in reach, so no approach route)");
});

dropTest("hand-over: abort during the wait removes the collect and time listeners", async ({ clock, run }) => {
  const { bot, afterToss } = handOver(clock);
  const controller = new AbortController();
  const addedToClient = listenersAddedSince(bot._client);
  const addedToBot = listenersAddedSince(bot);
  let listeningWhenAborted = 0;
  afterToss(50, () => {
    listeningWhenAborted = addedToBot("time");
    controller.abort();
  });
  await assert.rejects(run(dropItem(bot, handOverRequest, { signal: controller.signal }, handOverDeps(bot, 5_000), createDiscardedItems())));
  assert.equal(listeningWhenAborted, 1, "the abort came while the wait was listening");
  assert.equal(addedToClient("collect"), 0);
  assert.equal(addedToBot("time"), 0);
});

dropTest("hand-over: a pickup announced while the giver walks away still counts", async ({ clock, run }) => {
  const { bot } = handOver(clock, { collects: { by: "recipient", afterMs: 20 } });
  const walk = async () => {
    await clock.sleep(80);
    return stepAway(bot);
  };
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 1_000, walk), createDiscardedItems()));
  assert.equal(result.drop.recipient?.collected, true);
  assert.equal(result.drop.recipient?.collectedCount, 3);
});

test("hand-over: the aim height makes the toss land at the recipient's feet, from 0.5 to 2 blocks", () => {
  const pitchDown = (distance: number) => (Math.atan2(PLAYER_EYE_HEIGHT - tossAimHeight(distance), distance) * 180) / Math.PI;
  // Measured toss reach (Mine Labs 2026-10-20, simulated and live): level it slides about 4.3 blocks, 60 degrees down 1.5.
  for (const [distance, expected] of [[0.5, 79.5], [1, 69], [1.47, 59], [2, 48]] as const) {
    assert.ok(Math.abs(pitchDown(distance) - expected) < 1, `${distance} blocks: ${pitchDown(distance).toFixed(1)} degrees down`);
  }
  assert.ok(tossAimHeight(0.5) < tossAimHeight(1) && tossAimHeight(1) < tossAimHeight(2), "the farther they are, the higher the aim");
  assert.equal(tossAimHeight(6), PLAYER_EYE_HEIGHT, "beyond the toss reach the aim is level");
});

/**
 * A giver on land at (0.5, 64, 0.5) and a recipient `Dev` over two blocks of water (cells 64 and 65), its feet bobbing between
 * 64 and 65.9 every 50 ms; the first move goes to `firstAt`. `bobbing()` stops the bob.
 */
function overWaterHandOver(clock: FakeClock, firstAt: number, ticksPerSecond: number) {
  const made = dropBot({ carried: [{ name: "oak_log", count: 3 }], position: { x: 0.5, y: 64, z: 0.5 }, tossWaitsForSpawn: true, ticksPerSecond }, clock);
  const { harness } = made;
  harness.world.setCell(new Vec3(2, 64, 0), "water");
  harness.world.setCell(new Vec3(2, 65, 0), "water");
  const recipient = harness.otherPlayers.join("Dev", new Vec3(2, firstAt, 0.5));
  let next = 64;
  const stopBob = clock.every(() => {
    recipient.moveTo(new Vec3(2, next, 0.5));
    next = next === 64 ? 65.9 : 64;
  }, 50);
  return { ...made, recipient, bobbing: stopBob };
}

for (const ticksPerSecond of [20, 10]) {
  dropTest(`hand-over over water: a recipient bobbing between 64 and 65.9 is tossed to from the bottom of the bob, not refused for its peak (${ticksPerSecond} tps, F3, F4, F5)`, async ({ clock, run }) => {
    const { bot, bobbing } = overWaterHandOver(clock, 65.9, ticksPerSecond);
    const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 5_000), createDiscardedItems()));
    bobbing();
    assert.equal(result.status, "succeeded", formatDropItemResult(result));
    assert.equal(result.drop.recipient?.tossedCount, 3);
  });

  dropTest(`hand-over over water: the recipient steps onto land during the turn, so the old bottom of the bob is no stance: no toss at it (${ticksPerSecond} tps, F2, F5)`, async ({ clock, run }) => {
    const { bot, harness, recipient, bobbing } = overWaterHandOver(clock, 64, ticksPerSecond);
    const look = bot.lookAt.bind(bot);
    let turned = false;
    bot.lookAt = (position, force) => {
      if (!turned) {
        // The turn to aim: the water goes, and the recipient stands on land one block higher, so its feet are no longer over water.
        turned = true;
        bobbing();
        harness.world.setCell(new Vec3(2, 64, 0), "air");
        harness.world.setCell(new Vec3(2, 65, 0), "air");
        recipient.moveTo(new Vec3(2, 66, 0.5));
      }
      return look(position, force);
    };
    const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 5_000), createDiscardedItems()));
    assert.equal(result.drop.recipient?.tossedCount ?? 0, 0, "no toss at the height the water wait read (64) once they stand on land at 66");
  });
}

/** A bystander on the bank: at 66 it reaches the surface of the water over the recipient (65.889), not the bottom of the bob (64). */
const BANK_BYSTANDER = new Vec3(1.2, 66, 1.9);
/**
 * A bystander at 66.645 reaches the bob's peak (65.9: its pickup box reaches down to 66.145 and the item's top is 66.15), but
 * neither the surface (65.889: top 66.139) nor the bottom (64). Arithmetic from `withinItemPickupReach`: 11 mm margin.
 */
const BANK_BYSTANDER_AT_PEAK = new Vec3(1.2, 66.645, 1.9);

// Review 2027-01-02 finding 2: the recipient's height was read twice, at the bottom of the bob and at its peak. A bystander who
// reaches the peak leaves the toss planned at it no plan, which the action read with `!` (a TypeError).
for (const ticksPerSecond of [20, 10]) {
  for (const firstAt of [64, 65.9]) {
    dropTest(`hand-over over water: a bystander reaching the peak of the bob gives no internal error (first move to ${firstAt}, ${ticksPerSecond} tps, F2)`, async ({ clock, run }) => {
      const { bot, harness, bobbing } = overWaterHandOver(clock, firstAt, ticksPerSecond);
      harness.otherPlayers.join("Other", BANK_BYSTANDER_AT_PEAK);
      const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 5_000), createDiscardedItems()));
      bobbing();
      assert.doesNotMatch(formatDropItemResult(result), /null/);
    });
  }

  // Review 2027-01-02 watch line 2: the item floats, so it rests at the surface over the recipient's cell, above the bottom of the bob.
  // The refusal reads the recipient at the giver's height over water, not at the peak of its bob: a friend fixed at the peak (the bob
  // stopped) is refused, when a route stops, in words that do not put them "2 blocks above me" (65.9 - 64 rounds to 2).
  dropTest(`hand-over over water: a friend fixed at the peak of the bob, the route stops and a bystander spoils the toss: the refusal does not say "2 blocks above me" (start 65.9, ${ticksPerSecond} tps, F2)`, async ({ clock, run }) => {
    const { bot, harness, bobbing } = overWaterHandOver(clock, 65.9, ticksPerSecond);
    bobbing();
    harness.otherPlayers.join("Other", BANK_BYSTANDER);
    const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 5_000, () => ({ status: "stopped", elapsedMs: 5, reason: "no path" })), createDiscardedItems()));
    const text = formatDropItemResult(result);
    assert.doesNotMatch(text, /2 blocks above me/, text);
    assert.match(text, /Other/, text);
  });

  // Next action from the spoiled start: the walk goes once to a side nobody spoils, and the toss happens from there.
  dropTest(`hand-over over water: a bystander who reaches only the surface spoils the toss from the start cell; the walk goes to a side no one spoils and tosses there (start 64, ${ticksPerSecond} tps, F2)`, async ({ clock, run }) => {
    const { bot, harness, bobbing } = overWaterHandOver(clock, 64, ticksPerSecond);
    harness.otherPlayers.join("Other", BANK_BYSTANDER);
    let walks = 0;
    const walkEast = () => {
      walks += 1;
      // 1.5 blocks east of the recipient's column, on its far side from the bystander.
      bot.entity.position.x = 3.5;
      bot.entity.position.z = 0.5;
      return { status: "completed", elapsedMs: 5 };
    };
    const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 5_000, walkEast), createDiscardedItems()));
    bobbing();
    assert.equal(result.drop.recipient?.tossedCount, 3, formatDropItemResult(result));
    // The walk-away after the toss calls navigate too (this stub holds still there), so the count says only that the walk ran.
    assert.ok(walks >= 1, "the walk up to the clear side ran before the toss");
  });

  dropTest(`hand-over over water: the walk-up side is spoiled by a bystander reaching the surface, not by one reaching only the bob's peak (${ticksPerSecond} tps, F2)`, async ({ clock }) => {
    const { bot, harness, bobbing } = overWaterHandOver(clock, 64, ticksPerSecond);
    const giver = new Vec3(0.5, 64, 0.5);
    const side = new Vec3(2, 64, 0.5);
    assert.equal(clearOfOthers(bot, "Dev").holds(giver, side), true, "nobody else about: the side is one to walk up to");
    harness.otherPlayers.join("Other", BANK_BYSTANDER);
    assert.equal(clearOfOthers(bot, "Dev").holds(giver, side), false, "the bystander reaches the surface: no side to walk up to");
    bobbing();
  });
}

// Review 2027-01-02 (later commits) finding 1: over water a height nobody had judged was read as the giver's own, and the real
// one never came back: no walk started, and the friend was called moving or unreachable instead of below or above.
const OUT_OF_STANCE_HEIGHTS = [
  { where: "3 below", giverY: 67, waited: /3 blocks below me/, unwaited: /[23] blocks below me/ },
  { where: "1 above", giverY: 63, waited: /1 block above me/, unwaited: /1 block above me/ },
];

/**
 * The fake fills its world with stone up to the giver's floor: dig the pool and its bank out (review 2027-01-02 nit 4). The giver's
 * own column stays stone, so it stands on its floor.
 */
function digPoolAndBank(world: { setCell(cell: Vec3, name: string): void }): void {
  for (let x = -3; x <= 5; x += 1) for (let z = -3; z <= 3; z += 1) for (const y of [64, 65, 66]) if (x !== 0 || z !== 0) world.setCell(new Vec3(x, y, z), "air");
}

/** A giver on a floor at `giverY` and `Dev` at (`devX`, 64) over two blocks of water, its feet bobbing 64 to 64.9. */
function friendAtAnotherHeight(clock: FakeClock, options: { giverY: number; devX: number; ticksPerSecond: number }) {
  const { giverY, devX, ticksPerSecond } = options;
  const made = dropBot({ carried: [{ name: "oak_log", count: 3 }], position: { x: 0.5, y: giverY, z: 0.5 }, tossWaitsForSpawn: true, ticksPerSecond }, clock);
  digPoolAndBank(made.harness.world);
  made.harness.world.setCell(new Vec3(0, giverY - 1, 0), "stone");
  for (const y of [64, 65]) made.harness.world.setCell(new Vec3(Math.floor(devX), y, 0), "water");
  const dev = made.harness.otherPlayers.join("Dev", new Vec3(devX, 64, 0.5));
  let next = 64.9;
  const bob = () => {
    dev.moveTo(new Vec3(devX, next, 0.5));
    next = next === 64 ? 64.9 : 64;
  };
  return { ...made, bobbing: clock.every(bob, 50) };
}

const noPath = { status: "stopped", elapsedMs: 5, reason: "no path" };

for (const ticksPerSecond of [20, 10]) {
  for (const { where, giverY, waited, unwaited } of OUT_OF_STANCE_HEIGHTS) {
    for (const devX of [2, 4]) {
      dropTest(`hand-over over water: a friend ${where} at x = ${devX} is walked to, and a route that stops says where they are (${ticksPerSecond} tps)`, async ({ clock, run }) => {
        const { bot, bobbing } = friendAtAnotherHeight(clock, { giverY, devX, ticksPerSecond });
        let walks = 0;
        const navigate = (async () => {
          walks += 1;
          return noPath;
        }) as never;
        const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate, recipientWaitMs: 5_000 }), createDiscardedItems()));
        bobbing();
        const text = formatDropItemResult(result);
        assert.ok(walks > 0, `the giver walked toward the friend's floor: ${text}`);
        assert.match(text, /RECIPIENT_OUT_OF_REACH/);
        // Beside them the still wait reads the bottom of the bob; farther off no wait has run.
        assert.match(text, devX === 2 ? waited : unwaited);
      });
    }
  }

  dropTest(`hand-over over water: the walk reaches the floor of a friend 1 above and tosses from it (${ticksPerSecond} tps)`, async ({ clock, run }) => {
    const { bot, harness, bobbing } = friendAtAnotherHeight(clock, { giverY: 63, devX: 2, ticksPerSecond });
    harness.world.setCell(new Vec3(0, 63, 0), "stone");
    let walks = 0;
    const navigate = (async () => {
      walks += 1;
      // The walk up climbs to their floor; the walk after the toss steps off it.
      if (walks === 1) bot.entity.position.y = 64;
      else bot.entity.position.x -= 3;
      return { status: "completed", elapsedMs: 5 };
    }) as never;
    const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate, handoverWallMs: 2_000 }), createDiscardedItems()));
    bobbing();
    assert.equal(result.drop.recipient?.tossedCount, 3, formatDropItemResult(result));
  });

  // Review 2027-01-02 (last-rest) nit 4: with the pool dug out, a friend 3 below is walked down to, and the toss goes from their floor.
  dropTest(`hand-over over water: a friend 3 below over the pool is walked down to and tossed to (${ticksPerSecond} tps)`, async ({ clock, run }) => {
    const { bot, bobbing } = friendAtAnotherHeight(clock, { giverY: 67, devX: 2, ticksPerSecond });
    let walks = 0;
    const navigate = (async () => {
      walks += 1;
      // The walk down to the floor beside them, at their height (64); the walk after the toss is the same stub, so it ends there too.
      bot.entity.position.x = 0.5;
      bot.entity.position.y = 64;
      bot.entity.position.z = 1.5;
      return { status: "completed", elapsedMs: 5 };
    }) as never;
    const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate, handoverWallMs: 2_000, recipientWaitMs: 5_000 }), createDiscardedItems()));
    bobbing();
    assert.ok(walks > 0, "the giver walked down to the friend's floor");
    assert.equal(result.drop.recipient?.tossedCount, 3, formatDropItemResult(result));
  });

  // Review 2027-01-02 (task 21, blocking): with no height read yet, a giver higher than the friend must still walk down to them.
  dropTest(`hand-over over water: a friend 3 below, four blocks off, with no wait read yet, is walked down to and tossed to (${ticksPerSecond} tps)`, async ({ clock, run }) => {
    const { bot, bobbing } = friendAtAnotherHeight(clock, { giverY: 67, devX: 4, ticksPerSecond });
    const navigate = navigateAskingGoal(bot, [new Vec3(4.5, 64, 1.5)]);
    const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate, handoverWallMs: 2_000, recipientWaitMs: 5_000 }), createDiscardedItems()));
    bobbing();
    assert.equal(result.drop.recipient?.tossedCount, 3, formatDropItemResult(result));
  });

  dropTest(`hand-over over water: a friend 3 above on deep water, four blocks off, is told so (${ticksPerSecond} tps)`, async ({ clock, run }) => {
    const { bot, harness } = dropBot({ carried: [{ name: "oak_log", count: 3 }], position: { x: 0.5, y: 64, z: 0.5 }, tossWaitsForSpawn: true, ticksPerSecond }, clock);
    harness.world.setCell(new Vec3(0, 63, 0), "stone");
    for (let y = 60; y <= 67; y += 1) harness.world.setCell(new Vec3(4, y, 0), "water");
    harness.otherPlayers.join("Dev", new Vec3(4, 67, 0.5));
    const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate: (async () => noPath) as never, recipientWaitMs: 5_000 }), createDiscardedItems()));
    assert.match(formatDropItemResult(result), /RECIPIENT_OUT_OF_REACH\] Dev stands still 3 blocks above me/);
  });

  dropTest(`hand-over over water: a route that stops beside a friend at the peak of the bob is tossed from there (${ticksPerSecond} tps)`, async ({ clock, run }) => {
    const { bot, harness, recipient, bobbing } = overWaterHandOver(clock, 65.9, ticksPerSecond);
    bobbing();
    for (const y of [64, 65]) harness.world.setCell(new Vec3(4, y, 0), "water");
    recipient.moveTo(new Vec3(4, 65.9, 0.5));
    const stopsBeside = () => {
      bot.entity.position.x = 2.5;
      // The peak was the moment of the arrival: the wait then reads the bottom of the bob.
      void clock.sleep(50).then(() => recipient.moveTo(new Vec3(4, 64, 0.5)));
      return noPath;
    };
    const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 5_000, stopsBeside), createDiscardedItems()));
    assert.equal(result.drop.recipient?.tossedCount, 3, formatDropItemResult(result));
  });

  dropTest(`hand-over over water: beside a friend at the peak of the bob with a wall between, the walk goes round and digs nothing (${ticksPerSecond} tps)`, async ({ clock, run }) => {
    const { bot, harness, bobbing } = overWaterHandOver(clock, 65.9, ticksPerSecond);
    bobbing();
    for (const y of [64, 65, 66]) harness.world.setCell(new Vec3(1, y, 0), "stone");
    const movements: unknown[] = [];
    const createMovements = ((_bot: unknown, overrides: unknown) => {
      movements.push(overrides);
      return {};
    }) as never;
    await run(dropItem(bot, handOverRequest, {}, deps({ navigate: (async () => noPath) as never, createMovements }), createDiscardedItems()));
    assert.deepEqual(movements[0], { allowDigging: false, scaffolding: false });
  });
}

// Review 2027-01-02 (last-rest) finding 1: the walk up judged its goal at the friend's height of the moment, the peak of the bob.
// A route met where the giver stood then ended with no step, and the wait read the bottom and said "away". The stand-in asks the
// real goal (`goal.resolve`) whether a cell is good, as the search does, so this test is red on the walk's goal alone.
const BOB_START_STEPS = [0, 2.5, 5, 7.5, 10, 12.5, 15, 17.5];

/** The friend's feet at `step` of a 20-step bob between 64 and 65.9, 50 ms a step: the peak at step 0, the bottom at step 10. */
const bobFeetAt = (step: number) => 64.95 + 0.95 * Math.cos((2 * Math.PI * step) / 20);

/**
 * A navigation stand-in that asks the real goal: a goal already met where the bot stands ends the route at once, with no step,
 * as the search does; otherwise the route goes to the first of `cells` the goal holds at, and with none it is `noPath` with
 * the bot where it was. `world` answers the goal's block questions (`holdsInWorld`).
 */
function navigateAskingGoal(bot: FakeBot, cells: readonly Vec3[], world: object = {}) {
  const holdsAt = (goal: Goal, feet: { x: number; y: number; z: number }): boolean => {
    const friend = bot.players.Dev!.entity!;
    const resolved = goal.resolve({
      ...observation(),
      position: { x: feet.x, y: feet.y, z: feet.z },
      entities: new Map([[friend.id, { id: friend.id, position: friend.position, width: friend.width, height: friend.height }]]),
    });
    if (resolved.kind !== "active") return false;
    const node = { feet: { x: Math.floor(feet.x), y: Math.floor(feet.y), z: Math.floor(feet.z) }, remainingScaffolds: 0, overlayId: "" };
    return resolved.isSatisfied(node, world as never);
  };
  return (async ({ goal }: { goal: Goal }) => {
    if (holdsAt(goal, bot.entity.position)) return { status: "completed", elapsedMs: 5 };
    const cell = cells.find((candidate) => holdsAt(goal, candidate));
    if (!cell) return noPath;
    bot.entity.position.x = cell.x;
    bot.entity.position.y = cell.y;
    bot.entity.position.z = cell.z;
    return { status: "completed", elapsedMs: 5 };
  }) as never;
}

for (const ticksPerSecond of [20, 10]) {
  for (const phase of BOB_START_STEPS) {
    dropTest(`hand-over over water: a friend 3 below, bobbing from step ${phase}, is walked down to and tossed to, not ended at the peak of the bob (${ticksPerSecond} tps, finding 1)`, async ({ clock, run }) => {
      const { bot, harness } = dropBot({ carried: [{ name: "oak_log", count: 3 }], position: { x: 0.5, y: 67, z: 0.5 }, tossWaitsForSpawn: true, ticksPerSecond }, clock);
      digPoolAndBank(harness.world);
      for (const y of [64, 65]) harness.world.setCell(new Vec3(2, y, 0), "water");
      const dev = harness.otherPlayers.join("Dev", new Vec3(2, bobFeetAt(phase), 0.5));
      let step = phase;
      const stopBob = clock.every(() => {
        step += 1;
        dev.moveTo(new Vec3(2, bobFeetAt(step), 0.5));
      }, 50);
      const navigate = navigateAskingGoal(bot, [new Vec3(0.5, 64, 1.5)]);
      const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate, handoverWallMs: 2_000, recipientWaitMs: 5_000 }), createDiscardedItems()));
      stopBob();
      assert.equal(result.drop.recipient?.tossedCount, 3, formatDropItemResult(result));
    });
  }
}

// Review 2027-01-02 (final) SF3: with a fence between the giver and the friend, the walk's sides judged the live height of the
// bob (`holds`, `holdsInWorld`), so at the peak no side passed the toss test and the route said "no path". Each bob is seen at
// eight starting phases, 20 and 10 ticks a second; none may be refused.
for (const ticksPerSecond of [20, 10]) {
  for (const top of [64.9, 65.9]) {
    for (const phase of BOB_START_STEPS) {
      dropTest(`hand-over over water: a fence between, a friend bobbing 64 to ${top} from step ${phase} is tossed to from a side (${ticksPerSecond} tps, SF3)`, async ({ clock, run }) => {
        const { bot, harness } = dropBot({ carried: [{ name: "oak_log", count: 3 }], position: { x: 0.7, y: 64, z: 0.5 }, tossWaitsForSpawn: true, ticksPerSecond }, clock);
        for (const y of [62, 63, 64]) harness.world.setCell(new Vec3(2, y, 0), "water");
        harness.world.setCell(new Vec3(1, 64, 0), "oak_fence");
        const bobAt = (step: number) => 64 + ((top - 64) / 2) * (1 + Math.cos((2 * Math.PI * step) / 20));
        const dev = harness.otherPlayers.join("Dev", new Vec3(2.5, bobAt(phase), 0.5));
        let step = phase;
        const stopBob = clock.every(() => {
          step += 1;
          dev.moveTo(new Vec3(2.5, bobAt(step), 0.5));
        }, 50);
        const sides = [new Vec3(2.5, 64, 1.5), new Vec3(2.5, 64, -0.5), new Vec3(3.5, 64, 0.5)];
        const navigate = navigateAskingGoal(bot, sides, { blockAt: liveBlockReader(bot) });
        const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate, handoverWallMs: 2_000, recipientWaitMs: 5_000 }), createDiscardedItems()));
        stopBob();
        assert.equal(result.drop.recipient?.tossedCount, 3, formatDropItemResult(result));
      });
    }
  }
}

dropTest("hand-over: a toss nobody took is no deliberate discard any more, so pick_up_items can take it back (F6, trade s1d)", async ({ clock, run }) => {
  const { bot } = handOver(clock);
  const discarded = createDiscardedItems();
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 100), discarded));
  assert.equal(result.drop.recipient?.collected, false);
  assert.equal(discarded.ignored().size, 0);
});

dropTest("hand-over: a toss the recipient took stays a remembered discard", async ({ clock, run }) => {
  const { bot } = handOver(clock, { collects: { by: "recipient", afterMs: 40 } });
  const discarded = createDiscardedItems();
  const result = await run(dropItem(bot, handOverRequest, {}, handOverDeps(bot, 1_000), discarded));
  assert.equal(result.drop.recipient?.collected, true);
  assert.ok(discarded.ignored().size > 0);
});
