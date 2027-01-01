/** The zone watch (collaboration S1c, spec D2, D5-D7): when a pass runs, and what it writes to the bot's own store. */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { PlotRegionRequest, ProtectedRegionStore } from "../bot-data/protected-regions.js";
import { readSignMemoryOp } from "../bot-data/operations/places.js";
import { SignMemory } from "../bot-data/sign-claims.js";
import type { SqlBotData } from "../bot-data/sql-bot-data.js";
import { createNavigationRuntime } from "../navigation/index.js";
import { createNavigateAction } from "../actions/navigate/navigate.js";
import { ActionRunner } from "../session/action-runner.js";
import { createFakeClock, listenersAddedSince, type FakeHarness } from "../test-support/fake-bot/index.js";
import { captureStderr } from "../test-support/stderr.js";
import {
  AYLA_DOOR, BOT, DIMENSION, FARM, FARM_ROW, HOME_ROW, doors, farmAt, p, zoneScene,
  type Zone, type ZoneOptions,
} from "../test-support/zone-watch-scene.js";
import { attachZoneWatch, ZONE_RESCAN_TICKS, ZONE_SLOW_MS } from "./zone-watch.js";

const SOIL = [p(16, 63, 0), p(18, 63, 0), p(17, 63, -1), p(17, 63, 1)];

/** A zone with Ayla's signed door and the two rows already written by one pass. */
async function written(t: TestContext, options: ZoneOptions = {}): Promise<Zone> {
  const z = await zoneScene(t, options);
  await z.sign("Ayla", AYLA_DOOR);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), [HOME_ROW, FARM_ROW]);
  return z;
}

const removeSoil = (z: Zone) => {
  for (const cell of SOIL) z.harness.world.setCell(new Vec3(cell.x, cell.y, cell.z), "dirt");
};

/** A plot row of the bot's told or asked kind, as `protect_region` stores it. */
const asked = (kind: PlotRegionRequest["kind"], centre: PlotRegionRequest["centre"], extra: Partial<PlotRegionRequest> = {}): PlotRegionRequest =>
  ({ dimension: DIMENSION, kind, centre, owner: "Ayla", label: kind, reason: "told", createdBy: BOT, ...extra });

/** Every store call a pass can make. */
function storeCalls(t: TestContext, store: ProtectedRegionStore): () => number {
  const calls = (["released", "protect", "protectPlot", "removeSeen", "setSeenVillage"] as const).map((name) => t.mock.method(store, name));
  return () => calls.reduce((total, call) => total + call.mock.callCount(), 0);
}

/** `released`, read once by every pass that has something to do, held until `release`. */
function heldPass(t: TestContext, store: ProtectedRegionStore) {
  const real = store.released.bind(store);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const calls = t.mock.method(store, "released", async () => {
    await gate;
    return real();
  });
  return { calls: () => calls.mock.callCount(), release };
}

// ── What a pass writes ────────────────────────────────────────────────────────────────────

for (const feet of [new Vec3(0.5, 64, -20.5), new Vec3(16.5, 64, 3.5)]) {
  test(`a claim and a farm beside it become two seen rows that refuse a change, from ${feet.x} ${feet.z}`, async (t) => {
    const z = await zoneScene(t, { feet });
    await z.sign("Ayla", AYLA_DOOR);
    await z.until(() => z.store.list().length === 2, "both rows from the body ticks");
    assert.deepEqual(z.rows(), [HOME_ROW, FARM_ROW]);
    // The owner is sign text: whether the refusal quotes it is not this test's subject.
    assert.match(z.refusal(p(18, 63, 0)) ?? "", /'farm' \(owner "?Ayla"?\)/);
    assert.equal(z.refusal(p(40, 63, 0)), null, "next action: a cell outside every plot is free");
  });
}

test("a bot inside a land when its rows are written walks out of it", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const z = await zoneScene(t, { clock, simulatePhysics: true, feet: new Vec3(3.5, 64, 3.5) });
  await z.sign("Ayla", AYLA_DOOR);
  await z.zones.passNow();
  assert.ok(z.refusal(p(3, 63, 3)), "the bot stands on Ayla's home plot");
  await using navigation = createNavigationRuntime(z.harness.bot);
  const walk = await clock.settle(new ActionRunner().run(createNavigateAction(z.harness.bot, navigation),
    { x: 3, y: 64, z: -15, range: 0, dig: true, scaffold: true }), 120_000);
  assert.equal(walk.result.status, "succeeded", JSON.stringify(walk.result));
});

