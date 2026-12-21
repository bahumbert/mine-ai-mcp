import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenerCounts, type FakeHarness } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run } from "./teleport-mid-ride.ts";

type CallOutput = Awaited<ReturnType<ScenarioContext["call"]>>;

// check-reads: tests/minecraft/scenarios/pathfinder/boat-ride-teleported.yaml, tests/minecraft/scenarios/pathfinder/boat-ride-teleported-on-land.yaml
const FRAME = arenaFrame({ x: 64, z: 512 });
const PARAMS = { target: [105, -60, 0], teleportPastX: 30, to: [0.5, -60, 45.5], holdTicks: 120 };
/** `to` in the lane's frame: the landing beside the sea, where the server puts the rider. */
const LANDING = new Vec3(64.5, -60, 557.5);
const BOAT_ID = 100;
const MOVED = "rode 90 blocks by boat until the server moved the bot out of it, to 64.5 -60 557.5; the boat is gone from view";

/** A bot seated in a boat at world x 95 (past the lane's line, 94), or on foot there when `onLand`. */
function bot95(onLand = false): FakeHarness {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({
    clock,
    position: new Vec3(95, -60, 512.5),
    entities: onLand ? {} : { [BOAT_ID]: { name: "oak_boat", position: new Vec3(95, -60, 512.5) } },
  });
  if (!onLand) harness.bot.entity.vehicle = harness.bot.entities[BOAT_ID]!;
  return harness;
}

/** What the server does for `/tp @s` of a rider in a boat: she is put at the landing, off the boat the list no longer names her in. */
function teleport(harness: FakeHarness, onLand: boolean, options: { keepSeat?: boolean; landAt?: Vec3 } = {}): void {
  const { bot, server } = harness;
  if (!onLand) server.freeRider(BOAT_ID, bot.entity.id);
  // The measured order (real server, runs t00008-t00011): the `position` first, then the passenger list.
  server.sendPosition(options.landAt ?? LANDING);
  if (!onLand) bot._client.emit("set_passengers", { entityId: BOAT_ID, passengers: [] });
  // (unverified) the seat clear stands in for the runtime's vehicle sync on a list without the bot (`vehicle-sync.ts`);
  // the fake keeps `bot.vehicle` on a list without her (`fake-bot-vehicle.ts` getOffOnServer), so this is not yet a fake answer.
  if (!onLand && options.keepSeat !== true) Object.assign(bot.entity, { vehicle: null });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function navigated(result: CallOutput["result"], summary: string): CallOutput {
  return { action: "navigate", durationMs: 1, result, summary };
}

function contextFor(harness: FakeHarness, call: ScenarioContext["call"], onLand = false): ScenarioContext {
  return scenarioTestContext({
    scenario: scenarioDefinitionSchema.parse({ params: { ...PARAMS, onLand }, goal: { kind: "completion" } }),
    arena: FRAME,
    bot: harness.bot,
    call,
  });
}

test("the scene's params are the ones the driver reads: its first call is the navigate to the far land, and the teleport is the /tp to the landing", async () => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scenarios/pathfinder/boat-ride-teleported.yaml");
  const { client: _launch, ...scenario } = await loadScenario(file);
  const harness = bot95();
  using _clock = harness.clock.install();
  const navigates: unknown[] = [];
  const chats: string[] = [];
  harness.bot.chat = (text: string) => {
    chats.push(text);
    throw new Error("teleport seen");
  };
  const context = scenarioTestContext({
    scenario: scenarioDefinitionSchema.parse(scenario),
    arena: FRAME,
    bot: harness.bot,
    call: async (action, input) => {
      navigates.push({ action, input });
      return new Promise(() => {});
    },
  });
  await assert.rejects(run(context), /teleport seen/);
  assert.deepEqual(navigates, [{ action: "navigate", input: { x: 169, y: -60, z: 512, range: 2 } }]);
  assert.deepEqual(chats, ["/tp @s 64.5 -60 557.5"]);
});

