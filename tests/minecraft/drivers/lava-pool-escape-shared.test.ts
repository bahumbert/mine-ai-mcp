// The lava escape bounds its wait in server ticks from the teleport, so a slow server gets the same game time as a fast one (add-scenario-test S1).
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { escapeLavaPool } from "./lava-pool-escape-shared.ts";

/** The bank is 3 cells up; the body is never in lava, so the escape never ends and the deadline is what ends it. */
const DEADLINE_TICKS = 200;
const PAST_EVERY_DEADLINE_MS = 60_000;

/**
 * Run the escape on a fake server at `ticksPerSecond` (or stopped). The fake body never reaches the bank. Records the server tick
 * and the fake-clock milliseconds of the teleport `/tp` and of the driver's return.
 */
async function runEscape(ticksPerSecond: number, options: { stopped?: boolean } = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, username: "Escaper", server: { ticksPerSecond } });
  const { bot, server } = harness;
  if (options.stopped) server.stop();
  let teleportTick: number | undefined;
  let teleportMs: number | undefined;
  const chat = bot.chat.bind(bot);
  bot.chat = (message: string) => {
    if (message.startsWith("/tp ")) {
      teleportTick = server.gameTime;
      teleportMs = clock.now();
    }
    return chat(message);
  };
  const added = listenersAddedSince(bot);
  const context = scenarioTestContext({
    scenario: scenarioDefinitionSchema.parse({
      params: { poolFloor: [1, 64, 2], bankRise: 3, deadlineTicks: DEADLINE_TICKS, absorptionAmplifier: 0 },
      goal: { kind: "completion" },
    }),
    bot,
    call: async () => ({ action: "view_status", durationMs: 0, result: { status: "failed" }, summary: "view_status" }) as never,
  });
  const startMs = clock.now();
  const startTick = server.gameTime;
  using _installed = clock.install();
  const completion = await clock.settle(escapeLavaPool(context, clock.sleep), 120_000);
  const endMs = clock.now();
  const endTick = server.gameTime;
  await clock.advance(PAST_EVERY_DEADLINE_MS);
  return {
    completion, added, startTick, startMs, endTick, endMs, teleportTick, teleportMs,
    pendingTimers: clock.pendingTimers(), pendingGlobalTimers: clock.pendingGlobalTimers(),
  };
}

/** Nothing the driver listens to may stay attached after it returns. */
function assertNoListenersLeft(added: (event: string) => number) {
  for (const event of ["death", "health", "physicsTick"]) assert.equal(added(event), 0, `${event} listener left behind`);
}

for (const ticksPerSecond of [20, 10]) {
  const tickMs = 1_000 / ticksPerSecond;

  test(`at ${ticksPerSecond} tps a body that never reaches the bank fails after ${DEADLINE_TICKS} server ticks from the teleport`, async () => {
    const run = await runEscape(ticksPerSecond);
    assert.equal(run.completion.status, "failed");
    assert.match(run.completion.detail, /^the body did not end on the bank in time: /);
    assert.ok(run.teleportTick !== undefined && run.teleportMs !== undefined, "the teleport was sent");
    const ticksAfterTeleport = run.endTick - run.teleportTick!;
    assert.ok(ticksAfterTeleport >= DEADLINE_TICKS, `the escape ended after ${ticksAfterTeleport} server ticks, before the ${DEADLINE_TICKS} it is given`);
    assert.ok(ticksAfterTeleport <= DEADLINE_TICKS + 40, `the escape ended after ${ticksAfterTeleport} server ticks, past its ${DEADLINE_TICKS}-tick bound`);
    const msAfterTeleport = run.endMs - run.teleportMs!;
    assert.ok(msAfterTeleport >= DEADLINE_TICKS * tickMs, `the escape ended after ${msAfterTeleport} fake ms, at ${ticksPerSecond} tps it needs ${DEADLINE_TICKS * tickMs}`);
    assertNoListenersLeft(run.added);
    assert.equal(run.pendingTimers, 0, "a fake-clock timer is still waiting after the driver returned");
    assert.equal(run.pendingGlobalTimers, 0, "a global timer is still pending after the driver returned");
  });
}

test("with the server stopped the settle before the teleport fails and names the stopped clock", async () => {
  const run = await runEscape(20, { stopped: true });
  assert.equal(run.completion.status, "failed");
  assert.match(run.completion.detail, /stood still/, "the failure must name the stopped server clock");
  assert.equal(run.teleportTick, undefined, "no teleport after a stopped clock");
  assert.equal(run.endTick, run.startTick, "a stopped server runs no tick");
  assertNoListenersLeft(run.added);
  assert.equal(run.pendingGlobalTimers, 0, "a global timer is still pending after the driver returned");
});
