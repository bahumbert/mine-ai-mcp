// Walks from a shelter hole: which starts open the bot's own plot's digs (spec s9 SF2), and who the shelter still has in it.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { stepRunnerFor } from "../agent/agent-fixtures.test.ts";
import { newWork } from "../agent/work.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { FakeRuntime } from "../testing.ts";
import type { Position } from "../runtime-client.ts";
import { waitForDay } from "./dig-in.ts";
import { resumeShelter, type ShelterAct, type ShelterContext } from "./resume.ts";
import type { ShelterSpot } from "./spot.ts";

/** A hole three deep from the surface cell 0 64 0: its floor is at feet y 61, its bed pocket to the east. */
const SPOT: ShelterSpot = { x: 0, y: 64, z: 0, support: { x: 1, y: 63, z: 0 }, face: "west", dug: 0, cost: 0, bed: { dx: 1, dz: 0 } };

function contextAt(position: Position): ShelterContext {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { ...position } };
  return { runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: new AbortController().signal, areas: [], dayCame: async () => false };
}

for (const [what, position, field] of [
  ["from inside the hole, above its floor", { x: 0.5, y: 63, z: 0.5 }, { open_own_plots: true }],
  ["from the floor of the bed pocket", { x: 1.5, y: 61, z: 0.5 }, { open_own_plots: true }],
  ["from the roof of the hole, at the surface", { x: 0.5, y: 64, z: 0.5 }, { open_own_plots: true }],
  ["from beside the hole", { x: 2.5, y: 64, z: 0.5 }, {}],
  ["from above the hole, higher than its roof", { x: 0.5, y: 65, z: 0.5 }, {}],
  ["from one column aside, at the surface's height", { x: 1.5, y: 64, z: 0.5 }, {}],
  ["from a cave under the floor", { x: 0.5, y: 58, z: 0.5 }, {}],
] as const) {
  test(`a return walk ${what} opens the bot's own plot only when it starts in the hole or on its roof`, async () => {
    const walks: Readonly<Record<string, unknown>>[] = [];
    const act: ShelterAct = async (_tool, input) => { walks.push(input); return { status: "succeeded", error: null, code: null, preempted: false }; };
    const state = { spot: SPOT, depth: 3, landed: true, roof: null, causes: [] };
    assert.equal(await resumeShelter(contextAt(position), act, state, "hit", "could not stay in the hole"), "returned");
    assert.deepEqual(walks, [{ x: 0, y: 61, z: 0, range: 0, ...field }]);
  });
}

test("a go_to the agent runs from the hole it dug opens its own plot: the step gets the remembered hole", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 61, z: 0.5 } };
  const { runner } = stepRunnerFor(runtime);
  runner["host"].memory.rememberShelter({ x: 0, y: 64, z: 0, depth: 3, roofed: true });
  const work = newWork({ text: "go home", requester: null, purpose: null });
  const decision = { kind: "step" as const, thought: "", step: { skill: "go_to" as const, x: 40, z: 12 } };
  await clock.settle(runner.runChosenStep(work, decision, await runtime.status()), 10_000);
  assert.equal(runtime.submitted.find((call) => call.tool === "navigate")?.input.open_own_plots, true);
});

// The flow's "in the hole" has no floor: a bot whose floor went is still down there, and the day climbs her out.
test("a floor gone under her: at day she is still in her hole, not gone from it", async () => {
  const context = { ...contextAt({ x: 0.5, y: 58, z: 0.5 }), dayCame: async () => true };
  assert.equal((await waitForDay(context, SPOT)).outcome, "day");
});
