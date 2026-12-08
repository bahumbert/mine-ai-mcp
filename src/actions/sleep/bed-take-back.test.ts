/** The take-back after a night slept to the morning (plan 2026-12-07-l4b-bed-take-back T2b, spec D1-D3), at 20 and 10 tps. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime, type NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { setCarriedCount } from "../../test-support/carried-counts.js";
import type { FakeBotOptions, FakeHarness } from "../../test-support/fake-bot/index.js";
import { startOwnPlacement } from "../../world/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForServerTicks } from "../../world/world-age.js";
import { personalRespawnObservation, recordPersonalRespawn, retainRespawnKnowledge } from "../portal-entry/respawn-knowledge.js";
import { BED_DROP_SPAWN_TICKS, BED_WAKE_OCCUPIED_TICKS, pickupTimeoutMs } from "./bed-take-back.js";
import { SLEEP_DESCRIPTION, type SleepResult, sleepOutcomes } from "./contract.js";
import { ownBedAt, rememberOwnBed, takingBackBed } from "./own-beds.js";
import { beginSleep, createSleepAction, executeSleep, type SleepMemory } from "./sleep.js";
import {
  AT_HEAD, BED, DAY, FOOT, HEAD, NIGHT, RATES, REGION_TEXT, SETTLE_MS, type Facing,
  assertBrokenNotTaken, assertNotBroken, assertStayed, assertTaken, bedCells, bedPocketWorld, breakBedAtWake, carried, digStarts, freeAfter,
  holdDrop, itemsLying, leftoverCheck, names, night, oneSleep, ownBedNight, region, sentToCells, setBed, sleepOnce, watchedTakeBack,
} from "./sleep-fixtures.test.js";

/** Calls where nothing is taken back: the answer carries no `bedTakeBack` and the bed stands, with what each case also keeps. */
const NO_TAKE_BACK: readonly { why: string; start: (tps: number) => FakeHarness; also: (h: FakeHarness, result: SleepResult) => void }[] = [
  {
    why: "a day use of an own bed inside a region, which says it stays",
    start: (tps) => {
      const h = ownBedNight(tps, { server: { timeOfDay: DAY } });
      region(h, FOOT, HEAD);
      return h;
    },
    also: (_h, result) => {
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.equal(result.sleep?.warning, sleepOutcomes.noBedInInventory(BED, result.sleep!.bedPosition!));
    },
  },
  {
    why: "a thunderstorm sleep by day inside a region",
    start: (tps) => {
      const h = ownBedNight(tps, { server: { timeOfDay: DAY, weather: "thunder" } });
      region(h, FOOT, HEAD);
      return h;
    },
    also: (_h, result) => assert.match(result.sleep?.observation ?? "", /^Bed used by day/),
  },
  {
    why: "a hurt that wakes her at night",
    start: (tps) => {
      const h = ownBedNight(tps, { server: { playersSleepingPercentage: 101 } });
      h.bot.once("sleep", () => h.combat.hurtBot(1, null));
      return h;
    },
    also: (h, result) => {
      assert.equal(result.status, "partial", JSON.stringify(result));
      assert.match(result.sleep?.observation ?? "", /BED_WOKE_AT_NIGHT/);
      assert.notEqual(ownBedAt(h.bot, HEAD, BED), null);
    },
  },
  {
    why: "a bed another player placed",
    start: (tps) => night(tps, { cells: bedCells(BED, FOOT) }),
    also: (_h, result) => assert.equal(result.status, "succeeded", JSON.stringify(result)),
  },
];

