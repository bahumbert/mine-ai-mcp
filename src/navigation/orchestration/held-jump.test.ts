// A walk whose only way on is a jump that could hurt: named first, taken once with the caller's consent (spec `2027-01-01-p5-routes`).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { LAVA_TOUCH_DAMAGE } from "../../survival/perception/burn.js";
import { type HeldScene, feetText, gapCorridor, heldBot, heldWalk, searchCount, stoppedResult } from "../../test-support/held-walk.js";
import type { DropConsent } from "./hurting-drop.js";

const HURT = { health: 3, criticalHealth: 8 };
const consentFor = (damage: number): DropConsent => ({ damage, spent: false });
/** One 7-deep pit two cells ahead: a miss costs 6, and the pit floor is a fall of 8 from the top of the jump. */
const pitAhead = () => gapCorridor({ gaps: [2], depth: 7, end: 5 });
/** Two such pits, a three-cell floor between them. */
const twoPits = () => gapCorridor({ gaps: [2, 5], depth: 7, end: 7 });
const JUMP = { risk: "fall", blocks: 8, damage: 6, takeable: true, health: 3, criticalHealth: 8 };

/** The parts of a held answer a test compares. */
function named(result: Parameters<typeof stoppedResult>[0]) {
  const held = stoppedResult(result).heldDrop;
  return held && { risk: held.risk, blocks: held.blocks, damage: held.damage, takeable: held.takeable, health: held.health, criticalHealth: held.criticalHealth };
}

/** The route's jump lands beyond the pit at `gap`: which far cell it picks is the planner's. */
function assertLandsPast(result: Parameters<typeof stoppedResult>[0], gap: number): void {
  const landing = stoppedResult(result).heldDrop?.landing;
  assert.ok(landing && landing.x > gap && landing.y === 69, JSON.stringify(result));
}

/** Six down from a perch onto a long floor cut by a 12-deep pit (a miss costs 11), with the goal walled off at its end. */
function perchOverJump(): HeldScene {
  const scene = gapCorridor({ gaps: [3], depth: 12, end: 12, sealed: 11 });
  const cells = { ...scene.cells };
  for (let x = -1; x <= 13; x++) for (let y = 73; y <= 78; y++) for (const z of [-1, 1]) cells[`${x},${y},${z}`] = "bedrock";
  for (let y = 73; y <= 78; y++) cells[`-1,${y},0`] = "bedrock";
  cells["0,74,0"] = "bedrock";
  return { ...scene, cells, start: [0.5, 75, 0.5] };
}

const namedRows: readonly { readonly when: string; readonly consented?: number; readonly serverStopped?: true }[] = [
  { when: "with no consent" },
  { when: "with a consent below its damage", consented: 5 },
  { when: "with the server stopped", serverStopped: true },
];

