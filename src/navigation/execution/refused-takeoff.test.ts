// A risk weighed again at takeoff: what refuses it, and what the body and the route do then.
import assert from "node:assert/strict";
import test from "node:test";
import { hurtingExecutor } from "../../test-support/hurting-executor.js";
import { movementStep } from "../../test-support/navigation.js";
import type { PlannedStep, StepRisk } from "../movements/movement.js";
import { decideRefusedTakeoff } from "./refused-takeoff.js";

/** A drop the plan prices as a possible miss (`risk`), with no hurting consent of its own: the body's health alone admits it or not. */
const riskDrop = (risk: StepRisk) => ({ ...movementStep("drop", { x: 0, y: 63, z: 0 }, { x: 1, y: 57, z: 0 }), risk });
const FALL: StepRisk = { kind: "fall", blocks: 6, damage: 3 };
const walkToTakeoff = () => movementStep("walk", { x: -1, y: 63, z: 0 }, { x: 0, y: 63, z: 0 }, { id: "run-up", expectedTicks: 4 });

/** Sprint to the takeoff cell (x 0), then a 3-block jump whose miss costs 3. */
const sprintIntoJump = (): PlannedStep[] => [
  ...[-4, -3, -2, -1].map(x => movementStep("sprint", { x, y: 63, z: 0 }, { x: x + 1, y: 63, z: 0 }, { id: `sprint-${x}`, expectedTicks: 8 })),
  { ...movementStep("jump", { x: 0, y: 63, z: 0 }, { x: 3, y: 63, z: 0 }, { id: "jump", expectedTicks: 20 }), risk: FALL },
];

/** The run-up from x -3.5, with the health dropping in the middle of the sprint of its last step. */
function sprintingExecutor(rate: number) {
  const f = hurtingExecutor(rate);
  f.bot.entity.position.x = -3.5;
  let droppedAt: number | undefined;
  const drop = () => {
    if (droppedAt !== undefined || f.bot.entity.position.x <= -0.7) return;
    droppedAt = f.bot.entity.position.x;
    f.setLive({ health: 9 }); // margin 1: the 3-damage miss is refused
    f.bot.off("physicsTick", drop);
  };
  f.bot.on("physicsTick", drop);
  return { ...f, droppedAt: () => droppedAt };
}

/** A body in the takeoff cell, drifting forward too slowly to leave it on the ground. */
const DRIFTING = { position: { x: 0.4, y: 63, z: 0.5 }, velocity: { x: 0.1, y: 0, z: 0 }, onGround: true,
  isInWater: false, climbing: false, yaw: -Math.PI / 2 };

test("a body in the air at a refused takeoff is braked, not released to drift off the cell", () => {
  const air = { ...DRIFTING, position: { x: 0.4, y: 63.4, z: 0.5 }, velocity: { x: 0.1, y: -0.08, z: 0 }, onGround: false };
  const decided = decideRefusedTakeoff(sprintIntoJump()[4]!, air);
  assert.ok(decided.kind === "stays" && decided.brake);
});

test("a brake that never comes to rest ends at its tick bound", () => {
  const decided = decideRefusedTakeoff(sprintIntoJump()[4]!, DRIFTING);
  assert.ok(decided.kind === "stays" && decided.brake);
  const kinds = Array.from({ length: 20 }, () => decided.brake!.advance(DRIFTING).kind);
  assert.deepEqual([kinds[18], kinds[19]], ["running", "arrived"]);
});

