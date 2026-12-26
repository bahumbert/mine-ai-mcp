// The words a combat handoff ends with: a hunt that met no fight names the footing it lacks, a fought one the combat rule.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime, type NavigationRuntime } from "../../../navigation/index.js";
import { combatTestContext } from "../../../test-support/combat.js";
import { createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { FoeMarks } from "../../state/foe-marks.js";
import { secureCombatHandoff } from "./handoff.js";

const CONSTRAINED = "[COMBAT_CONSTRAINED] No permitted, unanswered handoff response remains.";
const footing = (words: string) => `The body did not end on safe footing: ${words}.`;
const BURNING_FLAG = 1; // entity shared flags bit 0, as `entities.js` reads them
const HUNGRY = 10; // under the regeneration hunger with no food carried: no hide, so a withdrawal is the only response

type Scene = ReturnType<typeof handoffScene>;
interface Place {
  readonly ticksPerSecond: number;
  readonly cells?: Record<string, string>;
  readonly position?: Vec3;
  readonly body?: { readonly onGround?: boolean; readonly isInWater?: boolean; readonly isInLava?: boolean; readonly burning?: boolean };
  readonly slots?: Record<number, { name: string }>;
}

/**
 * A handoff on the shared fake: the bot hungry, on the body asked, no hostile unless the test spawns one. A withdrawal
 * ends as `route` says (by default at once, as a route with nothing to flee does).
 */
function handoffScene(place: Place) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }),
    server: { ticksPerSecond: place.ticksPerSecond, startAge: 1_000 }, groundY: 63, food: HUNGRY,
    position: place.position ?? new Vec3(0.5, 64, 0.5), ...(place.cells && { cells: place.cells }),
    ...(place.slots && { slots: place.slots }) });
  const { bot } = harness;
  const { burning, ...body } = place.body ?? {};
  Object.assign(bot.entity, body);
  if (burning) Reflect.set(bot.entity.metadata, 0, BURNING_FLAG);
  const installed = harness.clock.install();
  const perception = new CombatPerception(bot, new FoeMarks());
  const runtime = createNavigationRuntime(bot);
  const context = { ...combatTestContext(bot), perception, attackerIds: perception.attackerIds };
  const routes: number[] = [];
  let route: NavigationRuntime["navigate"] = async () => ({ status: "completed", elapsedMs: 0 });
  const navigation: NavigationRuntime = { ...runtime, navigate: (request) => { routes.push(harness.clock.now()); return route(request); } };
  return {
    ...harness, context, routes,
    onRoute(next: NavigationRuntime["navigate"]) { route = next; },
    handOff: () => secureCombatHandoff(bot, navigation, context, new AbortController().signal, () => {}),
    async [Symbol.asyncDispose]() {
      await harness.clock.settle(runtime.close(), 1_000);
      perception[Symbol.dispose]();
      installed[Symbol.dispose]();
    },
  };
}

async function reasonOf(scene: Scene): Promise<string> {
  // Past the hide's `recovery_timeout_ms` (90 s), the longest response a scene here runs.
  const result = await scene.clock.settle(scene.handOff(), 120_000);
  assert.equal(result.kind, "unsafe", JSON.stringify(result));
  return result.kind === "unsafe" ? result.reason : "";
}

// Each row is the first true footing word; adjacent rows pin the order (which reads no clock: one rate).
const WATER_COLUMN = { "0,64,0": "water", "0,65,0": "water" };
const BOTH_RATES = [20, 10];
const FOOTINGS: ReadonlyArray<readonly [string, string, readonly number[], Omit<Place, "ticksPerSecond">]> = [
  ["lava before fire", "in lava", [20], { body: { onGround: false, isInLava: true, burning: true } }],
  ["fire before water", "on fire", [20], { cells: WATER_COLUMN, body: { onGround: false, isInWater: true, burning: true } }],
  ["feet in water, before the air", "in water", BOTH_RATES, { cells: WATER_COLUMN, body: { onGround: false, isInWater: true } }],
  ["only the head in water", "in water", [20], { cells: { "0,65,0": "water" }, body: { onGround: false } }],
  ["in the air", "in the air", BOTH_RATES, { position: new Vec3(0.5, 70, 0.5), body: { onGround: false } }],
  ["hanging on a vine", "on a vine or ladder", BOTH_RATES, { cells: { "0,64,0": "vine" }, body: { onGround: false } }],
  ["hanging on a ladder", "on a vine or ladder", [20], { cells: { "0,64,0": "ladder" }, body: { onGround: false } }],
  ["standing on magma", "on unsafe ground", [20], { cells: { "0,63,0": "magma_block" } }],
];

for (const [name, words, rates, place] of FOOTINGS) for (const ticksPerSecond of rates)
  test(`a handoff with no fight names the footing, ${name} (${ticksPerSecond} tps)`, async () => {
    await using scene = handoffScene({ ticksPerSecond, ...place });
    assert.equal(await reasonOf(scene), footing(words));
    assert.equal(scene.routes.length, 1, "the withdrawal runs as today");
    assert.ok(scene.context.survival.answered.snapshot().every((entry) => entry.failure.kind !== "escape_failed"),
      "a separated withdrawal answers nothing");
  });

