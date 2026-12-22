// The farmland measurement driver (plan 2026-12-21-land-plots-w2-a2 Task F0): its pure verdicts and landing cells, and its two parts run in a lane on the shared fake clock.
// The fake answers every reply `1`, and `0` to a dirt query on the scene's blocks (no trample fact is taken from it). The
// on-scene test reads where Mineflayer's physics stops each walker; the other runs read only what the driver sends.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { FakeCell } from "../../../src/test-support/fake-bot/fake-world.ts";
import { createFakeBot } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame, type ArenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { type LaneTally, landedOnFarmland, movesVerdict, run } from "./measure-farmland.ts";

const ZERO = arenaFrame({ x: 0, z: 0 });
const LANE_Z = 1536;
const LANE = arenaFrame({ x: 0, z: LANE_Z });

function tally(over: Partial<LaneTally>): LaneTally {
  return { tries: 20, landed: 20, onCell: 20, trampled: 0, ...over };
}

/** Five lanes that pass, each changed by its entry of `over`. */
function lanes(over: Record<string, Partial<LaneTally>> = {}): Record<string, LaneTally> {
  return Object.fromEntries(["a-stone-fall", "a-farm-fall", "b-jump-up", "b-walk", "c-sprint-gap"].map((name) => [name, tally(over[name] ?? {})]));
}

test("moves verdict: every try reached its cell; trampled falls and gap jumps are a rate, not a failure", () => {
  const verdict = movesVerdict(lanes({ "a-stone-fall": { trampled: 6 }, "c-sprint-gap": { trampled: 12 }, "b-walk": { landed: 0 } }));
  assert.equal(verdict.status, "succeeded", verdict.reason);
});

test("moves verdict: one fall try off its cell fails the measurement, naming the lane", () => {
  const verdict = movesVerdict(lanes({ "a-stone-fall": { onCell: 19 } }));
  assert.equal(verdict.status, "failed");
  assert.match(verdict.reason, /a-stone-fall: 1 of 20 tries did not reach their cell/u);
});

for (const name of ["b-jump-up", "b-walk"]) {
  test(`moves verdict: one ${name} try that trampled fails, naming the lane`, () => {
    const verdict = movesVerdict(lanes({ [name]: { trampled: 1 } }));
    assert.equal(verdict.status, "failed");
    assert.match(verdict.reason, new RegExp(`${name}: 1 of 20 tries trampled`, "u"));
  });
}

test("moves verdict: a missing lane fails rather than passing on no tries", () => {
  const { "c-sprint-gap": _gap, ...others } = lanes();
  const verdict = movesVerdict(others);
  assert.equal(verdict.status, "failed");
  assert.match(verdict.reason, /c-sprint-gap: no tries measured/u);
});

test("landing: the walker's square over the cell at farmland height is on it; touching its edge or another height is not", () => {
  const cell = [-29, -57, 0] as const;
  const top = -56.0625;
  assert.equal(landedOnFarmland([-27.701, 0.5], top, cell), true, "centre past the far edge, the square still over it");
  assert.equal(landedOnFarmland([-27.7, 0.5], top, cell), false, "the square only touches the far edge");
  assert.equal(landedOnFarmland([-29.299, 0.5], top, cell), true, "centre before the near edge, the square over it");
  assert.equal(landedOnFarmland([-29.3, 0.5], top, cell), false, "the square only touches the near edge");
  assert.equal(landedOnFarmland([-28.5, 1.299], top, cell), true, "over the row's z edge");
  assert.equal(landedOnFarmland([-28.5, 1.3], top, cell), false, "the next row");
  assert.equal(landedOnFarmland([-28.5, 0.5], -56, cell), false, "on a full block, not on farmland");
  assert.equal(landedOnFarmland([-28.5, 0.5], -57, cell), false, "fallen past the farmland");
});

/** The chat lines a run sends, the ack counter of each reply masked (it counts across runs). */
function normalise(line: string): string {
  return line.replace(/ack:\d+:/gu, "ack:N:");
}

/** The zero run's line moved into the lane: every x y z triplet and `z=` selector gets the lane's z offset. */
function shiftZ(line: string): string {
  return line
    .replace(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/gu, (_all, x: string, y: string, z: string) => `${x} ${y} ${Number(z) + LANE_Z}`)
    .replace(/z=(-?\d+(?:\.\d+)?)/gu, (_all, z: string) => `z=${Number(z) + LANE_Z}`);
}

type Ending = "kept" | "stopped" | "aborted";

/** The moves scene's blocks as fake cells, read from its YAML, so the walker meets the shapes the real server builds. */
async function movesSceneCells(): Promise<Record<string, FakeCell>> {
  const scenario = await loadScenario(fileURLToPath(new URL("../scenarios/measure/farmland/measure-farmland-moves.yaml", import.meta.url)));
  const cells: Record<string, FakeCell> = {};
  for (const shape of scenario.geometry) {
    assert.ok("fill" in shape, "the moves scene is built from fills");
    const block = shape.fill.block;
    const { from, to } = shape.fill;
    assert.ok(Array.isArray(from) && Array.isArray(to), "the moves scene names its corners by number");
    const [, name, state] = /^([a-z_]+)(?:\[(.*)\])?$/u.exec(block)!;
    const properties = Object.fromEntries((state?.split(",") ?? []).map((pair) => pair.split("=")).map(([key, value]) => [key!, Number(value)]));
    for (let x = from[0]!; x <= to[0]!; x++) for (let y = from[1]!; y <= to[1]!; y++) for (let z = from[2]!; z <= to[2]!; z++) {
      cells[`${x},${y},${z}`] = state === undefined ? name! : { name: name!, properties };
    }
  }
  return cells;
}

