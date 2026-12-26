/** Gap crossings (`jump`, `sprint_jump`, `parkour`): the controller that flies one gap. */
import { AIR_COAST_TICKS, COAST_TICKS, PLAYER_HALF_WIDTH } from "../../world/player-physics.js";
import type { PlannedOperation, PlannedStep } from "../movements/movement.js";
import { observedArrival } from "./drop-landing.js";
import { navigationFeet } from "../world/block-geometry.js";
import { type Position3, blockPosition, samePosition } from "../world/world.js";
import { type MovementControlIntent, type MovementSnapshot, recenterControls, releasedControls } from "./movement-controls.js";
import type { MovementController, MovementExecution } from "./movement-controller.js";
import { type MovementTick, running } from "./movement-tick.js";

type GapMotion = Readonly<{
  projected: number;
}>;

type GapPhase =
  | { readonly kind: "settling" }
  | { readonly kind: "approaching" }
  | { readonly kind: "launching" }
  | { readonly kind: "airborne" }
  | { readonly kind: "landed"; readonly atTick: number };

/**
 * Gap crossings: `jump`, `sprint_jump`, and `parkour`.
 *
 * The shared controller enables jump on the first tick and holds it, which
 * launches from a standstill in the middle of the takeoff block. A standing
 * jump clears little more than one block, so the longer spans could not be
 * flown at all — the planner offered a four-block parkour edge that execution
 * had no way to complete.
 *
 * This controller gives that crossing four explicit phases. The approach owns
 * run-up, launch holds jump until the feet actually leave the support, flight
 * releases it, and landing settles or hands the observed momentum onward.
 * Every running phase also emits the landing as its steering target. The
 * bot port turns toward it again on every physics tick, matching Baritone's
 * `moveTowards(dest)` loop instead of treating the heading chosen before
 * takeoff as immutable.
 */
