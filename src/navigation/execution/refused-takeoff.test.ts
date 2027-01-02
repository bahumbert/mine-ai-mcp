// A risk weighed again at takeoff: what refuses it, and what the body and the route do then.
import assert from "node:assert/strict";
import test from "node:test";
import { brokenBrakeRows, hurtingExecutor, shoveSidewaysAtTakeoff } from "../../test-support/hurting-executor.js";
import { movementStep } from "../../test-support/navigation.js";
import { floorCoastTicks } from "../../world/player-physics.js";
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

/** The floor of `hurtingExecutor`: the run-up up to the takeoff cell, and a pit past it. */
const WORLD = hurtingExecutor().world;
/** A body in the takeoff cell, drifting forward too slowly to leave it on the ground. */
const DRIFTING = { position: { x: 0.4, y: 63, z: 0.5 }, velocity: { x: 0.1, y: 0, z: 0 }, onGround: true,
  isInWater: false, climbing: false, yaw: -Math.PI / 2 };

test("a body in the air at a refused takeoff is braked, not released to drift off the cell", () => {
  const air = { ...DRIFTING, position: { x: 0.4, y: 63.4, z: 0.5 }, velocity: { x: 0.1, y: -0.08, z: 0 }, onGround: false };
  const decided = decideRefusedTakeoff(sprintIntoJump()[4]!, air, WORLD);
  assert.ok(decided.kind === "stays" && decided.brake);
});

test("a body past a side edge is let be when it does not move at all, and walked back when it creeps", () => {
  const over = { ...DRIFTING, position: { x: 0.5, y: 63, z: 1.1 }, velocity: { x: 0, y: 0, z: 0 } };
  assert.deepEqual(decideRefusedTakeoff(sprintIntoJump()[4]!, over, WORLD), { kind: "stays" });
  const creeping = { ...over, velocity: { x: 0, y: 0, z: 0.02 } };
  const decided = decideRefusedTakeoff(sprintIntoJump()[4]!, creeping, WORLD);
  assert.ok(decided.kind === "stays" && decided.brake);
  // Yaw faces +x, so the takeoff cell's centre, toward -z, is on the left.
  assert.deepEqual([decided.brake.initialControls.left, decided.brake.initialControls.sneak], [true, true]);
  assert.equal(decided.brake.advance(creeping).kind, "running");
  assert.equal(decided.brake.cancel(creeping), "settling");
});

const ON_ICE = { "-1,62,0": "ice", "0,62,0": "ice" };
/** `DRIFTING` slower than an ordinary floor's rest speed, fast enough to slide a quarter block on ice. */
const CREEPING = { ...DRIFTING, velocity: { x: 0.02, y: 0, z: 0 } };

test("the floor's coast is the engine's: ice and blue ice keep the speed, stone and air are ordinary floors", () => {
  for (const [floor, least, most] of [["stone", 2, 2], ["air", 2, 2], ["ice", 8, 8.6], ["blue_ice", 8.7, 9.3]] as const) {
    const f = hurtingExecutor(20, { "0,62,0": floor });
    const ticks = floorCoastTicks(f.bot, { x: 0.5, y: 63, z: 0.5 });
    assert.ok(ticks >= least && ticks <= most, `${floor}: ${ticks}`);
    f.world.close();
  }
});

test("a body that stops on the cell on an ordinary floor slides off it on ice, and jumps", () => {
  assert.equal(decideRefusedTakeoff(sprintIntoJump()[4]!, DRIFTING, WORLD).kind, "stays");
  assert.equal(decideRefusedTakeoff(sprintIntoJump()[4]!, DRIFTING, WORLD, 8).kind, "jumps");
});

test("on ice a body under the ordinary rest speed is still braked, and for longer", () => {
  const ordinary = decideRefusedTakeoff(sprintIntoJump()[4]!, CREEPING, WORLD);
  assert.ok(ordinary.kind === "stays" && !ordinary.brake);
  const ice = decideRefusedTakeoff(sprintIntoJump()[4]!, CREEPING, WORLD, 8);
  assert.ok(ice.kind === "stays" && ice.brake);
  const kinds = Array.from({ length: 80 }, () => ice.brake!.advance(CREEPING).kind);
  assert.deepEqual([kinds[19], kinds[78], kinds[79]], ["running", "running", "arrived"]);
});