for (const rate of [20, 10]) {
  for (const row of namedRows) test(`the jump is named and nothing is walked ${row.when} (${rate} tps)`, async () => {
    const scene = pitAhead();
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    if (row.serverStopped) f.server.stop();
    const before = feetText(f);
    const consent = row.consented === undefined ? undefined : consentFor(row.consented);
    const { result, events } = await heldWalk(f, scene.goal, { hurtingDrop: { ...(consent && { consent }) }, timeoutMs: 30_000 });
    assert.deepEqual(named(result), JUMP);
    assertLandsPast(result, 2);
    assert.equal(stoppedResult(result).held, true);
    assert.equal(feetText(f), before);
    assert.equal(consent?.spent ?? false, false);
    assert.equal(consent?.tookRisk, undefined);
    assert.ok(!events.some((event) => event.kind === "route_committed"), "the proof route is not walked");
    assert.equal(searchCount(events), 3, "the walk's search, the look or the consented drop's, then the proof of the jump");
    assert.doesNotMatch(stoppedResult(result).reason, /was not taken/u);
  });

  test(`consent for the named damage takes the jump and spends itself (${rate} tps)`, async () => {
    const scene = pitAhead();
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const consent = consentFor(6);
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: { consent } });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(Math.floor(f.bot.entity.position.x), 5);
    assert.equal(consent.spent, true);
    assert.equal(consent.tookRisk, true);
  });

  test(`one consent jumps once: the next gap is named, and the same call does not jump it (${rate} tps)`, async () => {
    const scene = twoPits();
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const consent = consentFor(6);
    const first = await heldWalk(f, scene.goal, { hurtingDrop: { consent } });
    assert.deepEqual(named(first.result), JUMP);
    assertLandsPast(first.result, 5);
    assert.ok(f.bot.entity.position.x > 3 && f.bot.entity.position.x < 5, feetText(f));
    assert.equal(consent.spent, true);
    const between = feetText(f);
    const second = await heldWalk(f, scene.goal, { hurtingDrop: { consent } });
    assert.deepEqual(named(second.result), JUMP);
    assert.equal(feetText(f), between);
  });

  test(`cancelled between takeoff and landing: the consent is spent, and the resumed call does not jump again (${rate} tps)`, async () => {
    const scene = twoPits();
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const consent = consentFor(6);
    const stop = new AbortController();
    f.bot.on("physicsTick", () => { if (!f.bot.entity.onGround && f.bot.entity.position.x > 1) stop.abort("reflex"); });
    const first = await heldWalk(f, scene.goal, { hurtingDrop: { consent }, stopSignal: stop.signal });
    assert.equal(stoppedResult(first.result).reason, "reflex", JSON.stringify(first.result));
    assert.equal(consent.spent, true);
    assert.equal(consent.tookRisk, true);
    const between = () => f.bot.entity.position.y === 69 && f.bot.entity.position.x > 3 && f.bot.entity.position.x < 5;
    assert.ok(between(), `landed between the pits: ${feetText(f)}`);
    const landed = feetText(f);
    const second = await heldWalk(f, scene.goal, { hurtingDrop: { consent } });
    assert.equal(second.result.status, "stopped", JSON.stringify(second.result));
    assert.equal(feetText(f), landed, "the second pit is not jumped");
  });

  test(`a jump beside which the goal stays shut offers nothing (${rate} tps)`, async () => {
    const scene = gapCorridor({ gaps: [2], depth: 7, end: 6, sealed: 4 });
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const { result, events } = await heldWalk(f, scene.goal, { hurtingDrop: {} });
    // The pit below is still named as a drop that may not be taken, as before.
    assert.equal(stoppedResult(result).heldDrop?.risk, undefined, JSON.stringify(result));
    assert.match(stoppedResult(result).reason, /no path found/u);
    assert.doesNotMatch(stoppedResult(result).reason, /was not taken/u);
    assert.equal(searchCount(events), 3);
  });

  test(`a walk with no hurtingDrop is told the jump was not taken (${rate} tps)`, async () => {
    const scene = pitAhead();
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const { result, events } = await heldWalk(f, scene.goal);
    assert.equal(stoppedResult(result).heldDrop, undefined);
    assert.match(stoppedResult(result).reason, /\. One jump over a fall of 8 blocks \(landing 3 69 0\) was not taken$/u);
    assert.equal(searchCount(events), 1);
  });

  test(`a jump over lava is named as lava and taken with its number (${rate} tps)`, async () => {
    const scene = gapCorridor({ gaps: [2], depth: 7, end: 5, floor: { name: "lava", properties: { level: 0 } } });
    const damage = Math.ceil(LAVA_TOUCH_DAMAGE);
    const told = heldBot(scene, rate, HURT);
    {
      using _timers = told.clock.install();
      const { result } = await heldWalk(told, scene.goal, { hurtingDrop: {} });
      assert.deepEqual([stoppedResult(result).heldDrop?.risk, stoppedResult(result).heldDrop?.damage], ["lava", damage]);
    }
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: { consent: consentFor(damage) } });
    assert.equal(result.status, "completed", JSON.stringify(result));
  });

  test(`a drop that may be taken is named before a held jump (${rate} tps)`, async () => {
    // 13 deep: a miss costs 12, the whole margin of a full body over line 8; stepping off costs 10, which it may take.
    const scene = gapCorridor({ gaps: [2], depth: 13, end: 5 });
    const f = heldBot(scene, rate, { health: 20, criticalHealth: 8 });
    using _timers = f.clock.install();
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: {} });
    assert.deepEqual(named(result), { risk: undefined, blocks: 13, damage: 10, takeable: true, health: 20, criticalHealth: 8 });
  });

  test(`a jump named far from the start is a walk that is not held (${rate} tps)`, async () => {
    const scene = gapCorridor({ gaps: [8], depth: 7, end: 11 });
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: {} });
    assert.equal(stoppedResult(result).heldDrop?.risk, "fall", JSON.stringify(result));
    assert.equal(stoppedResult(result).held, undefined);
  });

  test(`a shallow hole behind the start does not hide the deep pit that is the only way (${rate} tps)`, async () => {
    const corridor = gapCorridor({ gaps: [1, 4], depth: 7, end: 7 });
    // The hole at x=1 is two deep (a miss costs 1) and leads nowhere; the pit ahead is seven deep (a miss costs 6).
    const cells = { ...corridor.cells };
    for (let y = 61; y <= 66; y++) cells[`1,${y},0`] = "bedrock";
    const scene: HeldScene = { ...corridor, cells, start: [2.5, 69, 0.5] };
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: {} });
    assert.deepEqual(named(result), JUMP);
    assertLandsPast(result, 4);
  });

  test(`a pit drop beside the only jump does not hide it once the consented drop is refused (${rate} tps)`, async () => {
    const corridor = gapCorridor({ gaps: [1, 4], depth: 15, end: 7 });
    const cells = { ...corridor.cells };
    // The hole behind the start is six deep and closed: a drop of damage 3 that leads nowhere.
    for (let y = 54; y <= 62; y++) cells[`1,${y},0`] = "bedrock";
    const scene: HeldScene = { ...corridor, cells, start: [2.5, 69, 0.5] };
    const f = heldBot(scene, rate, { health: 20, criticalHealth: 8 });
    using _timers = f.clock.install();
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: { consent: consentFor(3) } });
    assert.equal(stoppedResult(result).heldDrop?.risk, "fall", JSON.stringify(result));
  });

  test(`of two pits on the only way, the worse one is told (${rate} tps)`, async () => {
    const corridor = gapCorridor({ gaps: [2, 5], depth: 7, end: 7 });
    const cells = { ...corridor.cells };
    for (let y = 61; y <= 66; y++) cells[`2,${y},0`] = "bedrock";
    const scene: HeldScene = { ...corridor, cells };
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: {} });
    assert.deepEqual(named(result), JUMP);
    assertLandsPast(result, 5);
  });

  test(`a drop is not taken when the body it leaves would be refused the jump below (${rate} tps)`, async () => {
    // The drop leaves 9 over the line and the jump below costs 11: free for the body before the drop, refused after it.
    const scene = perchOverJump();
    const f = heldBot(scene, rate, { health: 20, criticalHealth: 8 });
    using _timers = f.clock.install();
    const consent = consentFor(3);
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: { consent } });
    assert.deepEqual([stoppedResult(result).heldDrop?.blocks, stoppedResult(result).heldDrop?.risk], [6, undefined], JSON.stringify(result));
    assert.deepEqual(f.bot.entity.position, new Vec3(0.5, 75, 0.5));
    assert.equal(consent.spent, false);
  });
}
