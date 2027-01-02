// A walk whose only way on is a jump that could hurt: named first, taken once with the caller's consent (spec `2027-01-01-p5-routes`).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { LAVA_TOUCH_DAMAGE } from "../../survival/perception/burn.js";
import { type HeldScene, feetText, gapCorridor, heldBot, heldWalk, searchCount, stoppedResult } from "../../test-support/held-walk.js";
import type { Goal } from "../goals/goal.js";
import { exactBlockGoal } from "../goals/index.js";
import { installNativeDigClock } from "../mineflayer/native-dig-clock.js";
import { createMovements } from "../runtime.js";
import type { NavigationEvent } from "../telemetry/index.js";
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
    // No jump is a way on, so the one the walk left is still told, with the walk that would price it.
    assert.match(stoppedResult(result).reason, /\. One jump over a fall of 8 blocks \(landing 3 69 0\) was not taken; go_to 3 69 0 tells what it costs$/u);
    assert.equal(searchCount(events), 3);
  });

  test(`a walk with no hurtingDrop is told the jump was not taken (${rate} tps)`, async () => {
    const scene = pitAhead();
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const { result, events } = await heldWalk(f, scene.goal);
    assert.equal(stoppedResult(result).heldDrop, undefined);
    assert.match(stoppedResult(result).reason, /\. One jump over a fall of 8 blocks \(landing 3 69 0\) was not taken; go_to 3 69 0 tells what it costs$/u);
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

/** A 7-deep pit at x=6 (a miss costs 6), and a dry way round it two cells to the side. */
function gapWithWayRound(): HeldScene {
  const corridor = gapCorridor({ gaps: [6], depth: 7, end: 9 });
  const cells = { ...corridor.cells };
  for (const [x, z] of [[4, 1], [4, 2], [5, 2], [6, 2], [7, 2], [8, 2], [8, 1]]) {
    for (let y = 69; y <= 72; y++) delete cells[`${x},${y},${z}`];
    cells[`${x},68,${z}`] = "bedrock";
  }
  for (let x = 3; x <= 9; x++) for (let y = 68; y <= 72; y++) cells[`${x},${y},3`] = "bedrock";
  for (const x of [3, 9]) for (let y = 68; y <= 72; y++) cells[`${x},${y},2`] = "bedrock";
  return { ...corridor, cells };
}

/** `gapWithWayRound` with its run-up (x 0 to 5) of `floor`. */
function slipperyRunUp(floor: string): HeldScene {
  const scene = gapWithWayRound();
  const cells = { ...scene.cells };
  for (let x = 0; x <= 5; x++) cells[`${x},68,0`] = floor;
  return { ...scene, cells };
}

// The way x at which the health drops, in the run-up to the takeoff cell x 5: on ice the body slides far past where it brakes.
for (const rate of [20, 10]) {
  for (const floor of ["bedrock", "ice", "blue_ice"]) for (const dropAt of [4.2, 4.6, 5.0, 5.2]) {
    test(`a jump refused at takeoff on ${floor} never lets the body slide into the pit, health dropping at x ${dropAt} (${rate} tps)`, async () => {
      const scene = slipperyRunUp(floor);
      const f = heldBot(scene, rate, { health: 20, criticalHealth: 8 });
      using _timers = f.clock.install();
      let dropped = false;
      let lowest = 69;
      f.bot.on("physicsTick", () => {
        lowest = Math.min(lowest, f.bot.entity.position.y);
        if (!dropped && f.bot.entity.position.x > dropAt) { dropped = true; f.combat.setHealth(9); }
      });
      const { result } = await heldWalk(f, scene.goal);
      assert.ok(dropped);
      assert.equal(lowest, 69, `never in the pit: ${feetText(f)} ${JSON.stringify(result)}`);
      assert.equal(result.status, "completed", JSON.stringify(result));
    });
  }
}

/** Shut in a pocket whose only way out is straight down, into a corridor with that pit. */
function pocketOverJump(): HeldScene {
  const corridor = gapCorridor({ gaps: [5], depth: 7, end: 8 });
  const cells = { ...corridor.cells };
  // The corridor one level under the pocket is the scene moved down by two.
  const lowered: HeldScene["cells"] = {};
  for (const [key, cell] of Object.entries(cells)) {
    const [x, y, z] = key.split(",").map(Number);
    lowered[`${x},${y! - 2},${z}`] = cell;
  }
  for (let x = -1; x <= 9; x++) for (let y = 71; y <= 73; y++) for (const z of [-1, 0, 1]) lowered[`${x},${y},${z}`] = "bedrock";
  for (let x = -1; x <= 9; x++) for (const z of [-1, 1]) lowered[`${x},70,${z}`] = "bedrock";
  delete lowered["0,69,0"];
  delete lowered["0,70,0"];
  lowered["1,70,0"] = "bedrock";
  // Two blocks to dig: a dig down is refused by the run's own rule only where the block under the feet rests on another.
  lowered["0,68,0"] = "dirt";
  lowered["0,67,0"] = "dirt";
  lowered["1,69,0"] = "bedrock";
  return { ...corridor, cells: lowered, start: [0.5, 69, 0.5], goal: { x: 8, y: 67, z: 0 } };
}

const committedSteps = (events: readonly NavigationEvent[]) =>
  events.flatMap((event) => event.kind === "route_committed" ? event.plan.steps : []);
const failedSteps = (events: readonly NavigationEvent[]) => events.filter((event) => event.kind === "step_failed").length;

for (const rate of [20, 10]) {
  test(`health dropping in the run-up stops the body before the pit, and the next search takes the way round (${rate} tps)`, async () => {
    const scene = gapWithWayRound();
    const f = heldBot(scene, rate, { health: 20, criticalHealth: 8 });
    using _timers = f.clock.install();
    let dropped = false;
    let lowest = 69;
    f.bot.on("physicsTick", () => {
      lowest = Math.min(lowest, f.bot.entity.position.y);
      if (!dropped && f.bot.entity.position.x > 4.4) { dropped = true; f.combat.setHealth(9); }
    });
    const { result, events } = await heldWalk(f, scene.goal);
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.ok(dropped);
    assert.equal(failedSteps(events), 1);
    assert.equal(lowest, 69, "never jumped nor fell");
    assert.ok(committedSteps(events).some((step) => step.to.z === 2), "the way round");
  });

  test(`a jump refused at takeoff twice from one place is not kept as a failed move (${rate} tps)`, async () => {
    const scene = gapCorridor({ gaps: [6], depth: 7, end: 9 });
    const f = heldBot(scene, rate, { health: 20, criticalHealth: 8 });
    using _timers = f.clock.install();
    let dropped = false;
    let routes = 0;
    let refusals = 0;
    f.bot.on("physicsTick", () => {
      if (!dropped && f.bot.entity.position.x > 4.4) { dropped = true; f.combat.setHealth(9); }
    });
    const { result, events } = await heldWalk(f, scene.goal, {}, (event) => {
      // Healed after each refusal, hurt again as the second route is committed: the same jump is refused from the same cell.
      if (event.kind === "step_failed") f.combat.setHealth(++refusals === 1 ? 20 : 19);
      if (event.kind === "route_committed" && ++routes === 2) f.combat.setHealth(9);
    });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(failedSteps(events), 2);
  });

  test(`an escape, a fight and a run with relaxed rules hold no risk and take the jump a walk refuses (${rate} tps)`, async () => {
    const hurt = { health: 9, criticalHealth: 8 };
    const runs = [
      { who: "a walk", scene: pitAhead(), options: {} },
      { who: "an escape", scene: pitAhead(), options: { escape: true } },
      { who: "a fight", scene: pitAhead(), options: { darkCost: false } },
    ] as const;
    for (const { who, scene, options } of runs) {
      const f = heldBot(scene, rate, hurt);
      using _timers = f.clock.install();
      const { result, events } = await heldWalk(f, scene.goal, options);
      assert.equal(result.status, who === "a walk" ? "stopped" : "completed", `${who}: ${JSON.stringify(result)}`);
      assert.equal(committedSteps(events).filter((step) => step.risk).length, 0, who);
      assert.equal(failedSteps(events), 0, who);
    }
    const scene = pocketOverJump();
    const f = heldBot(scene, rate, hurt);
    using _timers = f.clock.install();
    installNativeDigClock(f.bot);
    const movements = Object.freeze({ ...createMovements(f.bot), allowDownward: false });
    const { result, events } = await heldWalk(f, scene.goal, { movements });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.ok(events.some((event) => event.kind === "escape_relaxed"), "the run set its own rules aside");
    assert.ok(committedSteps(events).some((step) => step.kind === "jump" || step.kind === "sprint_jump" || step.kind === "parkour"));
    assert.equal(committedSteps(events).filter((step) => step.risk).length, 0);
    assert.deepEqual(events.filter((event) => event.kind === "step_failed"), []);
  });

  test(`a cancel during a free risky jump lands it, holds nothing, and the next walk finishes (${rate} tps)`, async () => {
    const scene = pitAhead();
    const f = heldBot(scene, rate, { health: 20, criticalHealth: 8 });
    using _timers = f.clock.install();
    const stop = new AbortController();
    f.bot.on("physicsTick", () => { if (!f.bot.entity.onGround && f.bot.entity.position.x > 1) stop.abort("reflex"); });
    const first = await heldWalk(f, scene.goal, { stopSignal: stop.signal });
    assert.equal(stoppedResult(first.result).reason, "reflex", JSON.stringify(first.result));
    assert.ok(committedSteps(first.events).some((step) => step.risk), "the jump carried a risk");
    assert.ok(f.bot.entity.position.x > 3 && f.bot.entity.position.y === 69, feetText(f));
    assert.equal(f.bot.controlState.forward, false);
    const second = await heldWalk(f, scene.goal);
    assert.equal(second.result.status, "completed", JSON.stringify(second.result));
  });
}

/** The bot's movements; the first look at a cell past x = 10 takes all the time a search has. */
function slowPastTen(f: ReturnType<typeof heldBot>) {
  const own = createMovements(f.bot);
  const touchesLava: NonNullable<typeof own.touchesLava> = (x, y, z, view) => {
    if (x >= 10) f.clock.spend(2_100);
    return own.touchesLava!(x, y, z, view);
  };
  return Object.freeze({ ...own, touchesLava });
}

/** A jump of small damage with a dry way round it 30 blocks longer, and past it a deep pit with none: the first goal lies past that pit. */
function shortcutAndLongWayRound(): { scene: HeldScene; safeGoal: { x: number; y: number; z: number } } {
  const corridor = gapCorridor({ gaps: [6, 10], depth: 7, end: 12 });
  const cells = { ...corridor.cells };
  for (let y = 61; y <= 66; y++) cells[`6,${y},0`] = "bedrock";
  const path: [number, number][] = [];
  for (let z = 1; z <= 16; z++) path.push([4, z], [8, z]);
  for (let x = 5; x <= 7; x++) path.push([x, 16]);
  const open = new Set([...path.map(([x, z]) => `${x},${z}`), "4,0", "8,0"]);
  for (const [x, z] of path) {
    for (let y = 69; y <= 72; y++) delete cells[`${x},${y},${z}`];
    cells[`${x},68,${z}`] = "bedrock";
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      if (open.has(`${x + dx},${z + dz}`)) continue;
      for (let y = 68; y <= 72; y++) cells[`${x + dx},${y},${z + dz}`] = "bedrock";
    }
  }
  return { scene: { ...corridor, cells }, safeGoal: { x: 8, y: 69, z: 0 } };
}

for (const rate of [20, 10]) {
  for (const { when, gap } of [
    { when: "a search that runs out of time two cells past the pit", gap: 2 },
    { when: "a pit that is the first step", gap: 1 },
  ] as const) test(`${when}: the jump is named with its landing and the next step, nothing is walked (${rate} tps)`, async () => {
    const scene = gapCorridor({ gaps: [gap], depth: 7, end: 40 });
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const before = feetText(f);
    const { result, events } = await heldWalk(f, scene.goal, { movements: slowPastTen(f), hurtingDrop: {} });
    assert.deepEqual(named(result), JUMP, JSON.stringify(result));
    assert.equal(stoppedResult(result).heldDrop?.goFirst, true);
    assertLandsPast(result, gap);
    assert.equal(feetText(f), before);
    assert.ok(!events.some((event) => event.kind === "route_committed"), "the proof route is not walked");
    assert.equal(searchCount(events), 3);
    // The next action: the walk to the named landing, with the damage told, takes the jump.
    const taken = await heldWalk(f, stoppedResult(result).heldDrop!.landing, { movements: slowPastTen(f), hurtingDrop: { consent: consentFor(6) } });
    assert.equal(taken.result.status, "completed", JSON.stringify(taken.result));
  });

  test(`a body knocked up during the proof is still told the jump (${rate} tps)`, async () => {
    const scene = gapCorridor({ gaps: [8], depth: 7, end: 12 });
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    let searches = 0;
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: {} }, (event) => {
      if (event.kind === "search_started" && ++searches === 2) {
        f.bot.entity.position.y += 1.2;
        f.bot.entity.onGround = false;
      }
    });
    assert.equal(stoppedResult(result).heldDrop?.risk, "fall", JSON.stringify(result));
  });

  test(`a jump refused beside a drop that may be taken names its damage and no walk that would not price it (${rate} tps)`, async () => {
    const scene = gapCorridor({ gaps: [2], depth: 7, end: 5 });
    const f = heldBot(scene, rate, { health: 13, criticalHealth: 8 });
    using _timers = f.clock.install();
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: {} });
    assert.equal(stoppedResult(result).heldDrop?.takeable, true, JSON.stringify(result));
    assert.match(stoppedResult(result).reason, /\. One jump over a fall of 8 blocks \(landing 3 69 0\) was not taken \(about 6 health if missed\)$/u);
  });

  test(`a refused step down in a walk with no hurtingDrop is no jump (${rate} tps)`, async () => {
    const corridor = gapCorridor({ gaps: [], depth: 8, end: 5 });
    const cells = { ...corridor.cells };
    const top = (x: number) => (x <= 1 ? 68 : 68 - 2 * (x - 1));
    for (let x = 2; x <= 5; x++) for (let y = top(x) + 1; y <= 68; y++) cells[`${x},${y},0`] = "air";
    const f = heldBot({ ...corridor, cells }, rate, HURT);
    using _timers = f.clock.install();
    const { result } = await heldWalk(f, { x: 5, y: top(5) + 1, z: 0 });
    assert.match(stoppedResult(result).reason, /\. One step down of 2 blocks with a fall of 4 past it \(landing 2 67 0\) was not taken; go_to 2 67 0 tells what it costs$/u);
  });

  test(`a jump and then a certain drop: no route with no step is committed and the jump is named (${rate} tps)`, async () => {
    const corridor = gapCorridor({ gaps: [2], depth: 13, end: 9 });
    const cells = { ...corridor.cells };
    for (let x = 5; x <= 9; x++) for (let y = 64; y <= 68; y++) cells[`${x},${y},0`] = "air";
    const scene: HeldScene = { ...corridor, cells, goal: { x: 9, y: 64, z: 0 } };
    for (const sent of [undefined, 10, 12]) {
      const f = heldBot(scene, rate, { health: 20, criticalHealth: 8 });
      using _timers = f.clock.install();
      const consent = sent === undefined ? undefined : consentFor(sent);
      const { result, events } = await heldWalk(f, scene.goal, { hurtingDrop: { ...(consent && { consent }) } });
      assert.equal(events.filter((event) => event.kind === "route_committed" && event.plan.steps.length === 0).length, 0, `sent ${sent}`);
      const stopped = stoppedResult(result);
      assert.doesNotMatch(stopped.reason, /repeated_search|\|/u, `sent ${sent}`);
      // The drop into the pit may be taken and is named, so a walk to the landing would not price the jump: its damage is said here.
      assert.match(stopped.reason, /One jump over a fall of \d+ blocks \(landing \d+ 69 0\) was not taken \(about 12 health if missed\)/u, `sent ${sent}`);
      if (sent === 12) assert.equal(consent!.spent, false, "nothing was walked, so nothing was spent");
    }
  });

  test(`a jump hidden by a drop into a pit: once the consented drop led nowhere the walk to the landing is the next step, and it takes the jump (${rate} tps)`, async () => {
    const corridor = gapCorridor({ gaps: [2], depth: 13, end: 9 });
    const cells = { ...corridor.cells };
    for (let x = 5; x <= 9; x++) for (let y = 64; y <= 68; y++) cells[`${x},${y},0`] = "air";
    const scene: HeldScene = { ...corridor, cells, goal: { x: 9, y: 64, z: 0 } };
    const f = heldBot(scene, rate, { health: 20, criticalHealth: 8 });
    using _timers = f.clock.install();
    const first = await heldWalk(f, scene.goal, { hurtingDrop: { consent: consentFor(10) } });
    assert.equal(searchCount(first.events), 5);
    assert.match(stoppedResult(first.result).reason, /\. One jump over a fall of \d+ blocks \(landing 3 69 0\) was not taken \(about 12 health if missed\); to go by it, go_to 3 69 0$/u);
    // The same landing as evidence, for the caller that counts its failures.
    assert.deepEqual(stoppedResult(first.result).heldDrop?.goByLanding, { x: 3, y: 69, z: 0 });
    // A number below the drop's own: the drop was never tried, so its number is the one next step, not the landing.
    const short = await heldWalk(f, scene.goal, { hurtingDrop: { consent: consentFor(9) } });
    assert.match(stoppedResult(short.result).reason, /was not taken \(about 12 health if missed\)$/u);
    assert.equal(stoppedResult(short.result).heldDrop?.goByLanding, undefined);
    // The next action: the walk to the landing names the drop, the drop tried names the jump, and its number takes it.
    const landing = { x: 3, y: 69, z: 0 };
    const drop = await heldWalk(f, landing, { hurtingDrop: {} });
    assert.equal(stoppedResult(drop.result).heldDrop?.risk, undefined, JSON.stringify(drop.result));
    const jump = await heldWalk(f, landing, { hurtingDrop: { consent: consentFor(stoppedResult(drop.result).heldDrop!.damage) } });
    assert.deepEqual([stoppedResult(jump.result).heldDrop?.risk, stoppedResult(jump.result).heldDrop?.damage], ["fall", 12]);
    const taken = await heldWalk(f, landing, { hurtingDrop: { consent: consentFor(12) } });
    assert.equal(taken.result.status, "completed", JSON.stringify(taken.result));
  });

  test(`a step down two blocks is told as a step down, not a jump (${rate} tps)`, async () => {
    const corridor = gapCorridor({ gaps: [], depth: 8, end: 5 });
    const cells = { ...corridor.cells };
    const top = (x: number) => (x <= 1 ? 68 : 68 - 2 * (x - 1));
    for (let x = 2; x <= 5; x++) for (let y = top(x) + 1; y <= 68; y++) cells[`${x},${y},0`] = "air";
    const scene: HeldScene = { ...corridor, cells, goal: { x: 5, y: top(5) + 1, z: 0 } };
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    const { result } = await heldWalk(f, scene.goal, { hurtingDrop: {} });
    assert.equal(stoppedResult(result).heldDrop?.stepDown, 2, JSON.stringify(result));
  });

  test(`a goal that moves to a safe way during the proof walks the safe way (${rate} tps)`, async () => {
    const { scene, safeGoal } = shortcutAndLongWayRound();
    const f = heldBot(scene, rate, HURT);
    using _timers = f.clock.install();
    let moved = false;
    let searches = 0;
    const goal: Goal = { resolve: (observation) => exactBlockGoal(moved ? safeGoal : scene.goal).resolve(observation) };
    const { result, events } = await heldWalk(f, scene.goal, { goal, hurtingDrop: {} }, (event) => {
      // A walk that goes past five blocks is not held, so no look runs: the second search is the proof. The goal moves as it starts.
      if (event.kind === "search_started" && ++searches === 2) moved = true;
    });
    assert.ok(moved);
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(committedSteps(events).filter((step) => step.risk?.needsAccepted).length, 0, "no jump the body may not take");
  });
}