test("a body still moving at the bound, its slide past the cell, is braked as long again and then the brake fails", () => {
  const decided = decideRefusedTakeoff(sprintIntoJump()[4]!, CREEPING, WORLD, 8);
  assert.ok(decided.kind === "stays" && decided.brake);
  const sliding = { ...DRIFTING, position: { x: 0.9, y: 63, z: 0.5 } };
  const kinds = Array.from({ length: 160 }, () => decided.brake!.advance(sliding).kind);
  assert.deepEqual([kinds[79], kinds[158], kinds[159]], ["running", "running", "failed"]);
});

test("a cancel of a brake on ice, the body shoved toward the pit, does not let it go", async () => {
  for (const rate of [20, 10]) {
    const f = hurtingExecutor(rate, ON_ICE);
    using _timers = f.clock.install();
    f.bot.entity.position.x = -0.2;
    f.setLive({ health: 9 });
    // Pushed while the step looks at its jump, so the takeoff meets a sliding body.
    const look = f.port.lookAt;
    f.port.lookAt = async (target, force) => {
      f.bot.entity.velocity.x = 0.06;
      await new Promise<void>(resolve => { let ticks = 0; const seen = () => { if (++ticks === 2) { f.bot.off("physicsTick", seen); resolve(); } }; f.bot.on("physicsTick", seen); });
      return look(target, force);
    };
    let cancelled = false;
    const watchBrake = () => {
      if (!cancelled && f.bot.getControlState("sneak")) {
        cancelled = true;
        f.bot.entity.velocity.x += 0.12;
        f.control.abort("cancel while braking");
      }
    };
    f.bot.on("physicsTick", watchBrake);
    const result = await f.clock.settle(f.start([sprintIntoJump()[4]!]).pending, 20_000);
    f.bot.off("physicsTick", watchBrake);
    assert.equal(cancelled, true);
    assert.equal(result.kind, "cancelled", `rate ${rate}`);
    await f.clock.advance(10_000);
    assert.ok(f.bot.entity.position.x < 1, `x ${f.bot.entity.position.x}`);
    assert.equal(f.bot.entity.position.y, 63);
    assert.equal(f.added("physicsTick"), 0);
    assert.equal(f.actuator.ownedControlCount, 0);
    assert.equal(f.clock.pendingGlobalTimers(), 0);
    f.world.close();
  }
});

/** A run of the refused jump, the body moving at `speed` while the step looks at its jump, so the takeoff meets it sliding. */
function slidingTakeoff(rate: number, cells: Record<string, string>, x: number, speed: number) {
  const f = hurtingExecutor(rate, cells);
  f.bot.entity.position.x = x;
  f.setLive({ health: 9 });
  const look = f.port.lookAt;
  f.port.lookAt = async (target, force) => {
    let ticks = 0;
    await new Promise<void>(resolve => {
      const slide = () => {
        f.bot.entity.velocity.x = speed;
        if (++ticks === 3) { f.bot.off("physicsTick", slide); resolve(); }
      };
      f.bot.on("physicsTick", slide);
    });
    return look(target, force);
  };
  let braked = false;
  const onBrake = (then?: () => void) => {
    const watch = () => {
      if (braked || !f.bot.getControlState("sneak")) return;
      braked = true;
      then?.();
    };
    f.bot.on("physicsTick", watch);
    return () => f.bot.off("physicsTick", watch);
  };
  return { ...f, onBrake, braked: () => braked, run: () => f.start([sprintIntoJump()[4]!]).pending };
}

function assertNothingLeft(f: ReturnType<typeof hurtingExecutor>) {
  assert.equal(f.added("physicsTick"), 0);
  assert.equal(f.actuator.ownedControlCount, 0);
  assert.equal(f.clock.pendingGlobalTimers(), 0);
}