export class GapController implements MovementController {
  #cancelling = false;
  cancel(snapshot: MovementSnapshot): "stopped" | "settling" {
    if (this.#phase.kind === "settling") return "stopped";
    if (this.#phase.kind === "approaching") {
      const coast = blockPosition({
        ...snapshot.position,
        x: snapshot.position.x + snapshot.velocity.x * COAST_TICKS,
        z: snapshot.position.z + snapshot.velocity.z * COAST_TICKS,
      });
      // A contact observer can cancel before this tick advances the launch
      // phase. Releasing at the lip then carries the player into the gap.
      // Stop only while the remaining coast stays on the takeoff block;
      // otherwise retain the run-up, jump, and landing as one movement.
      if (snapshot.onGround && samePosition(coast, this.step.from)) return "stopped";
    }
    this.#cancelling = true;
    return "settling";
  }
  readonly aim: Position3;
  readonly initialControls: MovementControlIntent;
  readonly #target: Position3;
  readonly #start: Position3;
  readonly #direction: { readonly x: number; readonly z: number } | null;
  readonly #span: number;
  readonly #rises: boolean;
  readonly #sprints: boolean;
  readonly #movementDeadline: number;
  #phase: GapPhase;
  #lastMotionTick = 0;
  #tick = 0;

  constructor(
    readonly step: PlannedStep,
    start: MovementSnapshot,
    readonly execution: MovementExecution,
  ) {
    const move = step.operations.find(
      (operation): operation is Extract<PlannedOperation, { kind: "move" }> => operation.kind === "move",
    );
    if (!move) throw new Error(`Step ${step.id} has no movement operation.`);
    this.#target = move.target;
    this.#start = { x: step.from.x + 0.5, y: step.from.y, z: step.from.z + 0.5 };
    const dx = this.#target.x - this.#start.x;
    const dz = this.#target.z - this.#start.z;
    this.#span = Math.hypot(dx, dz);
    this.#direction = this.#span === 0 ? null : { x: dx / this.#span, z: dz / this.#span };
    this.#rises = step.to.y > step.from.y;
    // Sprint is earned by the span, not granted to every gap.
    //
    // Holding it unconditionally flew a two-block hop with the same energy as
    // a four-block parkour, and the surplus is spent past the landing: over
    // one-block pads the bot touches down clean and skids off the far lip.
    // Baritone's MovementParkour gates it the same way — `dist >= 4 || ascend`
    // — and prices the shorter spans as walking jumps.
    this.#sprints = this.#span >= 4 || this.#rises;
    this.#movementDeadline = Math.ceil(step.cost.expectedTicks) + 100;
    this.aim = { x: this.#target.x, y: this.#target.y + 1.6, z: this.#target.z };
    this.#phase = start.onGround || start.isInWater ? { kind: "approaching" } : { kind: "settling" };
    // A preceding descent can hand off while the bot is still falling into
    // this movement's takeoff cell. Wait for that support before starting the
    // run-up; pushing forward here walks the airborne bot off its only pad.
    this.initialControls = this.#phase.kind === "settling" ? releasedControls : this.#advanceApproach(start);
  }

  get #flightControls(): MovementControlIntent {
    return { ...releasedControls, forward: true, sprint: this.#sprints };
  }

  #motion(snapshot: MovementSnapshot): GapMotion | null {
    if (!this.#direction) return null;
    return {
      projected:
        (snapshot.position.x - this.#start.x) * this.#direction.x +
        (snapshot.position.z - this.#start.z) * this.#direction.z,
    };
  }

  /** The landing, while it is still ahead of the body; see `PlannedMovementController`. */
  #steeringTarget(motion: GapMotion): Position3 | undefined {
    return this.#span - motion.projected > PLAYER_HALF_WIDTH ? this.#target : undefined;
  }

  #readyToTakeOff(snapshot: MovementSnapshot, motion: GapMotion): boolean {
    if (!snapshot.onGround || navigationFeet(snapshot.position, true).y < this.step.from.y) return false;
    // Baritone uses the source cell as the launch clock. Rising parkour jumps
    // when the feet enter the first gap cell; a flat three-block crossing waits
    // until 0.7 blocks from the source centre. At both points the player's
    // 0.6-block-wide hitbox is still partly supported by the takeoff block.
    const takeoffPosition = this.execution.gapTakeoffPosition ?? (!this.#rises && this.#span === 3 ? 0.7 : 0.5);
    // Launch from the observed source-cell boundary. Predicting the next tick
    // from inherited speed made fast handoffs jump before the player reached
    // that boundary, lengthening a short ascending parkour enough to miss its
    // natural-terrain landing. Baritone tests the current player-feet cell;
    // it does not forecast the next position.
    return motion.projected >= takeoffPosition;
  }

  #advanceApproach(snapshot: MovementSnapshot): MovementControlIntent {
    const motion = this.#motion(snapshot);
    if (!motion) return releasedControls;
    if (!this.#readyToTakeOff(snapshot, motion)) return this.#flightControls;
    this.#phase = { kind: "launching" };
    return { ...this.#flightControls, jump: true };
  }

  /** A handoff still settling: the body falls to support before the run-up starts; `failed` when it falls or stalls. */
  #settleBeforeRun(snapshot: MovementSnapshot, grounded: boolean): MovementTick | undefined {
    if (this.#phase.kind !== "settling") return undefined;
    if (snapshot.position.y < this.#start.y - 0.5) return { kind: "failed" };
    if (!grounded) {
      this.#tick += 1;
      if (this.#tick - this.#lastMotionTick >= 10 || this.#tick >= this.#movementDeadline) return { kind: "failed" };
      return { kind: "running", controls: releasedControls };
    }
    this.#phase = { kind: "approaching" };
    return undefined;
  }

  /** The landing: the phase moves on past the air, and the step ends `arrived` once the body has stopped in its cell. */
  #landingTick(snapshot: MovementSnapshot, motionState: GapMotion, grounded: boolean): MovementTick | undefined {
    const { position } = snapshot;
    const horizontalSpeed = Math.hypot(snapshot.velocity.x, snapshot.velocity.z);
    const arrival = observedArrival(position, this.step.validArrivals, snapshot.onGround);
    if (this.#phase.kind === "launching" && (!grounded || position.y > this.#start.y + 0.05))
      this.#phase = { kind: "airborne" };
    // A parkour arc can brush down onto safe terrain before its declared
    // destination. Baritone keeps MOVE_FORWARD held in that state and walks
    // the remaining block. Treating any grounded contact as the terminal
    // landing stopped a natural-world four-block crossing one cell early.
    // The body's edge can land while its centre is just beyond the cell.
    // Once past the landing centre, that contact must brake and recenter;
    // continuing forward walks the remaining support out from under the body.
    if (
      this.#phase.kind === "airborne" &&
      grounded &&
      (arrival || this.#cancelling || motionState.projected >= this.#span)
    )
      this.#phase = { kind: "landed", atTick: this.#tick };
    // A settled crossing still has to stop before it hands off.
    //
    // Declaring arrival the tick the feet enter the cell is what Baritone does;
    // there the skid becomes the next movement's physical starting condition.
    // Handing that skid to a controller which assumes rest put a `step_up` into
    // a lava pit. Settled ends retain the velocity gate; continuous ends hand
    // the observed vector to the next controller to accept or normalize.
    const stopped = (!this.#cancelling && this.execution.end === "continuous") || horizontalSpeed <= 0.05;
    const coastArrival = observedArrival(
      {
        ...position,
        x: position.x + snapshot.velocity.x * COAST_TICKS,
        z: position.z + snapshot.velocity.z * COAST_TICKS,
      },
      this.step.validArrivals,
      snapshot.onGround,
    );
    // A slow landing on the cell's lip can still coast into its neighbour.
    // Wait for that actual arrival so the goal can replan instead of completing early.
    const settledArrival = arrival && coastArrival && samePosition(arrival, coastArrival);
    if (
      this.#phase.kind === "landed" &&
      stopped &&
      (this.#cancelling ? grounded : this.execution.end === "continuous" ? arrival : settledArrival)
    )
      return { kind: "arrived", arrival: arrival ?? blockPosition(position) };
    return undefined;
  }

  advance(snapshot: MovementSnapshot): MovementTick {
    const { position } = snapshot;
    const motionState = this.#motion(snapshot);
    if (!motionState) return { kind: "failed" };
    const motion = Math.hypot(snapshot.velocity.x, snapshot.velocity.y, snapshot.velocity.z);
    if (motion > 0.01) this.#lastMotionTick = this.#tick;

    const grounded = snapshot.onGround || snapshot.isInWater;
    const settling = this.#settleBeforeRun(snapshot, grounded);
    if (settling) return settling;
    const landed = this.#landingTick(snapshot, motionState, grounded);
    if (landed) return landed;

    this.#tick += 1;
    if (this.#tick - this.#lastMotionTick >= 10 || this.#tick >= this.#movementDeadline) return { kind: "failed" };
    // A jump that is going to miss says so in ticks rather than waiting out the
    // ceiling. Falling keeps the stall timer alive, so without these two bounds
    // a blown jump over lava burned the full sixty ticks — three seconds of
    // standing in the fire before the route was allowed to replan.
    // Grounded fractional floors use the planner's feet node. Soul sand is
    // valid support, not a failed takeoff 0.125 blocks below an integer y.
    const belowTakeoff = snapshot.onGround
      ? navigationFeet(position, true).y < this.step.from.y
      : position.y < this.#start.y - 0.05;
    if (this.#phase.kind === "approaching" && belowTakeoff) return { kind: "failed" };
    // A jump whose arc has caught a ladder or vine is no longer a jump. The
    // climbable clamps the descent to 0.15 a tick and leaves the horizontal
    // speed alone, so the forward and sprint that flight holds carry the body
    // across the column's one block of width and out the far side, where the
    // fall resumes from whatever height the column had reached. Observed live
    // on 2026-09-13, incident bd95619b: a four-block parkour caught a vine at
    // x=72.97, held both controls through seven ticks of contact, left the
    // column at x=74.34 and fell nineteen blocks. Spend the inherited speed on
    // holding the body over the column instead. Overshoot is what that pulls
    // back from, so it is not grounds to abandon the body mid-column either;
    // the deadline still ends the step, from a body in the vines.
    const hanging = !grounded && snapshot.climbing;
    if (
      (this.#phase.kind === "launching" || this.#phase.kind === "airborne") &&
      !hanging &&
      position.y < Math.min(this.#start.y, this.#target.y) - 0.5
    )
      return { kind: "failed" };
    if (!hanging && motionState.projected > this.#span + 1) return { kind: "failed" };
    if (hanging) return running(recenterControls(snapshot, this.#target, 0.05, AIR_COAST_TICKS), undefined);

    if (this.#phase.kind === "landed") {
      // Coasting is not braking: a sprint landing can carry the body off a
      // one-block pad after forward is released. Strafe back over the
      // supported arrival with sneak held on ground, so the edge clamps that
      // residual motion. In air, keep the corrective input without weakening it.
      if (this.#tick - this.#phase.atTick > 20) return { kind: "failed" };
      return running({ ...recenterControls(snapshot, this.#target, 0.15), sneak: snapshot.onGround }, undefined);
    }

    if (this.#phase.kind === "approaching") {
      // Launch is a spatial decision. Requiring cruise speed before leaving a
      // one-block pad deadlocked rising parkour: there was no supported runway
      // on which to earn it. Forward and sprint remain held after takeoff, so
      // Minecraft can add the missing horizontal speed in flight just as
      // Baritone's MovementParkour does.
      return running(this.#advanceApproach(snapshot), this.#steeringTarget(motionState));
    }
    if (this.#phase.kind === "launching")
      return running({ ...this.#flightControls, jump: true }, this.#steeringTarget(motionState));
    // An ascending jump meets its landing early and must brake against air
    // coast. Level jumps need their remaining flight to clear the near lip:
    // braking at first overlap left the trailing edge in lava beside soul sand.
    if (
      this.#rises &&
      !grounded &&
      position.y >= this.#target.y &&
      motionState.projected >= this.#span - 0.5 - PLAYER_HALF_WIDTH
    )
      return running(recenterControls(snapshot, this.#target, 0.15, AIR_COAST_TICKS), undefined);
    return running(this.#flightControls, this.#steeringTarget(motionState));
  }
}
