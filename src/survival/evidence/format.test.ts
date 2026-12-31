import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SURVIVAL_POLICY } from "../policy/contract.js";
import { survivalStatusSchema, type SurvivalStatus, type SurvivalReceipt } from "./contract.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { readNotificationSummary, recordEvent } from "../../bot-data/event-log.js";
import { readRecentEvents } from "../../actions/read-recent-events/read-recent-events.js";
import { formatSurvivalOutcome, formatSurvivalStatus } from "./format.js";
import type { Facts } from "../state/answered.js";

function snapshot(): SurvivalStatus {
  return {
    summary: "unknown",
    request: { id: "request-id", requestId: 1, action: "smelt_item", admittedAt: 1,
      objective: { itemName: "mutton", count: 23 }, state: { kind: "returned" }, evidence: null },
    owner: { current: null, reserved: null, connected: true, transfer: null },
    dangers: [], response: null, decisions: [], budgets: [], answered: [],
    observations: { missing: ["own_air_metadata"], stale: [] },
    policy: { revision: "revision-id", defaults: DEFAULT_SURVIVAL_POLICY, effective: DEFAULT_SURVIVAL_POLICY,
      overrides: [], encounter: null, response: null, settling: false, lastChange: "Default policy.", constraint: null },
    vitals: { health: 20, food: 16, air: null, inWater: false },
    runtime: { liveness: "observed_in_process", observedAt: 1234, physicsObservedAt: 1233 },
  };
}

test("the outcome line retains evade details, stalled requests and response chains", () => {
  const cases: { outcome: Facts; contains: RegExp; suffix: string }[] = [
    { outcome: { outcome: "safe_separation", detail: "skeleton#5 out of sight at 9.0 blocks (gained 3.0)" },
      contains: /out of sight at 9.0 blocks/, suffix: "(gained 3.0)" },
    // An old receipt has `evades` only: it reads as the response count too.
    { outcome: { outcome: "safe_separation", stall: { requestId: "walk", action: "navigate",
      evades: 8, ticks: 160, threats: [{ id: 7, name: "skeleton" }], best: 100, current: 100, limit: "evades" } },
      contains: /\[HOSTILE_STALLED\] 8 hostile responses \(8 evades\) from skeleton#7 over 160 server ticks without progress on navigate/,
      suffix: "choose the next action." },
    { outcome: { outcome: "target_died", stall: { requestId: "walk", action: "navigate", responses: 5,
      evades: 1, ticks: 1_700, threats: [{ id: 7, name: "skeleton" }], best: 100, current: 100, limit: "ticks" } },
      contains: /\[HOSTILE_STALLED\] 5 hostile responses \(1 evades\) from skeleton#7 over 1700 server ticks without progress on navigate/,
      suffix: "choose the next action." },
  ];
  for (const [response, outcome] of [["evade", "safe_separation"], ["evade", "capability_limit"], ["fight", "target_died"]]) {
    cases.push({ outcome: { response: response!, outcome: outcome!, chain: {
      threatId: 12, name: "zombie", responses: 3, evades: 2, seconds: 41, gained: 12,
    } }, contains: /3rd response to zombie#12/,
    suffix: "; 3rd response to zombie#12 in 41 s, 2 evades, gained 12.0 blocks overall" });
  }
  for (const { outcome, contains, suffix } of cases) {
    const line = formatSurvivalOutcome({ kind: "outcome", source: "hostile_reflex", status: snapshot(),
      evidence: { outcome } });
    assert.match(line, contains);
    assert.ok(line.endsWith(suffix), line);
  }
});

