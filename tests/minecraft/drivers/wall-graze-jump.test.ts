/** The wall graze's two drives on the fake, the fall scripted: the walk's falling count and bucket use, the release on a falling tick, each refusal. */
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { observeDamageRegistry } from "../../../src/world/damage-registry.ts";
import { arenaFrame } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";
import { run, wallGrazeCoordinates } from "./wall-graze-jump.ts";

const takeoff = [0, -58, 0];
const destination = { x: 4, y: -57, z: 0, range: 0, dig: false, scaffold: false };
const paramsFor = (drive: "walk" | "release", gap: 1 | 2, landing = [gap + 1, takeoff[1], 0]) => ({
  drive, takeoff, landing, gap, settleTicks: 10, observeTicks: 120, destination,
});

/** A scene's overrides of the default pit: the landing, the pit's depth, or single cells. */
interface Scene { landing?: number[]; depth?: number; cells?: Record<string, string> }

const SUCCEEDED = ["walk-ok", "walk-just-falling", "release-ok"];
const FAILED = ["walk-count-2", "walk-at-limit", "walk-bucket", "walk-no-route", "release-no-wall", "release-fall-hit",
  "release-no-pour", "release-stalled"];
/** Refused before the verdict: a settle that never lands, one off the takeoff, or a run ended mid-fall. */
const REFUSED = ["abort-settle", "settle-off-takeoff", "settle-stalled", "release-abort", "release-death"];

/** The scripted fall: the jump's arc, the release (or the walk's falling ticks), the pour, the landing in water. */
function stage(fault: string, gap: 1 | 2, rate: number, scene: Scene = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const drive = fault.startsWith("walk") ? "walk" : "release";
  const landing = scene.landing ?? [gap + 1, takeoff[1], 0], depth = scene.depth ?? 4;
  const cells = { [takeoff.join(",")]: "stone", [landing.join(",")]: "stone", [`${landing[0]},${landing[1] + 3},${landing[2]}`]: "glass",
    ...Object.fromEntries(Array.from({ length: gap }, (_, column) => [`${column + 1},${takeoff[1] - depth},0`, "stone"])), ...scene.cells };
  const harness = createFakeBot({ clock, username: "Actor", groundY: null,
    position: { x: 0.5, y: takeoff[1] + 1, z: fault === "settle-off-takeoff" ? 1.5 : 0.5 },
    server: { ticksPerSecond: rate, startAge: 0 }, cells, carried: { water_bucket: 1 } });
  const { bot } = harness, stop = new AbortController(), calls: unknown[] = [];
  let observer: object | undefined, unsubscribed = 0, landed: boolean[] = [];
  bot.entity.onGround = fault !== "settle-stalled";
  if (fault === "settle-stalled") harness.server.stop();
  if (fault === "abort-settle") stop.abort();
  if (fault === "release-fall-hit") { observeDamageRegistry(bot); bot._client.emit("registry_data", { id: "minecraft:damage_type", entries: [{ key: "minecraft:fall" }] }); }
  const added = listenersAddedSince(bot), clientAdded = listenersAddedSince(bot._client), write = bot._client.write;
  const tick = (velocityY: number, collided: boolean, onGround = false) => {
    bot.entity.onGround = onGround; bot.entity.velocity.y = velocityY; Reflect.set(bot.entity, "isCollidedHorizontally", collided);
    bot.emit("physicsTick");
  };
  // The packet's rotation is Notchian (`x` yaw, `y` pitch): the fake's look meeting reads those names.
  const pour = () => bot._client.write("use_item", { hand: 0, sequence: 0, rotation: { x: 0, y: 0 } } as never);
  // The controls as the landing finds them: the release has cleared them, or the release never came.
  const land = () => { landed = [bot.controlState.forward, bot.controlState.sprint, bot.controlState.jump]; Reflect.set(bot.entity, "isInWater", true); tick(-0.5, false, true); };
  // The release happens inside the falling tick that meets the wall: the driver's listener runs first.
  const fall = () => {
    tick(0.4, false); tick(0.4, true); tick(-0.2, false);
    if (fault === "release-no-wall") { tick(-0.5, false); pour(); return land(); }
    tick(-0.5, true);
    if (fault === "release-abort") stop.abort();
    if (fault === "release-death") bot.emit("death");
    if (fault !== "release-no-pour") pour();
    if (fault === "release-fall-hit") bot._client.emit("damage_event", { entityId: bot.entity.id, sourceTypeId: 0 });
    land();
  };
  const setControl = bot.setControlState;
  bot.setControlState = (control, state) => {
    setControl(control, state);
    if (drive === "release" && control === "jump" && state) {
      if (fault === "release-stalled") harness.server.stop(); else fall();
    }
  };
  const walk = () => {
    const falling = fault === "walk-count-2" ? 2 : 3;
    const speed = fault === "walk-just-falling" ? -0.11 : fault === "walk-at-limit" ? -0.1 : -0.5;
    for (let index = 0; index < falling; index++) {
      tick(speed, true);
      if (fault === "walk-bucket" && index === 0) pour();
    }
    tick(-0.2, false); land();
    return fault === "walk-no-route" ? { status: "failed" as const, error: "no route" } : { status: "succeeded" as const };
  };
  const context: ScenarioContext = { ...scenarioTestContext({ scenario: scenarioSchema.parse({ name: "wall-graze", client: { command: "unused" }, goal: { kind: "completion" },
    params: paramsFor(drive, gap, landing) }), bot, arena: arenaFrame({ x: 0, z: 0 }),
    client: { body: () => ({ ...bot.entity.position, onGround: true }) },
    call: async (action, input) => {
      calls.push([action, input]);
      const result = drive === "walk" ? walk() : { status: "succeeded" as const };
      return { action, durationMs: 0, summary: "done", result };
    } }), signal: stop.signal,
    onSurvivalReceipt: next => { observer = next; return () => { observer = undefined; unsubscribed++; }; } };
  const left = () => ({ listeners: ["physicsTick", "death"].map(name => added(name)),
    packets: ["explosion", "entity_velocity", "damage_event", "block_change", "multi_block_change"].map(name => clientAdded(name)),
    receipts: observer, writeRestored: bot._client.write === write, unsubscribed });
  return { clock, harness, context, calls, left, bot, landed: () => landed };
}

