// A hunt the reflex keeps fleeing from is returned as failed by its own executor: its error still says it was stalled.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../test-support/fake-bot/index.js";
import { hostile, reflexFixture, until } from "../../test-support/hostile-fixtures.js";
import { watch } from "../../test-support/pending.js";
import { STALL_EVADES } from "../../survival/state/request-stall.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { createCollectMobDropAction, type HuntMobDependencies } from "./hunt-mob.js";
import { dependencies } from "./hunt-mob-fixtures.test.js";

/** The walk toward the quarry, or back to safety after it: it goes on until the reflex takes the body, then throws its reason. */
async function walkUntilStopped(signal: AbortSignal): Promise<never> {
  await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  throw signal.reason;
}

/**
 * A real hunt for a chicken on the real runner, with a skeleton the hostile reflex flees. The quarry walk (`collecting`) or
 * the handoff after a hunt that found none (`finishing`) is what the reflex interrupts. In `none_after_resume` only the
 * first walk is interrupted: the resumed hunt finds no chicken and ends for that reason of its own.
 */
function stalledHunt(ticksPerSecond: number, phase: "collecting" | "finishing" | "none_after_resume") {
  let finishRoute: (() => void) | null = null;
  let walks = 0;
  const walk = (signal: AbortSignal) => {
    walks++;
    return walkUntilStopped(signal);
  };
  const fixture = reflexFixture(async () => assert.fail("withdrawal must not fight"), async () => {
    await new Promise<void>((resolve) => { finishRoute = resolve; });
    finishRoute = null;
    fixture.bot.entities[7]!.position.x = 100;
    return { status: "completed", elapsedMs: 0 };
  }, { clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond, startAge: 1_000 },
    entities: { 7: hostile("skeleton", 100) }, health: 11 });
  const noneLeft = { status: "no_targets", reason: null } as const;
  const effects: HuntMobDependencies = {
    ...dependencies(fixture.bot, { count: 0 }, []),
    ...(phase === "finishing"
      ? { pursue: async () => noneLeft, finish: walk }
      : { pursue: async (pursuit) => phase === "collecting" || walks === 0 ? walk(pursuit.signal!) : noneLeft }),
  };
  const action = createCollectMobDropAction(fixture.bot, fixture.navigation, fixture.controller, createDiscardedItems(), effects);
  return { ...fixture, action, walks: () => walks,
    finishRoute: () => { assert.ok(finishRoute, "evade entered navigation"); finishRoute(); },
    /** Let the skeleton come up, the reflex flee it and the flight settle. */
    async flee(recorded: number) {
      fixture.bot.entities[7]!.position.x = 5;
      await fixture.clock.advance(50);
      this.finishRoute();
      assert.ok(await until(() => fixture.recorded().length === recorded));
      await flush();
    },
    async neverHide() {
      await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
        changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Exercise the stalled hunt" });
    },
    async [Symbol.asyncDispose]() {
      fixture.runner.cancelActive("End stalled hunt test");
      finishRoute?.();
      await fixture.observer.close();
      fixture.data.close();
    } };
}

const HUNT = { mob_name: "chicken", drop_name: "chicken", count: 1 };
const stallSentences = (text: string) => text.split("[HOSTILE_STALLED]").length - 1;

for (const ticksPerSecond of [20, 10]) for (const phase of ["collecting", "finishing"] as const) {
  test(`a hunt stalled while ${phase} is returned failed with the stall sentence once in its error (${ticksPerSecond} tps)`, async () => {
    await using fixture = stalledHunt(ticksPerSecond, phase);
    using _clock = fixture.clock.install();
    await fixture.neverHide();
    const pending = fixture.runner.run(fixture.action, HUNT);
    const state = watch(pending);
    await flush();
    for (let evade = 1; evade <= STALL_EVADES; evade++) await fixture.flee(evade);
    assert.equal(state.over, true, "the last evade of the limit returns the hunt");
    assert.equal(fixture.walks(), STALL_EVADES);
    const output = await pending;
    assert.equal(output.result.status, "failed");
    const error = "error" in output.result ? output.result.error ?? "" : "";
    // The executor's own report of the interruption stays in front; the stall sentence follows it.
    assert.match(error, phase === "finishing" ? /\[HUNT_HANDOFF_INTERRUPTED\] \[HOSTILE_CONTACT\]/ : /^\[HOSTILE_CONTACT\]/);
    assert.equal(stallSentences(error), 1, error);
    assert.match(error, /10 flights from skeleton#7 ended \d+ blocks from it/);
    assert.equal(fixture.runner.status().busy, false);
  });
}

for (const ticksPerSecond of [20, 10]) test(`a hunt resumed after a flight and ended for its own reason keeps its text (${ticksPerSecond} tps)`, async () => {
  await using fixture = stalledHunt(ticksPerSecond, "none_after_resume");
  using _clock = fixture.clock.install();
  await fixture.neverHide();
  const pending = fixture.runner.run(fixture.action, HUNT);
  await flush();
  await fixture.flee(1);
  const output = await fixture.clock.settle(pending, 1_000);
  assert.equal(output.result.status, "failed");
  const error = "error" in output.result ? output.result.error ?? "" : "";
  assert.match(error, /^\[HUNT_TARGET_NOT_LOADED\]/);
  assert.doesNotMatch(error, /\[HOSTILE_/);
  assert.ok(output.interruptions?.some((reason) => reason.startsWith("[HOSTILE_CONTACT]")), "the flight stays among the interruptions");
});
