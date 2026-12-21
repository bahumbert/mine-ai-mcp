import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { SqlBotData, botEventSchema } from "../../bot-data/index.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import { type FakeClock, type FakeHarness, createFakeBot, createFakeClock, itemOf } from "../../test-support/fake-bot/index.js";
import { beginThrowOp, observeThrowOp } from "../../bot-data/operations/places.js";
import { holdBotDataRuns } from "../../test-support/bot-data.js";
import { captureStderr } from "../../test-support/stderr.js";
import { createLocateStrongholdAction, loadedStrongholdFrame } from "./locate-stronghold.js";
import { locateStrongholdInputSchema, locateStrongholdResultSchema } from "./contract.js";
import { StrongholdEyeFlights, awaitFlight } from "./throw-eye.js";
import { StrongholdThrows } from "./throw-store.js";
import { triangulate, type Bearing } from "./triangulation.js";
import { strongholdSupplies } from "./supplies.js";

const registry = minecraftData("1.21.4");
const bearing = (x: number, z: number, tx: number, tz: number): Bearing => {
  const length = Math.hypot(tx - x, tz - z);
  return { start: { x, y: 70, z }, end: { x: x + (12 * (tx - x)) / length, y: 78, z: z + (12 * (tz - z)) / length } };
};
const makeData = () =>
  SqlBotData.create({ storage: { kind: "temporary" }, identity: { worldId: "test", scope: { kind: "shared" } } });
/** The eyes of ender the tests throw: the ids of the entities the server spawns, the first the one the bot threw. */
const THROWN_EYE_ID = 42;
const OTHER_EYE_ID = 99;

/**
 * The locator's harness bot at (0, 70, 0). Its world has no chunk columns (`findLoadedBlockPositions` scans those):
 * `loadedColumns` lists the chunks a test names (none by default). Recovering a spent eye
 * waits on the global timers: a test that reaches it passes a mocked clock and installs it.
 */
function fixture(clock?: FakeClock, loadedColumns: readonly (readonly [number, number])[] = [], carried?: Readonly<Record<string, number>>) {
  let activations = 0;
  const harness = createFakeBot({
    clock,
    username: "Locator",
    position: new Vec3(0, 70, 0),
    loadedColumns,
    carried,
    overrides: {
      activateItem: () => {
        activations++;
      },
    },
  });
  const { bot } = harness;
  /** The server spawns an eye (`entitySpawn`, on the bot): by default at the bot's hand, where it throws one. */
  const eye = (id = THROWN_EYE_ID, position = new Vec3(0, 71.5, 0)) => harness.entities.spawn({ id, name: "eye_of_ender", position, uuid: `eye-${id}` });
  return { bot, harness, activations: () => activations, eye };
}

