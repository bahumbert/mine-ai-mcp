// A shelter whose dig stops part way (a refused dig, an order) tells its hole at the depth reached, open; a walk from
// that hole then opens the bot's own plot (plan 2026-12-22-level6-leftovers-runtime T6).
import assert from "node:assert/strict";
import test from "node:test";
import { stepRunnerFor } from "../agent/agent-fixtures.test.ts";
import { newWork } from "../agent/work.ts";
import { Body, INSTANT_TYPING, type ActOutcome } from "../body.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { come } from "../skills/follow.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { digShelterFlow, type ShelterContext, type ShelterHole } from "./dig-in.ts";

/** Quick clocks for a night in the fake: the landing and the wait slices last milliseconds. */
const FAST = { landingMs: 60, landingPollMs: 5, waitSliceMs: 5 };
/** The bot stands over the surface cell 0 64 0; its hole goes down from there. */
const SURFACE = { x: 0.5, y: 64, z: 0.5 };

type Stop = "fail_at_depth_2" | "order_before_depth_3";

/**
 * A fake bot on flat dirt. A dig moves its feet down into the dug cell. `fail_at_depth_2`: the dig of the second cell
 * is refused (the hole reaches depth 1). `order_before_depth_3`: an order arrives as the third cell is asked for (the
 * hole reaches depth 2), and that dig is stopped.
 */
function rig(stop: Stop) {
  const runtime = new FakeRuntime();
  runtime.notBlocks = new Set(["wooden_pickaxe"]);
  runtime.snapshot = { ...runtime.snapshot, position: { ...SURFACE }, inventory: [{ name: "dirt", count: 4 }] };
  const controller = new AbortController();
  runtime.succeedEffects.raw_action = (input) => {
    if (input.operation !== "dig") return;
    const y = Number(input.y);
    runtime.world.set(`0,${y},0`, "air");
    if (y < runtime.snapshot.position.y) runtime.snapshot = { ...runtime.snapshot, position: { x: SURFACE.x, y, z: SURFACE.z } };
  };
  const dig = (y: number): ActOutcome | null => {
    if (stop === "fail_at_depth_2" && y === 62) return { status: "failed", error: "the block is too hard to dig", code: null, preempted: false };
    // The real body answers an aborted action `cancelled` (`body.ts`), so the order's dig is cancelled, not failed.
    if (stop === "order_before_depth_3" && y === 61) { controller.abort(); return { status: "cancelled", error: "an order", code: null, preempted: false }; }
    return null;
  };
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  const act = body.act.bind(body);
  body.act = async (tool, input, reason, options) => {
    const refused = tool === "raw_action" && input.operation === "dig" ? dig(Number(input.y)) : null;
    return refused ?? act(tool, input, reason, options);
  };
  const areas: readonly ProtectedArea[] = [];
  const context: ShelterContext = { runtime, body, signal: controller.signal, areas, dayCame: async () => false, timings: FAST };
  return { runtime, context };
}

/** Every hole the flow told, in order. */
async function told(stop: Stop): Promise<readonly ShelterHole[]> {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const holes: ShelterHole[] = [];
  const { context } = rig(stop);
  await clock.settle(digShelterFlow({ ...context, onHole: (hole) => { holes.push(hole); } }), 10_000, 20);
  return holes;
}

// Each stop: the depth it leaves, and the feet of a bot that stands in that hole (the cell it fell to).
for (const [stop, depth, feet] of [["fail_at_depth_2", 1, 63], ["order_before_depth_3", 2, 62]] as const) {
  test(`a dig stopped by ${stop} tells the hole at depth ${depth}, open`, async () => {
    assert.deepEqual(await told(stop), [{ x: 0, y: 64, z: 0, depth, roofed: false }]);
  });

  test(`a go_to from that hole, feet at ${feet}, opens the bot's own plot`, async () => {
    const [hole] = await told(stop);
    const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: feet, z: 0.5 } };
    const { runner } = stepRunnerFor(runtime);
    runner["host"].memory.rememberShelter(hole!);
    const work = newWork({ text: "go home", requester: null, purpose: null });
    const decision = { kind: "step" as const, thought: "", step: { skill: "go_to" as const, x: 40, z: 12 } };
    await clock.settle(runner.runChosenStep(work, decision, await runtime.status()), 10_000);
    assert.equal(runtime.submitted.find((call) => call.tool === "navigate")?.input.open_own_plots, true);
  });

  test(`come from that hole, feet at ${feet}, sends the field`, async () => {
    const [hole] = await told(stop);
    const controller = new AbortController();
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: feet, z: 0.5 }, players: [{ username: "Tom", position: { x: 8, y: 64, z: 0 } }] };
    runtime.succeedEffects.navigate = () => controller.abort();
    await come(contextFor(runtime, { shelter: () => ({ ...hole!, at: "2026-12-22T10:00:00.000Z" }), signal: controller.signal }), "Tom");
    assert.equal(runtime.submitted.find((call) => call.tool === "navigate")?.input.open_own_plots, true);
  });
}
