// The farmland scene's driver on built routes, in a lane: what it fails, what it passes, and that it stops listening.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, type FakeCell } from "../../../src/test-support/fake-bot/index.ts";
import type { PlannedStep } from "../../../src/navigation/movements/movement.ts";
import type { NavigationEvent } from "../../../src/navigation/telemetry/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run } from "./farmland-landing.ts";

const LANE = { x: 64, z: 1536 };
/** A scene cell moved into the lane. */
const framed = (x: number, y: number, z: number) => ({ x: x + LANE.x, y, z: z + LANE.z });
/** The drop scene's field, x 1..3 and z -1..1 at y -61; a body on it stands at y -60. */
const FIELD = [1, 2, 3].flatMap((x) => [-1, 0, 1].map((z) => framed(x, -61, z)));

type Move = Pick<PlannedStep, "kind" | "from" | "to" | "validArrivals">;
const move = (kind: PlannedStep["kind"], from: PlannedStep["from"], to: PlannedStep["to"], beyond: PlannedStep["validArrivals"] = []): Move =>
  ({ kind, from, to, validArrivals: [to, ...beyond] });

async function drive(steps: Move[], soil: FakeCell = "farmland") {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scenarios/navigation/no-drop-onto-farmland.yaml");
  const { client: _launch, ...scenario } = await loadScenario(file);
  const { bot, clock } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), position: new Vec3(LANE.x + 0.5, -58, LANE.z + 0.5),
    cells: Object.fromEntries(FIELD.map(({ x, y, z }) => [`${x},${y},${z}`, soil])) });
  using _timers = clock.install();
  let feed: ((event: NavigationEvent) => void) | undefined;
  let walks = 0;
  const context = { ...scenarioTestContext({ scenario: scenarioDefinitionSchema.parse(scenario), arena: arenaFrame(LANE), bot,
    call: async (action: string) => {
      walks += 1;
      feed?.({ kind: "route_committed", runId: "r", planId: "p", atMs: 0, steps: steps.length,
        plan: { start: framed(-3, -58, 0), end: framed(4, -60, 0), steps: steps as PlannedStep[], complete: true } });
      return { action, durationMs: 1, summary: "navigated", requestId: 1, result: { status: "succeeded" as const } };
    } }),
    onNavigationEvent: (observer: (event: NavigationEvent) => void) => { feed = observer; return () => { feed = undefined; }; } };
  const result = await clock.settle(run(context), 5_000);
  return { ...result, walks, listening: feed !== undefined };
}

test("a walk onto the field passes; a drop onto it, or a drop that may carry on to it, fails", async () => {
  const beside = framed(0, -60, -1), onField = framed(1, -60, 0), ledge = framed(0, -58, 0);
  for (const [name, steps, status] of [
    ["a walk onto the field", [move("walk", framed(0, -60, 0), onField)], "succeeded"],
    ["a drop beside the field", [move("drop", ledge, beside)], "succeeded"],
    ["a drop onto the field", [move("drop", ledge, onField)], "failed"],
    ["a jump onto the field", [move("parkour", framed(-1, -60, 0), onField)], "failed"],
    ["a drop that may carry on to the field", [move("drop", ledge, framed(0, -60, 0), [onField])], "failed"],
  ] as const) {
    const answer = await drive([...steps]);
    assert.equal(answer.status, status, `${name}: ${answer.detail}`);
    assert.equal(answer.listening, false, `${name}: the navigation observer is unsubscribed`);
  }
});

test("a field that is not farmland before the walk fails at setup, with no walk", async () => {
  const answer = await drive([], "dirt");
  assert.equal(answer.status, "failed");
  assert.match(answer.detail ?? "", /^setup: the field is not farmland before the walk/);
  assert.equal(answer.walks, 0);
});
