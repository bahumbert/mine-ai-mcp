/** A planned step's risk against the live body, and what the body does at the takeoff of a risk it then refuses. */
import { COAST_TICKS } from "../../world/player-physics.js";
import type { PlannedStep, StepRisk } from "../movements/movement.js";
import type { HurtingDropSnapshot } from "../movements/policy.js";
import { bodyHarmFrom, refusesRisk } from "../movements/step-harm.js";
import { horizontalControlsToward } from "../steering/local-steering.js";
import type { BlockPosition, Position3 } from "../world/world.js";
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

/** A body slower than this (blocks a tick) is at rest. */
const AT_REST = 0.03;
/** The most ticks a brake holds the body before it lets the step end: a run-up's speed is gone in far fewer. */
const BRAKE_TICKS = 20;

/** What the body does at the takeoff of a refused step: `jumps` (too fast to stop on the takeoff cell), or it does not, braked first when it moves. */
export type RefusedTakeoff = { readonly kind: "jumps" } | { readonly kind: "stays"; readonly brake?: MovementController };

/**
 * "Carried off" is read from the body's speed, not its position: a body whose coast ends past the takeoff cell's far edge, the
 * way the step goes, cannot stop on it and jumps. Any other body does not: one moving or in the air is braked to rest.
 */
export function decideRefusedTakeoff(step: PlannedStep, snapshot: MovementSnapshot): RefusedTakeoff {
  const { position, velocity, onGround } = snapshot;
  const dx = step.to.x - step.from.x;
  const dz = step.to.z - step.from.z;
  const span = Math.hypot(dx, dz) || 1;
  const forwardSpeed = (velocity.x * dx + velocity.z * dz) / span;
  const past = ((position.x - step.from.x - 0.5) * dx + (position.z - step.from.z - 0.5) * dz) / span;
  if (forwardSpeed > AT_REST && past + forwardSpeed * COAST_TICKS >= 0.5) return { kind: "jumps" };
  // A body in the air drifts far past its ground coast, so it is braked however slow it is.
  const moving = !onGround || Math.hypot(velocity.x, velocity.z) > AT_REST;
  return { kind: "stays", ...(moving && { brake: new BrakeController(step.from, snapshot) }) };
}

/**
 * Holds the key against the body's motion, crouched, until it is at rest; then the step has `arrived` where it stands.
 * `SupportedPositionController` also holds a body with counter input, but it never ends.
 */
class BrakeController implements MovementController {
  readonly aim: Position3;
  readonly initialControls: MovementControlIntent;
  #ticks = 0;

  constructor(private readonly cell: BlockPosition, start: MovementSnapshot) {
    this.aim = start.position;
    this.initialControls = this.#against(start);
  }

  cancel(snapshot: MovementSnapshot): "stopped" | "settling" {
    return this.#atRest(snapshot) ? "stopped" : "settling";
  }

  advance(snapshot: MovementSnapshot): MovementTick {
    this.#ticks += 1;
    if (this.#atRest(snapshot) || this.#ticks >= BRAKE_TICKS) return { kind: "arrived", arrival: this.cell };
    return running(this.#against(snapshot), undefined);
  }

  #atRest({ velocity, onGround }: MovementSnapshot): boolean {
    return onGround && Math.hypot(velocity.x, velocity.z) <= AT_REST;
  }

  #against({ position, velocity, yaw }: MovementSnapshot): MovementControlIntent {
    const behind = { x: position.x - velocity.x, y: position.y, z: position.z - velocity.z };
    return { ...releasedControls, ...horizontalControlsToward({ position, yaw }, behind, AT_REST), sneak: true };
  }
}
