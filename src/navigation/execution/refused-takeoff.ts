/** A planned step's risk against the live body, and what the body does at the takeoff of a risk it then refuses. */
import { COAST_TICKS, PLAYER_STEP_HEIGHT, PLAYER_VELOCITY_EPSILON } from "../../world/player-physics.js";
import type { PlannedStep, StepRisk } from "../movements/movement.js";
import type { HurtingDropSnapshot } from "../movements/policy.js";
import { bodyHarmFrom, refusesRisk } from "../movements/step-harm.js";
import { horizontalControlsToward } from "../steering/local-steering.js";
import { isOpenFallCell, isSafeSupport, isSolid } from "../world/block-geometry.js";
import type { BlockObservation, Position3, WorldView } from "../world/world.js";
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

/** A floor or anything else a body can rest on (a slab, a chest, magma): never a liquid or fire, which have no box. */
function carriesBody(block: BlockObservation): boolean {
  return isSafeSupport(block) || isSolid(block);
}

/** `carriesBody`, less the blocks that hurt on contact (magma, cactus, a campfire): no floor to slide or walk off onto. */
function carriesUnhurt(block: BlockObservation): boolean {
  return block.kind === "loaded" && !block.traits.damaging && carriesBody(block);
}

/**
 * Whether the column at `position` holds a body of the takeoff's run-up: something at the takeoff's height, or one block
 * under it through an open, harmless cell (a step the run-up climbed, and a harmless walk off; never lava or fire over a
 * floor). A block that hurts counts only as the takeoff cell itself, where the body already stands. An unloaded cell
 * holds nothing.
 */
function runUpHoldsAt(world: WorldView, from: Position3, position: Position3): boolean {
  const x = Math.floor(position.x);
  const z = Math.floor(position.z);
  const level = world.blockAt(x, from.y - 1, z);
  const takeoffCell = x === Math.floor(from.x) && z === Math.floor(from.z);
  return (takeoffCell ? carriesBody(level) : carriesUnhurt(level)) ||
    (isOpenFallCell(level) && carriesUnhurt(world.blockAt(x, from.y - 2, z)));
}

/**
 * Whether `position` is off the run-up of a takeoff whose own cell carries a body, so the body can be walked back there. Where
 * the cell carries none (a lip), there is nowhere to walk back to and nothing is "off" (2027-01-02).
 */
function offRunUp(world: WorldView, from: Position3, takeoffHolds: boolean, position: Position3): boolean {
  return takeoffHolds && !runUpHoldsAt(world, from, position);
}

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

/**
 * "Carried off" is read from the body's speed, not its position: a body whose released coast (`coastTicks` is the floor's,
 * `floorCoastTicks`) ends past the takeoff cell's far edge, the way the step goes, is not braked and jumps. Any other body
 * does not: one moving, in the air, or creeping with its centre off the run-up (`offRunUp`) is braked to rest.
 * `coastAt` is the coast of the floor under one position, for the brake's rest (without it: `coastTicks` everywhere).
 */
export function decideRefusedTakeoff(
  step: PlannedStep, snapshot: MovementSnapshot, world: WorldView, coastTicks = COAST_TICKS,
  coastAt: (feet: Position3) => number = () => coastTicks,
): RefusedTakeoff {
  const { position, velocity, onGround } = snapshot;
  const restSpeed = (AT_REST * COAST_TICKS) / coastTicks;
  const { speed, past } = towardFarSide(step, snapshot);
  if (speed > restSpeed && past + speed * coastTicks >= 0.5) return { kind: "jumps" };
  // A body in the air drifts far past its ground coast, so it is braked however slow it is.
  const pace = Math.hypot(velocity.x, velocity.z);
  // A body that does not move at all stands, over an edge or not; one still creeping with its centre past it may yet go over.
  const moving = !onGround || pace > restSpeed ||
    (pace > PLAYER_VELOCITY_EPSILON && offRunUp(world, step.from, runUpHoldsAt(world, step.from, step.from), position));
  return { kind: "stays", ...(moving && { brake: new BrakeController(step, snapshot, world, coastTicks, coastAt) }) };
}