/**
 * One run of a part in a frame on the fake clock. The fake answers every reply with `1`; a stopped server or an abort is the case under test.
 * With a `scene`, the walker stands on its blocks, the driver's teleports move it, and no cell reads as dirt.
 */
async function drive(part: "wet" | "moves", frame: ArenaFrame, ticksPerSecond: number, ending: Ending, scene?: Record<string, FakeCell>) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, position: new Vec3(...frame.world([0.5, -56, 0.5])), groundY: scene ? null : -57, cells: scene, simulatePhysics: true,
    server: { ticksPerSecond, startAge: 24_000 } });
  const { bot } = harness;
  const sent: string[] = [];
  const cancellation = new AbortController();
  bot.chat = (text: string) => {
    sent.push(text);
    if (ending === "stopped" && sent.length === 1) harness.server.stop();
    if (scene && text.startsWith("/tp @s ")) {
      const [x, y, z] = text.slice("/tp @s ".length).split(" ").map(Number);
      harness.server.sendPosition(new Vec3(x!, y!, z!));
    }
    if (text.startsWith("/tellraw @s ")) {
      // The reply's prefix is the first component of the JSON array the driver sends.
      const [prefix] = JSON.parse(text.slice("/tellraw @s ".length)) as [{ text: string }];
      const dirt = scene !== undefined && sent.at(-2)!.endsWith(" dirt");
      bot.emit("messagestr", `${prefix!.text}${dirt ? 0 : 1}`, "system", {} as never);
    }
  };
  if (ending === "aborted") {
    const set = bot.setControlState.bind(bot);
    bot.setControlState = (control, state) => {
      set(control, state);
      if (control === "forward" && state) cancellation.abort(new Error("driver cancelled while walking"));
    };
  }
  const context = { ...scenarioTestContext({ bot, arena: frame,
    scenario: scenarioDefinitionSchema.parse({ params: { part }, goal: { kind: "completion" } }),
    call: async () => { throw new Error("the farmland driver makes no action call"); } }), signal: cancellation.signal };
  using _timers = clock.install();
  try {
    const completion = await clock.settle(run(context, clock.sleep, clock.now), 3_600_000);
    return { sent, bot, completion, error: undefined as unknown };
  } catch (error) {
    return { sent, bot, completion: undefined, error };
  }
}

for (const ticksPerSecond of [20, 10]) {
  for (const part of ["wet", "moves"] as const) {
    test(`${part} run in a lane sends each line the zero run sends, moved by z+${LANE_Z} (${ticksPerSecond} tps)`, async () => {
      const zero = await drive(part, ZERO, ticksPerSecond, "kept");
      const lane = await drive(part, LANE, ticksPerSecond, "kept");
      assert.equal(zero.error, undefined, String(zero.error));
      assert.equal(lane.error, undefined, String(lane.error));
      // Every reading is one `/execute store` line: wet reads the second water and six cells (7); moves reads, per try, the placed
      // farmland and each dirt cell (a and c 2, b-jump 2, b-walk 4 per try), and the item test's 2 readings per try.
      const readings = zero.sent.filter((line) => line.startsWith("/execute store")).length;
      assert.equal(readings, part === "wet" ? 7 : 250, "the number of readings the run sends");
      assert.deepEqual(lane.sent.map(normalise), zero.sent.map((line) => shiftZ(normalise(line))));
    });
  }

  test(`a stopped server ends the moves run with the stall failure, not a hang (${ticksPerSecond} tps)`, async () => {
    const lane = await drive("moves", LANE, ticksPerSecond, "stopped");
    assert.match(String((lane.error as Error | undefined)?.message), /server clock stalled/u);
  });
}

test("on the scene's blocks every try of every lane lands on its cell, a fall past the cell's edge included", async () => {
  const onScene = await drive("moves", ZERO, 20, "kept", await movesSceneCells());
  assert.equal(onScene.error, undefined, String(onScene.error));
  const measured = JSON.parse(onScene.completion!.detail!) as { lanes: Record<string, LaneTally> };
  assert.deepEqual(Object.fromEntries(Object.entries(measured.lanes).map(([name, lane]) => [name, `${lane.onCell}/${lane.tries}`])),
    { "a-stone-fall": "20/20", "a-farm-fall": "20/20", "b-jump-up": "20/20", "b-walk": "20/20", "c-sprint-gap": "20/20" });
});

test("an aborted motion releases every key it held", async () => {
  const lane = await drive("moves", LANE, 20, "aborted");
  assert.match(String((lane.error as Error | undefined)?.message), /driver cancelled while walking/u, "the abort ends the run with its reason");
  for (const key of ["forward", "sprint", "jump"] as const) assert.equal(lane.bot.controlState[key], false, key);
});
