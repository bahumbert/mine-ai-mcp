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
import { resumeShelter, wayOutWords, type ShelterAct, type ShelterContext } from "./resume.ts";
import type { ShelterSpot } from "./spot.ts";

/** A hole three deep from the surface cell 0 64 0: its floor is at feet y 61, its bed pocket to the east. */
const SPOT: ShelterSpot = { x: 0, y: 64, z: 0, support: { x: 1, y: 63, z: 0 }, face: "west", dug: 0, cost: 0, bed: { dx: 1, dz: 0 } };

test("wayOutWords names each threat with its rounded distance from the way out, in the order given, joined by commas, the count singular at 1", () => {
  assert.equal(wayOutWords([{ name: "zombie", distance: 1.4 }, { name: "spider", distance: 6 }], SPOT), "zombie 1 block from the way out (0 64 0), spider 6 blocks from the way out (0 64 0)");
});

/** A bot at `position` in the fake's dirt (ground up to 63), the `air` cells opened. */
function contextAt(position: Position, air: readonly string[] = []): ShelterContext {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { ...position } };
  for (const cell of air) runtime.world.set(cell, "air");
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

/** The cell at 0 60 0 opened in the dirt is closed: its walls and its top (62) stay dirt. */
const CELL_UNDER = ["0,60,0", "0,61,0"];
/** The same cell with one wall open: a cave, not a closed cell. */
const CAVE_UNDER = [...CELL_UNDER, "1,60,0"];

/** A resume from `position` in a world with the `air` cells opened; the walks it sends and how it ended. */
async function resumeFrom(position: Position, air: readonly string[], options: { readonly depth: number; readonly dug?: number; readonly causes?: readonly string[] }) {
  const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
  const context = contextAt(position, air);
  const walks: Readonly<Record<string, unknown>>[] = [];
  const act: ShelterAct = async (_tool, input) => { walks.push(input); return { status: "succeeded", error: null, code: null, preempted: false }; };
  const state = { spot: { ...SPOT, dug: options.dug ?? 0 }, depth: options.depth, landed: true, roof: null, causes: [...(options.causes ?? [])] };
  let checks = 0;
  const resumed = await clock.settle(resumeShelter({ ...context, dayCame: async () => ++checks >= 4 }, act, state, "hit", "could not stay in the hole"), 100_000, 1_000);
  return { walks, resumed, detail: typeof resumed === "string" || !("detail" in resumed) ? "" : resumed.detail ?? "" };
}

// The held closed cell under the hole: `dig-in.test.ts` "hidden under her hole at the second dig".
for (const [what, position, air, depth, dug, walks] of [
  ["in an open cave four under: walked back", { x: 0.5, y: 60, z: 0.5 }, CAVE_UNDER, 1, 0, [{ x: 0, y: 63, z: 0, range: 0 }]],
  ["on the floor reached, one deep: there already", { x: 0.5, y: 63, z: 0.5 }, ["0,63,0"], 1, 0, []],
  ["under the depth reached, in cells already open: walked back", { x: 0.5, y: 62, z: 0.5 }, ["0,62,0", "0,63,0"], 1, 2, [{ x: 0, y: 63, z: 0, range: 0, open_own_plots: true }]],
] as const) {
  test(`a return ${what}`, async () => {
    const result = await resumeFrom(position, air, { depth, dug });
    assert.deepEqual(result.walks, walks);
    assert.equal(result.resumed, "returned");
  });
}

for (const [where, position, air, depth, dug, hint] of [
  ["in the walled shaft as dug", { x: 0.5, y: 61, z: 0.5 }, ["0,61,0", "0,62,0"], 3, 0, "go_to a spot on the surface nearby (0 64 0) to get out"],
  ["in cells already open below the depth reached", { x: 0.5, y: 62, z: 0.5 }, ["0,62,0", "0,63,0"], 1, 2, "go_to a spot on the surface nearby (0 64 0) to get out"],
  ["in a closed cell under the hole", { x: 0.5, y: 60, z: 0.5 }, CELL_UNDER, 1, 0, "you are in a walled cell here: call dig_shelter again, do not walk out"],
  ["in an open cave under the hole", { x: 0.5, y: 60, z: 0.5 }, CAVE_UNDER, 1, 0, "go_to a spot on the surface nearby (0 64 0) to get out"],
] as const) {
  test(`the resumes spent ${where}: the next step named fits where she is`, async () => {
    const result = await resumeFrom(position, air, { depth, dug, causes: ["a", "b", "c", "d"] });
    assert.deepEqual(result.walks, []);
    assert.ok(result.detail.endsWith(`; now at 0 ${position.y} 0; ${hint}`), result.detail);
  });
}

// The flow's "in the hole" has no floor: a bot whose floor went is still down there, and the day climbs her out.
test("a floor gone under her: at day she is still in her hole, not gone from it", async () => {
  const context = { ...contextAt({ x: 0.5, y: 58, z: 0.5 }), dayCame: async () => true };
  assert.equal((await waitForDay(context, SPOT)).outcome, "day");
});
