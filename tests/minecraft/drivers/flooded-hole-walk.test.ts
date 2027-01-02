// The flooded-hole walk: two navigates from a water hole, judged by where each lands, the breath reflex's words and the health.
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { type FakeBotOptions, createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { type ArenaFrame, arenaFrame } from "../arena/frame.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run } from "./flooded-hole-walk.ts";

/** settleTicks at 20 tps is a few seconds of fake time; the bound is well past any settle the cases use. */
const SETTLE_BOUND_MS = 60_000;

/** settleTicks is 0 so the cases that are not about the wait start at once; the wait's own cases set it. */
const PARAMS = {
  walks: [[3, -54, 0], [-2, -54, 0]],
  settleTicks: 0,
  flowLevel: 1,
  flowCell: { x: 0, y: -59, z: 0 },
  fallingCell: { x: 0, y: -60, z: 0 },
  minimumHealth: 18,
};

/** The hole as the scene settles it: the feet cell falling water, the head cell flowing water at level 1. */
const SETTLED_HOLE = {
  "0,-59,0": { name: "water", properties: { level: 1 } },
  "0,-60,0": { name: "water", properties: { level: 8 } },
};

/** `moves`: the bot stands on the cell even though the answer is a failure (a cut walk that reached it). */
type Answer = { readonly result: ScenarioCall["result"]; readonly interruptions?: readonly string[]; readonly moves?: boolean };
const SUCCEEDED: Answer = { result: { status: "succeeded" } };
const BREATH_CUT: Answer = { result: { status: "failed", error: "[NAVIGATION_STOPPED] [BREATH] The air ran short three times at this spot" } };

interface WalkOptions {
  position?: Vec3;
  health?: number;
  cells?: FakeBotOptions["cells"];
  params?: Record<string, unknown>;
  arena?: ArenaFrame;
  server?: FakeBotOptions["server"];
}

/** A fake of the walk on a fake clock and server: each navigate answers the next entry of `answers`; a succeeded one moves the bot onto its cell. */
function walkContext(answers: readonly Answer[], options: WalkOptions = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, server } = createFakeBot({
    clock,
    position: options.position ?? new Vec3(0.5, -60, 0.5),
    cells: options.cells ?? SETTLED_HOLE,
    health: options.health ?? 20,
    ...(options.server && { server: options.server }),
  });
  const queue = [...answers];
  const navigated: { x: number; y: number; z: number }[] = [];
  const observer = { subscribed: 0, unsubscribed: 0, listener: undefined as ((receipt: SurvivalReceipt) => void) | undefined };
  const context: ScenarioContext = {
    ...scenarioTestContext({
      bot,
      ...(options.arena && { arena: options.arena }),
      scenario: scenarioDefinitionSchema.parse({ params: options.params ?? PARAMS, goal: { kind: "completion" } }),
      call: async (action, input) => {
        const { x, y, z } = input as { x: number; y: number; z: number };
        navigated.push({ x, y, z });
        const answer = queue.shift() ?? { result: { status: "failed", error: "no answer left" } };
        if (answer.result.status === "succeeded" || answer.moves) bot.entity.position.set(x + 0.5, y, z + 0.5);
        return { action, durationMs: 0, summary: action, result: answer.result, ...(answer.interruptions && { interruptions: answer.interruptions }) };
      },
    }),
    onSurvivalReceipt: (listener: (receipt: SurvivalReceipt) => void) => {
      observer.subscribed += 1;
      observer.listener = listener;
      return () => {
        observer.unsubscribed += 1;
      };
    },
  };
  return { clock, server, bot, navigated, observer, context };
}

/** The driver's settle wait counts server ticks on the fake clock, so the clock is installed and settles the run. */
async function runScene(clock: ReturnType<typeof createFakeClock>, context: ScenarioContext) {
  using _timers = clock.install();
  return await clock.settle(run(context), SETTLE_BOUND_MS);
}

