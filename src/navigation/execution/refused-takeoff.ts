/** A planned step's risk against the live body, and what the body does at the takeoff of a risk it then refuses. */
import { COAST_TICKS } from "../../world/player-physics.js";
import type { PlannedStep, StepRisk } from "../movements/movement.js";
import type { HurtingDropSnapshot } from "../movements/policy.js";
import { bodyHarmFrom, refusesRisk } from "../movements/step-harm.js";
import { horizontalControlsToward } from "../steering/local-steering.js";
import type { Position3 } from "../world/world.js";
import type { MovementController } from "./movement-controller.js";
import { type MovementControlIntent, type MovementSnapshot, releasedControls } from "./movement-controls.js";
import { type MovementTick, running } from "./movement-tick.js";

/**
 * Whether the live body refuses a step's risk. A consented step is checked against the damage its consent still accepts
 * (`accepted`, from the drops, not from the fall budget); any other step against none. No risk, or no live read, is never refused.
 */
export function riskRefusedAt(live: HurtingDropSnapshot | undefined, risk: StepRisk | undefined, accepted: number): boolean {
  if (live === undefined || risk === undefined) return false;
  const body = bodyHarmFrom(live, risk.needsAccepted ? accepted : 0);
  // A lava miss keeps the fall beside it: either one refuses the step.
  return refusesRisk(risk.kind, risk.damage, body) || (risk.fall !== undefined && refusesRisk("fall", risk.fall, body));
}

/** A body slower than this (blocks a tick) is at rest on an ordinary floor; where the floor keeps more speed, as much slower. */
const AT_REST = 0.03;
/** The ticks a brake holds the body on an ordinary floor before it may end: a run-up's speed is gone in far fewer. Longer where the floor keeps more speed. */
const BRAKE_TICKS = 20;

/** What the body does at the takeoff of a refused step: `jumps` (too fast to stop on the takeoff cell), or it does not, braked first when it moves. */
export type RefusedTakeoff = { readonly kind: "jumps" } | { readonly kind: "stays"; readonly brake?: MovementController };

/** The body's speed toward the step's far side, and how far past the takeoff cell's centre it is that way. */
function towardFarSide(step: PlannedStep, { position, velocity }: MovementSnapshot): { speed: number; past: number } {
  const dx = step.to.x - step.from.x;
  const dz = step.to.z - step.from.z;
  const span = Math.hypot(dx, dz) || 1;
  return {
    speed: (velocity.x * dx + velocity.z * dz) / span,
    past: ((position.x - step.from.x - 0.5) * dx + (position.z - step.from.z - 0.5) * dz) / span,
  };
}

/** A released body's coast ends past the takeoff cell's far edge: `coastTicks` is the floor's (`floorCoastTicks`). */
function slidesOff(step: PlannedStep, snapshot: MovementSnapshot, coastTicks: number): boolean {
  const { speed, past } = towardFarSide(step, snapshot);
  return past + Math.max(0, speed) * coastTicks >= 0.5;
}

/**
 * "Carried off" is read from the body's speed, not its position: a body whose released coast ends past the takeoff cell's far
 * edge, the way the step goes, is not braked and jumps. Any other body does not: one moving or in the air is braked to rest.
 */
export function decideRefusedTakeoff(step: PlannedStep, snapshot: MovementSnapshot, coastTicks = COAST_TICKS): RefusedTakeoff {
  const { velocity, onGround } = snapshot;
  const restSpeed = (AT_REST * COAST_TICKS) / coastTicks;
  if (towardFarSide(step, snapshot).speed > restSpeed && slidesOff(step, snapshot, coastTicks)) return { kind: "jumps" };
  // A body in the air drifts far past its ground coast, so it is braked however slow it is.
  const moving = !onGround || Math.hypot(velocity.x, velocity.z) > restSpeed;
  return { kind: "stays", ...(moving && { brake: new BrakeController(step, snapshot, coastTicks) }) };
}

/**
 * Holds the key against the body's motion, crouched, until it is at rest and what is left of its slide stays on the takeoff
 * cell; then the step has `arrived` where it stands. At its tick bound a body still moving is let go only if its slide stays on
 * the cell; else it is held for as long again, and then the step fails. `SupportedPositionController` also holds a body with
 * counter input, but it never ends.
 */
export class BrakeController implements MovementController {
  readonly aim: Position3;
  readonly initialControls: MovementControlIntent;
  readonly #restSpeed: number;
  readonly #tickBound: number;
  #ticks = 0;

  constructor(private readonly step: PlannedStep, start: MovementSnapshot, private readonly coastTicks: number) {
    this.aim = start.position;
    this.#restSpeed = (AT_REST * COAST_TICKS) / coastTicks;
    this.#tickBound = Math.ceil((BRAKE_TICKS * coastTicks) / COAST_TICKS);
    this.initialControls = this.#against(start);
  }

  cancel(snapshot: MovementSnapshot): "stopped" | "settling" {
    return this.#atRest(snapshot) ? "stopped" : "settling";
  }

  advance(snapshot: MovementSnapshot): MovementTick {
    this.#ticks += 1;
    const over = this.#ticks >= this.#tickBound && !slidesOff(this.step, snapshot, this.coastTicks);
    if (this.#atRest(snapshot) || over) return { kind: "arrived", arrival: this.step.from };
    if (this.#ticks >= 2 * this.#tickBound) return { kind: "failed" };
    return running(this.#against(snapshot), undefined);
  }

  #still({ velocity, onGround }: MovementSnapshot): boolean {
    return onGround && Math.hypot(velocity.x, velocity.z) <= this.#restSpeed;
  }

  #atRest(snapshot: MovementSnapshot): boolean {
    return this.#still(snapshot) && !slidesOff(this.step, snapshot, this.coastTicks);
  }

  /**
   * Against the motion; toward the takeoff cell's centre for a body past its far edge, or still with its slide ending there:
   * only the crouch holds such a body, and it would fall when let go.
   */
  #against(snapshot: MovementSnapshot): MovementControlIntent {
    const { position, velocity, yaw } = snapshot;
    const back = slidesOff(this.step, snapshot, this.coastTicks) &&
      (this.#still(snapshot) || towardFarSide(this.step, snapshot).past >= 0.5);
    const target = back
      ? { x: this.step.from.x + 0.5, y: position.y, z: this.step.from.z + 0.5 }
      : { x: position.x - velocity.x, y: position.y, z: position.z - velocity.z };
    return { ...releasedControls, ...horizontalControlsToward({ position, yaw }, target, this.#restSpeed), sneak: true };
  }
}
