// P4-26's standalone contract; old flight fixtures remain immutable controls.
import test from "node:test";
import assert from "node:assert/strict";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { trialParams, responseEnded, qualifyKnock, qualifyArm, qualifyHold, qualifySecondFlight, trialStatus, type TrialParams, type TrialEvent, type TraceEvent } from "./hurt-no-food-judge.ts";
import { trialWait, trialCommand, run } from "./hurt-no-food.ts";
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { policyEditSchema } from "../../../src/survival/policy/contract.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import { scenarioDefinitionSchema } from "mine-labs";
/** Receipt-boundary contracts, not claims that old runtime implements the new outcomes. */
function event(ordinal: number, kind: "claim" | "outcome", response: string, outcome: Record<string, unknown> = {}, selection: Record<string, unknown> = {}) {
  return { ordinal, worldAge: ordinal, position: { x: ordinal <= 2 ? 1 : 2, y: -60, z: 0 }, receipt: { kind, source: "hostile_reflex",
    status: { request: { requestId: 4 }, answered: [] } as unknown as TrialEvent["receipt"]["status"],
    evidence: kind === "claim" ? { response } : { outcome: { response, ...outcome }, decision: { selection } } as TrialEvent["receipt"]["evidence"] } };
}
test("hold expiry and acknowledged departure require the matching held interval", () => {
  for (const removal of [false, true]) for (const variant of ["ok", "early", "missing", "open", "far", "wrong_request", "overlap", "remembered", "wrong_stop"]) {
    const threshold = removal ? 100 : 200;
    const claim = event(1, "claim", "hide"), end = event(2, "outcome", "hide", { hide: { kind: "held", recovery: { stop: variant === "wrong_stop" ? "failed" : removal ? "unavailable" : "exhausted" } } });
    end.worldAge = threshold - (variant === "early" ? 1 : 0);
    if (variant === "wrong_request") end.receipt.status.request!.requestId = 5;
    if (variant === "remembered") end.receipt.status.answered.push({ capability: "combat.protective_hold" } as never);
    const events = variant === "overlap" ? [claim, event(1.5, "claim", "evade"), end] : [claim, end];
    const hold = { began: 0, removedAt: removal && variant !== "missing" ? end.worldAge : undefined, broken: variant === "open",
      readings: [{ tick: 0, closed: true, near: variant !== "far" }] };
    const expected = variant === "ok" || (!removal && ["missing", "remembered"].includes(variant));
    assert.equal(qualifyHold(events, { remove_threat_ticks: removal ? 100 : undefined, recovery_timeout_ms: 10000 } as TrialParams, hold), expected ? "green" : "red", `${removal}/${variant}`);
  }
});
test("second flight requires three ordered matching decisions and spends withdrawal at B", () => {
  for (const variant of ["ok", "reversed", "wrong_request", "ordinary", "unspent", "third", "endpoint", "overlap"]) {
    const a = { x: 1, y: -60, z: 0 }, b = { x: 2, y: -60, z: 0 };
    const rows = [event(1, "claim", "evade"), event(2, "outcome", "evade", { finalPosition: a }), event(3, "claim", "evade"),
      event(4, "outcome", "evade", { startPosition: variant === "endpoint" ? b : a, finalPosition: b }, { decision: { kind: "evade", reason: variant === "ordinary" ? "hurt" : "second_flight" } }),
      event(5, "claim", "fight"), event(6, "outcome", "fight", {}, { decision: { kind: "fight" }, inputs: { answered: variant === "unspent" ? ["evade"] : ["evade_second"] } })];
    if (variant === "reversed") [rows[4]!.ordinal, rows[5]!.ordinal] = [6, 5];
    if (variant === "wrong_request") rows[5]!.receipt.status.request!.requestId = 5;
    if (variant === "third") rows.push(event(7, "claim", "evade"));
    if (variant === "overlap") rows.splice(3, 0, event(3.5, "claim", "hide"));
    assert.equal(qualifySecondFlight(rows), variant === "ok" ? "green" : "red", variant);
  }
});
test("arm selection belongs to its admission and exact recorded policy", () => {
  for (const variant of ["ok", "policy", "recovery", "request", "overlap"]) {
    const combat = { hide: "never" }, rows = [event(1, "claim", "evade"), event(2, "outcome", "evade", {},
      { inputs: { policy: variant === "policy" ? {} : combat, recoveryAvailable: variant === "recovery" } })];
    if (variant === "request") rows[1]!.receipt.status.request!.requestId = 5;
    if (variant === "overlap") rows.splice(1, 0, event(1.5, "claim", "hide"));
    assert.equal(qualifyArm(rows, combat), variant === "ok" ? "counted" : "not_counted", variant);
  }
});
const input = { mode: "knock", hide_policy: "never", mobs: [{ type: "zombie", at: [2, -60, 0] }],
  target: [48, -60, 0], next_target: [8, -60, 8], successor_ticks: 1100 };