test("a farm passes to the signer left in one pass: the old row is dropped before the new one is added", async (t) => {
  const bo = p(21, 64, 0);
  const z = await zoneScene(t, { cells: { ...doors(AYLA_DOOR, bo), ...farmAt(p(38, 63, 0)) } });
  await z.sign("Ayla", AYLA_DOOR);
  await z.sign("Bo", bo);
  await z.zones.passNow();
  await z.forgetSign(AYLA_DOOR);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), ["Bo home 21 0 seen", "Bo farm 38 0 seen"]);
});

for (const [x, rescans] of [[65.5, 1], [66.5, 0]] as const) {
  test(`a stored farm alone within 48 keeps the rescan, its door farther (x ${x})`, async (t) => {
    const z = await written(t);
    z.harness.bot.entity.position = new Vec3(x, 64, 0.5);
    await z.zones.passNow();
    const passes = t.mock.method(z.store, "released");
    await z.harness.clock.advance((ZONE_RESCAN_TICKS + 30) * 50);
    assert.equal(passes.mock.callCount(), rescans);
  });
}

test("soil removed drops the farm row; then every sign forgotten removes the rest", async (t) => {
  const z = await written(t);
  removeSoil(z);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), [HOME_ROW]);
  assert.equal(z.refusal(p(18, 63, 0)), null);
  await z.forgetSign(AYLA_DOOR);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), []);
});

test("a drop whose row was told meanwhile is kept", async (t) => {
  const z = await written(t);
  removeSoil(z);
  const remove = z.store.removeSeen.bind(z.store);
  const removed = t.mock.method(z.store, "removeSeen", async (regionId: number) => {
    await z.store.protectPlot(asked("farm", FARM));
    return remove(regionId);
  });
  await z.zones.passNow();
  assert.equal(removed.mock.callCount(), 1);
  assert.deepEqual(z.rows(), [HOME_ROW, "Ayla farm 17 0"]);
});

test("a told village row linked to the zone makes its seen rows village rows, until it is removed", async (t) => {
  const z = await written(t);
  const outcome = await z.store.protectPlot(asked("home", p(-21, 64, 0), { owner: "Cy", village: true }));
  assert.ok(outcome.kind === "created", outcome.kind);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), [`${HOME_ROW} village`, `${FARM_ROW} village`, "Cy home -21 0 village"]);
  await z.store.unprotect(outcome.region.regionId);
  await z.zones.passNow();
  assert.deepEqual(z.rows(), [HOME_ROW, FARM_ROW]);
});

test("a released box stays out at the next rescan, and the house of its owner is free outside the other's plot", async (t) => {
  const bo = p(12, 64, 0);
  const z = await zoneScene(t, { cells: doors(AYLA_DOOR, bo) });
  await z.sign("Ayla", AYLA_DOOR);
  await z.sign("Bo", bo);
  await z.zones.passNow();
  const box = z.store.list().find((row) => row.plot === undefined);
  assert.ok(box?.owner === "Bo", z.rows().join(", "));
  assert.match(z.refusal(p(12, 64, 1)) ?? "", /owner "?Bo"?\)/);
  await z.store.unprotect(box.regionId);
  const passes = t.mock.method(z.store, "released");
  const from = z.harness.bot.time.age;
  await z.until(() => passes.mock.callCount() > 0, "a rescan");
  assert.ok(z.harness.bot.time.age - from <= ZONE_RESCAN_TICKS + 20, "within one time packet of the rescan age");
  assert.deepEqual(z.rows(), [HOME_ROW]);
  assert.equal(z.refusal(p(12, 64, 1)), null, "next action: a cell of Bo's house outside Ayla's plot");
});

for (const placedBy of [null, BOT]) {
  test(`a farm touching only Bo's home takes Bo, the signed home it touches (spec D4)${placedBy === null ? "" : ", Bo's sign placed by the bot"}`, async (t) => {
    const bo = p(21, 64, 0);
    const z = await zoneScene(t, { cells: { ...doors(AYLA_DOOR, bo), ...farmAt(p(38, 63, 0)) } });
    await z.sign("Ayla", AYLA_DOOR);
    await z.sign("Bo", bo, placedBy);
    await z.zones.passNow();
    assert.deepEqual(z.rows(), [HOME_ROW, ...(placedBy === null ? ["Bo home 21 0 seen"] : []), "Bo farm 38 0 seen"]);
    assert.match(z.refusal(p(39, 63, 0)) ?? "", /owner "?Bo"?\)/);
  });
}