/** Put `stacks` in the window's slots from `first` on, as the server's `set_slot` does. */
function fillSlots(harness: FakeHarness, first: number, stacks: readonly ({ name: string; count: number } | null)[]) {
  stacks.forEach((stack, index) => {
    if (stack) harness.inventory.updateSlot(first + index, itemOf(harness.bot.registry, stack.name, stack.count));
  });
}
test("intersects forward rays in every quadrant without slope singularities", () => {
  for (const [x, z] of [
    [0, -500],
    [500, 0],
    [-500, 0],
    [0, 500],
    [-500, -500],
  ]) {
    const found = triangulate(bearing(0, 0, x!, z!), bearing(32, -32, x!, z!));
    assert.ok(found);
    assert.ok(Math.hypot(found.x - x!, found.z - z!) < 1e-6);
  }
});
test("refuses parallel, backwards, sub-block and poorly conditioned bearings", () => {
  assert.equal(triangulate(bearing(0, 0, 100, 0), bearing(0, 32, 100, 32)), null);
  assert.equal(triangulate(bearing(0, 0, -100, 0), bearing(32, 32, 100, 0)), null);
  assert.equal(
    triangulate({ start: { x: 0, y: 70, z: 0 }, end: { x: 0.01, y: 80, z: 0 } }, bearing(32, 32, 500, 0)),
    null,
  );
  assert.equal(triangulate(bearing(0, 0, 1e6, 0), bearing(0, 32, 1e6, 0)), null);
});
test("SQLite survives reopen and isolates search, bot, dimension and world", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "stronghold-"));
  const options = {
    storage: { kind: "persistent" as const, root },
    identity: { worldId: "one", scope: { kind: "shared" as const } },
  };
  let data = SqlBotData.create(options);
  try {
    const store = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
    const id = store.begin({ x: 1, y: 70, z: 1 });
    const b = bearing(0, 0, 0, -500);
    store.observe(id, "uuid", b.start, b.end);
    store.finish(id, "observed");
    data.close();
    data = SqlBotData.create(options);
    assert.equal((await StrongholdThrows.open(data, "Locator", "overworld", "trip")).read()[0]?.throw_id, id);
    assert.equal(data.read("SELECT bearing_degrees FROM stronghold_throws")[0]?.bearing_degrees, 0);
    for (const args of [
      ["Other", "overworld", "trip"],
      ["Locator", "the_nether", "trip"],
      ["Locator", "overworld", "another"],
    ])
      assert.equal((await StrongholdThrows.open(data, args[0]!, args[1]!, args[2]!)).read().length, 0);
    using other = SqlBotData.create({ ...options, identity: { ...options.identity, worldId: "two" } });
    assert.equal(other.read("SELECT * FROM stronghold_throws").length, 0);
  } finally {
    data.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("a search's throws are read once", async (t) => {
  using data = makeData();
  const syncReads = t.mock.method(data, "read");
  const operationRuns = t.mock.method(data, "run");
  const store = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
  const id = store.begin({ x: 1, y: 70, z: 1 });
  const b = bearing(0, 0, 0, -500);
  store.observe(id, "uuid", b.start, b.end);
  store.finish(id, "observed");
  for (let i = 0; i < 5; i++) assert.equal(store.read()[0]?.state, "observed");
  // Writes post through `run` too: only the read operations count as reads of the store.
  const reads = operationRuns.mock.calls.filter((call) => call.arguments[0].kind === "read").length;
  assert.equal(syncReads.mock.callCount() + reads, 1);
});
test("a throw kept in memory after its write is refused stays in the search's list, the refusal is logged once and settled rejects with it", async (t) => {
  const lines = captureStderr(t);
  const data = makeData();
  const store = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
  data.close();
  const id = store.begin({ x: 1, y: 70, z: 1 });
  const b = bearing(0, 0, 0, -500);
  store.observe(id, "uuid", b.start, b.end);
  assert.equal(store.read()[0]?.state, "tracking");
  await assert.rejects(store.settled(), /could not be saved: SqlBotData is closed/u);
  assert.deepEqual(lines, ["[stronghold-throws] SqlBotData is closed.\n"], "both refusals have one message: logged once");
  await store.settled(); // what was refused is reported once
});
test("opening a search on a closed store rejects instead of reading an empty list", async () => {
  const data = makeData();
  data.close();
  await assert.rejects(StrongholdThrows.open(data, "Locator", "overworld", "trip"));
});
test("a throw whose observation the store refused ends the locate with that error, and the next locate reads only what the store holds", async (t) => {
  const lines = captureStderr(t);
  using data = makeData();
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture(clock, [], { ender_eye: 2 });
  using flights = new StrongholdEyeFlights(f.bot);
  const navigation = { navigate: async () => ({ status: "completed", elapsedMs: 1 }) } as unknown as NavigationRuntime;
  const action = createLocateStrongholdAction(f.bot, navigation, data, flights);
  const locate = () => action.begin(action.parse({ search_id: "trip" }), new AbortController().signal, () => {})({});
  const realRun = data.run;
  holdBotDataRuns(data, observeThrowOp, { fail: new Error("disk full") }).release();

  const running = locate();
  await clock.advance(10); // the eye is thrown and its flight observed
  const entity = f.eye();
  entity.position = new Vec3(0, 74, -3);
  f.bot.emit("entityMoved", entity);
  f.harness.entities.remove(entity.id);
  const refused = await clock.settle(running, 20_000);

  assert.equal(refused.status, "partial", JSON.stringify(refused));
  assert.match("error" in refused ? refused.error : "", /could not be saved.*disk full/u);
  assert.equal(f.activations(), 1);
  // Memory was ahead of the store: the throw row is there, its observation is not.
  assert.deepEqual(data.read("SELECT state, start_json FROM stronghold_throws"), [{ state: "observed", start_json: null }]);
  assert.match(lines.join(""), /\[stronghold-throws\] disk full/u);
  data.run = realRun;
  // The next locate reads the store: the throw has no bearing, so it spends a new eye instead of reporting an estimate.
  const next = locate();
  await clock.advance(10);
  assert.equal(f.activations(), 2, "the next locate threw another eye: the lost observation is not an estimate");
  f.bot.emit("end", "test over");
  await clock.settle(next, 20_000);
});

test("a throw whose start the store refused is not listed as saved, and the error says what to do next", async (t) => {
  const lines = captureStderr(t);
  using data = makeData();
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture(clock, [], { ender_eye: 2 });
  using flights = new StrongholdEyeFlights(f.bot);
  const navigation = { navigate: async () => ({ status: "completed", elapsedMs: 1 }) } as unknown as NavigationRuntime;
  const action = createLocateStrongholdAction(f.bot, navigation, data, flights);
  holdBotDataRuns(data, beginThrowOp, { fail: new Error("disk full") }).release();

  const running = action.begin(action.parse({ search_id: "trip" }), new AbortController().signal, () => {})({});
  await clock.advance(10);
  const entity = f.eye();
  f.harness.entities.remove(entity.id);
  const refused = await clock.settle(running, 20_000);

  assert.equal(refused.status, "failed", JSON.stringify(refused));
  assert.match("error" in refused ? refused.error : "", /could not be saved: disk full.*call locate_stronghold again/su);
  const held = Number(data.read("SELECT COUNT(*) AS n FROM stronghold_throws")[0]?.n);
  assert.equal(refused.throwIds.length, held, "the result lists only the throws the store holds");
  assert.match(lines.join(""), /\[stronghold-throws\] disk full/u);
});

test("a locate started while a cancelled flight is still in the air uses that flight's final bearing, not a new eye", async () => {
  using data = makeData();
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture(clock, [], { ender_eye: 2 });
  using flights = new StrongholdEyeFlights(f.bot);
  const navigation = { navigate: async () => ({ status: "completed", elapsedMs: 1 }) } as unknown as NavigationRuntime;
  // An earlier east-bound bearing is saved; the cancelled locate's flight adds a north-bound one that is still in the air.
  const earlier = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
  const seed = bearing(-50, -40, 500, -40);
  const seedId = earlier.begin(seed.start);
  earlier.observe(seedId, seedId, seed.start, seed.end);
  earlier.finish(seedId, "observed");
  const cancelled = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
  flights.start(cancelled); // its throw is tracking, its start equals its end
  const entity = f.eye();
  const action = createLocateStrongholdAction(f.bot, navigation, data, flights);
  const running = action.begin(action.parse({ search_id: "trip", phase: "estimate" }), new AbortController().signal, () => {})({});
  await clock.advance(10); // the new locate has opened its store and waits for the flight
  entity.position = new Vec3(0, 74, -3);
  f.bot.emit("entityMoved", entity);
  f.harness.entities.remove(entity.id); // the flight ends: observed, heading north
  const result = await clock.settle(running, 20_000);

  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.ok(result.estimate && Math.abs(result.estimate.x) < 1e-6 && Math.abs(result.estimate.z + 40) < 1e-6, "the two bearings cross at 0,-40");
  assert.equal(f.activations(), 1, "only the cancelled locate's eye was thrown: no second eye");
});

test("cancelling the wait preserves later airborne measurements and removes flight listeners at disappearance", async () => {
  using data = makeData();
  const f = fixture();
  using flights = new StrongholdEyeFlights(f.bot);
  const store = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
  flights.start(store);
  assert.equal(store.read()[0]?.state, "pending");
  const entity = f.eye();
  entity.position = new Vec3(0, 74, -3);
  f.bot.emit("entityMoved", entity);
  const stop = new AbortController();
  const waiting = flights.wait(stop.signal);
  stop.abort(new Error("cancelled for test"));
  await assert.rejects(waiting, /cancelled for test/);
  assert.equal(store.read()[0]?.end_json?.z, -3);
  entity.position = new Vec3(0, 79, -12);
  f.bot.emit("entityMoved", entity);
  f.harness.entities.remove(entity.id);
  await flights.wait();
  assert.equal(store.read().length, 1);
  assert.equal(store.read()[0]?.end_json?.z, -12);
  assert.equal(store.read()[0]?.state, "observed");
  assert.equal(f.activations(), 1);
  for (const event of ["entitySpawn", "entityMoved", "entityGone", "end"] as const)
    assert.equal(f.bot.listenerCount(event), 0);
});
test("unrelated eyes are ignored and runtime disposal persists an incomplete observation before DB close", async () => {
  using data = makeData();
  const f = fixture();
  const flights = new StrongholdEyeFlights(f.bot);
  const store = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
  flights.start(store);
  f.eye(OTHER_EYE_ID, new Vec3(50, 70, 0));
  assert.equal(store.read()[0]?.entity_uuid, null);
  f.eye();
  f.harness.entities.remove(OTHER_EYE_ID);
  assert.equal(store.read()[0]?.state, "tracking");
  flights[Symbol.dispose]();
  assert.equal(store.read()[0]?.state, "incomplete");
  assert.equal(f.bot.listenerCount("entityMoved"), 0);
});
test("pre-aborted waits return without attaching abort listeners", async () => {
  const signal = AbortSignal.abort(new Error("already cancelled"));
  await assert.rejects(awaitFlight(Promise.resolve(), signal), /already cancelled/);
});
test("published input rejects unknown arguments and defaults the durable search", () => {
  assert.deepEqual(locateStrongholdInputSchema.parse({}), {
    phase: "estimate",
    continue_without_recommended_items: false,
    search_id: "stronghold",
    search_radius: 128,
  });
  for (const input of [{ search_id: " " }, { search_radius: 0 }, { x: 10 }])
    assert.equal(locateStrongholdInputSchema.safeParse(input).success, false);
});
test("masonry alone is not confirmation; a loaded frame produces a typed durable final event", async () => {
  using data = makeData();
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture(clock, [[0, 0]]);
  using flights = new StrongholdEyeFlights(f.bot);
  const frameCell = new Vec3(1, 5, 1);
  f.harness.world.setCell(frameCell, registry.blocksByName.stone_bricks!.minStateId!);
  assert.equal(loadedStrongholdFrame(f.bot, f.bot.entity.position, 128), null);
  const navigation = { navigate: async () => ({ status: "completed", elapsedMs: 1 }) } as unknown as NavigationRuntime;
  const action = createLocateStrongholdAction(f.bot, navigation, data, flights);
  const missing = await action.begin(action.parse({}), new AbortController().signal, () => {})({});
  assert.equal(missing.status, "failed");
  assert.match("error" in missing ? missing.error : "", /No carried Eyes/);
  const store = await StrongholdThrows.open(data, "Locator", "overworld", "stronghold");
  const id = store.begin({ x: 0, y: 70, z: 0 });
  store.observe(id, id, { x: 0, y: 71, z: 0 }, { x: 0, y: 65, z: 0 });
  store.finish(id, "observed");
  f.harness.world.setCell(frameCell, registry.blocksByName.end_portal_frame!.minStateId!);
  const result = await clock.settle(
    action.begin(
      action.parse({ phase: "locate", continue_without_recommended_items: true }),
      new AbortController().signal, () => {},
    )({}),
    20_000,
  );
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.confirmation?.position, { x: 1, y: 5, z: 1 });
  locateStrongholdResultSchema.parse(result);
  const row = data.read("SELECT * FROM events WHERE event_type = 'stronghold_located'")[0]!;
  botEventSchema.parse({
    eventId: row.event_id,
    botId: row.bot_id,
    type: row.event_type,
    observedAt: row.observed_at,
    summary: row.summary,
    payload: JSON.parse(String(row.payload_json)),
  });
  assert.equal(f.activations(), 0);
});

