// Real runtime pursuit through the alcove's bent lure and its release paths.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMinecraftRuntime } from "../../../runtime/minecraft-runtime.js";
import { createMovements, createNavigationRuntime, SupportedPositionHold, type Navigate } from "../../../navigation/index.js";
import { observation, planningStart } from "../../../test-support/navigation.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { createCombatController } from "../../index.js";
import type { CombatDecision } from "../../control/combat/contract.js";
import { combatResourceRefusal } from "../../control/combat/preparation.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { CombatPosition } from "../../positioning/combat/position.js";
import { Answered } from "../../state/answered.js";
import { SurvivalPolicyState } from "../../state/survival-policy.js";
import { aimPoint } from "../../weapons/aim.js";
import { projectedFooting } from "../../positioning/footing.js";
import { knockbackFrom } from "../../../test-support/fake-bot/fake-bot-combat-rules.js";
import { personalRespawnObservation } from "../../../actions/portal-entry/respawn-knowledge.js";
/** Original YAML terrain and inventory; the starting pose is the measured protected snapshot. */
function alcove(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const cells: Record<string, string> = {};
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
    if (x >= 0 && z === 0) cells[`${x},-58,${z}`] = "stone";
    else for (let y = -60; y <= -59; y++) cells[`${x},${y},${z}`] = "stone";
  }
  return createFakeBot({ clock, server: { ticksPerSecond: rate }, groundY: -61,
    position: new Vec3(0.5, -60, 0.5), cells, simulatePhysics: true,
    carried: { diamond_sword: 1, shield: 1, iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1 } });
}
/** Advance only until the observed state; never arrange a stimulus on a sleep. */
async function witness(h: ReturnType<typeof alcove>, when: () => boolean, label: string) {
  for (let i = 0; i < 2_400 && !when(); i++) await h.clock.advance(50);
  assert.ok(when(), `${label}: ${h.bot.entity.position}, age ${h.bot.time.age}`);
}
const exits = ["completion", "caller", "active", "impulse", "reflex", "death", "exhaustion", "stopped", "gaze"] as const;
for (const rate of [20, 10]) for (const stage of ["out", "return"] as const) for (const exit of exits) {
  test(`bent alcove ${exit} during ${stage} at ${rate} tps releases for navigation`, async () => {
    const h = alcove(rate);
    const { bot, clock } = h;
    using _timers = clock.install();
    bot.setMaxListeners(40);
    createMovements(bot); // Connection-owned break-plan cache predates runtime listener accounting.
    personalRespawnObservation(bot);
    const added = [bot, bot._client, bot.inventory].map(emitter => ({ emitter, delta: listenersAddedSince(emitter) }));
    const decisions: CombatDecision[] = [];
    const receipts: { source: string; kind: string }[] = [];
    const runtime = await createMinecraftRuntime(bot, {
      botData: { storage: { kind: "temporary" }, identity: { worldId: "alcove-lifecycle", scope: { kind: "bot", botId: bot.username } } },
      onSurvivalReceipt: event => receipts.push(event),
      createCombatController: (...args) => {
        const combat = createCombatController(...args);
        combat.onDecision(event => decisions.push(event));
        return combat;
      },
    });
    const creepy = bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy");
    const target = h.entities.spawn({ name: "enderman", entityType: bot.registry.entitiesByName.enderman!.id, position: new Vec3(0.3288763841, -60, -1.3000111648),
      metadata: { [creepy]: exit !== "gaze" }, drops: [{ name: "ender_pearl", count: 1 }] });
    const cancel = new AbortController();
    const hunt = runtime.actions.find(action => action.name === "collect_mob_drop")!;
    const input = { mob_name: "enderman", drop_name: "ender_pearl" };
    const admission = ["active", "reflex"].includes(exit) ? runtime.asyncActions.submit(hunt, input, { submission_id: "alcove" }, 1) : null;
    if (admission) assert.equal(admission.state, "accepted");
    let settlements = 0;
    const running = admission?.state === "accepted"
      ? runtime.asyncActions.wait(admission.actionId, 120_000).then(result => { assert.equal(result.state, "settled"); return result.state === "settled" ? result.output : null; })
      : runtime.run(hunt, input, cancel.signal);
    void running.then(() => settlements++);
    const bait = (stage: string) => decisions.some(event => event.kind === "response" &&
      typeof event.evidence === "object" && event.evidence !== null && "boundary" in event.evidence &&
      event.evidence.boundary === "enderman_roof_bait" && event.evidence.stage === stage);
    try {
      await witness(h, () => bait("out") && bot.entity.position.x > 2 && (exit === "gaze" || bot.entity.position.z < 0), "outward x-to-z bend or gaze opening");
      if (stage === "return") await witness(h, () => bait("return"), "return stage after bend");
      const age = bot.time.age;
      if (exit === "caller" || exit === "gaze") cancel.abort();
      if (exit === "active" && admission?.state === "accepted") runtime.asyncActions.cancel(admission.actionId, "test cancellation");
      if (exit === "completion") h.combat.kill(target.id);
      if (exit === "death") h.combat.hurtBot(100, null);
      if (exit === "stopped") h.server.stop();
      // Server-side reach correction leaves the last client pose stationary: attack-out-of-reach contract.
      if (exit === "exhaustion") h.server.setServerPosition(target.id, new Vec3(30, -60, 30));
      if (exit === "impulse") {
        const landing = projectedFooting(bot.entity.position, knockbackFrom(target.position, bot.entity.position), -60);
        const gap = new Vec3(Math.floor(landing.x), -61, Math.floor(landing.z));
        h.world.setCell(gap, "air");
        const attacker = h.entities.spawn({ name: "zombie", position: target.position });
        h.combat.hurtBot(1, attacker.id);
        h.combat.kill(attacker.id);
        await witness(h, () => decisions.some(event => event.kind === "phase" && event.phase === "recover_footing"), "footing takeover");
        await witness(h, () => bot.entity.position.distanceTo(new Vec3(0.5, -60, 0.5)) < 0.2, "shelter regained after recovery");
        h.world.setCell(gap, "stone");
        cancel.abort();
      }
      if (exit === "reflex" && admission?.state === "accepted") {
        h.world.setCell(bot.entity.position.floored().offset(2, 0, 0), "water");
        h.combat.burn.igniteFor(100);
        h.combat.setHealth(2);
        await witness(h, () => runtime.status().survival.owner.current === "fire_reflex", "survival body claim");
        runtime.asyncActions.cancel(admission.actionId, "cancel while survival holds");
        assert.equal(runtime.status().survival.owner.current, "fire_reflex");
        assert.equal(runtime.status().activeAction?.action, "fire_reflex");
        h.combat.burn.extinguish();
        h.combat.setHealth(20);
        await witness(h, () => receipts.some(event => event.source === "fire_reflex" && event.kind === "outcome"), "unaborted reflex completes");
      }
      const output = await clock.settle(running, 120_000);
      assert.ok(output);
      if (["caller", "active", "reflex", "death", "impulse", "gaze"].includes(exit)) assert.ok(output.result.status === "cancelled" || ("termination" in output.result && output.result.termination === "interrupted"), JSON.stringify(output.result));
      if (exit === "completion") assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
      if (exit === "exhaustion") {
        assert.equal(output.result.status, "partial", JSON.stringify(output.result));
        assert.ok(bot.time.age - age >= 280, "unchanged 300-tick no-damage window");
      }
      if (exit === "stopped") { assert.equal(output.result.status, "partial"); assert.equal(bot.time.age, age); h.server.resume(); }
      if (exit === "death") await witness(h, () => bot.health === 20 && bot.physicsEnabled, "normal respawn");
      assert.equal(settlements, 1);
      assert.equal(bot.usingHeldItem, false);
      assert.ok(Object.values(bot.controlState).every(value => !value));
      const ended = decisions.filter((event): event is Extract<CombatDecision, { kind: "engagement" }> => event.kind === "engagement" && event.state === "ended");
      assert.equal(ended.length, decisions.filter(event => event.kind === "engagement" && event.state === "started").length, "one release per engagement");
      assert.equal(new Set(ended.map(event => event.execution.progress.engagementId)).size, ended.length);
      const navigate = runtime.actions.find(action => action.name === "navigate")!;
      const next = await clock.settle(runtime.run(navigate, { x: 5, y: -60, z: 0, range: 1, dig: false, scaffold: false }), 30_000);
      assert.equal(next.result.status, "succeeded", JSON.stringify(next.result));
      assert.ok(bot.entity.position.distanceTo(new Vec3(5, -60, 0)) <= 1.5);
    } finally {
      cancel.abort();
      if (admission?.state === "accepted") runtime.asyncActions.cancel(admission.actionId, "test cleanup");
      await clock.settle(runtime.close(), 120_000);
    }
    const events = decisions.length + receipts.length;
    await clock.advance(120_000);
    assert.equal(decisions.length + receipts.length, events, "no late effect beyond old deadlines");
    for (const { emitter, delta } of added) for (const event of emitter.eventNames()) assert.equal(delta(String(event)), 0, String(event));
  });
}
for (const reader of ["plan", "preflight", "goal"] as const)
for (const terrain of ["open", "sealed", "unsupported", "missing"] as const) test(`gaze detour ${reader} with zero blocks: ${terrain}`, async () => {
  const h = alcove(20);
  using _timers = h.clock.install();
  const navigation = createNavigationRuntime(h.bot);
  using perception = new CombatPerception(h.bot);
  const policy = new SurvivalPolicyState(h.bot);
  const answered = new Answered();
  const target = h.entities.spawn({ name: "enderman", position: new Vec3(0.3288763841, -60, -1.3000111648) });
  const opening = { kind: "provoke", targetEye: aimPoint(h.bot, target), eyeHeight: 1.62 } as const;
  const position = new CombatPosition(h.bot, navigation, target, new Set(), perception, () => policy.combat, answered);
  if (terrain === "sealed") h.world.setCell(new Vec3(1, -60, 0), "stone");
  if (terrain === "unsupported") h.world.setCell(new Vec3(1, -61, 0), "air");
  if (terrain === "missing") for (let x = 0; x <= 1; x++) h.world.setCell(new Vec3(x, -58, 0), "air");
  try {
    if (reader === "plan") return assert.equal(position.planRoof(opening).kind, terrain === "open" ? "ready" : "materials_missing");
    if (reader === "preflight") return assert.equal(combatResourceRefusal(h.bot, navigation, target, policy.combat, perception, answered) === null, terrain === "open");
    h.world.setCell(new Vec3(1, -60, 0), "stone");
    let inspected = false;
    const navigate: Navigate = options => {
      h.world.setCell(new Vec3(1, -60, 0), terrain === "sealed" ? "stone" : "air");
      const goal = options.goal.resolve(observation(0, -60, 0));
      assert.equal(goal.kind, "active");
      if (goal.kind === "active") assert.equal(goal.isSatisfied(planningStart(new Vec3(0, -60, 0)).node, navigation.world), terrain === "open");
      inspected = true;
      return navigation.navigate({ ...options, stopSignal: AbortSignal.abort("goal inspected") });
    };
    const seeking = new CombatPosition(h.bot, { ...navigation, navigate }, target, new Set(), perception,
      () => ({ ...policy.combat, terrain: { ...policy.combat.terrain, place: false } }), answered);
    const footing = new SupportedPositionHold(h.bot, navigation.world);
    try { await h.clock.settle(seeking.approachRoof(() => opening, new AbortController().signal, footing, new AbortController().signal), 30_000); }
    finally { footing.release(); }
    assert.equal(inspected, true);
  } finally { answered.clear(); await navigation.close(); }
});
