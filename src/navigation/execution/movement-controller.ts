/** Turn observed body motion into the next tick's controls for one planned movement. */
import { AIR_COAST_TICKS, COAST_TICKS, PLAYER_HALF_WIDTH, stoppingDistance } from "../../world/player-physics.js";
import type { PlannedOperation, PlannedStep } from "../movements/movement.js";
import { LongFallWatch, observedArrival } from "./drop-landing.js";
import { horizontalControlsToward } from "../steering/local-steering.js";
import { navigationFeet } from "../world/block-geometry.js";
import { type Position3, blockPosition, samePosition } from "../world/world.js";
import { WaterMovementController } from "./water-movement-controller.js";
import { stepUpHasLanded, stepUpMayJump } from "./step-up-alignment.js";
import { GapController } from "./gap-movement-controller.js";
import { type MovementTick, running } from "./movement-tick.js";
import { type MovementControlIntent, type MovementSnapshot, recenterControls, releasedControls } from "./movement-controls.js";

export type MovementExecution = Readonly<{
  /** Exact underwater feet height; omitted for existing surface/shore movement. */
  swimDepth?: number; swimGrounded?: boolean;
  farmlandLanding?: boolean; // The step up ends on farmland with no water in it: a water exit keeps its fall short.
  end: "settled" | "continuous";
  /** Live equivalent of Baritone MovementAscend.headBonkClear(); a ceiling only beside the lane is `stepUpSideCeiling`. */
  stepUpHeadBonkClear?: boolean;
  stepUpSideCeiling?: boolean;
  /** A step-up chained into a same-way walk, sprint or step-up keeps its speed; a cancelled one still brakes. */
  carry?: boolean;
  /** Earlier launch required when the run-up would put feet on a damaging gap floor. */
  gapTakeoffPosition?: number;
  /** A request-local veto, run before the actuator sends a preparation look. */
  supportedWalkGuard?: SupportedWalkGuard;
}>;

/** Admit the proposed Mineflayer yaw in radians, or return the current reason to stop walking. */
export type SupportedWalkGuard = (yaw: number) => string | null;

/** The yaw the actuator would send. A missing or effectively vertical target keeps the held yaw. */
export function proposedMovementYaw(position: Position3, target?: Position3): number | undefined {
  if (!target) return undefined;
  const dx = target.x - position.x;
  const dz = target.z - position.z;
  return Math.hypot(dx, dz) <= 0.001 ? undefined : Math.atan2(-dx, -dz);
}

export type { MovementControl, MovementControlIntent, MovementSnapshot } from "./movement-controls.js";
export { recenterControls, releasedControls } from "./movement-controls.js";

export type { MovementTick } from "./movement-tick.js";

export interface MovementController {
  readonly aim: Position3;
  readonly initialControls: MovementControlIntent;
  advance(snapshot: MovementSnapshot): MovementTick;
  /** Committed movement retains its controls until it can relinquish a supported body safely. */
  cancel(snapshot: MovementSnapshot): "stopped" | "settling";
}

class PlannedMovementController implements MovementController {
  #cancelling = false;
  cancel(snapshot: MovementSnapshot): "stopped" | "settling" {
    if (snapshot.isInWater || snapshot.climbing) return "stopped";
    const coast = blockPosition({
      ...snapshot.position,
      x: snapshot.position.x + snapshot.velocity.x * COAST_TICKS,
      z: snapshot.position.z + snapshot.velocity.z * COAST_TICKS,
    });
    if (snapshot.onGround && [this.step.from, ...this.step.validArrivals].some((at) => samePosition(at, coast)))
      return "stopped";
    // Drops and step-ups also own an airborne body. Combat cannot take its
    // steering away before it reaches the supported arrival it was moving to.
    this.#cancelling = true;
    return "settling";
  }
  readonly aim: Position3;
  readonly initialControls: MovementControlIntent;
  readonly #target: Position3;
  readonly #start: Position3;
  readonly #horizontalDistance: number;
  /**
   * A step that stays in its cell (a dig from where the body stands) has no line to walk: its target is that stance, and
   * a line drawn to it from the cell's centre led a body off a cliff (long game cj1e, 29 December).
   */
  readonly #staysInCell: boolean;
  readonly #direction: { readonly x: number; readonly z: number } | null;
  readonly #movementDeadline: number;
  /**
   * A two-arrival drop holds forward all the way down, and in the air forward keeps about 0.2 block a tick: 12 long falls of
   * sets 56-57 landed 2-7 blocks past their landing, 10 of them deaths. When it would land past the arrivals the watch latches
   * `#approachReleased`, and the air recentring steers the body back over the landing. A drop with a direction only.
   */
  readonly #longFall: LongFallWatch | null;
  #controls: MovementControlIntent;
  #lastMotionTick = 0;
  #tick = 0;
  #approachReleased = false;
  #stepUpJumpRearmed = false;
  #hungOnVine = false;
  #groundY: number | undefined;
  #takeoffY: number | undefined;
  #water: WaterMovementController | null = null;