test("a stalled hunt names its action and leaves out the distance wording", () => {
  const line = formatSurvivalOutcome({ kind: "outcome", source: "hostile_reflex", status: snapshot(),
    evidence: { outcome: { outcome: "safe_separation", stall: { requestId: "hunt", action: "hunt_mob", responses: 10,
      evades: 10, ticks: 300, threats: [{ id: 5550, name: "zombie" }], best: -1, current: -1, limit: "evades",
      evadesOnly: true } } } });
  assert.match(line, /\[HOSTILE_STALLED\] 10 hostile responses \(10 evades\) from zombie#5550 over 300 server ticks without progress on hunt_mob; the reflex still protects the body; choose the next action\./, line);
  assert.doesNotMatch(line, /best remaining/);
});

test("a stalled walk says where its flights ended, and an old receipt without the ends reads as before", () => {
  const stall = { requestId: "walk", action: "navigate", responses: 10, evades: 10, ticks: 300,
    threats: [{ id: 7, name: "skeleton" }], best: 20, current: 20, limit: "evades" };
  const withEnds = formatSurvivalOutcome({ kind: "outcome", source: "hostile_reflex", status: snapshot(),
    evidence: { outcome: { outcome: "safe_separation", stall: { ...stall, ends: { min: 15.6, max: 19.2,
      who: [{ id: 7, name: "skeleton" }] } } } } });
  assert.match(withEnds, /\[HOSTILE_STALLED\] 10 hostile responses \(10 evades\) from skeleton#7 over 300 server ticks without progress on navigate \(best remaining 20\.0, now 20\.0\); 10 flights from skeleton#7 ended 16 to 19 blocks from it, and the order walked back to it each time; the reflex still protects the body; choose the next action\./, withEnds);
  const old = formatSurvivalOutcome({ kind: "outcome", source: "hostile_reflex", status: snapshot(),
    evidence: { outcome: { outcome: "safe_separation", stall } } });
  assert.doesNotMatch(old, /flights from/);
  assert.match(old, /; the reflex still protects the body; choose the next action\./, old);
});

test("a receipt whose flights' ends are malformed reads no flights sentence", () => {
  const stall = { requestId: "walk", action: "navigate", responses: 10, evades: 10, ticks: 300,
    threats: [{ id: 7, name: "skeleton" }], best: 20, current: 20, limit: "evades" };
  const malformed = [
    { min: "15.6", max: 19.2, who: [{ id: 7, name: "skeleton" }] },
    { min: 15.6, max: 19.2, who: [{ id: 7 }] },
    { min: 15.6, max: 19.2, who: "skeleton" },
  ];
  for (const ends of malformed) {
    const line = formatSurvivalOutcome({ kind: "outcome", source: "hostile_reflex", status: snapshot(),
      evidence: { outcome: { outcome: "safe_separation", stall: { ...stall, ends } } } });
    assert.doesNotMatch(line, /flights from/, line);
    assert.match(line, /; the reflex still protects the body; choose the next action\./, line);
  }
});

test("ordinary replies omit diagnostics without losing them from JSON", () => {
  const status = snapshot();
  const before = structuredClone(status);
  assert.equal(formatSurvivalStatus(status), "**Vitals:** Health 20/20; hunger 16/20.");
  assert.deepEqual(survivalStatusSchema.parse(status), before);
  status.vitals.air = 20;
  status.observations.missing = [];
  assert.equal(formatSurvivalStatus(status), "**Vitals:** Health 20/20; hunger 16/20.");
});

test("missing air warns only when the bot is in water", () => {
  const status = snapshot();
  status.vitals.inWater = true;
  assert.ok(formatSurvivalStatus(status).includes("in water, but its air supply is unavailable"));
});

test("active dangers and limitations remain visible", () => {
  const status = snapshot();
  status.summary = "responding";
  status.response = { capability: "fire_reflex", kind: "escape", phase: "moving", phaseTicks: 3, startedAt: 1 };
  status.dangers = [{ reflex: "fire_reflex", evidence: { burning: true }, selected: true,
    unresolved: true, observedAt: 1, stale: false }];
  status.policy.constraint = "No usable shield is equipped.";
  const text = formatSurvivalStatus(status);
  assert.ok(text.includes("Automatic fire response in progress (escape)"));
  assert.ok(text.includes("Unresolved fire danger"));
  assert.ok(text.includes("No usable shield is equipped."));
  status.summary = "standing_down";
  status.response = null;
  status.answered = [{ id: 1, capability: "fire_reflex", response: "escape", scope: "incident",
    facts: null, consumed: null, failure: { kind: "no_route", why: "No escape route was found." }, since: 1, temporal: null }];
  assert.ok(formatSurvivalStatus(status).includes("No escape route was found."));
});

test("death and disconnection remain explicit", () => {
  const status = snapshot();
  status.summary = "dead";
  assert.ok(formatSurvivalStatus(status).includes("The bot died."));
  status.owner.connected = false;
  assert.ok(formatSurvivalStatus(status).includes("Minecraft is disconnected"));
});

test("reflex notifications preserve observed interruption and eating evidence without phase chatter", async (t) => {
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const status = snapshot();
  const receipts: SurvivalReceipt[] = [
    { kind: "outcome" as const, source: "hostile_reflex", status, evidence: {
      response: "fight", interrupted: { action: "collect_block", startedAt: "now" },
      outcome: { outcome: "target_died", healthBefore: 20, healthAfter: 14 },
    } },
    { kind: "outcome" as const, source: "hunger_reflex", status, evidence: {
      outcome: { kind: "ate", food: "cooked_porkchop", hungerBefore: 16, hungerAfter: 20 },
    } },
  ];
  assert.match(formatSurvivalOutcome({ ...receipts[0]!, evidence: { selection: { inputs: {
    policy: { fight_margin: 1.5 }, assessment: { margin: 0.606, weapon: { item: null } },
  } } } }), /margin 0.6 \(fight_margin 1.5\), weapon bare hands/);
  for (const receipt of receipts) recordEvent(data, "TestBot", {
    type: "survival_outcome", observedAt: new Date().toISOString(),
    summary: formatSurvivalOutcome(receipt), payload: receipt,
  });
  const summary = await readNotificationSummary(data, "TestBot");
  assert.equal(summary.unreadCount, 2);
  assert.deepEqual(summary.recentPreview, [
    "hostile: target died; interrupted collect_block; health 20 → 14/20",
    "hunger: ate; cooked porkchop; hunger 16 → 20/20",
  ]);
  assert.deepEqual(await readNotificationSummary(data, "TestBot"), summary, "Previews do not consume the unread cursor");
  assert.equal((await readRecentEvents(data, "TestBot", 100)).events.length, 2);
  assert.equal((await readNotificationSummary(data, "TestBot")).unreadCount, 0);
  assert.match(formatSurvivalOutcome({ ...receipts[1]!, evidence: {
    outcome: { kind: "eating_failed", food: "bread", error: "Consumption not observed" },
  } }), /eating failed; bread; Consumption not observed/);
});
