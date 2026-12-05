import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { answerMeasureBatches } from "../../../src/test-support/fake-bot/fake-bot-measure.ts";
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run } from "./pinned-escape.ts";

/** Action answers exercise the driver's sequence, not Minecraft movement or the pinned watch. */
function fixture(rate: number, stopped: boolean, params: Record<string, unknown> = {},
  navigate: (call: number) => { status: "succeeded" } | { status: "failed"; error: string } = (call) =>
    call >= 4 ? { status: "succeeded" } : { status: "failed", error: "corridor refused" }) {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  if (stopped) server.stop();
  const policy = new SurvivalPolicyState(bot).snapshot();
  const ages: number[] = [];
  const targets: Record<string, unknown>[] = [];
  const context = scenarioTestContext({
    bot, arena: arenaFrame({ x: 32, z: 64 }),
    scenario: scenarioDefinitionSchema.parse({
      params: { pinnedWindowMs: 2000, ...("waitServerTicks" in params ? {} : { waitTicks: 70 }), target: [0, -59, 1], ...params }, goal: { kind: "completion" },
    }),
    call: async (action, input) => {
      if (action === "view_status") return { action, durationMs: 0, result: { status: "succeeded" }, survivalPolicy: policy, summary: "policy" };
      if (action === "set_survival_policy") return { action, durationMs: 0, result: { status: "succeeded" }, summary: "set" };
      ages.push(bot.time.age);
      targets.push(input);
      return { action, durationMs: 0, result: navigate(ages.length), summary: "navigate" };
    },
  });
  return { clock, bot, server, ages, targets, pending: () => run(context) };
}

const DROP_TEXT = "The nearest way down is a drop of 6 blocks";
const NOTHING_CARRIED = "No block carried to build with.";
const REFUSED_PARAMS = { expect: "refused", escapeErrorContains: DROP_TEXT, pinnedErrorContains: NOTHING_CARRIED };
const ESCAPE_ERROR = `no path found. ${DROP_TEXT} to 0 -60 0, about 3 health (your danger line is 8 and you have 10).`;

interface RefusalAnswers {
  /** The error of the fourth navigate (the escape) and of the fifth; `null` succeeds. */
  readonly escape?: string | null;
  readonly refused?: string | null;
  /** What the escape or the refusal does to the body the server reports. */
  readonly onCall?: (call: number, bot: ReturnType<typeof createFakeBot>["bot"]) => void;
}

/** Action errors script the driver's sequence; the server answers the driver's body read from the fake body. */
function refusalFixture(rate: number, answers: RefusalAnswers = {}, params: Record<string, unknown> = REFUSED_PARAMS) {
  const f = fixture(rate, false, params, (call) => {
    answers.onCall?.(call, f.bot);
    const error = call < 4 ? "corridor refused" : call === 4
      ? answers.escape === undefined ? ESCAPE_ERROR : answers.escape
      : answers.refused === undefined ? `[PINNED] Pinned within 1 block (last refusal: ${ESCAPE_ERROR}). ${NOTHING_CARRIED}` : answers.refused;
    return error === null ? { status: "succeeded" as const } : { status: "failed" as const, error };
  });
  answerMeasureBatches(f.bot, f.server, () => {
    const { x, y, z } = f.bot.entity.position;
    return [f.bot.health, x, y, z].map((value) => Math.trunc(value * 1_000));
  });
  return f;
}

test("refused mode: a server that stops before the body read fails it within the stall bound, before the escape", async () => {
  for (const rate of [20, 10]) {
    const f = refusalFixture(rate);
    using _timers = f.clock.install();
    const chat = f.bot.chat.bind(f.bot);
    f.bot.chat = (command) => {
      if (command.startsWith("/tellraw ")) f.server.stop();
      chat(command);
    };
    const added = listenersAddedSince(f.bot);
    await assert.rejects(f.clock.settle(f.pending(), 31_000), /server stalled/u, `${rate} tps`);
    assert.equal(f.ages.length, 3, `${rate} tps: the escape ran on an unread body`);
    assert.equal(added("messagestr"), 0);
    await f.clock.advance(31_000);
    assert.equal(f.ages.length, 3);
  }
});