/** One run, settled once, with its listeners, packets, receipts and timers back where they began; a refusal before the observer is not checked for those. */
async function graze(fault: string, gap: 1 | 2, rate: number, scene: Scene = {}, { preflight = false } = {}) {
  const { clock, harness, context, calls, left, bot, landed } = stage(fault, gap, rate, scene);
  using _timers = clock.install();
  let outcome: Awaited<ReturnType<typeof run>> | undefined, refusal: unknown, settlements = 0;
  const running = run(context).then((value: Awaited<ReturnType<typeof run>>) => { outcome = value; },
    (error: unknown) => { refusal = error; }).finally(() => { settlements++; });
  await clock.settle(running, 60_000);
  const label = `${fault} gap ${gap} at ${rate} tps`;
  assert.equal(settlements, 1, label);
  if (!preflight) assert.deepEqual(left(), { listeners: [0, 0], packets: [0, 0, 0, 0, 0], receipts: undefined, writeRestored: true, unsubscribed: 1 }, label);
  await clock.advance(DRIVER_CLOCK_STOPPED_MS + 1_000, 1_000);
  assert.equal(clock.pendingGlobalTimers(), 0, label);
  harness.server.stop();
  const controls = [bot.controlState.forward, bot.controlState.sprint, bot.controlState.jump];
  return { outcome, refusal, calls, landed: landed(), controls };
}