test("trial status preserves death and successor evidence in priority order", () => {
  const arrived = { arrived: true, observationError: null, ticks: 1, result: { status: "succeeded" }, observed: null };
  for (const mode of ["knock", "hold", "second_flight"] as const) {
    const judge = (proof: string, died = false, late = false, next: Parameters<typeof trialStatus>[4] = arrived) => trialStatus(mode, proof, { died }, late, next);
    assert.deepEqual(judge("green", true), { status: "failed", proof: "red", cause: "died" });
    assert.deepEqual(judge("green", false, true), { status: "failed", proof: "red", cause: "died" });
    assert.deepEqual(judge("red"), { status: "failed", proof: "red" });
    // A scene of these modes exists to prove its path: a trial that proved nothing is not a pass.
    for (const proof of ["not_exercised", "not_counted"])
      assert.deepEqual(judge(proof), { status: "failed", proof, cause: `the ${mode} scene's proof is ${proof}` });
    assert.deepEqual(judge("green"), { status: "succeeded", proof: "green" });
    assert.deepEqual(judge("green", false, false, { ...arrived, arrived: false, observationError: "query failed" }), { status: "failed", proof: "not_counted", cause: "query failed" });
    assert.deepEqual(judge("green", false, false, { ...arrived, arrived: false, late: true, observationError: "query failed" }),
      { status: "failed", proof: "not_counted", cause: "query failed" });
    for (const next of [null, { ...arrived, arrived: false }, { ...arrived, arrived: false, late: true }]) {
      const verdict = judge("green", false, false, next);
      assert.equal(verdict.status, "failed"); assert.equal(verdict.proof, "red");
      assert.match(verdict.cause!, /^next action did not arrive/);
    }
  }
  // An arm only records its window: the count reads its proof, whatever it is.
  for (const proof of ["counted", "not_counted", "not_exercised"])
    assert.deepEqual(trialStatus("arm", proof, { died: true }, true, null), { status: "succeeded", proof });
});
test("captured pending knock belongs to its exact request and takeover interval", () => {
  // t00173, t1b-pilot20: ordered claim 14, pending 31, terminal 38 (2026-11-28).
  const status = { request: { requestId: 4 } } as TrialEvent["receipt"]["status"];
  const events: TrialEvent[] = [
    { ordinal: 14, worldAge: 239, receipt: { source: "hostile_reflex", kind: "claim", evidence: { response: "evade" }, status } },
    { ordinal: 38, worldAge: 259, receipt: { source: "hostile_reflex", kind: "outcome",
      evidence: { outcome: { response: "evade", outcome: "cancelled", error: "External impulse threatens footing" } }, status } },
  ];
  const trace: TraceEvent[] = [{ ordinal: 31, sample: { ordinal: 16, worldAge: 259, monotonicMs: 22146.140273, requestId: 4,
    session: { busy: true, owner: "takeover", activeAction: { action: "hostile_reflex", startedAt: "2026-11-28T15:59:48.238Z" } },
    footing: { phase: "pending", support: { x: 1, y: -49, z: 512 }, impulse: { x: 0.4, y: 0.36075, z: 0 },
      startedAt: 1795881588826, placement: null }, phase: null } }];
  assert.equal(qualifyKnock(events, trace, "evade"), "red");
  assert.equal(qualifyKnock(events, [], "evade"), "not_counted");
  assert.equal(qualifyKnock(events, trace.map(e => ({ ...e, sample: { ...e.sample, footing: null } })), "evade"), "not_exercised");
  assert.equal(qualifyKnock(events, trace.map(e => ({ ...e, sample: { ...e.sample, requestId: 5 } })), "evade"), "not_counted");
  assert.equal(qualifyKnock(events, trace, "hide"), "not_counted");
  const ambiguous = [...trace, { ...trace[0]!, ordinal: 32, sample: { ...trace[0]!.sample,
    session: { ...trace[0]!.sample.session, activeAction: { action: "hostile_reflex", startedAt: "different" } } } }];
  assert.equal(qualifyKnock(events, ambiguous, "evade"), "not_counted");
  const recovered = events.map(e => e.receipt.kind !== "outcome" ? e : { ...e,
    receipt: { ...e.receipt, evidence: { outcome: { response: "evade", outcome: "capability_limit", elapsedTicks: 300, knocks: 1 } } } });
  assert.equal(qualifyKnock(recovered, trace, "evade"), "green");
  assert.equal(qualifyKnock(recovered.map(e => e.receipt.kind !== "outcome" ? e : { ...e,
    receipt: { ...e.receipt, evidence: { outcome: { response: "evade", outcome: "capability_limit", elapsedTicks: 300, knocks: 0 } } } }), trace, "evade"), "red");
});
test("death, abort and throwing cleanup settle the order and retire trial resources", async () => {
  for (const rate of [20, 10]) for (const end of ["death", "abort", "cleanup_error", "no_trace", "busy_trace"]) for (const food of end === "death" ? [1, 3, 4] : [4]) {
    const clock = createFakeClock({ mode: "mocked" });
    const { bot, server } = createFakeBot({ clock, health: 6, food, server: { ticksPerSecond: rate } });
    using _timers = clock.install();
    const controller = new AbortController(), policy = new SurvivalPolicyState(bot, clock.now);
    const baseline = (["death", "messagestr", "blockUpdate"] as const).map(event => bot.listenerCount(event));
    let subscribed = 0, cancelled = 0, sends = 0;
    let finish: (value: ScenarioCall) => void = () => {};
    const result = (action: string): ScenarioCall => ({ action, durationMs: 0, summary: action, result: { status: "succeeded" } });
    bot.chat = command => { sends++; if (command.startsWith("/tellraw @s ")) {
      const message = JSON.parse(command.slice("/tellraw @s ".length));
      const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(bot.version);
      server.answer(() => bot.emit("messagestr", `${message[0].text}1`, "system", new ChatMessage("reply")));
    } };
    const context = { ...scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ params: { ...input, observe_ticks: 20, foreground_ticks: 20 }, players: [{ name: "Actor" }], goal: { kind: "completion", who: "Actor" } }), call: async (action, value) => {
      if (action === "view_status") return { ...result(action), survivalPolicy: policy.snapshot() };
      if (action === "set_survival_policy") { await policy.edit(policyEditSchema.parse(value)); return result(action); }
      if (action === "cancel_foreground_action") { cancelled++; finish(result("navigate")); return result(action); }
      return await new Promise<ScenarioCall>(resolve => { finish = resolve; clock.after(50, () => {
        bot.entity.position.x += 0.25;
        if (end === "death" || end === "cleanup_error") bot.emit("death");
        else if (end === "abort") controller.abort(new Error("trial cancelled"));
        else if (end === "busy_trace") globalThis.__p426Trace?.({ ordinal: 1, worldAge: bot.time.age, monotonicMs: 0,
          requestId: null, session: { busy: true } as never, footing: null, phase: null });
      }); });
    } }), signal: controller.signal, onSurvivalReceipt: () => { subscribed++; return () => { subscribed--; if (end === "cleanup_error") throw new Error("cleanup failed"); }; } };
    const originalTrace = globalThis.__p426Trace;
    const pending = clock.settle(run(context), 250_000, 1000);
    if (end !== "death") await assert.rejects(pending, end === "abort" ? /trial cancelled/ : end === "cleanup_error" ? /cleanup failed/
      : end === "no_trace" ? /P4-26 trace seam absent: run .agent\/scripts\/scenario\/p426-preflight.sh/ : /body ownership did not settle after threat cleanup/);
    else { const completion = await pending; const detail = JSON.parse(completion.detail!); assert.equal(completion.status, "failed");
      assert.equal(detail.proof, "red"); assert.equal(detail.cause, "died"); assert.equal(detail.horizon.died, true); assert.equal(detail.food, food); }
    assert.equal(cancelled, 1); assert.equal(subscribed, 0); assert.equal(globalThis.__p426Trace, originalTrace);
    assert.deepEqual((["death", "messagestr", "blockUpdate"] as const).map(event => bot.listenerCount(event)), baseline);
    const settled = sends; await clock.advance(250_000, 1000); assert.equal(sends, settled);
  }
});
test("preparation refuses food outside 1-4 before starting a trial", async () => {
  for (const food of [0, 5]) {
    const { bot } = createFakeBot({ health: 6, food });
    const scenario = scenarioDefinitionSchema.parse({ params: input, players: [{ name: "Actor" }], goal: { kind: "completion", who: "Actor" } });
    const context = scenarioTestContext({ bot, scenario, call: async () => { throw new Error("trial started"); } });
    await assert.rejects(run(context), new RegExp(`P4-26 requires health 6 and food 1-4 \\(got \\[6, ${food}\\]\\)`));
  }
});
test("strict trial params translate each coordinate once and reject invalid contracts", () => {
  const schema = trialParams(arenaFrame({ x: 64, z: 1536 }));
  const p = schema.parse(input);
  assert.deepEqual([p.target, p.next_target, p.mobs[0]!.at], [[112, -60, 1536], [72, -60, 1544], [66, -60, 1536]]);
  assert.equal(p.observe_ticks, 600);
  for (const changes of [{ extra: true }, { mobs: [] }, { observe_ticks: 0 }, { successor_ticks: 0 },
    { hide_policy: "sometimes" }, { mode: "unknown" }, { next_target: input.target }, { recovery_timeout_ms: -1 }])
    assert.equal(schema.safeParse({ ...input, ...changes }).success, false, JSON.stringify(changes));
  for (const hide_policy of ["never", "when_exposed", "when_recovery_possible"])
    assert.equal(schema.parse({ ...input, hide_policy }).hide_policy, hide_policy);
});