test("a risk is weighed against the health the body has at takeoff", async () => {
  // The line is 8. `accepted` is what the unspent consent takes.
  const rows: readonly { when: string; health: number; risk: StepRisk; accepted?: number; refused: boolean }[] = [
    { when: "a fall of 3 one over the line", health: 9, risk: FALL, refused: true },
    { when: "a consent below the fall", health: 9, risk: { ...FALL, needsAccepted: true }, accepted: 2, refused: true },
    { when: "a consent for the fall", health: 9, risk: { ...FALL, needsAccepted: true }, accepted: 3, refused: false },
    { when: "an unspent consent and a step that never needed it", health: 9, risk: FALL, accepted: 3, refused: true },
    { when: "lava with margin, a deeper fall beside it", health: 12, risk: { kind: "lava", blocks: 6, damage: 19, fall: 5 }, refused: true },
    { when: "lava with margin, a free fall beside it", health: 12, risk: { kind: "lava", blocks: 6, damage: 19, fall: 3 }, refused: false },
    { when: "lava with margin alone", health: 12, risk: { kind: "lava", blocks: 6, damage: 19 }, refused: false },
  ];
  for (const { when, health, risk, accepted = 0, refused } of rows) for (const rate of [20, 10]) {
    const f = hurtingExecutor(rate);
    using _timers = f.clock.install();
    f.setLive({ health });
    const run = f.start([riskDrop(risk)], undefined, { riskAccepted: () => accepted });
    const result = await f.clock.settle(run.pending, 10_000);
    assert.equal(result.kind, refused ? "failed" : "exhausted", `${when}, rate ${rate}`);
    if (result.kind === "failed") {
      assert.equal(result.failure.kind, "precondition_changed");
      assert.equal(result.failure.observation, "This jump is no longer admitted at this health; replan.");
      assert.equal(f.bot.entity.position.y, 63);
    }
    await f.clock.advance(21_000);
    assert.equal(f.added("physicsTick"), 0);
    assert.equal(f.actuator.ownedControlCount, 0);
    assert.equal(f.clock.pendingGlobalTimers(), 0);
    f.world.close();
  }
});

test("a run-up into a risky jump the health admits keeps its speed and completes the jump", async () => {
  for (const rate of [20, 10]) {
    const f = hurtingExecutor(rate);
    using _timers = f.clock.install();
    f.bot.entity.position.x = -0.5;
    let speed: number | undefined;
    const stepCompleted = (step: PlannedStep) => { if (step.id === "run-up") speed = f.bot.entity.velocity.x; return "continue" as const; };
    const run = f.start([walkToTakeoff(), riskDrop(FALL)], undefined, { stepCompleted });
    const result = await f.clock.settle(run.pending, 10_000);
    assert.equal(result.kind, "exhausted", `rate ${rate}`);
    assert.ok(speed! > 0.03, `the run-up is not stopped before the jump, vx ${speed}`);
    assert.equal(f.bot.entity.position.y, 57);
    await f.clock.advance(21_000);
    assert.equal(f.added("physicsTick"), 0);
    f.world.close();
  }
});

test("a sprinted step up into a refused jump ends at rest and never passes the takeoff cell", async () => {
  for (const rate of [20, 10]) {
    // Stairs: a run-up on 62, a tread up at x 0, then a gap before the floor at x 3.
    const f = hurtingExecutor(rate, { "0,63,0": "stone", "3,63,0": "stone", "4,63,0": "stone" });
    using _timers = f.clock.install();
    f.bot.entity.position.x = -3.5;
    f.setLive({ health: 9 });
    const steps = [
      ...[-4, -3, -2].map(x => movementStep("sprint", { x, y: 63, z: 0 }, { x: x + 1, y: 63, z: 0 }, { id: `sprint-${x}`, expectedTicks: 8 })),
      movementStep("step_up", { x: -1, y: 63, z: 0 }, { x: 0, y: 64, z: 0 }, { id: "up", expectedTicks: 10 }),
      { ...movementStep("jump", { x: 0, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }, { id: "jump", expectedTicks: 20 }), risk: FALL },
    ];
    let farthest = -10;
    f.bot.on("physicsTick", () => { farthest = Math.max(farthest, f.bot.entity.position.x); });
    let speedUp: number | undefined;
    const stepCompleted = (step: PlannedStep) => { if (step.id === "up") speedUp = f.bot.entity.velocity.x; return "continue" as const; };
    const result = await f.clock.settle(f.start(steps, undefined, { allowSprinting: true, stepCompleted }).pending, 10_000);
    assert.equal(result.kind, "failed", `rate ${rate}`);
    await f.clock.advance(2_000);
    assert.ok(Math.abs(speedUp!) < 0.03, `the step up ends at rest, vx ${speedUp}`);
    assert.ok(farthest < 1, `never past the takeoff cell, farthest x ${farthest}`);
    assert.equal(f.bot.entity.position.y, 64);
    f.world.close();
  }
});