// ── When a pass runs, and when it writes nothing ──────────────────────────────────────────

test("no claim by another and no seen row: no store call", async (t) => {
  const z = await zoneScene(t);
  const calls = storeCalls(t, z.store);
  await z.zones.passNow();
  await z.sign(BOT, AYLA_DOOR);
  await z.zones.passNow();
  await z.harness.clock.advance(20_000);
  assert.equal(calls(), 0);
});

test("a failed first load of the signs: no pass until a load succeeds", async (t) => {
  captureStderr(t);
  let failing = true;
  const z = await zoneScene(t, {
    signs: (data) => {
      const run = data.run.bind(data);
      data.run = ((operation, args) => (failing && operation.name === readSignMemoryOp.name
        ? Promise.reject(new Error("disk")) : run(operation, args))) as SqlBotData["run"];
      return new SignMemory(data, BOT);
    },
  });
  await z.store.protectPlot(asked("home", AYLA_DOOR, { seen: true }));
  const calls = storeCalls(t, z.store);
  await z.zones.passNow();
  assert.equal(calls(), 0, "a memory never loaded holds no sign: every seen row would be dropped");
  assert.deepEqual(z.rows(), [HOME_ROW]);
  failing = false;
  await z.sign("Ayla", AYLA_DOOR);
  await z.zones.passNow();
  assert.ok(calls() > 0);
  assert.deepEqual(z.rows(), [HOME_ROW, FARM_ROW]);
});

/**
 * The world age told to the bot, made `age`: the server runs to that tick and the time is sent again while it is
 * stopped, so the age holds while body ticks go on. The stop is longer than a stall the game catches up.
 */
async function holdAge(harness: FakeHarness, age: number): Promise<void> {
  harness.server.resume();
  // At most one server tick a 50 ms slice, at 20 and at 10 tps: the loop lands on the age exactly.
  for (let slice = 0; harness.server.gameTime < age; slice++) {
    assert.ok(slice < 1_000, `the server stayed at ${harness.server.gameTime}`);
    await harness.clock.advance(50);
  }
  harness.server.stop();
  assert.equal(harness.server.gameTime, age);
  harness.server.resendTime();
  assert.equal(harness.bot.time.age, age);
  await harness.clock.advance(2_500);
}

for (const ticksPerSecond of [20, 10]) {
  test(`a rescan comes ${ZONE_RESCAN_TICKS} world ticks after a pass, not 1 sooner (${ticksPerSecond} tps)`, async (t) => {
    const z = await written(t, { ticksPerSecond });
    z.harness.server.stop();
    z.harness.server.resendTime();
    const from = z.harness.bot.time.age;
    await z.zones.passNow();
    const passes = t.mock.method(z.store, "released");
    await holdAge(z.harness, from + ZONE_RESCAN_TICKS - 1);
    assert.equal(passes.mock.callCount(), 0);
    await holdAge(z.harness, from + ZONE_RESCAN_TICKS);
    assert.equal(passes.mock.callCount(), 1);
  });
}

test("with the server stopped the clock goes on and no rescan runs", async (t) => {
  const z = await written(t);
  z.harness.server.stop();
  const passes = t.mock.method(z.store, "released");
  await z.harness.clock.advance(60_000);
  assert.equal(passes.mock.callCount(), 0);
});

for (const [x, rescans] of [[48.5, 1], [49.5, 0]] as const) {
  test(`a rescan needs a zone plot within 48 blocks of the feet (x ${x})`, async (t) => {
    const z = await zoneScene(t, { cells: doors(AYLA_DOOR), feet: new Vec3(x, 64, 0.5) });
    await z.sign("Ayla", AYLA_DOOR);
    await z.zones.passNow();
    const passes = t.mock.method(z.store, "released");
    await z.harness.clock.advance((ZONE_RESCAN_TICKS + 30) * 50);
    assert.equal(passes.mock.callCount(), rescans);
  });
}