test("response budget accepts 300 and refuses missing, invalid or late tick evidence", () => {
  for (const outcome of ["safe_separation", "capability_limit"])
    for (const [elapsedTicks, expected] of [[0, true], [300, true], [301, false], [-1, false], [null, false],
      [undefined, false], [Infinity, false], ["300", false]] as const)
      assert.equal(responseEnded({ response: "evade", outcome, elapsedTicks }), expected, `${outcome}/${elapsedTicks}`);
  for (const outcome of ["hidden", "capability_limit"])
    assert.equal(responseEnded({ response: "hide", outcome }), true);
  assert.equal(responseEnded({ response: "hide", outcome: "cancelled" }), false);
  assert.equal(responseEnded({ response: "fight", outcome: "hidden" }), false);
});

test("server waits and acknowledged commands retire on answer, abort and stopped clocks", async () => {
  for (const rate of [20, 10]) for (const subject of ["wait", "command"]) for (const end of ["answer", "abort", "stalled"]) {
    const clock = createFakeClock({ mode: "mocked" });
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    using _timers = clock.install();
    const abort = new AbortController();
    const context = { bot: h.bot, signal: abort.signal };
    const age = h.bot.time.age;
    const baseline = h.bot.listenerCount("messagestr");
    let sends = 0;
    h.bot.chat = command => {
      sends++;
      if (end === "answer" && command.startsWith("/tellraw")) {
        const message = JSON.parse(command.slice("/tellraw @s ".length));
        const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
        h.server.answer(() => h.bot.emit("messagestr", `${message[0].text}1`, "system", new ChatMessage("reply")));
      }
    };
    const pending = (subject === "wait" ? trialWait(context, 20) : trialCommand(context, ["kill @e[tag=p426_Actor]"]))
      .then(value => ({ value }), error => ({ error }));
    if (end === "abort") abort.abort(new Error("trial cancelled"));
    if (end === "stalled") h.server.stop();
    const result = await clock.settle(pending, 31_000, 1000);
    if (end === "answer") assert.equal("value" in result && result.value, subject === "wait" ? "moved" : true);
    else assert.match(String("error" in result && result.error), end === "abort" ? /trial cancelled/ : /stalled/);
    if (subject === "wait" && end === "answer") assert.equal(h.bot.time.age, age + 20);
    if (end === "stalled") assert.equal(h.bot.time.age, age);
    assert.equal(h.bot.listenerCount("messagestr"), baseline);
    const before = sends;
    const timers = clock.pendingGlobalTimers();
    await clock.advance(61_000, 1000);
    assert.equal(sends, before);
    assert.equal(clock.pendingGlobalTimers(), timers);
  }
});