test("saved bearings resume navigation without requiring or spending another eye", async () => {
  using data = makeData();
  const f = fixture();
  using flights = new StrongholdEyeFlights(f.bot);
  const store = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
  for (const b of [bearing(0, 0, 500, 0), bearing(0, 32, 500, 0)]) {
    const id = store.begin(b.start);
    store.observe(id, id, b.start, b.end);
    store.finish(id, "observed");
  }
  const saved = store.read();
  let walked = false;
  const navigation = {
    navigate: async () => {
      walked = true;
      return { status: "stopped", reason: "fixture route obstruction", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
  const action = createLocateStrongholdAction(f.bot, navigation, data, flights);
  const estimated = await action.begin(action.parse({ search_id: "trip" }), new AbortController().signal, () => {})({});
  assert.equal(estimated.status, "succeeded");
  assert.equal(estimated.phase, "estimate");
  assert.equal(estimated.confirmation, null);
  assert.ok(Math.abs(estimated.journey!.horizontalDistanceBlocks - 500) < 1e-6);
  assert.match(action.formatResult(estimated), /Stock up for the Ender Dragon/);
  assert.equal(walked, false);
  const blocked = await action.begin(
    action.parse({ search_id: "trip", phase: "locate" }),
    new AbortController().signal, () => {},
  )({});
  assert.notEqual(blocked.status, "succeeded");
  assert.match("error" in blocked ? blocked.error : "", /STRONGHOLD_MISSING_SUPPLIES/);
  assert.equal(walked, false);
  assert.deepEqual(store.read(), saved);
  locateStrongholdResultSchema.parse(estimated);
  locateStrongholdResultSchema.parse(blocked);
  const stock = [
    "carved_pumpkin",
    "bow",
    "arrow",
    "cooked_beef",
    "iron_helmet",
    "diamond_chestplate",
    "iron_leggings",
    "netherite_boots",
    "iron_sword",
    "shield",
  ];
  fillSlots(
    f.harness,
    1,
    stock.map((name) => ({
      name,
      count: name === "arrow" ? 64 : name === "cooked_beef" ? 16 : 1,
    })),
  );
  const equipped = await action.begin(
    action.parse({ search_id: "trip", phase: "locate" }),
    new AbortController().signal, () => {},
  )({});
  assert.equal(walked, true, "A complete checklist needs no override.");
  assert.match("error" in equipped ? equipped.error : "", /fixture route obstruction/);
  const result = await action.begin(
    action.parse({ search_id: "trip", phase: "locate", continue_without_recommended_items: true }),
    new AbortController().signal, () => {},
  )({});
  assert.equal(walked, true, JSON.stringify(result));
  assert.equal(result.status, "partial");
  assert.match("error" in result ? result.error : "", /fixture route obstruction/);
  assert.ok(result.estimate && Math.abs(result.estimate.x - 500) < 1e-6);
  assert.deepEqual(store.read(), saved);
  assert.equal(f.activations(), 0);
  assert.equal(data.read("SELECT * FROM events").length, 0);
});

test("supply checklist rejects partial stacks, unsafe food, raw pumpkins and weak equipment", () => {
  const { bot, harness } = fixture();
  fillSlots(harness, 0, [
    { name: "bow", count: 1 }, // Uncrafted output must not satisfy the checklist.
    { name: "arrow", count: 63 },
    { name: "rotten_flesh", count: 64 },
    { name: "pumpkin", count: 1 },
    { name: "stone_sword", count: 1 },
    { name: "golden_chestplate", count: 1 },
    { name: "shield", count: 1 },
  ]);
  const supplies = strongholdSupplies(bot);
  assert.equal(supplies.filter((item) => item.carried >= item.required).length, 1);
  assert.equal(supplies.find((item) => item.recommendation === "Shield")?.carried, 1);
  assert.equal(supplies.find((item) => /food/i.test(item.recommendation))?.carried, 0, "avoided foods are not auto-edible");
});

test("B4: supplies count tipped and spectral arrows with regular ones", () => {
  const { bot, harness } = fixture();
  fillSlots(harness, 0, [
    { name: "bow", count: 1 },
    { name: "arrow", count: 30 },
    { name: "spectral_arrow", count: 20 },
    { name: "tipped_arrow", count: 14 },
  ]);
  const arrows = strongholdSupplies(bot).find((item) => /arrows/i.test(item.recommendation));
  assert.equal(arrows?.carried, 64);
  assert.equal(arrows?.required, 64);
});

test("locate cannot skip the estimate phase even with a supply override", async () => {
  using data = makeData();
  const { bot } = fixture();
  using flights = new StrongholdEyeFlights(bot);
  const action = createLocateStrongholdAction(bot, {} as NavigationRuntime, data, flights);
  const result = await action.begin(
    action.parse({ phase: "locate", continue_without_recommended_items: true }),
    new AbortController().signal, () => {},
  )({});
  assert.equal(result.status, "failed");
  assert.match("error" in result ? result.error : "", /Complete phase: "estimate"/);
  assert.deepEqual(result.throwIds, []);
});

test("a descending vertical eye leads to local survey, without another throw", async () => {
  using data = makeData();
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture(clock);
  using flights = new StrongholdEyeFlights(f.bot);
  const store = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
  const id = store.begin({ x: 0, y: 70, z: 0 });
  store.observe(id, id, { x: 0, y: 71, z: 0 }, { x: 0, y: 65, z: 0 });
  store.finish(id, "observed");
  let routes = 0;
  const navigation = {
    navigate: async () => {
      routes++;
      return routes === 1
        ? { status: "completed", elapsedMs: 1 }
        : { status: "stopped", reason: "survey boundary", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
  const action = createLocateStrongholdAction(f.bot, navigation, data, flights);
  const result = await clock.settle(
    action.begin(
      action.parse({ search_id: "trip", phase: "locate", continue_without_recommended_items: true }),
      new AbortController().signal, () => {},
    )({}),
    20_000,
  );
  assert.equal(routes, 2, JSON.stringify(result));
  assert.deepEqual(result.estimate, { x: 0, z: 0 });
  assert.equal(result.confirmation, null);
  assert.equal(result.status, "partial");
  assert.equal(f.activations(), 0);
});

test("a cancelled body can move before the spent eye's spawn packet arrives", async () => {
  using data = makeData();
  const f = fixture();
  using flights = new StrongholdEyeFlights(f.bot);
  const store = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
  flights.start(store);
  f.bot.entity.position = new Vec3(20, 70, 0);
  const entity = f.eye();
  assert.equal(store.read()[0]?.entity_uuid, entity.uuid);
  f.harness.entities.remove(entity.id);
  await flights.wait();
});