test("a tick while a pass is held starts no second one; a scan meanwhile is passed after it", async (t) => {
  const z = await written(t);
  const held = heldPass(t, z.store);
  z.zones.signsScanned();
  await z.until(() => held.calls() === 1, "the pass after a scan");
  z.zones.signsScanned();
  await z.harness.clock.advance(30_000);
  assert.equal(held.calls(), 1);
  held.release();
  await z.until(() => held.calls() === 2, "the pass for the scan that came during the held one");
});

test("after dispose: no listener is left, and no tick starts a pass or writes", async (t) => {
  const z = await zoneScene(t);
  // The body-tick pacer is shared: released first, so that what a fresh watch adds is counted alone.
  z.zones[Symbol.dispose]();
  const added = listenersAddedSince(z.harness.bot);
  const zones = attachZoneWatch(z.harness.bot, z.store, z.signs);
  assert.equal(added("physicsTick"), 1);
  zones[Symbol.dispose]();
  for (const event of ["physicsTick", "mount", "dismount", "death", "end"]) assert.equal(added(event), 0, event);
  await z.sign("Ayla", AYLA_DOOR);
  const calls = storeCalls(t, z.store);
  zones.signsScanned();
  await zones.passNow();
  await z.harness.clock.advance(30_000);
  assert.equal(calls(), 0);
  assert.deepEqual(z.rows(), []);
});

for (const [stop, what] of [
  [(z: Zone) => z.zones[Symbol.dispose](), "a dispose"],
  [(z: Zone) => { z.harness.bot.game.dimension = "the_nether"; }, "a dimension change"],
] as const) {
  test(`${what} while a pass is held: it writes nothing`, async (t) => {
    const z = await zoneScene(t);
    await z.sign("Ayla", AYLA_DOOR);
    const held = heldPass(t, z.store);
    const pass = z.zones.passNow();
    await z.until(() => held.calls() === 1, "the pass started");
    stop(z);
    held.release();
    await pass;
    assert.deepEqual(z.rows(), []);
  });

  test(`${what} between two writes stops the further ones`, async (t) => {
    const z = await zoneScene(t);
    await z.sign("Ayla", AYLA_DOOR);
    const real = z.store.protectPlot.bind(z.store);
    t.mock.method(z.store, "protectPlot", async (request: PlotRegionRequest) => {
      const outcome = await real(request);
      stop(z);
      return outcome;
    });
    await z.zones.passNow();
    assert.deepEqual(z.rows(), [HOME_ROW]);
  });
}

test("a refused add is skipped and the rest is written", async (t) => {
  const z = await zoneScene(t);
  await z.sign("Ayla", AYLA_DOOR);
  const real = z.store.protectPlot.bind(z.store);
  t.mock.method(z.store, "protectPlot", async (request: PlotRegionRequest) =>
    (request.kind === "home" ? { kind: "limit_reached" as const } : real(request)));
  await z.zones.passNow();
  assert.deepEqual(z.rows(), [FARM_ROW]);
  assert.deepEqual(z.logs, []);
});

test("a failed store call leaves the rest for the next pass and is logged once a minute", async (t) => {
  const z = await zoneScene(t);
  await z.sign("Ayla", AYLA_DOOR);
  const failing = t.mock.method(z.store, "protectPlot", async () => { throw new Error("store gone"); });
  await z.zones.passNow();
  await z.zones.passNow();
  assert.equal(failing.mock.callCount(), 2, "one call each pass: the farm is left");
  assert.deepEqual(z.logs, ["[zone-watch] pass failed: store gone"]);
  z.mono.ms += 60_000;
  await z.zones.passNow();
  assert.equal(z.logs.length, 2);
  failing.mock.restore();
  await z.zones.passNow();
  assert.deepEqual(z.rows(), [HOME_ROW, FARM_ROW]);
});

test(`a pass over ${ZONE_SLOW_MS} ms is logged once a minute, one of ${ZONE_SLOW_MS} ms is not`, async (t) => {
  const z = await written(t);
  z.mono.step = ZONE_SLOW_MS;
  await z.zones.passNow();
  assert.deepEqual(z.logs, []);
  z.mono.step = ZONE_SLOW_MS + 1;
  await z.zones.passNow();
  await z.zones.passNow();
  assert.deepEqual(z.logs, [`[zone-watch] pass took ${ZONE_SLOW_MS + 1} ms (2 rows stored, 0 to add, 0 to drop)`]);
});
