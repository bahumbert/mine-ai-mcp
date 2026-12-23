// The routes a fight plans for itself: only a fight for the bot's life may come down on farmland.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime, type NavigationRuntime } from "../../../navigation/index.js";
import { createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { ProtectedAttackProgress } from "../../control/combat/attack-progress.js";
import { EndermanProgress } from "../../control/combat/enderman-progress.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { FoeMarks } from "../../state/foe-marks.js";
import { survivalResources } from "../../state/resources.js";
import { SurvivalPolicyState } from "../../state/survival-policy.js";
import { FootingRecovery } from "../footing.js";
import { FightMovement } from "./movement.js";
import { FightScene } from "./scene.js";
import { FightWeapons } from "./weapons.js";

/** A quarry that threatens: a zombie on sight, an enderman only once it has attacked. A hunted one does not. */
const CASES = [
  ["melee approach", "zombie", true], ["melee approach", "cow", false],
  ["obstructed bow step", "zombie", true], ["obstructed bow step", "cow", false],
  ["cover walk", "zombie", true], ["cover walk", "cow", false],
  ["roof search", "enderman", false], ["roof search", "enderman", true],
] as const;

/** The bow step also needs a shield and a shooter winding up, or no route is asked for. */
for (const [route, quarry, threatens] of CASES)
test(`the ${route} to a ${quarry}${threatens ? " that threatens may" : " that does not threaten may not"} land on farmland`, async () => {
  const bow = route === "obstructed bow step";
  const hunted = { name: quarry, position: new Vec3(8.5, 64, 0.5) };
  const fixture = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), position: new Vec3(0.5, 64, 0.5),
    ...(bow ? { slots: { 36: { name: "bow" }, 37: { name: "arrow", count: 4 }, 45: { name: "shield" } }, cells: { "3,65,0": "stone" },
      entities: { 7: hunted, 8: { name: "blaze", position: new Vec3(8.5, 64, 3.5) } } }
      : { slots: { 36: { name: "stone_sword" } }, entities: { 7: hunted } }) });
  const { bot, clock } = fixture;
  if (bow) Reflect.set(bot.entities[8]!.metadata, bot.registry.entitiesByName.blaze!.metadataKeys!.indexOf("flags"), 1);
  using _timers = clock.install();
  using _pace = serverTickPace(bot);
  await using runtime = createNavigationRuntime(bot);
  using perception = new CombatPerception(bot, new FoeMarks());
  using footingRecovery = new FootingRecovery(bot, runtime.world);
  const survival = survivalResources(), policy = new SurvivalPolicyState(bot);
  const target = bot.entities[7]!;
  using protectedProgress = new ProtectedAttackProgress(survival.budgets, target.id, 300);
  using endermanProgress = new EndermanProgress(survival.budgets, 300);
  const stop = new AbortController();
  const refusedLandings: number[] = [];
  const navigation: NavigationRuntime = { ...runtime, navigate: async ({ movements }) => {
    refusedLandings.push(movements.noLandingOn.size);
    return { status: "completed", elapsedMs: 0 };
  } };
  using scene = new FightScene({ bot, navigation, perception, footingRecovery, survival, policy, reportDecision: () => {} },
    { target, movement: "pursue", signal: stop.signal, ownerSignal: stop.signal, minimumHealth: 0 }, protectedProgress, endermanProgress);
  const weapons = new FightWeapons(scene, { recoverFooting: async () => {}, returnToCover: () => false });
  using _readiness = weapons.readiness;
  const locomotion = new FightMovement(scene, weapons);
  // The enderman's threat is an attack the perception has seen.
  if (quarry === "enderman" && threatens) perception.attackerIds.add(target.id);
  // With no permission to build and no roof here, the roof approach has to search for one.
  if (route === "roof search") await policy.edit({ operation: "set", expected_revision: policy.snapshot().revision,
    changes: { combat: { terrain: { place: false } } }, lifetime: { kind: "session" }, reason: "test" });
  const walk = {
    "melee approach": () => locomotion.approach(false, null),
    "obstructed bow step": () => locomotion.approachObstructedBow(),
    "cover walk": () => scene.position.move(new Vec3(3, 64, 0), stop.signal, locomotion.footing),
    "roof search": () => scene.position.approachRoof(() => ({ kind: "provoke", targetEye: target.position.offset(0, 2.55, 0), eyeHeight: 1.62 }),
      stop.signal, locomotion.footing, stop.signal),
  }[route];
  try {
    await clock.advance(8_000);
    if (bow) assert.equal(await clock.settle(weapons.guardIncoming(), 3_000), true);
    await clock.settle<unknown>(walk(), 2_000);
  } finally {
    weapons.itemUse.lowerShield();
    locomotion.footing.release();
  }
  assert.equal(refusedLandings.length, 1, "the fight asked for one route");
  assert.equal(refusedLandings[0] === 0, threatens, `${refusedLandings[0]} farmland states refuse a landing`);
});