test("the server moves the rider off by /tp: the navigate fails naming the move, nothing goes to the old place, the bot stands at the landing, the next navigate walks on", async () => {
  const harness = bot95();
  const { bot, clock } = harness;
  using _clock = clock.install();
  const first = deferred<CallOutput>();
  const calls: string[] = [];
  const inputs: unknown[] = [];
  // T6: the driver's listeners (the kick, the end, the packet watch) are removed again on every exit.
  const listenersBefore = { bot: listenerCounts(bot), client: listenerCounts(bot._client) };
  bot.chat = () => {
    teleport(harness, false);
    clock.after(50, () => first.resolve(navigated({ status: "failed", error: MOVED }, MOVED)));
  };
  const context = contextFor(harness, async (action, input) => {
    calls.push(action);
    inputs.push(input);
    if (calls.length === 1) return first.promise;
    return navigated({ status: "succeeded" }, "walked on");
  });
  const completion = await clock.settle(run(context), 60_000);
  assert.equal(completion.status, "succeeded", completion.detail ?? "");
  assert.deepEqual(calls, ["navigate", "navigate"]);
  // The walk-on navigate sends whole blocks (the schema takes integers): the lane frame puts the landing at (64.5, 557.5),
  // six blocks on along z is (64.5, 563.5), floored.
  assert.deepEqual(inputs[1], { x: 64, y: -60, z: 563, range: 2 });
  assert.deepEqual({ bot: listenerCounts(bot), client: listenerCounts(bot._client) }, listenersBefore);
});

test("the result line names the milliseconds between the teleport's position and the passenger list that clears the seat", async () => {
  const harness = bot95();
  const { bot, clock, server } = harness;
  using _clock = clock.install();
  const first = deferred<CallOutput>();
  const calls: string[] = [];
  bot.chat = () => {
    server.freeRider(BOAT_ID, bot.entity.id);
    server.sendPosition(LANDING);
    // The measured order, with 100 ms (two fake-clock steps) between the two packets: the number the plan's rows b to d need.
    clock.after(100, () => {
      bot._client.emit("set_passengers", { entityId: BOAT_ID, passengers: [] });
      Object.assign(bot.entity, { vehicle: null });
    });
    clock.after(150, () => first.resolve(navigated({ status: "failed", error: MOVED }, MOVED)));
  };
  const context = contextFor(harness, async (action) => {
    calls.push(action);
    return calls.length === 1 ? first.promise : navigated({ status: "succeeded" }, "walked on");
  });
  const completion = await clock.settle(run(context), 60_000);
  assert.equal(completion.status, "succeeded", completion.detail ?? "");
  assert.match(completion.detail ?? "", /position to set_passengers 100 ms/);
});

test("a rider the server moved off that still gets writes for the old place fails by those writes", async () => {
  const harness = bot95();
  const { bot, clock } = harness;
  using _clock = clock.install();
  bot.chat = () => {
    teleport(harness, false);
    // The old code: the boat's place written every 50 ms, after the teleport, for the whole hold (120 server ticks = 6 s).
    const writeOldPlace = (left: number) => {
      if (left === 0) return;
      bot._client.write("vehicle_move", { x: 100, y: -60, z: 512.5, yaw: 0, pitch: 0 });
      clock.after(50, () => writeOldPlace(left - 1));
    };
    writeOldPlace(120);
  };
  const context = contextFor(harness, () => new Promise(() => {}));
  const completion = await clock.settle(run(context), 60_000);
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /writes for the old place/);
});

test("a rider the server moved off and the client kicked for floating fails by the kick", async () => {
  const harness = bot95();
  const { bot, clock } = harness;
  using _clock = clock.install();
  const first = deferred<CallOutput>();
  bot.chat = () => {
    teleport(harness, false);
    clock.after(2_000, () => bot.emit("kicked", "Floating too long", false));
  };
  const context = contextFor(harness, () => first.promise);
  const completion = await clock.settle(run(context), 60_000);
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /kicked/);
});

test("a navigate that settles without naming the move fails", async () => {
  const harness = bot95();
  const { bot, clock } = harness;
  using _clock = clock.install();
  const first = deferred<CallOutput>();
  bot.chat = () => {
    teleport(harness, false);
    clock.after(50, () => first.resolve(navigated({ status: "failed", error: "no route" }, "no route")));
  };
  const context = contextFor(harness, () => first.promise);
  const completion = await clock.settle(run(context), 60_000);
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /does not name the move/);
});

