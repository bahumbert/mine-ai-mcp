// The ghost-air scene's setup check: the server's corrections at the start spot, the client's cell read as air, the height kept.
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { listenersAddedSince } from "../../../src/test-support/fake-bot/listener-counts.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run } from "./ghost-air-resync.ts";

const START = new Vec3(0.5, 64, 0.5);
/** The cell under the start: the fake's ground is stone there. */
const SUPPORT = new Vec3(0, 63, 0);
/** The server corrects every 2 client ticks (93-109 ms apart at 20, 10 and 5 tps, facts "Ghost-air holds count server ticks"). */
const TICKS_PER_CORRECTION = 2;

interface Scene {
  readonly tps?: number;
  /** Corrections the server sends once the cell is written. */
  readonly corrections?: number;
  /** Corrections it sends while the bot still stands on real ground. */
  readonly standingCorrections?: number;
  /** Where the corrections put the body, from the start. */
  readonly offset?: Vec3;
  /** The client's cell is read as solid again before the bot could be judged held. */
  readonly resentEarly?: boolean;
  /** Whether the walk leaves the client's start cell solid. */
  readonly walkResends?: boolean;
  readonly stopped?: boolean;
  readonly cases?: number;
  /**
   * Each walk returns with the body still sliding, as measured on 1.21.4 (2026-12-26: x 4.3986 to 4.4238, velocity 0.0136
   * to 0, after `navigate` succeeded); `forever` keeps it sliding.
   */
  readonly coasts?: boolean | "forever";
}
/** The measured slide: the velocity of the first tick after the walk, its decay per tick, and the speed that reads as 0. */
const COAST = { velocity: 0.0136, decay: 0.546, rest: 0.002 };

async function runScene(scene: Scene) {
  const { tps = 20, corrections = Infinity, standingCorrections = 0, offset = new Vec3(0, -0.125, 0), walkResends = true } = scene;
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server, world } = createFakeBot({ clock, position: START, server: { ticksPerSecond: tps } });
  if (scene.stopped) server.stop();
  let written = false;
  let ticks = 0;
  let sent = 0;
  const walkedAfter: number[] = [];
  // The position the server last accepted: where its corrections put the body.
  const accepted = START.clone();
  const slide = () => {
    const { position } = bot.entity;
    if (bot.entity.velocity.x === 0) return;
    // Physics gives the entity a new velocity object each tick (`prismarine-physics/index.js:856`).
    const velocity = bot.entity.velocity.clone();
    bot.entity.velocity = velocity;
    position.x += velocity.x;
    velocity.x = scene.coasts === "forever" ? COAST.velocity : velocity.x * COAST.decay;
    if (velocity.x < COAST.rest) velocity.x = 0;
    accepted.x = position.x;
  };
  const onTick = () => {
    ticks += 1;
    slide();
    if (ticks % TICKS_PER_CORRECTION !== 0 || bot.entity.velocity.x !== 0 || sent >= (written ? corrections : standingCorrections)) return;
    sent += 1;
    server.sendPosition(written ? accepted.plus(offset) : accepted);
  };
  bot.on("physicsTick", onTick);
  const context = scenarioTestContext({
    bot,
    scenario: scenarioDefinitionSchema.parse({
      params: { heldWithinTicks: 20, cases: Array.from({ length: scene.cases ?? 1 }, () => ({ target: [5, 64, 0] })), openedWindowsAllowed: 0 },
      goal: { kind: "completion" },
    }),
    client: {
      setCell: async () => {
        written = true;
        sent = 0;
        world.setCell(SUPPORT, scene.resentEarly ? "stone" : "air");
      },
    },
    call: async (action) => {
      walkedAfter.push(sent);
      if (walkResends) world.setCell(SUPPORT, "stone");
      written = false;
      sent = 0;
      if (scene.coasts) bot.entity.velocity.x = COAST.velocity;
      return { action, durationMs: 0, summary: action, result: { status: "succeeded" } };
    },
  });
  const added = listenersAddedSince(bot);
  const result = await clock.settle(run(context), 40_000);
  return { result, walkedAfter, forcedMoveListeners: added("forcedMove") };
}

for (const tps of [20, 10, 5]) {
  test(`a bot the server keeps putting back is walked after 4 corrections, before the watcher's 8, at ${tps} tps`, async () => {
    const { result, walkedAfter, forcedMoveListeners } = await runScene({ tps });
    assert.equal(result.status, "succeeded", result.detail ?? "");
    assert.equal(walkedAfter.length, 1);
    assert.ok(walkedAfter[0]! >= 4 && walkedAfter[0]! < 8, `walked after ${walkedAfter[0]} corrections`);
    assert.equal(forcedMoveListeners, 0);
  });
}

for (const tps of [20, 10, 5]) {
  test(`after a walk that leaves the body sliding, the next case reads its start once the body rests, at ${tps} tps`, async () => {
    const { result, walkedAfter } = await runScene({ tps, cases: 2, coasts: true });
    assert.equal(result.status, "succeeded", result.detail ?? "");
    assert.equal(walkedAfter.length, 2);
  });
}

test("a body that never comes to rest fails without judging a hold", async () => {
  const { result, walkedAfter } = await runScene({ cases: 2, coasts: "forever" });
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /case 1: the body did not come to rest within 20 server ticks/);
  assert.equal(walkedAfter.length, 1);
});

test("4 corrections hold the setup, 3 do not", async () => {
  assert.equal((await runScene({ corrections: 4 })).result.status, "succeeded");
  const three = await runScene({ corrections: 3 });
  assert.equal(three.result.status, "failed");
  assert.match(three.result.detail ?? "", /setup did not hold.*3 corrections/);
  assert.deepEqual(three.walkedAfter, []);
  assert.equal(three.forcedMoveListeners, 0);
});

for (const [name, scene] of [
  ["a cell the client reads solid again", { resentEarly: true }],
  ["a body 0.31 below the start", { offset: new Vec3(0, -0.31, 0) }],
  ["corrections to another spot", { offset: new Vec3(0.5, 0, 0) }],
] as const) {
  test(`${name} is no held setup`, async () => {
    const { result, walkedAfter } = await runScene(scene);
    assert.equal(result.status, "failed");
    assert.match(result.detail ?? "", /setup did not hold/);
    assert.deepEqual(walkedAfter, []);
  });
}

test("the control: a standing bot corrected 4 times fails the scene, 3 times does not", async () => {
  const noisy = await runScene({ standingCorrections: 4 });
  assert.equal(noisy.result.status, "failed");
  assert.match(noisy.result.detail ?? "", /standing on real ground got 4 corrections/);
  assert.deepEqual(noisy.walkedAfter, []);
  const quiet = await runScene({ standingCorrections: 3 });
  assert.equal(quiet.result.status, "succeeded", quiet.result.detail ?? "");
});

test("a walk that leaves the client's start cell air fails", async () => {
  const { result } = await runScene({ walkResends: false });
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /still reads the cell under the start as air/);
});

test("a stopped server fails without walking", async () => {
  const { result, walkedAfter, forcedMoveListeners } = await runScene({ stopped: true });
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /the server's clock stood still/);
  assert.deepEqual(walkedAfter, []);
  assert.equal(forcedMoveListeners, 0);
});
