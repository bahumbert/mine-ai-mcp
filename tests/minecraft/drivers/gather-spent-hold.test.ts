// The spent-hold scene's judgement, its watch on the hunts sent, and its wiring to the real runtime (plan 2026-12-28-fix-repeated-holds Task 3).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, listenerCounts, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { columnRevision } from "../../../src/world/column-changes.ts";
import { Body, INSTANT_TYPING } from "../../../brain/src/body.ts";
import { FakeRuntime } from "../../../brain/src/testing.ts";
import { ZERO_ARENA, arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { connectBrainRuntime, judgeSpentHold, run, setHidePolicy, spentHoldParams, watchHunts, type SpentHoldRun } from "./gather-spent-hold.ts";

const HELD = "[HOSTILE_CONTACT] hide response for skeleton#121315 at -11,-60,0 (12.0 blocks) (cover: no recovery source). [HOSTILE_SETTLED] hide ended with hidden at health 6: Hidden, but health is still 6: the 10-second hold ran out; the threat still prevents leaving cover.";
const FIGHT = "[HOSTILE_CONTACT] fight response for skeleton#121315 ended.";

const GREEN: SpentHoldRun = { hunts: [HELD], sentAgain: false, step: { status: "failed", detail: `could not hunt chicken: ${HELD}` }, alive: true, successor: "arrived" };
const verdict = (run: Partial<SpentHoldRun>) => judgeSpentHold({ ...GREEN, ...run });

test("one hunt ended by a spent hold, the step failed with its words, the bot alive and able to walk: green", () => {
  assert.equal(verdict({}).status, "succeeded");
  assert.match(verdict({}).detail!, /^green:/u);
});

for (const [what, run, message] of [
  ["a second hunt after the hold", { sentAgain: true, step: { status: "stopped" }, successor: null }, /^red: a second collect_mob_drop was sent after the hold ran out/u],
  ["the bot died after the hold", { alive: false, successor: null }, /^red: the bot died after the hold ran out/u],
  ["the step failed with another reason", { step: { status: "failed", detail: "could not hunt chicken: [HUNT_OUTMATCHED]" } }, /^red: the step did not end failed with the hold's words/u],
  ["no step result", { step: null }, /^red: the step did not end failed with the hold's words/u],
  ["the walk after the fetch failed", { successor: "navigate failed: stuck" }, /^red: the walk after the hold did not arrive: navigate failed: stuck/u],
] as const) {
  test(`${what}: red`, () => {
    const judged = verdict(run);
    assert.equal(judged.status, "failed");
    assert.match(judged.detail!, message);
  });
}

for (const [what, run] of [
  ["the chicken was got", { hunts: [null], step: { status: "done", detail: "got 1 chicken" } }],
  ["no hunt was sent", { hunts: [], step: null }],
  ["a fight ended the hunt, no hold ran out", { hunts: [FIGHT, null], step: { status: "done", detail: "got 1 chicken" } }],
  ["the hold ran out on a later hunt only", { hunts: [FIGHT, HELD] }],
] as const) {
  test(`${what}: invalid, neither red nor green`, () => {
    const judged = verdict(run);
    assert.equal(judged.status, "failed");
    assert.match(judged.detail!, /^invalid: no hold ran out on the first collect_mob_drop/u);
  });
}

test("a fetch done after the hold, the chicken already carried: invalid, not red", () => {
  const judged = verdict({ step: { status: "done", detail: "got 1 chicken" } });
  assert.equal(judged.status, "failed");
  assert.match(judged.detail!, /^invalid: the chicken was got/u);
});

function watched(firstError: string) {
  const runtime = new FakeRuntime();
  runtime.failNext.collect_mob_drop = { error: firstError };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  let stops = 0;
  const watch = watchHunts(body, () => { stops += 1; });
  const hunt = () => body.act("collect_mob_drop", { mob_name: "chicken", drop_name: "chicken", count: 1 }, "Hunt chicken.");
  const sent = () => runtime.submitted.filter((call) => call.tool === "collect_mob_drop").length;
  return { body, watch, hunt, sent, stops: () => stops };
}

test("a hunt asked after a spent hold is not sent, and the fetch is told to stop", async () => {
  const { watch, hunt, sent, stops } = watched(HELD);
  await hunt();
  assert.equal(watch.sentAgain(), false);
  const second = await hunt();
  assert.equal(second.status, "cancelled");
  assert.equal(sent(), 1);
  assert.equal(watch.sentAgain(), true);
  assert.equal(stops(), 1);
  assert.deepEqual(watch.hunts(), [HELD]);
});

test("a hunt after a fight setback is sent: only the spent hold ends the watch", async () => {
  const { watch, hunt, sent, stops } = watched(FIGHT);
  await hunt();
  await hunt();
  assert.equal(sent(), 2);
  assert.equal(watch.sentAgain(), false);
  assert.equal(stops(), 0);
  assert.deepEqual(watch.hunts(), [FIGHT, null]);
});

test("another action after a spent hold is sent: the watch counts hunts only", async () => {
  const { body, watch, hunt } = watched(HELD);
  await hunt();
  const walked = await body.act("navigate", { x: 1, y: 64, z: 1, range: 1 }, "Walk.");
  assert.equal(walked.status, "succeeded");
  assert.equal(watch.sentAgain(), false);
  assert.deepEqual(watch.hunts(), [HELD]);
});

const SCENARIO = "tests/minecraft/scenarios/combat/gather-spent-hold.yaml";

test("the scene's params parse as world positions, and its client runs without the host runtime", async () => {
  const scenario = await loadScenario(SCENARIO);
  const params = spentHoldParams(arenaFrame(ZERO_ARENA)).parse(scenario.params);
  assert.deepEqual(params.chicken, [40.5, -60, 0.5]);
  assert.deepEqual(params.skeleton, [-11.5, -60, 0.5]);
  assert.equal(params.drain_food, 4);
  assert.equal(params.recovery_timeout_ms, 10_000);
  assert.ok(scenario.client!.args!.includes("--without-runtime"), "the driver owns the only runtime of its bot");
});

test("in a lane, the scene summons its chicken where the lane puts it, and fails by name when the server refuses it", async () => {
  const scenario = scenarioDefinitionSchema.parse(await loadScenario(SCENARIO).then(({ client: _client, ...rest }) => rest));
  const { bot } = createFakeBot({ username: "Actor", health: 6, food: 4 });
  const chats: string[] = [];
  // The server's reply to `acknowledgedCommand` (server-commands.ts): its prefix, then 0 for a command that did not hold.
  bot.chat = (line) => {
    chats.push(line);
    const prefix = line.startsWith("/tellraw") ? /ack:\d+:/u.exec(line)?.[0] : undefined;
    if (prefix !== undefined) bot.emit("messagestr", `${prefix}0`, "system", {} as never);
  };
  const context = scenarioTestContext({ bot, scenario, arena: arenaFrame({ x: 64, z: 1536 }), call: async () => assert.fail("the scene calls its own runtime") });
  const added = listenersAddedSince(bot);
  await assert.rejects(run(context));
  assert.ok(chats.some((line) => line.startsWith("/summon minecraft:chicken 104.5 -60 1536.5 ")), chats.join("\n"));
  assert.equal(added("death"), 0);
  assert.equal(added("messagestr"), 0);
});

test("the brain's runtime over the scene's own server takes the hide policy, and close leaves no listener", async () => {
  const { bot } = createFakeBot({ username: "Actor" });
  bot.setMaxListeners(40);
  columnRevision(bot);
  const botListeners = listenerCounts(bot), clientListeners = listenerCounts(bot._client);
  const incidents = mkdtempSync(path.join(tmpdir(), "gather-spent-hold-"));
  using _incidents = { [Symbol.dispose]: () => rmSync(incidents, { recursive: true, force: true }) };
  const connected = await connectBrainRuntime(bot, incidents);
  try {
    await setHidePolicy(connected.runtime, 10_000);
    const policy = (await connected.runtime.status()).policy!;
    assert.equal(policy.combatSet?.hide, "when_exposed");
    assert.equal(policy.combatSet?.recovery_timeout_ms, 10_000);
  } finally {
    await connected.close();
  }
  assert.deepEqual(listenerCounts(bot), botListeners);
  assert.deepEqual(listenerCounts(bot._client), clientListeners);
});
