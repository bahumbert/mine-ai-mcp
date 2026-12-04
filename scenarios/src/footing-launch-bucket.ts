/** Observe a native hit or labelled packet replay while the real combat controller stays idle. */
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { createCombatController } from "../../src/survival/control/combat/controller.ts";
import type { CombatController } from "../../src/survival/control/combat/contract.ts";
import type { FootingRecovery } from "../../src/survival/responses/footing.ts";
import { predictWaterLanding, waterableLanding } from "../../src/navigation/mineflayer/water-landing.ts";
import { damageSourceName } from "../../src/world/damage-registry.ts";
import { waitServerTicks } from "../../tests/minecraft/drivers/server-ticks.ts";
import { declaredEntitiesArranged, openRuntime, waitForScenarioFact, type Runtime } from "./runtime.ts";
import type { MineAiScenario, MineAiScenarioContext } from "./scenario-client.ts";
import { recordSourceIdentity } from "./source-identity.ts";

/** Record server packets and every descent prediction without driving or equipping the body. */
function observeLaunch(context: MineAiScenarioContext, runtime: Runtime, shared: FootingRecovery, combatActive: () => boolean) {
  const { bot, log, navigation } = context;
  const sources = new Set<string>(), removed = new Set<string>();
  let impulses = 0, fallHits = 0, airborne = false, landed = false, died = false;
  let descentSamples = 0, nullPredictions = 0, refusedPredictions = 0, pendingCombatSamples = 0;
  let peakY = bot.entity.position.y;
  const velocity = (packet: { entityId: number; velocity: unknown }) => {
    if (packet.entityId !== bot.entity.id) return;
    impulses++;
    log("LAUNCH_PACKET " + JSON.stringify({ ...packet, position: bot.entity.position, bucket: bot.inventory.items().map(i => i.name) }));
  };
  const damage = (packet: { entityId: number; sourceTypeId: number }) => {
    if (packet.entityId === bot.entity.id && damageSourceName(bot, packet.sourceTypeId) === "minecraft:fall") fallHits++;
  };
  const change = (_before: ReturnType<typeof bot.blockAt>, after: ReturnType<typeof bot.blockAt>) => {
    if (!after) return;
    const key = after.position.toString();
    const source = after.name === "water" && Number(after.getProperties().level) === 0;
    if (source) sources.add(key);
    if (sources.has(key) && !source) removed.add(key);
  };
  const death = () => { died = true; };
  const tick = () => {
    peakY = Math.max(peakY, bot.entity.position.y);
    airborne ||= !bot.entity.onGround;
    landed ||= airborne && bot.entity.onGround && bot.entity.position.y < 70;
    if (!airborne || bot.entity.velocity.y >= 0 || bot.entity.onGround) return;
    const prediction = predictWaterLanding(bot.entity.position, bot.entity.velocity, navigation.world);
    const accepted = prediction ? waterableLanding(navigation.world, prediction.cell) : null;
    descentSamples++;
    if (!prediction) nullPredictions++;
    if (accepted === false) refusedPredictions++;
    if (combatActive() && shared.snapshot()?.phase === "pending") pendingCombatSamples++;
    log("LAUNCH_DESCENT " + JSON.stringify({ age: bot.time.age, position: bot.entity.position,
      velocity: bot.entity.velocity, prediction, accepted, bucketNeeded: shared.bucketNeeded,
      footing: shared.snapshot(), combatActive: combatActive(), owner: runtime.status().owner }));
  };
  bot._client.on("entity_velocity", velocity).on("damage_event", damage);
  bot.on("physicsTick", tick).on("blockUpdate", change).on("death", death);
  return {
    settled: () => died || landed && !runtime.status().busy,
    result: () => ({ impulses, fallHits, airborne, landed, died, peakY, descentSamples, nullPredictions,
      refusedPredictions, pendingCombatSamples,
      full: bot.inventory.items().filter(i => i.name === "water_bucket").reduce((n, i) => n + i.count, 0),
      sources: [...sources], removed: [...removed], footing: shared.snapshot(), position: bot.entity.position.clone() }),
    [Symbol.dispose]() {
      bot._client.off("entity_velocity", velocity).off("damage_event", damage);
      bot.off("physicsTick", tick).off("blockUpdate", change).off("death", death);
    },
  };
}

export const run: MineAiScenario = async context => {
  await recordSourceIdentity();
  const { bot, signal, log, navigation } = context;
  await declaredEntitiesArranged(context);
  const launch = context.scenario.params.launch ?? "native";
  assert.ok(launch === "native" || launch === "replay", "launch must be native or replay");
  // Synthetic engagement keeps the real combat controller idle; this cannot
  // prove a native dragon impulse or resumption of an interrupted End phase.
  let combatActive = true;
  let shared!: FootingRecovery;
  let controller!: CombatController;
  await using runtime = await openRuntime(context, "footing-launch-bucket", {
    createCombatController(...args) {
      shared = args[3];
      controller = createCombatController(...args);
      return { ...controller, activeEngagement: () => combatActive
        ? { kind: "end", targetId: bot.entity.id } : controller.activeEngagement() };
    },
  });
  // Runtime physics listeners run first: absence here cannot exclude a
  // pending state that those listeners already consumed in this same tick.
  using observation = observeLaunch(context, runtime, shared, () => combatActive);
  try {
    const floor = bot.blockAt(new Vec3(28, 62, -29));
    assert.ok(floor, "T10 landing floor must be loaded");
    assert.equal(waterableLanding(navigation.world, { x: 28, y: 63, z: -29 }), true);
    log("LAUNCH_FIXTURE " + JSON.stringify({ launch, engagement: "synthetic", floor: floor.name }));
    if (launch === "replay")
      bot._client.emit("entity_velocity", { entityId: bot.entity.id, velocity: { x: -10703, y: 7297, z: 0 } });
    else bot.chat(`/damage ${bot.username} 1 minecraft:mob_attack by @e[tag=footing_launcher,limit=1]`);
    await waitForScenarioFact(context, observation.settled,
      `${launch} launch, lower landing and footing hand-back`, 400);
    const ageResult = await waitServerTicks(bot, 40, { signal });
    assert.equal(ageResult, "moved", `Final landing confirmation ${ageResult}`);
    const result = observation.result();
    log("LAUNCH_RESULT " + JSON.stringify(result));
    assert.ok(result.impulses > 0 && result.descentSamples > 0, "launch packet and descending predictor must be exercised");
    assert.ok(!result.died && result.landed && result.fallHits === 0 && result.full === 1 && result.sources.length > 0 && result.removed.length === result.sources.length,
      "water placement, protected landing and bucket recovery required: " + JSON.stringify(result));
    await runtime.captureIncident();
    combatActive = false;
    const next = await controller.runEnd({ kind: "evade" }, signal);
    log("LAUNCH_FRESH_END " + JSON.stringify(next));
    assert.equal(next.outcome, "evaded", "a fresh End call must finish on the recovered footing");
    return { status: "succeeded", detail: JSON.stringify({ ...result, next }) };
  } catch (error) {
    try { log("LAUNCH_FAILURE " + JSON.stringify({ error: String(error), ...observation.result() })); }
    finally {
      try { await runtime.captureIncident(); }
      catch (captureError) { log("LAUNCH_CAPTURE_FAILED " + String(captureError)); }
      finally { throw error; }
    }
  } finally {
    combatActive = false;
  }
};