test("refused mode: the escape fails, the next request is refused as pinned, and the server shows the body where it was", async () => {
  for (const rate of [20, 10]) {
    const f = refusalFixture(rate);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.pending(), 31_000);
    assert.equal(result.status, "succeeded", result.detail ?? "");
    assert.equal(f.ages.length, 5);
    assert.ok(f.ages[3]! - f.ages[2]! >= 70, `${rate} tps: escape began before 70 server ticks`);
    assert.match(result.detail ?? "", /health 20/u);
  }
});

test("refused mode fails on an escape that got out, on a missing text, and on a body that was hurt or moved", async () => {
  const cases: readonly [RefusalAnswers, RegExp][] = [
    [{ escape: null }, /the escape should fail/u],
    [{ escape: "no path found" }, /the escape's failure lacks/u],
    [{ refused: null }, /expected \[PINNED\]/u],
    [{ refused: `no path found. ${NOTHING_CARRIED}` }, /expected \[PINNED\]/u],
    [{ refused: `[PINNED] Pinned within 1 block (last refusal: ${ESCAPE_ERROR}).` }, /expected \[PINNED\]/u],
    [{ refused: `[PINNED] Pinned (last refusal: ${ESCAPE_ERROR.slice(0, -20)}). ${NOTHING_CARRIED}` }, /does not quote the escape's/u],
    [{ onCall: (call, bot) => { if (call === 5) bot.health = 17; } }, /the body changed/u],
    [{ onCall: (call, bot) => { if (call === 5) bot.entity.position.y -= 6; } }, /the body changed/u],
  ];
  for (const [answers, detail] of cases) {
    const f = refusalFixture(20, answers);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.pending(), 31_000);
    assert.equal(result.status, "failed", String(detail));
    assert.match(result.detail ?? "", detail);
  }
});

test("the refused mode needs both texts and no follow-up, and the escaped mode takes neither text", async () => {
  for (const params of [
    { expect: "refused" }, { expect: "refused", escapeErrorContains: DROP_TEXT }, { expect: "refused", pinnedErrorContains: NOTHING_CARRIED },
    { ...REFUSED_PARAMS, escapeErrorContains: "" }, { ...REFUSED_PARAMS, pinnedErrorContains: "" },
    { ...REFUSED_PARAMS, followUpTarget: [4, -59, 1] }, { expect: "stuck" },
    { escapeErrorContains: DROP_TEXT }, { expect: "escaped", pinnedErrorContains: NOTHING_CARRIED },
  ]) {
    const f = fixture(20, false, params);
    await assert.rejects(f.pending(), JSON.stringify(params));
    assert.deepEqual(f.targets, [], JSON.stringify(params));
  }
});

test("the pinned escape waits server ticks, translates an optional follow-up and strictly rejects invalid inputs", async () => {
  for (const rate of [20, 10]) for (const [stopped, params] of [
    [false, {}], [true, {}], [false, { expect: "escaped" }],
    [false, { followUpTarget: [4, -59, 1] }],
    [false, { waitServerTicks: 70, followUpTarget: [4, -59, 1] }],
  ] as const) {
    const f = fixture(rate, stopped, params);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.pending(), 31_000);
    assert.equal(result.status, stopped ? "failed" : "succeeded", `${rate} tps, stopped=${stopped}`);
    const calls = stopped ? 3 : "followUpTarget" in params ? 5 : 4;
    assert.equal(f.ages.length, calls);
    if (stopped) assert.match(result.detail ?? "", /server clock stopped/);
    else {
      assert.ok(f.ages[3]! - f.ages[2]! >= 70, `${rate} tps: escape began before 70 server ticks`);
      assert.deepEqual(f.targets[3], { x: 32, y: -59, z: 65, range: 0 });
      if ("followUpTarget" in params) assert.deepEqual(f.targets[4], { x: 36, y: -59, z: 65, range: 0 });
    }
    await f.clock.advance(31_000);
    assert.equal(f.ages.length, calls);
  }
  for (const params of [{ waitTicks: 0 }, { waitTicks: 1.5 }, { pinnedWindowMs: 0 }, { target: [0, 1] },
    { followUpTarget: [4, 1] }, { followUpTarget: [4, 1, "bad"] }, { unexpected: true },
    { waitServerTicks: 0 }, { waitServerTicks: 1.5 }, { waitServerTicks: 70, waitTicks: 70 }]) {
    const f = fixture(20, false, params);
    await assert.rejects(f.pending());
    assert.deepEqual(f.targets, []);
  }
});