for (const tps of RATES) {
  test(`a night slept to the morning in a bed sleep placed in a closed pocket takes it back, at ${tps} tps`, async () => {
    // The pocket is the one site a carried bed may take outside a safe zone (spec D4); the morning takes it back all the same.
    const h = night(tps, { carried: { [BED]: 1 } });
    bedPocketWorld(h, { floorY: 63, dir: "east" });
    const result = await oneSleep(h);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.sleep?.placedBed, true);
    const position = result.sleep!.bedPosition!;
    assert.equal(result.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(result.sleep));
    assert.equal(h.bot.blockAt(new Vec3(position.x, position.y, position.z))?.name, "air");
    assert.equal(carried(h), 1);
    assert.equal(ownBedAt(h.bot, position, BED), null);
    assert.equal(personalRespawnObservation(h.bot), null);
    assert.equal(result.sleep?.respawnSet, false);
  });

  test(`the answer is the morning sentence then the taken sentence, with no collect_block request, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    const result = await oneSleep(h);
    assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.taken(BED, AT_HEAD)}`);
    assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "taken", position: AT_HEAD });
    assert.equal(result.sleep?.warning, undefined);
    assert.doesNotMatch(JSON.stringify(result), /collect_block/);
    assertTaken(h, result, "the answered bed");
  });

  test(`an own bed with either half inside a region stays, naming the region, whichever half the record was made from, at ${tps} tps`, async () => {
    for (const [why, min, max] of [
      ["both halves inside", { x: -5, y: 60, z: -5 }, { x: 5, y: 70, z: 5 }],
      ["the foot inside, the head outside", { x: -5, y: 60, z: -5 }, { x: 1, y: 70, z: 5 }],
      ["the head inside, the foot outside", { x: 2, y: 60, z: -5 }, { x: 8, y: 70, z: 5 }],
    ] as const) {
      for (const recordedFrom of [HEAD, FOOT]) {
        const h = ownBedNight(tps, {}, recordedFrom);
        region(h, min, max);
        const result = await oneSleep(h);
        const label = `${why}, recorded from ${recordedFrom}`;
        assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "kept_region", position: AT_HEAD, region: REGION_TEXT }, label);
        assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.keptRegion(BED, AT_HEAD, REGION_TEXT)}`, label);
        assert.equal(result.sleep?.respawnSet, true, label);
        assertStayed(h, label);
      }
    }
  });

  test(`a region one cell short of the bed on either side does not keep it, at ${tps} tps`, async () => {
    for (const [why, min, max] of [
      ["it ends before the foot", { x: -5, y: 60, z: -5 }, { x: 0, y: 70, z: 5 }],
      ["it starts after the head", { x: 3, y: 60, z: -5 }, { x: 8, y: 70, z: 5 }],
    ] as const) {
      const h = ownBedNight(tps);
      region(h, min, max);
      assertTaken(h, await oneSleep(h), why);
    }
  });

  test(`an own bed in a dug hole with no region is taken, at ${tps} tps`, async () => {
    // The bed and the bot one block under the ground around them: stone on every side of the hole at y 64.
    const walls: Record<string, string> = {};
    for (let x = -1; x <= 3; x += 1) for (let z = -1; z <= 1; z += 1) if (z !== 0 || x === -1 || x === 3) walls[`${x},64,${z}`] = "stone";
    const h = ownBedNight(tps, { cells: walls });
    assertTaken(h, await oneSleep(h), "a night hole");
  });

  test(`nothing is taken back after a day use, a night wake or a bed that is not ours, at ${tps} tps`, async () => {
    for (const { why, start, also } of NO_TAKE_BACK) {
      const h = start(tps);
      const result = await oneSleep(h);
      also(h, result);
      assert.equal(result.sleep?.bedTakeBack, undefined, `${why}: ${JSON.stringify(result)}`);
      assertStayed(h, why);
    }
  });

  test(`the own bed still flagged occupied after the wake is taken back, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    h.bot.once("entityWake", () => {
      setBed(h, BED, FOOT, { occupied: true });
      h.server.onTick(freeAfter(h, BED_WAKE_OCCUPIED_TICKS));
    });
    assertTaken(h, await oneSleep(h), "occupied is not read");
  });

  test(`an own bed another player sleeps in at the morning stays, naming the player, at ${tps} tps`, async () => {
    const h = ownBedNight(tps, { players: { Alice: { sleeping: true } } });
    const keys = h.bot.registry.entitiesByName.player!.metadataKeys!;
    // Hand-set and unmeasured: that another player's `sleeping_pos` names the bed's head waits for a two-player contract check.
    h.bot.once("entityWake", () => {
      Reflect.set(h.bot.players.Alice!.entity.metadata, keys.indexOf("sleeping_pos"), { ...AT_HEAD });
    });
    const result = await oneSleep(h);
    assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "kept_occupied", position: AT_HEAD, detail: "Alice" }, JSON.stringify(result));
    assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.keptOccupied(BED, AT_HEAD, "Alice")}`);
    assert.equal(result.sleep?.respawnSet, true);
    assertStayed(h, "another sleeper");
  });

  test(`a bed of another name standing in a recorded cell is never broken, at ${tps} tps`, async () => {
    const before = ownBedNight(tps);
    setBed(before, "blue_bed", FOOT);
    const sleptBlue = await oneSleep(before);
    assert.equal(sleptBlue.sleep?.bedTakeBack, undefined, JSON.stringify(sleptBlue));
    assert.deepEqual(names(before, FOOT, HEAD), ["blue_bed", "blue_bed"]);
    assert.equal(digStarts(before), 0);

    const during = ownBedNight(tps);
    during.bot.once("entityWake", () => setBed(during, "blue_bed", FOOT));
    const swapped = await oneSleep(during);
    assert.equal(swapped.sleep?.bedTakeBack?.outcome, "gone", JSON.stringify(swapped));
    assert.equal(swapped.sleep?.warning, undefined, "the red bed the answer names does not stay");
    assert.deepEqual(names(during, FOOT, HEAD), ["blue_bed", "blue_bed"]);
    assert.equal(digStarts(during), 0);
  });

  test(`a same-colour bed sharing one cell with a recorded bed is never broken, at ${tps} tps`, async () => {
    for (const [why, foot, facing] of [
      ["its foot on the record's head", HEAD, "east"],
      ["its head on the record's foot", FOOT.offset(0, 0, 1), "north"],
    ] as const) {
      const h = ownBedNight(tps);
      for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
      setBed(h, BED, foot, { facing: facing as Facing });
      const result = await oneSleep(h);
      assert.equal(result.status, "succeeded", `${why}: ${JSON.stringify(result)}`);
      assert.equal(result.sleep?.bedTakeBack, undefined, why);
      assert.equal(digStarts(h), 0, why);
    }
  });

  test(`a full inventory keeps the bed: no dig, nothing dropped, at ${tps} tps`, async () => {
    const slots = Object.fromEntries(Array.from({ length: 36 }, (_, index) => [index + 9, { name: "dirt", count: 64 }]));
    const h = ownBedNight(tps, { slots });
    const result = await oneSleep(h);
    assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "kept_no_room", position: AT_HEAD }, JSON.stringify(result));
    assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.keptNoRoom(BED, AT_HEAD)}`);
    assert.equal(result.sleep?.respawnSet, true);
    assert.equal(itemsLying(h).length, 0);
    assertStayed(h, "no room");
  });

  test(`an own bed broken before the morning, in a region or not, answers gone and forgets it, with no stays warning, at ${tps} tps`, async () => {
    for (const inRegion of [false, true]) {
      const h = ownBedNight(tps);
      if (inRegion) region(h, { x: -5, y: 60, z: -5 }, { x: 5, y: 70, z: 5 });
      breakBedAtWake(h);
      const result = await oneSleep(h);
      const label = `in a region: ${inRegion}`;
      assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "gone", position: AT_HEAD }, `${label}: ${JSON.stringify(result)}`);
      assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.gone(BED, AT_HEAD)}`, label);
      assert.equal(result.sleep?.respawnSet, false, label);
      assert.equal(result.sleep?.warning, undefined, label);
      assert.equal(ownBedAt(h.bot, HEAD, BED), null, label);
      assert.equal(personalRespawnObservation(h.bot), null, label);
      assert.equal(digStarts(h), 0, label);
    }
  });

  test(`a night wake warns that the bed stays only while it stands, at ${tps} tps`, async () => {
    for (const broken of [true, false]) {
      const h = ownBedNight(tps, { server: { playersSleepingPercentage: 101 } });
      h.bot.once("sleep", () => h.combat.hurtBot(1, null));
      if (broken) breakBedAtWake(h);
      const result = await oneSleep(h);
      assert.match(result.sleep?.observation ?? "", /BED_WOKE_AT_NIGHT/, JSON.stringify(result));
      assert.equal(result.sleep?.warning, broken ? undefined : sleepOutcomes.noBedInInventory(BED, result.sleep!.bedPosition!), `broken ${broken}`);
    }
  });
}

test("the pickup walk's timeout is the bed walk's rate over the distance, never under 5 000 ms", () => {
  assert.equal(pickupTimeoutMs(1), 5_000);
  assert.equal(pickupTimeoutMs(10), 7_250);
});

/** The world age the drop wait gives the dropped bed, counted from the break it saw. */
const DROP_BOUND = BED_DROP_SPAWN_TICKS + SERVER_ANSWER_TICKS;

for (const tps of RATES) {
  test(`a dig refused before the break says the bed stays and keeps the record and the respawn, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using native = createNavigationRuntime(h.bot);
    // Both ways the collect can break a block: in place, and on the way of a route.
    const refuse = async () => { throw new Error("planted dig refusal"); };
    const navigation: NavigationRuntime = { ...native, breakBlockInPlace: refuse, navigate: refuse };
    const result = await sleepOnce(h, navigation);
    // Beside the bed no walk back is asked: the detail is the dig's.
    assertNotBroken(h, result, /^(?!could not walk back).*planted dig refusal/, "refused dig");
    assert.deepEqual(names(h, FOOT, HEAD), [BED, BED]);
  });

  test(`a drop that appears late within the bound is picked up, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    const drop = holdDrop(h);
    let ticks = 0;
    h.server.onTick(() => { if (drop.held() && (ticks += 1) === DROP_BOUND - 20) drop.put(); });
    assertTaken(h, await oneSleep(h), "a late drop");
  });

  test(`a drop that never appears fails at the bound from the break and not a tick before, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    holdDrop(h);
    const watched = watchedTakeBack(h, navigation);
    // The client hears the age of the tick before the bound and of the bound itself, off the packets' 20-tick cadence.
    h.server.onTick(() => {
      const brokenAt = watched.seen.state?.brokenAtAge;
      if (brokenAt == null) return;
      const left = brokenAt + DROP_BOUND - h.server.gameTime;
      if (left === 1 || left === 0) h.server.resendTime();
    });
    let answeredAge: number | null = null;
    const execution = executeSleep(h.bot, navigation, {}, undefined, startOwnPlacement(), watched.operations)
      .then((result) => { answeredAge = h.bot.time.age; return result; });
    const result = await h.clock.settle(execution, SETTLE_MS);
    assertBrokenNotTaken(h, result, new RegExp(`never appeared within ${DROP_BOUND} server ticks`), "no drop");
    assert.equal(answeredAge, watched.seen.state!.brokenAtAge! + DROP_BOUND);
  });

  test(`a bed item already lying by the bed is not taken for the drop, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    h.entities.spawn({ name: "item", position: new Vec3(4.5, 64, 0.5), item: { name: BED, count: 1 }, pickupDelayTicks: 1_000_000 });
    h.bot.once("entityWake", () => void holdDrop(h));
    assertBrokenNotTaken(h, await oneSleep(h), /never appeared/, "only the old item lies");
    assert.equal(itemsLying(h).length, 1, "the old item still lies");
  });

  for (const phase of ["dig", "drop wait", "pickup walk"] as const) {
    test(`a server stopped during the ${phase} ends the take-back once, within the stall bound, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      const assertNothingLeft = leftoverCheck(h);
      await using native = createNavigationRuntime(h.bot);
      let stoppedAt: number | null = null;
      const stop = () => { stoppedAt ??= h.clock.now(); h.server.stop(); };
      let navigation: NavigationRuntime = native;
      if (phase === "dig") h.server.onPacket("block_dig", () => stop());
      else {
        const drop = holdDrop(h);
        let ticks = 0;
        h.server.onTick(() => {
          if (!drop.held() || (ticks += 1) !== 5) return;
          if (phase === "drop wait") stop();
          else drop.put(new Vec3(5.5, 64, 0.5));
        });
        if (phase === "pickup walk") navigation = { ...native, navigate: (options) => { if (ticks >= 5) stop(); return native.navigate(options); } };
      }
      const result = await sleepOnce(h, navigation);
      assert.notEqual(stoppedAt, null, "the server was stopped in that phase");
      // The route retries a dig the server never confirmed once, so the dig phase spends two stall bounds (40 000 ms at 20 and 10 tps).
      const stalls = phase === "dig" ? 2 : 1;
      assert.ok(h.clock.now() - stoppedAt! <= stalls * SERVER_CLOCK_STOPPED_MS + 10_000, `answered ${h.clock.now() - stoppedAt!} ms after the stop: ${JSON.stringify(result.sleep?.bedTakeBack)}`);
      if (phase === "dig") assertNotBroken(h, result, /Server confirmation deadline elapsed/, "stopped before the break was seen");
      else assertBrokenNotTaken(h, result, phase === "drop wait" ? /server clock stopped before the dropped red_bed/ : /pickup of the dropped red_bed ended/, `stopped during the ${phase}`);
      await assertNothingLeft(native);
    });
  }

  test(`a cancel during the drop wait rejects with its reason and leaves no listener or timer, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const controller = new AbortController();
    holdDrop(h);
    const watched = watchedTakeBack(h, navigation);
    let abortedAt = Number.NaN;
    // The break is recorded as the drop wait starts: a cancel from then on lands in that wait.
    h.server.onTick(() => {
      if (watched.seen.state?.brokenAtAge == null || controller.signal.aborted) return;
      abortedAt = h.clock.now();
      controller.abort(new Error("cancel the take-back"));
    });
    let rejectedAt = Number.NaN;
    const execution = executeSleep(h.bot, navigation, {}, controller.signal, startOwnPlacement(), watched.operations)
      .finally(() => { rejectedAt = h.clock.now(); });
    await h.clock.settle(assert.rejects(execution, /cancel the take-back/), SETTLE_MS);
    // At once: the drop bound is over 2 000 ms of server time at either rate.
    assert.ok(rejectedAt - abortedAt <= 1_000, `rejected ${rejectedAt - abortedAt} ms after the cancel`);
    // A cancelled call has no resume: the broken bed is already neither ours nor the respawn.
    assert.equal(ownBedAt(h.bot, HEAD, BED), null);
    assert.equal(personalRespawnObservation(h.bot), null);
    await assertNothingLeft(navigation);
  });

  test(`a take-back that ends by completing leaves no listener or timer, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    assertTaken(h, await sleepOnce(h, navigation), "completion");    await assertNothingLeft(navigation);
  });

  test(`a failure thrown after the break still carries the bed and never says it stays, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using native = createNavigationRuntime(h.bot);
    // Either way of breaking runs for real, then fails once the head is air.
    const failAfter = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      const done = await run(...args);
      if (h.bot.blockAt(HEAD)?.name === "air") throw new Error("planted failure after the break");
      return done;
    };
    let thrown = false;
    const once = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => (...args: A): Promise<R> =>
      thrown ? run(...args) : failAfter(run)(...args).catch((error: unknown) => { thrown = true; throw error; });
    const navigation: NavigationRuntime = { ...native, navigate: once(native.navigate), breakBlockInPlace: once(native.breakBlockInPlace) };
    assertTaken(h, await sleepOnce(h, navigation), "thrown after the break");
    assert.equal(thrown, true, "the failure was planted");
  });

  test(`a new bed item farther than the drop search is not taken for the drop, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const drop = holdDrop(h);
    const watched = watchedTakeBack(h, navigation);
    let put = false;
    // After the break is recorded, so the dig's collect (which targets lying beds too) has ended.
    h.server.onTick(() => {
      if (put || watched.seen.state?.brokenAtAge == null) return;
      put = true;
      drop.put(new Vec3(7, 64, 0.5));
    });
    const result = await h.clock.settle(executeSleep(h.bot, navigation, {}, undefined, startOwnPlacement(), watched.operations), SETTLE_MS);
    assertBrokenNotTaken(h, result, /never appeared/, "an item 5 blocks from the head");
    assert.equal(itemsLying(h).length, 1);
  });

  test(`a bot far from its bed that cannot walk back leaves it without a dig, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    h.bot.once("entityWake", () => { h.bot.entity.position = new Vec3(14.5, 64, 0.5); });
    using _timers = h.clock.install();
    await using native = createNavigationRuntime(h.bot);
    const navigation: NavigationRuntime = { ...native, navigate: async () => { throw new Error("planted route refusal"); } };
    assertNotBroken(h, await sleepOnce(h, navigation), /^could not walk back to the bed: planted route refusal/, "no way back");
    assert.equal(digStarts(h), 0);
  });

  test(`the next night after a take-back, sleep places the carried bed again and sleeps, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    assertTaken(h, await sleepOnce(h, navigation), "the first night");
    // The own bed is gone; the next night's carried bed may go only into a closed pocket (spec D2), built where the bot now stands.
    bedPocketWorld(h, { floorY: 63, dir: "east" });
    h.server.setDayTime(24_000 + NIGHT);
    const next = await sleepOnce(h, navigation);
    assert.equal(next.status, "succeeded", JSON.stringify(next));
    assert.equal(next.sleep?.placedBed, true);
    assert.equal(next.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(next.sleep));
    assert.equal(carried(h), 1);
  });

  test(`the next night after a bed broken and not picked up, sleep places another carried bed, at ${tps} tps`, async () => {
    const h = ownBedNight(tps, { carried: { blue_bed: 1 } });
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    holdDrop(h);
    assertBrokenNotTaken(h, await sleepOnce(h, navigation), /never appeared/, "the first night");
    bedPocketWorld(h, { floorY: 63, dir: "east" });
    h.server.setDayTime(24_000 + NIGHT);
    const next = await sleepOnce(h, navigation);
    assert.equal(next.status, "succeeded", JSON.stringify(next));
    assert.equal(next.sleep?.placedBed, true);
    assert.equal(next.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(next.sleep));
    assert.equal(carried(h, "blue_bed"), 1);
  });
}