test("a next navigate the server still holds at the landing fails the scene by [SERVER_HELD_POSITION]", async () => {
  const harness = bot95();
  const { bot, clock } = harness;
  using _clock = clock.install();
  const first = deferred<CallOutput>();
  const calls: string[] = [];
  bot.chat = () => {
    teleport(harness, false);
    clock.after(50, () => first.resolve(navigated({ status: "failed", error: MOVED }, MOVED)));
  };
  const context = contextFor(harness, async (action) => {
    calls.push(action);
    if (calls.length === 1) return first.promise;
    return navigated({ status: "failed", error: "[SERVER_HELD_POSITION] The server still holds you at 64 -60 557" }, "held");
  });
  const completion = await clock.settle(run(context), 60_000);
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /SERVER_HELD_POSITION/);
});

test("the control: on foot, teleported on its way, the navigate cancelled at the teleport, the bot stands at the landing and the next navigate walks on", async () => {
  const harness = bot95(true);
  const { bot, clock } = harness;
  using _clock = clock.install();
  const first = deferred<CallOutput>();
  const calls: string[] = [];
  bot.chat = () => teleport(harness, true);
  const context = contextFor(harness, async (action) => {
    calls.push(action);
    if (action === "cancel_foreground_action") {
      first.resolve(navigated({ status: "cancelled", error: "cancelled" }, "cancelled"));
      return { action, durationMs: 1, result: { status: "succeeded" }, summary: "cancelled" };
    }
    if (calls.length === 1) return first.promise;
    return navigated({ status: "succeeded" }, "walked on");
  }, true);
  const completion = await clock.settle(run(context), 60_000);
  assert.equal(completion.status, "succeeded", completion.detail ?? "");
  assert.deepEqual(calls, ["navigate", "cancel_foreground_action", "navigate"]);
});

// The verdict branches of the driver, one row each (T10: each side of a bound, each adjacent pair; T13: the exits).
// The fake's world age moves 20 ticks for each second of clock (20 tps): a write 1 000 ms after the move is 20 ticks late, 2 000 ms is 40.
interface MoveRow {
  readonly name: string;
  readonly onLand?: boolean;
  /** The server's list never clears the seat (a boat that keeps her). */
  readonly keepSeat?: boolean;
  /** Where the server puts her. */
  readonly landAt?: Vec3;
  /** The writes the client makes after the move: [ms after the move, packet name, params]. */
  readonly writes?: readonly (readonly [number, string, object])[];
  /** When the first navigate settles and with what; null = never. */
  readonly settle: { readonly atMs: number; readonly result: CallOutput["result"]; readonly summary: string } | null;
  readonly status: "succeeded" | "failed";
  readonly detail?: RegExp;
}

/** Measured on the fake: a write this many ms after the move reads world age +40 ticks (100 ms earlier, +20: the slice's timers run before its server tick). */
const LATE_MS = 2_100;
const FAR = { x: 100, y: -60, z: 512.5, yaw: 0, pitch: 0, onGround: false };
const NEAR = { x: LANDING.x, y: -60, z: LANDING.z, yaw: 0, pitch: 0, onGround: false };
const NAMING = { atMs: 100, result: { status: "failed" as const, error: MOVED }, summary: MOVED };
const NAMING_AT = (atMs: number) => ({ ...NAMING, atMs });