for (const rate of [20, 10]) test(`the wall graze's drives, judged, and their refusals at ${rate} tps`, async () => {
  for (const fault of [...SUCCEEDED, ...FAILED, ...REFUSED]) {
    const label = `${fault} at ${rate} tps`;
    const { outcome, refusal, calls, landed, controls } = await graze(fault, 1, rate);
    // The run leaves no control held, whatever its end.
    assert.deepEqual(controls, [false, false, false], label);
    if (REFUSED.includes(fault)) {
      assert.notEqual(refusal, undefined, label);
      assert.deepEqual(calls, [], label);
      continue;
    }
    assert.equal(refusal, undefined, `${label}: ${String(refusal)}`);
    assert.equal(outcome!.status, SUCCEEDED.includes(fault) ? "succeeded" : "failed", label);
    const detail = JSON.parse(outcome!.detail!);
    assert.deepEqual(calls, fault.startsWith("walk") ? [["navigate", destination]] : [], label);
    if (fault === "walk-ok") assert.equal(detail.count, 3, label);
    if (fault === "walk-just-falling") assert.equal(detail.count, 3, label);
    if (fault === "walk-count-2") assert.equal(detail.count, 2, label);
    if (fault === "walk-at-limit") { assert.equal(detail.count, 0, label); assert.match(detail.reason, /falling count 0 under 3/, label); }
    if (fault === "walk-no-route") { assert.equal(detail.walked, "failed", label); assert.equal(detail.count, 3, label); }
    if (fault === "walk-bucket") assert.match(detail.reason, /water_bucket/, label);
    if (fault === "release-stalled") assert.equal(detail.waiting, "stalled", label);
    if (fault.startsWith("release")) {
      assert.equal(detail.releasedOnFall, !["release-no-wall", "release-stalled"].includes(fault), label);
      // The release clears the controls before the landing; without one the controls are still held there.
      if (fault === "release-no-wall") assert.deepEqual(landed, [true, true, true], label);
      else if (fault !== "release-stalled") assert.deepEqual(landed, [false, false, false], label);
    }
  }
});

const REFUSALS: [string, Scene][] = [
  ["takeoff not stone", { cells: { "0,-58,0": "air" } }],
  ["landing not stone", { cells: { "2,-58,0": "air" } }],
  ["wall not glass", { cells: { "2,-55,0": "air" } }],
  ["gap not air", { cells: { "1,-58,0": "stone" } }],
  ["pit three deep", { depth: 3 }],
  ["landing not level", { landing: [2, -57, 0] }],
  ["landing not gap plus one", { landing: [3, -58, 0] }],
];

test("the wall graze refuses each cell or level out of place before any fall, and takes a gap of two at its own landing", async () => {
  for (const [name, scene] of REFUSALS) {
    const label = `${name} at 20 tps`;
    const { outcome, refusal, calls, controls } = await graze("release-ok", 1, 20, scene, { preflight: true });
    assert.notEqual(refusal, undefined, label);
    assert.equal(outcome, undefined, label);
    assert.deepEqual(calls, [], label);
    assert.deepEqual(controls, [false, false, false], label);
  }
  const accepted = await graze("release-ok", 2, 20, { landing: [3, -58, 0] });
  assert.equal(accepted.refusal, undefined);
  assert.equal(accepted.outcome!.status, "succeeded");
});

test("the wall graze refuses a misspelt parameter and a gap of 3, and reads its coordinates in a lane", () => {
  const lane = arenaFrame({ x: 64, z: 1536 });
  const parse = (params: Record<string, unknown>) => scenarioSchema.parse({ name: "lane", client: { command: "unused" },
    goal: { kind: "completion" }, params });
  assert.throws(() => wallGrazeCoordinates({ arena: lane, scenario: parse({ ...paramsFor("walk", 2), hod: true }) }));
  assert.throws(() => wallGrazeCoordinates({ arena: lane, scenario: parse({ ...paramsFor("walk", 2), gap: 3 }) }));
  const positions = wallGrazeCoordinates({ arena: lane, scenario: parse(paramsFor("release", 2)) });
  assert.deepEqual(positions.takeoff, [64, -58, 1536]);
  assert.deepEqual(positions.landing, [67, -58, 1536]);
  assert.deepEqual(positions.destination, { x: 68, y: -57, z: 1536, range: 0, dig: false, scaffold: false });
});