/**
 * The respawn bed is taken back, then a bed stands in its cells again by day. The server kept its spawn there, so a day use
 * of it answers `no_sleep` alone (contract check `bed-break`, the second day use, real 1.21.4 at 20 and 10 tps).
 */
async function bedBackInTakenCells(h: FakeHarness, navigation: NavigationRuntime): Promise<void> {
  assertTaken(h, await sleepOnce(h, navigation), "the night before");
  setBed(h, BED, FOOT);
}

for (const tps of RATES) {
  test(`a day use of a bed placed again where the respawn bed was taken back succeeds and records it, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    await bedBackInTakenCells(h, navigation);
    const result = await sleepOnce(h, navigation);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.sleep?.observation, sleepOutcomes.respawnAlready(result.sleep!.timeOfDay));
    assert.equal(result.sleep?.respawnSet, true);
    assert.deepEqual(personalRespawnObservation(h.bot)?.position, result.sleep?.bedPosition);
  });

  for (const [why, forget] of [
    ["another bed became the respawn", async (h: FakeHarness, navigation: NavigationRuntime) => {
      // The bot stands beside the other bed, out of reach of the old cells.
      setBed(h, "blue_bed", new Vec3(1, 64, 6));
      h.bot.entity.position = new Vec3(0.5, 64, 6.5);
      const other = await sleepOnce(h, navigation);
      assert.equal(other.sleep?.observation, sleepOutcomes.daytimeRespawnSet(other.sleep!.timeOfDay), JSON.stringify(other));
      h.bot.entity.position = new Vec3(0.5, 64, 0.5);
    }],
    ["the server reset the spawn", async (h: FakeHarness) => void h.bot.emit("spawnReset")],
    ["the runtime let go of the bot", async (h: FakeHarness) => retainRespawnKnowledge(h.bot)()],
  ] as const) {
    test(`after ${why}, no_sleep alone at the taken bed's cells is rejected, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      assertTaken(h, await sleepOnce(h, navigation), "the night before");
      const serverSpawn = h.server.respawnPoint!;
      await forget(h, navigation);
      h.server.setRespawnPoint(serverSpawn);
      setBed(h, BED, FOOT);
      const result = await sleepOnce(h, navigation);
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.match(result.sleep?.observation ?? "", /BED_RESPAWN_REJECTED/);
    });
  }
}

