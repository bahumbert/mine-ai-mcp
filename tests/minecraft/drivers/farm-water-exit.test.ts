// The farm water-exit driver: one navigate out of the water cell onto farmland passes with landings of at most one block, and it stops listening.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import { run } from "./farm-water-exit.ts";

/** The lane the scene runs in, as farmland-landing.test.ts: every scene cell and position moves by it. */
const LANE = { x: 64, z: 1536 };
const framed = (x: number, y: number, z: number) => new Vec3(x + LANE.x, y, z + LANE.z);

/** One physics tick of the fake body: its height, whether it stands, and whether it is in water (a dry tick by default). */
interface Tick { readonly y: number; readonly onGround: boolean; readonly wet?: boolean }

/** The level a hop starts from; the falls are measured from it. */
const PEAK = -60;

/** A hop that comes down `fall` blocks below PEAK, dry, onto the ground. */
const landing = (fall: number, wet = false): Tick[] => [
  { y: PEAK, onGround: false },
  { y: PEAK - 0.3, onGround: false },
  { y: PEAK - fall, onGround: true, wet },
];

interface DriveOptions {
  readonly wet?: boolean;
  readonly start?: Vec3;
  readonly reply?: "succeeded" | "failed";
  readonly throws?: boolean;
  readonly tps?: number;
  readonly stopServer?: boolean;
  /** Ticks that arrive on the fake clock 100 ms after the navigate answered, while the driver waits for the server. */
  readonly late?: Tick[];
}

/** The navigate's input the driver sends, in the lane: the scene's target [3,-60,0]. */
const WATER_EXIT_INPUT = { x: 3 + LANE.x, y: -60, z: LANE.z, range: 0, dig: false, scaffold: false };

async function drive(ticks: Tick[], options: DriveOptions = {}) {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scenarios/navigation/no-hop-out-of-farm-water.yaml");
  const { client: _launch, ...scenario } = await loadScenario(file);
  const { bot, clock, server } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }),
    server: { ticksPerSecond: options.tps ?? 20 }, position: options.start ?? framed(0.5, -60.5, 0.5) });
  using _timers = clock.install();
  (bot.entity as { isInWater?: boolean }).isInWater = options.wet ?? true;
  bot.entity.onGround = false;
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const emit = (list: Tick[]) => {
    for (const tick of list) {
      bot.entity.position = framed(0.5, tick.y, 0.5);
      bot.entity.onGround = tick.onGround;
      (bot.entity as { isInWater?: boolean }).isInWater = tick.wet ?? false;
      bot.emit("physicsTick");
    }
  };
  const context = scenarioTestContext({ scenario: scenarioDefinitionSchema.parse(scenario), arena: arenaFrame(LANE), bot,
    call: async (action: string, input: Record<string, unknown>) => {
      calls.push({ action, input });
      if (options.throws) throw new Error("boom");
      if (options.stopServer) server.stop();
      if (options.late) bot.once("time", () => emit(options.late ?? []));
      emit(ticks);
      const result: ScenarioCall["result"] = options.reply === "failed" ? { status: "failed", error: "refused" } : { status: "succeeded" };
      return { action, durationMs: 1, summary: "navigated", requestId: 1, result };
    } });
  const listeners = bot.listenerCount("physicsTick");
  const finished = clock.settle(run(context), options.stopServer ? 60_000 : 20_000);
  const answer = await (options.throws ? finished.catch((error: Error) => ({ status: "threw" as const, detail: error.message })) : finished);
  return { answer, calls, walks: calls.length, listenersLeft: bot.listenerCount("physicsTick") - listeners };
}

for (const [fall, status] of [[0.64, "succeeded"], [1, "succeeded"], [1.01, "failed"], [1.25, "failed"]] as const)
  test(`one landing of ${fall} blocks is ${status}, the navigate is sent to the lane, and the listener is gone`, async () => {
    const { answer, calls, listenersLeft } = await drive(landing(fall));
    assert.deepEqual(calls, [{ action: "navigate", input: WATER_EXIT_INPUT }]);
    assert.equal(answer.status, status, answer.detail ?? "");
    assert.match(answer.detail ?? "", new RegExp(`^falls \\[${String(fall).replace(".", "\\.")}\\]`));
    assert.equal(listenersLeft, 0);
  });

test("a landing of 0.64 blocks passes at 10 tps too", async () => {
  const { answer, listenersLeft } = await drive(landing(0.64), { tps: 10 });
  assert.equal(answer.status, "succeeded", answer.detail ?? "");
  assert.equal(listenersLeft, 0);
});

test("no landing at all fails: the bot never left the water", async () => {
  const { answer } = await drive([]);
  assert.equal(answer.status, "failed");
  assert.match(answer.detail ?? "", /^falls \[\]/);
});

test("a landing into water is not counted, so a dry landing of 0.5 is the only one: it passes", async () => {
  const { answer } = await drive([...landing(1.25, true), ...landing(0.5)]);
  assert.equal(answer.status, "succeeded", answer.detail ?? "");
  assert.match(answer.detail ?? "", /^falls \[0\.5\]/);
});

test("a dry landing of 0.5 that is followed, while the driver waits, by one of 1.25 fails", async () => {
  const { answer } = await drive(landing(0.5), { late: landing(1.25) });
  assert.equal(answer.status, "failed", answer.detail ?? "");
  assert.match(answer.detail ?? "", /^falls \[0\.5,1\.25\]/);
});

test("a navigate that fails fails the scenario, even with a short landing", async () => {
  const { answer, listenersLeft } = await drive(landing(0.5), { reply: "failed" });
  assert.equal(answer.status, "failed", answer.detail ?? "");
  assert.equal(listenersLeft, 0);
});

test("a server that stops while the driver waits fails with the stopped clock, and the listener is gone", async () => {
  const { answer, listenersLeft } = await drive(landing(0.5), { stopServer: true });
  assert.equal(answer.status, "failed");
  assert.match(answer.detail ?? "", /server clock stopped/);
  assert.equal(listenersLeft, 0);
});

for (const [name, options] of [["a dry bot", { wet: false }], ["a wet bot outside the water cell", { start: framed(3.5, -60.5, 3.5) }]] as const)
  test(`${name} fails at setup, with no navigate`, async () => {
    const { answer, walks } = await drive(landing(0.5), options);
    assert.equal(answer.status, "failed");
    assert.match(answer.detail ?? "", /^setup: the bot is not in the water cell/);
    assert.equal(walks, 0);
  });

test("a navigate that throws leaves no physicsTick listener behind", async () => {
  const { answer, listenersLeft } = await drive(landing(0.5), { throws: true });
  assert.deepEqual(answer, { status: "threw", detail: "boom" });
  assert.equal(listenersLeft, 0);
});