const ROWS: readonly MoveRow[] = [
  { name: "a vehicle_move 20 ticks after the move is not late", writes: [[LATE_MS - 100, "vehicle_move", FAR]], settle: NAMING, status: "succeeded" },
  { name: "a vehicle_move 40 ticks after the move is late", writes: [[LATE_MS, "vehicle_move", FAR]], settle: NAMING, status: "failed", detail: /1 writes for the old place/ },
  { name: "a far position 40 ticks after the move is a write for the old place", writes: [[LATE_MS, "position", FAR]], settle: NAMING, status: "failed", detail: /writes for the old place/ },
  { name: "a position at the landing 40 ticks after the move is the bot's own place", writes: [[LATE_MS, "position", NEAR]], settle: NAMING, status: "succeeded" },
  { name: "a far position_look 40 ticks after the move is a write for the old place", writes: [[LATE_MS, "position_look", FAR]], settle: NAMING, status: "failed", detail: /writes for the old place/ },
  { name: "a position_look at the landing 40 ticks after the move is the bot's own place", writes: [[LATE_MS, "position_look", NEAR]], settle: NAMING, status: "succeeded" },
  { name: "a bot 1.5 blocks from the landing is at it", landAt: LANDING.offset(1.5, 0, 0), settle: NAMING, status: "succeeded" },
  { name: "a bot 2.5 blocks from the landing is not at it", landAt: LANDING.offset(2.5, 0, 0), settle: NAMING, status: "failed", detail: /blocks from the landing, not at it/ },
  { name: "a seat the list never clears is a bot still seated", keepSeat: true, settle: NAMING, status: "failed", detail: /still sits in oak_boat/ },
  { name: "a navigate that succeeds though the server moved the bot fails", settle: { atMs: 100, result: { status: "succeeded" }, summary: "rode across" }, status: "failed", detail: /succeeded though the server moved the bot/ },
  { name: "a navigate that settles 100 ticks after the move is in time", settle: NAMING_AT(5_900), status: "succeeded" },
  { name: "a navigate that settles 120 ticks after the move is late", settle: NAMING_AT(6_100), status: "failed", detail: /settled 120 server ticks after the move, over 100/ },
  { name: "a navigate that never settles fails after the hold", settle: null, status: "failed", detail: /did not settle within 120 server ticks/ },
  { name: "the control: a cancel that reads succeeded fails", onLand: true, settle: { atMs: 100, result: { status: "succeeded" }, summary: "walked" }, status: "failed", detail: /read succeeded at the cancel/ },
];

async function moveScene(row: MoveRow): Promise<{ status: string; detail?: string }> {
  const onLand = row.onLand ?? false;
  const harness = bot95(onLand);
  const { bot, clock } = harness;
  using _clock = clock.install();
  const first = deferred<CallOutput>();
  let navigates = 0;
  bot.chat = () => {
    teleport(harness, onLand, { keepSeat: row.keepSeat ?? false, landAt: row.landAt ?? LANDING });
    for (const [ms, name, params] of row.writes ?? []) clock.after(ms, () => bot._client.write(name, params));
    const settle = row.settle;
    if (settle !== null) clock.after(settle.atMs, () => first.resolve(navigated(settle.result, settle.summary)));
  };
  const context = contextFor(harness, async (action) => {
    if (action === "cancel_foreground_action") return { action, durationMs: 1, result: { status: "succeeded" }, summary: "cancelled" };
    navigates += 1;
    return navigates === 1 ? first.promise : navigated({ status: "succeeded" }, "walked on");
  }, onLand);
  // `await`: the installed clock is disposed when this function returns.
  return await clock.settle(run(context), 60_000);
}

for (const row of ROWS) {
  test(`the verdict: ${row.name}`, async () => {
    const completion = await moveScene(row);
    assert.equal(completion.status, row.status, completion.detail ?? "");
    if (row.detail !== undefined) assert.match(completion.detail ?? "", row.detail);
  });
}

test("the verdict: a bot that never sits in a boat past the line fails after the rounds it waits", async () => {
  const harness = bot95(true);
  using _clock = harness.clock.install();
  // On foot, and the scene is not the control: the driver waits for a boat that never comes.
  const completion = await harness.clock.settle(run(contextFor(harness, () => new Promise(() => {}), false)), 300_000);
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /never sat in a boat past the teleport line/);
});

test("the verdict: a navigate that ends before the teleport fails naming it", async () => {
  const harness = bot95(true);
  using _clock = harness.clock.install();
  const context = contextFor(harness, async () => navigated({ status: "failed", error: "no route" }, "no route"), false);
  const completion = await harness.clock.settle(run(context), 60_000);
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /the navigate ended before the teleport: no route/);
});

test("the verdict: a server whose clock stands still fails the wait for the boat", async () => {
  const harness = bot95(true);
  using _clock = harness.clock.install();
  harness.server.stop();
  const completion = await harness.clock.settle(run(contextFor(harness, () => new Promise(() => {}), false)), 120_000);
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /the server's clock stood still/);
});

test("the verdict: a connection that ends after the move fails by it", async () => {
  const harness = bot95();
  const { bot, clock } = harness;
  using _clock = clock.install();
  bot.chat = () => {
    teleport(harness, false);
    clock.after(100, () => bot.emit("end", "socketClosed"));
  };
  const completion = await clock.settle(run(contextFor(harness, () => new Promise(() => {}))), 60_000);
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /the connection ended after the move/);
});