for (const { when, shove } of [{ when: "a creeping body", shove: 0 }, { when: "a body shoved past the edge, where the crouch holds it", shove: 0.4 }]) {
  test(`${when}: the brake on ice ends with the refusal on the takeoff side, and the next walk leaves from there`, async () => {
    for (const rate of [20, 10]) {
      const f = slidingTakeoff(rate, ON_ICE, -0.2, 0.02);
      using _timers = f.clock.install();
      const stop = f.onBrake(() => { f.bot.entity.velocity.x += shove; });
      const result = await f.clock.settle(f.run(), 30_000);
      stop();
      assert.equal(f.braked(), true);
      assert.ok(result.kind === "failed" && result.failure.kind === "precondition_changed", `rate ${rate}: ${JSON.stringify(result)}`);
      await f.clock.advance(5_000);
      assert.equal(f.bot.entity.position.y, 63);
      assert.ok(f.bot.entity.position.x < 1, `on the cell, x ${f.bot.entity.position.x}`);
      assertNothingLeft(f);
      const back = await f.clock.settle(f.start([movementStep("walk", { x: 0, y: 63, z: 0 }, { x: -1, y: 63, z: 0 })]).pending, 30_000);
      assert.ok(back.kind === "exhausted" || back.kind === "failed", `rate ${rate}: ${back.kind}`);
      assert.equal(f.bot.entity.position.y, 63);
      f.world.close();
    }
  });
}

test("a cancel of a brake on ice after a knock off the ground keeps braking on landing", async () => {
  for (const rate of [20, 10]) {
    const f = slidingTakeoff(rate, ON_ICE, -0.2, 0.02);
    using _timers = f.clock.install();
    let cancel: (() => void) | undefined;
    const stop = f.onBrake(() => {
      f.bot.entity.velocity.x += 0.15;
      f.bot.entity.velocity.y = 0.08;
      f.bot.entity.onGround = false;
      cancel = () => { if (!f.bot.entity.onGround) f.control.abort("cancel while knocked"); };
      f.bot.on("physicsTick", cancel);
    });
    const result = await f.clock.settle(f.run(), 30_000);
    stop();
    f.bot.off("physicsTick", cancel!);
    assert.equal(result.kind, "cancelled", `rate ${rate}`);
    await f.clock.advance(5_000);
    assert.equal(f.bot.entity.position.y, 63, `x ${f.bot.entity.position.x}`);
    assert.ok(f.bot.entity.position.x < 1, `on the cell, x ${f.bot.entity.position.x}`);
    assertNothingLeft(f);
    f.world.close();
  }
});

test("the longer coast of the floor under the body and of the takeoff cell's is braked for", async () => {
  for (const cells of [{ "-1,62,0": "ice", "0,62,0": "stone" }, { "-1,62,0": "stone", "0,62,0": "ice" }]) {
    const f = slidingTakeoff(20, cells, -0.6, 0.02);
    using _timers = f.clock.install();
    const stop = f.onBrake();
    await f.clock.settle(f.run(), 30_000);
    stop();
    assert.equal(f.braked(), true, JSON.stringify(cells));
    f.world.close();
  }
});

test("a brake ends only with the body's slide on the cell, so not while it stands or creeps back past the edge", () => {
  const rows = [
    { when: "a slow slide that ends past the edge", x: 0.98, speed: 0.005, ends: "running" },
    { when: "a slow slide that stays on the cell", x: 0.9, speed: 0.005, ends: "arrived" },
    { when: "still, past the edge", x: 1.14, speed: 0, ends: "running" },
    { when: "creeping back, still past the edge", x: 1.02, speed: -0.005, ends: "running" },
  ];
  for (const { when, x, speed, ends } of rows) {
    const decided = decideRefusedTakeoff(sprintIntoJump()[4]!, CREEPING, WORLD, 8);
    assert.ok(decided.kind === "stays" && decided.brake);
    const body = { ...DRIFTING, position: { x, y: 63, z: 0.5 }, velocity: { x: speed, y: 0, z: 0 } };
    assert.equal(decided.brake.advance(body).kind, ends, when);
  }
});