for (const tps of RATES) {
  test(`landed-sent: a bed of another colour, or turned the other way round, is not the request's bed, at ${tps} tps`, async () => {
    for (const [why, name, cells] of [
      ["another colour", "blue_bed", bedCells("blue_bed", FOOT)],
      ["turned", BED, bedCells(BED, HEAD, { facing: "west" })],
    ] as const) {
      const h = night(tps, { cells });
      const result = await oneSleep(h, sentToCells(h));
      assert.equal(result.status, "succeeded", `${why}: ${JSON.stringify(result)}`);
      assert.equal(result.sleep?.placedBed, false, why);
      assert.equal(result.sleep?.bedTakeBack, undefined, why);
      assert.equal(ownBedAt(h.bot, HEAD, name), null, why);
    }
  });

  test(`landed-sent: with the bed still carried the bed there is slept in but not remembered, at ${tps} tps`, async () => {
    const h = night(tps, { cells: bedCells(BED, FOOT), carried: { [BED]: 1 } });
    const result = await oneSleep(h, sentToCells(h));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.sleep?.placedBed, true, "used as before");
    assert.equal(result.sleep?.bedTakeBack, undefined);
    assert.equal(ownBedAt(h.bot, HEAD, BED), null);
    assertStayed(h, "not proven ours");
  });
}

// Resume, the already-asleep path and cancels (plan 2026-12-07-l4b-bed-take-back T2c, spec D4).

/** The bed uses sent: the night's own click is one; another is a day use or a placement. */
const bedUses = (h: FakeHarness) => h.server.packets.filter((packet) => packet.name === "block_place").length;
/** The take-back's dig has started and the bed still stands. */
const midDig = (h: FakeHarness) => () => digStarts(h) > 0 && h.bot.blockAt(HEAD)?.name === BED;
/** The bed was dug and its drop taken away by `holdDrop`. */
const dugAndHeld = (h: FakeHarness, drop: { held: () => boolean }) => () => drop.held() && h.bot.blockAt(HEAD)?.name === "air";
const TAKEN_ANSWER = `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.taken(BED, AT_HEAD)}`;
const FAR = new Vec3(14.5, 64, 0.5);

/** A `sleep` call under the runner, as live: one request, and an attempt each time a reflex hands the body back. */
function runSleep(h: FakeHarness, navigation: NavigationRuntime) {
  const runner = new ActionRunner({ clock: h.clock });
  return { runner, pending: runner.run(createSleepAction(h.bot, navigation), {}) };
}

/** Run `act` once, on the first server tick at which `when` holds. */
function onceWhen(h: FakeHarness, when: () => boolean, act: () => void): void {
  const remove = h.server.onTick(() => {
    if (!when()) return;
    remove();
    act();
  });
}

/** A reflex takes the body once `when` holds, lets `during` happen, and hands the body back to be resumed. */
function reflexWhen(h: FakeHarness, runner: ActionRunner, when: () => boolean, during: () => unknown = () => undefined) {
  const reflex = { took: false, gaveBack: false, aborted: false };
  onceWhen(h, when, () => {
    const claim = runner.claim("hostile_reflex", "a reflex", async (signal) => {
      await during();
      reflex.aborted = signal.aborted;
      reflex.gaveBack = true;
      return { value: null, continuation: { kind: "resume" as const } };
    });
    reflex.took = claim.kind === "claimed";
  });
  return reflex;
}