/**
 * Holds the key against the body's motion, crouched, until it is at rest and what is left of its slide ends over a floor;
 * then the step has `arrived` where it stands. A body that fell off the takeoff floor is let go at once: nothing a key does
 * brings it back, and a reflex needs it. At its tick bound a body still moving is let go only if its slide ends over a floor;
 * else it is held for as long again, and then the step fails. `SupportedPositionController` also holds a body with counter input, but it never ends.
 */
export class BrakeController implements MovementController {
  readonly aim: Position3;
  readonly initialControls: MovementControlIntent;
  /** How far off a target must be before a key is pressed toward it: the takeoff's rest speed. */
  readonly #keyDeadband: number;
  readonly #tickBound: number;
  /** Feet lower than this cannot walk back up to where the brake holds them. */
  readonly #fallenBelow: number;
  /** Whether the takeoff cell itself carries a body, asked once. */
  readonly #takeoffHolds: boolean;
  #ticks = 0;

  constructor(
    private readonly step: PlannedStep,
    start: MovementSnapshot,
    private readonly world: WorldView,
    private readonly coastTicks: number,
    private readonly coastAt: (feet: Position3) => number,
  ) {
    this.aim = start.position;
    this.#keyDeadband = (AT_REST * COAST_TICKS) / coastTicks;
    this.#tickBound = Math.ceil((BRAKE_TICKS * coastTicks) / COAST_TICKS);
    // From the takeoff, not the body now: it may already lie in the pit. A slab's or soul sand's feet are within the step.
    this.#fallenBelow = step.from.y - PLAYER_STEP_HEIGHT;
    this.#takeoffHolds = runUpHoldsAt(world, step.from, step.from);
    this.initialControls = this.#against(start);
  }

  cancel(snapshot: MovementSnapshot): "stopped" | "settling" {
    return this.#fallen(snapshot) || this.#atRest(snapshot) ? "stopped" : "settling";
  }

  advance(snapshot: MovementSnapshot): MovementTick {
    this.#ticks += 1;
    if (this.#fallen(snapshot)) return { kind: "failed" };
    const over = this.#ticks >= this.#tickBound && !this.#slidesOff(snapshot);
    if (this.#atRest(snapshot) || over) return { kind: "arrived", arrival: this.step.from };
    if (this.#ticks >= 2 * this.#tickBound) return { kind: "failed" };
    return running(this.#against(snapshot), undefined);
  }

  #fallen({ position }: MovementSnapshot): boolean {
    return position.y < this.#fallenBelow;
  }

  #offRunUp(position: Position3): boolean {
    return offRunUp(this.world, this.step.from, this.#takeoffHolds, position);
  }

  /** The body's centre is off the run-up, or its released coast ends off it: whichever edge that is. */
  #slidesOff({ position, velocity }: MovementSnapshot): boolean {
    const end = { x: position.x + velocity.x * this.coastTicks, y: position.y, z: position.z + velocity.z * this.coastTicks };
    return this.#offRunUp(position) || this.#offRunUp(end);
  }

  /**
   * At the rest speed of the floor under the body now, not of the ice it came from: on stone one tick of the counter key
   * gives more than ice's rest speed, so that body never rested (review 2027-01-02). The long coast stays in `#slidesOff`.
   */
  #still({ position, velocity, onGround }: MovementSnapshot): boolean {
    return onGround && Math.hypot(velocity.x, velocity.z) <= (AT_REST * COAST_TICKS) / this.coastAt(position);
  }

  #atRest(snapshot: MovementSnapshot): boolean {
    return this.#still(snapshot) && !this.#slidesOff(snapshot);
  }

  /**
   * Against the motion; toward the takeoff cell's centre for a body whose centre is off the run-up, or still with its slide
   * ending off it: only the crouch holds such a body, and it would fall when let go.
   */
  #against(snapshot: MovementSnapshot): MovementControlIntent {
    const { position, velocity, yaw } = snapshot;
    const back = this.#offRunUp(position) || (this.#still(snapshot) && this.#slidesOff(snapshot));
    const target = back
      ? { x: this.step.from.x + 0.5, y: position.y, z: this.step.from.z + 0.5 }
      : { x: position.x - velocity.x, y: position.y, z: position.z - velocity.z };
    return { ...releasedControls, ...horizontalControlsToward({ position, yaw }, target, this.#keyDeadband), sneak: true };
  }
}