for (const ticksPerSecond of [20, 10]) test(`a safe body with no contact hands off clear (${ticksPerSecond} tps)`, async () => {
  await using scene = handoffScene({ ticksPerSecond });
  const result = await scene.clock.settle(scene.handOff(), 1_000);
  assert.equal(result.kind === "safe" && result.basis, "clear", JSON.stringify(result));
  assert.equal(scene.routes.length, 0);
});

const SWIMMING: Omit<Place, "ticksPerSecond"> = { cells: WATER_COLUMN, body: { onGround: false, isInWater: true } };

const ARROW = { id: 62, name: "arrow", position: new Vec3(4.5, 65.2, 0.5), velocity: new Vec3(-1.5, 0, 0) };
const changePolicy = (scene: Scene, over: Partial<Scene["context"]["policy"]>) =>
  Object.assign(scene.context, { policy: { ...scene.context.policy, ...over } });
const COMPLETED = { status: "completed", elapsedMs: 0 } as const;

/** A zombie that joins the withdrawal at `x` and dies inside it, gone before the next pass. */
const zombieInFlight = (x: number) => (scene: Scene) => scene.onRoute(async () => {
  const zombie = scene.entities.spawn({ id: 61, name: "zombie", position: new Vec3(x, 64, 0.5) });
  await scene.clock.sleep(1_000);
  scene.combat.kill(zombie.id);
  await scene.clock.sleep(2_000); // past the death animation
  return COMPLETED;
});

// Each sign of a fight, met where only one reading of it sees it.
const FIGHTS: ReadonlyArray<readonly [string, (scene: Scene) => void, string]> = [
  ["a contact out of reach met only inside the withdrawal", zombieInFlight(10.5), `Withdrawal: separated. ${CONSTRAINED}`],
  ["a mob the withdrawal hit", zombieInFlight(2.5), `Withdrawal: separated. ${CONSTRAINED}`],
  ["a shot guarded inside the withdrawal", (scene) => {
    let shot = false;
    scene.onRoute(async () => {
      if (!shot) {
        shot = true;
        scene.entities.spawn(ARROW);
        scene.clock.after(500, () => scene.entities.remove(ARROW.id));
      }
      return COMPLETED;
    });
  }, `Withdrawal: separated. ${CONSTRAINED}`],
  ...(["fireball", "arrow"] as const).map((incoming) => [`an incoming ${incoming} gone by the next pass`, (scene: Scene) => {
    // No melee: a fireball is not deflected, so only the first pass's read of it says a fight was met.
    changePolicy(scene, { melee: false, shield: false });
    const shot = incoming === "fireball"
      ? scene.combat.launchFireball(new Vec3(4.5, 65, 0.5), new Vec3(-0.2, 0, 0)) : scene.entities.spawn(ARROW);
    scene.onRoute(async () => {
      scene.entities.remove(shot.id);
      return COMPLETED;
    });
  }, `Withdrawal: separated. ${CONSTRAINED}`] as const),
  ["a contact with no response left", (scene) => {
    changePolicy(scene, { retreat: false });
    scene.entities.spawn({ id: 61, name: "zombie", position: new Vec3(10.5, 64, 0.5) });
  }, CONSTRAINED],
];

for (const ticksPerSecond of [20, 10]) for (const [name, arrange, reason] of FIGHTS)
  test(`${name} keeps the combat rule (${ticksPerSecond} tps)`, async () => {
    await using scene = handoffScene({ ticksPerSecond, ...SWIMMING,
      // A shield in the off hand, so a withdrawal can guard a shot.
      slots: { 45: { name: "shield" } } });
    arrange(scene);
    assert.equal(await reasonOf(scene), reason);
  });

for (const ticksPerSecond of [20, 10]) test(`a hide that ran keeps the combat rule (${ticksPerSecond} tps)`, async () => {
  await using scene = handoffScene({ ticksPerSecond, position: new Vec3(0.5, 70, 0.5), body: { onGround: false } });
  scene.bot.food = 20;
  const reason = await reasonOf(scene);
  assert.match(reason, /^Withdrawal: separated\. Shelter: .+\[COMBAT_CONSTRAINED\] No permitted, unanswered handoff response remains\.$/u);
});

// The withdrawal's budget is 300 server ticks; a stopped server ends on the wall backstop, three times its 15 s.
for (const [rate, ticksPerSecond, ticks, ms] of [["20 tps", 20, 300, 15_000], ["10 tps", 10, 300, 30_000], ["stopped", 20, 0, 45_000]] as const)
  test(`a withdrawal that times out in water keeps the combat rule (${rate})`, async () => {
    await using scene = handoffScene({ ticksPerSecond, ...SWIMMING });
    if (rate === "stopped") scene.server.stop();
    const age = scene.server.gameTime, started = scene.clock.now();
    let ended: { ticks: number; ms: number } | null = null;
    scene.onRoute(async ({ stopSignal }) => {
      await new Promise<void>((resolve) => stopSignal!.addEventListener("abort", () => resolve(), { once: true }));
      ended = { ticks: scene.server.gameTime - age, ms: scene.clock.now() - started };
      return { status: "stopped", reason: "navigation timeout", elapsedMs: ms };
    });
    const reason = await reasonOf(scene);
    assert.match(reason, /^Withdrawal: Emergency evade stopped without settled safe separation: navigation timeout.*\[COMBAT_CONSTRAINED\] No permitted, unanswered handoff response remains\.$/u);
    assert.deepEqual(ended, { ticks, ms });
  });