test("both walks reach their cells at full health with no breath cut, in the zero arena and in a lane: succeeded", async () => {
  const lane = { x: 119, z: 1536 };
  const cases: { label: string; options: WalkOptions; start: Vec3; navigates: { x: number; y: number; z: number }[] }[] = [
    {
      label: "zero arena",
      options: {},
      start: new Vec3(0.5, -60, 0.5),
      navigates: [{ x: 3, y: -54, z: 0 }, { x: -2, y: -54, z: 0 }],
    },
    {
      label: "lane",
      options: {
        arena: arenaFrame(lane),
        cells: {
          "119,-59,1536": { name: "water", properties: { level: 1 } },
          "119,-60,1536": { name: "water", properties: { level: 8 } },
        },
      },
      start: new Vec3(119.5, -60, 1536.5),
      navigates: [{ x: 122, y: -54, z: 1536 }, { x: 117, y: -54, z: 1536 }],
    },
  ];
  for (const { label, options, start, navigates } of cases) {
    const { clock, context, navigated } = walkContext([SUCCEEDED, SUCCEEDED], { ...options, position: start });
    const outcome = await runScene(clock, context);
    assert.equal(outcome.status, "succeeded", `${label}: ${outcome.detail ?? ""}`);
    assert.deepEqual(navigated, navigates, label);
  }
});

test("a breath cut fails the scene whatever the walk's answer (an error, a cancel, a partial, a success's afterGoal, an interruption), and the second walk still runs", async () => {
  const words = "[NAVIGATION_STOPPED] [BREATH] The air ran short three times at this spot";
  const cuts: Answer[] = [
    BREATH_CUT,
    { result: { status: "cancelled", error: words }, moves: true },
    { result: { status: "partial", error: words }, moves: true },
    { result: { status: "succeeded", afterGoal: words }, moves: true },
    { ...SUCCEEDED, interruptions: ["[BREATH] reflex took the body"] },
  ];
  for (const [index, cut] of cuts.entries()) {
    const { clock, context, navigated } = walkContext([cut, SUCCEEDED]);
    const outcome = await runScene(clock, context);
    assert.equal(outcome.status, "failed", `cut ${index}`);
    assert.match(outcome.detail ?? "", /1\. [a-z]+ .*\[BREATH\]/u, `cut ${index}`);
    assert.match(outcome.detail ?? "", /2\. succeeded/u, `cut ${index}`);
    assert.equal(navigated.length, 2, `cut ${index}`);
  }
});

test("a walk that reports success but ends off its cell fails the scene", async () => {
  const { clock, bot, context, navigated } = walkContext([SUCCEEDED, SUCCEEDED]);
  const call = context.call;
  context.call = async (action, input, options) => {
    const answer = await call(action, input, options);
    if (navigated.length === 1) bot.entity.position.set(0.5, -60, 0.5);
    return answer;
  };
  const outcome = await runScene(clock, context);
  assert.equal(outcome.status, "failed");
  assert.match(outcome.detail ?? "", /2\. succeeded/u);
});

test("health at the minimum after both walks succeeds; below it fails the scene", async () => {
  for (const [health, status] of [[18, "succeeded"], [17, "failed"]] as const) {
    const { clock, context } = walkContext([SUCCEEDED, SUCCEEDED], { health });
    const outcome = await runScene(clock, context);
    assert.equal(outcome.status, status, `health ${health}`);
    assert.match(outcome.detail ?? "", new RegExp(`health ${health}`, "u"));
  }
});