test("health dropping mid-sprint brakes the body on the takeoff cell before the refused jump ends the step", async () => {
  for (const rate of [20, 10]) {
    const f = sprintingExecutor(rate);
    using _timers = f.clock.install();
    const run = f.start(sprintIntoJump());
    let speed: number | undefined;
    const pending = run.pending.then(result => { speed = f.bot.entity.velocity.x; return result; });
    const result = await f.clock.settle(pending, 10_000);
    assert.ok(f.droppedAt() !== undefined && f.droppedAt()! < 0, `dropped during the sprint, at ${f.droppedAt()}`);
    assert.equal(result.kind, "failed", `rate ${rate}`);
    if (result.kind === "failed") assert.equal(result.failure.kind, "precondition_changed");
    assert.ok(Math.abs(speed!) < 0.03, `braked when the step ends, vx ${speed}`);
    await f.clock.advance(2_000);
    assert.equal(Math.floor(f.bot.entity.position.x), 0, `on the takeoff cell, x ${f.bot.entity.position.x}`);
    assert.equal(f.bot.entity.position.y, 63);
    assert.equal(f.added("physicsTick"), 0);
    assert.equal(f.actuator.ownedControlCount, 0);
    assert.equal(f.clock.pendingGlobalTimers(), 0);
    f.world.close();
  }
});

test("a body too fast to stop on the takeoff cell goes on and jumps, though its health refuses the jump by then", async () => {
  for (const rate of [20, 10]) {
    const f = hurtingExecutor(rate);
    using _timers = f.clock.install();
    f.bot.entity.position.x = -3.5;
    // The look at the jump is held while the sprint's keys stay down, until the body is too far into the cell to stop.
    const look = f.port.lookAt;
    f.port.lookAt = async (target, force) => {
      if (target.x < 3) return look(target, force);
      f.setLive({ health: 9 });
      await new Promise<void>(resolve => {
        const held = () => { if (f.bot.entity.position.x > 0.6) { f.bot.off("physicsTick", held); resolve(); } };
        f.bot.on("physicsTick", held);
      });
      return look(target, force);
    };
    let took = 0;
    const plan = sprintIntoJump();
    plan[4] = { ...plan[4]!, risk: { ...FALL, needsAccepted: true } };
    const result = await f.clock.settle(f.start(plan, undefined, { riskTaken: () => { took += 1; } }).pending, 10_000);
    assert.equal(result.kind, "exhausted", `rate ${rate}: ${JSON.stringify(result)} at ${f.bot.entity.position.x}`);
    assert.equal(Math.floor(f.bot.entity.position.x), 3);
    assert.equal(f.bot.entity.position.y, 63);
    assert.ok(took > 0);
    f.world.close();
  }
});

test("a body short of the takeoff cell with no speed to reach it fails the refused jump where it stands", async () => {
  for (const rate of [20, 10]) {
    const f = hurtingExecutor(rate);
    using _timers = f.clock.install();
    f.bot.entity.position.x = -0.4;
    f.setLive({ health: 9 });
    const result = await f.clock.settle(f.start([sprintIntoJump()[4]!]).pending, 10_000);
    assert.equal(result.kind, "failed", `rate ${rate}`);
    await f.clock.advance(2_000);
    assert.ok(Math.abs(f.bot.entity.position.x + 0.4) < 1e-6, `x ${f.bot.entity.position.x}`);
    assert.equal(f.actuator.ownedControlCount, 0);
    f.world.close();
  }
});

test("a cancel while the body brakes for a refused jump ends cancelled with nothing held", async () => {
  for (const rate of [20, 10]) {
    const f = sprintingExecutor(rate);
    using _timers = f.clock.install();
    let braking = false;
    const watchBrake = () => {
      if (!braking && f.bot.getControlState("sneak")) { braking = true; f.control.abort("cancel while braking"); }
    };
    f.bot.on("physicsTick", watchBrake);
    const result = await f.clock.settle(f.start(sprintIntoJump()).pending, 10_000);
    assert.equal(braking, true);
    assert.equal(result.kind, "cancelled", `rate ${rate}`);
    f.bot.off("physicsTick", watchBrake);
    await f.clock.advance(21_000);
    assert.equal(Math.floor(f.bot.entity.position.x), 0);
    assert.equal(f.bot.entity.position.y, 63);
    assert.equal(f.added("physicsTick"), 0);
    assert.equal(f.actuator.ownedControlCount, 0);
    assert.equal(f.clock.pendingGlobalTimers(), 0);
    f.world.close();
  }
});