test("a brake that never comes to rest ends at its tick bound", () => {
  const decided = decideRefusedTakeoff(sprintIntoJump()[4]!, DRIFTING, WORLD);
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

/** The cells under the takeoff cell, so a body that fell into the pit cannot walk back under the floor. */
const PIT_WALL = Object.fromEntries([57, 58, 59, 60, 61].flatMap(y => [-1, 0, 1].map(z => [`0,${y},${z}`, "stone"])));

test("a body knocked into the pit during the brake is let go: a cancel frees it within 2 ticks, and without one the step ends", async () => {
  for (const rate of [20, 10]) for (const floor of ["stone", "ice", "blue_ice"]) {
    for (const cancel of [true, false]) {
      const row = `${rate} tps, ${floor}, cancel ${cancel}`;
      const f = slidingTakeoff(rate, { "-1,62,0": floor, "0,62,0": floor, ...PIT_WALL }, -0.2, 0.06);
      using _timers = f.clock.install();
      const stop = f.onBrake(() => {
        f.bot.entity.velocity.x += 0.4;
        f.bot.entity.velocity.y = 0.36;
        f.bot.entity.onGround = false;
      });
      // `off` counts from the first tick with the feet under the takeoff floor, where the cancel is asked too.
      let ticks = 0, off: number | undefined, ended: number | undefined;
      const watch = () => {
        ticks++;
        if (off !== undefined || !f.braked() || f.bot.entity.position.y >= 63) return;
        off = ticks;
        if (cancel) f.control.abort("a reflex takes the body");
      };
      f.bot.on("physicsTick", watch);
      let feet = 63;
      const result = await f.clock.settle(f.run().then(outcome => { ended = ticks; feet = f.bot.entity.position.y; return outcome; }), 90_000);
      stop();
      f.bot.off("physicsTick", watch);
      // Let go while still falling, not at the bottom of the pit.
      assert.ok(off !== undefined && ended! - off <= 2 && feet > 58, `${row}: off ${off}, ended ${ended} at y ${feet}`);
      assert.equal(result.kind, cancel ? "cancelled" : "failed", row);
      await f.clock.advance(5_000);
      assertNothingLeft(f);
      if (!cancel) {
        // The next walk, from where the fall ended, settles and holds nothing (a cancelled run's signal starts none).
        const next = movementStep("walk", { x: 2, y: 57, z: 0 }, { x: 1, y: 57, z: 0 });
        const after = await f.clock.settle(f.start([next]).pending, 30_000);
        assert.ok(after.kind === "exhausted" || after.kind === "failed", `${row}: ${after.kind}`);
        assertNothingLeft(f);
      }
      f.world.close();
    }
  }
});

/** The run-up x -4..0 of ice, with lava one block deep, on stone, past the takeoff cell or beside the run-up. */
const ICE_RUN = Object.fromEntries([-4, -3, -2, -1, 0].map(x => [`${x},62,0`, "ice"]));
const LAVA_AHEAD = Object.fromEntries([1, 2].flatMap(x => [[`${x},62,0`, "lava"], [`${x},61,0`, "stone"]]));
const LAVA_BESIDE = Object.fromEntries([-4, -3, -2, -1, 0].flatMap(x => [-1, 1].flatMap(z => [[`${x},62,${z}`, "lava"], [`${x},61,${z}`, "stone"]])));

test("lava one block deep is no floor: the brake keeps the body out of it, ahead and beside", async () => {
  for (const rate of [20, 10]) for (const { cells, x, z } of [{ cells: LAVA_AHEAD, x: 0.3, z: 0 }, { cells: LAVA_BESIDE, x: 0, z: 0.4 }]) {
    const f = slidingTakeoff(rate, { ...ICE_RUN, ...cells }, -0.2, 0.06);
    using _timers = f.clock.install();
    const stop = f.onBrake(() => { f.bot.entity.velocity.x += x; f.bot.entity.velocity.z += z; });
    await f.clock.settle(f.run(), 90_000);
    stop();
    await f.clock.advance(5_000);
    assert.equal(f.bot.entity.position.y, 63, `${rate} tps, shove ${x}/${z}`);
    assertNothingLeft(f);
    f.world.close();
  }
});

test("a body already in the pit when the brake starts is let go at once", async () => {
  for (const rate of [20, 10]) for (const floor of ["stone", "ice"]) {
    const f = hurtingExecutor(rate, { "-1,62,0": floor, "0,62,0": floor, ...PIT_WALL });
    using _timers = f.clock.install();
    f.bot.entity.position.x = -0.2;
    f.setLive({ health: 9 });
    const look = f.port.lookAt;
    f.port.lookAt = async (target, force) => {
      let ticks = 0;
      await new Promise<void>(resolve => {
        const knock = () => {
          if (++ticks === 1) { f.bot.entity.velocity.x = 0.4; f.bot.entity.velocity.y = 0.36; f.bot.entity.onGround = false; }
          if (ticks === 60) { f.bot.off("physicsTick", knock); resolve(); }
        };
        f.bot.on("physicsTick", knock);
      });
      return look(target, force);
    };
    let ticks = 0, braked: number | undefined, ended = 0;
    const watch = () => { ticks++; if (braked === undefined && f.bot.getControlState("sneak")) braked = ticks; };
    f.bot.on("physicsTick", watch);
    await f.clock.settle(f.start([sprintIntoJump()[4]!]).pending.then(outcome => { ended = ticks; return outcome; }), 90_000);
    f.bot.off("physicsTick", watch);
    assert.ok(braked === undefined || ended - braked <= 2, `${rate} tps, ${floor}: braked ${braked}, ended ${ended}`);
    await f.clock.advance(5_000);
    assert.equal(f.actuator.ownedControlCount, 0);
    f.world.close();
  }
});

test("the brake against a body released at the same moment: it never ends lower, and a body at rest is free within 2 ticks of a cancel", () => {
  assert.deepEqual(brokenBrakeRows(), []);
});

/** Sideways shoves met at takeoff: on ice with a reflex's cancel at the first brake tick, and on a run-up into a slab or a chest takeoff. */
const SHOVES = [
  ...(["ice", "blue_ice"] as const).flatMap(floor => [0.3, -0.3].map(vz => ({ cells: { "-1,62,0": floor, "0,62,0": floor }, x: 0.5, z: 0.5, vz, cancel: true }))),
  ...["stone_slab", "chest"].flatMap(take => [[0.3, -0.4], [0.7, 0.4]].map(([z, vz]) => ({ cells: { "0,62,0": take }, x: -0.5, z: z!, vz: vz!, cancel: false }))),
];

test("a sideways shove the crouch holds past an edge is not dropped, by a cancel or on a slab or chest takeoff", async () => {
  for (const rate of [20, 10]) for (const { cells, x, z, vz, cancel } of SHOVES) {
    const row = `${rate} tps, ${JSON.stringify(cells)}, vz ${vz}`;
    const f = hurtingExecutor(rate, cells);
    using _timers = f.clock.install();
    f.bot.entity.position.set(x, 63, z);
    f.setLive({ health: 9 });
    await f.clock.advance(500);
    shoveSidewaysAtTakeoff(f, vz);
    const watch = () => { if (cancel && !f.control.signal.aborted && f.bot.getControlState("sneak")) f.control.abort("a reflex"); };
    f.bot.on("physicsTick", watch);
    const result = await f.clock.settle(f.start([sprintIntoJump()[4]!]).pending, 20_000);
    f.bot.off("physicsTick", watch);
    assert.equal(result.kind, cancel ? "cancelled" : "failed", row);
    await f.clock.advance(5_000);
    assert.equal(f.bot.entity.position.y, 63, row);
    assertNothingLeft(f);
    f.world.close();
  }
});

test("a body at rest on a lip, a chest or past a side edge is not walked over a pit, is free within 2 ticks of a cancel, and walks on", async () => {
  for (const rate of [20, 10]) for (const { when, cells, x, y, z } of [
    { when: "at the lip", cells: { "0,62,0": "air" }, x: 0.05, y: 63, z: 0.5 },
    { when: "on a chest", cells: { "0,62,0": "chest" }, x: 0.5, y: 62.875, z: 0.5 },
    { when: "past a side edge", cells: {}, x: 0.5, y: 63, z: 1.1 },
  ]) for (const cancel of [false, true]) {
    const row = `${rate} tps, ${when}, cancel ${cancel}`;
    const f = hurtingExecutor(rate, cells);
    using _timers = f.clock.install();
    f.bot.entity.position.set(x, y, z);
    f.setLive({ health: 9 });
    await f.clock.advance(500);
    let ticks = 0, braked: number | undefined, ended = 0;
    const watch = () => { ticks++; if (braked === undefined && f.bot.getControlState("sneak")) { braked = ticks; if (cancel) f.control.abort("a reflex"); } };
    f.bot.on("physicsTick", watch);
    const result = await f.clock.settle(f.start([sprintIntoJump()[4]!]).pending.then(outcome => { ended = ticks; return outcome; }), 60_000);
    f.bot.off("physicsTick", watch);
    assert.ok(braked === undefined || ended - braked <= 2, `${row}: braked ${braked}, ended ${ended}`);
    assert.equal(result.kind, braked !== undefined && cancel ? "cancelled" : "failed", row);
    await f.clock.advance(3_000);
    assert.equal(f.bot.entity.position.y, y, `${row}: x ${f.bot.entity.position.x}`);
    assertNothingLeft(f);
    if (!f.control.signal.aborted) {
      // The next walk, from where it was let go, ends within its bound and stays up.
      await f.clock.settle(f.start([movementStep("walk", { x: 0, y: 63, z: 0 }, { x: -1, y: 63, z: 0 })]).pending, 30_000);
      assert.equal(Math.round(f.bot.entity.position.y), 63, row);
      assertNothingLeft(f);
    }
    f.world.close();
  }
});

test("the brake's two limits: feet a step under the takeoff are lost, a floor one block under it holds", () => {
  // Floors under the run-up's height, each beside the takeoff cell: one block under at z 1, two under at z -1.
  const world = hurtingExecutor(20, { "0,61,1": "stone", "0,60,-1": "stone" }).world;
  const rows = [
    { when: "feet a slab's height under", y: 62.5, z: 0.5, ends: "arrived" },
    { when: "feet more than a step under", y: 62.3, z: 0.5, ends: "failed" },
    { when: "still over a floor one block under", y: 63, z: 1.5, ends: "arrived" },
    { when: "still over a floor two blocks under", y: 63, z: -0.5, ends: "running" },
  ];
  for (const { when, y, z, ends } of rows) {
    const decided = decideRefusedTakeoff(sprintIntoJump()[4]!, CREEPING, world, 8);
    assert.ok(decided.kind === "stays" && decided.brake);
    const body = { ...DRIFTING, position: { x: 0.5, y, z }, velocity: { x: 0, y: 0, z: 0 } };
    assert.equal(decided.brake.advance(body).kind, ends, when);
  }
});

test("a sideways shove on a run-up one block wide: the brake keeps the body off the side edges", async () => {
  for (const rate of [20, 10]) for (const floor of ["stone", "ice", "blue_ice"]) for (const side of [1, -1]) {
    for (const shove of [0.1, 0.2, 0.3, 0.4]) {
      const row = `${rate} tps, ${floor}, shove ${side * shove}`;
      const f = slidingTakeoff(rate, { "-1,62,0": floor, "0,62,0": floor }, -0.2, 0.06);
      using _timers = f.clock.install();
      const stop = f.onBrake(() => { f.bot.entity.velocity.z += side * shove; });
      const result = await f.clock.settle(f.run(), 90_000);
      stop();
      assert.equal(result.kind, "failed", row);
      await f.clock.advance(5_000);
      const { position } = f.bot.entity;
      assert.equal(position.y, 63, `${row}: x ${position.x} z ${position.z}`);
      assertNothingLeft(f);
      f.world.close();
    }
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