for (const tps of RATES) {
  test(`a reflex taking the body during the take-back: the resume runs only the take-back and answers taken once, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const { runner, pending } = runSleep(h, navigation);
    const reflex = reflexWhen(h, runner, midDig(h));
    const output = await h.clock.settle(pending, SETTLE_MS);
    const result = output.result as SleepResult;
    assert.equal(reflex.took, true, "the reflex took the body mid-dig");
    assert.equal(bedUses(h), 1, `no day use and no placement after the morning: ${JSON.stringify(result)}`);
    assertTaken(h, result, "resumed");
    assert.equal(result.sleep?.observation, TAKEN_ANSWER);
    assert.deepEqual(output.interruptions, ["a reflex"]);
    await h.clock.advance(60_000);
    await assertNothingLeft(navigation);
  });

  for (const found of ["still lying", "picked up by the reflex"] as const) {
    test(`a reflex after the break, with the drop ${found}: the resume answers taken once, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const drop = holdDrop(h);
      const { runner, pending } = runSleep(h, navigation);
      let carriedAtHandBack: number | null = null;
      let digsAtCut: number | null = null;
      reflexWhen(h, runner, dugAndHeld(h, drop), async () => {
        digsAtCut = digStarts(h);
        // At her feet she picks it up; 3.5 blocks from the head it lies until a walk onto it.
        drop.put(found === "still lying" ? new Vec3(5.5, 64, 0.5) : h.bot.entity.position.clone());
        await waitForServerTicks(h.bot, SERVER_ANSWER_TICKS);
        carriedAtHandBack = carried(h);
      });
      const output = await h.clock.settle(pending, SETTLE_MS);
      assert.equal(carriedAtHandBack, found === "still lying" ? 0 : 1, "the case's start");
      assertTaken(h, output.result as SleepResult, found);
      assert.equal((output.result as SleepResult).sleep?.observation, TAKEN_ANSWER);
      assert.equal(digStarts(h), digsAtCut, "the resume digs nothing");
      assert.equal(bedUses(h), 1);
    });
  }

  test(`a resume 12 blocks from the bed walks back and takes it, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const { runner, pending } = runSleep(h, navigation);
    const reflex = reflexWhen(h, runner, midDig(h), () => { h.bot.entity.position = FAR.clone(); });
    const output = await h.clock.settle(pending, SETTLE_MS);
    assert.equal(reflex.gaveBack, true);
    assertTaken(h, output.result as SleepResult, "walked back");
    assert.ok(h.bot.entity.position.distanceTo(HEAD) <= 5, `ends by the bed, at ${h.bot.entity.position}`);
  });

  for (const resumedAfter of ["inside the drop bound", "past the drop bound"] as const) {
    test(`a take-back resumed ${resumedAfter} counts the drop wait from the break, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      holdDrop(h);
      const memory: SleepMemory = startOwnPlacement();
      const owner = new AbortController();
      h.server.onTick(() => {
        const brokenAt = memory.woke?.state.brokenAtAge;
        if (brokenAt == null) return;
        owner.abort(new Error("a reflex"));
        // The client hears the age of the tick before the bound and of the bound itself, off the packets' 20-tick cadence.
        const left = brokenAt + DROP_BOUND - h.server.gameTime;
        if (left === 1 || left === 0) h.server.resendTime();
      });
      const first = executeSleep(h.bot, navigation, {}, owner.signal, memory);
      await h.clock.settle(assert.rejects(first, /a reflex/), SETTLE_MS);
      // 1 000 ms spends under half of the bound at either rate; 10 000 ms spends all of it.
      await h.clock.advance(resumedAfter === "inside the drop bound" ? 1_000 : 10_000);
      // The client has heard of the ticks the reflex took.
      h.server.resendTime();
      await h.clock.advance(0);
      const resumedAt = h.bot.time.age;
      assert.ok(resumedAt > memory.woke!.state.brokenAtAge!, "the case's start: the age moved past the break");
      const digsAtCut = digStarts(h);
      let answeredAge: number | null = null;
      const brokenAt = memory.woke!.state.brokenAtAge!;
      const second = executeSleep(h.bot, navigation, {}, undefined, memory)
        .then((result) => { answeredAge = h.bot.time.age; return result; });
      const result = await h.clock.settle(second, SETTLE_MS);
      if (resumedAfter === "inside the drop bound") {
        assertBrokenNotTaken(h, result, new RegExp(`never appeared within ${DROP_BOUND} server ticks`), resumedAfter);
        assert.equal(answeredAge, brokenAt + DROP_BOUND);
      } else {
        assertBrokenNotTaken(h, result, /^no dropped red_bed is seen within 4 blocks of where the bed stood$/, resumedAfter);
        assert.equal(answeredAge, resumedAt, "no second wait");
      }
      assert.equal(digStarts(h), digsAtCut, "the resume digs nothing");
    });
  }

  for (const drop of ["lies there", "is not there"] as const) {
    test(`a dug bed whose break shows only during the reflex is not read as gone, its drop ${drop}, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      const reflex = reflexWhen(h, runner, midDig(h), () => {
        // Planted: the cut dig's break reaching the client late, as `bed-break` measured one (both halves, one item at the head).
        for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
        if (drop === "lies there") h.entities.spawn({ name: "item", position: HEAD.offset(0.5, 0.5, 0.5), item: { name: BED, count: 1 } });
      });
      const result = (await h.clock.settle(pending, SETTLE_MS)).result as SleepResult;
      assert.equal(reflex.gaveBack, true);
      if (drop === "lies there") assertTaken(h, result, drop);
      else assertBrokenNotTaken(h, result, /never appeared/, drop);
      assert.equal(digStarts(h), 1, "no second dig");
    });
  }

  for (const [during, expected, change] of [
    ["someone broke the bed", "gone", (h: FakeHarness) => { for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air"); }],
    ["a region was drawn over the bed", "kept_region", (h: FakeHarness) => region(h, { x: -5, y: 60, z: -5 }, { x: 5, y: 70, z: 5 })],
  ] as const) {
    test(`a resume before any dig, after ${during}, answers ${expected} and digs nothing, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      h.bot.once("entityWake", () => { h.bot.entity.position = FAR.clone(); });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      // On the walk back, before the dig.
      const reflex = reflexWhen(h, runner, () => h.bot.entity.position.x > 4 && h.bot.entity.position.x < 13, () => change(h));
      const result = (await h.clock.settle(pending, SETTLE_MS)).result as SleepResult;
      assert.equal(reflex.gaveBack, true);
      assert.equal(result.sleep?.bedTakeBack?.outcome, expected, JSON.stringify(result));
      assert.equal(digStarts(h), 0);
      assert.equal(result.sleep?.respawnSet, expected !== "gone");
      assert.equal(ownBedAt(h.bot, HEAD, BED) === null, expected === "gone");
      assert.equal(personalRespawnObservation(h.bot) === null, expected === "gone");
    });
  }

  /** Her bed is gone and another stands with its head on her head cell, its foot on the far side. */
  const OTHER_FOOT = new Vec3(3, 64, 0);
  const swapBed = (h: FakeHarness, name: string) => {
    for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
    setBed(h, name, OTHER_FOOT, { facing: "west" });
  };

  for (const [why, name] of [["a bed of the same colour", BED], ["a bed of another colour", "blue_bed"]] as const) {
    test(`after a cut dig, ${why} turned onto the head cell is never dug, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      reflexWhen(h, runner, midDig(h), () => swapBed(h, name));
      const result = (await h.clock.settle(pending, SETTLE_MS)).result as SleepResult;
      assert.deepEqual(names(h, HEAD, OTHER_FOOT), [name, name]);
      assert.equal(digStarts(h), 1, "no dig at the other bed");
      assertBrokenNotTaken(h, result, /never appeared/, why);
    });
  }

  for (const [during, expected, change] of [
    ["a bed of the same colour takes its head cell", "gone", (h: FakeHarness) => swapBed(h, BED)],
    ["a region is drawn over it", "kept_region", (h: FakeHarness) => region(h, { x: -5, y: 60, z: -5 }, { x: 5, y: 70, z: 5 })],
  ] as const) {
    test(`when ${during} on the walk back, the bed there is judged again and not dug, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      h.bot.once("entityWake", () => { h.bot.entity.position = FAR.clone(); });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      onceWhen(h, () => h.bot.entity.position.x > 5 && h.bot.entity.position.x < 13, () => change(h));
      const result = await sleepOnce(h, navigation);
      assert.equal(result.sleep?.bedTakeBack?.outcome, expected, JSON.stringify(result));
      assert.equal(digStarts(h), 0);
      assert.equal(result.sleep?.respawnSet, expected !== "gone");
      assert.equal(ownBedAt(h.bot, HEAD, BED) === null, expected === "gone");
    });
  }

  for (const found of ["someone broke it and she holds its item", "she picked up another red bed"] as const) {
    test(`a resume before any dig, after ${found}, ends with every bed item she was given or owed, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      h.bot.once("entityWake", () => { h.bot.entity.position = FAR.clone(); });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      reflexWhen(h, runner, () => h.bot.entity.position.x > 4 && h.bot.entity.position.x < 13, async () => {
        if (found === "someone broke it and she holds its item") for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
        h.entities.spawn({ name: "item", position: h.bot.entity.position.clone(), item: { name: BED, count: 1 } });
        await waitForServerTicks(h.bot, SERVER_ANSWER_TICKS);
        assert.equal(carried(h), 1, "the case's start");
        // Her own bed's drop is laid 3.5 blocks from the head: only a walk onto it collects it.
        const drop = holdDrop(h);
        onceWhen(h, drop.held, () => drop.put(new Vec3(5.5, 64, 0.5)));
      });
      const result = (await h.clock.settle(pending, SETTLE_MS)).result as SleepResult;
      assert.equal(result.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(result));
      assert.equal(result.sleep?.respawnSet, false);
      assert.deepEqual(names(h, FOOT, HEAD), ["air", "air"]);
      // Her own bed dug after the other one was picked up: both are carried. Broken by another: only the one she picked up.
      assert.equal(carried(h), found === "she picked up another red bed" ? 2 : 1);
      assert.equal(itemsLying(h).length, 0);
      assert.equal(ownBedAt(h.bot, HEAD, BED), null);
      assert.equal(personalRespawnObservation(h.bot), null);
    });
  }

  for (const how of ["the run is cancelled", "the request is cancelled while a reflex holds the body"] as const) {
    test(`when ${how} during the take-back the bed and its record stay, and the next night takes it, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      const assertNothingLeft = leftoverCheck(h);
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      let reflex: { gaveBack: boolean; aborted: boolean } | null = null;
      if (how === "the run is cancelled") onceWhen(h, midDig(h), () => void runner.cancelActive("model cancel"));
      else reflex = reflexWhen(h, runner, midDig(h), () => void runner.cancelRequest(runner.request()!.id, "model cancel"));
      const output = await h.clock.settle(pending, SETTLE_MS);
      await h.clock.advance(2_000);
      assert.equal(output.result.status, "cancelled", JSON.stringify(output.result));
      if (reflex) assert.deepEqual([reflex.gaveBack, reflex.aborted], [true, false], "the reflex is left untouched");
      assert.deepEqual(names(h, FOOT, HEAD), [BED, BED]);
      assert.equal(digStarts(h), 1, "nothing digs after the cancel");
      assert.notEqual(ownBedAt(h.bot, HEAD, BED), null);
      assert.notEqual(personalRespawnObservation(h.bot), null);
      assert.equal(takingBackBed(h.bot), false);
      h.server.setDayTime(24_000 + NIGHT);
      assertTaken(h, await sleepOnce(h, navigation), "the next night");
      await h.clock.advance(60_000);
      await assertNothingLeft(navigation);
    });
  }

  test(`after a hurt woke her at night, the next sleep in that bed, slept to the morning, takes it back, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    h.bot.once("sleep", () => h.combat.hurtBot(1, null));
    const woken = await sleepOnce(h, navigation);
    assert.match(woken.sleep?.observation ?? "", /BED_WOKE_AT_NIGHT/, JSON.stringify(woken));
    assertStayed(h, "woken at night");
    assertTaken(h, await sleepOnce(h, navigation), "slept to the morning");
  });

  for (const [which, own, readable] of [
    ["her own bed", true, true],
    ["a bed that is not hers", false, true],
    ["a bed whose cell her metadata does not give", true, false],
  ] as const) {
    test(`a resume with her still asleep in ${which} ${own && readable ? "takes it back" : "leaves it"} at the morning, at ${tps} tps`, async () => {
      const h = own ? ownBedNight(tps) : night(tps, { cells: bedCells(BED, FOOT) });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      const keys = h.bot.registry.entitiesByName.player!.metadataKeys!;
      // In bed, and the attempt has recorded the respawn: it now waits for the wake.
      const asleep = () => h.bot.isSleeping && personalRespawnObservation(h.bot) !== null;
      const reflex = reflexWhen(h, runner, asleep, () => {
        // A planted unreadable value, not a server answer.
        if (!readable) Reflect.set(h.bot.entity.metadata, keys.indexOf("sleeping_pos"), null);
      });
      const result = (await h.clock.settle(pending, SETTLE_MS)).result as SleepResult;
      assert.equal(reflex.gaveBack, true);
      assert.equal(bedUses(h), 1, "the resume found her in bed");
      if (own && readable) {
        assertTaken(h, result, which);
        assert.equal(result.sleep?.observation, TAKEN_ANSWER);
      } else {
        assert.equal(result.status, "succeeded", JSON.stringify(result));
        assert.equal(result.sleep?.bedTakeBack, undefined);
        assertStayed(h, which);
      }
    });
  }

  for (const end of ["completes", "is aborted"] as const) {
    test(`takingBackBed and the taking_back_bed phase hold during a take-back that ${end}, not before, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      let read!: Parameters<Parameters<typeof beginSleep>[3]>[0];
      const run = beginSleep(h.bot, navigation, {}, (reader) => { read = reader; });
      const seen = () => [takingBackBed(h.bot), (read().checkpoint as { phase: string }).phase];
      const samples: unknown[] = [];
      const owner = new AbortController();
      h.bot.once("sleep", () => void samples.push(seen()));
      const stopSampling = h.server.onPacket("block_dig", () => {
        stopSampling();
        samples.push(seen());
        if (end === "is aborted") owner.abort(new Error("a reflex"));
      });
      const attempt = run({ signal: owner.signal });
      if (end === "is aborted") await h.clock.settle(assert.rejects(attempt, /a reflex/), SETTLE_MS);
      else await h.clock.settle(attempt, SETTLE_MS);
      assert.deepEqual(samples, [[false, "sleeping"], [true, "taking_back_bed"]]);
      assert.equal(takingBackBed(h.bot), false, "false once the take-back settled");
    });
  }

  // The cancel during the dig, the cancel while a reflex holds the body and a reflex's resume check the same in their own tests.
  for (const exit of ["a cancel on the walk back", "a cancel on the pickup walk"] as const) {
    test(`${exit} leaves no listener or timer 60 s on, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      if (exit === "a cancel on the walk back") h.bot.once("entityWake", () => { h.bot.entity.position = FAR.clone(); });
      using _timers = h.clock.install();
      const idle = h.clock.pendingGlobalTimers();
      const assertNothingLeft = leftoverCheck(h);
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      const cancel = () => void runner.cancelActive("model cancel");
      if (exit === "a cancel on the walk back") onceWhen(h, () => h.bot.entity.position.x > 4 && h.bot.entity.position.x < 13, cancel);
      else {
        const drop = holdDrop(h);
        onceWhen(h, dugAndHeld(h, drop), () => {
          drop.put(new Vec3(5.5, 64, 0.5));
          onceWhen(h, () => h.bot.entity.position.x > 1, cancel);
        });
      }
      const output = await h.clock.settle(pending, SETTLE_MS);
      assert.equal(output.result.status, "cancelled", JSON.stringify(output.result));
      // At once, not only later: a walk's deadline left armed would run out inside the 60 s and pass.
      await h.clock.settle(navigation.close(), 5_000);
      assert.equal(h.clock.pendingGlobalTimers(), idle, "no timer left at once");
      await h.clock.advance(60_000);
      assert.equal(takingBackBed(h.bot), false);
      await assertNothingLeft(navigation);
    });
  }
}

// By day, an own bed outside every safe zone is not used: it is taken back (plan 2026-12-07-l4b-shelter-bed-2 T10, spec D3).

const DAY_TAKEN_ANSWER = `${sleepOutcomes.takeBack.dayTakeBack} ${sleepOutcomes.takeBack.taken(BED, AT_HEAD)}`;

/** Her own red bed standing on `FOOT`/`HEAD` in a closed pocket, as a night in it left it; she stands in the shaft. */
function ownPocketBed(tps: number, options: FakeBotOptions = {}): FakeHarness {
  const h = night(tps, { ...options, server: { timeOfDay: DAY, ...options.server } });
  bedPocketWorld(h, { floorY: 63, dir: "east" });
  setBed(h, BED, FOOT);
  rememberOwnBed(h.bot, h.bot.blockAt(HEAD)!);
  return h;
}

/** The answer of a day call that took its bed back instead of using it. */
function assertDayTaken(h: FakeHarness, result: SleepResult, why: string): void {
  assertTaken(h, result, why);
  assert.equal(result.sleep?.observation, DAY_TAKEN_ANSWER, why);
  assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "taken", position: AT_HEAD }, why);
  assert.deepEqual([result.sleep?.asleep, result.sleep?.morning, result.sleep?.placedBed], [false, false, false], why);
  assert.equal(result.sleep?.warning, undefined, why);
}

/** A day use as before this rule: the respawn is set and the bed stands. */
function assertDayUse(h: FakeHarness, result: SleepResult, why: string): void {
  assert.equal(result.sleep?.observation, sleepOutcomes.daytimeRespawnSet(result.sleep!.timeOfDay), `${why}: ${JSON.stringify(result)}`);
  assert.equal(result.sleep?.bedTakeBack, undefined, why);
  assertStayed(h, why);
}

for (const tps of RATES) {
  for (const weather of ["clear", "thunder"] as const) {
    test(`a day sleep beside an own pocket bed a refused night left takes it back, not using it, in ${weather} weather, at ${tps} tps`, async () => {
      const h = night(tps, { carried: { [BED]: 1 }, server: { weather } });
      bedPocketWorld(h, { floorY: 63, dir: "east" });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const zombie = h.entities.spawn({ name: "zombie", position: new Vec3(0.5, 67, 0.5) });
      const refused = await sleepOnce(h, navigation);
      assert.match(refused.sleep?.observation ?? "", /BED_HOSTILES_NEARBY/, JSON.stringify(refused));
      assert.deepEqual(names(h, FOOT, HEAD), [BED, BED], "the case's start: the refused night left the bed standing");
      h.entities.remove(zombie.id);
      h.server.setDayTime(24_000 + DAY);
      await h.clock.advance(0);
      const usesBefore = bedUses(h);
      assertDayTaken(h, await sleepOnce(h, navigation), weather);
      assert.equal(bedUses(h), usesBefore, "no day use and no bed click");
    });
  }

  for (const [why, start] of [
    ["only its foot is in her region", () => { const h = ownPocketBed(tps); region(h, { x: -5, y: 60, z: -5 }, { x: 1, y: 70, z: 5 }); return h; }],
    ["only its head is in her region", () => { const h = ownPocketBed(tps); region(h, { x: 2, y: 60, z: -5 }, { x: 8, y: 70, z: 5 }); return h; }],
    ["it is in another player's region", () => {
      const h = ownPocketBed(tps);
      setProtectedRegionsProvider(h.bot, () => [{ regionId: 8, dimension: "overworld", owner: "Alice", label: "hers", min: { x: -5, y: 60, z: -5 }, max: { x: 5, y: 70, z: 5 } }]);
      return h;
    }],
    ["she did not place it", () => {
      const h = night(tps, { server: { timeOfDay: DAY } });
      bedPocketWorld(h, { floorY: 63, dir: "east" });
      setBed(h, BED, FOOT);
      return h;
    }],
  ] as const) {
    test(`a day sleep beside a pocket bed is a day use when ${why}, at ${tps} tps`, async () => {
      const h = start();
      assertDayUse(h, await oneSleep(h), why);
    });
  }

  test(`a day sleep that places the carried bed in a pocket uses it and does not take it back, at ${tps} tps`, async () => {
    const h = night(tps, { carried: { [BED]: 1 }, server: { timeOfDay: DAY } });
    bedPocketWorld(h, { floorY: 63, dir: "east" });
    const result = await oneSleep(h);
    assert.deepEqual([result.sleep?.placedBed, result.sleep?.respawnSet], [true, true], JSON.stringify(result));
    assert.equal(result.sleep?.bedTakeBack, undefined);
    assert.equal(digStarts(h), 0);
  });

  test(`by day with no bed carried, an own bed out of reach is walked to and used, not taken back, at ${tps} tps`, async () => {
    const h = night(tps, { cells: bedCells(BED, FOOT), server: { timeOfDay: DAY } });
    rememberOwnBed(h.bot, h.bot.blockAt(HEAD)!);
    h.bot.entity.position = new Vec3(-4.5, 64, 0.5);
    const result = await oneSleep(h);
    assert.equal(result.sleep?.observation, sleepOutcomes.daytimeRespawnSet(result.sleep!.timeOfDay), JSON.stringify(result));
    assert.equal(result.sleep?.bedTakeBack, undefined);
    assert.equal(digStarts(h), 0);
  });

  for (const [record, at] of [["no respawn record", null], ["the respawn at its head", HEAD], ["the respawn at its foot", FOOT]] as const) {
    test(`a day take-back with no free slot keeps the bed, with ${record}, and a call with a slot takes it, at ${tps} tps`, async () => {
      const slots = Object.fromEntries(Array.from({ length: 36 }, (_, index) => [index + 9, { name: "dirt", count: 64 }]));
      const h = ownPocketBed(tps, { slots });
      if (at) recordPersonalRespawn(h.bot, at);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const result = await sleepOnce(h, navigation);
      const kept = `The ${BED} at 2,64,0 stays: no free inventory slot to carry it${at ? "; it is still your respawn point" : ""}.`;
      assert.equal(result.sleep?.observation, `${sleepOutcomes.takeBack.dayTakeBack} ${kept} ${sleepOutcomes.takeBack.dayRetry}`, JSON.stringify(result));
      assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "kept_no_room", position: AT_HEAD });
      assert.equal(result.sleep?.respawnSet, false, "this call set no respawn");
      assert.equal(result.sleep?.warning, sleepOutcomes.noBedInInventory(BED, result.sleep!.bedPosition!));
      assert.equal(digStarts(h), 0);
      assert.equal(bedUses(h), 0);
      // One stack of the 36 gone: one slot free.
      setCarriedCount(h.inventory, h.bot.registry, h.bot.registry.itemsByName.dirt!.id, 35 * 64);
      assert.equal((await sleepOnce(h, navigation)).sleep?.bedTakeBack?.outcome, "taken", "the next call, as the text says");
    });
  }

  test(`a reflex during the day take-back: the resume takes it once, with no day use, at ${tps} tps`, async () => {
    const h = ownPocketBed(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const { runner, pending } = runSleep(h, navigation);
    const reflex = reflexWhen(h, runner, midDig(h));
    const output = await h.clock.settle(pending, SETTLE_MS);
    assert.equal(reflex.took, true, "the reflex took the body mid-dig");
    assertDayTaken(h, output.result as SleepResult, "resumed");
    assert.equal(bedUses(h), 0);
    assert.deepEqual(output.interruptions, ["a reflex"]);
    await h.clock.advance(60_000);
    await assertNothingLeft(navigation);
  });

  test(`a cancelled day take-back leaves the bed and its record, and the next day call takes it, at ${tps} tps`, async () => {
    const h = ownPocketBed(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const { runner, pending } = runSleep(h, navigation);
    onceWhen(h, midDig(h), () => void runner.cancelActive("model cancel"));
    const output = await h.clock.settle(pending, SETTLE_MS);
    assert.equal(output.result.status, "cancelled", JSON.stringify(output.result));
    assert.equal(takingBackBed(h.bot), false);
    assert.notEqual(ownBedAt(h.bot, HEAD, BED), null);
    await h.clock.advance(2_000);
    assertDayTaken(h, await sleepOnce(h, navigation), "the next day call");
    await h.clock.advance(60_000);
    await assertNothingLeft(navigation);
  });

  test(`a server stopped during the day take-back ends it BED_NOT_TAKEN_BACK within the stall bound, nothing left, at ${tps} tps`, async () => {
    const h = ownPocketBed(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    let stoppedAt: number | null = null;
    h.server.onPacket("block_dig", () => { stoppedAt ??= h.clock.now(); h.server.stop(); });
    const result = await sleepOnce(h, navigation);
    assert.notEqual(stoppedAt, null, "the server was stopped during the dig");
    // As the night take-back: the route retries an unconfirmed dig once, so two stall bounds.
    assert.ok(h.clock.now() - stoppedAt! <= 2 * SERVER_CLOCK_STOPPED_MS + 10_000, `answered ${h.clock.now() - stoppedAt!} ms after the stop`);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    const detail = result.sleep!.bedTakeBack!.detail!;
    const { dayTakeBack, dayRetry, failed } = sleepOutcomes.takeBack;
    assert.equal(result.sleep?.observation, `${dayTakeBack} ${failed(BED, AT_HEAD, detail)} ${dayRetry}`);
    assert.match(result.sleep!.observation, /\[BED_NOT_TAKEN_BACK\]/);
    assert.deepEqual([result.sleep?.respawnSet, result.sleep?.morning], [false, false]);
    assert.notEqual(ownBedAt(h.bot, HEAD, BED), null);
    await assertNothingLeft(navigation);
  });

  test(`next action: the night after a day take-back, sleep places the carried bed in the same pocket again, at ${tps} tps`, async () => {
    const h = ownPocketBed(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    assertDayTaken(h, await sleepOnce(h, navigation), "by day");
    h.server.setDayTime(NIGHT + 24_000);
    await h.clock.advance(0);
    const next = await sleepOnce(h, navigation);
    assert.equal(next.status, "succeeded", `from ${h.bot.entity.position}: ${JSON.stringify(next)}`);
    assert.equal(next.sleep?.placedBed, true);
    assert.equal(next.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(next.sleep));
    assert.equal(carried(h), 1);
  });

  // Spec D9: the bed in a roofed pocket, the bot elsewhere with no bed carried. The walk's budget: `sleep.test.ts` "bed walk".
  test(`next action: an own pocket bed 6 blocks off is walked to at night, slept in and taken back after the dawn wake, at ${tps} tps`, async () => {
    // Late in the night and a share above 100: the wake is the measured dawn one (contract `bed-wake-position-pocket`), not the unmeasured skip.
    const h = ownPocketBed(tps, { server: { timeOfDay: 23_300, playersSleepingPercentage: 101 } });
    h.bot.entity.position = new Vec3(-4.5, 64, 0.5);
    const result = await oneSleep(h);
    assert.deepEqual([result.status, result.sleep?.morning, result.sleep?.bedTakeBack?.outcome], ["succeeded", true, "taken"], JSON.stringify(result));
    assert.equal(carried(h), 1);
    assert.deepEqual(names(h, FOOT, HEAD), ["air", "air"]);
  });
}

test("the sleep description says a bed outside every protected region is taken back by day too, not that it stays", () => {
  assert.match(SLEEP_DESCRIPTION, /after a night slept to the morning, or when a later sleep call by day would use it \(it is then taken back, not used\)/);
  assert.match(SLEEP_DESCRIPTION, /A bed inside a protected region stays\./);
  assert.doesNotMatch(SLEEP_DESCRIPTION, /by day, or inside a protected region, the bed stays/);
});