test("a hole that did not settle to the expected water is a bad scene, and no walk runs", async () => {
  for (const cells of [
    { "0,-59,0": { name: "water", properties: { level: 3 } }, "0,-60,0": { name: "water", properties: { level: 8 } } },
    { "0,-59,0": { name: "water", properties: { level: 0 } }, "0,-60,0": { name: "water", properties: { level: 8 } } },
    { "0,-59,0": { name: "water", properties: { level: 1 } }, "0,-60,0": { name: "water", properties: { level: 7 } } },
    { "0,-59,0": { name: "water", properties: { level: 1 } }, "0,-60,0": { name: "water", properties: { level: 1 } } },
    { "0,-59,0": { name: "water", properties: { level: 1 } }, "0,-60,0": "air" },
  ]) {
    const { clock, context, navigated } = walkContext([SUCCEEDED, SUCCEEDED], { cells });
    const outcome = await runScene(clock, context);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.detail ?? "", /^bad scene:/u);
    assert.equal(navigated.length, 0);
  }
});

test("the roof-less control: a head at level 8 under flowLevel 8 walks the same way", async () => {
  const cells = {
    "0,-59,0": { name: "water", properties: { level: 8 } },
    "0,-60,0": { name: "water", properties: { level: 8 } },
  };
  const { clock, context, navigated } = walkContext([SUCCEEDED, SUCCEEDED], { cells, params: { ...PARAMS, flowLevel: 8 } });
  const outcome = await runScene(clock, context);
  assert.equal(outcome.status, "succeeded", outcome.detail ?? "");
  assert.equal(navigated.length, 2);
});

test("the first walk comes after the settle ticks of server time, at 20 and at 10 tps", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const { clock, bot, context } = walkContext([SUCCEEDED, SUCCEEDED], { server: { ticksPerSecond }, params: { ...PARAMS, settleTicks: 100 } });
    const start = bot.time.age;
    const ages: number[] = [];
    const call = context.call;
    context.call = async (action, input, options) => {
      ages.push(bot.time.age - start);
      return call(action, input, options);
    };
    const outcome = await runScene(clock, context);
    assert.equal(outcome.status, "succeeded", `${ticksPerSecond} tps: ${outcome.detail ?? ""}`);
    assert.ok((ages[0] ?? 0) >= 100, `${ticksPerSecond} tps: first walk at +${ages[0]}`);
  }
});

test("a server whose clock stopped before the settle fails the scene, and no walk runs", async () => {
  const { clock, server, context, navigated } = walkContext([SUCCEEDED, SUCCEEDED], { params: { ...PARAMS, settleTicks: 100 } });
  server.stop();
  const outcome = await runScene(clock, context);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.detail, "the server's clock stood still");
  assert.equal(navigated.length, 0);
});

test("a receipt seen during the walks is named in the detail, and the observer is taken off when the walk ends", async () => {
  const { clock, observer, context } = walkContext([SUCCEEDED, SUCCEEDED]);
  const call = context.call;
  context.call = async (action, input, options) => {
    observer.listener?.({ source: "breath", kind: "danger" } as SurvivalReceipt);
    return call(action, input, options);
  };
  const outcome = await runScene(clock, context);
  assert.equal(outcome.status, "succeeded", outcome.detail ?? "");
  assert.match(outcome.detail ?? "", /receipts breath danger/u);
  assert.equal(observer.subscribed, 1);
  assert.equal(observer.unsubscribed, 1);
});

test("a navigate that throws still takes the observer off, and the throw reaches the caller", async () => {
  const { clock, observer, context } = walkContext([SUCCEEDED, SUCCEEDED]);
  context.call = async () => {
    throw new Error("client lost");
  };
  await assert.rejects(runScene(clock, context), /client lost/u);
  assert.equal(observer.subscribed, 1);
  assert.equal(observer.unsubscribed, 1);
});

test("an abort during the settle wait rejects the run, takes the observer off, and leaves no timer", async () => {
  const { clock, observer, context, navigated } = walkContext([SUCCEEDED, SUCCEEDED], { params: { ...PARAMS, settleTicks: 100 } });
  const controller = new AbortController();
  clock.after(1_000, () => controller.abort(new Error("cancelled")));
  await assert.rejects(runScene(clock, { ...context, signal: controller.signal }), /cancelled/u);
  assert.equal(observer.subscribed, 1);
  assert.equal(observer.unsubscribed, 1);
  assert.equal(navigated.length, 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