  constructor(
    readonly step: PlannedStep,
    start: MovementSnapshot,
    readonly execution: MovementExecution,
    readonly waterRise: number,
  ) {
    const move = step.operations.find(
      (operation): operation is Extract<PlannedOperation, { kind: "move" }> => operation.kind === "move",
    );
    if (!move) throw new Error(`Step ${step.id} has no movement operation.`);
    this.#target = move.target;
    // Progress is measured along the planned line between the two cell
    // centres, not from wherever the body was when the step began. A body
    // handed over past the previous centre otherwise got a direction pointing
    // backwards, faced it, and walked back to a centre it had already crossed.
    this.#start = { x: step.from.x + 0.5, y: start.position.y, z: step.from.z + 0.5 };
    this.#horizontalDistance = Math.hypot(this.#target.x - this.#start.x, this.#target.z - this.#start.z);
    this.#staysInCell = samePosition(step.from, step.to);
    this.#direction =
      this.#staysInCell || this.#horizontalDistance === 0
        ? null
        : {
            x: (this.#target.x - this.#start.x) / this.#horizontalDistance,
            z: (this.#target.z - this.#start.z) / this.#horizontalDistance,
          };
    this.#longFall =
      step.kind === "drop" && this.#direction
        ? new LongFallWatch(step, this.#start, this.#direction, this.#horizontalDistance)
        : null;
    this.#movementDeadline = Math.ceil(step.cost.expectedTicks) + 100;
    this.aim =
      step.kind === "drop"
        ? {
            x: (step.from.x + 0.5) * 0.17 + this.#target.x * 0.83,
            y: this.#target.y + 1,
            z: (step.from.z + 0.5) * 0.17 + this.#target.z * 0.83,
          }
        : { x: this.#target.x, y: this.#target.y + 1, z: this.#target.z };
    const initialControls: MovementControlIntent = {
      forward: this.#direction !== null,
      back: false,
      left: false,
      right: false,
      // On a ladder or vine, jump climbs at 0.2 blocks a tick and no input
      // descends at 0.15 (prismarine-physics `ladderClimbSpeed` and
      // `ladderMaxSpeed`). A descending climb that held jump only rose.
      jump: step.kind === "climb" ? step.to.y > step.from.y : step.kind === "step_up" || step.kind === "pillar",
      sprint: step.kind === "sprint" || step.kind === "sprint_jump",
      sneak: false,
    };
    this.initialControls =
      step.kind === "step_up"
        ? this.#stepUpControls(start)
        : step.kind === "climb" && step.to.y > step.from.y
          ? this.#upwardClimbControls(start)
          : initialControls;
    this.#controls = this.initialControls;
  }

  // The vine latch is set by every tick that hangs and cleared only by a grounded tick, so a body that left the vine in
  // the air keeps it until it lands. Its first grounded tick settles the keys; below the target by more than half a
  // block it has fallen out of the column and is `failed`.
  #vineLanding(snapshot: MovementSnapshot, position: Position3, hanging: boolean): MovementTick | undefined {
    const landedFromVine = snapshot.onGround && this.#hungOnVine;
    if (hanging) this.#hungOnVine = true;
    else if (snapshot.onGround) this.#hungOnVine = false;
    if (!landedFromVine) return undefined;
    if (position.y < this.#target.y - 0.5) return { kind: "failed" };
    this.#controls = this.#approachReleased ? releasedControls : this.initialControls;
    return undefined;
  }

  /** Keep inherited approach or knockback velocity inside an ascending climbable's cell. */
  #upwardClimbControls(snapshot: MovementSnapshot): MovementControlIntent {
    return {
      ...recenterControls(snapshot, this.#target, 0.05, AIR_COAST_TICKS),
      // Prismarine 1.21.4's `climbUsingJump` raises regular vines and ladders
      // from jump alone. Horizontal collision is an alternative trigger, not
      // a requirement, so centring must preserve jump rather than press a wall.
      jump: true,
    };
  }

  #projected(snapshot: MovementSnapshot): number {
    if (!this.#direction) return 0;
    return (
      (snapshot.position.x - this.#start.x) * this.#direction.x +
      (snapshot.position.z - this.#start.z) * this.#direction.z
    );
  }

  /**
   * Face the target only while it is still ahead of the body.
   *
   * A yaw computed from the residual to a centre the body has reached is
   * noise, and one computed from a centre a few centimetres behind is a full
   * reversal; the recorded head spins were both. Baritone never steers from
   * this position because its movements end the moment the feet enter the
   * cell; here the heading is simply held.
   */
  #steeringTarget(snapshot: MovementSnapshot): Position3 | undefined {
    if (!this.#direction) return undefined;
    return this.#horizontalDistance - this.#projected(snapshot) > PLAYER_HALF_WIDTH ? this.#target : undefined;
  }

  #stepUpControls(snapshot: MovementSnapshot): MovementControlIntent {
    // The floor the body last stood on, and the one it first lifted off: a knock back onto it is still a hop.
    if (snapshot.onGround) this.#groundY = snapshot.position.y; else this.#takeoffY ??= this.#groundY;
    if (!this.#direction) return { ...releasedControls, jump: snapshot.position.y < this.#target.y };
    const forwardSpeed = snapshot.velocity.x * this.#direction.x + snapshot.velocity.z * this.#direction.z;
    const remaining = this.#horizontalDistance - this.#projected(snapshot);
    const coast = Math.max(0, forwardSpeed) * COAST_TICKS;
    // Airborne past the tread centre, strafe back over it before landing (a one-block shelf can have lava beyond);
    // on the ground the arrival check decides, and a landing inside the cell needs no correction.
    if (remaining < -0.08 && !snapshot.onGround) return recenterControls(snapshot, this.#target, 0.08);
    const carry = this.execution.carry === true && !this.#cancelling;
    // Release jump at the target height or once landed on a lower floor.
    const jump = snapshot.position.y < this.#target.y && !stepUpHasLanded(snapshot, this.step.to, this.#target.y, this.#takeoffY) &&
      stepUpMayJump(snapshot, this.#start, this.#direction, remaining, this.execution);
    return {
      ...releasedControls,
      // A sprinting takeoff shoves the body 0.2 block forward into the tread's face before the rise clears it: sprint
      // is held on the run-up and in the air, never on the jump tick.
      sprint: carry && !(jump && snapshot.onGround),
      // The rise delays arrival after the bot has crossed the target's horizontal boundary. Spend inherited speed
      // first instead of holding forward for that whole delay, unless the next step wants the speed (carry).
      forward: remaining > (carry ? 0.08 : Math.max(0.08, coast)),
      jump,
    };
  }

  /** An upward climb step: the body keeps to the feet cell, and a body that left it while not climbing failed. */
  #followUpwardClimb(snapshot: MovementSnapshot, position: Position3): MovementTick | undefined {
    if (this.step.kind === "climb" && this.step.to.y > this.step.from.y) {
      const cell = blockPosition(position);
      if (!snapshot.climbing && (cell.x !== this.step.from.x || cell.z !== this.step.from.z)) return { kind: "failed" };
      this.#controls = this.#upwardClimbControls(snapshot);
    }
    return undefined;
  }

  /**
   * A descent into a ladder or vine from the block over it. The body can stand on a ladder's own plate against the wall:
   * the plate is three sixteenths deep and the body 0.3 wide each side, so it clears the plate only within an eighth of a
   * block of the column centre, and was observed still standing on it at 6.49 over a plate reaching 6.1875. Walk it to
   * the centre with no tolerance at all until the column takes it. Baritone's MovementDownward likewise `moveTowards`
   * the cell below after ten ticks without progress. Once the column has the body, hold it over the column centre by
   * strafing against its air coast: the momentum of stepping in carried a body sliding down a vine a whole cell
   * sideways, out of the column's open side, and into a four-block fall. A body that has landed below the next cell has
   * fallen out; the descent is over.
   */
  #steerDescent(snapshot: MovementSnapshot, position: Position3): MovementTick | undefined {
    if (this.step.kind === "climb" && this.step.to.y < this.step.from.y) {
      if (snapshot.onGround && !snapshot.climbing && position.y < this.#target.y - 0.5) return { kind: "failed" };
      this.#controls = snapshot.onGround
        ? { ...releasedControls, ...horizontalControlsToward({ position, yaw: snapshot.yaw }, this.#target, 0) }
        : recenterControls(snapshot, this.#target, 0.05, AIR_COAST_TICKS);
    }
    return undefined;
  }

  /**
   * A grounded walk or sprint whose body is more than a block beside its planned line (a step in place: from its stance)
   * has lost it, and nothing read along the line would end it before its deadline.
   */
  #strayedSideways(snapshot: MovementSnapshot): boolean {
    if (!snapshot.onGround || (this.step.kind !== "walk" && this.step.kind !== "sprint")) return false;
    const x = snapshot.position.x - this.#target.x;
    const z = snapshot.position.z - this.#target.z;
    const beside = this.#direction ? Math.abs(x * this.#direction.z - z * this.#direction.x) : Math.hypot(x, z);
    return beside > 1;
  }

  /**
   * A step in place holds no key while its body would come to rest in its cell; a body moved out of it walks back toward
   * the stance without turning its head. Keys tapped at the stance itself kept it too fast to ever settle.
   */
  #holdStance(snapshot: MovementSnapshot): void {
    if (!this.#staysInCell) return;
    const { position, velocity, onGround } = snapshot;
    const rest = blockPosition({ ...position, x: position.x + velocity.x * COAST_TICKS, z: position.z + velocity.z * COAST_TICKS });
    const home = rest.x === this.step.from.x && rest.z === this.step.from.z;
    this.#controls = onGround && !home ? recenterControls(snapshot, this.#target, 0.05) : releasedControls;
  }

  /**
   * Keeps the body to its planned line: releases the approach at its braking point or drop edge, sets step-up controls
   * and keeps a step in place at its stance. A body that left the line sideways or overshot it is `failed`, except a
   * hanging one or a drop or step-up, which own their overshoot.
   */
  #followLine(
    snapshot: MovementSnapshot,
    position: Position3,
    mustSettle: boolean,
    hanging: boolean,
  ): MovementTick | undefined {
    if (this.#strayedSideways(snapshot)) return { kind: "failed" };
    if (!this.#direction) {
      this.#holdStance(snapshot);
      return undefined;
    }
    const projected = this.#projected(snapshot);
    // Overshoot is what a hanging body is being pulled back from, so it is
    // not grounds to abandon it mid-column and let the fall resume.
    if (
      !hanging &&
      this.step.kind !== "drop" &&
      this.step.kind !== "step_up" &&
      projected > this.#horizontalDistance + 1
    ) {
      return { kind: "failed" };
    }
    const reachedDropEdge =
      this.step.kind === "drop" &&
      projected >= Math.max(0, this.#horizontalDistance - 0.5) &&
      (this.step.from.y - this.step.to.y <= 1 || position.y < this.#start.y - 0.5);
    const passedDrop = this.step.kind === "drop" && projected > this.#horizontalDistance + 1;
    const forwardSpeed = snapshot.velocity.x * this.#direction.x + snapshot.velocity.z * this.#direction.z;
    const reachedBrakingPoint =
      (this.step.kind !== "drop" || this.step.validArrivals.length === 1) &&
      projected >= this.#horizontalDistance - stoppingDistance({ x: Math.max(0, forwardSpeed), y: 0, z: 0 });
    if (mustSettle && !this.#approachReleased && (reachedDropEdge || passedDrop || reachedBrakingPoint)) {
      this.#controls = releasedControls;
      this.#approachReleased = true;
    }
    if (this.#longFall?.observeTick(snapshot, this.#controls.forward)) this.#approachReleased = true;
    if (this.step.kind === "step_up") this.#controls = this.#stepUpControls(snapshot);
    return undefined;
  }

  /** The drop's landing: a stall at the lip is pushed again, and a coast into the landing is recentred in the air. */
  #settleDropApproach(
    snapshot: MovementSnapshot,
    position: Position3,
    horizontalMotion: number,
    arrival: Position3 | undefined,
  ): void {
    // Releasing the approach early is deliberate: it stops a drop overshooting
    // its landing. It assumes the remaining momentum carries the bot over the
    // takeoff lip, and when that coast falls short the bot stalls with its
    // hitbox still resting on the old block and never falls at all — observed
    // at x 18.25 for a cell centred on 18.5, with both target cells already
    // excavated to air. Push again rather than wait out the tick ceiling.
    if (
      this.#approachReleased &&
      this.step.kind === "drop" &&
      snapshot.onGround &&
      navigationFeet(position, true).y >= this.step.from.y &&
      horizontalMotion < 0.02 &&
      !arrival
    ) {
      this.#controls = { ...releasedControls, forward: true };
      this.#approachReleased = false;
    }
    // Coasting into a drop's landing is a per-tick decision, not a permanent
    // release. A fortress fireball hit after braking and the latched neutral
    // controls watched the body drift sideways into lava. Recenter in air as
    // the stationary hold does, by strafing, without sneaking away the
    // corrective input.
    if (this.#approachReleased && this.step.kind === "drop") {
      this.#controls = snapshot.onGround ? releasedControls : recenterControls(snapshot, this.#target, 0.15);
    }
  }

  /** A stopped step-up whose jump did not fire is re-armed once, with a released tick before the jump (see the comment). */
  #rearmStepUpJump(snapshot: MovementSnapshot, position: Position3, stopped: boolean): MovementTick | undefined {
    if (
      stopped &&
      this.step.kind === "step_up" &&
      !this.#stepUpJumpRearmed &&
      snapshot.onGround &&
      position.y < this.#target.y - 0.5
    ) {
      // A held jump can fail to fire at the face after a long continuous
      // approach. A replacement controller succeeds because control cleanup
      // supplies a released tick before pressing jump again. Reproduce that
      // physical reset here once, without throwing away and rebuilding the
      // otherwise-valid route.
      this.#controls = { ...this.#stepUpControls(snapshot), jump: false };
      this.#stepUpJumpRearmed = true;
      this.#lastMotionTick = this.#tick;
      this.#tick += 1;
      return running(this.#controls, this.#steeringTarget(snapshot));
    }
    return undefined;
  }

  advance(snapshot: MovementSnapshot): MovementTick {
    const { position } = snapshot;
    if (snapshot.isInWater || this.#water) {
      this.#water ??= new WaterMovementController(this.step, snapshot, this.execution, this.waterRise);
      return this.#water.advance(snapshot);
    }
    // A drop with no safe cell beyond its landing cannot hand off momentum.
    // The generated obsidian approach turned beside lava while still falling
    // and its hitbox crossed that otherwise correctly excluded next cell.
    const mustSettle =
      this.#cancelling ||
      this.execution.end === "settled" ||
      (this.step.kind === "drop" && this.step.validArrivals.length === 1);
    const supported = snapshot.onGround || snapshot.isInWater;
    const settled =
      this.step.kind === "step_up"
        ? supported
        : !mustSettle || this.step.kind === "swim" || this.step.kind === "climb" || supported;
    // A drop through a ladder or vine descends at the climbable's pace, and any
    // horizontal push against a wall there becomes a climb: prismarine-physics
    // sets the climb speed on a horizontal collision while on a climbable.
    // Observed at 98,-2,89: handed over mid-slide, the bot pushed toward the
    // next cell, met netherrack at head height, and rode the vine five blocks
    // up onto a slab. Let the climbable lower the bot before pushing on, and do
    // not count a cell as reached while still sliding through it.
    const slidingDownClimbable =
      this.step.kind === "drop" && snapshot.climbing && !snapshot.onGround && position.y > this.#target.y + 0.05;
    const arrival = slidingDownClimbable
      ? undefined
      : observedArrival(position, this.step.validArrivals, snapshot.onGround);
    const horizontalMotion = Math.hypot(snapshot.velocity.x, snapshot.velocity.z);
    const motion = Math.hypot(snapshot.velocity.x, snapshot.velocity.y, snapshot.velocity.z);
    if (motion > 0.01) this.#lastMotionTick = this.#tick;
    const upwardFailure = this.#followUpwardClimb(snapshot, position);
    if (upwardFailure) return upwardFailure;
    // A lateral step or a jump whose body has caught a ladder or vine in mid
    // air is no longer the movement it was planned as. The climbable clamps
    // the descent to 0.15 a tick and leaves the horizontal speed untouched, so
    // whatever was still pushing forward carries the body across the column's
    // one block of width and out the open side, where the fall resumes from
    // whatever height the column had reached. Observed live on 2026-09-13 in
    // incidents bd95619b and 97c795ac: a nineteen-block fall and a five-block
    // one, both with forward and sprint held through the whole contact. Spend
    // the inherited speed and hold the body over the column instead; the
    // deadline still ends the step, from a hanging body rather than a falling
    // one. `drop` and `climb` own their own climbable handling below and are
    // left to it, and a body on the ground in vines is simply walking.
    // The gap jumps are `GapController`'s, and it holds the same line there.
    const hanging =
      !snapshot.onGround && snapshot.climbing && (this.step.kind === "walk" || this.step.kind === "sprint");
    // The first grounded tick after a walk or sprint hung on a vine: whatever `climbing` says, a body that fell below
    // the target has fallen out of the column and is planned again; one still at the target's level walks on with the
    // keys it started with, not the recentring strafe it hung with (that strafe can hold `back`).
    const vineFailure = this.#vineLanding(snapshot, position, hanging);
    if (vineFailure) return vineFailure;
    if (arrival && settled && (!mustSettle || horizontalMotion <= 0.03)) {
      return { kind: "arrived", arrival };
    }
    const descentFailure = this.#steerDescent(snapshot, position);
    if (descentFailure) return descentFailure;
    const lostLine = this.#followLine(snapshot, position, mustSettle, hanging);
    if (lostLine) return lostLine;
    this.#settleDropApproach(snapshot, position, horizontalMotion, arrival);
    // Last word for the tick: the braking release above would drop the
    // corrective strafe that keeps a hanging body over its column.
    if (hanging) this.#controls = recenterControls(snapshot, this.#target, 0.05, AIR_COAST_TICKS);
    const stopped = settled && this.#tick - this.#lastMotionTick >= 5;
    const rearmed = this.#rearmStepUpJump(snapshot, position, stopped);
    if (rearmed) return rearmed;
    this.#tick += 1;
    if (stopped || this.#tick >= this.#movementDeadline) return { kind: "failed" };
    return running(
      slidingDownClimbable ? { ...this.#controls, forward: false, sprint: false } : this.#controls,
      this.#steeringTarget(snapshot),
    );
  }
}

export function createMovementController(
  step: PlannedStep,
  start: MovementSnapshot,
  execution: MovementExecution,
  waterRise: number,
): MovementController {
  if (step.kind === "jump" || step.kind === "sprint_jump" || step.kind === "parkour")
    return new GapController(step, start, execution);
  if (step.kind === "swim" || start.isInWater) return new WaterMovementController(step, start, execution, waterRise);
  return new PlannedMovementController(step, start, execution, waterRise);
}
